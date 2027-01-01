// Gateway 路由共享上下文类型与 HTTP/输入校验辅助函数。
import { timingSafeEqual } from "node:crypto"
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import type { FileEntry, ModelProtocol, ReasoningEffort } from "../../../../packages/contract/src"
import type { CandidateRunService } from "../candidate-run"
import type { DataProfileManager } from "../data-profile"
import type { DictionaryService } from "../dictionary-service"
import type { GatewayExperiment } from "../gateway-experiment"
import type { MethodPackageCheckService } from "../method-package-checks"
import type { Provider } from "../providers"
import { redact } from "../redact"
import type { ResearchBranchService } from "../research-branches"
import type { VerificationService } from "../verifications"
import type { WorkspaceWorker } from "../worker"
import type { WorkspacePaths } from "../workspaces"

export const VERSION = "0.2.27"
export const KEYLESS_LOCAL_SENTINEL = "ks-keyless-local-token"
export const MAX_UPLOAD = 2 * 1024 ** 3
export const DEFAULT_JSON_LIMIT = 512 * 1024
export const FETCH_MODELS_BODY_LIMIT = 2 * 1024 * 1024
export const INLINE_PDF_CSP = "sandbox; default-src 'none'; script-src 'none'; object-src 'self'"
export const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export const MAX_TURN_IMAGES_TOTAL_CHARS = 20 * 1024 * 1024

const TURN_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i
const MAX_TURN_IMAGES = 4
const MAX_TURN_IMAGE_CHARS = 12 * 1024 * 1024

export const isKeylessProvider = (p: Provider | undefined): boolean => p?.requiresApiKey === false
export const json = (v: unknown, status = 200) => Response.json(v, { status })
export const fail = (status: number, message: string) => json({ error: message }, status)
export const same = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export class UploadError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export class BoundedJsonError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function readBoundedText(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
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

export async function readBoundedJson(req: Request, maxBytes = DEFAULT_JSON_LIMIT, options?: { allowEmpty?: boolean }): Promise<any> {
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

export async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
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

export function walk(root: string, base = root, out: FileEntry[] = []): FileEntry[] {
  if (!existsSync(root) || out.length > 2000) return out
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "__pycache__" || e.isSymbolicLink()) continue
    const full = path.join(root, e.name)
    if (e.isDirectory()) walk(full, base, out)
    else if (e.isFile()) {
      const s = statSync(full)
      out.push({ path: path.relative(base, full).replaceAll("\\", "/"), size: s.size, modifiedAt: s.mtimeMs })
    }
  }
  return out
}

export function safeUploadName(raw: string): string {
  const name = path.basename(raw.replaceAll("\\", "/")).trim()
  if (!name || name.startsWith(".") || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("文件名无效")
  return name
}

export function safeInputRelName(raw: unknown): string {
  if (typeof raw !== "string" || !raw) throw new Error("文件名无效")
  const name = raw.trim()
  if (!name || name !== raw || name.startsWith(".") || name === ".." || name.includes("..") || /%2e/i.test(name) || /^[A-Za-z]:/.test(name) || name.includes("/") || name.includes("\\") || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error("文件路径无效（仅允许输入目录内的文件名）")
  }
  return name
}

export function resolveSafeInputFile(inputsDir: string, name: string): { full: string } | { status: number; error: string } {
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

export function parseTurnImages(raw: unknown): string[] {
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
  if (status === 404) return "未找到模型列表接口，请检查自定义地址或协议是否正确。"
  if (status === 429 || /rate[\s_-]?limit|too many requests/i.test(combined)) return "请求过于频繁，请稍后重试。"
  if (status >= 500 && status <= 599) return `模型服务暂时不可用（HTTP ${status}），请稍后重试。`
  const looksStructuredOrHtml = !cleaned || /^[{[<]/.test(cleaned) || /<!doctype|<html/i.test(cleaned)
  if (!looksStructuredOrHtml) {
    const shortMsg = cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned
    return `模型服务返回异常（HTTP ${status}）：${shortMsg}`
  }
  return `模型服务返回异常（HTTP ${status}），请稍后重试。`
}

export type DiscoveredModel = {
  id: string
  name: string
  contextWindow: number | null
  images: boolean | null
  maxOutputTokens?: number | null
  supportedEfforts?: ReasoningEffort[] | null
  defaultEffort?: ReasoningEffort | null
}

export type ModelListResult =
  | { ok: true; models: DiscoveredModel[] }
  | { ok: false; status?: number; error: string }

export type RouteContext = {
  dataRoot: string
  experiment: GatewayExperiment | undefined
  workers: Map<string, WorkspaceWorker>
  worker: (id: string) => WorkspaceWorker
  selectedModel: () => string
  selectedProvider: () => string
  selectedKey: () => string | undefined
  dataProfiles: DataProfileManager
  verifications: Map<string, VerificationService>
  researchBranches: Map<string, ResearchBranchService>
  methodChecks: Map<string, MethodPackageCheckService>
  candidateRuns: Map<string, CandidateRunService>
  runningMonteCarlo: Set<string>
  verificationService: (id: string, w: WorkspaceWorker) => VerificationService
  branchService: (id: string) => ResearchBranchService
  dictionaryService: (id: string, w: WorkspaceWorker) => DictionaryService
  reloadAllWorkersMcp: () => Promise<void>
  cachedModels: (providerId: string, base: string, key: string, protocol?: ModelProtocol) => DiscoveredModel[] | undefined
  fetchModels: (providerId: string, base: string, key: string, protocol?: ModelProtocol, options?: { skipCache?: boolean }) => Promise<ModelListResult>
  clearModelListCache: () => void
  sse: (w: WorkspaceWorker, req: Request, workspaceId?: string) => Response
  closeWorkspaceWatcher?: (id: string) => void
}

export type WorkspaceRouteContext = {
  ctx: RouteContext
  id: string
  wp: WorkspacePaths
  w: WorkspaceWorker
  rest: string
}
