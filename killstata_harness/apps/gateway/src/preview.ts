import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import type { StructuredPreviewResponse } from "../../../packages/contract/src"
import { sanitizedPythonEnv, workspaceTableCacheDir } from "./codex-home"
import { paths } from "./config"
import { SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { LocalFileError, resolveSafeSourceFile } from "./local-files"
import { getSharedReadonlyPythonPool } from "./readonly-python-pool"
import { redact } from "./redact"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

const execFileAsync = promisify(execFile)

export const MAX_STRUCTURED_PREVIEW_BYTES = 20 * 1024 * 1024
const STRUCTURED_PREVIEW_EXTS = new Set([".xlsx", ".xlsm", ".xls", ".docx", ".pdf"])
const MAX_PREVIEW_CACHE_ENTRIES = 64
const structuredPreviewCache = new Map<string, { response: StructuredPreviewResponse; etag: string }>()

export function clearStructuredPreviewCache(): void {
  structuredPreviewCache.clear()
}

export class StructuredPreviewError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = "StructuredPreviewError"
  }
}

function validateRelativeSegments(rawPath: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    throw new StructuredPreviewError(400, "invalid_preview_path", "预览文件路径编码无效")
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\") || /^[A-Za-z]:/.test(decoded) || decoded.startsWith("/")) {
    throw new StructuredPreviewError(400, "invalid_preview_path", "预览文件路径无效")
  }
  if (/%2e/i.test(rawPath)) {
    throw new StructuredPreviewError(400, "invalid_preview_path", "预览文件路径不允许包含编码路径穿越段")
  }
  const parts = decoded.split("/")
  if (parts.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    throw new StructuredPreviewError(400, "invalid_preview_path", "预览文件路径无效")
  }
  return parts.join("/")
}

export function resolveSafePreviewTarget(
  wp: WorkspacePaths,
  scope: "files" | "inputs" | "source",
  rawPath: string,
): { full: string; rel: string } {
  const rel = validateRelativeSegments(rawPath)
  if (scope === "source") {
    const sourceDir = readWorkspaceSourceDir(wp)
    if (!sourceDir) throw new StructuredPreviewError(404, "preview_not_found", "项目未绑定本地工作目录")
    try {
      const safe = resolveSafeSourceFile(sourceDir, rel, { extraDenied: [paths.harnessRoot] })
      return { full: safe.full, rel: safe.rel }
    } catch (e) {
      if (e instanceof LocalFileError) {
        const code = e.status === 403 ? "preview_path_escape" : e.status === 415 ? "unsupported_preview_format" : e.status === 400 ? "invalid_preview_path" : "preview_not_found"
        throw new StructuredPreviewError(e.status, code, e.message)
      }
      throw e
    }
  }
  if (scope === "inputs" && rel.includes("/")) {
    throw new StructuredPreviewError(400, "invalid_preview_path", "inputs 作用域仅允许顶层文件名")
  }
  const baseDir = scope === "inputs" ? wp.inputs : wp.outputs
  if (!existsSync(baseDir)) {
    throw new StructuredPreviewError(404, "preview_not_found", "目标目录不存在")
  }
  const root = realpathSync(baseDir)
  const full = path.resolve(root, rel)
  if (!full.startsWith(root + path.sep)) {
    throw new StructuredPreviewError(403, "preview_path_escape", "预览文件路径超出工作区边界")
  }
  if (!existsSync(full)) {
    throw new StructuredPreviewError(404, "preview_not_found", "预览文件不存在")
  }
  let cursor = full
  while (cursor !== root) {
    let st
    try { st = lstatSync(cursor) } catch { throw new StructuredPreviewError(404, "preview_not_found", "预览文件不存在") }
    if (st.isSymbolicLink()) {
      throw new StructuredPreviewError(403, "preview_symlink_forbidden", "不允许预览符号链接")
    }
    cursor = path.dirname(cursor)
  }
  const st = lstatSync(full)
  if (!st.isFile()) {
    throw new StructuredPreviewError(404, "preview_not_found", "目标不是普通文件")
  }
  const realFile = realpathSync(full)
  if (!realFile.startsWith(root + path.sep)) {
    throw new StructuredPreviewError(403, "preview_path_escape", "预览文件真实路径超出工作区边界")
  }
  return { full, rel }
}

export function verifyPdfMagic(fullPath: string): void {
  let fd: number | undefined
  try {
    const st = lstatSync(fullPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new StructuredPreviewError(403, "invalid_pdf_target", "不允许预览符号链接或非常规文件")
    }
    fd = openSync(fullPath, SAFE_READ_OPEN_FLAGS)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size <= 0) {
      throw new StructuredPreviewError(415, "unsupported_preview_format", "文件内容不是有效 PDF")
    }
    const buf = Buffer.alloc(Math.min(16, opened.size))
    let len = 0
    while (len < buf.length) {
      const n = readSync(fd, buf, len, buf.length - len, len)
      if (n <= 0) break
      len += n
    }
    const offset = len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0
    if (len < offset + 5 || !buf.subarray(offset, offset + 5).equals(Buffer.from("%PDF-"))) {
      throw new StructuredPreviewError(415, "unsupported_preview_format", "文件头不是有效的 PDF（缺少 %PDF-）")
    }
  } catch (err) {
    if (err instanceof StructuredPreviewError) throw err
    throw new StructuredPreviewError(404, "preview_not_found", "无法读取 PDF 文件")
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

export async function buildStructuredPreviewWithEtag(
  workspaceId: string,
  wp: WorkspacePaths,
  options: { path: string; scope: "files" | "inputs" | "source"; sheet?: string; maxRows?: number },
): Promise<{ response: StructuredPreviewResponse; etag: string; cacheHit: boolean }> {
  const { full, rel } = resolveSafePreviewTarget(wp, options.scope, options.path)
  const ext = path.extname(rel).toLowerCase()
  if (!STRUCTURED_PREVIEW_EXTS.has(ext)) {
    throw new StructuredPreviewError(415, "unsupported_preview_format", `不支持预览该文件格式：${ext || "未知"}`)
  }
  if (options.sheet !== undefined && ![".xlsx", ".xlsm", ".xls"].includes(ext)) {
    throw new StructuredPreviewError(400, "invalid_preview_argument", "非 Excel 文件不支持 sheet 参数")
  }

  let fd: number | undefined
  let fileSha256 = ""
  try {
    fd = openSync(full, SAFE_READ_OPEN_FLAGS)
    const st = fstatSync(fd)
    if (!st.isFile()) throw new StructuredPreviewError(404, "preview_not_found", "目标不是普通文件")
    if (st.size <= 0) throw new StructuredPreviewError(422, "empty_preview_file", "文件为空，无法预览")
    if (st.size > MAX_STRUCTURED_PREVIEW_BYTES) {
      throw new StructuredPreviewError(413, "preview_too_large", "文件超过 20 MiB 预览上限")
    }
    const hasher = createHash("sha256")
    const buf = Buffer.alloc(64 * 1024)
    let off = 0
    while (off < st.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - off), off)
      if (n <= 0) break
      hasher.update(buf.subarray(0, n))
      off += n
    }
    fileSha256 = hasher.digest("hex")
  } catch (err) {
    if (err instanceof StructuredPreviewError) throw err
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new StructuredPreviewError(403, "preview_symlink_forbidden", "不允许预览符号链接")
    }
    throw new StructuredPreviewError(404, "preview_not_found", "无法访问目标预览文件")
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }

  const maxRows = options.maxRows ?? 200
  const cacheKey = `${fileSha256}\0${options.sheet ?? ""}\0${maxRows}`
  const etag = `"${createHash("sha256").update(cacheKey).digest("hex").slice(0, 32)}"`
  const cached = structuredPreviewCache.get(cacheKey)
  if (cached) {
    // 刷新 PDF 的 workspace/scope inlineUrl（同一文件在不同工作区可能共享内容哈希）
    if (cached.response.format === "pdf") {
      const encodedRel = rel.split("/").map((seg) => encodeURIComponent(seg)).join("/")
      const area = options.scope === "inputs" ? "inputs" : options.scope === "source" ? "source" : "outputs"
      return {
        response: { ...cached.response, inlineUrl: `/api/workspaces/${workspaceId}/files/${area}/${encodedRel}?inline=1` },
        etag,
        cacheHit: true,
      }
    }
    return { response: cached.response, etag, cacheHit: true }
  }

  const tableCacheDir = workspaceTableCacheDir(wp)
  try { mkdirSync(tableCacheDir, { recursive: true, mode: 0o700 }) } catch {}

  let parsed: any = null
  const pooled = await getSharedReadonlyPythonPool().call({
    op: "structured_preview",
    args: { file: full, ...(options.sheet !== undefined ? { sheet: options.sheet } : {}), max_rows: maxRows },
    env: { KAUSAL_TABLE_CACHE_DIR: tableCacheDir },
    timeoutMs: 30_000,
  })
  if (pooled?.ok && pooled.result && typeof pooled.result === "object") {
    parsed = pooled.result
  } else if (pooled && !pooled.ok) {
    const code = pooled.error.code || "PREVIEW_FAILED"
    const message = redact(pooled.error.message || "文件无法解析或格式已损坏")
    const status = code === "DATA_FILE_NOT_FOUND"
      ? 404
      : code === "DATA_FORMAT_UNSUPPORTED"
        ? 415
        : code === "DATA_SHEET_NOT_FOUND" || code === "INVALID_ARGUMENT"
          ? 400
          : 422
    throw new StructuredPreviewError(status, code, message)
  }

  if (!parsed) {
    const args = ["-P", "-m", "killstata_econometrics_engine.structured_preview", "--file", full, "--max-rows", String(maxRows)]
    if (options.sheet !== undefined) args.push("--sheet", options.sheet)

    let stdout = ""
    try {
      const res = await execFileAsync(paths.python, args, {
        env: { ...sanitizedPythonEnv(), KAUSAL_TABLE_CACHE_DIR: tableCacheDir },
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      })
      stdout = res.stdout
    } catch (err: any) {
      const rawOut = typeof err?.stdout === "string" ? err.stdout : ""
      let errParsed: any = null
      try { errParsed = JSON.parse(rawOut) } catch {}
      const code = typeof errParsed?.code === "string" ? errParsed.code : "PREVIEW_FAILED"
      const message = redact(typeof errParsed?.error === "string" ? errParsed.error : "文件无法解析或格式已损坏")
      const status = code === "DATA_FILE_NOT_FOUND"
        ? 404
        : code === "DATA_FORMAT_UNSUPPORTED"
          ? 415
          : code === "DATA_SHEET_NOT_FOUND" || code === "INVALID_ARGUMENT"
            ? 400
            : 422
      throw new StructuredPreviewError(status, code, message)
    }

    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw new StructuredPreviewError(422, "PREVIEW_FAILED", "预览输出格式无效")
    }
  }
  if (parsed?.format === "pdf") {
    const encodedRel = rel.split("/").map((seg) => encodeURIComponent(seg)).join("/")
    const area = options.scope === "inputs" ? "inputs" : options.scope === "source" ? "source" : "outputs"
    parsed.inlineUrl = `/api/workspaces/${workspaceId}/files/${area}/${encodedRel}?inline=1`
  }
  const response = parsed as StructuredPreviewResponse
  if (structuredPreviewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldest = structuredPreviewCache.keys().next().value
    if (oldest !== undefined) structuredPreviewCache.delete(oldest)
  }
  structuredPreviewCache.set(cacheKey, { response, etag })
  return { response, etag, cacheHit: false }
}

export async function buildStructuredPreview(
  workspaceId: string,
  wp: WorkspacePaths,
  options: { path: string; scope: "files" | "inputs" | "source"; sheet?: string; maxRows?: number },
): Promise<StructuredPreviewResponse> {
  return (await buildStructuredPreviewWithEtag(workspaceId, wp, options)).response
}
