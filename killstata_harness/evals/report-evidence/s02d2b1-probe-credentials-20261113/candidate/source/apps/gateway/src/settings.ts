// 模型设置与凭据。凭据文件 0600，优先级低于环境变量；任何对外接口都不返回密钥。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { dataDir } from "./env"
import { providerById, providers, type Provider } from "./providers"
import type { ModelDeclaration } from "../../../packages/contract/src"

export type ModelInfo = ModelDeclaration
export type Settings = { provider: string; model: string; region: string; baseURL?: string; modelInfo: ModelInfo; imageInputEnabled: boolean }
const file = (n: string) => path.join(dataDir(), n)

function writeJson(name: string, value: unknown, mode: number) {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 })
  const tmp = file(name) + "." + process.pid + ".tmp"
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode }); chmodSync(tmp, mode); renameSync(tmp, file(name))
}
const readJson = <T,>(name: string, fallback: T): T => { try { return JSON.parse(readFileSync(file(name), "utf8")) as T } catch { return fallback } }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0
const unknownInfo = (): ModelInfo => ({ contextWindow: null, images: null })
type StoredSettings = Settings & { declarationBinding: string | null | undefined }
const configuredBase = (s: Pick<Settings, "provider" | "region" | "baseURL">) => {
  const p = providerById(s.provider)!
  return s.baseURL ?? (p.regions.find((r) => r.id === s.region) ?? p.regions[0]!).baseURL
}
// 仅绑定路由来源，不包含API key，不公开，也不作为认证或能力验证证明。
const declarationHash = (provider: string, model: string, region: string, base: string) => createHash("sha256").update(JSON.stringify([provider, model, region, base])).digest("hex")
function modelName(value: unknown): string {
  if (typeof value !== "string" || !value || value.trim() !== value) throw new Error("模型名称不能为空或包含首尾空白")
  return value
}
function declaration(value: unknown, strict: boolean): ModelInfo {
  if (value === undefined) return unknownInfo()
  const valid = object(value) && (value.contextWindow === null || positive(value.contextWindow)) && (value.images === null || typeof value.images === "boolean")
  if (!valid) { if (strict) throw new Error("模型声明须包含合法正整数或null窗口、布尔或null图片声明"); return unknownInfo() }
  return { contextWindow: value.contextWindow as number | null, images: value.images as boolean | null }
}
function storedSettings(): StoredSettings {
  const raw = readJson<unknown>("settings.json", {}), s = object(raw) ? raw : {}
  const provider = typeof s.provider === "string" ? providerById(s.provider)?.id ?? "deepseek" : "deepseek", p = providerById(provider)!
  const model = modelName(s.model === undefined ? p.defaultModel : s.model)
  const region = typeof s.region === "string" ? s.region : p.regions[0]!.id
  const declarationBinding = !Object.hasOwn(s, "declarationBinding") ? undefined : typeof s.declarationBinding === "string" && /^[a-f0-9]{64}$/.test(s.declarationBinding) ? s.declarationBinding : null
  return { provider, model, region, baseURL: typeof s.baseURL === "string" && s.baseURL ? s.baseURL : undefined, modelInfo: declaration(s.modelInfo, false), imageInputEnabled: typeof s.imageInputEnabled === "boolean" ? s.imageInputEnabled : false, declarationBinding }
}
export function getSettings(): Settings {
  const { declarationBinding, ...s } = storedSettings()
  // 环境覆盖是运行配置；不能继承另一model/endpoint的旧声明和默认启用。
  const model = process.env.KILLSTATA_MODEL === undefined ? s.model : modelName(process.env.KILLSTATA_MODEL)
  const base = configuredBase(s)
  const binding = declarationBinding === undefined ? declarationHash(s.provider, s.model, s.region, base) : declarationBinding
  const changed = binding !== declarationHash(s.provider, model, s.region, process.env.UPSTREAM_BASE_URL ?? base)
  return { ...s, model, ...(changed ? { modelInfo: unknownInfo(), imageInputEnabled: false } : {}) }
}
export function saveSettings(patch: Partial<Settings>): Settings {
  if (!object(patch)) throw new Error("设置必须是对象")
  const { declarationBinding: previousBinding, ...cur } = storedSettings(), provider = patch.provider === undefined ? cur.provider : patch.provider
  const p = typeof provider === "string" ? providerById(provider) : undefined; if (!p) throw new Error("未知厂商")
  const changedProvider = provider !== cur.provider
  const model = modelName(patch.model === undefined ? changedProvider ? p.defaultModel : cur.model : patch.model)
  const region = patch.region === undefined ? changedProvider ? p.regions[0]!.id : cur.region : patch.region
  if (typeof region !== "string" || !p.regions.some((r) => r.id === region)) throw new Error("未知厂商站点")
  let baseURL = patch.baseURL === undefined ? changedProvider ? undefined : cur.baseURL : patch.baseURL
  if (typeof baseURL !== "string" && baseURL !== undefined) throw new Error("地址必须是 http(s)")
  if (baseURL === "") baseURL = undefined
  if (baseURL) { const u = new URL(baseURL); if (!/^https?:$/.test(u.protocol)) throw new Error("地址必须是 http(s)") }
  const sourceBase = patch.baseURL !== undefined && baseURL !== undefined ? baseURL : process.env.UPSTREAM_BASE_URL ?? configuredBase({ provider, region, baseURL })
  const declarationBinding = declarationHash(provider, model, region, sourceBase)
  const oldBinding = previousBinding === undefined ? declarationHash(cur.provider, cur.model, cur.region, configuredBase(cur)) : previousBinding
  const changed = provider !== cur.provider || model !== cur.model || region !== cur.region || baseURL !== cur.baseURL || oldBinding !== declarationBinding
  const modelInfo = patch.modelInfo === undefined ? changed ? unknownInfo() : cur.modelInfo : declaration(patch.modelInfo, true)
  const imageInputEnabled = patch.imageInputEnabled === undefined ? changed ? false : cur.imageInputEnabled : patch.imageInputEnabled
  if (typeof imageInputEnabled !== "boolean") throw new Error("图片输入运行开关必须是布尔值")
  writeJson("settings.json", { provider, model, region, baseURL, modelInfo, imageInputEnabled, declarationBinding }, 0o600)
  return getSettings()
}

type Creds = Record<string, string>
const creds = () => readJson<Creds>("credentials.json", {})
export function apiKeyFor(p: Provider | string): { key?: string; source?: "env" | "file" } {
  const prov = typeof p === "string" ? providerById(p) : p; if (!prov) return {}
  for (const name of prov.envKeys) { const v = process.env[name]; if (v) return { key: v, source: "env" } }
  const v = creds()[prov.id]; return v ? { key: v, source: "file" } : {}
}
export function saveApiKey(providerId: string, key: string) {
  if (!providerById(providerId)) throw new Error("未知厂商")
  const k = key.trim(); if (k.length < 8 || /\s/.test(k)) throw new Error("密钥格式不正确")
  writeJson("credentials.json", { ...creds(), [providerId]: k }, 0o600)
}
export function deleteApiKey(providerId: string) { const c = creds(); delete c[providerId]; writeJson("credentials.json", c, 0o600) }

export function resolveUpstream() {
  const s = getSettings(); const p = providerById(s.provider)!
  const baseURL = s.baseURL ?? (p.regions.find((r) => r.id === s.region) ?? p.regions[0]!).baseURL
  const context = process.env.KILLSTATA_MODEL_CONTEXT, image = process.env.KILLSTATA_MODEL_IMAGES
  if (context !== undefined && (!/^[1-9][0-9]*$/.test(context) || !positive(Number(context)))) throw new Error("KILLSTATA_MODEL_CONTEXT 必须是十进制正安全整数")
  if (image !== undefined && !["0", "1", "true", "false"].includes(image)) throw new Error("KILLSTATA_MODEL_IMAGES 仅接受0/1/true/false")
  return { provider: p, settings: s, baseURL: process.env.UPSTREAM_BASE_URL ?? baseURL, apiKey: apiKeyFor(p).key,
    contextWindow: context === undefined ? s.modelInfo.contextWindow : Number(context),
    images: image === undefined ? s.imageInputEnabled : image === "1" || image === "true" }
}

/** 对外视图：只说明是否已配置与来源，绝不含密钥。 */
export function publicSettings() {
  const s = getSettings()
  return { ...s, providers: providers.map((p) => { const k = apiKeyFor(p); return { id: p.id, name: p.name, status: p.status, notes: p.notes, regions: p.regions, defaultModel: p.defaultModel, configured: !!k.key, source: k.source ?? null } }) }
}
export const hasSettingsFile = () => existsSync(file("settings.json"))

// 自检专用的私有读取；不改变普通研究的凭据语义，不缓存或写出secret。
type ProbeCredentialInfo = { availability: "available" | "unavailable"; configured: boolean; source: "env" | "file" | null; generation: string | null }
type ProbeCredential = ProbeCredentialInfo & { key?: string }
const PROBE_CREDENTIAL_BYTES = 64 * 1024
const probeStamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String)
const sameProbeStamp = (a: BigIntStats, b: BigIntStats) => probeStamp(a).every((v, i) => v === probeStamp(b)[i])
const probeFile = (s: BigIntStats) => s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && (s.mode & 0o777n) === 0o600n && s.size <= BigInt(PROBE_CREDENTIAL_BYTES)
const probeGeneration = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
const missingProbeCredential = (): ProbeCredential => ({ availability: "available", configured: false, source: null, generation: null })
const badProbeCredential = (): ProbeCredential => ({ availability: "unavailable", configured: false, source: "file", generation: null })

function readProbeCredential(providerId: string, bootId: string): ProbeCredential {
  const provider = typeof providerId === "string" ? providerById(providerId) : undefined
  if (!provider || typeof bootId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(bootId)) return { availability: "unavailable", configured: false, source: null, generation: null }
  for (const name of provider.envKeys) {
    const key = process.env[name]
    // env在同boot内热改不构成可靠代次；产品API不提供该操作。
    if (typeof key === "string" && key !== "") return { availability: "available", configured: true, source: "env", generation: probeGeneration(["probe-credential-v1", "env", providerId, name, bootId]), key }
  }
  let fd: number | undefined, result = badProbeCredential()
  try {
    const root = dataDir(), filename = path.join(root, "credentials.json")
    let directory: BigIntStats, initial: BigIntStats
    try { directory = lstatSync(root, { bigint: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingProbeCredential(); throw error }
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw Error("unsafe credential directory")
    try { initial = lstatSync(filename, { bigint: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingProbeCredential(); throw error }
    if (!probeFile(initial)) throw Error("unsafe credential file")
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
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
