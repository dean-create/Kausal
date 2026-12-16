// 冻结交付的附录表 A1（样本构建与多表合并流转表）安全读取、校验与渲染服务。
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { REPORT_PRESETS, type Delivery, type ReportPreset } from "../../../packages/contract/src"
import { sanitizedPythonEnv } from "./codex-home"
import { paths } from "./config"
import { deliveryById, snapshotFile } from "./delivery"
import { checkDataChecks, checkSampleFlow } from "./ledger"
import { buildPythonSubprocessEnv } from "./lib/file-safety"
import { redact } from "./redact"
import { callEngineModule, type EngineCallResult } from "./routes/studio-features"
import type { WorkspacePaths } from "./workspaces"

export const APPENDIX_A1_FORMATS = ["md", "tex", "docx"] as const
export type AppendixA1Format = (typeof APPENDIX_A1_FORMATS)[number]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAMPLE_FLOW_FILE_RE = /(?:^|\/)sample_flow\.json$/i
const DATA_CHECKS_FILE_RE = /(?:^|\/)data_checks\.json$/i
const MAX_JSON_BYTES = 4 * 1024 * 1024
const PRESET_SET = new Set<string>(REPORT_PRESETS)
const FORMAT_SET = new Set<string>(APPENDIX_A1_FORMATS)
const SAFE_FILENAME_RE = /[^A-Za-z0-9._-]+/g
const EXPECTED_MIMES: Record<AppendixA1Format, string> = {
  md: "text/markdown; charset=utf-8",
  tex: "application/x-tex; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}

export type SampleFlowAppendixErrorCode =
  | "invalid_request"
  | "delivery_not_found"
  | "sample_flow_missing"
  | "sample_flow_invalid"
  | "render_failed"

export class SampleFlowAppendixError extends Error {
  readonly status: number
  constructor(readonly code: SampleFlowAppendixErrorCode, message: string, status?: number) {
    super(message)
    this.name = "SampleFlowAppendixError"
    this.status = status ?? ({
      invalid_request: 400,
      delivery_not_found: 404,
      sample_flow_missing: 404,
      sample_flow_invalid: 422,
      render_failed: 500,
    })[code]
  }
}

export type AppendixA1ExportResult = {
  bytes: Uint8Array
  mimeType: string
  filename: string
  format: AppendixA1Format
  preset: ReportPreset
  sha256: string
}

export type AppendixA1EngineCaller = (
  poolOp: string,
  moduleName: string,
  fnOp: string,
  params: Record<string, unknown>,
) => Promise<EngineCallResult>

function findDeliveryFile(delivery: Delivery, exactName: string, pattern: RegExp) {
  return delivery.files.find((f) => f.path === exactName) ?? delivery.files.find((f) => pattern.test(f.path))
}

function readFrozenJson(w: WorkspacePaths, delivery: Delivery, relPath: string, expectedSha256?: string): unknown {
  let full: string
  try {
    full = snapshotFile(w, delivery, relPath)
  } catch {
    throw new SampleFlowAppendixError("sample_flow_missing", `交付冻结目录缺少文件：${relPath}`)
  }
  const filesRoot = path.join(w.deliveries, delivery.id, "files")
  let buf: Buffer
  try {
    if (!existsSync(filesRoot) || lstatSync(filesRoot).isSymbolicLink()) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结目录无效：${relPath}`)
    }
    const realRoot = realpathSync(filesRoot)
    const resolvedFull = path.resolve(full)
    if (!resolvedFull.startsWith(realRoot + path.sep)) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件路径越界：${relPath}`)
    }
    let cursor = resolvedFull
    while (cursor !== realRoot) {
      if (!existsSync(cursor) || lstatSync(cursor).isSymbolicLink()) {
        throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件路径含符号链接：${relPath}`)
      }
      cursor = path.dirname(cursor)
    }
    const st = lstatSync(resolvedFull)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件无效：${relPath}`)
    }
    const realFile = realpathSync(resolvedFull)
    if (!realFile.startsWith(realRoot + path.sep)) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件真实路径越界：${relPath}`)
    }
    if (st.size > MAX_JSON_BYTES) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件体积超过 4 MiB 上限：${relPath}`)
    }
    buf = readFileSync(realFile)
  } catch (err) {
    if (err instanceof SampleFlowAppendixError) throw err
    throw new SampleFlowAppendixError("sample_flow_invalid", `无法读取冻结文件：${relPath}`)
  }
  if (expectedSha256 !== undefined) {
    if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件 ${relPath} 缺少有效 SHA-256 声明，已拒绝导出。`)
    }
    const actual = createHash("sha256").update(buf).digest("hex")
    if (actual !== expectedSha256.toLowerCase()) {
      throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件 ${relPath} 哈希校验不一致，已拒绝导出。`)
    }
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf)
    return JSON.parse(text) as unknown
  } catch {
    throw new SampleFlowAppendixError("sample_flow_invalid", `冻结文件 ${relPath} 不是有效的 UTF-8 JSON。`)
  }
}

export function validateAppendixA1Format(raw: string | null | undefined): AppendixA1Format {
  const val = raw === undefined || raw === null ? "md" : raw
  if (typeof val !== "string" || !FORMAT_SET.has(val)) {
    throw new SampleFlowAppendixError("invalid_request", `format 必须是 ${APPENDIX_A1_FORMATS.join(" / ")} 之一。`)
  }
  return val as AppendixA1Format
}

export function validateAppendixA1Preset(raw: string | null | undefined): ReportPreset {
  const val = raw === undefined || raw === null ? "default" : raw
  if (typeof val !== "string" || !PRESET_SET.has(val)) {
    throw new SampleFlowAppendixError("invalid_request", `preset 必须是 ${REPORT_PRESETS.join(" / ")} 之一。`)
  }
  return val as ReportPreset
}

async function execAppendixCliFallback(params: Record<string, unknown>): Promise<EngineCallResult> {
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
      ["-P", "-m", "killstata_econometrics_engine.sample_flow_appendix"],
      { env, timeout: 60_000, maxBuffer: 48 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        const trimmed = (stdout ?? "").trim()
        if (trimmed) {
          const last = trimmed.split(/\r?\n/).at(-1)!.trim()
          try {
            const parsed = JSON.parse(last) as Record<string, unknown>
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              if (parsed.ok === false) {
                const code = typeof parsed.code === "string" && parsed.code ? parsed.code : "engine_failed"
                const msg = typeof parsed.message === "string" && parsed.message ? redact(parsed.message) : "附录表 A1 渲染失败。"
                resolve({ ok: false, status: code.toUpperCase().startsWith("INVALID_") ? 400 : 422, code, message: msg })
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
    child.stdin?.end(`${JSON.stringify({ op: "export_appendix_a1", params })}\n`)
  })
}

export async function exportSampleFlowAppendixA1(
  w: WorkspacePaths,
  deliveryId: string,
  options: { format?: string | null; preset?: string | null } = {},
  engineCaller: AppendixA1EngineCaller = callEngineModule,
): Promise<AppendixA1ExportResult> {
  if (typeof deliveryId !== "string" || !UUID_RE.test(deliveryId)) {
    throw new SampleFlowAppendixError("invalid_request", "deliveryId 必须为合法 UUID。")
  }
  const format = validateAppendixA1Format(options.format)
  const preset = validateAppendixA1Preset(options.preset)

  const delivery = deliveryById(w, deliveryId)
  if (!delivery) {
    throw new SampleFlowAppendixError("delivery_not_found", "所选交付不存在。")
  }

  const flowEntry = findDeliveryFile(delivery, "sample_flow.json", SAMPLE_FLOW_FILE_RE)
  if (!flowEntry) {
    throw new SampleFlowAppendixError("sample_flow_missing", "该交付不包含样本流转表（sample_flow.json），无法导出附录表 A1。")
  }

  const sampleFlow = readFrozenJson(w, delivery, flowEntry.path, flowEntry.sha256)
  const flowProblems = checkSampleFlow(sampleFlow)
  if (flowProblems.length > 0) {
    throw new SampleFlowAppendixError("sample_flow_invalid", `样本流转表校验未通过：${flowProblems.join("；")}`)
  }

  let dataChecks: unknown = undefined
  const checksEntry = findDeliveryFile(delivery, "data_checks.json", DATA_CHECKS_FILE_RE)
  if (checksEntry) {
    try {
      const parsedChecks = readFrozenJson(w, delivery, checksEntry.path, checksEntry.sha256)
      if (checkDataChecks(parsedChecks).length === 0) {
        dataChecks = parsedChecks
      }
    } catch {
      // data_checks.json 为可选附加证据，读取失败不阻断附录表 A1 主表导出
    }
  }

  const payload: Record<string, unknown> = {
    sampleFlow,
    ...(dataChecks !== undefined ? { dataChecks } : {}),
    format,
    preset,
    deliveryId: delivery.id,
  }
  let res = await engineCaller("sample_flow_appendix_export", "sample_flow_appendix", "export_appendix_a1", payload)
  if (!res.ok && engineCaller === callEngineModule && res.code.toUpperCase() === "INVALID_ARGUMENT" && res.message.includes("不支持的 worker 操作")) {
    res = await execAppendixCliFallback(payload)
  }
  if (!res.ok) {
    throw new SampleFlowAppendixError("render_failed", res.message, res.status)
  }

  const b64 = res.data.contentBase64
  if (typeof b64 !== "string" || !b64.trim()) {
    throw new SampleFlowAppendixError("render_failed", "引擎未返回有效的附录表 A1 内容。")
  }
  const compact = b64.replace(/\s+/g, "")
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new SampleFlowAppendixError("render_failed", "引擎返回的附录表 A1 Base64 编码无效。")
  }
  const decoded = Buffer.from(compact, "base64")
  if (decoded.byteLength === 0) {
    throw new SampleFlowAppendixError("render_failed", "引擎返回的附录表 A1 内容为空。")
  }
  if (format === "docx" && (decoded.byteLength < 4 || decoded[0] !== 0x50 || decoded[1] !== 0x4b || decoded[2] !== 0x03 || decoded[3] !== 0x04)) {
    throw new SampleFlowAppendixError("render_failed", "引擎返回的 Word 文件签名无效。")
  }

  const fallbackName = `appendix-a1-${delivery.id.slice(0, 8)}.${format}`
  const cleaned = typeof res.data.filename === "string"
    ? res.data.filename.trim().replace(SAFE_FILENAME_RE, "_").replace(/\.{2,}/g, ".").replace(/^\.+/, "")
    : ""
  const baseName = cleaned && cleaned !== `.${format}` ? cleaned : fallbackName
  const filename = baseName.endsWith(`.${format}`) ? baseName : `${baseName}.${format}`
  const mimeType = EXPECTED_MIMES[format]
  const bytes = new Uint8Array(decoded)
  const sha256 = createHash("sha256").update(bytes).digest("hex")

  return { bytes, mimeType, filename, format, preset, sha256 }
}
