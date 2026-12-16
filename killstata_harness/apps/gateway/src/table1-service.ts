// Table 1 描述统计/均衡表工作区扫描、顶刊导出与活论文槽位速查服务。
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import {
  REPORT_PRESETS,
  type Delivery,
  type ReportPreset,
  type Table1BalanceRow,
  type Table1Document,
  type Table1SummaryRow,
} from "../../../packages/contract/src"
import { sanitizedPythonEnv } from "./codex-home"
import { paths } from "./config"
import { AUDIT_UUID_RE, AuditReviewError, findDeliveryOrThrow } from "./data-editor-audit"
import { listDeliveries } from "./delivery"
import { buildPythonSubprocessEnv } from "./lib/file-safety"
import { redact } from "./redact"
import {
  callEngineModule,
  type EngineCallResult,
  errorJson,
  jsonNoStore,
  loadDeliveryResultJson,
  normalizeResultModel,
  requireJsonPost,
} from "./routes/studio-features"
import type { WorkspacePaths } from "./workspaces"

const MAX_TABLE1_BYTES = 2 * 1024 * 1024
const MAX_EXPORT_POST_BYTES = 64 * 1024
const MAX_SCAN_DEPTH = 4
const MAX_SCAN_FILES = 200
const MAX_ROWS = 500
const MAX_MANUSCRIPT_RESULTS = 20
const BAD_XML_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/
const ALLOWED_FORMATS = new Set(["md", "tex", "docx", "xlsx"])
const ALLOWED_PRESETS = new Set<string>(REPORT_PRESETS)
const PY_TIMEOUT_MS = 60_000
const PY_MAX_BUFFER = 48 * 1024 * 1024

async function invokeEngineWithFallback(
  poolOp: string,
  moduleName: "table1" | "live_manuscript",
  fnOp: string,
  params: Record<string, unknown>,
): Promise<EngineCallResult> {
  const res = await callEngineModule(poolOp, moduleName, fnOp, params)
  if (res.ok || !(res.code === "INVALID_ARGUMENT" && res.message.includes("不支持的 worker 操作"))) {
    return res
  }
  // 常驻只读池尚未登记该 op 时透明回退至独立模块 CLI 子进程
  const baseEnv = sanitizedPythonEnv()
  const srcDir = path.join(paths.engine, "src")
  const delim = process.platform === "win32" ? ";" : ":"
  const pythonPath = baseEnv.PYTHONPATH && !baseEnv.PYTHONPATH.split(delim).includes(srcDir)
    ? `${srcDir}${delim}${baseEnv.PYTHONPATH}`
    : (baseEnv.PYTHONPATH || srcDir)
  const env = buildPythonSubprocessEnv(paths.python, { ...baseEnv, PYTHONPATH: pythonPath })
  return await new Promise<EngineCallResult>((resolve) => {
    const child = execFile(
      paths.python,
      ["-P", "-m", `killstata_econometrics_engine.${moduleName}`],
      { env, timeout: PY_TIMEOUT_MS, maxBuffer: PY_MAX_BUFFER, encoding: "utf8" },
      (err, stdout, stderr) => {
        const trimmed = (stdout ?? "").trim()
        if (trimmed) {
          const lines = trimmed.split(/\r?\n/)
          const last = lines[lines.length - 1]!.trim()
          try {
            const parsed = JSON.parse(last) as Record<string, unknown>
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              if (parsed.ok === false) {
                const code = typeof parsed.code === "string" && parsed.code ? parsed.code : "engine_failed"
                const msg = typeof parsed.message === "string" && parsed.message ? redact(parsed.message) : "计算模块处理失败。"
                const status = code.toUpperCase().startsWith("INVALID_") ? 400 : 422
                resolve({ ok: false, status, code, message: msg })
                return
              }
              resolve({ ok: true, data: parsed })
              return
            }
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

export type Table1ExportFormat = "md" | "tex" | "docx" | "xlsx"

export type WorkspaceTable1Item = {
  id: string
  source: "delivery" | "output"
  deliveryId?: string
  deliveryTitle?: string
  path: string
  modifiedAt: number
  table1: Table1Document
}

export type ManuscriptSlotItem = {
  key: string
  label: string
  value: string
  group: string
  mustache: string
  latex: string
}

export class Table1ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "Table1ServiceError"
  }
}

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0
const isOptFiniteNum = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v))
const isCleanNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && !BAD_XML_RE.test(v)
const isOptCleanStr = (v: unknown): v is string | null | undefined => v === undefined || v === null || (typeof v === "string" && !BAD_XML_RE.test(v))

/** 严格校验 kausal_table1@1 JSON 结构与有限数值约束；不合规则返回 null。 */
export function parseTable1Document(raw: unknown): Table1Document | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const d = raw as Record<string, unknown>
  if (d.schema !== "kausal_table1" || d.version !== 1) return null
  if (d.kind !== "summary" && d.kind !== "balance") return null
  if (!isCleanNonEmptyStr(d.title) || !isNonNegInt(d.nobs)) return null
  if (!isOptCleanStr(d.groupVar) || !isOptCleanStr(d.treatedLabel) || !isOptCleanStr(d.controlLabel) || !isOptCleanStr(d.note)) {
    return null
  }
  if (!Array.isArray(d.summaryRows) || d.summaryRows.length === 0 || d.summaryRows.length > MAX_ROWS) return null

  const seenSum = new Set<string>()
  const summaryRows: Table1SummaryRow[] = []
  for (const item of d.summaryRows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null
    const r = item as Record<string, unknown>
    if (!isCleanNonEmptyStr(r.variable) || seenSum.has(r.variable) || !isCleanNonEmptyStr(r.label)) return null
    if (!isNonNegInt(r.n)) return null
    if (!isOptFiniteNum(r.mean) || !isOptFiniteNum(r.sd) || !isOptFiniteNum(r.min) || !isOptFiniteNum(r.p50) || !isOptFiniteNum(r.max)) {
      return null
    }
    if ((r.p25 !== undefined && !isOptFiniteNum(r.p25)) || (r.p75 !== undefined && !isOptFiniteNum(r.p75))) return null
    if (r.sd !== null && r.sd < 0) return null
    seenSum.add(r.variable)
    summaryRows.push({
      variable: r.variable, label: r.label, n: r.n, mean: r.mean, sd: r.sd, min: r.min,
      ...(r.p25 !== undefined ? { p25: r.p25 } : {}), p50: r.p50, ...(r.p75 !== undefined ? { p75: r.p75 } : {}), max: r.max,
    })
  }

  const out: Table1Document = {
    schema: "kausal_table1", version: 1, kind: d.kind, title: d.title, nobs: d.nobs, summaryRows,
    ...(typeof d.note === "string" && d.note.trim() ? { note: d.note } : {}),
  }

  if (d.kind === "balance") {
    if (!isNonNegInt(d.nTreated) || !isNonNegInt(d.nControl)) return null
    const omF = d.omnibusF === undefined ? null : d.omnibusF
    const omP = d.omnibusP === undefined ? null : d.omnibusP
    if (!isOptFiniteNum(omF) || (omF !== null && omF < 0)) return null
    if (!isOptFiniteNum(omP) || (omP !== null && (omP < 0 || omP > 1))) return null
    if (!Array.isArray(d.balanceRows) || d.balanceRows.length === 0 || d.balanceRows.length > MAX_ROWS) return null

    const seenBal = new Set<string>()
    const balanceRows: Table1BalanceRow[] = []
    for (const item of d.balanceRows) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null
      const r = item as Record<string, unknown>
      if (!isCleanNonEmptyStr(r.variable) || seenBal.has(r.variable) || !isCleanNonEmptyStr(r.label)) return null
      if (!isNonNegInt(r.nTreated) || !isNonNegInt(r.nControl)) return null
      if (
        !isOptFiniteNum(r.meanTreated) || !isOptFiniteNum(r.sdTreated) ||
        !isOptFiniteNum(r.meanControl) || !isOptFiniteNum(r.sdControl) ||
        !isOptFiniteNum(r.diff) || !isOptFiniteNum(r.se) ||
        !isOptFiniteNum(r.tStat) || !isOptFiniteNum(r.pValue) || !isOptFiniteNum(r.smd)
      ) return null
      if ((r.sdTreated !== null && r.sdTreated < 0) || (r.sdControl !== null && r.sdControl < 0) || (r.se !== null && r.se < 0)) return null
      if (r.pValue !== null && (r.pValue < 0 || r.pValue > 1)) return null
      seenBal.add(r.variable)
      balanceRows.push({
        variable: r.variable, label: r.label, nTreated: r.nTreated, meanTreated: r.meanTreated, sdTreated: r.sdTreated,
        nControl: r.nControl, meanControl: r.meanControl, sdControl: r.sdControl,
        diff: r.diff, se: r.se, tStat: r.tStat, pValue: r.pValue, smd: r.smd,
      })
    }
    out.groupVar = typeof d.groupVar === "string" ? d.groupVar : null
    if (typeof d.treatedLabel === "string") out.treatedLabel = d.treatedLabel
    if (typeof d.controlLabel === "string") out.controlLabel = d.controlLabel
    out.nTreated = d.nTreated
    out.nControl = d.nControl
    out.omnibusF = omF
    out.omnibusP = omP
    out.balanceRows = balanceRows
  }
  return out
}

type SafeReadResult =
  | { ok: true; data: unknown; mtimeMs: number }
  | { ok: false; reason: "unsafe_path" | "not_found" | "too_large" | "invalid_json" }

function isValidRelPath(rel: unknown): rel is string {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) {
    return false
  }
  const parts = rel.split("/")
  return parts.length > 0 && parts.every((seg) => seg !== "" && seg !== "." && seg !== "..")
}

/** 逐级校验目录根、父级与目标文件，严格拒绝符号链接、目录穿越与超 2 MiB 文件。 */
function safeReadJsonUnderRoot(rootDir: string, rel: string, maxBytes = MAX_TABLE1_BYTES): SafeReadResult {
  if (!isValidRelPath(rel)) return { ok: false, reason: "unsafe_path" }
  if (!existsSync(rootDir)) return { ok: false, reason: "not_found" }
  try {
    const rootStat = lstatSync(rootDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { ok: false, reason: "unsafe_path" }
    const realRoot = realpathSync(rootDir)
    const full = path.resolve(realRoot, rel)
    if (!full.startsWith(realRoot + path.sep)) return { ok: false, reason: "unsafe_path" }

    // 逐级检查目标及所有中间目录：先 lstatSync 再判存在，连悬空符号链接也确定性拒绝
    const relSegments = rel.split("/")
    let cursor = realRoot
    for (let i = 0; i < relSegments.length; i++) {
      cursor = path.join(cursor, relSegments[i]!)
      let st
      try {
        st = lstatSync(cursor)
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: false, reason: "not_found" }
        return { ok: false, reason: "unsafe_path" }
      }
      if (st.isSymbolicLink()) return { ok: false, reason: "unsafe_path" }
      if (i < relSegments.length - 1 && !st.isDirectory()) return { ok: false, reason: "not_found" }
    }

    const st = lstatSync(full)
    if (!st.isFile()) return { ok: false, reason: "not_found" }
    if (st.size > maxBytes) return { ok: false, reason: "too_large" }
    const realFile = realpathSync(full)
    if (!realFile.startsWith(realRoot + path.sep)) return { ok: false, reason: "unsafe_path" }
    const parsed = JSON.parse(readFileSync(realFile, "utf8")) as unknown
    return { ok: true, data: parsed, mtimeMs: st.mtimeMs }
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, reason: "invalid_json" }
    return { ok: false, reason: "not_found" }
  }
}

function collectOutputJsonPaths(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  try {
    const rootStat = lstatSync(rootDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return []
  } catch {
    return []
  }
  const found: string[] = []
  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || found.length >= MAX_SCAN_FILES) return
    let entries: string[]
    try {
      entries = readdirSync(absDir).sort()
    } catch {
      return
    }
    for (const name of entries) {
      if (found.length >= MAX_SCAN_FILES) break
      if (!name || name.startsWith(".") || name === "node_modules" || name === "__pycache__") continue
      const full = path.join(absDir, name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (st.isDirectory()) {
        walk(full, rel, depth + 1)
      } else if (st.isFile() && /\.json$/i.test(name) && st.size <= MAX_TABLE1_BYTES) {
        found.push(rel)
      }
    }
  }
  walk(rootDir, "", 0)
  return found
}

/** 安全读取单个交付内附带的 kausal_table1@1 JSON（若存在）。 */
export function loadDeliveryTable1(wp: WorkspacePaths, delivery: Delivery): Table1Document | null {
  const filesRoot = path.join(wp.deliveries, delivery.id, "files")
  for (const f of delivery.files) {
    if (f.role !== "result" || !/\.json$/i.test(f.path)) continue
    const res = safeReadJsonUnderRoot(filesRoot, f.path, MAX_TABLE1_BYTES)
    if (!res.ok) continue
    const parsed = parseTable1Document(res.data)
    if (parsed) return parsed
  }
  return null
}

/** 安全扫描工作区已发布交付与 outputs/ 中全部合法的 kausal_table1@1 文件。 */
export function discoverWorkspaceTable1(wp: WorkspacePaths): WorkspaceTable1Item[] {
  const deliveryItems: WorkspaceTable1Item[] = []
  for (const delivery of listDeliveries(wp)) {
    const filesRoot = path.join(wp.deliveries, delivery.id, "files")
    for (const f of delivery.files) {
      if (f.role !== "result" || !/\.json$/i.test(f.path)) continue
      const res = safeReadJsonUnderRoot(filesRoot, f.path, MAX_TABLE1_BYTES)
      if (!res.ok) continue
      const table1 = parseTable1Document(res.data)
      if (!table1) continue
      deliveryItems.push({
        id: `delivery:${delivery.id}:${f.path}`,
        source: "delivery",
        deliveryId: delivery.id,
        deliveryTitle: delivery.title,
        path: f.path,
        modifiedAt: delivery.createdAt,
        table1,
      })
    }
  }
  deliveryItems.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))

  const outputItems: WorkspaceTable1Item[] = []
  for (const rel of collectOutputJsonPaths(wp.outputs)) {
    const res = safeReadJsonUnderRoot(wp.outputs, rel, MAX_TABLE1_BYTES)
    if (!res.ok) continue
    const table1 = parseTable1Document(res.data)
    if (!table1) continue
    outputItems.push({
      id: `output:${rel}`,
      source: "output",
      path: rel,
      modifiedAt: Math.round(res.mtimeMs),
      table1,
    })
  }
  outputItems.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
  return [...deliveryItems, ...outputItems]
}

function loadRequestedTable1(wp: WorkspacePaths, body: Record<string, unknown>): Table1Document {
  const source = body.source
  if (source !== "delivery" && source !== "output") {
    throw new Table1ServiceError(400, "invalid_source", "source 仅支持 delivery 或 output。")
  }
  const rel = body.path
  if (!isValidRelPath(rel)) {
    throw new Table1ServiceError(400, "table1_unsafe_path", "path 必须为不含穿越或符号链接的合法相对路径。")
  }

  let res: SafeReadResult
  if (source === "delivery") {
    const deliveryId = body.deliveryId
    if (typeof deliveryId !== "string" || !AUDIT_UUID_RE.test(deliveryId)) {
      throw new Table1ServiceError(400, "audit_invalid", "deliveryId 必须为合法 UUID。")
    }
    const delivery = findDeliveryOrThrow(wp, deliveryId)
    if (!delivery.files.some((f) => f.path === rel)) {
      throw new Table1ServiceError(404, "table1_not_found", `交付中不存在目标文件：${rel}`)
    }
    res = safeReadJsonUnderRoot(path.join(wp.deliveries, delivery.id, "files"), rel, MAX_TABLE1_BYTES)
  } else {
    res = safeReadJsonUnderRoot(wp.outputs, rel, MAX_TABLE1_BYTES)
  }

  if (!res.ok) {
    if (res.reason === "unsafe_path") throw new Table1ServiceError(400, "table1_unsafe_path", "拒绝访问不安全路径或符号链接。")
    if (res.reason === "too_large") throw new Table1ServiceError(413, "table1_too_large", "Table 1 JSON 文件超过 2 MiB 限制。")
    if (res.reason === "invalid_json") throw new Table1ServiceError(422, "table1_invalid", "目标文件不是有效的 JSON。")
    throw new Table1ServiceError(404, "table1_not_found", `未找到 Table 1 文件：${rel}`)
  }

  const parsed = parseTable1Document(res.data)
  if (!parsed) {
    throw new Table1ServiceError(422, "table1_invalid", "目标 JSON 不符合 kausal_table1@1 契约。")
  }
  return parsed
}

/** 校验请求并调用引擎导出 Table 1 为 md / tex / docx / xlsx。 */
export async function exportWorkspaceTable1(
  wp: WorkspacePaths,
  body: Record<string, unknown>,
): Promise<{ ok: true; contentBase64: string; mimeType: string; filename: string }> {
  const format = body.format
  if (typeof format !== "string" || !ALLOWED_FORMATS.has(format)) {
    throw new Table1ServiceError(400, "invalid_format", "format 仅支持 md、tex、docx 或 xlsx。")
  }
  const preset = body.preset === undefined ? "default" : body.preset
  if (typeof preset !== "string" || !ALLOWED_PRESETS.has(preset)) {
    throw new Table1ServiceError(400, "invalid_preset", "不支持的期刊排版预设。")
  }
  const decimals = body.decimals === undefined ? 3 : body.decimals
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 8) {
    throw new Table1ServiceError(400, "invalid_decimals", "decimals 必须为 0 到 8 的整数。")
  }
  let title: string | undefined
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || body.title.length > 160 || BAD_XML_RE.test(body.title)) {
      throw new Table1ServiceError(400, "invalid_title", "title 必须为不含非法控制字符且不超过 160 字的字符串。")
    }
    if (body.title.trim()) title = body.title.trim()
  }

  const table1 = loadRequestedTable1(wp, body)
  const res = await invokeEngineWithFallback("table1_export", "table1", "export_table1", {
    table1,
    format: format as Table1ExportFormat,
    preset: preset as ReportPreset,
    decimals,
    ...(title ? { title } : {}),
  })
  if (!res.ok) {
    throw new Table1ServiceError(res.status, res.code, res.message)
  }
  const contentBase64 = typeof res.data.contentBase64 === "string" ? res.data.contentBase64 : ""
  const mimeType = typeof res.data.mimeType === "string" ? res.data.mimeType : "application/octet-stream"
  const filename = typeof res.data.filename === "string" ? res.data.filename : `table1.${format}`
  if (!contentBase64) {
    throw new Table1ServiceError(500, "engine_invalid_output", "引擎未返回有效的导出内容。")
  }
  return { ok: true, contentBase64, mimeType, filename }
}

/** 列出指定交付的活论文槽位速查条目（自动附带同交付内 kausal_table1@1 槽位）。 */
export async function listDeliveryManuscriptSlots(
  wp: WorkspacePaths,
  deliveryId: string,
  opts: { language?: "zh" | "en"; decimals?: number } = {},
): Promise<{ ok: true; deliveryId: string; packageSha256: string; hasTable1: boolean; slots: ManuscriptSlotItem[] }> {
  const language = opts.language ?? "zh"
  const decimals = opts.decimals ?? 3
  if (language !== "zh" && language !== "en") {
    throw new Table1ServiceError(400, "invalid_language", "language 仅支持 zh 或 en。")
  }
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 8) {
    throw new Table1ServiceError(400, "invalid_decimals", "decimals 必须为 0 到 8 的整数。")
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

  let table1: Table1Document | null = null
  const fileSizeMap = new Map(delivery.files.map((f) => [f.path, f.size]))
  const results = []
  for (const rel of rels.slice(0, MAX_MANUSCRIPT_RESULTS + 5)) {
    const doc = loadDeliveryResultJson(wp, delivery, rel)
    if (!doc) continue
    if (doc.schema === "kausal_table1") {
      if (!table1 && (fileSizeMap.get(rel) ?? 0) <= MAX_TABLE1_BYTES) {
        const candidateT1 = parseTable1Document(doc)
        if (candidateT1) table1 = candidateT1
      }
      continue
    }
    if (results.length < MAX_MANUSCRIPT_RESULTS) {
      const model = normalizeResultModel(rel, doc, `m${results.length + 1}`)
      if (model.coefficients.length > 0) results.push(model)
    }
  }
  if (!table1) {
    table1 = loadDeliveryTable1(wp, delivery)
  }

  const packageSha256 = createHash("sha256")
    .update(JSON.stringify(delivery.files.map((f) => [f.path, f.sha256])))
    .digest("hex")

  const deliveryPayload: Record<string, unknown> = {
    deliveryId: delivery.id,
    title: delivery.title,
    summary: delivery.summary,
    packageSha256,
    createdAt: new Date(delivery.createdAt).toISOString(),
    results,
    ...(table1 ? { table1 } : {}),
  }

  const res = await invokeEngineWithFallback("live_manuscript_slots", "live_manuscript", "list_manuscript_slots", {
    delivery: deliveryPayload,
    language,
    decimals,
  })
  if (!res.ok) {
    throw new Table1ServiceError(res.status, res.code, res.message)
  }
  const slots = Array.isArray(res.data.slots) ? (res.data.slots as ManuscriptSlotItem[]) : []
  return {
    ok: true,
    deliveryId: delivery.id,
    packageSha256,
    hasTable1: Boolean(res.data.hasTable1 ?? table1),
    slots,
  }
}

/** 分发 Table 1 与活论文槽位 HTTP 路由；未命中返回 null。 */
export async function handleTable1Routes(
  req: Request,
  url: URL,
  wp: WorkspacePaths,
  rest: string,
): Promise<Response | null> {
  try {
    if (rest === "/table1") {
      if (req.method !== "GET") {
        return errorJson(405, "method_not_allowed", "不支持的请求方法。", { allow: "GET" })
      }
      return jsonNoStore({ ok: true, items: discoverWorkspaceTable1(wp) })
    }

    if (rest === "/table1/export") {
      const parsed = await requireJsonPost(req, MAX_EXPORT_POST_BYTES)
      if (!parsed.ok) return parsed.response
      return jsonNoStore(await exportWorkspaceTable1(wp, parsed.body))
    }

    if (rest === "/manuscript/slots") {
      if (req.method !== "GET") {
        return errorJson(405, "method_not_allowed", "不支持的请求方法。", { allow: "GET" })
      }
      const deliveryId = url.searchParams.get("deliveryId") ?? ""
      const langRaw = url.searchParams.get("language")
      const language = langRaw === null || langRaw === "" ? "zh" : langRaw
      if (language !== "zh" && language !== "en") {
        return errorJson(400, "invalid_language", "language 仅支持 zh 或 en。")
      }
      const decRaw = url.searchParams.get("decimals")
      let decimals = 3
      if (decRaw !== null && decRaw !== "") {
        const num = Number(decRaw)
        if (!/^\d+$/.test(decRaw) || !Number.isInteger(num) || num < 0 || num > 8) {
          return errorJson(400, "invalid_decimals", "decimals 必须为 0 到 8 的整数。")
        }
        decimals = num
      }
      return jsonNoStore(await listDeliveryManuscriptSlots(wp, deliveryId, { language, decimals }))
    }

    return null
  } catch (err) {
    if (err instanceof Table1ServiceError || err instanceof AuditReviewError) {
      return errorJson(err.status, err.code, err.message)
    }
    return errorJson(500, "internal_error", "请求处理失败。")
  }
}
