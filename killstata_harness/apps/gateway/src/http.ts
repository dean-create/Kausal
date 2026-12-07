// 本机 HTTP/SSE：只监听回环，校验 Host/Origin/会话；凭据不进入前端。
import { execFile } from "node:child_process"
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { DEFAULT_CONTEXT_WINDOW_PRESET, type DataDictionaryRelation, type DataDictionaryResponse, type FileEntry, type ForkThreadResponse, type GatewayEvent, type Health, type InputPreviewResponse, type InputReadConfirmResponse, type InteractionReply, type MethodCatalogItem, type ModelProtocol, type ReasoningEffort, type ReferenceAnchorsResponse, type RuntimeEnvironmentView, type RuntimePackageEntry, type RuntimePackageGroup, type ThreadProfile, type WorkspaceFiles, type WorkspacePydepsEntry } from "../../../packages/contract/src"
import { startAdapter } from "../../../packages/model-adapter/src/server"
import { anthropicModelsURL } from "../../../packages/model-adapter/src/translate-anthropic"
import type { GatewayExperiment } from "./gateway-experiment"
export type { GatewayExperiment } from "./gateway-experiment"
import { bind, bindingOf } from "./bindings"
import { sanitizedPythonEnv } from "./codex-home"
import { model, paths } from "./config"
import { inGatewayDataDir, resolveDataDir } from "./env"
import { zipSync } from "fflate"
import { deliveryById, listDeliveries, resolveOutput, snapshotFile, writeDeliveryManifestAtomic } from "./delivery"
import { safeRmSync } from "./lib/file-safety"
import { buildStataDoForThread, buildStataDoScript, createReport, listReportCandidates, listReports, readReport, readReportFile, ReportsError } from "./reports"
import { EvidenceMatrixError, exportEvidenceMatrix, getEvidenceMatrix, putEvidenceMatrix } from "./evidence-matrix"
import { createResearchPackagesHandler, readLockedCorePackages, readWorkspacePydepsManifest } from "./research-packages"
import { loadUnifiedMethodCatalog } from "./statspai-tiers"
import { createResearchReport } from "./research-report-tool"
import { ResearchInspectService } from "./research-inspect"
import { buildPortableBundle, PortableReproductionError } from "./portable-repro"
import { buildReportPortableBundle, ReportPortableReproductionError } from "./report-portable-repro"
import { deriveDynamicHarnessState, deriveWorkspaceWorkflowState, ResearchStateService, ResearchStateError } from "./research-state"
import { AnswerReceiptError } from "./answer-receipts"
import { InteractionBodyError, readInteractionBody } from "./interaction-body"
import { VerificationService, VerificationError } from "./verifications"
import { ResearchBranchService, ResearchBranchError, readResearchBranchOrigin, readResearchBranchOriginDetails } from "./research-branches"
import { readResearchBranchComparison } from "./branch-comparison"
import { resolveManagedExecutionSource } from "./managed-source"
import { MethodPackageService } from "./method-package-service"
import { MethodPackageCheckService } from "./method-package-checks"
import { CandidateRunService } from "./candidate-run"
import { startMethodCheckWorker } from "./method-check-worker"
import { handleMethodPackageHTTP } from "./method-package-http"
import { handleDecisionReferenceHTTP } from "./decision-reference-http"
import { CapabilityStore } from "./capabilities"
import { CapabilityController } from "./capability-controller"
import { handleCapabilityHTTP } from "./capability-http"
import { createProbeTargetSource } from "./probe-target"
import { createRuntimeIdentityProbe } from "./runtime-identity"
import { readDiagnostics, exportDiagnostics } from "./diagnostics"
import { handleDiagnosticsHTTP } from "./diagnostics-http"
import { redact } from "./redact"
import { providerBaseURL, providerDefaultProtocol, providerExtraBody, providerProtocols, type Provider } from "./providers"
import { cleanHttpUrl, CredentialStoreError, deleteApiKey, deleteCustomProvider, getSettings, publicSettings, readApiKeyFor, resolveEffectiveMaxOutputTokens, resolveProviderById, resolveUpstream, saveApiKey, saveCustomProvider, saveSettings, upstreamRuntimeFields, validateApiKey } from "./settings"
import { buildStructuredPreview, StructuredPreviewError, verifyPdfMagic } from "./preview"
import { searchWorkspaces, WorkspaceSearchError } from "./workspace-search"
import { ConventionsTooLarge, MAX_CONVENTIONS_BYTES, migrateAllLegacyConventions, readGlobalConventionsView, saveGlobalConventions } from "./conventions"
import { DEFAULT_TYPOGRAPHY, readGlobalTypography, saveGlobalTypography, TypographyValidationError } from "./typography"
import { listUndelivered } from "./gate"
import { listPlans } from "./plans"
import { ForkError, SteerError, TurnInProgressError, WorkspaceWorker, type WorkerUpstreamSnapshot } from "./worker"
import { listResults } from "./results"
import { currentMainSpec, ledgerThreads, readLedger } from "./ledger"
import { runManagedExecution } from "./managed-run"
import { assertDataChangePreviewCurrent, prepareDataChangePreview } from "./data-changes"
import { limits } from "./circuit"
import { browseLocal, copyIntoInputs, inspectLocalFolderForWorkspace, listSourceDirFiles, listSourceDirFolders, LocalFileError, resolveRevealDirectory, resolveSafeSourceFile, revealDirectory } from "./local-files"
import { deleteMcpServer, importMcpJson, listMcpServers, McpRegistryError, readMcpStore, upsertMcpServer, type McpRuntimeStatus } from "./mcp-registry"
import { isDefaultApprovalPolicy, readDefaultApprovalPolicy, saveDefaultApprovalPolicy } from "./approval-policy"
import { BUILTIN_R_MCP_ID, getBuiltinRView, isBuiltinREnabled, probeLocalR, readBuiltinRConfig, updateBuiltinRConfig, validateCustomRPath } from "./r-mcp"
import { BUILTIN_STATA_MCP_ID, getBuiltinStataView, isBuiltinStataEnabled, probeLocalStata, readBuiltinStataConfig, updateBuiltinStataConfig, validateCustomStataPath } from "./stata-mcp"
import { deleteCustomSkill, getSkillDetail, importGithubSkill, importLocalSkill, listSkillsCatalog, setSyncExternalDirs, SkillRegistryError, toggleSkill, upsertCustomSkill } from "./skills-registry"
import { ensureProfile, needsConfirmation, readProfile, readSpec, readState, removeReadMeta, saveReadPreferences, saveSpec, SpecError, unconfirmed, validateEncoding, waitForProfile } from "./inputs-read"
import { DataProfileManager, DataProfileRequestError } from "./data-profile"
import { DictionaryService, dictionaryBinding, dictionaryBindingOf, inspectDictionaryWithProfile } from "./dictionary-service"
import { DataDictionaryError, MAX_DICTIONARY_FILE_BYTES, MAX_DICTIONARY_RELATIONS, readDictionary, updateDictionary } from "./data-dictionary"
import { cleanName, createWorkspace, listWorkspaces, readWorkspaceSourceDir, renameWorkspace, trashFile, trashWorkspaceWithTarget, workspaceExists, workspacePaths } from "./workspaces"

function reproReadme(d: import("../../../packages/contract/src").Delivery, workspaceRoot?: string) {
  const r = d.reproduction; const status = { reproduced: "已在干净目录中复现", mismatch: "复现结果与交付不一致", failed: "复现运行失败", not_comparable: "无法比较", not_requested: "未做复现检查" }[r.status]
  const pydeps = workspaceRoot ? readWorkspacePydepsManifest(workspaceRoot) : null
  const pydepsEntries = pydeps ? Object.values(pydeps.packages) : []
  const pydepsSection = pydepsEntries.length > 0
    ? `\n## 扩展依赖（pydeps）\n本次交付工作区通过受控扩展层额外安装了以下 Python 依赖（不修改核心底座环境）：\n${pydepsEntries.map((pkg) => `- \`${pkg.name}==${pkg.version}\`（来源：${pkg.source}）`).join("\n")}\n\n可使用如下命令补充安装：\n\n    uv pip install --only-binary=:all: ${pydepsEntries.map((pkg) => `${pkg.name}==${pkg.version}`).join(" ")}\n`
    : ""
  return `# ${d.title}

${d.summary}

## 内容
- \`files/\`：交付时冻结的文件（报告、表图、结果数据、程序）
- \`manifest.json\`：文件哈希、输入文件哈希、运行环境版本、复现检查结果

## 复现检查：${status}
${r.reason}

> ${r.note}
> 此交付的结论**未经独立核验**。

## 如何重新运行
${d.ledger?.managed ? "受管结果引用研究工作区保留的固定输入与代码，逐字节重放状态见上方。此下载包含所选冻结产物和证据清单，不包含完整输入与执行环境；不能脱离原研究工作区直接运行。附带的报告或自由脚本不表示已重新生成，详见逐文件复现记录。" : d.entrypoint ? `1. 准备与 \`manifest.json\` 中 \`inputs\` 哈希一致的原始数据文件。
2. 使用与 \`environment\` 相同或兼容的 Python 与库版本。
3. 在一个空目录中运行 \`python ${d.entrypoint}\`，程序只使用相对路径写出结果；
4. 把生成文件的 SHA-256 与 \`files\` 中的哈希比较。
注意：程序里读取原始数据的路径可能是绝对路径，需要按你的环境修改。` : "这次交付没有提供入口脚本。"}
${pydepsSection}`
}
class UploadError extends Error { constructor(readonly status: number, message: string) { super(message) } }
const VERSION = "0.2.6"
const KEYLESS_LOCAL_SENTINEL = "ks-keyless-local-token"
const isKeylessProvider = (p: Provider | undefined): boolean => p?.requiresApiKey === false
const MAX_UPLOAD = 2 * 1024 ** 3
const json = (v: unknown, status = 200) => Response.json(v, { status })
const fail = (status: number, message: string) => json({ error: message }, status)
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y) }

class BoundedJsonError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const DEFAULT_JSON_LIMIT = 512 * 1024
const FETCH_MODELS_BODY_LIMIT = 2 * 1024 * 1024
const INLINE_PDF_CSP = "sandbox; default-src 'none'; script-src 'none'; object-src 'self'"
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

async function readBoundedText(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!stream) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > maxBytes) throw new BoundedJsonError(413, "请求体超过大小限制。")
    chunks.push(chunk)
  }
  const merged = Buffer.concat(chunks, total)
  return new TextDecoder("utf-8", { fatal: true }).decode(merged)
}

async function readBoundedJson(req: Request, maxBytes = DEFAULT_JSON_LIMIT, options?: { allowEmpty?: boolean }): Promise<any> {
  let raw: string
  try {
    raw = await readBoundedText(req.body, maxBytes)
  } catch (e) {
    if (e instanceof BoundedJsonError) throw e
    throw new BoundedJsonError(400, "请求体不是有效 UTF-8。")
  }
  if (!raw.trim()) {
    if (options?.allowEmpty) return {}
    throw new BoundedJsonError(400, "请求体必须是有效 JSON。")
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new BoundedJsonError(400, "请求体必须是有效 JSON。")
  }
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const cl = Number(res.headers.get("content-length"))
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await res.body?.cancel() } catch {}
    throw new Error("模型服务响应体超过大小限制")
  }
  if (!res.body) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > maxBytes) {
      try { await res.body.cancel() } catch {}
      throw new Error("模型服务响应体超过大小限制")
    }
    chunks.push(chunk)
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks, total))
}

function walk(root: string, base = root, out: FileEntry[] = []): FileEntry[] {
  if (!existsSync(root) || out.length > 2000) return out
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "__pycache__" || e.isSymbolicLink()) continue
    const full = path.join(root, e.name)
    if (e.isDirectory()) walk(full, base, out)
    else if (e.isFile()) { const s = statSync(full); out.push({ path: path.relative(base, full).replaceAll("\\", "/"), size: s.size, modifiedAt: s.mtimeMs }) }
  }
  return out
}
export function safeUploadName(raw: string) {
  const name = path.basename(raw.replaceAll("\\", "/")).trim()
  if (!name || name.startsWith(".") || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("文件名无效")
  return name
}
function safeInputRelName(raw: unknown) {
  if (typeof raw !== "string" || !raw) throw new Error("文件名无效")
  const name = raw.trim()
  if (!name || name !== raw || name.startsWith(".") || name === ".." || name.includes("..") || /%2e/i.test(name) || name.includes("/") || name.includes("\\") || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error("文件路径无效（仅允许输入目录内的文件名）")
  }
  return name
}
function resolveSafeInputFile(inputsDir: string, name: string): { full: string } | { status: number; error: string } {
  const full = path.join(inputsDir, name)
  if (!existsSync(full)) return { status: 404, error: "输入文件不存在" }
  const st = lstatSync(full)
  if (st.isSymbolicLink() || !st.isFile()) return { status: 403, error: "不允许读取符号链接或非常规文件" }
  const realRoot = realpathSync(inputsDir)
  const realFile = realpathSync(full)
  if (realFile !== path.join(realRoot, name) || !realFile.startsWith(realRoot + path.sep)) {
    return { status: 403, error: "文件路径超出输入目录边界" }
  }
  return { full }
}
const TURN_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i
const MAX_TURN_IMAGES = 4
const MAX_TURN_IMAGE_CHARS = 12 * 1024 * 1024
const MAX_TURN_IMAGES_TOTAL_CHARS = 20 * 1024 * 1024
function parseTurnImages(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error("图片附件必须是数组")
  if (raw.length > MAX_TURN_IMAGES) throw new Error(`单次最多附带 ${MAX_TURN_IMAGES} 张图片`)
  let total = 0
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_TURN_IMAGE_CHARS || !TURN_IMAGE_RE.test(item)) {
      throw new Error("图片附件格式无效或单张超过大小上限")
    }
    const normalized = item.replace(/^data:image\/jpg;base64,/i, "data:image/jpeg;base64,")
    total += normalized.length
    if (total > MAX_TURN_IMAGES_TOTAL_CHARS) throw new Error("图片附件总大小超过上限")
    out.push(normalized)
  }
  return out
}

function extractJsonErrorMessage(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
  try {
    const parsed: any = JSON.parse(trimmed)
    const candidates = [
      parsed?.error?.message,
      parsed?.error?.msg,
      parsed?.message,
      parsed?.detail,
      parsed?.msg,
      typeof parsed?.error === "string" ? parsed.error : null,
    ]
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim()
    }
  } catch { /* 非合法 JSON */ }
  return null
}

/** 将模型服务商返回的 HTTP 错误体转为面向用户的简洁中文提示，绝不直接暴露原始 JSON 或 request_id。 */
export function formatProviderHttpError(status: number, rawBody: string, secrets: string[] = []): string {
  const extracted = extractJsonErrorMessage(rawBody)
  const cleaned = redact((extracted ?? rawBody).replace(/\s*\(request_id:\s*[^)]+\)/gi, "").replace(/\brequest_id\s*[:=]\s*\S+/gi, "").replace(/\s+/g, " ").trim(), secrets)
  const combined = `${status} ${cleaned}`

  if (status === 402 || /account[\s_-]?suspen(?:ded|sion|d)|insufficient[\s_-]?(?:balance|quota)|payment required|overdue|arrears|out of credits|余额不足|额度不足|欠费|账号(?:已)?(?:暂停|停用)/i.test(combined)) {
    return "账号已暂停或额度不足，请前往服务商控制台检查账号状态后重试。"
  }
  if (status === 401 || /invalid[\s_-]?api[\s_-]?key|unauthorized|authentication/i.test(combined)) {
    return "API 密钥无效或已过期，请检查密钥后重试。"
  }
  if (status === 403 || /\bforbidden\b|permission[\s_-]?denied/i.test(combined)) {
    return "当前密钥无权访问该模型服务，请检查服务商权限设置。"
  }
  if (status === 404) {
    return "未找到模型列表接口，请检查自定义地址或协议是否正确。"
  }
  if (status === 429 || /rate[\s_-]?limit|too many requests/i.test(combined)) {
    return "请求过于频繁，请稍后重试。"
  }
  if (status >= 500 && status <= 599) {
    return `模型服务暂时不可用（HTTP ${status}），请稍后重试。`
  }
  const looksStructuredOrHtml = !cleaned || /^[{[<]/.test(cleaned) || /<!doctype|<html/i.test(cleaned)
  if (!looksStructuredOrHtml) {
    const shortMsg = cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned
    return `模型服务返回异常（HTTP ${status}）：${shortMsg}`
  }
  return `模型服务返回异常（HTTP ${status}），请稍后重试。`
}

type GatewayOptions = { port?: number; experiment?: GatewayExperiment }
export function startGateway(opts: GatewayOptions = {}) {
  const dataRoot = resolveDataDir()
  return inGatewayDataDir(dataRoot, () => serveGateway(opts, dataRoot))
}

function serveGateway(opts: GatewayOptions, dataRoot: string) {
  try { migrateAllLegacyConventions() } catch {}
  const experiment = opts.experiment
  if (experiment && experiment.providerId !== undefined && !["deepseek", "zhipu", "qwen", "moonshot", "minimax"].includes(experiment.providerId)) throw new Error("可信实验厂商无效")
  if (experiment && (!experiment.upstream.model || !experiment.upstream.apiKey || !path.isAbsolute(experiment.controlDir))) throw new Error("可信实验配置缺少模型、凭据或固定控制目录")
  const selectedModel = () => experiment?.upstream.model ?? model.id
  const selectedProvider = () => experiment ? experiment.providerId === undefined ? "deepseek" : experiment.providerId : model.provider
  const selectedKey = () => experiment ? experiment.upstream.apiKey : model.apiKey()
  const launchToken = randomBytes(24).toString("base64url")
  let launchTokenUsed = false
  const session = randomBytes(32).toString("base64url")
  const adapterToken = randomBytes(24).toString("base64url")
  const workers = new Map<string, WorkspaceWorker>()
  const methodChecks = new Map<string, MethodPackageCheckService>()
  const candidateRuns = new Map<string, CandidateRunService>()
  const capabilityController = new CapabilityController(createProbeTargetSource({ runtime: createRuntimeIdentityProbe({ root: paths.harnessRoot, homeRoot: path.join(paths.data, "capability-runtime") }), bootId: randomBytes(16).toString("hex"), probeVersion: "s02-four-probes@1", ...(experiment ? { experiment } : {}) }), new CapabilityStore(paths.data))
  let closingMethodChecks: Promise<void> | undefined
  const closeMethodChecks = () => closingMethodChecks ??= inGatewayDataDir(dataRoot, () => Promise.allSettled([...methodChecks.values(), ...candidateRuns.values(), capabilityController].map(service => service.close())).then(results => {
    if (results.some(result => result.status === "rejected")) throw new Error("本地方法检查清理未确认。")
  }))
  const methodCheckService = (id: string) => {
    if (closingMethodChecks) throw new Error("本地方法检查正在关闭。")
    let service = methodChecks.get(id)
    if (!service) { service = new MethodPackageCheckService(workspacePaths(id)); methodChecks.set(id, service) }
    return service
  }
  const candidateRunService = (id: string) => {
    if (closingMethodChecks) throw new Error("本地方法执行正在关闭。")
    let service = candidateRuns.get(id)
    if (!service) {
      service = new CandidateRunService(workspacePaths(id), (probeId, deniedRoots) => startMethodCheckWorker(probeId, [...deniedRoots, ...(adapterInfo.deniedRoots ?? [])]))
      candidateRuns.set(id, service)
    }
    return service
  }
  const dataProfiles = new DataProfileManager()
  const verifications = new Map<string, VerificationService>()
  const researchBranches = new Map<string, ResearchBranchService>()
  type DiscoveredModel = {
    id: string
    name: string
    contextWindow: number | null
    images: boolean | null
    maxOutputTokens?: number | null
    supportedEfforts?: ReasoningEffort[] | null
    defaultEffort?: ReasoningEffort | null
  }
  type ModelListResult = { ok: true; models: DiscoveredModel[] } | { ok: false; status?: number; error: string }
  const MODEL_CACHE_TTL_MS = 5 * 60 * 1000
  const EFFORT_LEVELS = new Set<ReasoningEffort>(["off", "minimal", "low", "medium", "high", "max"])
  const modelListCache = new Map<string, { at: number; models: DiscoveredModel[] }>()
  const modelListInFlight = new Map<string, Promise<ModelListResult>>()
  const modelCacheKey = (providerId: string, base: string, key: string, protocol: ModelProtocol) =>
    JSON.stringify([providerId, protocol, base.replace(/\/+$/, ""), createHash("sha256").update(key).digest("hex")])
  const cachedModels = (providerId: string, base: string, key: string, protocol: ModelProtocol = "openai-completions") => {
    const k = modelCacheKey(providerId, base, key, protocol), hit = modelListCache.get(k)
    if (!hit) return undefined
    if (Date.now() - hit.at > MODEL_CACHE_TTL_MS) { modelListCache.delete(k); return undefined }
    return hit.models
  }
  const fetchModels = async (providerId: string, base: string, key: string, protocol: ModelProtocol = "openai-completions", options?: { skipCache?: boolean }): Promise<ModelListResult> => {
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
        if (!Array.isArray(entries) || !entries.every((x: any) => x && typeof x.id === "string" && !!x.id && x.id.trim() === x.id && x.id.length <= 1000 && !/[\x00-\x1f\x7f]/.test(x.id))) return { ok: false, error: "模型列表格式无效" }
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
          if (typeof x.capabilities?.image_input?.supported === "boolean") {
            return x.capabilities.image_input.supported
          }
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
  // 请求开始时绑定真实归属；worker清理/新回合不能把迟到的用量移交给“当前”研究。
  const usageRequests = new Map<string, WorkspaceWorker>()
  const buildLiveUpstream = (): WorkerUpstreamSnapshot => {
    const u = resolveUpstream()
    const proto = u.settings.protocol ?? providerDefaultProtocol(u.provider)
    const apiKey = u.apiKey || (isKeylessProvider(u.provider) ? KEYLESS_LOCAL_SENTINEL : undefined)
    const maxOutputTokens = resolveEffectiveMaxOutputTokens(u)
    return {
      upstream: { baseURL: u.baseURL, apiKey, model: u.settings.model, imageInput: u.images, maxTokensField: u.provider.maxTokensField, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}), extraBody: providerExtraBody(u.provider, proto), ...upstreamRuntimeFields(u) },
      binding: { provider: u.provider.id, model: u.settings.model },
    }
  }
  const captureWorkerUpstream = () => inGatewayDataDir(dataRoot, () =>
    experiment
      ? { upstream: experiment.upstream, binding: { provider: experiment.providerId, model: experiment.upstream.model ?? "" } }
      : buildLiveUpstream(),
  )
  const adapter = startAdapter({ requireToken: adapterToken, accounting: experiment?.accounting, observe: {
    started(meta) {
      const owners = meta.threadId ? [...workers.values()].filter((w) => w.ownsThread(meta.threadId!)) : []
      if (!meta.threadId || !meta.turnId || owners.length !== 1) {
        // 不猜请求属于谁；只声明现有候选来源的观察不再完整，新建研究不继承这个缺口。
        for (const w of owners.length === 1 ? owners : workers.values()) w.usageCoverageGap(owners.length === 1 ? meta.threadId! : undefined)
        return
      }
      const owner = owners[0]!; usageRequests.set(meta.requestId, owner); owner.usageRequestStarted(meta); owner.observeUpstream("observed", meta)
    },
    finished(meta, terminal) {
      const owner = usageRequests.get(meta.requestId); usageRequests.delete(meta.requestId)
      owner?.usageRequestFinished(meta, terminal); owner?.observeUpstream("terminal", meta, terminal)
    },
  }, probeObserve: {
    sent(meta) { usageRequests.get(meta.requestId)?.observeUpstream("sent", meta) },
    finished() {},
  }, resolve: (ctx) => inGatewayDataDir(dataRoot, () => {
    if (experiment) return experiment.upstream
    if (ctx?.threadId) {
      const owners = [...workers.values()].filter((w) => w.ownsThread(ctx.threadId!))
      const pinned = owners.length === 1 ? owners[0]!.activeUpstream(ctx.threadId) : undefined
      if (pinned) return pinned
    }
    return buildLiveUpstream().upstream
  }) })
  const adapterInfo = { url: `http://127.0.0.1:${adapter.port}/v1`, token: adapterToken, ...(experiment ? { modelId: experiment.upstream.model, deniedRoots: [experiment.controlDir] } : {}) }
  const dictionaryService = (id: string, w: WorkspaceWorker) => new DictionaryService(id, workspacePaths(id), dataProfiles, (file, output) => w.profileDataInput(file, output), metadata => w.dictionaryProposed(metadata))
  const inspectService = (id: string, w: WorkspaceWorker) => new ResearchInspectService(id, workspacePaths(id), dataProfiles, (file, output) => w.profileDataInput(file, output))
  const worker = (id: string): WorkspaceWorker => {
    let w: WorkspaceWorker | undefined = workers.get(id)
    if (!w) { w = new WorkspaceWorker(id, adapterInfo, { learn: true, captureUpstream: captureWorkerUpstream, dictionary: (args, context) => dictionaryService(id, w!).forModel(args, context),
      inspect: (args, context, runPython) => inspectService(id, w!).forModel(args, context, runPython),
      researchState: (raw, context) => {
        const service = new ResearchStateService(workspacePaths(id))
        return context.channel === "http" && raw && typeof raw === "object" && "action" in raw && raw.action === "read" ? service.read(raw, context) : service.forModel(raw, context)
      },
      managedRun: (specId, context, exec, options) => {
        const wp = workspacePaths(id), source = resolveManagedExecutionSource(wp), selected = currentMainSpec(wp, context.threadId)
        return selected?.id === specId && selected.spec?.execution?.codeRef
          ? candidateRunService(id).create(specId, context, (...args) => w!.runVerificationCommand(...args), source)
          : runManagedExecution(wp, context, specId, exec, source, options)
      },
      dataChanges: {
        prepare: (spec, context, exec) => prepareDataChangePreview(workspacePaths(id), spec, context, exec, resolveManagedExecutionSource(workspacePaths(id))),
        current: (spec, context, preparedRunId) => assertDataChangePreviewCurrent(workspacePaths(id), spec, context, preparedRunId, resolveManagedExecutionSource(workspacePaths(id))),
      },
      methods: (raw, context) => new MethodPackageService(workspacePaths(id)).forModel(raw, context),
      report: (raw, context, exec) => createResearchReport(workspacePaths(id), raw, context, exec),
      packages: createResearchPackagesHandler({ pythonBin: paths.python, harnessRoot: paths.harnessRoot, engineDir: paths.engine, workspace: workspacePaths(id) }),
      ...(experiment ? { skillSelection: experiment.skillSelection ?? ("static" as const) } : {}),
    }); workers.set(id, w) }
    return w
  }
  const authed = (req: Request) => {
    const c = /(?:^|;\s*)ks_session=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1]
    return !!c && same(c, session)
  }
  const verificationService = (id: string, w: WorkspaceWorker) => {
    let service = verifications.get(id)
    if (!service) { service = new VerificationService(workspacePaths(id), (...args) => w.runVerificationCommand(...args)); verifications.set(id, service) }
    return service
  }
  const branchService = (id: string) => {
    let service = researchBranches.get(id)
    if (!service) {
      service = new ResearchBranchService(workspacePaths(id), (childId, name) => {
        const child = worker(childId), binding = { provider: selectedProvider(), model: selectedModel() }
        return {
          async start(signal) {
            await child.ensure()
            if (signal.aborted) throw new ResearchBranchError("branch_cancelled")
            const threadId = await child.createThread()
            if (signal.aborted) throw new ResearchBranchError("branch_cancelled")
            await child.renameThread(threadId, name)
            if (signal.aborted) throw new ResearchBranchError("branch_cancelled")
            bind(childId, threadId, binding); return threadId
          },
          async close() {
            // 该方法也等待普通worker初始化尾部；只关闭本动作独占的新child。
            await child.closeProbeAndWait()
            if (workers.get(childId) === child) workers.delete(childId)
          },
        }
      })
      researchBranches.set(id, service)
    }
    return service
  }
  const runningMonteCarlo = new Set<string>()
  const execFileAsync = promisify(execFile)

  const streams = new Set<() => void>()
  const sse = (w: WorkspaceWorker, req: Request) => {
    const enc = new TextEncoder()
    const last = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("last")
    let unsub = () => {}; let beat: ReturnType<typeof setInterval> | undefined; let closed = false; let drop = () => {}
    const stream = new ReadableStream({
      start(c) {
        drop = () => {
          if (closed) return
          closed = true
          streams.delete(drop)
          if (beat !== undefined) { clearInterval(beat); beat = undefined }
          unsub()
          try { c.close() } catch {}
        }
        const push = (chunk: string) => {
          if (closed) return
          try { c.enqueue(enc.encode(chunk)) } catch { drop() }
        }
        streams.add(drop)
        push("retry: 500\n\n")
        const send = (e: GatewayEvent) => push(`id: ${w.bootId}:${e.seq}\ndata: ${JSON.stringify(e)}\n\n`)
        unsub = w.subscribe(send) as () => void
        const replay = w.replay(last)
        if (replay === undefined) push(`data: ${JSON.stringify({ type: "resync", seq: 0 })}\n\n`)
        else replay.forEach(send)
        beat = setInterval(() => push(": hb\n\n"), 15000)
        req.signal.addEventListener("abort", drop, { once: true })
      },
      cancel() { drop() },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } })
  }

  const api = async (req: Request, url: URL): Promise<Response> => {
    const p = url.pathname; const m = req.method
    const capabilityResponse = await handleCapabilityHTTP(req, url, capabilityController, experiment !== undefined)
    if (capabilityResponse) return capabilityResponse
    const methodResponse = await handleMethodPackageHTTP(req, url)
    if (methodResponse) return methodResponse
    if (p === "/api/health" && m === "GET") {
      const L = limits()
      const up = experiment ? undefined : resolveUpstream()
      const upProto = up ? (up.settings.protocol ?? providerDefaultProtocol(up.provider)) : "openai-completions"
      const cached = up && (up.apiKey || isKeylessProvider(up.provider)) ? cachedModels(up.provider.id, up.baseURL, up.apiKey ?? "", upProto)?.find((x) => x.id === up.settings.model) : undefined
      const displayName = up ? up.settings.modelName ?? cached?.name : undefined
      const limitWindow = up?.settings.contextWindowLimit ?? null
      const declaredWindow = up?.settings.modelInfo.contextWindow ?? cached?.contextWindow ?? null
      const contextWindow = up
        ? (limitWindow !== null && declaredWindow !== null
            ? Math.min(limitWindow, declaredWindow)
            : (limitWindow ?? declaredWindow ?? DEFAULT_CONTEXT_WINDOW_PRESET))
        : null
      const activeProv = experiment ? undefined : resolveProviderById(selectedProvider())
      const modelConfigured = !!selectedKey() || (!experiment && isKeylessProvider(activeProv))
      let fallbackConfiguredProvider: Health["fallbackConfiguredProvider"] = null
      if (!modelConfigured && !experiment) {
        try {
          const fb = publicSettings().providers.find(
            (item) => item.configured && item.id !== activeProv?.id && typeof item.defaultModel === "string" && item.defaultModel.trim().length > 0,
          )
          if (fb) fallbackConfiguredProvider = { id: fb.id, name: fb.name, defaultModel: fb.defaultModel.trim() }
        } catch { /* 读取候选厂商失败时静默降级为 null */ }
      }
      return json({
        ok: true,
        version: VERSION,
        ...(activeProv ? { provider: activeProv.id } : {}),
        model: selectedModel(),
        ...(displayName ? { modelName: displayName } : {}),
        modelConfigured,
        fallbackConfiguredProvider,
        contextWindow,
        reasoningEffort: up?.settings.reasoningEffort ?? null,
        turnLimits: { schema: "killstata_turn_limits", version: 1, tokens: L.tokens, commands: L.commands, activeMs: L.wallclockMs, repeatErrors: L.repeatErrors, memoryMB: L.memoryMB },
      } satisfies Health)
    }
    const reloadAllWorkersMcp = async () => {
      await Promise.all([...workers.values()].map((wk) => wk.reloadMcpConfig().catch(() => {})))
    }
    if (p === "/api/settings" && m === "GET") return json({ ...publicSettings(), defaultApprovalPolicy: readDefaultApprovalPolicy() })
    if (p === "/api/settings" && m === "PUT") {
      const b = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
      if (!b || typeof b !== "object" || Array.isArray(b)) return fail(400, "模型设置必须是对象")
      const hasApprovalPolicy = Object.hasOwn(b, "defaultApprovalPolicy")
      if (hasApprovalPolicy && !isDefaultApprovalPolicy(b.defaultApprovalPolicy)) {
        return fail(400, "defaultApprovalPolicy 只能是 ask、auto 或 workspace_auto")
      }
      const hasModelPatch = ["provider", "model", "modelName", "region", "baseURL", "protocol", "reasoningEffort", "contextWindowLimit", "maxOutputTokens", "modelInfo", "imageInputEnabled"].some((k) => Object.hasOwn(b, k))
      if (hasModelPatch) {
        try { saveSettings({ provider: b.provider, model: b.model, modelName: b.modelName, region: b.region, baseURL: b.baseURL, protocol: b.protocol, reasoningEffort: b.reasoningEffort, contextWindowLimit: b.contextWindowLimit, maxOutputTokens: b.maxOutputTokens, modelInfo: b.modelInfo, imageInputEnabled: b.imageInputEnabled }) }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL"); if ((e as NodeJS.ErrnoException).code) throw e; return fail(400, (e as Error).message) }
        for (const w of workers.values()) w.markConfigChanged() // 下次使用时按新模型的元数据重新生成配置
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
        modelListCache.clear()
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
          modelListCache.clear()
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
        modelListCache.clear()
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
          const firstModel = prov?.defaultModel || prov?.models?.[0]
          if (prov && firstModel) {
            try { saveSettings({ provider: prov.id, model: firstModel }) } catch {}
          }
        }
        modelListCache.clear()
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
      try { deleteApiKey(provider); modelListCache.clear() } catch (e) {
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
    // ---- 技能管理 ----
    if (p === "/api/conventions" && m === "GET") return json(readGlobalConventionsView())
    if (p === "/api/conventions" && m === "PUT") {
      const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} })) as any
      if (typeof body.text !== "string") return fail(400, "缺少 text")
      try { saveGlobalConventions(body.text); return json({ ok: true }) }
      catch (e) { if (e instanceof ConventionsTooLarge) return json({ error: e.message, code: "too_large", bytes: e.bytes, maxBytes: MAX_CONVENTIONS_BYTES }, 413); throw e }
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
    if (p.startsWith("/api/skills")) {
      const resolveOptWs = (rawId: unknown): { wsId: string | null; wp: ReturnType<typeof workspacePaths> | null } => {
        const wsRaw = typeof rawId === "string" ? rawId.trim() : ""
        if (!wsRaw) return { wsId: null, wp: null }
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw) || !workspaceExists(wsRaw)) {
          throw new SkillRegistryError(404, "找不到指定工作区")
        }
        return { wsId: wsRaw, wp: workspacePaths(wsRaw) }
      }
      try {
        if (p === "/api/skills" && m === "GET") {
          const { wsId, wp } = resolveOptWs(url.searchParams.get("workspaceId"))
          return json(listSkillsCatalog(wsId, wp))
        }
        const itemToggle = /^\/api\/skills\/items\/([^/]+)\/toggle$/.exec(p)
        if (itemToggle && (m === "PUT" || m === "POST")) {
          const name = decodeURIComponent(itemToggle[1]!)
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          const { wsId, wp } = resolveOptWs(body.workspaceId)
          toggleSkill(name, { enabled: body.enabled, scope: body.scope, workspaceId: body.workspaceId }, wp)
          return json(listSkillsCatalog(wsId, wp))
        }
        const itemDetail = /^\/api\/skills\/items\/([^/]+)$/.exec(p)
        if (itemDetail && m === "GET") {
          const name = decodeURIComponent(itemDetail[1]!)
          const { wp } = resolveOptWs(url.searchParams.get("workspaceId"))
          return json(getSkillDetail(name, wp))
        }
        if (p === "/api/skills/sync-external" && (m === "PUT" || m === "POST")) {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          const nextEnabled = typeof body?.syncExternalDirs === "boolean" ? body.syncExternalDirs : body?.enabled
          if (!body || typeof body !== "object" || typeof nextEnabled !== "boolean") return fail(400, "syncExternalDirs 必须是布尔值")
          setSyncExternalDirs(nextEnabled)
          const { wsId, wp } = resolveOptWs(url.searchParams.get("workspaceId") ?? body.workspaceId)
          return json(listSkillsCatalog(wsId, wp))
        }
        if (p === "/api/skills/custom" && m === "POST") {
          const body = (await readBoundedJson(req, 1024 * 1024).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          const { wsId, wp } = resolveOptWs(body.workspaceId)
          upsertCustomSkill(body, wp)
          return json(listSkillsCatalog(wsId, wp), 201)
        }
        const customItem = /^\/api\/skills\/custom\/([^/]+)$/.exec(p)
        if (customItem && m === "PUT") {
          const name = decodeURIComponent(customItem[1]!)
          const body = (await readBoundedJson(req, 1024 * 1024).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          const { wsId, wp } = resolveOptWs(body.workspaceId)
          upsertCustomSkill({ ...body, name }, wp)
          return json(listSkillsCatalog(wsId, wp))
        }
        if (customItem && m === "DELETE") {
          const name = decodeURIComponent(customItem[1]!)
          const scope = url.searchParams.get("scope") === "workspace" ? "workspace" : "global"
          const { wsId, wp } = resolveOptWs(url.searchParams.get("workspaceId"))
          deleteCustomSkill(name, scope, wp)
          return json(listSkillsCatalog(wsId, wp))
        }
        if (p === "/api/skills/import-local" && m === "POST") {
          const body = (await readBoundedJson(req, 2 * 1024 * 1024).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          const { wsId, wp } = resolveOptWs(body.workspaceId)
          importLocalSkill(body, wp)
          return json(listSkillsCatalog(wsId, wp), 201)
        }
        if (p === "/api/skills/import-github" && m === "POST") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.url !== "string") return fail(400, "缺少 GitHub URL")
          const { wsId, wp } = resolveOptWs(body.workspaceId)
          await importGithubSkill(body, wp)
          return json(listSkillsCatalog(wsId, wp), 201)
        }
      } catch (e) {
        if (e instanceof SkillRegistryError) return fail(e.status, e.message)
        throw e
      }
    }

    // ---- MCP 服务器管理 ----
    if (p.startsWith("/api/mcp")) {
      const collectRuntimeStatuses = async (ensureIfEnabled: boolean) => {
        const wsRaw = url.searchParams.get("workspaceId")?.trim() || null
        const runtimeStatuses: Record<string, McpRuntimeStatus> = {}
        const hasEnabled = Object.values(readMcpStore().servers).some((s) => s.enabled) || isBuiltinStataEnabled() || isBuiltinREnabled()
        let targetWorker = wsRaw ? workers.get(wsRaw) : workers.values().next().value
        if (ensureIfEnabled && hasEnabled && !targetWorker) {
          const wsId = (wsRaw && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw) && workspaceExists(wsRaw))
            ? wsRaw
            : listWorkspaces()[0]?.id
          if (wsId) targetWorker = worker(wsId)
        }
        if (targetWorker) {
          if (ensureIfEnabled && hasEnabled) await targetWorker.ensure().catch(() => {})
          Object.assign(runtimeStatuses, await targetWorker.listMcpStatuses())
        }
        return runtimeStatuses
      }
      const mcpListResponse = async (status = 200) => {
        const runtimeStatuses = await collectRuntimeStatuses(true)
        return json({
          schema: "killstata_mcp_servers",
          version: 1,
          servers: listMcpServers(runtimeStatuses),
          builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID]),
          builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID]),
        }, status)
      }
      try {
        if (p === "/api/mcp" && m === "GET") {
          return await mcpListResponse(200)
        }
        if (p === "/api/mcp" && m === "POST") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          upsertMcpServer(body)
          await reloadAllWorkersMcp()
          return await mcpListResponse(201)
        }
        if (p === "/api/mcp/import-json" && m === "POST") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          importMcpJson(body)
          await reloadAllWorkersMcp()
          return await mcpListResponse(201)
        }
        if (p === "/api/mcp/reload" && m === "POST") {
          const wsRaw = url.searchParams.get("workspaceId")?.trim() || null
          let targetWorker = wsRaw ? workers.get(wsRaw) : workers.values().next().value
          if (!targetWorker) {
            const wsId = (wsRaw && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw) && workspaceExists(wsRaw))
              ? wsRaw
              : listWorkspaces()[0]?.id
            if (wsId) {
              targetWorker = worker(wsId)
              await targetWorker.ensure().catch(() => {})
            }
          }
          await reloadAllWorkersMcp()
          const runtimeStatuses: Record<string, McpRuntimeStatus> = {}
          if (targetWorker) {
            Object.assign(runtimeStatuses, await targetWorker.listMcpStatuses(null))
          }
          return json({
            schema: "killstata_mcp_servers",
            version: 1,
            servers: listMcpServers(runtimeStatuses),
            builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID], { forceProbe: true }),
            builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID], { forceProbe: true }),
          }, 200)
        }
        if (p === "/api/mcp/builtin/stata" && m === "GET") {
          const runtimeStatuses = await collectRuntimeStatuses(true)
          return json({
            schema: "killstata_builtin_stata",
            version: 1,
            builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID]),
          }, 200)
        }
        if (p === "/api/mcp/builtin/stata" && m === "PUT") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          updateBuiltinStataConfig(body)
          await reloadAllWorkersMcp()
          const runtimeStatuses = await collectRuntimeStatuses(true)
          return json({
            schema: "killstata_builtin_stata",
            version: 1,
            builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID]),
          }, 200)
        }
        if (p === "/api/mcp/builtin/stata/probe" && m === "POST") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (body !== null && (typeof body !== "object" || Array.isArray(body))) return fail(400, "请求体格式无效")
          const hasCustomPath = Boolean(body && Object.hasOwn(body, "customStataPath"))
          const targetPath = hasCustomPath
            ? validateCustomStataPath(body.customStataPath)
            : readBuiltinStataConfig().customStataPath
          const probe = probeLocalStata(targetPath, { forceProbe: true })
          const runtimeStatuses = await collectRuntimeStatuses(false)
          return json({
            schema: "killstata_builtin_stata_probe",
            version: 1,
            probe,
            builtinStata: getBuiltinStataView(runtimeStatuses[BUILTIN_STATA_MCP_ID], {
              probeOverride: probe,
              ...(hasCustomPath ? { customStataPathOverride: targetPath ?? null } : {}),
            }),
          }, 200)
        }
        if (p === "/api/mcp/builtin/r" && m === "GET") {
          const runtimeStatuses = await collectRuntimeStatuses(true)
          return json({
            schema: "killstata_builtin_r",
            version: 1,
            builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID]),
          }, 200)
        }
        if (p === "/api/mcp/builtin/r" && m === "PUT") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          updateBuiltinRConfig(body)
          await reloadAllWorkersMcp()
          const runtimeStatuses = await collectRuntimeStatuses(true)
          return json({
            schema: "killstata_builtin_r",
            version: 1,
            builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID]),
          }, 200)
        }
        if (p === "/api/mcp/builtin/r/probe" && m === "POST") {
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (body !== null && (typeof body !== "object" || Array.isArray(body))) return fail(400, "请求体格式无效")
          const hasCustomPath = Boolean(body && Object.hasOwn(body, "customRPath"))
          const targetPath = hasCustomPath
            ? validateCustomRPath(body.customRPath)
            : readBuiltinRConfig().customRPath
          const probe = probeLocalR(targetPath, { forceProbe: true })
          const runtimeStatuses = await collectRuntimeStatuses(false)
          return json({
            schema: "killstata_builtin_r_probe",
            version: 1,
            probe,
            builtinR: getBuiltinRView(runtimeStatuses[BUILTIN_R_MCP_ID], {
              probeOverride: probe,
              ...(hasCustomPath ? { customRPathOverride: targetPath ?? null } : {}),
            }),
          }, 200)
        }
        const mcpItem = /^\/api\/mcp\/([^/]+)$/.exec(p)
        if (mcpItem && m === "PUT") {
          const id = decodeURIComponent(mcpItem[1]!)
          const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
          upsertMcpServer({ ...body, id })
          await reloadAllWorkersMcp()
          return await mcpListResponse(200)
        }
        if (mcpItem && m === "DELETE") {
          const id = decodeURIComponent(mcpItem[1]!)
          deleteMcpServer(id)
          await reloadAllWorkersMcp()
          return await mcpListResponse(200)
        }
      } catch (e) {
        if (e instanceof McpRegistryError) return fail(e.status, e.message)
        throw e
      }
    }

    if (p === "/api/runtime/environment" && m === "GET") {
      const wsRaw = url.searchParams.get("workspaceId")?.trim() || null
      if (wsRaw && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(wsRaw)) {
        return fail(400, "项目标识格式无效")
      }
      const wsId = wsRaw && workspaceExists(wsRaw) ? wsRaw : null
      let pythonVersion: string | null = null
      let pythonReady = false
      try {
        const res = await promisify(execFile)(paths.python, ["-c", "import sys; print(sys.version.split()[0])"], {
          env: sanitizedPythonEnv(),
          timeout: 3000,
          maxBuffer: 4096,
        })
        const ver = String(res.stdout ?? "").trim()
        if (/^\d+\.\d+(?:\.\d+)?/.test(ver)) {
          pythonVersion = ver
          pythonReady = true
        }
      } catch {
        pythonVersion = null
        pythonReady = false
      }
      const econSet = new Set(["pyfixest", "linearmodels", "statsmodels", "rdrobust", "scipy", "scikit-learn", "statspai"])
      const dataSet = new Set(["duckdb", "pyreadstat", "pyarrow", "pandas", "numpy"])
      const groupOf = (name: string): RuntimePackageGroup =>
        econSet.has(name) ? "econometrics" : dataSet.has(name) ? "data" : "document"
      const locked = readLockedCorePackages(paths.engine)
      const corePackages: RuntimePackageEntry[] = Object.entries(locked).map(([name, version]) => ({
        name,
        version,
        group: groupOf(name),
      }))
      const workspacePydeps: WorkspacePydepsEntry[] = []
      if (wsId) {
        const manifest = readWorkspacePydepsManifest(workspacePaths(wsId).root)
        if (manifest) {
          for (const entry of Object.values(manifest.packages)) {
            workspacePydeps.push({
              name: entry.name,
              version: entry.version,
              requestedSpec: entry.requestedSpec,
              installedAt: entry.installedAt,
            })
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
            id,
            label: info.label,
            required: Array.isArray(info.required) ? info.required.filter((x): x is string => typeof x === "string") : [],
            recommended: Array.isArray(info.recommended) ? info.recommended.filter((x): x is string => typeof x === "string") : [],
            source: typeof info.source === "string" ? info.source : "",
          })
        }
      } catch { /* 配置文件读取失败时降级为空数组 */ }
      try {
        const excludedCategories = new Set(["output", "plots", "utils", "workflow", "agent"])
        const unified = loadUnifiedMethodCatalog()
        for (const m of unified) {
          if (m.tier !== 1 && excludedCategories.has(m.category)) continue
          methodCatalog.push({
            id: m.id,
            label: m.label,
            required: Array.isArray(m.requiredDiagnostics) ? m.requiredDiagnostics : [],
            recommended: [],
            source: m.citation ?? "",
            family: m.family,
            familyLabel: m.familyLabel,
            tier: m.tier,
            assumptions: Array.isArray(m.assumptions) ? m.assumptions : [],
            fn: m.fn,
          })
        }
      } catch { /* StatsPAI 目录读取失败时降级 */ }
      const envView: RuntimeEnvironmentView = {
        schema: "killstata_runtime_environment",
        version: 1,
        platform: process.platform,
        arch: process.arch,
        pythonVersion,
        pythonReady,
        corePackages,
        workspaceId: wsId,
        workspacePydeps,
        methodCatalog,
      }
      return json(envView)
    }
    if (p === "/api/settings/models" && m === "GET") {
      const requested = url.searchParams.get("provider")?.trim()
      const requestedProtoRaw = url.searchParams.get("protocol")?.trim()
      let providerId: string, base: string, cred: { key?: string; error?: CredentialStoreError }, proto: ModelProtocol, prov: Provider | undefined
      if (!requested) {
        const u = resolveUpstream()
        prov = u.provider
        providerId = u.provider.id
        proto = requestedProtoRaw ? (requestedProtoRaw as ModelProtocol) : (u.settings.protocol ?? providerDefaultProtocol(u.provider))
        if (requestedProtoRaw && !providerProtocols(u.provider).includes(proto)) return fail(400, "该厂商不支持所选协议")
        base = requestedProtoRaw
          ? (process.env.UPSTREAM_BASE_URL ?? u.settings.baseURL ?? providerBaseURL(u.provider, proto, u.settings.region))
          : u.baseURL
        cred = readApiKeyFor(u.provider)
      } else {
        prov = resolveProviderById(requested); if (!prov) return fail(400, "未知厂商")
        const s = getSettings(), sameProvider = prov.id === s.provider
        proto = requestedProtoRaw ? (requestedProtoRaw as ModelProtocol) : (sameProvider ? (s.protocol ?? providerDefaultProtocol(prov)) : providerDefaultProtocol(prov))
        if (requestedProtoRaw && !providerProtocols(prov).includes(proto)) return fail(400, "该厂商不支持所选协议")
        const regionId = sameProvider ? s.region : undefined
        const regionBase = providerBaseURL(prov, proto, regionId)
        providerId = prov.id
        base = sameProvider ? (process.env.UPSTREAM_BASE_URL ?? s.baseURL ?? regionBase) : regionBase
        cred = readApiKeyFor(prov)
      }
      try {
        base = cleanHttpUrl(base, false)!
      } catch (e) {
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
      if (!b || typeof b !== "object" || Array.isArray(b) || (b.baseURL !== undefined && typeof b.baseURL !== "string") || (b.draft !== undefined && typeof b.draft !== "boolean")) return fail(400, "模型列表请求格式无效")
      if (b.draft === true) {
        const protoRaw = b.protocol === undefined ? "openai-completions" : b.protocol
        if (protoRaw !== "openai-completions" && protoRaw !== "anthropic-messages") return fail(400, "协议必须是 openai-completions 或 anthropic-messages")
        let base: string
        try {
          base = cleanHttpUrl(b.baseURL, false)!
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
          return fail(400, (e as Error).message)
        }
        let key = ""
        if (b.apiKey !== undefined && b.apiKey !== null && b.apiKey !== "") {
          try {
            key = validateApiKey(b.apiKey)
          } catch (e) {
            return fail(400, (e as Error).message)
          }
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
      try {
        parsedBaseURL = cleanHttpUrl(b.baseURL, true)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
        return fail(400, (e as Error).message)
      }
      const targetRegion = String(b.region ?? (sameProvider ? s.region : prov.regions[0]!.id))
      const regionBase = providerBaseURL(prov, proto, targetRegion)
      const currentBase = process.env.UPSTREAM_BASE_URL ?? s.baseURL ?? regionBase
      const defaultBase = sameProvider ? (process.env.UPSTREAM_BASE_URL ?? regionBase) : regionBase
      const rawBase = b.baseURL === undefined ? (sameProvider ? currentBase : defaultBase) : (parsedBaseURL ?? defaultBase)
      let base: string
      try {
        base = cleanHttpUrl(rawBase, false)!
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
        return fail(400, (e as Error).message)
      }
      const cred = readApiKeyFor(prov)
      if (!cred.key && !isKeylessProvider(prov)) return json({ ok: false, error: cred.error ? cred.error.message : "尚未配置该厂商的密钥" })
      if (parsedBaseURL !== undefined && cred.key) {
        const trustedOrigins = new Set<string>()
        const addOrigin = (u: string | undefined) => {
          if (!u) return
          try { trustedOrigins.add(new URL(u).origin) } catch {}
        }
        for (const r of prov.regions) addOrigin(r.baseURL)
        for (const m of Object.values(prov.protocolBaseURLs ?? {})) {
          for (const u of Object.values(m ?? {})) addOrigin(u)
        }
        if (sameProvider) {
          addOrigin(s.baseURL)
          addOrigin(process.env.UPSTREAM_BASE_URL)
        }
        const targetUrl = new URL(base)
        const isLoopback = targetUrl.hostname === "127.0.0.1" || targetUrl.hostname === "localhost" || targetUrl.hostname === "::1" || targetUrl.hostname === "[::1]"
        if (!isLoopback && !trustedOrigins.has(targetUrl.origin)) {
          return fail(400, "不允许向未保存或非官方域名发送已保存密钥，请先保存自定义地址或使用草稿测试")
        }
      }
      return json(await fetchModels(prov.id, base, cred.key ?? "", proto))
    }
    // 浏览本机目录（只列目录和数据文件；密钥目录和我们自己的数据目录不可见，见 local-files.ts）
    if (p === "/api/local/browse" && m === "GET") {
      try { return json(browseLocal(url.searchParams.get("path") ?? undefined)) }
      catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
    }
    if (p === "/api/workspaces" && m === "GET") return json(listWorkspaces())
    if (p === "/api/workspaces" && m === "POST") return json(createWorkspace(String(((await readBoundedJson(req)) as any).name ?? ""), experiment?.product), 201)
    if (p === "/api/workspaces/from-local-dir" && m === "POST") {
      const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.path !== "string" || !body.path.trim()) return fail(400, "需要提供有效的本地文件夹路径")
      if (body.name !== undefined && typeof body.name !== "string") return fail(400, "项目名称必须是字符串")
      let folder
      try { folder = inspectLocalFolderForWorkspace(body.path.trim(), { extraDenied: [paths.harnessRoot] }) }
      catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
      const wsName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : folder.name
      const created = createWorkspace(wsName, experiment?.product, undefined, { sourceDir: folder.path })
      return json({ workspace: created }, 201)
    }
    if (p === "/api/workspaces/search") {
      if (m !== "GET") return fail(405, "不支持的操作")
      const allowedQuery = new Set(["q", "limit"])
      for (const k of url.searchParams.keys()) {
        if (!allowedQuery.has(k) || url.searchParams.getAll(k).length !== 1) return json({ error: `无效的搜索参数：${k}`, code: "search_invalid_query" }, 400)
      }
      if (!url.searchParams.has("q")) return json({ error: "搜索关键词不能为空", code: "search_invalid_query" }, 400)
      let limit: number | undefined
      const rawLimit = url.searchParams.get("limit")
      if (rawLimit !== null) {
        if (!/^[1-9][0-9]*$/.test(rawLimit)) return json({ error: "limit 必须是正整数", code: "search_invalid_limit" }, 400)
        limit = Number(rawLimit)
      }
      try {
        return json(searchWorkspaces(dataRoot, url.searchParams.get("q")!, ...(limit !== undefined ? [{ limit }] : [])))
      } catch (e) {
        if (e instanceof WorkspaceSearchError) return json({ error: e.message, code: e.code }, e.status)
        throw e
      }
    }
    const ws = /^\/api\/workspaces\/([^/]+)(\/.*)?$/.exec(p)
    if (!ws) return fail(404, "not found")
    const id = ws[1]!; const rest = ws[2] ?? ""
    if (!workspaceExists(id)) return fail(404, "工作区不存在")
    const wp = workspacePaths(id)
    const decisionReferenceResponse = await handleDecisionReferenceHTTP(req, url, rest, wp)
    if (decisionReferenceResponse) return decisionReferenceResponse
    const diagnosticsResponse = await handleDiagnosticsHTTP(req, url, wp, { read: readDiagnostics, export: exportDiagnostics })
    if (diagnosticsResponse) return diagnosticsResponse
    const w = worker(id)
    const workspaceMethodResponse = await handleMethodPackageHTTP(req, url, wp, /\/method-packages\/[^/]+\/versions\/[^/]+\/checks$/.test(url.pathname) ? methodCheckService(id) : undefined)
    if (workspaceMethodResponse) return workspaceMethodResponse

    if (rest === "" && m === "PATCH") { try { return json(renameWorkspace(id, ((await readBoundedJson(req)) as any).name)) } catch (e) { if (e instanceof BoundedJsonError) throw e; return fail(400, (e as Error).message) } }
    if (rest === "" && m === "DELETE") {
      if (w.hasActive()) return fail(409, "这个工作区有正在运行的研究，请先停止")
      if (dataProfiles.hasPending(id)) return json({ error: "数据体检正在进行，完成后再删除工作区。", code: "profile_pending" }, 409)
      if (verifications.get(id)?.hasPending()) return json({ error: "独立复算正在进行，完成或取消后再删除工作区。", code: "verification_running" }, 409)
      if (researchBranches.get(id)?.hasPending()) return json({ error: "研究分支正在创建，完成或取消后再删除父工作区。", code: "branch_running" }, 409)
      if ([...runningMonteCarlo].some((k) => k.startsWith(`${id}:`))) return json({ error: "蒙特卡洛验证正在进行，完成后再删除工作区。", code: "monte_carlo_running" }, 409)
      await w.stopAndWait(); workers.delete(id)
      dataProfiles.invalidate(id)
      verifications.delete(id)
      researchBranches.delete(id)
      const trashed = trashWorkspaceWithTarget(id)
      return json({ ok: true, movedTo: trashed.target === "system_trash" ? "system_trash" : path.relative(paths.data, trashed.dest) })
    }
    if (rest === "/reveal" && m === "POST") {
      const body = await readBoundedJson(req)
      try {
        revealDirectory(resolveRevealDirectory(wp, body, { sourceDir: readWorkspaceSourceDir(wp), extraDenied: [paths.harnessRoot] }))
        return json({ ok: true })
      } catch (e) {
        if (e instanceof LocalFileError) return fail(e.status, e.message)
        throw e
      }
    }

    if (rest === "/conventions" && m === "GET") return json(readGlobalConventionsView())
    if (rest === "/conventions" && m === "PUT") {
      const text = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} })) as any
      if (typeof text.text !== "string") return fail(400, "缺少 text")
      try { saveGlobalConventions(text.text); return json({ ok: true }) }
      catch (e) { if (e instanceof ConventionsTooLarge) return json({ error: e.message, code: "too_large", bytes: e.bytes, maxBytes: MAX_CONVENTIONS_BYTES }, 413); throw e }
    }
    if (rest === "/events" && m === "GET") { void w.ensure().catch(() => {}); return sse(w, req) }
    if (rest === "/state" && m === "GET") {
      const deliveries = (() => { try { return listDeliveries(wp) } catch { return [] } })()
      const undelivered = (() => { try { return listUndelivered(wp) } catch { return [] } })()
      const plans = (() => { try { return listPlans(wp) } catch { return [] } })()
      const results = (() => { try { return listResults(wp) } catch { return [] } })()
      const active = w.activeTurns().filter((t) => t.turnId !== "pending")
      const reqThreadId = url.searchParams.get("threadId")
      const queryParam = url.searchParams.get("query")
      const usage = w.usageSnapshots()
      const activeIds = active.map((t) => t.threadId)
      const { workflowStage, dataQualityGate, pendingValidators } = deriveWorkspaceWorkflowState(wp, { threadId: reqThreadId, deliveries, plans, results, activeThreadIds: activeIds })
      const ledger = Object.fromEntries(ledgerThreads(wp).map((t) => [t, (() => { try { return readLedger(wp, t) } catch { return [] } })()]))
      const usageEntry = reqThreadId ? usage.find((u) => u.threadId === reqThreadId) : undefined
      const cumulativeTokens = typeof usageEntry?.consumption?.cumulative?.total === "number"
        ? usageEntry.consumption.cumulative.total
        : (typeof (usageEntry as any)?.totals?.totalTokens === "number" ? (usageEntry as any).totals.totalTokens : null)
      const dynamicHarness = deriveDynamicHarnessState(wp, {
        threadId: reqThreadId,
        deliveries,
        plans,
        results,
        activeThreadIds: activeIds,
        query: queryParam ?? (reqThreadId ? w.lastThreadQuery(reqThreadId) : null),
        cumulativeTokens,
      })
      return json({ pending: w.pendingInteractions(), deliveries, undelivered, plans, results, ledger, active, usage, workflowStage, dataQualityGate, pendingValidators, dynamicHarness })
    }
    if (rest === "/dynamic-harness" && m === "GET") {
      const allowedQuery = new Set(["threadId", "query", "skillSelection"])
      for (const k of url.searchParams.keys()) {
        if (!allowedQuery.has(k) || url.searchParams.getAll(k).length !== 1) return fail(400, `无效的查询参数：${k}`)
      }
      const hasThreadId = url.searchParams.has("threadId")
      const reqThreadId = url.searchParams.get("threadId")
      if (hasThreadId && (!reqThreadId || !UUID_RE.test(reqThreadId))) {
        return fail(400, "threadId 必须是合法 UUID")
      }
      const queryParam = url.searchParams.get("query")
      const rawSkillSel = url.searchParams.get("skillSelection")
      if (rawSkillSel !== null && rawSkillSel !== "static" && rawSkillSel !== "dynamic") {
        return fail(400, "skillSelection 必须是 static 或 dynamic")
      }
      const skillSel = rawSkillSel === "static" || rawSkillSel === "dynamic" ? rawSkillSel : undefined
      const active = w.activeTurns().filter((t) => t.turnId !== "pending")
      const usage = w.usageSnapshots()
      const usageEntry = reqThreadId ? usage.find((u) => u.threadId === reqThreadId) : undefined
      const cumulativeTokens = typeof usageEntry?.consumption?.cumulative?.total === "number"
        ? usageEntry.consumption.cumulative.total
        : (typeof (usageEntry as any)?.totals?.totalTokens === "number" ? (usageEntry as any).totals.totalTokens : null)
      const snapshot = deriveDynamicHarnessState(wp, {
        threadId: reqThreadId,
        explicitThreadId: hasThreadId,
        activeThreadIds: active.map((t) => t.threadId),
        query: queryParam ?? (reqThreadId ? w.lastThreadQuery(reqThreadId) : null),
        ...(skillSel ? { skillSelection: skillSel } : {}),
        cumulativeTokens,
      })
      return json(snapshot)
    }
    if (rest === "/threads" && m === "GET") return json(await w.listThreads(url.searchParams.get("archived") === "1"))
    if (rest === "/threads" && m === "POST") {
      const buf = new Uint8Array(4096); let len = 0
      if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
        if (len + chunk.byteLength > buf.length) return fail(413, "请求体过大。")
        buf.set(chunk, len); len += chunk.byteLength
      }
      let profile: ThreadProfile | undefined
      if (len > 0) {
        let body: unknown
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len))) }
        catch { return fail(400, "请求体须为有效 JSON。") }
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "profile")) return fail(400, "不支持的新建研究参数。")
        if (Object.hasOwn(body, "profile")) {
          const p = (body as { profile: unknown }).profile
          if (p !== "free" && p !== "managed") return fail(400, "研究档位只能为 free 或 managed。")
          profile = p
        }
      }
      const id_ = ws[1]!; const id = await w.createThread(profile ? { profile } : undefined)
      bind(id_, id, { provider: selectedProvider(), model: selectedModel() })
      return json({ id, ...(profile === "managed" ? { profile } : {}) }, 201)
    }
    const branchRoute = /^\/threads\/([0-9a-f-]+)\/runs\/([0-9a-f-]+)\/(branch-basis|branches)$/.exec(rest)
    const branchRuns = /^\/threads\/([0-9a-f-]+)\/branch-runs$/.exec(rest)
    const branchComparison = /^\/threads\/([0-9a-f-]+)\/branch-comparison$/.exec(rest)
    if (rest === "/branch-origin" || rest === "/branch-origin/details" || branchRuns || branchRoute || branchComparison) {
      if (branchRoute?.[3] === "branches" ? m !== "POST" && m !== "GET" : m !== "GET") return fail(405, "不支持的操作")
      try {
        if (branchComparison) {
          const keys = ["expectedBasisSHA256", "runId", "expectedResultSHA256"]
          if (url.searchParams.size !== keys.length || keys.some(key => url.searchParams.getAll(key).length !== 1)) throw new ResearchBranchError("branch_invalid")
          return json(readResearchBranchComparison(wp, branchComparison[1]!, Object.fromEntries(url.searchParams)))
        }
        if (rest === "/branch-origin" || rest === "/branch-origin/details") {
          if (url.searchParams.size) throw new ResearchBranchError("branch_invalid")
          return json(rest.endsWith("/details") ? readResearchBranchOriginDetails(wp) : readResearchBranchOrigin(wp))
        }
        const offset = () => {
          if ([...url.searchParams.keys()].some(key => key !== "offset") || url.searchParams.getAll("offset").length > 1) throw new ResearchBranchError("branch_invalid")
          const raw = url.searchParams.get("offset") ?? "0", value = Number(raw)
          if (!/^(?:0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(value)) throw new ResearchBranchError("branch_invalid")
          return value
        }
        if (branchRuns) return json(branchService(id).candidates(branchRuns[1]!, offset()))
        const [, threadId, runId, action] = branchRoute!
        if (action === "branches" && m === "GET") return json(branchService(id).history(threadId!, runId!, offset()))
        if (action === "branch-basis") {
          if (url.searchParams.size !== 1 || url.searchParams.getAll("expectedResultSHA256").length !== 1) throw new ResearchBranchError("branch_invalid")
          return json(branchService(id).preview(threadId!, runId!, url.searchParams.get("expectedResultSHA256")!))
        }
        if (url.searchParams.size) throw new ResearchBranchError("branch_invalid")
        const raw = new Uint8Array(4096); let length = 0
        if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          if (length + chunk.byteLength > raw.length) return fail(413, "研究分支请求过大。")
          raw.set(chunk, length); length += chunk.byteLength
        }
        let body: unknown
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) } catch { throw new ResearchBranchError("branch_invalid") }
        return json(await branchService(id).create(threadId!, runId!, body, { signal: req.signal, isCurrent: () => !req.signal.aborted && workspaceExists(id) }), 201)
      } catch (error) {
        const rejected = error instanceof ResearchBranchError ? error : new ResearchBranchError("branch_failed")
        return json({ error: rejected.message, code: rejected.code }, rejected.status)
      }
    }
    const verificationRuns = /^\/threads\/([0-9a-f-]+)\/verification-runs$/.exec(rest)
    const verificationRoute = /^\/threads\/([0-9a-f-]+)\/runs\/([0-9a-f-]+)\/verifications(?:\/([0-9a-f-]+))?$/.exec(rest)
    if (verificationRuns || verificationRoute) {
      if (verificationRuns ? m !== "GET" : verificationRoute![3] ? m !== "GET" : m !== "GET" && m !== "POST") return fail(405, "不支持的操作")
      try {
        const service = verificationService(id, w)
        if (verificationRuns) {
          if ([...url.searchParams.keys()].some(k => k !== "offset") || url.searchParams.getAll("offset").length > 1) throw new VerificationError("verification_invalid")
          const raw = url.searchParams.get("offset") ?? "0", offset = Number(raw)
          if (!/^(?:0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(offset)) throw new VerificationError("verification_invalid")
          return json(service.candidates(verificationRuns[1]!, offset))
        }
        if (url.searchParams.size) throw new VerificationError("verification_invalid")
        const [, tid, runId, reportId] = verificationRoute!
        if (reportId) return json(service.read(tid!, runId!, reportId))
        if (m === "GET") return json(service.list(tid!, runId!))
        const raw = new Uint8Array(4096); let length = 0
        if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          if (length + chunk.byteLength > raw.length) return fail(413, "独立复算请求过大。")
          raw.set(chunk, length); length += chunk.byteLength
        }
        let body: unknown
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) } catch { throw new VerificationError("verification_invalid") }
        return json(await service.create(tid!, runId!, body, { signal: req.signal, isCurrent: () => !req.signal.aborted && workspaceExists(id) }))
      } catch (error) {
        const failure = error instanceof VerificationError ? error : new VerificationError("verification_failed")
        return json({ error: failure.message, code: failure.code }, failure.status)
      }
    }
    const stateRoute = /^\/threads\/([0-9a-f-]+)\/research-state(?:\/refs\/([^/]+))?$/.exec(rest)
    if (stateRoute) {
      if (m !== "GET") return fail(405, "不支持的操作")
      try {
        let request: unknown = { action: "summary" }
        if (stateRoute[2]) {
          const keys = ["snapshotId", "expectedSHA256", "offset", "limit"]
          if ([...url.searchParams.keys()].some(key => !keys.includes(key) || url.searchParams.getAll(key).length !== 1) || !url.searchParams.has("snapshotId") || !url.searchParams.has("expectedSHA256")) throw new ResearchStateError("state_invalid")
          const numeric = (key: string) => { const value = url.searchParams.get(key); if (value === null) return undefined; if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new ResearchStateError("state_invalid"); return Number(value) }
          request = { action: "read", snapshotId: url.searchParams.get("snapshotId"), refId: stateRoute[2], expectedSHA256: url.searchParams.get("expectedSHA256"), ...(url.searchParams.has("offset") ? { offset: numeric("offset") } : {}), ...(url.searchParams.has("limit") ? { limit: numeric("limit") } : {}) }
        } else if (url.searchParams.size) throw new ResearchStateError("state_invalid")
        return json(await w.researchStateView(stateRoute[1]!, request, () => !req.signal.aborted && workspaceExists(id)))
      } catch (error) {
        const codes = ["state_invalid", "state_missing", "state_changed", "state_limit", "state_unavailable"] as const
        const code = codes.find(value => error && typeof error === "object" && "code" in error && error.code === value)
        const failure = new ResearchStateError(code ?? "state_unavailable")
        return json({ error: failure.message, code: failure.code }, failure.status)
      }
    }
    const stataDoThread = /^\/threads\/([^/]+)\/(?:stata-do|stata\.do)$/.exec(rest)
    if (stataDoThread) {
      if (m !== "GET") return fail(405, "不支持的操作")
      if (url.searchParams.size) return fail(400, "Stata 脚本请求参数无效。")
      try {
        const script = buildStataDoForThread(wp, stataDoThread[1]!)
        return new Response(script.content, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename="${script.filename}"` } })
      } catch (error) {
        if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
        throw error
      }
    }
    const th = /^\/threads\/([0-9a-f-]+)(\/.*)?$/.exec(rest)
    if (th) {
      const tid = th[1]!; const sub = th[2] ?? ""
      if (sub === "" && m === "GET") return json(await w.readThread(tid))
      if (sub === "/turns" && m === "POST") {
        const pending = unconfirmed(wp, walk(wp.inputs).map((f) => f.path))
        if (pending.length) return json({ error: `请先确认数据读取方式（工作表与表头）：${pending.join("、")}`, code: "inputs_unconfirmed", files: pending }, 409)
        const body = (await readBoundedJson(req, MAX_TURN_IMAGES_TOTAL_CHARS + DEFAULT_JSON_LIMIT).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        let images: string[]
        try { images = parseTurnImages(body.images) } catch (e) { return fail(400, (e as Error).message) }
        const text = String(body.text ?? "").trim()
        if (!text && !images.length) return fail(400, "内容不能为空")
        const effectiveText = text || "请结合附图分析"
        const mode = body.mode ?? "default"
        if (mode !== "default" && mode !== "plan") return fail(400, "mode 只能是 default 或 plan")
        if (!selectedKey() && !(!experiment && isKeylessProvider(resolveProviderById(selectedProvider())))) {
          const credErr = !experiment ? readApiKeyFor(selectedProvider()).error : undefined
          return credErr ? json({ error: credErr.message, code: credErr.code }, 409) : fail(409, "尚未配置模型密钥")
        }
        let turnId: string
        const skills = Array.isArray(body.skills) ? body.skills.filter((s: unknown): s is string => typeof s === "string") : undefined
        const mentions = Array.isArray(body.mentions) ? body.mentions : undefined
        try { turnId = await w.startTurn(tid, effectiveText, mode, images, skills || mentions ? { skills, mentions } : undefined) }
        catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e }
        const bound = bindingOf(id, tid)
        const active = w.activeBinding(tid)
        const nextProvider = active?.provider ?? selectedProvider(), nextModel = active?.model ?? selectedModel()
        if (!bound || bound.provider !== nextProvider || bound.model !== nextModel) bind(id, tid, { provider: nextProvider, model: nextModel })
        return json({ turnId }, 202)
      }
      if (sub === "/model" && m === "PUT") {
        if (experiment) return fail(403, "实验模式下不允许切换模型")
        const body = await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "切换模型参数必须是对象")
        const allowedKeys = new Set(["provider", "model", "modelName", "region", "baseURL", "protocol", "reasoningEffort", "maxOutputTokens", "modelInfo", "imageInputEnabled"])
        for (const k of Object.keys(body)) if (!allowedKeys.has(k)) return fail(400, `不支持的模型切换参数：${k}`)
        const knownLocal = w.ownsThread(tid)
          || Boolean(bindingOf(id, tid))
          || existsSync(path.join(wp.codexHome, "harness-threads", `${tid}.json`))
          || existsSync(path.join(wp.root, "ledger", `${tid}.json`))
        if (!knownLocal) {
          const hasSessions = existsSync(path.join(wp.codexHome, "sessions"))
          const knownInCodex = hasSessions && (
            (await w.listThreads(false)).some((t) => t.id === tid)
            || (await w.listThreads(true)).some((t) => t.id === tid)
          )
          if (!knownInCodex) return json({ error: "找不到对应的研究线程", code: "thread_not_found" }, 404)
        }
        if (w.isThreadActivelyRunning(tid)) return json({ error: "当前研究回合正在执行，请等待完成或进入等待确认后再切换模型", code: "turn_in_progress" }, 409)
        const b = body as Record<string, any>
        let saved
        try {
          saved = saveSettings({
            ...(Object.hasOwn(b, "provider") ? { provider: b.provider } : {}),
            ...(Object.hasOwn(b, "model") ? { model: b.model } : {}),
            ...(Object.hasOwn(b, "modelName") ? { modelName: b.modelName } : {}),
            ...(Object.hasOwn(b, "region") ? { region: b.region } : {}),
            ...(Object.hasOwn(b, "baseURL") ? { baseURL: b.baseURL } : {}),
            ...(Object.hasOwn(b, "protocol") ? { protocol: b.protocol } : {}),
            ...(Object.hasOwn(b, "reasoningEffort") ? { reasoningEffort: b.reasoningEffort } : {}),
            ...(Object.hasOwn(b, "maxOutputTokens") ? { maxOutputTokens: b.maxOutputTokens } : {}),
            ...(Object.hasOwn(b, "modelInfo") ? { modelInfo: b.modelInfo } : {}),
            ...(Object.hasOwn(b, "imageInputEnabled") ? { imageInputEnabled: b.imageInputEnabled } : {}),
          })
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL")
          if ((e as NodeJS.ErrnoException).code) throw e
          return fail(400, (e as Error).message)
        }
        try {
          w.applyThreadSwitch(tid)
        } catch (e) {
          if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409)
          throw e
        }
        for (const [otherId, otherWorker] of workers) {
          if (otherId !== id) otherWorker.markConfigChanged()
        }
        const active = w.activeBinding(tid)
        bind(id, tid, active ?? { provider: saved.provider, model: saved.model })
        return json({
          ok: true,
          provider: saved.provider,
          model: saved.model,
          reasoningEffort: saved.reasoningEffort ?? null,
          maxOutputTokens: saved.maxOutputTokens ?? null,
        })
      }
      if (sub === "/steer" && m === "POST") {
        const body = (await readBoundedJson(req, MAX_TURN_IMAGES_TOTAL_CHARS + DEFAULT_JSON_LIMIT).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        let images: string[]
        try { images = parseTurnImages(body.images) } catch (e) { return fail(400, (e as Error).message) }
        const text = String(body.text ?? "").trim()
        if (!text && !images.length) return fail(400, "内容不能为空")
        const effectiveText = text || "请结合附图分析"
        try { return json(await w.steer(tid, effectiveText, body.turnId ? String(body.turnId) : undefined, body.clientRequestId ? String(body.clientRequestId) : undefined, images), 202) }
        catch (e) { if (e instanceof SteerError) return json({ error: e.message, code: e.code }, 409); throw e }
      }
      if (sub === "/fork" && m === "POST") {
        const body = await readBoundedJson(req, MAX_TURN_IMAGES_TOTAL_CHARS + DEFAULT_JSON_LIMIT, { allowEmpty: true })
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "分叉参数必须是对象")
        const allowedForkKeys = new Set(["lastTurnId", "beforeTurnId", "editPrompt", "images"])
        for (const k of Object.keys(body)) if (!allowedForkKeys.has(k)) return fail(400, `不支持的分叉参数：${k}`)
        if (Object.hasOwn(body, "lastTurnId") && body.lastTurnId !== undefined && body.lastTurnId !== null && typeof body.lastTurnId !== "string") {
          return fail(400, "lastTurnId 必须是字符串或 null")
        }
        if (Object.hasOwn(body, "beforeTurnId") && body.beforeTurnId !== undefined && (typeof body.beforeTurnId !== "string" || !body.beforeTurnId)) {
          return fail(400, "beforeTurnId 必须是非空字符串")
        }
        if (body.lastTurnId !== undefined && body.beforeTurnId !== undefined) {
          return fail(400, "不能同时指定 lastTurnId 和 beforeTurnId")
        }
        let editPrompt: string | undefined
        if (Object.hasOwn(body, "editPrompt") && body.editPrompt !== undefined) {
          if (typeof body.editPrompt !== "string" || body.editPrompt.length > 200_000) return fail(400, "editPrompt 格式无效或过长")
          editPrompt = body.editPrompt
        }
        let images: string[] | undefined
        if (Object.hasOwn(body, "images") && body.images !== undefined) {
          try { images = parseTurnImages(body.images) } catch (e) { return fail(400, (e as Error).message) }
        }
        const forkOptions: Parameters<WorkspaceWorker["forkThread"]>[1] = {
          ...(editPrompt !== undefined ? { editPrompt } : {}),
          ...(images !== undefined ? { images } : {}),
          ...(body.lastTurnId === null || body.lastTurnId === ""
            ? { beforeFirst: true }
            : typeof body.lastTurnId === "string"
              ? { lastTurnId: body.lastTurnId }
              : typeof body.beforeTurnId === "string"
                ? { beforeTurnId: body.beforeTurnId }
                : {}),
        }
        const bound = bindingOf(id, tid)
        try {
          const forked: ForkThreadResponse = await w.forkThread(tid, forkOptions)
          bind(id, forked.id, bound ?? { provider: selectedProvider(), model: selectedModel() }) // 分叉继承原研究的厂商绑定
          return json(forked, 201)
        } catch (e) { if (e instanceof ForkError) return json({ error: e.message, code: e.code }, 409); throw e }
      }
      if (sub === "" && m === "PATCH") { try { await w.renameThread(tid, cleanName(((await readBoundedJson(req)) as any).name, 200)); return json({ ok: true }) } catch (e) { if (e instanceof BoundedJsonError) throw e; return fail(400, (e as Error).message) } }
      if (sub === "/auto-title" && m === "POST") {
        if (experiment) return json({ title: null, skipped: true })
        const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体格式无效")
        const text = typeof body.text === "string" ? body.text.trim() : ""
        if (!text) return fail(400, "内容不能为空")
        if (text.length > 8000) return fail(400, "内容过长")
        if (!selectedKey() && !isKeylessProvider(resolveProviderById(selectedProvider()))) return json({ title: null })
        const title = await w.autoTitleThread(tid, text)
        return json({ title })
      }
      if (sub === "/archive" && m === "POST") { try { await w.archiveThread(tid); return json({ ok: true }) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
      if (sub === "/unarchive" && m === "POST") { await w.unarchiveThread(tid); return json({ ok: true }) }
      if (sub === "" && m === "DELETE") { try { await w.deleteThread(tid); return json({ ok: true }) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
      if (sub === "/compact" && m === "POST") { try { await w.compact(tid); return json({ ok: true, threadId: tid }, 202) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
      if (sub === "/interrupt" && m === "POST") { await w.interrupt(tid, String(((await readBoundedJson(req)) as any).turnId)); return json({ ok: true }) }
    }
    const ia = /^\/interactions\/([0-9a-f-]+)$/.exec(rest)
    if (ia && m === "POST") {
      const targetTid = w.pendingInteractions().find((x) => x.id === ia[1])?.threadId
      try {
        w.reply(ia[1]!, (await readInteractionBody(req)) as InteractionReply)
        if (targetTid) {
          const active = w.activeBinding(targetTid)
          if (active) bind(id, targetTid, active)
        }
        return json({ ok: true })
      }
      catch (e) {
        if (e instanceof InteractionBodyError) return fail(e.status, e.message)
        if (e instanceof AnswerReceiptError) {
          const status = e.code === "answer_invalid" ? 400 : e.code === "answer_limit" ? 413 : 409
          return json({ error: e.message, code: e.code }, status)
        }
        return fail(409, (e as Error).message)
      }
    }
    const reportPortable = /^\/deliveries\/([0-9a-f-]+)\/report-reproduction-bundle$/.exec(rest)
    if (reportPortable) {
      if (m !== "POST") return fail(405, "不支持的操作")
      if (url.searchParams.size) return fail(400, "报告复现包请求参数无效。")
      const raw = new Uint8Array(4096); let length = 0
      if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
        if (length + chunk.byteLength > raw.length) return fail(413, "报告复现包请求过大。")
        raw.set(chunk, length); length += chunk.byteLength
      }
      let body: any
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) }
      catch { return fail(400, "报告复现包请求须为有效JSON。") }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(" ") !== "recoverExactRenderer reportId" || body.recoverExactRenderer !== true || typeof body.reportId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.reportId)) return fail(400, "须明确选择报告并允许原指纹精确恢复。")
      try {
        const result = buildReportPortableBundle(wp, reportPortable[1]!, body.reportId, () => !req.signal.aborted && workspaceExists(id))
        return new Response(result.raw, { headers: { "content-type": "application/zip", "content-length": String(result.bytes), "x-content-sha256": result.sha256, "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("研究复现包-报告-" + body.reportId.slice(0, 8) + ".zip")}` } })
      } catch (error) {
        const failure = error instanceof ReportPortableReproductionError ? error : new ReportPortableReproductionError("report_portable_unavailable")
        return json({ error: failure.message, code: failure.code }, failure.status)
      }
    }
    const portable = /^\/deliveries\/([0-9a-f-]+)\/reproduction-bundle$/.exec(rest)
    if (portable) {
      if (m !== "GET") return fail(405, "不支持的操作")
      if (url.searchParams.size) return fail(400, "完整复现包请求参数无效。")
      try {
        const result = buildPortableBundle(wp, portable[1]!, () => !req.signal.aborted && workspaceExists(id))
        return new Response(result.raw, { headers: { "content-type": "application/zip", "content-length": String(result.bytes), "x-content-sha256": result.sha256, "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("研究复现包-" + portable[1]!.slice(0, 8) + ".zip")}` } })
      } catch (error) {
        const failure = error instanceof PortableReproductionError ? error : new PortableReproductionError("portable_unavailable")
        return json({ error: failure.message, code: failure.code }, failure.status)
      }
    }
    const stataDoDelivery = /^\/deliveries\/([^/]+)\/(?:stata-do|stata\.do)$/.exec(rest)
    if (stataDoDelivery) {
      if (m !== "GET") return fail(405, "不支持的操作")
      if (url.searchParams.size) return fail(400, "Stata 脚本请求参数无效。")
      try {
        const script = buildStataDoScript(wp, stataDoDelivery[1]!)
        return new Response(script.content, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename="${script.filename}"` } })
      } catch (error) {
        if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
        throw error
      }
    }
    const monteCarlo = /^\/deliveries\/([^/]+)\/monte-carlo$/.exec(rest)
    if (monteCarlo) {
      if (m !== "POST") return fail(405, "不支持的操作")
      const did = monteCarlo[1]!
      const d = deliveryById(wp, did)
      if (!d) return fail(404, "交付不存在")
      if (d.credibilityTier !== "L3" || d.ledger?.method?.implementation !== "handwritten" || d.provenance !== "script_reproduced" || !d.entrypoint) {
        return json({ error: "仅支持对已复现的 L3 手写估计量交付执行按需蒙特卡洛验证。", code: "monte_carlo_not_applicable" }, 409)
      }
      const mcLockKey = `${id}:${d.id}`
      if (runningMonteCarlo.has(mcLockKey)) {
        return json({ error: "该交付已有蒙特卡洛验证正在运行。", code: "monte_carlo_running" }, 409)
      }
      runningMonteCarlo.add(mcLockKey)
      let jobDir: string | undefined
      try {
        const body = await readBoundedJson(req, DEFAULT_JSON_LIMIT, { allowEmpty: true })
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体必须是对象。")
        for (const k of Object.keys(body)) {
          if (k !== "reps") return fail(400, `不支持的参数：${k}`)
        }
        const reps = body.reps === undefined ? 50 : body.reps
        if (typeof reps !== "number" || !Number.isInteger(reps) || reps < 50 || reps > 500) {
          return fail(400, "reps 必须是 50 至 500 之间的整数。")
        }
        const mainRel = d.ledger?.mainResult
        if (!mainRel) return json({ error: "交付缺少主结果文件。", code: "monte_carlo_not_applicable" }, 409)
        const flowEntry = d.files.find(f => path.basename(f.path) === "sample_flow.json")
        const supportRels = d.files.filter(f => f.role === "code" && f.path !== d.entrypoint).map(f => f.path)
        try {
          snapshotFile(wp, d, mainRel)
          snapshotFile(wp, d, d.entrypoint)
          if (flowEntry) snapshotFile(wp, d, flowEntry.path)
          for (const rel of supportRels) snapshotFile(wp, d, rel)
        } catch {
          return json({ error: "交付冻结文件不完整，无法运行蒙特卡洛验证。", code: "monte_carlo_not_applicable" }, 409)
        }
        const pydepsDir = wp.pydeps ?? path.join(wp.root, "pydeps")

        mkdirSync(wp.repro, { recursive: true })
        jobDir = path.join(wp.repro, `mc-${randomUUID()}`)
        const stagedFilesDir = path.join(jobDir, "files")
        mkdirSync(stagedFilesDir, { recursive: true })
        const stageFile = (rel: string): string => {
          const src = snapshotFile(wp, d, rel)
          const dst = path.join(stagedFilesDir, rel)
          mkdirSync(path.dirname(dst), { recursive: true })
          cpSync(src, dst)
          return dst
        }
        const stagedMainResult = stageFile(mainRel)
        const stagedEntrypoint = stageFile(d.entrypoint)
        const stagedSampleFlow = flowEntry ? stageFile(flowEntry.path) : undefined
        const stagedSupport = supportRels.map(stageFile)

        const reqPath = path.join(jobDir, "request.json")
        const mcSourceDir = readWorkspaceSourceDir(wp)
        writeFileSync(reqPath, JSON.stringify({
          mainResultPath: stagedMainResult,
          ...(stagedSampleFlow ? { sampleFlowPath: stagedSampleFlow } : {}),
          entrypointPath: stagedEntrypoint,
          supportPaths: stagedSupport,
          inputsDir: wp.inputs,
          ...(mcSourceDir ? { sourceDir: mcSourceDir } : {}),
          outputsDir: stagedFilesDir,
          workDir: jobDir,
          ...(existsSync(pydepsDir) ? { pydepsDir } : {}),
          reps,
        }), "utf8")
        const cmdArgs = ["-P", "-m", "killstata_econometrics_engine.credibility_checks", "run-l3-mc", "--request", reqPath]
        const activePydeps = existsSync(pydepsDir) ? pydepsDir : undefined
        let stdout: string
        try {
          if (w.isRunning()) {
            const extraEnv = activePydeps ? { PYTHONPATH: sanitizedPythonEnv(activePydeps, jobDir).PYTHONPATH! } : {}
            const r = await w.execInRepro([paths.python, ...cmdArgs], jobDir, 180_000, extraEnv, 2 * 1024 * 1024)
            if (r.exitCode !== 0 || r.timedOut) throw new Error(r.stderr || `蒙特卡洛验证失败（退出码 ${r.exitCode}）`)
            stdout = r.stdout
          } else {
            const res = await execFileAsync(
              paths.python,
              cmdArgs,
              {
                cwd: jobDir,
                env: sanitizedPythonEnv(activePydeps, jobDir),
                encoding: "utf8",
                timeout: 180_000,
                maxBuffer: 2 * 1024 * 1024,
              },
            )
            stdout = res.stdout
          }
          const mcRes = JSON.parse(stdout)
          const mcStatus = mcRes.mcStatus === "passed" ? ("passed" as const) : ("failed" as const)
          const updatedDetails = {
            ...(d.credibilityDetails ?? {}),
            mcStatus,
            mcReps: typeof mcRes.mcReps === "number" ? mcRes.mcReps : reps,
            mcSummary: String(mcRes.mcSummary ?? ""),
          }
          const updated: typeof d = { ...d, credibilityDetails: updatedDetails }
          if (workspaceExists(id)) writeDeliveryManifestAtomic(wp, updated)
          return json({
            ok: true,
            deliveryId: d.id,
            mcStatus,
            status: mcStatus,
            mcReps: updatedDetails.mcReps,
            mcSummary: updatedDetails.mcSummary,
            meanEstimate: mcRes.meanEstimate ?? null,
            sd: mcRes.sd ?? null,
            bias: mcRes.bias ?? null,
            convergedRate: mcRes.convergedRate ?? null,
            delivery: updated,
          })
        } catch (err: any) {
          const updatedDetails = {
            ...(d.credibilityDetails ?? {}),
            mcStatus: "failed" as const,
            mcReps: reps,
            mcSummary: redact(err instanceof Error ? err.message : "蒙特卡洛验证失败"),
          }
          if (workspaceExists(id)) {
            try { writeDeliveryManifestAtomic(wp, { ...d, credibilityDetails: updatedDetails }) } catch {}
          }
          return json({ error: updatedDetails.mcSummary, code: "monte_carlo_failed" }, 500)
        }
      } finally {
        runningMonteCarlo.delete(mcLockKey)
        if (jobDir) safeRmSync(jobDir, { recursive: true, force: true })
      }
    }
    if (rest === "/evidence-matrix" || rest === "/evidence-matrix/export") {
      try {
        if (url.searchParams.size) return fail(400, "证据矩阵请求参数无效。")
        if (rest === "/evidence-matrix") {
          if (m === "GET") return json(getEvidenceMatrix(wp))
          if (m !== "PUT") return fail(405, "不支持的操作")
          const buffer = new Uint8Array(1024 * 1024); let length = 0
          if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
            if (length + chunk.byteLength > buffer.length) return fail(413, "证据矩阵请求超过1MiB。")
            buffer.set(chunk, length); length += chunk.byteLength
          }
          let body: unknown
          try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))) }
          catch { return fail(400, "证据矩阵请求须为有效JSON。") }
          return json(putEvidenceMatrix(wp, body))
        }
        if (m !== "POST") return fail(405, "不支持的操作")
        const buffer = new Uint8Array(1024 * 1024); let length = 0
        if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          if (length + chunk.byteLength > buffer.length) return fail(413, "证据矩阵导出请求超过1MiB。")
          buffer.set(chunk, length); length += chunk.byteLength
        }
        const rawText = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))
        let body: unknown = {}
        if (rawText.trim()) {
          try { body = JSON.parse(rawText) } catch { return fail(400, "证据矩阵导出请求须为有效JSON。") }
        }
        const w = worker(id)
        const record = await exportEvidenceMatrix(wp, body, (command, cwd, env, timeout) => w.renderReport(command, cwd, env, timeout), () => !req.signal.aborted && workspaceExists(id))
        return json(record, 201)
      } catch (error) {
        if (error instanceof EvidenceMatrixError) return json({ error: error.message, code: error.code }, error.status)
        if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
        return json({ error: "证据矩阵操作未完成。", code: "matrix_failed" }, 500)
      }
    }
    const dl = /^\/deliveries\/([0-9a-f-]+)(?:\/(bundle)|\/files\/(.+))?$/.exec(rest)
    const reportSelection = /^\/deliveries\/([0-9a-f-]+)\/(reports|report-models)$/.exec(rest)
    const reportDownload = /^\/reports\/([0-9a-f-]+)(?:\/(bundle)|\/files\/(.+))?$/.exec(rest)
    if (reportSelection || reportDownload) {
      try {
        const inline = url.searchParams.get("inline") === "1"
        if ([...url.searchParams.keys()].some(k => k !== "inline") || url.searchParams.size && (!reportDownload?.[3] || !inline || url.searchParams.size !== 1)) return fail(400, "报告请求参数无效。")
        if (reportSelection) {
          const deliveryId = reportSelection[1]!
          if (m === "GET") return json(reportSelection[2] === "report-models" ? listReportCandidates(wp, deliveryId) : listReports(wp, deliveryId))
          if (m !== "POST" || reportSelection[2] !== "reports") return fail(405, "不支持的操作")
          const buffer = new Uint8Array(1024 * 1024); let length = 0
          if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
            if (length + chunk.byteLength > buffer.length) return fail(413, "报告请求超过1MiB。")
            buffer.set(chunk, length); length += chunk.byteLength
          }
          let body: unknown
          try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))) }
          catch { return fail(400, "报告请求须为有效JSON。") }
          return json(await createReport(wp, deliveryId, body, (command, cwd, env, timeout) => w.renderReport(command, cwd, env, timeout), () => !req.signal.aborted && workspaceExists(id)), 201)
        }
        if (m !== "GET") return fail(405, "不支持的操作")
        const reportId = reportDownload![1]!, record = readReport(wp, reportId)
        if (!record) return fail(404, "报告不存在。")
        if (!reportDownload![2] && !reportDownload![3]) return json(record)
        if (reportDownload![3]) {
          let name: string
          try { name = decodeURIComponent(reportDownload![3]!) } catch { return fail(400, "报告文件名无效。") }
          const { raw } = readReportFile(wp, reportId, name)
          const contentType: Record<string, string> = { "table.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "table.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "coefficients.svg": "image/svg+xml", "confidence-set.svg": "image/svg+xml", "table.csv": "text/csv; charset=utf-8", "table.json": "application/json", "derivation.json": "application/json" }
          return new Response(raw, { headers: { "content-type": contentType[name] ?? "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "content-disposition": `${inline && contentType[name] === "image/svg+xml" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}` } })
        }
        const entries: import("fflate").Zippable = {}, mtime = new Date(1980, 0, 1)
        for (const { path: name } of record.files) entries[name] = [new Uint8Array(readReportFile(wp, reportId, name).raw), { mtime }]
        entries["manifest.json"] = [new TextEncoder().encode(JSON.stringify(record, null, 2) + "\n"), { mtime }]
        return new Response(zipSync(entries, { level: 6 }), { headers: { "content-type": "application/zip", "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("论文表图-" + record.id.slice(0, 8) + ".zip")}` } })
      } catch (error) {
        if (error instanceof ReportsError) return json({ error: error.message, code: error.code }, error.status)
        return json({ error: "报告操作未完成，请检查所选冻结结果。", code: "report_failed" }, 500)
      }
    }
    if (dl && m === "GET") {
      const d = deliveryById(wp, dl[1]!); if (!d) return fail(404, "交付不存在")
      if (!dl[2] && !dl[3]) return json(d)
      if (dl[3]) {
        let full: string
        try { full = snapshotFile(wp, d, decodeURIComponent(dl[3])) } catch (e) { return fail(404, (e as Error).message) }
        const wantInline = url.searchParams.get("inline") === "1"
        const isPdf = /\.pdf$/i.test(full)
        const isSvg = /\.svg$/i.test(full)
        const inline = wantInline && (/\.(png|jpe?g)$/i.test(full) || isSvg || isPdf)
        if (inline && isPdf) {
          try { verifyPdfMagic(full) } catch (e) {
            if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
            throw e
          }
        }
        return new Response(Bun.file(full), { headers: {
          ...(inline && isPdf ? { "content-type": "application/pdf", "cache-control": "private, no-store", "content-security-policy": INLINE_PDF_CSP } : {}),
          ...(isSvg ? { "content-type": "image/svg+xml", "cache-control": "private, no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
          "x-content-type-options": "nosniff",
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`,
        } })
      }
      // 复现包：冻结的交付文件 + 清单（输入哈希、环境版本、复现结果）+ 说明
      const total = d.files.reduce((n, f) => n + f.size, 0)
      if (total > 300 * 1024 * 1024) return fail(413, "交付文件总大小超过 300MB，无法打包下载；请逐个下载")
      const enc = new TextEncoder(); const entries: Record<string, Uint8Array> = {}
      for (const f of d.files) entries["files/" + f.path] = new Uint8Array(await Bun.file(snapshotFile(wp, d, f.path)).arrayBuffer())
      const manifest = { deliveryId: d.id, title: d.title, summary: d.summary, createdAt: new Date(d.createdAt).toISOString(), verification: d.verification,
        files: d.files, entrypoint: d.entrypoint ?? null, reproduction: d.reproduction, inputs: d.inputs, environment: d.environment }
      entries["manifest.json"] = enc.encode(JSON.stringify(manifest, null, 2))
      entries["README.md"] = enc.encode(reproReadme(d, wp.root))
      return new Response(zipSync(entries, { level: 6 }), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("复现包-" + d.id.slice(0, 8) + ".zip")}` } })
    }
    if (rest === "/files" && m === "GET") {
      const inputs = walk(wp.inputs).map((f) => {
        if (needsConfirmation(f.path)) ensureProfile(wp, f.path, (p) => w.profileInput(p), () => w.filesChanged())
        const read = readState(wp, f.path); return read ? { ...f, read } : f
      })
      const sourceDir = readWorkspaceSourceDir(wp)
      const sourceFiles = sourceDir ? listSourceDirFiles(sourceDir, { extraDenied: [paths.harnessRoot] }) : undefined
      const sourceDirs = sourceDir ? listSourceDirFolders(sourceDir, { extraDenied: [paths.harnessRoot] }) : undefined
      return json({ inputs, outputs: walk(wp.outputs), ...(sourceDir ? { sourceDir, sourceFiles, sourceDirs } : {}) } satisfies WorkspaceFiles)
    }
    if (rest === "/source/stage" && m === "POST") {
      const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return null })) as any
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.path !== "string" || !body.path.trim()) return fail(400, "缺少要载入的文件路径")
      const sourceDir = readWorkspaceSourceDir(wp)
      if (!sourceDir) return fail(404, "项目未绑定本地工作目录")
      let safe
      try { safe = resolveSafeSourceFile(sourceDir, body.path.trim(), { extraDenied: [paths.harnessRoot] }) }
      catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
      const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
      try {
        const name = await copyIntoInputs(wp.inputs, safe.full, { limit })
        if (needsConfirmation(name)) ensureProfile(wp, name, (pr) => w.profileInput(pr), () => w.filesChanged())
        w.filesChanged()
        return json({ path: name, size: statSync(path.join(wp.inputs, name)).size, read: readState(wp, name) }, 201)
      } catch (e) {
        if (e instanceof LocalFileError) return fail(e.status, e.message)
        throw e
      }
    }
    const proposal = /^\/files\/inputs\/([^/]+)\/dictionary\/proposals(?:\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}))?$/.exec(rest)
    if (proposal) {
      if (m !== "GET") return fail(405, "不支持的操作")
      try {
        if ([...url.searchParams.keys()].length) throw new DataDictionaryError("dictionary_invalid")
        let name: string
        try { name = decodeURIComponent(proposal[1]!); if (safeUploadName(name) !== name) throw Error() } catch { throw new DataDictionaryError("dictionary_invalid") }
        const access = dictionaryService(id, w)
        return json(proposal[2] ? await access.proposal(name, proposal[2]) : await access.proposals(name))
      } catch (error) {
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        if (error instanceof DataProfileRequestError) return json({ error: error.message, code: error.code }, error.status)
        const failure = error instanceof DataDictionaryError ? error : new DataDictionaryError("dictionary_unavailable")
        return json({ error: failure.message, code: failure.code }, failure.code === "dictionary_invalid" ? 400 : failure.code === "dictionary_limit" ? 413 : failure.code === "dictionary_conflict" ? 409 : 503)
      }
    }
    const dictionary = /^\/files\/inputs\/([^/]+)\/dictionary$/.exec(rest)
    if (dictionary) {
      if (m !== "GET" && m !== "PUT") return fail(405, "不支持的操作")
      const invalid = () => new DataDictionaryError("dictionary_invalid"), conflict = () => new DataDictionaryError("dictionary_conflict")
      try {
        let name: string
        try { name = decodeURIComponent(dictionary[1]!); if (safeUploadName(name) !== name) throw invalid() } catch { throw invalid() }
        let body: any
        if (m === "GET") { if ([...url.searchParams.keys()].some(k => k !== "jobId")) throw invalid() }
        else {
          if ([...url.searchParams.keys()].length) throw invalid()
          try {
            const raw = Buffer.alloc(MAX_DICTIONARY_FILE_BYTES); let size = 0
            if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) { if (size + chunk.byteLength > raw.length) throw new DataDictionaryError("dictionary_limit"); raw.set(chunk, size); size += chunk.byteLength }
            body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, size)))
          } catch (error) { if (error instanceof DataDictionaryError) throw error; throw invalid() }
          const fields = ["expectedBinding", "expectedRevision", "changes", ...(Object.hasOwn(body ?? {}, "relations") ? ["relations"] : [])]
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== fields.length || fields.some(k => !Object.hasOwn(body, k)) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !Array.isArray(body.changes) || body.relations !== undefined && !Array.isArray(body.relations)) throw invalid()
          body.expectedBinding = dictionaryBinding(body.expectedBinding)
          if (body.relations?.length > MAX_DICTIONARY_RELATIONS) throw new DataDictionaryError("dictionary_limit")
        }
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        const access = dictionaryService(id, w), observation = m === "PUT" ? access.observe() : undefined
        const owned = (input: string, query = new URLSearchParams()) => observation ? observation.profile(input, query) : access.profile(input, query)
        const profile = await owned(name, m === "GET" ? url.searchParams : undefined)
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        const response = { schema: "killstata_data_dictionary_response" as const, version: 1 as const, workspaceId: id, inputName: name, jobId: profile.jobId }
        if (profile.status !== "ready") {
          if (m === "PUT") return json({ error: profile.status === "pending" ? "数据画像尚未就绪，请稍后刷新。" : profile.message, code: profile.status === "pending" ? "dictionary_not_ready" : profile.code }, 409)
          return json(profile.status === "pending" ? { ...response, status: "pending" } satisfies DataDictionaryResponse : { ...response, status: "failed", code: profile.code, message: profile.message } satisfies DataDictionaryResponse, profile.status === "pending" ? 202 : 200)
        }
        const binding = dictionaryBindingOf(profile)
        const dictOpts = { variableLabels: profile.profile.variableLabels }
        if (m === "GET") {
          const current = readDictionary(wp, binding, dictOpts)
          const { consistencyIssues, suggestions } = inspectDictionaryWithProfile(wp, current, profile.profile)
          return json({ ...response, status: "ready", binding, dictionary: current, ...(consistencyIssues.length ? { consistencyIssues } : {}), ...(suggestions.length ? { suggestions } : {}) } satisfies DataDictionaryResponse)
        }
        if (JSON.stringify(body.expectedBinding) !== JSON.stringify(binding)) throw conflict()
        // 只复核本次显式提交的关系；省略时保留带原binding的历史声明，不重新确认。
        for (const relation of (body.relations ?? []) as DataDictionaryRelation[]) {
          const fields = ["other", "columns", "otherColumns", "meaning", "note"]
          if (!relation || typeof relation !== "object" || Array.isArray(relation) || Object.keys(relation).length !== fields.length || fields.some(k => !Object.hasOwn(relation, k))) throw invalid()
          const other = dictionaryBinding(relation.other)
          if (other.workspaceId !== id) throw conflict()
          if (other.inputName === name) throw invalid()
          if (safeUploadName(other.inputName) !== other.inputName) throw invalid()
          const actual = await owned(other.inputName)
          if (actual.status !== "ready") return json({ error: actual.status === "pending" ? "关系所指数据的画像尚未就绪，请稍后刷新。" : actual.message, code: actual.status === "pending" ? "dictionary_not_ready" : actual.code }, 409)
          if (JSON.stringify(other) !== JSON.stringify(dictionaryBindingOf(actual))) throw conflict()
        }
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        observation!.verify()
        const saved = updateDictionary(wp, binding, body.expectedRevision, body.changes, body.relations, dictOpts)
        w.dictionaryChanged({ inputName: name, revision: saved.revision, digest: saved.digest })
        const { consistencyIssues, suggestions } = inspectDictionaryWithProfile(wp, saved, profile.profile)
        return json({ ...response, status: "ready", binding, dictionary: saved, ...(consistencyIssues.length ? { consistencyIssues } : {}), ...(suggestions.length ? { suggestions } : {}) } satisfies DataDictionaryResponse)
      } catch (error) {
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        if (error instanceof DataProfileRequestError) { if (m === "PUT" && error.status === 404) return json({ error: "数据来源已变化，请刷新后保存。", code: "dictionary_conflict" }, 409); return json({ error: error.message, code: error.code }, error.status) }
        const failure = error instanceof DataDictionaryError ? error : new DataDictionaryError("dictionary_unavailable")
        return json({ error: failure.message, code: failure.code }, failure.code === "dictionary_invalid" ? 400 : failure.code === "dictionary_limit" ? 413 : failure.code === "dictionary_unavailable" ? 503 : 409)
      }
    }
    const dp = /^\/files\/inputs\/([^/]+)\/data-profile$/.exec(rest)
    if (dp) {
      if (m !== "GET") return fail(405, "不支持的操作")
      let name: string
      try { name = decodeURIComponent(dp[1]!) } catch { return json({ error: "文件名无效。", code: "invalid_request" }, 400) }
      try {
        const profile = await dataProfiles.get(id, wp, name, url.searchParams, (file, output) => w.profileDataInput(file, output))
        return json(profile, profile.status === "pending" ? 202 : 200)
      } catch (error) { if (error instanceof DataProfileRequestError) return json({ error: error.message, code: error.code }, error.status); throw error }
    }
    const rd = /^\/files\/inputs\/([^/]+)\/(profile|read-spec)$/.exec(rest)
    if (rd) {
      let name: string
      try { name = safeUploadName(decodeURIComponent(rd[1]!)) } catch (e) { return fail(400, (e as Error).message) }
      if (!existsSync(path.join(wp.inputs, name)) || !needsConfirmation(name)) return fail(404, "不是需要确认读取方式的输入文件")
      if (rd[2] === "profile" && m === "GET") {
        const prof = readProfile(wp, name); if (!prof) return fail(404, "读取说明还在生成")
        return json({ profile: prof, spec: readSpec(wp, name) ?? null, state: readState(wp, name) })
      }
      if (rd[2] === "read-spec" && m === "PUT") {
        if (w.hasActive()) return json({ error: "有研究正在运行，结束后再修改读取方式", code: "turn_in_progress" }, 409)
        try { const spec = saveSpec(wp, name, await readBoundedJson(req)); dataProfiles.invalidate(id, name); w.filesChanged(); return json({ spec, state: readState(wp, name) }) }
        catch (e) { if (e instanceof BoundedJsonError) throw e; if (e instanceof SpecError) return fail(400, e.message); throw e }
      }
      return fail(405, "不支持的操作")
    }
    if (rest === "/inputs/preview") {
      if (m !== "GET") return fail(405, "不支持的操作")
      const allowedQuery = new Set(["path", "scope", "offset", "limit", "encoding", "labels", "sheet"])
      for (const k of url.searchParams.keys()) if (!allowedQuery.has(k)) return fail(400, `不支持的查询参数：${k}`)
      const rawScope = url.searchParams.get("scope") ?? "inputs"
      if (rawScope !== "inputs" && rawScope !== "source") return fail(400, "scope 必须是 inputs 或 source")
      let name: string
      let fullPath: string
      if (rawScope === "source") {
        const rawPath = url.searchParams.get("path")
        if (!rawPath) return fail(400, "缺少预览文件路径")
        const sourceDir = readWorkspaceSourceDir(wp)
        if (!sourceDir) return fail(404, "项目未绑定本地工作目录")
        try {
          const safe = resolveSafeSourceFile(sourceDir, rawPath, { extraDenied: [paths.harnessRoot] })
          name = safe.rel; fullPath = safe.full
        } catch (e) {
          if (e instanceof LocalFileError) return fail(e.status, e.message)
          throw e
        }
      } else {
        try { name = safeInputRelName(url.searchParams.get("path")) } catch (e) { return fail(400, (e as Error).message) }
        const resolved = resolveSafeInputFile(wp.inputs, name)
        if ("error" in resolved) return fail(resolved.status, resolved.error)
        fullPath = resolved.full
      }
      const ext = path.extname(name).toLowerCase()
      if (![".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"].includes(ext)) {
        return fail(415, "该文件格式不支持表格分页预览")
      }
      let offset = 0
      const rawOffset = url.searchParams.get("offset")
      if (rawOffset !== null) {
        if (!/^\d+$/.test(rawOffset)) return fail(400, "offset 必须是非负整数")
        offset = Number(rawOffset)
        if (!Number.isSafeInteger(offset) || offset < 0) return fail(400, "offset 必须是非负整数")
      }
      let limit = 50
      const rawLimit = url.searchParams.get("limit")
      if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit)) return fail(400, "limit 必须是正整数")
        const parsedLimit = Number(rawLimit)
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) return fail(400, "limit 必须是正整数")
        limit = Math.min(parsedLimit, 1000)
      }
      let encoding: string | undefined
      const rawEnc = url.searchParams.get("encoding")
      if (rawEnc !== null) {
        try { encoding = validateEncoding(rawEnc) } catch (e) { return fail(400, (e as Error).message) }
      }
      const savedRead = rawScope === "inputs" ? readState(wp, name) : undefined
      const rawLabels = url.searchParams.get("labels")
      let labels: "raw" | "labels" = savedRead?.useValueLabels === true ? "labels" : "raw"
      if (rawLabels !== null) {
        if (rawLabels !== "raw" && rawLabels !== "labels") return fail(400, "labels 必须是 raw 或 labels")
        labels = rawLabels
      }
      const sheet = url.searchParams.get("sheet") ?? undefined
      if (sheet !== undefined) {
        if (!sheet || sheet.includes("\0")) return fail(400, "sheet 参数无效")
        if (!needsConfirmation(name)) return fail(400, "非 Excel 文件不支持 sheet 参数")
      }
      try {
        const preview = (await w.previewInput(fullPath, {
          encoding: encoding ?? savedRead?.encoding,
          labels,
          sheet,
          offset,
          limit,
        })) as InputPreviewResponse
        if (encoding && (encoding === "latin1" || encoding === "iso-8859-1")) preview.encoding = encoding
        return json(preview)
      } catch (e) {
        const code = (e as Error & { code?: string }).code
        const status = code === "DATA_FILE_NOT_FOUND" ? 404 : code === "DATA_FORMAT_UNSUPPORTED" ? 415 : code === "DATA_ENCODING_ERROR" || code === "INVALID_ARGUMENT" || code === "DATA_SHEET_NOT_FOUND" ? 400 : 422
        return json({ error: (e as Error).message, ...(code ? { code } : {}) }, status)
      }
    }
    if (rest === "/inputs/read") {
      if (m !== "POST") return fail(405, "不支持的操作")
      if (w.hasActive()) return json({ error: "有研究正在运行，结束后再修改读取方式", code: "turn_in_progress" }, 409)
      const body = await readBoundedJson(req)
      if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "请求体必须是对象")
      const allowedBody = new Set(["path", "encoding", "useValueLabels", "sheet", "headerRow", "headerRows", "nameRow", "namesMode", "footerRows", "textColumns", "textColumnIndexes"])
      for (const k of Object.keys(body)) if (!allowedBody.has(k)) return fail(400, `不支持的参数：${k}`)
      let name: string
      try { name = safeInputRelName(body.path) } catch (e) { return fail(400, (e as Error).message) }
      const resolved = resolveSafeInputFile(wp.inputs, name)
      if ("error" in resolved) return fail(resolved.status, resolved.error)
      const ext = path.extname(name).toLowerCase()
      if (![".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"].includes(ext)) {
        return fail(415, "该文件格式不支持数据读取配置")
      }
      try {
        let spec: any
        if (needsConfirmation(name)) {
          await waitForProfile(wp, name)
          spec = saveSpec(wp, name, body)
        } else {
          for (const k of ["sheet", "headerRow", "headerRows", "nameRow", "namesMode", "footerRows", "textColumns", "textColumnIndexes"]) {
            if (body[k] !== undefined) return fail(400, `非 Excel 文件不支持参数：${k}`)
          }
          spec = saveReadPreferences(wp, name, { encoding: body.encoding, useValueLabels: body.useValueLabels })
        }
        dataProfiles.invalidate(id, name)
        w.filesChanged()
        return json({
          ok: true,
          path: name,
          ...(typeof spec.encoding === "string" ? { encoding: spec.encoding } : {}),
          ...(typeof spec.useValueLabels === "boolean" ? { useValueLabels: spec.useValueLabels } : {}),
          read: readState(wp, name),
        } satisfies InputReadConfirmResponse)
      } catch (e) {
        if (e instanceof SpecError) return fail(400, e.message)
        throw e
      }
    }
    if (rest === "/preview/structured") {
      if (m !== "GET") return fail(405, "不支持的操作")
      const allowedQuery = new Set(["path", "scope", "sheet", "maxRows"])
      for (const k of url.searchParams.keys()) {
        if (!allowedQuery.has(k) || url.searchParams.getAll(k).length !== 1) return fail(400, `不支持的预览查询参数：${k}`)
      }
      const rawPath = url.searchParams.get("path")
      if (!rawPath) return fail(400, "缺少预览文件路径")
      const rawScope = url.searchParams.get("scope") ?? "files"
      if (rawScope !== "files" && rawScope !== "inputs" && rawScope !== "source") return fail(400, "scope 必须是 files、inputs 或 source")
      const rawSheet = url.searchParams.get("sheet") ?? undefined
      if (rawSheet !== undefined && (!rawSheet || rawSheet.includes("\0"))) return fail(400, "sheet 参数无效")
      let maxRows = 200
      const rawMaxRows = url.searchParams.get("maxRows")
      if (rawMaxRows !== null) {
        if (!/^[1-9][0-9]*$/.test(rawMaxRows)) return fail(400, "maxRows 必须是 1 至 500 的整数")
        const n = Number(rawMaxRows)
        if (!Number.isSafeInteger(n) || n < 1 || n > 500) return fail(400, "maxRows 必须是 1 至 500 的整数")
        maxRows = n
      }
      try {
        return json(await buildStructuredPreview(id, wp, { path: rawPath, scope: rawScope, ...(rawSheet !== undefined ? { sheet: rawSheet } : {}), maxRows }))
      } catch (e) {
        if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
        return json({ error: redact((e as Error).message), code: "preview_failed" }, 422)
      }
    }
    if (rest === "/references/anchors") {
      if (m !== "GET") return fail(405, "不支持的操作")
      const allowedQuery = new Set(["path"])
      for (const k of url.searchParams.keys()) if (!allowedQuery.has(k)) return fail(400, `不支持的查询参数：${k}`)
      const rawPath = url.searchParams.get("path")
      let filename: string | undefined
      if (rawPath !== null) {
        try { filename = safeInputRelName(rawPath) } catch (e) { return fail(400, (e as Error).message) }
        const resolved = resolveSafeInputFile(wp.inputs, filename)
        if ("error" in resolved) return fail(resolved.status, resolved.error)
        if (![".pdf", ".docx"].includes(path.extname(filename).toLowerCase())) {
          return fail(415, "参考锚点提取仅支持 .pdf 或 .docx 文件")
        }
      }
      try {
        const res = (await w.extractReferenceAnchors(wp.inputs, { filename, maxBytes: 256 * 1024 })) as ReferenceAnchorsResponse
        return json(res)
      } catch (e) {
        const code = (e as Error & { code?: string }).code
        const status = code === "DATA_FILE_NOT_FOUND" ? 404 : code === "INVALID_ARGUMENT" ? 400 : 422
        return json({ error: (e as Error).message, ...(code ? { code } : {}) }, status)
      }
    }
    // 把本机的数据文件复制进输入目录（原文件不动；每个文件各自成败）
    if (rest === "/import" && m === "POST") {
      const body = (await readBoundedJson(req).catch((e) => { if (e instanceof BoundedJsonError && e.status === 413) throw e; return {} })) as any
      const paths: unknown = body.paths
      if (!Array.isArray(paths) || !paths.length || paths.length > 50 || paths.some((x) => typeof x !== "string")) return fail(400, "paths 需要 1 到 50 个文件路径")
      const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
      const imported: { path: string; size: number }[] = [], failed: { path: string; error: string }[] = []
      for (const src of paths as string[]) {
        try {
          const name = await copyIntoInputs(wp.inputs, src, { limit })
          if (needsConfirmation(name)) ensureProfile(wp, name, (pr) => w.profileInput(pr), () => w.filesChanged())
          imported.push({ path: name, size: statSync(path.join(wp.inputs, name)).size })
        } catch (e) { failed.push({ path: src, error: e instanceof LocalFileError ? e.message : "导入失败" }) }
      }
      if (imported.length) w.filesChanged()
      return json({ imported, failed })
    }
    if (rest === "/files/inputs" && m === "POST") {
      let name: string
      try { name = safeUploadName(url.searchParams.get("name") ?? "") } catch (e) { return fail(400, (e as Error).message) }
      const target = path.join(wp.inputs, name)
      if (existsSync(target)) return fail(409, "同名文件已存在；原始数据不可覆盖")
      if (!req.body) return fail(400, "没有文件内容")
      const declared = Number(req.headers.get("content-length") ?? NaN)
      const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
      if (Number.isFinite(declared) && declared > limit) return fail(413, `文件超过上限 ${limit} 字节`)
      // 流式写入临时文件，校验实际大小后再原子改名；任何失败都不留下半个文件。
      const tmp = path.join(wp.inputs, `.upload-${randomBytes(6).toString("hex")}.tmp`)
      const out = Bun.file(tmp).writer(); let written = 0
      try {
        for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          written += chunk.byteLength
          if (written > limit) throw new UploadError(413, `文件超过上限 ${limit} 字节`)
          out.write(chunk)
        }
        await out.end()
        if (Number.isFinite(declared) && declared !== written) throw new UploadError(400, `上传不完整：声明 ${declared} 字节，实际收到 ${written} 字节`)
        if (existsSync(target)) throw new UploadError(409, "同名文件已存在；原始数据不可覆盖")
        renameSync(tmp, target); chmodSync(target, 0o444)
        if (needsConfirmation(name)) ensureProfile(wp, name, (p) => w.profileInput(p), () => w.filesChanged())
        return json({ path: name, size: written, read: readState(wp, name) }, 201)
      } catch (e) {
        try { await out.end() } catch {}
        try { unlinkSync(tmp) } catch {}
        if (e instanceof UploadError) return fail(e.status, e.message)
        return fail(400, "上传中断：" + redact((e as Error).message))
      }
    }
    if (rest.startsWith("/files/outputs/") && m === "DELETE") {
      let full: string
      try { full = resolveOutput(wp, decodeURIComponent(rest.slice("/files/outputs/".length))) } catch (e) { return fail(404, (e as Error).message) }
      trashFile(wp, full); return json({ ok: true })
    }
    if (rest.startsWith("/files/source/") && m === "GET") {
      const sourceDir = readWorkspaceSourceDir(wp)
      if (!sourceDir) return fail(404, "项目未绑定本地工作目录")
      let rel: string
      try { rel = decodeURIComponent(rest.slice("/files/source/".length)) } catch { return fail(400, "文件路径编码无效") }
      let safe
      try { safe = resolveSafeSourceFile(sourceDir, rel, { extraDenied: [paths.harnessRoot] }) }
      catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
      const wantInline = url.searchParams.get("inline") === "1"
      const isPdf = /\.pdf$/i.test(safe.full)
      const inline = wantInline && (/\.(png|jpe?g)$/i.test(safe.full) || isPdf)
      if (inline && isPdf) {
        try { verifyPdfMagic(safe.full) } catch (e) {
          if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
          throw e
        }
      }
      return new Response(Bun.file(safe.full), { headers: {
        ...(inline && isPdf ? { "content-type": "application/pdf", "cache-control": "private, no-store", "content-security-policy": INLINE_PDF_CSP } : {}),
        "x-content-type-options": "nosniff",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(safe.full))}`,
      } })
    }
    if (rest.startsWith("/files/inputs/") && m === "GET") {
      let name: string
      try { name = safeInputRelName(decodeURIComponent(rest.slice("/files/inputs/".length))) } catch (e) { return fail(400, (e as Error).message) }
      const resolved = resolveSafeInputFile(wp.inputs, name)
      if ("error" in resolved) return fail(resolved.status, resolved.error)
      const wantInline = url.searchParams.get("inline") === "1"
      const isPdf = /\.pdf$/i.test(resolved.full)
      const inline = wantInline && (/\.(png|jpe?g)$/i.test(resolved.full) || isPdf)
      if (inline && isPdf) {
        try { verifyPdfMagic(resolved.full) } catch (e) {
          if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
          throw e
        }
      }
      return new Response(Bun.file(resolved.full), { headers: {
        ...(inline && isPdf ? { "content-type": "application/pdf", "cache-control": "private, no-store", "content-security-policy": INLINE_PDF_CSP } : {}),
        "x-content-type-options": "nosniff",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(resolved.full))}`,
      } })
    }
    if (rest.startsWith("/files/inputs/") && m === "DELETE") {
      let name: string
      try { name = safeUploadName(decodeURIComponent(rest.slice("/files/inputs/".length))) } catch (e) { return fail(400, (e as Error).message) }
      const full = path.join(wp.inputs, name)
      if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !lstatSync(full).isFile()) return fail(404, "文件不存在")
      trashFile(wp, full); removeReadMeta(wp, name); dataProfiles.invalidate(id, name); w.filesChanged(); return json({ ok: true })
    }
    if (rest.startsWith("/files/outputs/") && m === "GET") {
      let full: string
      try { full = resolveOutput(wp, decodeURIComponent(rest.slice("/files/outputs/".length))) } catch (e) { return fail(404, (e as Error).message) }
      const wantInline = url.searchParams.get("inline") === "1"
      const isPdf = /\.pdf$/i.test(full)
      const inline = wantInline && (/\.(png|jpe?g)$/i.test(full) || isPdf)
      if (inline && isPdf) {
        try { verifyPdfMagic(full) } catch (e) {
          if (e instanceof StructuredPreviewError) return json({ error: e.message, code: e.code }, e.status)
          throw e
        }
      }
      return new Response(Bun.file(full), { headers: {
        ...(inline && isPdf ? { "content-type": "application/pdf", "cache-control": "private, no-store", "content-security-policy": INLINE_PDF_CSP } : {}),
        "x-content-type-options": "nosniff",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`,
      } })
    }
    return fail(404, "not found")
  }

  const PUBLIC_STATIC_ICONS = new Set([
    "/favicon.svg", "/favicon.png", "/favicon.ico",
    "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png",
    "/kausal-shark-64.png", "/kausal-shark-180.png",
    "/kausal-shark-icon-512.png", "/kausal-shark-touch-180.png", "/kausal-shark-mask.svg",
  ])
  const staticFile = async (url: URL, method = "GET") => {
    let rel: string
    try {
      rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1))
    } catch {
      return new Response("请求路径编码无效", { status: 400 })
    }
    const root = path.resolve(paths.webDist); const full = path.resolve(root, rel)
    let file = full.startsWith(root + path.sep) && existsSync(full) && statSync(full).isFile() ? full : path.join(root, "index.html")
    if (url.pathname === "/favicon.ico" && file.endsWith("index.html")) {
      const fallback = path.join(root, "kausal-shark-64.png")
      if (existsSync(fallback) && statSync(fallback).isFile()) file = fallback
    }
    if (!existsSync(file)) return new Response("Web 尚未构建：bun run build:web", { status: 503 })
    const isIndexHtml = file.endsWith("index.html")
    const isPublicIcon = PUBLIC_STATIC_ICONS.has(url.pathname) && !isIndexHtml
    const bunFile = Bun.file(file)
    const headers: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      ...(isIndexHtml ? { "cache-control": "no-store, no-cache, must-revalidate" } : {}),
      ...(isPublicIcon ? { "cache-control": "public, max-age=86400" } : {}),
      ...(file.endsWith(".ico") ? { "content-type": "image/x-icon" } : {}),
      "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'",
    }
    if (method === "HEAD") {
      if (!headers["content-type"] && bunFile.type) headers["content-type"] = bunFile.type
      headers["content-length"] = String(statSync(file).size)
      return new Response(null, { status: 200, headers })
    }
    return new Response(bunFile, { headers })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: opts.port ?? 3090, idleTimeout: 0, maxRequestBodySize: MAX_UPLOAD,
    async fetch(req, srv) {
      const url = new URL(req.url); const authority = `127.0.0.1:${srv.port}`
      if (req.headers.get("host") !== authority) return fail(403, "Host 无效")
      const addr = srv.requestIP(req)?.address
      if (addr && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(addr)) return fail(403, "只接受本机访问")
      const origin = req.headers.get("origin")
      const allowHeadIcon = !origin && req.method === "HEAD" && PUBLIC_STATIC_ICONS.has(url.pathname)
      if (origin ? origin !== `http://${authority}` : (req.method !== "GET" && !allowHeadIcon)) return fail(403, "Origin 无效")
      if (url.pathname === "/" && url.searchParams.has("token")) {
        if (launchTokenUsed || !same(url.searchParams.get("token")!, launchToken)) return fail(401, "启动链接无效")
        launchTokenUsed = true
        return new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store", "set-cookie": `ks_session=${session}; HttpOnly; SameSite=Strict; Path=/` } })
      }
      if ((req.method === "GET" || req.method === "HEAD") && PUBLIC_STATIC_ICONS.has(url.pathname)) return staticFile(url, req.method)
      if (!authed(req)) {
        if (url.pathname.startsWith("/api/")) return fail(401, "未认证")
        const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html") && (req.method === "GET" || req.method === "HEAD")
        if (!wantsHtml) return new Response("请使用启动链接打开", { status: 401 })
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kausal</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f8f8f7;color:#1f2328}@media(prefers-color-scheme:dark){body{background:#121316;color:#e6edf3}.card{background:#1b1d22;border-color:#2d3139}.sub{color:#9ca3af}}.card{max-width:380px;margin:16px;padding:28px 24px;border-radius:16px;border:1px solid #e5e7eb;background:#fff;text-align:center}.t{margin:0 0 8px;font-size:16px;font-weight:600}.sub{margin:0;font-size:13px;line-height:1.6;color:#57606a}</style></head><body><main class="card"><h1 class="t">请使用启动链接打开</h1><p class="sub">为保护本机研究数据，请从桌面图标或终端重新启动 Kausal，系统会自动带上安全会话。</p></main></body></html>`
        return new Response(req.method === "HEAD" ? null : html, {
          status: 401,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
          },
        })
      }
      if (!url.pathname.startsWith("/api/")) return staticFile(url, req.method)
      try { return await inGatewayDataDir(dataRoot, () => api(req, url)) }
      catch (e) {
        if (e instanceof BoundedJsonError) return fail(e.status, e.message)
        return fail(500, redact((e as Error).message))
      }
    },
  })
  return {
    /** 测试/运维：强制断开所有事件流；resync=true 时让重连的客户端收到 resync。 */
    dropEventStreams(opts: { resync?: boolean } = {}) { if (opts.resync) for (const w of workers.values()) w.forceResync(); for (const d of [...streams]) d() },
    closeMethodChecks,
    workers, server, launchUrl: `http://127.0.0.1:${server.port}/?token=${launchToken}`, session, adapter,
    stop() { inGatewayDataDir(dataRoot, () => { void closeMethodChecks().catch(() => console.error("本地方法检查清理未确认。")); for (const w of workers.values()) w.stop(); server.stop(true); adapter.stop(true) }) },
  }
}
