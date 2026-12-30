// 设置、厂商/凭据、模型发现、研究约定、排版与运行时环境路由。
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import type {
  MethodCatalogItem,
  ModelProtocol,
  PythonRuntimeStatusView,
  ReasoningEffort,
  RuntimeEnvironmentView,
  RuntimePackageEntry,
  RuntimePackageGroup,
  WorkspacePydepsEntry,
} from "../../../../packages/contract/src"
import { anthropicModelsURL } from "../../../../packages/model-adapter/src/translate-anthropic"
import { isDefaultApprovalPolicy, readDefaultApprovalPolicy, saveDefaultApprovalPolicy } from "../approval-policy"
import { sanitizedPythonEnv } from "../codex-home"
import { paths } from "../config"
import { ConventionsRevisionConflict, ConventionsTooLarge, MAX_CONVENTIONS_BYTES, readGlobalConventionsView, saveGlobalConventions } from "../conventions"
import { resolveDataDir } from "../env"
import { LocalFileError, revealDirectory } from "../local-files"
import { handleNetworkStorageRoutes } from "../network-storage"
import { handlePythonRuntimeRoutes, probePythonRuntime } from "../python-runtime"
import { providerBaseURL, providerDefaultProtocol, providerProtocols, type Provider } from "../providers"
import { redact } from "../redact"
import { readLockedCorePackages, readWorkspacePydepsManifest } from "../research-packages"
import {
  cleanHttpUrl,
  CredentialStoreError,
  deleteApiKey,
  deleteCustomProvider,
  getSettings,
  publicSettings,
  readApiKeyFor,
  resolveProviderById,
  resolveUpstream,
  saveApiKey,
  saveCustomProvider,
  saveSettings,
  validateApiKey,
} from "../settings"
import { loadUnifiedMethodCatalog } from "../statspai-tiers"
import { DEFAULT_TYPOGRAPHY, readGlobalTypography, saveGlobalTypography, TypographyValidationError } from "../typography"
import { listWorkspaces, workspaceExists, workspacePaths } from "../workspaces"
import {
  BoundedJsonError,
  type DiscoveredModel,
  FETCH_MODELS_BODY_LIMIT,
  fail,
  formatProviderHttpError,
  isKeylessProvider,
  json,
  type ModelListResult,
  readBoundedJson,
  readBoundedResponseText,
  type RouteContext,
} from "./context"

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000
const EFFORT_LEVELS = new Set<ReasoningEffort>(["off", "minimal", "low", "medium", "high", "max"])

export function createModelDiscovery() {
  const modelListCache = new Map<string, { at: number; models: DiscoveredModel[] }>()
  const modelListInFlight = new Map<string, Promise<ModelListResult>>()
  const modelCacheKey = (providerId: string, base: string, key: string, protocol: ModelProtocol) =>
    JSON.stringify([providerId, protocol, base.replace(/\/+$/, ""), createHash("sha256").update(key).digest("hex")])

  const cachedModels = (providerId: string, base: string, key: string, protocol: ModelProtocol = "openai-completions") => {
    const k = modelCacheKey(providerId, base, key, protocol)
    const hit = modelListCache.get(k)
    if (!hit) return undefined
    if (Date.now() - hit.at > MODEL_CACHE_TTL_MS) { modelListCache.delete(k); return undefined }
    return hit.models
  }

  const fetchModels = async (
    providerId: string,
    base: string,
    key: string,
    protocol: ModelProtocol = "openai-completions",
    options?: { skipCache?: boolean },
  ): Promise<ModelListResult> => {
    const skipCache = options?.skipCache === true
    const k = modelCacheKey(providerId, base, key, protocol)
    if (!skipCache) {
      const pending = modelListInFlight.get(k)
      if (pending) return pending
    }
    const task = (async (): Promise<ModelListResult> => {
      try {
        const prov = providerId ? resolveProviderById(providerId) : undefined
        const cleanBase = base.replace(/\/+$/, "")
        const officialBases = prov && prov.builtin !== false
          ? [
              ...(prov.regions.map((r) => r.baseURL) ?? []),
              ...Object.values(prov.protocolBaseURLs ?? {}).flatMap((m) => Object.values(m ?? {})),
            ].map((u) => u.replace(/\/+$/, ""))
          : []
        const query = officialBases.includes(cleanBase) && prov?.modelsQuery && !cleanBase.includes("?") ? prov.modelsQuery : ""
        const isAnthropic = protocol === "anthropic-messages"
        const targetURL = (isAnthropic ? anthropicModelsURL(cleanBase) : `${cleanBase}/models`) + query
        const reqHeaders: Record<string, string> = isAnthropic
          ? { ...(key ? { "x-api-key": key } : {}), "anthropic-version": "2023-06-01" }
          : { ...(key ? { authorization: `Bearer ${key}` } : {}) }
        let r = await fetch(targetURL, { headers: reqHeaders, redirect: "manual", signal: AbortSignal.timeout(20000) })
        // 部分内置厂商（如 DeepSeek、SCNet、智谱）的 Anthropic 端点不提供 /v1/models，仅同源回退其对应站点的官方 OpenAI /models 目录。
        if (!r.ok && r.status === 404 && isAnthropic && prov && prov.builtin !== false && officialBases.includes(cleanBase)) {
          const matchedRegionId = Object.entries(prov.protocolBaseURLs?.[protocol] ?? {}).find(([, u]) => u.replace(/\/+$/, "") === cleanBase)?.[0]
          const cleanOrigin = new URL(cleanBase).origin
          const candidates = [
            ...(matchedRegionId ? [providerBaseURL(prov, "openai-completions", matchedRegionId)] : []),
            ...prov.regions.map((reg) => reg.baseURL),
          ].map((u) => u.replace(/\/+$/, ""))
          const fallbackBase = candidates.find((cand) => cand !== cleanBase && new URL(cand).origin === cleanOrigin)
          if (fallbackBase) {
            const fallbackQuery = prov.modelsQuery && !fallbackBase.includes("?") ? prov.modelsQuery : ""
            const fallbackURL = `${fallbackBase}/models${fallbackQuery}`
            if (fallbackURL !== targetURL) {
              r = await fetch(fallbackURL, {
                headers: key ? { authorization: `Bearer ${key}` } : {},
                redirect: "manual",
                signal: AbortSignal.timeout(20000),
              })
            }
          }
        }
        if (!r.ok) {
          const errText = await readBoundedResponseText(r, FETCH_MODELS_BODY_LIMIT).catch(() => "")
          return { ok: false, status: r.status, error: formatProviderHttpError(r.status, errText, [key]) }
        }
        const rawJson = await readBoundedResponseText(r, FETCH_MODELS_BODY_LIMIT)
        const j: any = JSON.parse(rawJson), entries = j?.data ?? j?.models
        if (!Array.isArray(entries) || !entries.every((x: any) => x && typeof x.id === "string" && !!x.id && x.id.trim() === x.id && x.id.length <= 1000 && !/[\x00-\x1f\x7f]/.test(x.id))) {
          return { ok: false, error: "模型列表格式无效" }
        }
        const cleanName = (raw: unknown, fallback: string) => {
          if (typeof raw !== "string") return fallback
          const t = raw.trim()
          return t && t.length <= 200 && !/[\x00-\x1f\x7f]/.test(t) ? t : fallback
        }
        const posInt = (v: unknown): number | null => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null
        const parseImages = (x: any): boolean | null => {
          if (Array.isArray(x.input_modalities) && x.input_modalities.length > 0 && x.input_modalities.every((v: unknown) => typeof v === "string")) {
            return x.input_modalities.includes("image")
          }
          if (typeof x.capabilities?.image_input?.supported === "boolean") return x.capabilities.image_input.supported
          return null
        }
        const models: DiscoveredModel[] = entries.map((x: any) => {
          const contextWindow = posInt(x.context_window) ?? posInt(x.context_length) ?? posInt(x.max_input_tokens)
          const maxOutputTokens = posInt(x.max_output_tokens) ?? posInt(x.max_tokens)
          const rawSupported: ReasoningEffort[] = Array.isArray(x.effort?.supported_levels)
            ? x.effort.supported_levels.filter((v: unknown): v is ReasoningEffort => typeof v === "string" && EFFORT_LEVELS.has(v as ReasoningEffort))
            : []
          const supportedEfforts = rawSupported.length > 0 ? [...new Set(rawSupported)] : undefined
          const rawDef = x.effort?.default_level
          const defaultEffort = supportedEfforts && typeof rawDef === "string" && EFFORT_LEVELS.has(rawDef as ReasoningEffort)
            ? (rawDef as ReasoningEffort)
            : undefined
          return {
            id: x.id,
            name: cleanName(x.name ?? x.display_name, x.id),
            contextWindow,
            images: parseImages(x),
            ...(maxOutputTokens !== null ? { maxOutputTokens } : {}),
            ...(supportedEfforts ? { supportedEfforts } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
          }
        })
        if (!skipCache && models.length) modelListCache.set(k, { at: Date.now(), models })
        return { ok: true, models }
      } catch (e) { return { ok: false, error: redact("无法连接：" + (e as Error).message, [key]) } }
      finally { if (!skipCache) modelListInFlight.delete(k) }
    })()
    if (!skipCache) modelListInFlight.set(k, task)
    return task
  }

  return { cachedModels, fetchModels, clearModelListCache: () => modelListCache.clear() }
}

export async function handleSettingsRoutes(req: Request, url: URL, ctx: RouteContext): Promise<Response | null> {
  const p = url.pathname
  const m = req.method
  const { workers, selectedKey, experiment, reloadAllWorkersMcp, cachedModels, fetchModels, clearModelListCache } = ctx

  if (p === "/api/settings" && m === "GET") {
    return json({ ...publicSettings(), defaultApprovalPolicy: readDefaultApprovalPolicy() })
  }
  if (p === "/api/settings" && m === "PUT") {
    const b = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
    if (!b || typeof b !== "object" || Array.isArray(b)) return fail(400, "模型设置必须是对象")
    const hasApprovalPolicy = Object.hasOwn(b, "defaultApprovalPolicy")
    if (hasApprovalPolicy && !isDefaultApprovalPolicy(b.defaultApprovalPolicy)) {
      return fail(400, "defaultApprovalPolicy 只能是 ask、auto 或 workspace_auto")
    }
    const hasModelPatch = ["provider", "model", "modelName", "fastModel", "auxiliaryModel", "region", "baseURL", "protocol", "reasoningEffort", "contextWindowLimit", "maxOutputTokens", "modelInfo", "imageInputEnabled"].some((k) => Object.hasOwn(b, k))
    if (hasModelPatch) {
      try { saveSettings({ provider: b.provider, model: b.model, modelName: b.modelName, fastModel: b.fastModel, auxiliaryModel: b.auxiliaryModel, region: b.region, baseURL: b.baseURL, protocol: b.protocol, reasoningEffort: b.reasoningEffort, contextWindowLimit: b.contextWindowLimit, maxOutputTokens: b.maxOutputTokens, modelInfo: b.modelInfo, imageInputEnabled: b.imageInputEnabled }) }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL"); if ((e as NodeJS.ErrnoException).code) throw e; return fail(400, (e as Error).message) }
      for (const w of workers.values()) w.markConfigChanged()
    }
    if (hasApprovalPolicy) {
      const prevPolicy = readDefaultApprovalPolicy()
      const nextPolicy = saveDefaultApprovalPolicy(b.defaultApprovalPolicy)
      if ((prevPolicy === "workspace_auto") !== (nextPolicy === "workspace_auto")) {
        for (const w of workers.values()) w.markConfigChanged()
        await reloadAllWorkersMcp()
      }
    }
    return json({ ...publicSettings(), defaultApprovalPolicy: readDefaultApprovalPolicy() })
  }
  if (p === "/api/settings/providers" && m === "POST") {
    const b = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
    if (!b || typeof b !== "object" || Array.isArray(b)) return fail(400, "自定义厂商配置格式无效")
    try {
      const wasUnconfigured = !selectedKey() && !isKeylessProvider(resolveProviderById(getSettings().provider))
      const created = saveCustomProvider(b as any, "create")
      const wantsActivate = (b as Record<string, unknown>).activate === true || wasUnconfigured
      if (wantsActivate && created.defaultModel && (typeof (b as Record<string, unknown>).apiKey === "string" ? ((b as Record<string, unknown>).apiKey as string).trim().length > 0 : isKeylessProvider(created))) {
        try {
          saveSettings({ provider: created.id, model: created.defaultModel })
          for (const w of workers.values()) w.markConfigChanged()
        } catch {}
      }
      clearModelListCache()
      const view = publicSettings()
      const customProvider = view.providers.find((x) => x.id === created.id)
      return json({ ...view, customProvider }, 201)
    } catch (e) {
      if (e instanceof CredentialStoreError) return json({ error: e.message, code: e.code }, e.status)
      if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
      if ((e as NodeJS.ErrnoException).code) return fail(500, "保存厂商配置失败，请检查数据目录访问权限")
      return fail(400, (e as Error).message)
    }
  }
  const customProvMatch = /^\/api\/settings\/providers\/([^/]+)$/.exec(p)
  if (customProvMatch && (m === "PUT" || m === "DELETE")) {
    let provId: string
    try { provId = decodeURIComponent(customProvMatch[1]!) } catch { return fail(400, "自定义厂商标识格式无效") }
    if (m === "PUT") {
      const b = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
      if (!b || typeof b !== "object" || Array.isArray(b)) return fail(400, "自定义厂商配置格式无效")
      try {
        const updated = saveCustomProvider({ ...(b as any), id: provId }, "update")
        clearModelListCache()
        for (const w of workers.values()) w.markConfigChanged()
        const view = publicSettings()
        const customProvider = view.providers.find((x) => x.id === updated.id)
        return json({ ...view, customProvider })
      } catch (e) {
        if (e instanceof CredentialStoreError) return json({ error: e.message, code: e.code }, e.status)
        const msg = (e as Error).message
        if (msg === "自定义厂商不存在") return fail(404, msg)
        if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
        if ((e as NodeJS.ErrnoException).code) return fail(500, "更新厂商配置失败，请检查数据目录访问权限")
        return fail(400, msg)
      }
    }
    try {
      deleteCustomProvider(provId)
      clearModelListCache()
      for (const w of workers.values()) w.markConfigChanged()
      return json(publicSettings())
    } catch (e) {
      if (e instanceof CredentialStoreError) return json({ error: e.message, code: e.code }, e.status)
      const msg = (e as Error).message
      if (msg === "自定义厂商不存在") return fail(404, msg)
      if ((e as NodeJS.ErrnoException).code) return fail(500, "删除厂商配置失败，请检查数据目录访问权限")
      return fail(400, msg)
    }
  }
  if (p === "/api/settings/credentials" && m === "PUT") {
    const b = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
    if (!b || typeof b !== "object" || Array.isArray(b)) return fail(400, "凭据请求格式无效")
    const provider = (b as Record<string, unknown>).provider
    const apiKey = (b as Record<string, unknown>).apiKey
    if (typeof provider !== "string" || typeof apiKey !== "string") return fail(400, "凭据参数格式无效")
    try {
      const wasUnconfigured = !selectedKey() && !isKeylessProvider(resolveProviderById(getSettings().provider))
      saveApiKey(provider, apiKey)
      if (wasUnconfigured && apiKey.trim()) {
        const prov = resolveProviderById(provider)
        const firstModel = prov?.defaultModel?.trim()
        if (prov && firstModel) {
          try { saveSettings({ provider: prov.id, model: firstModel }) } catch {}
        }
      }
      clearModelListCache()
    } catch (e) {
      if (e instanceof CredentialStoreError) return json({ error: e.message, code: e.code }, e.status)
      if ((e as NodeJS.ErrnoException).code) return fail(500, "保存凭据失败，请检查数据目录访问权限")
      return fail(400, (e as Error).message)
    }
    for (const w of workers.values()) w.markConfigChanged()
    return json(publicSettings())
  }
  if (p === "/api/settings/credentials" && m === "DELETE") {
    const provider = url.searchParams.get("provider")?.trim() ?? ""
    try { deleteApiKey(provider); clearModelListCache() } catch (e) {
      if (e instanceof CredentialStoreError) return json({ error: e.message, code: e.code }, e.status)
      if ((e as NodeJS.ErrnoException).code) return fail(500, "移除凭据失败，请检查数据目录访问权限")
      return fail(400, (e as Error).message)
    }
    for (const w of workers.values()) w.markConfigChanged()
    return json(publicSettings())
  }
  if (p === "/api/settings/reveal-storage" && m === "POST") {
    try {
      const root = resolveDataDir()
      mkdirSync(root, { recursive: true })
      revealDirectory(root)
      return json({ ok: true })
    } catch (e) {
      if (e instanceof LocalFileError) return fail(e.status, e.message)
      return fail(500, "无法打开本地数据目录")
    }
  }
  if (p === "/api/conventions" && m === "GET") return json(readGlobalConventionsView())
  if (p === "/api/conventions" && m === "PUT") {
    const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} })) as any
    if (typeof body.text !== "string") return fail(400, "缺少 text")
    if (body.expectedRevision !== undefined && (typeof body.expectedRevision !== "number" || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)) {
      return fail(400, "expectedRevision 必须是非负整数")
    }
    try {
      const { revision } = saveGlobalConventions(body.text, body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : undefined)
      return json({ ok: true, revision })
    } catch (e) {
      if (e instanceof ConventionsRevisionConflict) return json({ error: e.message, code: e.code, currentRevision: e.currentRevision }, 409)
      if (e instanceof ConventionsTooLarge) return json({ error: e.message, code: "too_large", bytes: e.bytes, maxBytes: MAX_CONVENTIONS_BYTES }, 413)
      throw e
    }
  }
  if (p === "/api/typography" && m === "GET") {
    const saved = readGlobalTypography()
    return json({ configured: Boolean(saved), typography: saved ?? DEFAULT_TYPOGRAPHY })
  }
  if (p === "/api/typography" && m === "PUT") {
    const body = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
    try {
      const typography = saveGlobalTypography(body)
      return json({ ok: true, typography })
    } catch (e) {
      if (e instanceof TypographyValidationError) return fail(e.status, e.message)
      throw e
    }
  }
  const pythonRuntimeRes = await handlePythonRuntimeRoutes(req, url, () => {
    for (const w of ctx.workers.values()) w.markConfigChanged()
  })
  if (pythonRuntimeRes) return pythonRuntimeRes
  const netStorageRes = await handleNetworkStorageRoutes(req, url, {
    hasActiveTurns: () =>
      [...ctx.workers.values()].some((w) => w.hasActive()) ||
      [...ctx.verifications.values()].some((v) => v.hasPending()) ||
      [...ctx.researchBranches.values()].some((b) => b.hasPending()) ||
      ctx.runningMonteCarlo.size > 0 ||
      listWorkspaces().some((ws) => ctx.dataProfiles.hasPending(ws.id)),
    activeWorkerCount: () => [...ctx.workers.values()].filter((w) => w.isRunning()).length,
    activeTurnCount: () => [...ctx.workers.values()].reduce((n, w) => n + w.activeTurns().length, 0),
  })
  if (netStorageRes) return netStorageRes
  if (p === "/api/runtime/environment" && m === "GET") {
    const wsRaw = url.searchParams.get("workspaceId")?.trim() || null
    if (wsRaw && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw)) return fail(400, "项目标识格式无效")
    const wsId = wsRaw && workspaceExists(wsRaw) ? wsRaw : null
    let pythonRuntime: PythonRuntimeStatusView | undefined
    try {
      pythonRuntime = await probePythonRuntime({ forceRefresh: false })
    } catch {
      pythonRuntime = undefined
    }
    let pythonVersion: string | null = pythonRuntime?.activeVersion ?? null
    let pythonReady = pythonRuntime?.ready ?? false
    if (!pythonRuntime) {
      try {
        const res = await promisify(execFile)(paths.python, ["-c", "import sys; print(sys.version.split()[0])"], {
          env: sanitizedPythonEnv(), timeout: 3000, maxBuffer: 4096, windowsHide: process.platform === "win32",
        })
        const ver = String(res.stdout ?? "").trim()
        if (/^\d+\.\d+(?:\.\d+)?/.test(ver)) { pythonVersion = ver; pythonReady = true }
      } catch { pythonVersion = null; pythonReady = false }
    }
    const econSet = new Set(["pyfixest", "linearmodels", "statsmodels", "rdrobust", "scipy", "scikit-learn", "statspai"])
    const dataSet = new Set(["duckdb", "pyreadstat", "pyarrow", "pandas", "numpy"])
    const groupOf = (name: string): RuntimePackageGroup => econSet.has(name) ? "econometrics" : dataSet.has(name) ? "data" : "document"
    const locked = readLockedCorePackages(paths.engine)
    const corePackages: RuntimePackageEntry[] = Object.entries(locked).map(([name, version]) => ({ name, version, group: groupOf(name) }))
    const workspacePydeps: WorkspacePydepsEntry[] = []
    if (wsId) {
      const manifest = readWorkspacePydepsManifest(workspacePaths(wsId).root)
      if (manifest) {
        for (const entry of Object.values(manifest.packages)) {
          workspacePydeps.push({ name: entry.name, version: entry.version, requestedSpec: entry.requestedSpec, installedAt: entry.installedAt })
        }
      }
    }
    const methodCatalog: MethodCatalogItem[] = []
    try {
      const rawReq = JSON.parse(readFileSync(path.join(paths.harnessRoot, "config", "method-requirements.json"), "utf8")) as {
        kinds?: Record<string, { label?: string; required?: string[]; recommended?: string[]; source?: string }>
      }
      for (const [id, info] of Object.entries(rawReq.kinds ?? {})) {
        if (id === "other" || !info || typeof info.label !== "string") continue
        methodCatalog.push({
          id, label: info.label,
          required: Array.isArray(info.required) ? info.required.filter((x): x is string => typeof x === "string") : [],
          recommended: Array.isArray(info.recommended) ? info.recommended.filter((x): x is string => typeof x === "string") : [],
          source: typeof info.source === "string" ? info.source : "",
        })
      }
    } catch { /* 配置文件读取失败时降级为空数组 */ }
    try {
      const excludedCategories = new Set(["output", "plots", "utils", "workflow", "agent"])
      for (const item of loadUnifiedMethodCatalog()) {
        if (item.tier !== 1 && excludedCategories.has(item.category)) continue
        methodCatalog.push({
          id: item.id, label: item.label,
          required: Array.isArray(item.requiredDiagnostics) ? item.requiredDiagnostics : [],
          recommended: [], source: item.citation ?? "", family: item.family, familyLabel: item.familyLabel,
          tier: item.tier, assumptions: Array.isArray(item.assumptions) ? item.assumptions : [], fn: item.fn,
        })
      }
    } catch { /* StatsPAI 目录读取失败时降级 */ }
    const envView: RuntimeEnvironmentView = {
      schema: "killstata_runtime_environment", version: 1, platform: process.platform, arch: process.arch,
      pythonVersion, pythonReady, ...(pythonRuntime ? { pythonRuntime } : {}),
      corePackages, workspaceId: wsId, workspacePydeps, methodCatalog,
    }
    return json(envView)
  }
  if (p === "/api/settings/models" && m === "GET") {
    const requested = url.searchParams.get("provider")?.trim()
    const requestedProtoRaw = url.searchParams.get("protocol")?.trim()
    let providerId: string, base: string, cred: { key?: string; error?: CredentialStoreError }, proto: ModelProtocol, prov: Provider | undefined
    if (!requested) {
      const u = resolveUpstream()
      prov = u.provider; providerId = u.provider.id
      proto = requestedProtoRaw ? (requestedProtoRaw as ModelProtocol) : (u.settings.protocol ?? providerDefaultProtocol(u.provider))
      if (requestedProtoRaw && !providerProtocols(u.provider).includes(proto)) return fail(400, "该厂商不支持所选协议")
      base = requestedProtoRaw ? (process.env.UPSTREAM_BASE_URL ?? u.settings.baseURL ?? providerBaseURL(u.provider, proto, u.settings.region)) : u.baseURL
      cred = readApiKeyFor(u.provider)
    } else {
      prov = resolveProviderById(requested); if (!prov) return fail(400, "未知厂商")
      const s = getSettings(), sameProvider = prov.id === s.provider
      proto = requestedProtoRaw ? (requestedProtoRaw as ModelProtocol) : (sameProvider ? (s.protocol ?? providerDefaultProtocol(prov)) : providerDefaultProtocol(prov))
      if (requestedProtoRaw && !providerProtocols(prov).includes(proto)) return fail(400, "该厂商不支持所选协议")
      const regionBase = providerBaseURL(prov, proto, sameProvider ? s.region : undefined)
      providerId = prov.id
      base = sameProvider ? (process.env.UPSTREAM_BASE_URL ?? s.baseURL ?? regionBase) : regionBase
      cred = readApiKeyFor(prov)
    }
    try { base = cleanHttpUrl(base, false)! } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
      return fail(400, (e as Error).message)
    }
    if (!cred.key && !isKeylessProvider(prov)) return json({ ok: false, error: cred.error ? cred.error.message : "尚未配置该厂商的密钥" })
    const effectiveKey = cred.key ?? ""
    const hit = cachedModels(providerId, base, effectiveKey, proto)
    if (hit) return json({ ok: true, models: hit })
    return json(await fetchModels(providerId, base, effectiveKey, proto))
  }
  if (p === "/api/settings/test" && m === "POST") {
    if (experiment) return fail(403, "实验模式下不允许测试模型连接")
    const b = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
    if (!b || typeof b !== "object" || Array.isArray(b) || (b.baseURL !== undefined && typeof b.baseURL !== "string") || (b.draft !== undefined && typeof b.draft !== "boolean")) {
      return fail(400, "模型列表请求格式无效")
    }
    if (b.draft === true) {
      const protoRaw = b.protocol === undefined ? "openai-completions" : b.protocol
      if (protoRaw !== "openai-completions" && protoRaw !== "anthropic-messages") return fail(400, "协议必须是 openai-completions 或 anthropic-messages")
      let base: string
      try { base = cleanHttpUrl(b.baseURL, false)! } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
        return fail(400, (e as Error).message)
      }
      let key = ""
      if (b.apiKey !== undefined && b.apiKey !== null && b.apiKey !== "") {
        try { key = validateApiKey(b.apiKey) } catch (e) { return fail(400, (e as Error).message) }
      }
      return json(await fetchModels("", base, key, protoRaw, { skipCache: true }))
    }
    const prov = resolveProviderById(String(b.provider ?? getSettings().provider)); if (!prov) return fail(400, "未知厂商")
    if (b.region !== undefined && !prov.regions.some((r) => r.id === b.region)) return fail(400, "未知厂商站点")
    const s = getSettings(), sameProvider = prov.id === s.provider
    const proto: ModelProtocol = b.protocol !== undefined ? (b.protocol as ModelProtocol) : (sameProvider ? (s.protocol ?? providerDefaultProtocol(prov)) : providerDefaultProtocol(prov))
    const allowedProtocols: readonly ModelProtocol[] = prov.builtin === false ? ["openai-completions", "anthropic-messages"] : providerProtocols(prov)
    if (!allowedProtocols.includes(proto)) return fail(400, "该厂商不支持所选协议")
    let parsedBaseURL: string | undefined
    try { parsedBaseURL = cleanHttpUrl(b.baseURL, true) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
      return fail(400, (e as Error).message)
    }
    const targetRegion = String(b.region ?? (sameProvider ? s.region : prov.regions[0]!.id))
    const regionBase = providerBaseURL(prov, proto, targetRegion)
    const currentBase = process.env.UPSTREAM_BASE_URL ?? s.baseURL ?? regionBase
    const defaultBase = sameProvider ? (process.env.UPSTREAM_BASE_URL ?? regionBase) : regionBase
    const rawBase = b.baseURL === undefined ? (sameProvider ? currentBase : defaultBase) : (parsedBaseURL ?? defaultBase)
    let base: string
    try { base = cleanHttpUrl(rawBase, false)! } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
      return fail(400, (e as Error).message)
    }
    const cred = readApiKeyFor(prov)
    if (!cred.key && !isKeylessProvider(prov)) return json({ ok: false, error: cred.error ? cred.error.message : "尚未配置该厂商的密钥" })
    if (parsedBaseURL !== undefined && cred.key) {
      const trustedOrigins = new Set<string>()
      const addOrigin = (u: string | undefined) => { if (!u) return; try { trustedOrigins.add(new URL(u).origin) } catch {} }
      for (const r of prov.regions) addOrigin(r.baseURL)
      for (const protoMap of Object.values(prov.protocolBaseURLs ?? {})) {
        for (const u of Object.values(protoMap ?? {})) addOrigin(u)
      }
      if (sameProvider) { addOrigin(s.baseURL); addOrigin(process.env.UPSTREAM_BASE_URL) }
      const targetUrl = new URL(base)
      const isLoopback = targetUrl.hostname === "127.0.0.1" || targetUrl.hostname === "localhost" || targetUrl.hostname === "::1" || targetUrl.hostname === "[::1]"
      if (!isLoopback && !trustedOrigins.has(targetUrl.origin)) {
        return fail(400, "不允许向未保存或非官方域名发送已保存密钥，请先保存自定义地址或使用草稿测试")
      }
    }
    return json(await fetchModels(prov.id, base, cred.key ?? "", proto))
  }
  return null
}
