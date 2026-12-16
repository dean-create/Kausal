// Stata 迁徙分析与 PDF 论文回归表复现对账 HTTP 路由模块；严格限制路径位于工作区 inputs/ 或已绑定 sourceDir 且拒绝符号链接越界。
import { existsSync, lstatSync, realpathSync } from "node:fs"
import path from "node:path"
import { paths } from "../config"
import { AUDIT_UUID_RE, AuditReviewError, findDeliveryOrThrow } from "../data-editor-audit"
import { defaultRoots, deniedWithExtra, isPathInside } from "../local-files"
import { readWorkspaceSourceDir, type WorkspacePaths } from "../workspaces"
import {
  callEngineModule,
  errorJson,
  jsonNoStore,
  loadDeliveryResultJson,
  normalizeResultModel,
  requireJsonPost,
} from "./studio-features"

const MAX_SMALL_BYTES = 32 * 1024
const MAX_COMPARE_BYTES = 1024 * 1024
const MAX_REL_LEN = 400
const MAX_PDF_BYTES = 25 * 1024 * 1024
const MAX_COMPARE_ROWS = 2000
const MAX_COLUMN_DELIVERIES = 24
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i

type WorkspaceSource = "inputs" | "source"

class RoutePathError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

function resolveBaseDir(wp: WorkspacePaths, source: WorkspaceSource): string {
  const base = source === "source" ? readWorkspaceSourceDir(wp) : wp.inputs
  if (!base) {
    throw new RoutePathError(404, "source_dir_unbound", "当前工作区未绑定本地源目录。")
  }
  let st
  try {
    st = lstatSync(base)
  } catch {
    throw new RoutePathError(404, "base_dir_missing", "目标根目录不存在。")
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new RoutePathError(403, "path_forbidden", "目标根目录不允许为符号链接或非目录。")
  }
  return realpathSync(base)
}

function safeRealPath(p: string): string {
  try { return realpathSync(p) } catch { return path.resolve(p) }
}

function assertTargetNotDenied(realTarget: string, realBase: string, source: WorkspaceSource): void {
  const roots = defaultRoots()
  if (source === "source") {
    if (deniedWithExtra(realTarget, roots, [paths.harnessRoot])) {
      throw new RoutePathError(403, "path_forbidden", "目标路径位于禁止访问的系统目录内。")
    }
    return
  }
  const effectiveRoots = {
    home: roots.home,
    denied: roots.denied.filter((d) => !isPathInside(realBase, safeRealPath(d))),
  }
  const extraDenied = isPathInside(realBase, safeRealPath(paths.harnessRoot)) ? undefined : [paths.harnessRoot]
  if (deniedWithExtra(realTarget, effectiveRoots, extraDenied)) {
    throw new RoutePathError(403, "path_forbidden", "目标路径位于禁止访问的系统目录内。")
  }
}

/** 严格解析工作区 inputs/ 或 sourceDir 内的相对目录/文件，禁止穿越、绝对路径、隐藏段、禁区与任何层级符号链接。 */
function resolveWorkspaceTarget(
  wp: WorkspacePaths,
  source: WorkspaceSource,
  rawRel: unknown,
  kind: "dir" | "file",
): { fullPath: string; size: number } {
  const realBase = resolveBaseDir(wp, source)
  if (kind === "dir" && (rawRel === undefined || rawRel === null || rawRel === "")) {
    assertTargetNotDenied(realBase, realBase, source)
    return { fullPath: realBase, size: 0 }
  }
  if (typeof rawRel !== "string" || !rawRel) {
    throw new RoutePathError(400, "invalid_path", "路径参数必须为非空相对路径。")
  }
  if (
    rawRel.length > MAX_REL_LEN ||
    CONTROL_CHAR_RE.test(rawRel) ||
    ENCODED_TRAVERSAL_RE.test(rawRel) ||
    /^[A-Za-z]:/.test(rawRel) ||
    rawRel.startsWith("/") ||
    rawRel.startsWith("\\") ||
    path.isAbsolute(rawRel)
  ) {
    throw new RoutePathError(400, "invalid_path", "路径非法：仅允许工作区内的安全相对路径。")
  }

  const normalizedInput = kind === "dir" ? rawRel.replace(/[/\\]+$/, "") : rawRel
  if (!normalizedInput) {
    assertTargetNotDenied(realBase, realBase, source)
    return { fullPath: realBase, size: 0 }
  }
  const segments = normalizedInput.split(/[/\\]/)
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new RoutePathError(400, "path_traversal", "禁止路径穿越或隐藏路径（.. / . / 空或点号开头路径段）。")
    }
  }

  const candidate = path.resolve(realBase, ...segments)
  if (!isPathInside(candidate, realBase) || (kind === "file" && candidate === realBase)) {
    throw new RoutePathError(400, "path_traversal", "目标路径超出工作区允许边界。")
  }

  let cursor = realBase
  for (const seg of segments) {
    cursor = path.join(cursor, seg)
    let st
    try {
      st = lstatSync(cursor)
    } catch {
      throw new RoutePathError(404, "path_not_found", "目标路径不存在。")
    }
    if (st.isSymbolicLink()) {
      throw new RoutePathError(403, "symlink_forbidden", "禁止访问符号链接路径。")
    }
  }

  const realTarget = realpathSync(candidate)
  if (!isPathInside(realTarget, realBase) || (kind === "file" && realTarget === realBase)) {
    throw new RoutePathError(403, "path_forbidden", "目标真实路径超出工作区边界。")
  }
  assertTargetNotDenied(realTarget, realBase, source)
  const finalStat = lstatSync(realTarget)
  if (kind === "dir" && !finalStat.isDirectory()) {
    throw new RoutePathError(400, "not_a_directory", "目标路径不是目录。")
  }
  if (kind === "file" && !finalStat.isFile()) {
    throw new RoutePathError(400, "not_a_file", "目标路径不是普通文件。")
  }
  return { fullPath: realTarget, size: finalStat.size }
}

function parseSource(raw: unknown, fallback: WorkspaceSource): WorkspaceSource {
  if (raw === undefined) return fallback
  if (raw === "inputs" || raw === "source") return raw
  throw new RoutePathError(400, "invalid_source", "source 仅支持 inputs 或 source。")
}

function resolveResultRelPath(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > MAX_REL_LEN || CONTROL_CHAR_RE.test(raw) || ENCODED_TRAVERSAL_RE.test(raw) || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    throw new RoutePathError(400, "invalid_result_file", "resultFile 格式无效。")
  }
  const parts = raw.split(/[/\\]/)
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) {
    throw new RoutePathError(400, "path_traversal", "resultFile 禁止路径穿越或隐藏路径。")
  }
  if (!/\.json$/i.test(raw)) {
    throw new RoutePathError(400, "invalid_result_file", "resultFile 必须为 .json 文件。")
  }
  return raw
}

/** 分发工作区级 Stata 迁徙与 PDF 论文复现路由；未命中返回 null。 */
export async function handleMigrationReplicationRoutes(
  req: Request,
  _url: URL,
  wp: WorkspacePaths,
  rest: string,
): Promise<Response | null> {
  try {
    if (rest === "/stata-migrate/analyze") {
      const parsed = await requireJsonPost(req, MAX_SMALL_BYTES)
      if (!parsed.ok) return parsed.response
      const defaultSource: WorkspaceSource = readWorkspaceSourceDir(wp) ? "source" : "inputs"
      const source = parseSource(parsed.body.source, defaultSource)
      const { fullPath } = resolveWorkspaceTarget(wp, source, parsed.body.relDir, "dir")
      const res = await callEngineModule("stata_migrate_analyze", "stata_migrate", "analyze_stata_project", { rootDir: fullPath })
      return res.ok ? jsonNoStore(res.data) : errorJson(res.status, res.code, res.message)
    }

    if (rest === "/stata-migrate/compare") {
      const parsed = await requireJsonPost(req, MAX_COMPARE_BYTES)
      if (!parsed.ok) return parsed.response
      const { stataRows, pythonRows, tol } = parsed.body
      if (!Array.isArray(stataRows) || !Array.isArray(pythonRows)) {
        return errorJson(400, "invalid_compare_input", "stataRows 与 pythonRows 必须为数组。")
      }
      if (stataRows.length > MAX_COMPARE_ROWS || pythonRows.length > MAX_COMPARE_ROWS) {
        return errorJson(400, "invalid_compare_input", `单侧对账行数不能超过 ${MAX_COMPARE_ROWS}。`)
      }
      if (tol !== undefined && (typeof tol !== "number" || !Number.isFinite(tol) || tol <= 0 || tol > 1)) {
        return errorJson(400, "invalid_tol", "tol 必须为 (0, 1] 区间内的有限正数。")
      }
      const res = await callEngineModule("stata_migrate_compare", "stata_migrate", "compare_stata_python", {
        stataRows,
        pythonRows,
        ...(tol !== undefined ? { tol } : {}),
      })
      return res.ok ? jsonNoStore(res.data) : errorJson(res.status, res.code, res.message)
    }

    if (rest === "/pdf-replication/extract") {
      const parsed = await requireJsonPost(req, MAX_SMALL_BYTES)
      if (!parsed.ok) return parsed.response
      const source = parseSource(parsed.body.source, "inputs")
      const { fullPath, size } = resolveWorkspaceTarget(wp, source, parsed.body.relPath, "file")
      if (!/\.pdf$/i.test(fullPath)) {
        return errorJson(400, "invalid_file_type", "仅支持抽取 .pdf 文件中的回归表。")
      }
      if (size > MAX_PDF_BYTES) {
        return errorJson(413, "file_too_large", "PDF 文件超过 25 MiB 上限。")
      }
      const { maxPages } = parsed.body
      if (maxPages !== undefined && (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100)) {
        return errorJson(400, "invalid_max_pages", "maxPages 必须为 1 到 100 的整数。")
      }
      const res = await callEngineModule("pdf_replication_extract", "pdf_replication", "extract_pdf_tables", {
        pdfPath: fullPath,
        ...(maxPages !== undefined ? { maxPages } : {}),
      })
      return res.ok ? jsonNoStore(res.data) : errorJson(res.status, res.code, res.message)
    }

    if (rest === "/pdf-replication/compare") {
      const parsed = await requireJsonPost(req, MAX_COMPARE_BYTES)
      if (!parsed.ok) return parsed.response
      const { targetTable, columnDeliveries, title } = parsed.body
      if (!targetTable || typeof targetTable !== "object" || Array.isArray(targetTable)) {
        return errorJson(400, "invalid_target_table", "targetTable 必须为 JSON 对象。")
      }
      const tt = targetTable as Record<string, unknown>
      if (!Array.isArray(tt.columns) || tt.columns.length === 0 || tt.columns.length > 50 || !Array.isArray(tt.rows) || tt.rows.length > 200) {
        return errorJson(400, "invalid_target_table", "targetTable 需包含有效 columns（1–50）与 rows（≤ 200）数组。")
      }
      if (!Array.isArray(columnDeliveries) || columnDeliveries.length === 0 || columnDeliveries.length > MAX_COLUMN_DELIVERIES) {
        return errorJson(400, "invalid_column_deliveries", `columnDeliveries 需为 1–${MAX_COLUMN_DELIVERIES} 项数组。`)
      }
      if (title !== undefined && (typeof title !== "string" || title.length > 160)) {
        return errorJson(400, "invalid_title", "title 必须为不超过 160 字的字符串。")
      }

      const deliveryColumns: Array<Record<string, unknown>> = []
      for (let i = 0; i < columnDeliveries.length; i++) {
        const entry = columnDeliveries[i]
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return errorJson(400, "invalid_column_deliveries", `columnDeliveries[${i}] 必须为对象。`)
        }
        const e = entry as Record<string, unknown>
        if (typeof e.columnIndex !== "number" || !Number.isInteger(e.columnIndex) || e.columnIndex < 0 || e.columnIndex >= 50) {
          return errorJson(400, "invalid_column_index", `columnDeliveries[${i}].columnIndex 必须为 0–49 的整数。`)
        }
        if (typeof e.deliveryId !== "string" || !AUDIT_UUID_RE.test(e.deliveryId)) {
          return errorJson(400, "invalid_delivery_id", `columnDeliveries[${i}].deliveryId 必须为合法 UUID。`)
        }
        const delivery = findDeliveryOrThrow(wp, e.deliveryId)
        const rel = e.resultFile !== undefined
          ? resolveResultRelPath(e.resultFile)
          : (delivery.ledger?.mainResult ?? delivery.files.find((f) => f.role === "result" && /\.json$/i.test(f.path) && path.basename(f.path) !== "sample_flow.json")?.path)
        if (!rel || !delivery.files.some((f) => f.path === rel)) {
          return errorJson(404, "result_file_not_found", `交付 ${delivery.id} 中未找到结果文件。`)
        }
        const doc = loadDeliveryResultJson(wp, delivery, rel)
        if (!doc) {
          const exists = existsSync(path.join(wp.deliveries, delivery.id, "files", rel))
          return exists
            ? errorJson(403, "result_file_unreadable", `交付 ${delivery.id} 中的结果文件不可读或为非法链接。`)
            : errorJson(404, "result_file_not_found", `交付 ${delivery.id} 中未找到结果文件。`)
        }
        const model = normalizeResultModel(rel, doc, `col_${e.columnIndex}`)
        deliveryColumns.push({
          columnIndex: e.columnIndex,
          deliveryId: delivery.id,
          label: delivery.title,
          resultFile: rel,
          ...(model.nobs !== undefined ? { nobs: model.nobs } : {}),
          ...(model.r2 !== undefined ? { r2: model.r2 } : {}),
          coefficients: model.coefficients,
        })
      }

      const res = await callEngineModule("pdf_replication_compare", "pdf_replication", "compare_replication_table", {
        targetTable,
        deliveryColumns,
        ...(title !== undefined ? { title } : {}),
      })
      return res.ok ? jsonNoStore(res.data) : errorJson(res.status, res.code, res.message)
    }

    return null
  } catch (err) {
    if (err instanceof RoutePathError) return errorJson(err.status, err.code, err.message)
    if (err instanceof AuditReviewError) return errorJson(err.status, err.code, err.message)
    return errorJson(500, "internal_error", "请求处理失败。")
  }
}
