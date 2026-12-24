// 实证规格曲线服务：严格校验请求参数与只读输入路径，优先走常驻只读 Python 池（回退 CLI），并原子持久化最新结果。
import { spawn } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import type { SpecCurveRequest, SpecCurveResult, SpecCurveSubsampleRule } from "../../../packages/contract/src"
import { sanitizedPythonEnv } from "./codex-home"
import { paths } from "./config"
import { atomicWriteFileSync, buildPythonSubprocessEnv } from "./lib/file-safety"
import { LocalFileError, resolveSafeSourceFile } from "./local-files"
import { getSharedReadonlyPythonPool, type ReadonlyWorkerOp } from "./readonly-python-pool"
import { redact } from "./redact"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

const ALLOWED_SUBSAMPLE_OPS = new Set<SpecCurveSubsampleRule["op"]>(["==", "!=", ">", ">=", "<", "<=", "in", "notin"])
const ALLOWED_ESTIMATORS = new Set<"feols" | "ols">(["feols", "ols"])
const MAX_SPEC_CURVE_SPECS = 64
const MAX_LATEST_BYTES = 8 * 1024 * 1024
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export type SpecCurveErrorCode = "spec_curve_invalid" | "spec_curve_input_missing" | "spec_curve_not_found" | "spec_curve_failed" | "spec_curve_io"

export class SpecCurveError extends Error {
  readonly status: number
  constructor(readonly code: SpecCurveErrorCode, message: string) {
    super(message)
    this.name = "SpecCurveError"
    this.status = ({ spec_curve_invalid: 400, spec_curve_input_missing: 404, spec_curve_not_found: 404, spec_curve_failed: 422, spec_curve_io: 500 })[code]
  }
}

function assertCleanToken(val: unknown, field: string, maxLen = 128): string {
  if (typeof val !== "string") throw new SpecCurveError("spec_curve_invalid", `参数 ${field} 必须为非空字符串。`)
  const trimmed = val.trim()
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) {
    throw new SpecCurveError("spec_curve_invalid", `参数 ${field} 包含非法字符或超出长度限制。`)
  }
  return trimmed
}

/** 校验 inputName 必须位于 workspace/inputs 或绑定 sourceDir 内的常规只读文件，拒绝穿越与符号链接。 */
export function resolveReadonlyInput(w: WorkspacePaths, inputName: unknown): { inputName: string; fullPath: string } {
  const name = assertCleanToken(inputName, "inputName", 200)
  if (name.startsWith(".") || name.startsWith("/") || name.includes("\\") || name.includes("..") || /^[A-Za-z]:/.test(name)) {
    throw new SpecCurveError("spec_curve_invalid", "inputName 必须是安全相对路径，禁止路径穿越。")
  }
  const singleSegment = !name.includes("/")
  if (singleSegment && existsSync(w.inputs)) {
    const root = realpathSync(w.inputs)
    const full = path.resolve(root, name)
    if (!full.startsWith(root + path.sep)) {
      throw new SpecCurveError("spec_curve_invalid", "inputName 超出输入目录范围。")
    }
    if (existsSync(full)) {
      let cursor = full
      while (cursor !== root) {
        if (lstatSync(cursor).isSymbolicLink()) {
          throw new SpecCurveError("spec_curve_invalid", "输入文件不允许为符号链接。")
        }
        cursor = path.dirname(cursor)
      }
      if (!lstatSync(full).isFile()) {
        throw new SpecCurveError("spec_curve_input_missing", `输入路径不是普通文件：${name}`)
      }
      return { inputName: name, fullPath: full }
    }
  }
  const sourceDir = readWorkspaceSourceDir(w)
  if (sourceDir) {
    try {
      const resolved = resolveSafeSourceFile(sourceDir, name, { extraDenied: [paths.harnessRoot] })
      return { inputName: resolved.rel, fullPath: resolved.full }
    } catch (err) {
      if (err instanceof LocalFileError) {
        throw new SpecCurveError(err.status === 404 ? "spec_curve_input_missing" : "spec_curve_invalid", err.message)
      }
      throw err
    }
  }
  if (!singleSegment) {
    throw new SpecCurveError("spec_curve_invalid", "inputName 必须是 inputs/ 下的安全文件名，禁止路径穿越。")
  }
  throw new SpecCurveError("spec_curve_input_missing", `输入文件不存在：${name}`)
}

function validateSubsampleRule(item: unknown, idx: number): SpecCurveSubsampleRule | null {
  if (item === null) return null
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}] 格式无效。`)
  }
  const r = item as Record<string, unknown>
  const label = assertCleanToken(r.label, `subsamples[${idx}].label`, 80)
  const column = assertCleanToken(r.column, `subsamples[${idx}].column`, 128)
  const op = r.op
  if (typeof op !== "string" || !ALLOWED_SUBSAMPLE_OPS.has(op as SpecCurveSubsampleRule["op"])) {
    throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}].op 不在白名单中：${String(op)}`)
  }
  const typedOp = op as SpecCurveSubsampleRule["op"]
  const val = r.value
  if (typedOp === "in" || typedOp === "notin") {
    if (!Array.isArray(val) || val.length === 0 || val.length > 64) {
      throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}].value 必须为 1–64 项数组。`)
    }
    const cleanArr: Array<string | number> = []
    for (const v of val) {
      if (typeof v === "number") {
        if (!Number.isFinite(v)) throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}].value 含非有限数值。`)
        cleanArr.push(v)
      } else if (typeof v === "string" && !CONTROL_CHAR_RE.test(v) && v.length <= 128) {
        cleanArr.push(v)
      } else {
        throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}].value 元素类型无效。`)
      }
    }
    return { label, column, op: typedOp, value: cleanArr }
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}].value 必须为有限数值。`)
    return { label, column, op: typedOp, value: val }
  }
  if (typeof val === "string" && !CONTROL_CHAR_RE.test(val) && val.length <= 128) return { label, column, op: typedOp, value: val }
  throw new SpecCurveError("spec_curve_invalid", `subsamples[${idx}].value 必须为字符串或有限数值。`)
}

export function validateSpecCurveRequest(w: WorkspacePaths, raw: unknown): { request: SpecCurveRequest; inputPath: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpecCurveError("spec_curve_invalid", "规格曲线请求必须为 JSON 对象。")
  }
  const obj = raw as Record<string, unknown>
  const { inputName, fullPath } = resolveReadonlyInput(w, obj.inputName)
  const y = assertCleanToken(obj.y, "y")
  const treatment = assertCleanToken(obj.treatment, "treatment")
  const sheet = obj.sheet !== undefined && obj.sheet !== null ? assertCleanToken(obj.sheet, "sheet", 128) : undefined

  let controls: string[] | undefined
  if (obj.controls !== undefined) {
    if (!Array.isArray(obj.controls) || obj.controls.length > 30) {
      throw new SpecCurveError("spec_curve_invalid", "controls 必须为长度 ≤ 30 的列名数组。")
    }
    controls = obj.controls.map((c, i) => assertCleanToken(c, `controls[${i}]`))
  }

  let feSets: string[][] | undefined
  if (obj.feSets !== undefined) {
    if (!Array.isArray(obj.feSets) || obj.feSets.length === 0 || obj.feSets.length > 16) {
      throw new SpecCurveError("spec_curve_invalid", "feSets 必须为 1–16 组固定效应数组。")
    }
    feSets = obj.feSets.map((group, gi) => {
      if (!Array.isArray(group) || group.length > 6) {
        throw new SpecCurveError("spec_curve_invalid", `feSets[${gi}] 必须为长度 ≤ 6 的列名数组。`)
      }
      return group.map((col, ci) => assertCleanToken(col, `feSets[${gi}][${ci}]`))
    })
  }

  let clusterVars: Array<string | null> | undefined
  if (obj.clusterVars !== undefined) {
    if (!Array.isArray(obj.clusterVars) || obj.clusterVars.length === 0 || obj.clusterVars.length > 8) {
      throw new SpecCurveError("spec_curve_invalid", "clusterVars 必须为 1–8 项数组。")
    }
    clusterVars = obj.clusterVars.map((c, i) => (c === null ? null : assertCleanToken(c, `clusterVars[${i}]`)))
  }

  let winsorLevels: number[] | undefined
  if (obj.winsorLevels !== undefined) {
    if (!Array.isArray(obj.winsorLevels) || obj.winsorLevels.length === 0 || obj.winsorLevels.length > 8) {
      throw new SpecCurveError("spec_curve_invalid", "winsorLevels 必须为 1–8 项数值数组。")
    }
    winsorLevels = obj.winsorLevels.map((v, i) => {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 0.2) {
        throw new SpecCurveError("spec_curve_invalid", `winsorLevels[${i}] 必须位于 [0, 0.2]。`)
      }
      return v
    })
  }

  let subsamples: Array<SpecCurveSubsampleRule | null> | undefined
  if (obj.subsamples !== undefined) {
    if (!Array.isArray(obj.subsamples) || obj.subsamples.length === 0 || obj.subsamples.length > 12) {
      throw new SpecCurveError("spec_curve_invalid", "subsamples 必须为 1–12 项数组。")
    }
    subsamples = obj.subsamples.map((item, i) => validateSubsampleRule(item, i))
  }

  let estimators: Array<"feols" | "ols"> | undefined
  if (obj.estimators !== undefined) {
    if (!Array.isArray(obj.estimators) || obj.estimators.length === 0 || obj.estimators.length > 2) {
      throw new SpecCurveError("spec_curve_invalid", "estimators 必须为 1–2 项白名单估计量数组。")
    }
    estimators = obj.estimators.map((e, i) => {
      if (typeof e !== "string" || !ALLOWED_ESTIMATORS.has(e as "feols" | "ols")) {
        throw new SpecCurveError("spec_curve_invalid", `estimators[${i}] 不在白名单（feols/ols）内：${String(e)}`)
      }
      return e as "feols" | "ols"
    })
  }

  let maxSpecs = MAX_SPEC_CURVE_SPECS
  if (obj.maxSpecs !== undefined) {
    if (typeof obj.maxSpecs !== "number" || !Number.isSafeInteger(obj.maxSpecs) || obj.maxSpecs < 1 || obj.maxSpecs > MAX_SPEC_CURVE_SPECS) {
      throw new SpecCurveError("spec_curve_invalid", `maxSpecs 必须为 1–${MAX_SPEC_CURVE_SPECS} 的整数。`)
    }
    maxSpecs = obj.maxSpecs
  }

  return {
    inputPath: fullPath,
    request: {
      inputName,
      ...(sheet !== undefined ? { sheet } : {}),
      y,
      treatment,
      ...(controls ? { controls } : {}),
      ...(feSets ? { feSets } : {}),
      ...(clusterVars ? { clusterVars } : {}),
      ...(winsorLevels ? { winsorLevels } : {}),
      ...(subsamples ? { subsamples } : {}),
      ...(estimators ? { estimators } : {}),
      maxSpecs,
    },
  }
}

export function latestSpecCurvePath(w: WorkspacePaths): string {
  return path.join(w.root, ".ks-meta", "spec-curve-latest.json")
}

export function readLatestSpecCurve(w: WorkspacePaths): SpecCurveResult | null {
  const file = latestSpecCurvePath(w)
  if (!existsSync(file)) return null
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_LATEST_BYTES) return null
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SpecCurveResult
    if (!parsed || parsed.schema !== "killstata_spec_curve" || parsed.version !== 1 || !Array.isArray(parsed.points)) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

async function runSpecCurveCliFallback(payload: Record<string, unknown>, cwd: string, timeoutMs: number): Promise<unknown> {
  const baseEnv = sanitizedPythonEnv()
  const env = buildPythonSubprocessEnv(paths.python, baseEnv)
  return await new Promise<unknown>((resolve, reject) => {
    const proc = spawn(paths.python, ["-P", "-m", "killstata_econometrics_engine.spec_curve"], {
      cwd,
      env,
      windowsHide: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { proc.kill("SIGKILL") } catch {}
      reject(new SpecCurveError("spec_curve_failed", "规格曲线计算超时。"))
    }, timeoutMs)

    proc.stdout.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8")
    })
    proc.stderr.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 4096) stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8")
    })
    proc.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new SpecCurveError("spec_curve_failed", `无法启动规格曲线引擎：${redact(err.message)}`))
    })
    proc.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        reject(new SpecCurveError("spec_curve_failed", `规格曲线计算失败：${redact(stderr.trim() || stdout.trim() || `exit ${code}`).slice(0, 240)}`))
        return
      }
      try {
        resolve(JSON.parse(stdout.trim()))
      } catch {
        reject(new SpecCurveError("spec_curve_failed", "规格曲线引擎返回非有效 JSON。"))
      }
    })
    proc.stdin.write(JSON.stringify(payload), "utf8")
    proc.stdin.end()
  })
}

export type SpecCurveRunner = (payload: Record<string, unknown>, cwd: string, timeoutMs: number) => Promise<unknown>

/** 执行规格曲线分析，校验输出结构，并原子持久化至 <workspace>/.ks-meta/spec-curve-latest.json。 */
export async function runSpecCurve(
  w: WorkspacePaths,
  raw: unknown,
  options?: { runner?: SpecCurveRunner; timeoutMs?: number },
): Promise<SpecCurveResult> {
  const { request, inputPath } = validateSpecCurveRequest(w, raw)
  const timeoutMs = options?.timeoutMs ?? 60_000
  mkdirSync(w.repro, { recursive: true })
  const enginePayload: Record<string, unknown> = {
    file: inputPath,
    input_name: request.inputName,
    ...(request.sheet !== undefined ? { sheet: request.sheet } : {}),
    y: request.y,
    treatment: request.treatment,
    ...(request.controls ? { controls: request.controls } : {}),
    ...(request.feSets ? { fe_sets: request.feSets } : {}),
    ...(request.clusterVars ? { cluster_vars: request.clusterVars } : {}),
    ...(request.winsorLevels ? { winsor_levels: request.winsorLevels } : {}),
    ...(request.subsamples ? { subsamples: request.subsamples } : {}),
    ...(request.estimators ? { estimators: request.estimators } : {}),
    max_specs: request.maxSpecs ?? MAX_SPEC_CURVE_SPECS,
  }

  let rawResult: unknown
  if (options?.runner) {
    rawResult = await options.runner(enginePayload, w.repro, timeoutMs)
  } else {
    const pool = getSharedReadonlyPythonPool()
    const pooled = await pool.call({
      op: "spec_curve" as ReadonlyWorkerOp,
      args: enginePayload,
      cwd: w.repro,
      timeoutMs,
    })
    if (pooled && pooled.ok) {
      rawResult = pooled.result
    } else if (pooled && !pooled.ok && pooled.error.code !== "unknown_op") {
      throw new SpecCurveError("spec_curve_failed", redact(pooled.error.message || "规格曲线计算失败。").slice(0, 240))
    } else {
      rawResult = await runSpecCurveCliFallback(enginePayload, w.repro, timeoutMs)
    }
  }

  if (
    !rawResult ||
    typeof rawResult !== "object" ||
    Array.isArray(rawResult) ||
    (rawResult as Record<string, unknown>).schema !== "killstata_spec_curve" ||
    (rawResult as Record<string, unknown>).version !== 1 ||
    !Array.isArray((rawResult as Record<string, unknown>).points)
  ) {
    throw new SpecCurveError("spec_curve_failed", "规格曲线输出不符合 killstata_spec_curve 协议。")
  }

  const result = rawResult as SpecCurveResult
  try {
    atomicWriteFileSync(latestSpecCurvePath(w), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 })
  } catch {
    throw new SpecCurveError("spec_curve_io", "无法保存规格曲线结果。")
  }
  return result
}
