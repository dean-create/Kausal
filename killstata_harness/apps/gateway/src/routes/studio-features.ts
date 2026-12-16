// Studio 领域功能 HTTP 路由模块（plot-pdf、manuscript、referee、delivery-diff、causal-dag、recipe）。
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import type { Delivery } from "../../../../packages/contract/src"
import { analyzeCausalDag } from "../causal-dag"
import { sanitizedPythonEnv } from "../codex-home"
import { paths } from "../config"
import { AUDIT_UUID_RE, AuditReviewError, findDeliveryOrThrow } from "../data-editor-audit"
import { DeliveryDiffError, diffWorkspaceDeliveries } from "../delivery-diff"
import { buildPythonSubprocessEnv } from "../lib/file-safety"
import { getSharedReadonlyPythonPool } from "../readonly-python-pool"
import { applyRecipeCapsule, exportRecipeCapsule, RecipeCapsuleError } from "../recipe-capsule"
import {
  buildResponseToReferees,
  listRefereeCandidates,
  listRefereeReviews,
  RefereeError,
  simulateRefereeReview,
} from "../referee-simulator"
import { redact } from "../redact"
import { handleTable1Routes, loadDeliveryTable1 } from "../table1-service"
import type { WorkspacePaths } from "../workspaces"
import { BoundedJsonError, readBoundedJson } from "./context"

const NO_STORE = { "cache-control": "no-store" }
const MAX_PLOT_BYTES = 256 * 1024
const MAX_MANUSCRIPT_EXPORT_BYTES = 128 * 1024
const MAX_MANUSCRIPT_REFRESH_BYTES = 28 * 1024 * 1024
const MAX_SMALL_JSON_BYTES = 64 * 1024
const MAX_DAG_BYTES = 128 * 1024
const MAX_RECIPE_APPLY_BYTES = 160 * 1024
const MAX_RESULT_FILE_BYTES = 4 * 1024 * 1024
const MAX_MANUSCRIPT_RESULTS = 20
const DEFAULT_PY_TIMEOUT_MS = 60_000
const DEFAULT_PY_MAX_BUFFER = 48 * 1024 * 1024
const MODULE_NAME_RE = /^[a-z][a-z0-9_]*$/
const ALLOWED_FORMATS = new Set(["md", "tex", "docx"])
const POOL_FALLBACK_CODES = new Set([
  "unknown_op",
  "unsupported_op",
  "op_unavailable",
  "worker_error",
  "worker_unavailable",
  "worker_crashed",
  "worker_serialize_error",
])

export type EngineCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string }

export type ParsedJsonPost =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response }

export function jsonNoStore(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, { status, headers: { ...NO_STORE, ...extraHeaders } })
}

export function errorJson(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return jsonNoStore({ ok: false, code, error: message, message }, status, extraHeaders)
}

/** 严格校验 POST 方法、application/json 请求头、体积上限与顶层 JSON 对象结构。 */
export async function requireJsonPost(req: Request, maxBytes: number): Promise<ParsedJsonPost> {
  if (req.method !== "POST") {
    return { ok: false, response: errorJson(405, "method_not_allowed", "不支持的请求方法。", { allow: "POST" }) }
  }
  const ct = (req.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase()
  if (ct !== "application/json") {
    return { ok: false, response: errorJson(400, "invalid_content_type", "请求头 Content-Type 必须为 application/json。") }
  }
  const cl = Number(req.headers.get("content-length"))
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, response: errorJson(413, "payload_too_large", "请求体超过大小限制。") }
  }
  let body: unknown
  try {
    body = await readBoundedJson(req, maxBytes)
  } catch (err) {
    if (err instanceof BoundedJsonError) {
      const code = err.status === 413 ? "payload_too_large" : "invalid_json"
      return { ok: false, response: errorJson(err.status, code, err.message) }
    }
    return { ok: false, response: errorJson(400, "invalid_json", "请求体必须是有效 UTF-8 JSON。") }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, response: errorJson(400, "invalid_json", "请求体顶层必须为 JSON 对象。") }
  }
  return { ok: true, body: body as Record<string, unknown> }
}

function mapEngineErrorStatus(code: string): number {
  const upper = code.toUpperCase()
  if (upper.startsWith("INVALID_") || upper === "BAD_REQUEST") return 400
  if (upper.includes("NOT_FOUND")) return 404
  if (upper.includes("TOO_LARGE")) return 413
  return 422
}

function normalizeEnginePayload(raw: unknown): EngineCallResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, status: 500, code: "engine_invalid_output", message: "计算模块返回格式无效。" }
  }
  const obj = raw as Record<string, unknown>
  if (obj.ok === false) {
    const code = typeof obj.code === "string" && obj.code ? obj.code : "engine_failed"
    const msg = typeof obj.message === "string" && obj.message ? redact(obj.message) : "计算模块处理失败。"
    return { ok: false, status: mapEngineErrorStatus(code), code, message: msg }
  }
  return { ok: true, data: obj }
}

/** 优先尝试复用常驻只读 Python 池；若 op 未注册或池不可用则透明回退到短生命周期 CLI 子进程。 */
export async function callEngineModule(
  poolOp: string,
  moduleName: string,
  fnOp: string,
  params: Record<string, unknown>,
  opts: { cwd?: string; timeoutMs?: number; maxBufferBytes?: number } = {},
): Promise<EngineCallResult> {
  if (!MODULE_NAME_RE.test(moduleName)) {
    return { ok: false, status: 400, code: "invalid_module", message: "引擎模块名称无效。" }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PY_TIMEOUT_MS

  try {
    const pool = getSharedReadonlyPythonPool() as unknown as {
      call?: (req: Record<string, unknown>) => Promise<unknown>
    }
    if (typeof pool?.call === "function") {
      const res = await pool.call({
        op: poolOp,
        args: params,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        timeoutMs,
      })
      if (res && typeof res === "object") {
        const record = res as { ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } }
        if (record.ok === true) return normalizeEnginePayload(record.result)
        const errCode = typeof record.error?.code === "string" ? record.error.code : "worker_error"
        if (!POOL_FALLBACK_CODES.has(errCode.toLowerCase())) {
          const msg = typeof record.error?.message === "string" ? redact(record.error.message) : "计算模块处理失败。"
          return { ok: false, status: mapEngineErrorStatus(errCode), code: errCode, message: msg }
        }
      }
    }
  } catch {
    // 池调用异常时透明回退至独立 Python CLI 子进程
  }

  const baseEnv = sanitizedPythonEnv()
  const srcDir = path.join(paths.engine, "src")
  const delim = process.platform === "win32" ? ";" : ":"
  const pythonPath = baseEnv.PYTHONPATH && !baseEnv.PYTHONPATH.split(delim).includes(srcDir)
    ? `${srcDir}${delim}${baseEnv.PYTHONPATH}`
    : (baseEnv.PYTHONPATH || srcDir)
  const env = buildPythonSubprocessEnv(paths.python, { ...baseEnv, PYTHONPATH: pythonPath })
  const maxBuffer = opts.maxBufferBytes ?? DEFAULT_PY_MAX_BUFFER

  return await new Promise<EngineCallResult>((resolve) => {
    const child = execFile(
      paths.python,
      ["-P", "-m", `killstata_econometrics_engine.${moduleName}`],
      { cwd: opts.cwd, env, timeout: timeoutMs, maxBuffer, encoding: "utf8" },
      (err, stdout, stderr) => {
        const trimmed = (stdout ?? "").trim()
        if (trimmed) {
          const lines = trimmed.split(/\r?\n/)
          const last = lines[lines.length - 1]!.trim()
          try {
            resolve(normalizeEnginePayload(JSON.parse(last)))
            return
          } catch {}
        }
        const detail = redact((stderr || err?.message || "Python 子进程执行失败").slice(0, 300))
        resolve({ ok: false, status: 500, code: "engine_exec_failed", message: `引擎执行失败：${detail}` })
      },
    )
    child.stdin?.on("error", () => {})
    child.stdin?.end(`${JSON.stringify({ op: fnOp, params })}\n`)
  })
}

/** 从指定冻结交付中安全读取单个结果 JSON 文件（逐级拒绝符号链接与越界路径）。 */
export function loadDeliveryResultJson(
  wp: WorkspacePaths,
  delivery: Delivery,
  rel: string,
): Record<string, unknown> | null {
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || !delivery.files.some((f) => f.path === rel)) {
    return null
  }
  const filesRoot = path.join(wp.deliveries, delivery.id, "files")
  if (!existsSync(filesRoot) || lstatSync(filesRoot).isSymbolicLink()) return null
  const realRoot = realpathSync(filesRoot)
  const full = path.resolve(realRoot, rel)
  if (!full.startsWith(realRoot + path.sep)) return null
  let cursor = full
  while (cursor !== realRoot) {
    if (!existsSync(cursor) || lstatSync(cursor).isSymbolicLink()) return null
    cursor = path.dirname(cursor)
  }
  const st = lstatSync(full)
  if (!st.isFile() || st.size > MAX_RESULT_FILE_BYTES) return null
  const realFile = realpathSync(full)
  if (!realFile.startsWith(realRoot + path.sep)) return null
  try {
    const parsed = JSON.parse(readFileSync(realFile, "utf8")) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function normalizeResultModel(rel: string, doc: Record<string, unknown>, fallbackId: string) {
  const coefficients: Array<{ name: string; estimate: number; se?: number; t?: number; p?: number }> = []
  const rawC = doc.coefficients
  if (rawC && typeof rawC === "object" && !Array.isArray(rawC)) {
    const c = rawC as Record<string, unknown>
    if (Array.isArray(c.names) && Array.isArray(c.estimate)) {
      const ses = Array.isArray(c.std_error) ? c.std_error : (Array.isArray(c.se) ? c.se : [])
      const ts = Array.isArray(c.t) ? c.t : []
      const ps = Array.isArray(c.p) ? c.p : []
      for (let i = 0; i < Math.min(c.names.length, 200); i++) {
        const est = c.estimate[i]
        if (typeof est !== "number" || !Number.isFinite(est)) continue
        const row: { name: string; estimate: number; se?: number; t?: number; p?: number } = {
          name: String(c.names[i]),
          estimate: est,
        }
        if (typeof ses[i] === "number" && Number.isFinite(ses[i] as number)) row.se = ses[i] as number
        if (typeof ts[i] === "number" && Number.isFinite(ts[i] as number)) row.t = ts[i] as number
        if (typeof ps[i] === "number" && Number.isFinite(ps[i] as number)) row.p = ps[i] as number
        coefficients.push(row)
      }
    }
  } else if (Array.isArray(rawC)) {
    for (const item of rawC.slice(0, 200)) {
      if (!item || typeof item !== "object") continue
      const r = item as Record<string, unknown>
      const name = typeof r.name === "string" ? r.name : (typeof r.term === "string" ? r.term : null)
      const est = r.estimate
      if (!name || typeof est !== "number" || !Number.isFinite(est)) continue
      const row: { name: string; estimate: number; se?: number; t?: number; p?: number } = { name, estimate: est }
      const se = r.se ?? r.std_error
      if (typeof se === "number" && Number.isFinite(se)) row.se = se
      if (typeof r.t === "number" && Number.isFinite(r.t)) row.t = r.t
      if (typeof r.p === "number" && Number.isFinite(r.p)) row.p = r.p
      coefficients.push(row)
    }
  }
  const stem = path.basename(rel, path.extname(rel)) || fallbackId
  return {
    id: stem,
    label: typeof doc.label === "string" && doc.label.trim() ? doc.label.trim() : stem,
    ...(typeof doc.nobs === "number" && Number.isFinite(doc.nobs) ? { nobs: doc.nobs } : {}),
    ...(typeof doc.r2 === "number" && Number.isFinite(doc.r2) ? { r2: doc.r2 } : {}),
    ...(typeof doc.adj_r2 === "number" && Number.isFinite(doc.adj_r2) ? { adj_r2: doc.adj_r2 } : {}),
    ...(Array.isArray(doc.fixed_effects) ? { fixed_effects: doc.fixed_effects } : {}),
    ...(doc.clusters !== undefined ? { clusters: doc.clusters } : {}),
    coefficients,
  }
}

function buildDeliveryManuscriptPayload(wp: WorkspacePaths, deliveryId: unknown): Record<string, unknown> {
  if (typeof deliveryId !== "string" || !AUDIT_UUID_RE.test(deliveryId)) {
    throw new AuditReviewError("audit_invalid", "deliveryId 必须为合法 UUID。")
  }
  const delivery = findDeliveryOrThrow(wp, deliveryId)
  const rels = delivery.files
    .filter((f) => f.role === "result" && /\.json$/i.test(f.path) && path.basename(f.path) !== "sample_flow.json")
    .map((f) => f.path)
  const mainRel = delivery.ledger?.mainResult
  if (mainRel && rels.includes(mainRel)) {
    rels.splice(rels.indexOf(mainRel), 1)
    rels.unshift(mainRel)
  }
  const results = []
  for (const rel of rels.slice(0, MAX_MANUSCRIPT_RESULTS)) {
    const doc = loadDeliveryResultJson(wp, delivery, rel)
    if (!doc) continue
    const model = normalizeResultModel(rel, doc, `m${results.length + 1}`)
    if (model.coefficients.length > 0) results.push(model)
  }
  const packageSha256 = createHash("sha256")
    .update(JSON.stringify(delivery.files.map((f) => [f.path, f.sha256])))
    .digest("hex")
  const table1 = loadDeliveryTable1(wp, delivery)
  return {
    deliveryId: delivery.id,
    title: delivery.title,
    summary: delivery.summary,
    packageSha256,
    createdAt: new Date(delivery.createdAt).toISOString(),
    results,
    ...(table1 ? { table1 } : {}),
  }
}

function parseManuscriptOptions(body: Record<string, unknown>): {
  format: string
  language?: string
  decimals?: number
  title?: string
} | Response {
  if (typeof body.format !== "string" || !ALLOWED_FORMATS.has(body.format)) {
    return errorJson(400, "invalid_format", "format 仅支持 md、tex 或 docx。")
  }
  const out: { format: string; language?: string; decimals?: number; title?: string } = { format: body.format }
  if (body.language !== undefined) {
    if (body.language !== "zh" && body.language !== "en") {
      return errorJson(400, "invalid_language", "language 仅支持 zh 或 en。")
    }
    out.language = body.language
  }
  if (body.decimals !== undefined) {
    if (typeof body.decimals !== "number" || !Number.isInteger(body.decimals) || body.decimals < 0 || body.decimals > 8) {
      return errorJson(400, "invalid_decimals", "decimals 必须为 0 到 8 的整数。")
    }
    out.decimals = body.decimals
  }
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || body.title.length > 160) {
      return errorJson(400, "invalid_title", "title 必须为不超过 160 字的字符串。")
    }
    out.title = body.title
  }
  return out
}

function sendEngineResult(res: EngineCallResult): Response {
  if (!res.ok) return errorJson(res.status, res.code, res.message)
  return jsonNoStore(res.data)
}

function mapDomainError(err: unknown): Response {
  if (err instanceof AuditReviewError || err instanceof DeliveryDiffError || err instanceof RecipeCapsuleError || err instanceof RefereeError) {
    return errorJson(err.status, err.code, err.message)
  }
  return errorJson(500, "internal_error", "请求处理失败。")
}

/** 分发工作区级 Studio 扩展路由；未命中返回 null。 */
export async function handleStudioFeatureRoutes(
  req: Request,
  url: URL,
  wp: WorkspacePaths,
  rest: string,
): Promise<Response | null> {
  try {
    const table1Res = await handleTable1Routes(req, url, wp, rest)
    if (table1Res) return table1Res

    if (rest === "/plot-pdf") {
      const parsed = await requireJsonPost(req, MAX_PLOT_BYTES)
      if (!parsed.ok) return parsed.response
      const { body } = parsed
      if (body.clipOutliers !== undefined && typeof body.clipOutliers !== "boolean") {
        return errorJson(400, "INVALID_PLOT_INPUT", "clipOutliers 必须为布尔值。")
      }
      if (body.plotSpec !== undefined) {
        const ps = body.plotSpec as Record<string, unknown> | null
        const validKind = Boolean(
          ps && typeof ps === "object" && !Array.isArray(ps) && ps.schema === "kausal_plot_spec" && ps.version === 1 && (
            (ps.kind === "event_study" && Array.isArray(ps.points) && ps.points.length >= 1 && ps.points.length <= 500)
            || (ps.kind === "placebo_density" && typeof ps.actualEffect === "number" && Number.isFinite(ps.actualEffect) && ((Array.isArray(ps.bins) && ps.bins.length >= 1 && ps.bins.length <= 200) || (Array.isArray(ps.kde) && ps.kde.length >= 2 && ps.kde.length <= 300)))
            || (ps.kind === "rdd_binscatter" && typeof ps.cutoff === "number" && Number.isFinite(ps.cutoff) && Array.isArray(ps.rdBins) && ps.rdBins.length >= 1 && ps.rdBins.length <= 500)
            || (ps.kind === "scm_trajectory" && typeof ps.treatPeriod === "number" && Number.isFinite(ps.treatPeriod) && Array.isArray(ps.periods) && Array.isArray(ps.treated) && Array.isArray(ps.synthetic) && ps.periods.length >= 2 && ps.periods.length <= 500 && ps.periods.length === ps.treated.length && ps.periods.length === ps.synthetic.length)
          ),
        )
        if (!validKind || (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 160))) {
          return errorJson(400, "INVALID_PLOT_INPUT", "plotSpec 必须是合法的 kausal_plot_spec@1 绘图快照。")
        }
      } else if (typeof body.title !== "string" || !body.title.trim() || !Array.isArray(body.points) || body.points.length === 0 || body.points.length > 500) {
        return errorJson(400, "INVALID_PLOT_INPUT", "图表请求需提供非空 title 与 1–500 个 points，或提供合法 plotSpec。")
      }
      return sendEngineResult(await callEngineModule("plot_export_pdf", "plot_export", "export_plot_pdf", body))
    }

    if (rest === "/manuscript/export" || rest === "/manuscript/refresh") {
      const isRefresh = rest === "/manuscript/refresh"
      const parsed = await requireJsonPost(req, isRefresh ? MAX_MANUSCRIPT_REFRESH_BYTES : MAX_MANUSCRIPT_EXPORT_BYTES)
      if (!parsed.ok) return parsed.response
      const opts = parseManuscriptOptions(parsed.body)
      if (opts instanceof Response) return opts
      if (isRefresh && (typeof parsed.body.contentBase64 !== "string" || !parsed.body.contentBase64.trim())) {
        return errorJson(400, "INVALID_MANUSCRIPT_CONTENT", "contentBase64 必须为非空字符串。")
      }
      let filename: string | undefined
      if (isRefresh && parsed.body.filename !== undefined) {
        if (
          typeof parsed.body.filename !== "string" ||
          !parsed.body.filename.trim() ||
          parsed.body.filename.length > 200 ||
          /[\x00-\x1f\x7f/\\]/.test(parsed.body.filename) ||
          parsed.body.filename.includes("..")
        ) {
          return errorJson(400, "invalid_filename", "filename 必须为不含路径分隔符或控制字符的有效文件名（≤ 200 字）。")
        }
        filename = parsed.body.filename.trim()
      }
      const delivery = buildDeliveryManuscriptPayload(wp, parsed.body.deliveryId)
      const params: Record<string, unknown> = {
        delivery,
        ...opts,
        ...(isRefresh ? { contentBase64: parsed.body.contentBase64, ...(filename ? { filename } : {}) } : {}),
      }
      return sendEngineResult(
        await callEngineModule(
          isRefresh ? "live_manuscript_refresh" : "live_manuscript_export",
          "live_manuscript",
          isRefresh ? "refresh_live_manuscript" : "export_live_manuscript",
          params,
        ),
      )
    }

    if (rest === "/referee/reviews") {
      if (req.method !== "GET") {
        return errorJson(405, "method_not_allowed", "不支持的请求方法。", { allow: "GET" })
      }
      const deliveryId = url.searchParams.get("deliveryId") ?? undefined
      return jsonNoStore({ reviews: listRefereeReviews(wp, deliveryId), candidates: listRefereeCandidates() })
    }

    if (rest === "/referee/simulate") {
      const parsed = await requireJsonPost(req, MAX_SMALL_JSON_BYTES)
      if (!parsed.ok) return parsed.response
      const b = parsed.body
      const review = await simulateRefereeReview(wp, {
        deliveryId: b.deliveryId as string,
        journal: b.journal as "economic_research" | "aer" | "qje",
        ...(b.providerId !== undefined ? { providerId: b.providerId as string } : {}),
        ...(b.model !== undefined ? { model: b.model as string } : {}),
      })
      return jsonNoStore(review)
    }

    if (rest === "/referee/response") {
      const parsed = await requireJsonPost(req, MAX_SMALL_JSON_BYTES)
      if (!parsed.ok) return parsed.response
      const b = parsed.body
      const draft = buildResponseToReferees(
        wp,
        b.reviewId as string,
        b.followupDeliveryIds === undefined ? [] : (b.followupDeliveryIds as string[]),
      )
      return jsonNoStore(draft)
    }

    if (rest === "/delivery-diff") {
      if (req.method !== "GET") {
        return errorJson(405, "method_not_allowed", "不支持的请求方法。", { allow: "GET" })
      }
      const left = url.searchParams.get("left") ?? ""
      const right = url.searchParams.get("right") ?? ""
      return jsonNoStore(diffWorkspaceDeliveries(wp, left, right))
    }

    if (rest === "/causal-dag/analyze") {
      const parsed = await requireJsonPost(req, MAX_DAG_BYTES)
      if (!parsed.ok) return parsed.response
      const result = analyzeCausalDag(parsed.body)
      return jsonNoStore(result, result.ok ? 200 : 400)
    }

    if (rest === "/recipe/export") {
      const parsed = await requireJsonPost(req, MAX_SMALL_JSON_BYTES)
      if (!parsed.ok) return parsed.response
      const b = parsed.body
      if (b.title !== undefined && typeof b.title !== "string") {
        return errorJson(400, "recipe_invalid", "title 必须为字符串。")
      }
      if (b.journalPreset !== undefined && typeof b.journalPreset !== "string") {
        return errorJson(400, "recipe_invalid", "journalPreset 必须为字符串。")
      }
      const capsule = exportRecipeCapsule(wp, {
        ...(b.deliveryId !== undefined ? { deliveryId: b.deliveryId as string } : {}),
        ...(b.title !== undefined ? { title: b.title } : {}),
        ...(b.journalPreset !== undefined ? { journalPreset: b.journalPreset } : {}),
      })
      return jsonNoStore(capsule)
    }

    if (rest === "/recipe/apply") {
      const parsed = await requireJsonPost(req, MAX_RECIPE_APPLY_BYTES)
      if (!parsed.ok) return parsed.response
      return jsonNoStore(applyRecipeCapsule(parsed.body.recipe, parsed.body.mapping))
    }

    return null
  } catch (err) {
    return mapDomainError(err)
  }
}
