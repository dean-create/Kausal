// 模型设置与凭据。凭据文件 0600，优先于环境变量（环境变量作后备）；任何对外接口都不返回密钥。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync, type BigIntStats } from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { configuredDataDir, dataDir, gatewayDataRoot } from "./env"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { providerBaseURL, providerById, providerDefaultProtocol, providerProtocols, providers, type Provider } from "./providers"
import type { AuxiliaryModelSetting, ContextWindowPreset, FastModelSetting, ModelDeclaration, ModelProtocol, ReasoningDialect, ReasoningEffort } from "../../../packages/contract/src"

export type ModelInfo = ModelDeclaration
export type Settings = {
  provider: string
  model: string
  modelName?: string
  fastModel?: FastModelSetting
  auxiliaryModel?: AuxiliaryModelSetting | null
  region: string
  baseURL?: string
  protocol?: ModelProtocol
  reasoningEffort?: ReasoningEffort | null
  contextWindowLimit?: number | null
  maxOutputTokens?: number | null
  modelInfo: ModelInfo
  imageInputEnabled: boolean
}
export type CustomProviderInput = {
  id?: string
  name: string
  protocol: ModelProtocol
  baseURL: string
  defaultModel?: string
  reasoningDialect?: ReasoningDialect
  notes?: string
}
type StoredCustomProvider = {
  id: string
  name: string
  protocol: ModelProtocol
  baseURL: string
  defaultModel: string
  reasoningDialect: ReasoningDialect
  notes: string
}
const file = (n: string) => path.join(dataDir(), n)

export type CredentialStoreErrorCode =
  | "unsafe_dir"
  | "symlink"
  | "invalid_type"
  | "unsafe_link"
  | "insecure_permissions"
  | "too_large"
  | "unreadable"
  | "invalid_json"
  | "invalid_format"
  | "locked"

/** 凭据存储错误：仅包含安全的固定状态提示，绝不含密钥或文件内容。 */
export class CredentialStoreError extends Error {
  constructor(readonly code: CredentialStoreErrorCode, message: string, readonly status = 409) {
    super(message)
    this.name = "CredentialStoreError"
  }
}

const isFsErrno = (error: unknown): error is NodeJS.ErrnoException =>
  !!error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"

function writeJson(name: string, value: unknown, mode: number) {
  let tmp: string | undefined
  let renamed = false
  try {
    const dir = dataDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const dest = path.join(dir, name)
    tmp = `${dest}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode, flag: "wx" })
    if (process.platform !== "win32") chmodSync(tmp, mode)
    renameSync(tmp, dest)
    renamed = true
  } catch (error) {
    if (error instanceof CredentialStoreError) throw error
    if (isFsErrno(error)) {
      throw new CredentialStoreError("unreadable", `无法写入 ${name}，请检查数据目录权限与磁盘空间`, 500)
    }
    throw error
  } finally {
    if (!renamed && tmp) {
      try { unlinkSync(tmp) } catch {}
    }
  }
}
const readJson = <T,>(name: string, fallback: T): T => { try { return JSON.parse(readFileSync(file(name), "utf8")) as T } catch { return fallback } }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0
export const MAX_OUTPUT_TOKENS = 2_097_152
export const isValidMaxOutputTokens = (v: unknown): v is number => positive(v) && v <= MAX_OUTPUT_TOKENS
const EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "max"]
const DIALECTS: readonly ReasoningDialect[] = ["none", "deepseek", "openai-effort", "anthropic-adaptive", "dashscope", "thinking-toggle"]
const isProtocol = (v: unknown): v is ModelProtocol => v === "openai-completions" || v === "anthropic-messages"
const isEffort = (v: unknown): v is ReasoningEffort => typeof v === "string" && (EFFORTS as readonly string[]).includes(v)
const isDialect = (v: unknown): v is ReasoningDialect => typeof v === "string" && (DIALECTS as readonly string[]).includes(v)
const MIN_DECLARED_FOR_PRESET: Record<ContextWindowPreset, number> = {
  262144: 256000,
  524288: 512000,
  1048576: 1000000,
}
const requiredDeclaredForLimit = (limit: number): number =>
  Object.hasOwn(MIN_DECLARED_FOR_PRESET, limit) ? MIN_DECLARED_FOR_PRESET[limit as ContextWindowPreset] : limit
const unknownInfo = (): ModelInfo => ({ contextWindow: null, images: null })
type StoredSettings = Settings & { declarationBinding: string | null | undefined }

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const hasLoneSurrogate = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

const isPrintableAsciiNoSpace = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x21 || code > 0x7e) return false
  }
  return true
}

export function cleanHttpUrl(raw: unknown, allowEmpty = false): string | undefined {
  if (raw === undefined) {
    if (allowEmpty) return undefined
    throw new Error("地址必须是 http(s)")
  }
  if (typeof raw !== "string") throw new Error("地址必须是 http(s)")
  const trimmed = raw.trim()
  if (trimmed === "") {
    if (allowEmpty) return undefined
    throw new Error("地址必须是 http(s)")
  }
  if (hasControlChar(trimmed) || hasLoneSurrogate(trimmed) || /\s/.test(trimmed)) throw new Error("地址格式不正确")
  if (/^https?:\/\/\//i.test(trimmed)) throw new Error("地址格式不正确")
  const u = new URL(trimmed)
  if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new Error("地址必须是 http(s)")
  if (u.username || u.password) throw new Error("地址不能包含用户名或密码")
  return trimmed
}

function readStoredCustomProviders(): StoredCustomProvider[] {
  const raw = readJson<unknown>("custom-providers.json", [])
  if (!Array.isArray(raw)) return []
  const out: StoredCustomProvider[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!object(item)) continue
    if (typeof item.id !== "string" || !/^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(item.id) || providerById(item.id) || seen.has(item.id)) continue
    if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 80 || hasControlChar(item.name) || hasLoneSurrogate(item.name)) continue
    if (!isProtocol(item.protocol)) continue
    let url: string | undefined
    try { url = cleanHttpUrl(item.baseURL, false) } catch { continue }
    if (!url) continue
    let defModel = "default-model"
    try { defModel = modelName(item.defaultModel) } catch { defModel = "default-model" }
    const defaultDialect: ReasoningDialect = item.protocol === "anthropic-messages" ? "anthropic-adaptive" : "none"
    const dialect = isDialect(item.reasoningDialect) ? item.reasoningDialect : defaultDialect
    const rawNotes = typeof item.notes === "string" && !hasControlChar(item.notes) && !hasLoneSurrogate(item.notes) ? item.notes.slice(0, 300) : "用户自定义接入。"
    const notes = hasLoneSurrogate(rawNotes) ? rawNotes.slice(0, -1) : rawNotes
    seen.add(item.id)
    out.push({ id: item.id, name: item.name.trim(), protocol: item.protocol, baseURL: url, defaultModel: defModel, reasoningDialect: dialect, notes })
  }
  return out
}

const toCustomProvider = (c: StoredCustomProvider): Provider => ({
  id: c.id,
  name: c.name,
  category: "aggregator",
  status: "untested",
  builtin: false,
  envKeys: [],
  regions: [{ id: "default", label: "自定义端点", baseURL: c.baseURL }],
  defaultModel: c.defaultModel,
  maxTokensField: "max_tokens",
  protocols: [c.protocol],
  defaultProtocol: c.protocol,
  reasoningDialect: c.reasoningDialect,
  notes: c.notes,
})

export function listAllProviders(): Provider[] {
  return [...providers, ...readStoredCustomProviders().map(toCustomProvider)]
}
export const resolveProviderById = (id: string): Provider | undefined => listAllProviders().find((p) => p.id === id)

export function saveCustomProvider(input: CustomProviderInput, mode: "create" | "update" = "create"): Provider {
  if (!object(input)) throw new Error("自定义厂商配置必须是对象")
  const nameRaw = input.name
  if (typeof nameRaw !== "string" || !nameRaw.trim() || nameRaw.trim().length > 80 || hasControlChar(nameRaw) || hasLoneSurrogate(nameRaw)) throw new Error("厂商名称须为 1–80 个有效字符")
  const name = nameRaw.trim()
  if (!isProtocol(input.protocol)) throw new Error("协议必须是 openai-completions 或 anthropic-messages")
  const baseURL = cleanHttpUrl(input.baseURL, false)!
  const defaultModel = input.defaultModel === undefined || input.defaultModel === "" ? "default-model" : modelName(input.defaultModel)
  const defaultDialect: ReasoningDialect = input.protocol === "anthropic-messages" ? "anthropic-adaptive" : "none"
  const reasoningDialect: ReasoningDialect = input.reasoningDialect === undefined ? defaultDialect : isDialect(input.reasoningDialect) ? input.reasoningDialect : (() => { throw new Error("推理方言不受支持") })()
  const notes = input.notes === undefined || input.notes === "" ? "用户自定义接入。"
    : typeof input.notes === "string" && !hasControlChar(input.notes) && !hasLoneSurrogate(input.notes) && input.notes.trim().length <= 300 ? input.notes.trim() : (() => { throw new Error("备注格式不正确") })()

  const existing = readStoredCustomProviders()
  let id: string
  if (mode === "update") {
    if (typeof input.id !== "string" || !/^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(input.id)) throw new Error("自定义厂商标识无效")
    if (providerById(input.id)) throw new Error("内置厂商不可覆盖")
    if (!existing.some((c) => c.id === input.id)) throw new Error("自定义厂商不存在")
    id = input.id
  } else {
    if (input.id !== undefined) {
      if (typeof input.id !== "string" || !/^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(input.id)) throw new Error("自定义厂商标识须以 custom- 开头且仅含小写字母、数字和连字符")
      if (providerById(input.id) || existing.some((c) => c.id === input.id)) throw new Error("厂商标识已存在")
      id = input.id
    } else {
      id = `custom-${createHash("sha256").update(randomUUID()).digest("hex").slice(0, 8)}`
    }
  }

  const prevRecord = existing.find((c) => c.id === id)
  const record: StoredCustomProvider = { id, name, protocol: input.protocol, baseURL, defaultModel, reasoningDialect, notes }
  const nextList = mode === "update" ? existing.map((c) => c.id === id ? record : c) : [...existing, record]
  writeJson("custom-providers.json", nextList, 0o600)

  if (mode === "update" && prevRecord && hasSettingsFile()) {
    try {
      const cur = storedSettings()
      if (cur.provider === id && (prevRecord.protocol !== record.protocol || prevRecord.baseURL !== record.baseURL)) {
        saveSettings({ protocol: record.protocol, modelInfo: unknownInfo(), imageInputEnabled: true, reasoningEffort: null })
      }
    } catch (err) {
      try { writeJson("custom-providers.json", existing, 0o600) } catch {}
      throw err
    }
  }
  return toCustomProvider(record)
}

export function deleteCustomProvider(id: string): void {
  if (typeof id !== "string" || !id) throw new Error("未知厂商")
  if (providerById(id)) throw new Error("内置厂商不可删除")
  const existing = readStoredCustomProviders()
  if (!existing.some((c) => c.id === id)) throw new Error("自定义厂商不存在")
  removeStoredApiKey(id)
  const rawSettings = hasSettingsFile() ? readJson<unknown>("settings.json", {}) : {}
  const wasActive = object(rawSettings) && rawSettings.provider === id
  const wasAux = object(rawSettings) && object(rawSettings.auxiliaryModel) && rawSettings.auxiliaryModel.providerId === id
  writeJson("custom-providers.json", existing.filter((c) => c.id !== id), 0o600)
  if (wasActive) {
    const fallback = providerById("deepseek")!
    saveSettings({
      provider: fallback.id, model: fallback.defaultModel, modelName: "", region: fallback.regions[0]!.id,
      baseURL: "", protocol: providerDefaultProtocol(fallback), reasoningEffort: null, modelInfo: unknownInfo(),
      imageInputEnabled: true, ...(wasAux ? { auxiliaryModel: null } : {}),
    })
  } else if (wasAux) {
    saveSettings({ auxiliaryModel: null })
  }
}

const configuredBase = (s: Pick<Settings, "provider" | "region" | "baseURL" | "protocol">, protoOverride?: ModelProtocol) => {
  const p = resolveProviderById(s.provider)!
  const proto = protoOverride ?? s.protocol ?? providerDefaultProtocol(p)
  const regionBase = providerBaseURL(p, proto, s.region)
  return s.baseURL ?? regionBase
}
// 仅绑定路由来源，不包含API key，不公开，也不作为认证或能力验证证明。
const declarationHash = (provider: string, model: string, region: string, base: string, protocol: ModelProtocol = "openai-completions") =>
  createHash("sha256").update(JSON.stringify(protocol === "openai-completions" ? [provider, model, region, base] : [provider, model, region, base, protocol])).digest("hex")
function modelName(value: unknown): string {
  if (typeof value !== "string" || !value || value.trim() !== value || hasControlChar(value) || hasLoneSurrogate(value)) {
    throw new Error("模型名称不能为空、包含首尾空白或非法字符")
  }
  return value
}
function optionalModelName(value: unknown, strict: boolean): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string" || value.trim() !== value || hasControlChar(value) || hasLoneSurrogate(value) || value.length > 200) {
    if (strict) throw new Error("模型显示名称格式不正确")
    return undefined
  }
  return value
}
function declaration(value: unknown, strict: boolean): ModelInfo {
  if (value === undefined) return unknownInfo()
  const valid = object(value) && (value.contextWindow === null || positive(value.contextWindow)) && (value.images === null || typeof value.images === "boolean")
  if (!valid) { if (strict) throw new Error("模型声明须包含合法正整数或null窗口、布尔或null图片声明"); return unknownInfo() }
  const out: ModelInfo = { contextWindow: value.contextWindow as number | null, images: value.images as boolean | null }
  if (value.maxOutputTokens !== undefined) {
    if (value.maxOutputTokens === null || positive(value.maxOutputTokens)) out.maxOutputTokens = value.maxOutputTokens
    else if (strict) throw new Error("模型最大输出声明必须是正整数或 null")
  }
  if (value.supportedEfforts !== undefined) {
    if (value.supportedEfforts === null) out.supportedEfforts = null
    else if (Array.isArray(value.supportedEfforts) && value.supportedEfforts.length > 0 && value.supportedEfforts.every(isEffort)) {
      out.supportedEfforts = [...new Set(value.supportedEfforts)]
    } else if (strict) throw new Error("模型支持的推理档位格式不正确")
  }
  if (value.defaultEffort !== undefined) {
    if (value.defaultEffort === null || isEffort(value.defaultEffort)) out.defaultEffort = value.defaultEffort
    else if (strict) throw new Error("模型默认推理档位格式不正确")
  }
  return out
}
const AUTO_FAST_MODELS: Record<string, string> = {
  deepseek: "deepseek-chat", anthropic: "claude-haiku-4-5", openai: "gpt-4o-mini", google: "gemini-2.5-flash",
  gemini: "gemini-2.5-flash", qwen: "qwen-turbo", dashscope: "qwen-turbo", zhipu: "glm-4-flash",
  glm: "glm-4-flash", moonshot: "moonshot-v1-8k", kimi: "moonshot-v1-8k", minimax: "MiniMax-M3.1-Flash",
}

/** 解析辅助模型（null 表示跟随主模型）："auto" 匹配同厂商内置快模，显式 ID 校验后原样返回。 */
export function resolveFastModel(providerId: string, _mainModel: string, fastModel?: FastModelSetting): string | null {
  if (fastModel === undefined || fastModel === null || fastModel === "") return null
  if (fastModel === "auto") return Object.hasOwn(AUTO_FAST_MODELS, providerId) ? AUTO_FAST_MODELS[providerId]! : null
  try { return modelName(fastModel) } catch { return null }
}

function parseFastModelSetting(value: unknown, strict: boolean): FastModelSetting | undefined {
  if (value === undefined) return undefined
  if (value === null || value === "") return null
  if (value === "auto") return "auto"
  if (typeof value === "string") {
    try { return modelName(value) } catch { if (strict) throw new Error("辅助模型名称不能为空、包含首尾空白或非法字符"); return undefined }
  }
  if (strict) throw new Error("辅助模型配置必须是模型 ID、\"auto\" 或 null")
  return undefined
}

function parseAuxiliaryModel(value: unknown, strict: boolean): AuxiliaryModelSetting | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!object(value)) { if (strict) throw new Error("辅助模型配置必须是 { providerId, model } 对象或 null"); return undefined }
  if (strict && Object.keys(value).some((k) => k !== "providerId" && k !== "model")) throw new Error("辅助模型配置包含未知字段")
  const rawPid = value.providerId
  if (typeof rawPid !== "string" || !rawPid || rawPid.trim() !== rawPid || hasControlChar(rawPid) || hasLoneSurrogate(rawPid)) {
    if (strict) throw new Error("辅助模型厂商标识无效")
    return undefined
  }
  const prov = resolveProviderById(rawPid)
  if (!prov) { if (strict) throw new Error("未知辅助模型厂商"); return undefined }
  try {
    const m = modelName(value.model)
    if (m.length > 200) throw new Error("too long")
    return { providerId: prov.id, model: m }
  } catch {
    if (strict) throw new Error("辅助模型名称不能为空、包含首尾空白或非法字符")
    return undefined
  }
}

function storedSettings(): StoredSettings {
  const raw = readJson<unknown>("settings.json", {}), s = object(raw) ? raw : {}
  const provider = typeof s.provider === "string" ? resolveProviderById(s.provider)?.id ?? "deepseek" : "deepseek", p = resolveProviderById(provider)!
  let model: string
  try { model = modelName(s.model === undefined ? p.defaultModel : s.model) } catch { model = p.defaultModel }
  const displayName = optionalModelName(s.modelName, false)
  const fastModel = parseFastModelSetting(s.fastModel, false)
  const auxiliaryModel = parseAuxiliaryModel(s.auxiliaryModel, false)
  const region = typeof s.region === "string" && p.regions.some((r) => r.id === s.region) ? s.region : p.regions[0]!.id
  let baseURL: string | undefined
  try { baseURL = cleanHttpUrl(s.baseURL, true) } catch { baseURL = undefined }
  const protocol = typeof s.protocol === "string" && isProtocol(s.protocol) && providerProtocols(p).includes(s.protocol) ? s.protocol : undefined
  const reasoningEffort = isEffort(s.reasoningEffort) ? s.reasoningEffort : undefined
  const contextWindowLimit = positive(s.contextWindowLimit) ? s.contextWindowLimit : undefined
  const maxOutputTokens = isValidMaxOutputTokens(s.maxOutputTokens) ? s.maxOutputTokens : undefined
  const declarationBinding = !Object.hasOwn(s, "declarationBinding") ? undefined : typeof s.declarationBinding === "string" && /^[a-f0-9]{64}$/.test(s.declarationBinding) ? s.declarationBinding : null
  return {
    provider, model, region, baseURL,
    ...(displayName ? { modelName: displayName } : {}), ...(fastModel ? { fastModel } : {}), ...(auxiliaryModel ? { auxiliaryModel } : {}),
    ...(protocol ? { protocol } : {}), ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(contextWindowLimit !== undefined ? { contextWindowLimit } : {}), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    modelInfo: declaration(s.modelInfo, false),
    imageInputEnabled: typeof s.imageInputEnabled === "boolean" ? s.imageInputEnabled : true,
    declarationBinding,
  }
}
function envUpstreamBaseURLFor(providerId: string, activeGlobalProvider?: string): string | undefined {
  const envBase = process.env.UPSTREAM_BASE_URL?.trim()
  if (!envBase) return undefined
  const globalProvider = activeGlobalProvider ?? storedSettings().provider
  if (providerId !== globalProvider) return undefined
  const explicitEnvProv = (process.env.KAUSAL_PROVIDER ?? process.env.KILLSTATA_PROVIDER ?? process.env.UPSTREAM_PROVIDER)?.trim()
  if (explicitEnvProv) return resolveProviderById(explicitEnvProv)?.id === providerId ? envBase : undefined
  const envKeyProvs = providers.filter((prov) => !!envKeyFor(prov))
  if (envKeyProvs.length > 0) return envKeyProvs.some((prov) => prov.id === providerId) ? envBase : undefined
  return providerId === "deepseek" ? envBase : undefined
}
function effectiveSettingsFromStored(stored: StoredSettings): Settings {
  const { declarationBinding, modelName: storedDisplayName, reasoningEffort, contextWindowLimit, maxOutputTokens, ...s } = stored
  // 环境覆盖是运行配置；不能继承另一model/endpoint的旧声明、显示名和默认启用。
  const p = resolveProviderById(s.provider)!
  const proto = s.protocol ?? providerDefaultProtocol(p)
  const rawModelEnv = process.env.KAUSAL_MODEL?.trim() || process.env.KILLSTATA_MODEL?.trim() || undefined
  const model = rawModelEnv === undefined ? s.model : modelName(rawModelEnv)
  const base = configuredBase(s, proto)
  const envBase = envUpstreamBaseURLFor(s.provider)
  const binding = declarationBinding === undefined ? declarationHash(s.provider, s.model, s.region, base, proto) : declarationBinding
  const changed = binding !== declarationHash(s.provider, model, s.region, envBase ?? base, proto)
  return {
    ...s,
    model,
    ...(!changed && storedDisplayName ? { modelName: storedDisplayName } : {}),
    ...(!changed && reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(!changed && contextWindowLimit !== undefined ? { contextWindowLimit } : {}),
    ...(model === s.model && maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(changed ? { modelInfo: unknownInfo(), imageInputEnabled: true } : {}),
  }
}
export function getSettings(): Settings {
  return effectiveSettingsFromStored(storedSettings())
}
function computePatchedSettings(patch: Partial<Settings>, baseStored?: StoredSettings, isGlobalSave = false): StoredSettings {
  if (!object(patch)) throw new Error("设置必须是对象")
  const { declarationBinding: previousBinding, ...cur } = baseStored ?? storedSettings(), provider = patch.provider === undefined ? cur.provider : patch.provider
  const p = typeof provider === "string" ? resolveProviderById(provider) : undefined; if (!p) throw new Error("未知厂商")
  const changedProvider = provider !== cur.provider
  const model = modelName(patch.model === undefined ? changedProvider ? p.defaultModel : cur.model : patch.model)
  const region = patch.region === undefined ? changedProvider ? p.regions[0]!.id : cur.region : patch.region
  if (typeof region !== "string" || !p.regions.some((r) => r.id === region)) throw new Error("未知厂商站点")
  const rawBaseURL = patch.baseURL === undefined ? (changedProvider ? undefined : cur.baseURL) : patch.baseURL
  const baseURL = cleanHttpUrl(rawBaseURL, true)
  const allowedProtos = providerProtocols(p)
  let protocol: ModelProtocol | undefined
  if (patch.protocol === undefined) {
    protocol = changedProvider ? undefined : cur.protocol
  } else {
    if (!isProtocol(patch.protocol) || !allowedProtos.includes(patch.protocol)) throw new Error("该厂商不支持所选协议")
    protocol = patch.protocol
  }
  const effectiveProto = protocol ?? providerDefaultProtocol(p)
  const oldEffectiveProto = cur.protocol ?? providerDefaultProtocol(resolveProviderById(cur.provider)!)
  const envBase = envUpstreamBaseURLFor(provider, isGlobalSave ? provider : undefined)
  const sourceBase = patch.baseURL !== undefined && baseURL !== undefined ? baseURL : envBase ?? configuredBase({ provider, region, baseURL, protocol: effectiveProto }, effectiveProto)
  const declarationBinding = declarationHash(provider, model, region, sourceBase, effectiveProto)
  const oldBinding = previousBinding === undefined ? declarationHash(cur.provider, cur.model, cur.region, configuredBase(cur, oldEffectiveProto), oldEffectiveProto) : previousBinding
  const changed = provider !== cur.provider || model !== cur.model || region !== cur.region || baseURL !== cur.baseURL || effectiveProto !== oldEffectiveProto || oldBinding !== declarationBinding
  const modelInfo = patch.modelInfo === undefined ? changed ? unknownInfo() : cur.modelInfo : declaration(patch.modelInfo, true)
  const imageInputEnabled = patch.imageInputEnabled === undefined ? changed ? true : cur.imageInputEnabled : patch.imageInputEnabled
  if (typeof imageInputEnabled !== "boolean") throw new Error("图片输入运行开关必须是布尔值")
  const displayName = patch.modelName === undefined ? changed ? undefined : cur.modelName : optionalModelName(patch.modelName, true)
  let fastModel: FastModelSetting | undefined
  if (patch.fastModel === undefined) {
    fastModel = changedProvider ? (cur.fastModel === "auto" ? "auto" : undefined) : cur.fastModel
  } else {
    const parsedFast = parseFastModelSetting(patch.fastModel, true)
    fastModel = parsedFast ? parsedFast : undefined
  }
  let reasoningEffort: ReasoningEffort | undefined
  if (patch.reasoningEffort === undefined) {
    reasoningEffort = changed ? undefined : (cur.reasoningEffort ?? undefined)
  } else if (patch.reasoningEffort === null) {
    reasoningEffort = undefined
  } else {
    if (!isEffort(patch.reasoningEffort)) throw new Error("推理强度档位无效")
    reasoningEffort = patch.reasoningEffort
  }
  let contextWindowLimit: number | undefined
  if (patch.contextWindowLimit === undefined) {
    const prevLimit = cur.contextWindowLimit
    if (changed && modelInfo.contextWindow === null) {
      contextWindowLimit = undefined
    } else if (typeof prevLimit === "number" && typeof modelInfo.contextWindow === "number" && modelInfo.contextWindow < requiredDeclaredForLimit(prevLimit)) {
      contextWindowLimit = [1048576, 524288, 262144].find((preset) => MIN_DECLARED_FOR_PRESET[preset as ContextWindowPreset] <= modelInfo.contextWindow!)
    } else {
      contextWindowLimit = prevLimit ?? undefined
    }
  } else if (patch.contextWindowLimit === null) {
    contextWindowLimit = undefined
  } else {
    if (!positive(patch.contextWindowLimit)) throw new Error("上下文窗口上限必须是正安全整数或 null")
    contextWindowLimit = patch.contextWindowLimit
  }
  let maxOutputTokens: number | undefined
  if (patch.maxOutputTokens === undefined) {
    const prevMax = cur.maxOutputTokens
    if (changed && (modelInfo.maxOutputTokens === null || modelInfo.maxOutputTokens === undefined)) {
      maxOutputTokens = undefined
    } else if (typeof prevMax === "number") {
      maxOutputTokens = typeof modelInfo.maxOutputTokens === "number" ? Math.min(prevMax, modelInfo.maxOutputTokens) : prevMax
    }
  } else if (patch.maxOutputTokens === null) {
    maxOutputTokens = undefined
  } else {
    if (!isValidMaxOutputTokens(patch.maxOutputTokens)) throw new Error(`最大输出 Token 上限必须是 1–${MAX_OUTPUT_TOKENS} 的整数或 null`)
    maxOutputTokens = patch.maxOutputTokens
  }
  const auxiliaryModel = patch.auxiliaryModel === undefined
    ? (cur.auxiliaryModel ?? undefined)
    : (parseAuxiliaryModel(patch.auxiliaryModel, true) ?? undefined)
  return {
    provider, model, region, baseURL,
    ...(displayName ? { modelName: displayName } : {}), ...(fastModel ? { fastModel } : {}), ...(auxiliaryModel ? { auxiliaryModel } : {}),
    ...(protocol ? { protocol } : {}), ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(contextWindowLimit !== undefined ? { contextWindowLimit } : {}), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    modelInfo, imageInputEnabled, declarationBinding,
  }
}
export function saveSettings(patch: Partial<Settings>): Settings {
  writeJson("settings.json", computePatchedSettings(patch, undefined, true), 0o600)
  return getSettings()
}

type Creds = Record<string, string>
const CREDENTIAL_MAX_BYTES = 64 * 1024
const CREDENTIAL_LOCK_TIMEOUT_MS = 3000
const CREDENTIAL_LOCK_POLL_MS = 15
const CREDENTIAL_LOCK_STALE_MS = 15000
const RESERVED_CREDENTIAL_KEYS = new Set(["__proto__", "constructor", "prototype"])
const LOCK_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number) {
  try {
    Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* 降级短自旋 */ }
  }
}

function isProcessDead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function readLockMetadata(lockPath: string): { pid?: number; at?: number } | null {
  let fd: number | undefined
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    fd = openSync(lockPath, flags)
    const st = fstatSync(fd, { bigint: true })
    if (!st.isFile() || st.size > 512n) return null
    const buf = Buffer.alloc(512)
    let len = 0
    let count: number
    while (len < buf.length && (count = readSync(fd, buf, len, buf.length - len, len)) > 0) len += count
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len)))
    if (!object(parsed)) return null
    return {
      pid: typeof parsed.pid === "number" ? parsed.pid : undefined,
      at: typeof parsed.at === "number" ? parsed.at : undefined,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new CredentialStoreError("symlink", "凭据锁路径异常，拒绝写入 credentials.json", 409)
    }
    return null
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

function withCredentialLock<T>(fn: () => T): T {
  let root: string
  try {
    root = dataDir()
  } catch {
    throw new CredentialStoreError("unsafe_dir", "凭据目录路径不安全，拒绝写入 credentials.json", 409)
  }
  let dirStat: BigIntStats
  try {
    dirStat = lstatSync(root, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CredentialStoreError("unreadable", "无法访问凭据目录，拒绝写入 credentials.json", 409)
    }
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      dirStat = lstatSync(root, { bigint: true })
    } catch {
      throw new CredentialStoreError("unreadable", "无法创建凭据目录，请检查访问权限", 409)
    }
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new CredentialStoreError("unsafe_dir", "凭据目录路径不安全，拒绝写入 credentials.json", 409)
  }

  const lockPath = path.join(root, ".credentials.lock")
  const reapPath = path.join(root, ".credentials.reap.lock")
  const deadline = Date.now() + CREDENTIAL_LOCK_TIMEOUT_MS
  const createFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)

  while (true) {
    let fd: number | undefined
    try {
      fd = openSync(lockPath, createFlags, 0o600)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ELOOP") {
        throw new CredentialStoreError("symlink", "凭据锁路径异常，拒绝写入 credentials.json", 409)
      }
      if (code !== "EEXIST") {
        throw new CredentialStoreError("unreadable", "无法创建凭据写入锁，请检查数据目录权限", 409)
      }
      let existing: BigIntStats
      try {
        existing = lstatSync(lockPath, { bigint: true })
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === "ENOENT") continue
        throw new CredentialStoreError("unreadable", "无法检查凭据写入锁状态", 409)
      }
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new CredentialStoreError("symlink", "凭据锁路径异常，拒绝写入 credentials.json", 409)
      }
      const meta = readLockMetadata(lockPath)
      const ageMs = meta?.at !== undefined ? Date.now() - meta.at : Date.now() - Number(existing.mtimeMs)
      const deadOwner = meta?.pid !== undefined && Number.isSafeInteger(meta.pid) && meta.pid > 0 && meta.pid !== process.pid && isProcessDead(meta.pid)
      if (ageMs > CREDENTIAL_LOCK_STALE_MS || deadOwner) {
        let reapFd: number | undefined
        try {
          reapFd = openSync(reapPath, createFlags, 0o600)
          closeSync(reapFd); reapFd = undefined
          try {
            const cur = lstatSync(lockPath, { bigint: true })
            if (cur.dev === existing.dev && cur.ino === existing.ino && cur.isFile() && !cur.isSymbolicLink()) {
              unlinkSync(lockPath)
            }
          } finally {
            try { unlinkSync(reapPath) } catch {}
          }
          continue
        } catch (reapErr) {
          if (reapFd !== undefined) try { closeSync(reapFd) } catch {}
          if ((reapErr as NodeJS.ErrnoException).code === "EEXIST") {
            try {
              const rs = lstatSync(reapPath, { bigint: true })
              if (rs.isFile() && !rs.isSymbolicLink() && Date.now() - Number(rs.mtimeMs) > CREDENTIAL_LOCK_STALE_MS) {
                try { unlinkSync(reapPath) } catch {}
              }
            } catch {}
          }
        }
      }
      if (Date.now() >= deadline) {
        throw new CredentialStoreError("locked", "凭据文件正被其他进程写入，请稍后重试", 409)
      }
      sleepSync(CREDENTIAL_LOCK_POLL_MS)
      continue
    }

    let lockStat: BigIntStats | undefined
    try {
      try {
        lockStat = fstatSync(fd, { bigint: true })
        const payload = Buffer.from(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8")
        let written = 0
        while (written < payload.length) written += writeSync(fd, payload, written, payload.length - written)
      } finally {
        try { closeSync(fd) } catch {}
      }
      return fn()
    } finally {
      try {
        const cur = lstatSync(lockPath, { bigint: true })
        if (!lockStat || (cur.dev === lockStat.dev && cur.ino === lockStat.ino && cur.isFile() && !cur.isSymbolicLink())) {
          unlinkSync(lockPath)
        }
      } catch {}
    }
  }
}

function validateCredentialStats(st: BigIntStats): CredentialStoreError | undefined {
  if (st.isSymbolicLink()) {
    return new CredentialStoreError("symlink", "credentials.json 不能是符号链接，已阻止读取或覆盖原文件", 409)
  }
  if (!st.isFile()) {
    return new CredentialStoreError("invalid_type", "credentials.json 不是普通文件，已阻止读取或覆盖", 409)
  }
  if (process.platform !== "win32") {
    if (st.nlink !== 1n) {
      return new CredentialStoreError("unsafe_link", "credentials.json 存在多余硬链接，已阻止读取或覆盖", 409)
    }
    if ((st.mode & 0o077n) !== 0n) {
      return new CredentialStoreError("insecure_permissions", "credentials.json 文件权限过宽（允许其他用户访问），存在泄露风险。请执行 chmod 600 收紧权限后重试", 409)
    }
  }
  if (st.size > BigInt(CREDENTIAL_MAX_BYTES)) {
    return new CredentialStoreError("too_large", "credentials.json 文件过大（上限 64 KiB），已阻止读取或覆盖", 409)
  }
  return undefined
}

function readCredentialsState(): { ok: true; creds: Creds; exists: boolean } | { ok: false; error: CredentialStoreError } {
  let root: string
  try {
    root = dataDir()
  } catch {
    return { ok: false, error: new CredentialStoreError("unsafe_dir", "凭据目录路径不安全，无法读取 credentials.json", 409) }
  }
  let dirStat: BigIntStats
  try {
    dirStat = lstatSync(root, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, creds: {}, exists: false }
    return { ok: false, error: new CredentialStoreError("unreadable", "无法读取凭据目录，请检查访问权限", 409) }
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { ok: false, error: new CredentialStoreError("unsafe_dir", "凭据目录路径不安全，无法读取 credentials.json", 409) }
  }

  const filename = path.join(root, "credentials.json")
  let initial: BigIntStats
  try {
    initial = lstatSync(filename, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, creds: {}, exists: false }
    return { ok: false, error: new CredentialStoreError("unreadable", "无法读取凭据文件 credentials.json，请检查访问权限", 409) }
  }
  const initialError = validateCredentialStats(initial)
  if (initialError) return { ok: false, error: initialError }

  let fd: number | undefined
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    try {
      fd = openSync(filename, flags)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return { ok: true, creds: {}, exists: false }
      if (code === "ELOOP") {
        return { ok: false, error: new CredentialStoreError("symlink", "credentials.json 不能是符号链接，已阻止读取或覆盖原文件", 409) }
      }
      return { ok: false, error: new CredentialStoreError("unreadable", "无法读取凭据文件 credentials.json，请检查访问权限", 409) }
    }

    const opened = fstatSync(fd, { bigint: true })
    const openedError = validateCredentialStats(opened)
    if (openedError) return { ok: false, error: openedError }
    if (opened.dev !== initial.dev || opened.ino !== initial.ino) {
      return { ok: false, error: new CredentialStoreError("unreadable", "credentials.json 在读取过程中发生变化，请重试", 409) }
    }

    const buffer = Buffer.alloc(CREDENTIAL_MAX_BYTES + 1)
    let length = 0
    let count: number
    while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, length)) > 0) {
      length += count
    }
    const after = fstatSync(fd, { bigint: true })
    if (length > CREDENTIAL_MAX_BYTES || BigInt(length) !== opened.size || after.size !== opened.size) {
      return {
        ok: false,
        error: length > CREDENTIAL_MAX_BYTES
          ? new CredentialStoreError("too_large", "credentials.json 文件过大（上限 64 KiB），已阻止读取或覆盖", 409)
          : new CredentialStoreError("unreadable", "credentials.json 在读取过程中发生变化，请重试", 409),
      }
    }

    let parsed: unknown
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, error: new CredentialStoreError("invalid_json", "credentials.json 格式损坏或不是有效 UTF-8 JSON，已阻止读取与覆盖以保护原有内容", 409) }
    }

    if (!object(parsed) || !Object.values(parsed).every((value) => typeof value === "string")) {
      return { ok: false, error: new CredentialStoreError("invalid_format", "credentials.json 必须是字符串键值对对象，已阻止读取与覆盖以保护原有内容", 409) }
    }

    const clean: Creds = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (!RESERVED_CREDENTIAL_KEYS.has(k) && typeof v === "string") clean[k] = v
    }
    return { ok: true, creds: clean, exists: true }
  } catch (error) {
    if (error instanceof CredentialStoreError) return { ok: false, error }
    return { ok: false, error: new CredentialStoreError("unreadable", "无法读取凭据文件 credentials.json，请检查访问权限", 409) }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

function envKeyFor(prov: Provider): { name: string; key: string } | undefined {
  for (const name of prov.envKeys) {
    const v = process.env[name]
    if (v) return { name, key: v }
  }
  return undefined
}

export function readApiKeyFor(p: Provider | string): { key?: string; source?: "env" | "file"; envVar?: string; error?: CredentialStoreError } {
  const prov = typeof p === "string" ? resolveProviderById(p) : p
  if (!prov) return {}
  const state = readCredentialsState()
  if (state.ok) {
    const v = Object.hasOwn(state.creds, prov.id) ? state.creds[prov.id] : undefined
    if (v) return { key: v, source: "file" }
  }
  const env = envKeyFor(prov)
  if (env) return { key: env.key, source: "env", envVar: env.name }
  if (!state.ok) return { error: state.error }
  return {}
}

export function apiKeyFor(p: Provider | string): { key?: string; source?: "env" | "file" } {
  const res = readApiKeyFor(p)
  return res.key && res.source ? { key: res.key, source: res.source } : {}
}

function removeStoredApiKey(providerId: string) {
  withCredentialLock(() => {
    const state = readCredentialsState()
    if (!state.ok) throw state.error
    if (!state.exists || !Object.hasOwn(state.creds, providerId)) return
    const next: Creds = {}
    for (const [k, v] of Object.entries(state.creds)) {
      if (k !== providerId) next[k] = v
    }
    writeJson("credentials.json", next, 0o600)
  })
}

export function validateApiKey(key: unknown): string {
  if (typeof key !== "string") throw new Error("密钥格式不正确")
  const k = key.trim()
  if (k.length < 8 || !isPrintableAsciiNoSpace(k)) throw new Error("密钥格式不正确")
  return k
}

export function saveApiKey(providerId: string, key: string) {
  const prov = resolveProviderById(providerId)
  if (!prov) throw new Error("未知厂商")
  const k = validateApiKey(key)
  withCredentialLock(() => {
    const state = readCredentialsState()
    if (!state.ok) throw state.error
    writeJson("credentials.json", { ...state.creds, [providerId]: k }, 0o600)
  })
}

export function deleteApiKey(providerId: string) {
  const prov = resolveProviderById(providerId)
  if (!prov) throw new Error("未知厂商")
  removeStoredApiKey(providerId)
}

function resolveUpstreamFromSettings(s: Settings) {
  const p = resolveProviderById(s.provider)!
  const proto = s.protocol ?? providerDefaultProtocol(p)
  const regionBase = providerBaseURL(p, proto, s.region)
  const baseURL = s.baseURL ?? regionBase
  const context = process.env.KAUSAL_MODEL_CONTEXT ?? process.env.KILLSTATA_MODEL_CONTEXT
  const image = process.env.KAUSAL_MODEL_IMAGES ?? process.env.KILLSTATA_MODEL_IMAGES
  if (context !== undefined && (!/^[1-9][0-9]*$/.test(context) || !positive(Number(context)))) throw new Error("KAUSAL_MODEL_CONTEXT / KILLSTATA_MODEL_CONTEXT 必须是十进制正安全整数")
  if (image !== undefined && !["0", "1", "true", "false"].includes(image)) throw new Error("KAUSAL_MODEL_IMAGES / KILLSTATA_MODEL_IMAGES 仅接受0/1/true/false")
  const declaredWindow = s.modelInfo.contextWindow
  const limitWindow = s.contextWindowLimit ?? null
  const effectiveWindow = limitWindow !== null && declaredWindow !== null ? Math.min(limitWindow, declaredWindow) : (limitWindow ?? declaredWindow)
  return { provider: p, settings: s, baseURL: envUpstreamBaseURLFor(p.id) ?? baseURL,
    contextWindow: context === undefined ? effectiveWindow : Number(context),
    images: image === undefined ? s.imageInputEnabled : image === "1" || image === "true" }
}

export function resolveUpstreamConfig() {
  return resolveUpstreamFromSettings(getSettings())
}

export function resolveUpstream() {
  const u = resolveUpstreamConfig()
  return { provider: u.provider, settings: u.settings, baseURL: u.baseURL, apiKey: apiKeyFor(u.provider).key,
    contextWindow: u.contextWindow, images: u.images }
}

export type AuxiliaryTarget = {
  source: "auxiliary" | "primary"; provider: Provider; providerId: string; model: string
  protocol: ModelProtocol; region: string; baseURL: string; configured: boolean
}

/** 解析共享辅助模型目标（绝不返回密钥）：若已配置 auxiliaryModel 且厂商可用，则返回该目标，否则回退至主模型。 */
export function resolveAuxiliaryTarget(settingsOverride?: Settings): AuxiliaryTarget {
  const u = settingsOverride ? resolveUpstreamFromSettings(settingsOverride) : resolveUpstreamConfig()
  const primaryProto = u.settings.protocol ?? providerDefaultProtocol(u.provider)
  const aux = parseAuxiliaryModel(u.settings.auxiliaryModel, false)
  if (aux) {
    const auxProv = resolveProviderById(aux.providerId)
    if (auxProv && (!!apiKeyFor(auxProv).key || auxProv.requiresApiKey === false)) {
      const samePrimary = auxProv.id === u.provider.id
      const protocol = samePrimary ? primaryProto : providerDefaultProtocol(auxProv)
      const region = samePrimary ? u.settings.region : auxProv.regions[0]!.id
      const baseURL = samePrimary ? u.baseURL : providerBaseURL(auxProv, protocol, region)
      return { source: "auxiliary", provider: auxProv, providerId: auxProv.id, model: aux.model, protocol, region, baseURL, configured: true }
    }
  }
  const configured = !!apiKeyFor(u.provider).key || u.provider.requiresApiKey === false
  return { source: "primary", provider: u.provider, providerId: u.provider.id, model: u.settings.model, protocol: primaryProto, region: u.settings.region, baseURL: u.baseURL, configured }
}

export type ThreadStoredSettings = StoredSettings

/** 校验并解析单线程模型切换补丁，绝不写入或覆写全局 settings.json；支持基于该线程已有覆写叠加局部补丁。 */
export function resolveThreadSettingsPatch(patch: Partial<Settings>, baseStored?: ThreadStoredSettings) {
  const stored = computePatchedSettings(patch, baseStored)
  const u = resolveUpstreamFromSettings(effectiveSettingsFromStored(stored))
  return { provider: u.provider, settings: u.settings, stored, baseURL: u.baseURL, apiKey: apiKeyFor(u.provider).key,
    contextWindow: u.contextWindow, images: u.images }
}

export const DEFAULT_REASONING_MAX_OUTPUT_TOKENS = 32_768
const REASONING_MODEL_RE =
  /(?:^|[/:_-])(?:reasoner|r1|thinking|qwq|o1|o3|o4|deepseek-flash|deepseek-v4|minimax-m4|minimax-m3\.1|glm-5|hunyuan-t1|step-r1|kimi-k2-thinking|grok-3-mini)(?:$|[/:_.-])/i

export function isReasoningModelActive(
  exec: { reasoningDialect: ReasoningDialect; reasoningEffort: ReasoningEffort | null },
  modelId: string,
): boolean {
  if (exec.reasoningDialect === "none" || exec.reasoningEffort === "off") return false
  return exec.reasoningEffort !== null || REASONING_MODEL_RE.test(modelId)
}

export function resolveEffectiveMaxOutputTokens(u: Pick<ReturnType<typeof resolveUpstreamConfig>, "provider" | "settings">): number | undefined {
  const configured = u.settings.maxOutputTokens ?? null
  const declared = u.settings.modelInfo.maxOutputTokens ?? null
  const providerCap = typeof u.provider.maxOutputTokens === "number" && positive(u.provider.maxOutputTokens) ? u.provider.maxOutputTokens : null
  const exec = resolveUpstreamExecution(u)
  if (configured !== null && declared !== null) return Math.min(configured, declared)
  if (configured !== null) return configured
  if (isReasoningModelActive(exec, u.settings.model)) {
    const ceiling = declared ?? providerCap ?? DEFAULT_REASONING_MAX_OUTPUT_TOKENS
    return Math.min(DEFAULT_REASONING_MAX_OUTPUT_TOKENS, ceiling)
  }
  if (exec.protocol === "anthropic-messages" && declared !== null) return Math.min(8192, declared)
  return undefined
}

export const defaultReasoningEffortForModel = (providerId: string, modelId: string): ReasoningEffort | null => providerId === "minimax" && /^deepseek-flash$/i.test(modelId.trim()) ? "low" : null
export function resolveUpstreamExecution(u: Pick<ReturnType<typeof resolveUpstreamConfig>, "provider" | "settings">) {
  const protocol: ModelProtocol = u.settings.protocol ?? providerDefaultProtocol(u.provider)
  const reasoningEffort: ReasoningEffort | null = u.settings.reasoningEffort ?? defaultReasoningEffortForModel(u.provider.id, u.settings.model)
  const reasoningDialect: ReasoningDialect = u.provider.reasoningDialect ?? (protocol === "anthropic-messages" ? "anthropic-adaptive" : "none")
  return { protocol, reasoningEffort, reasoningDialect }
}

export function upstreamRuntimeFields(u: Pick<ReturnType<typeof resolveUpstreamConfig>, "provider" | "settings">) {
  const exec = resolveUpstreamExecution(u)
  if (exec.protocol === "openai-completions" && exec.reasoningEffort === null) {
    return { reasoningDialect: exec.reasoningDialect }
  }
  return exec
}

/** 对外视图：只说明是否已配置、来源与可写性，绝不含密钥。 */
export function publicSettings() {
  const s = getSettings()
  const credState = readCredentialsState()
  return {
    ...s,
    fastModel: s.fastModel ?? null,
    resolvedFastModel: resolveFastModel(s.provider, s.model, s.fastModel),
    auxiliaryModel: s.auxiliaryModel ?? null,
    ...(!credState.ok ? { credentialsError: credState.error.message } : {}),
    providers: listAllProviders().map((p) => {
      const fileKey = credState.ok && Object.hasOwn(credState.creds, p.id) ? credState.creds[p.id] : undefined
      const env = fileKey ? undefined : envKeyFor(p)
      const key = (fileKey || undefined) ?? env?.key
      const source: "env" | "file" | null = fileKey ? "file" : env ? "env" : null
      return {
        id: p.id, name: p.name, category: p.category, status: p.status,
        builtin: p.builtin !== false, requiresApiKey: p.requiresApiKey !== false,
        ...(p.apiKeyURL ? { apiKeyURL: p.apiKeyURL } : {}), ...(p.aliases?.length ? { aliases: p.aliases } : {}),
        notes: p.notes, regions: p.regions, defaultModel: p.defaultModel,
        protocols: providerProtocols(p), defaultProtocol: providerDefaultProtocol(p),
        ...(p.protocolBaseURLs ? { protocolBaseURLs: p.protocolBaseURLs } : {}),
        ...(p.reasoningDialect ? { reasoningDialect: p.reasoningDialect } : {}),
        configured: !!key || (p.requiresApiKey === false && s.provider === p.id), source, writable: true,
      }
    }),
  }
}
export const hasSettingsFile = () => existsSync(file("settings.json"))

// 自检专用的私有读取；不改变普通研究的凭据语义，不缓存或写出secret。
type ProbeCredentialInfo = { availability: "available" | "unavailable"; configured: boolean; source: "env" | "file" | null; generation: string | null }
type ProbeCredential = ProbeCredentialInfo & { key?: string }
const PROBE_CREDENTIAL_BYTES = 64 * 1024
const probeStamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String)
const sameProbeStamp = (a: BigIntStats, b: BigIntStats) => probeStamp(a).every((v, i) => v === probeStamp(b)[i])
const probeFile = (s: BigIntStats) => isSecureFileStat(s, 0o600) && s.size <= BigInt(PROBE_CREDENTIAL_BYTES)
const probeGeneration = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
const missingProbeCredential = (): ProbeCredential => ({ availability: "available", configured: false, source: null, generation: null })
const badProbeCredential = (): ProbeCredential => ({ availability: "unavailable", configured: false, source: "file", generation: null })

function readProbeCredential(providerId: string, bootId: string): ProbeCredential {
  if (typeof providerId !== "string" || typeof bootId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(bootId)) {
    return { availability: "unavailable", configured: false, source: null, generation: null }
  }
  const provider = providerById(providerId) ?? (/^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(providerId) ? resolveProviderById(providerId) : undefined)
  if (!provider) return { availability: "unavailable", configured: false, source: null, generation: null }
  for (const name of provider.envKeys) {
    const key = process.env[name]
    // env在同boot内热改不构成可靠代次；产品API不提供该操作。
    if (typeof key === "string" && key !== "") return { availability: "available", configured: true, source: "env", generation: probeGeneration(["probe-credential-v1", "env", providerId, name, bootId]), key }
  }
  let fd: number | undefined, result = badProbeCredential()
  try {
    const root = gatewayDataRoot() ?? configuredDataDir(), filename = path.join(root, "credentials.json")
    let directory: BigIntStats, initial: BigIntStats
    try { directory = lstatSync(root, { bigint: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingProbeCredential(); throw error }
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw Error("unsafe credential directory")
    try { initial = lstatSync(filename, { bigint: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingProbeCredential(); throw error }
    if (!probeFile(initial)) throw Error("unsafe credential file")
    fd = openSync(filename, SAFE_READ_OPEN_FLAGS)
    const before = fstatSync(fd, { bigint: true })
    if (!probeFile(before) || !sameProbeStamp(initial, before)) throw Error("credential file changed")
    const buffer = Buffer.alloc(PROBE_CREDENTIAL_BYTES + 1); let length = 0, count: number
    while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += count
    const after = fstatSync(fd, { bigint: true }), current = lstatSync(filename, { bigint: true }), currentDirectory = lstatSync(root, { bigint: true })
    if (length > PROBE_CREDENTIAL_BYTES || BigInt(length) !== before.size || !probeFile(after) || !probeFile(current) || !sameProbeStamp(before, after) || !sameProbeStamp(after, current) || !currentDirectory.isDirectory() || currentDirectory.isSymbolicLink() || currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino) throw Error("credential file changed")
    const values: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)))
    if (!object(values) || !Object.values(values).every(value => typeof value === "string")) throw Error("invalid credential object")
    const key = Object.hasOwn(values, providerId) ? values[providerId] as string : ""
    result = { availability: "available", configured: key !== "", source: "file", generation: probeGeneration(["probe-credential-v1", "file", providerId, ...probeStamp(after)]), ...(key !== "" ? { key } : {}) }
  } catch { /* 有限unavailable，不向调用者返回正文、路径或原始error。 */ }
  finally { if (fd !== undefined) try { closeSync(fd) } catch { result = badProbeCredential() } }
  return result
}

export function captureProbeCredential(providerId: string, bootId: string): ProbeCredential { return readProbeCredential(providerId, bootId) }
export function probeCredentialInfo(providerId: string, bootId: string): ProbeCredentialInfo {
  const { availability, configured, source, generation } = readProbeCredential(providerId, bootId)
  return { availability, configured, source, generation }
}

