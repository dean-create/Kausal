// research_deliver 的后端校验：模型只能选择输出目录内的真实文件，清单由 Gateway 写入沙箱外。
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { finalizeFileMode, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync, safeRmSync } from "./lib/file-safety"
import type { Delivery, DeliveryFile, Reproduction, SampleFlow } from "../../../packages/contract/src"
import { sanitizedPythonEnv } from "./codex-home"
import { getSharedReadonlyPythonPool } from "./readonly-python-pool"
import { paths } from "./config"
import { collectReferencedWorkdirFiles, NOTE, hashInputs, environmentInfo, planReproduction, reproduce, type Exec } from "./repro"
import { applyRecompute, assessDelivery, buildEvidence, currentMainSpec } from "./ledger"
import { isDeterministicMethod } from "./ledger-helpers"
import { assessManagedDelivery, hasManagedEstimationResults } from "./managed-delivery"
import { readCompletedManagedRun } from "./managed-run"
import { reproduceManaged } from "./managed-repro"
import { summarize } from "./results"
import { isManagedThread } from "./thread-profiles"
import { buildStatspaiCaveatNotes } from "./statspai-caveats"
import { classifyStatspaiCalls, translateStatspaiViolations, type StatspaiCallEntry, type StatspaiClassification, type StatspaiDynamicEntry } from "./statspai-tiers"
import type { WorkspacePaths } from "./workspaces"

const METHOD_KINDS = [
  "ols", "panel_fe", "did", "staggered_did", "event_study", "iv", "rdd", "psm",
  "synth", "spatial", "dynamic_panel", "threshold", "sample_selection", "mediation", "dml", "quantile", "other",
] as const

const methodDeliverSchema = {
  type: "object", additionalProperties: false, required: ["kind", "implementation"], description: "估计结果的交付必须声明方法。kind：ols / panel_fe / did / staggered_did / event_study / iv / rdd / psm / synth / spatial / dynamic_panel / threshold / sample_selection / mediation / dml / quantile / other。implementation：library（用成熟库）或 handwritten（自己手写估计量，必须附 smoke 冒烟自检或 recovery + crosscheck 验证文件，否则拒绝交付）。diagnostics：该方法必做诊断（如 did 的 pretrend、iv 的 first_stage_f、rdd 的 density_test 与 bandwidth_sensitivity、psm 的 common_support 与 balance、synth 的 pre_fit、spatial 的 spatial_autocorrelation、dynamic_panel 的 ar_test 与 hansen_j、threshold 的 threshold_lr、sample_selection 的 imr_check）逐项指向已交付的文件。",
  properties: { kind: { type: "string", enum: [...METHOD_KINDS] }, implementation: { type: "string", enum: ["library", "handwritten"] }, library: { type: "string", description: "用到的库与函数，如 pyfixest.feols" },
    diagnostics: { type: "array", maxItems: 30, items: { type: "object", additionalProperties: false, required: ["name", "file"], properties: { name: { type: "string", minLength: 1 }, file: { type: "string", minLength: 1 } } } },
    validation: { type: "array", maxItems: 10, items: { type: "object", additionalProperties: false, required: ["kind", "file"], properties: { kind: { type: "string", enum: ["recovery", "crosscheck", "smoke"] }, file: { type: "string", minLength: 1 } } } } },
}

export const deliverToolSpec = {
  name: "research_deliver",
  description: "正式交付研究成果。files 是输出目录内的相对路径（报告、表图、结果数据、程序）。Core 会冻结这些文件并记录哈希。受管主结果使用已确认的固定输入和代码重放；附带的自由脚本不参与受管重放。其它交付可提供 entrypoint（从原始输入生成产物的 .py 相对路径）和 support，Core 会在干净目录重跑并比较。复现只说明程序可重跑，不代表结论已被核验。",
  inputSchema: { type: "object", additionalProperties: false, required: ["title", "summary", "files"],
    properties: { title: { type: "string", minLength: 1 }, summary: { type: "string", minLength: 1 }, files: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1 } },
      mainResult: { type: "string", minLength: 1, description: "files中明确选择的主结果相对路径；仅定位，不授来源认证" }, runId: { type: "string", pattern: "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", description: "已完成受管运行的UUID；仅定位，须与私有完成回执核对" },
      entrypoint: { type: "string", pattern: "\\.py$", description: "输出目录内的 .py 入口脚本" }, support: { type: "array", maxItems: 50, items: { type: "string", pattern: "\\.py$" } },
      method: methodDeliverSchema } },
}
export const freeDeliverToolSpec = {
  name: "research_deliver",
  description: "标准模式正式交付研究成果。提交估计结果必须先通过 research_spec 确认主规格卡，并同时提供 entrypoint（从原始输入 ../inputs/ 独立生成全部产物的 .py 相对路径）、sample_flow.json、mainResult 与 method；后端将在干净目录 100% 逐字节重跑 entrypoint 并校验全部估计结果 JSON 与 sample_flow.json 一致后才发布正式交付，不带 entrypoint 的裸估计 JSON 会被确定性拒收。非估计类资料（纯数据体检、描述统计等）可直接交付。复现只说明程序可重跑，不代表结论已被核验。",
  inputSchema: { type: "object", additionalProperties: false, required: ["title", "summary", "files"],
    properties: { title: { type: "string", minLength: 1 }, summary: { type: "string", minLength: 1 }, files: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1 } },
      mainResult: { type: "string", minLength: 1, description: "files中明确选择的主结果相对路径；仅定位，不授来源认证" },
      entrypoint: { type: "string", pattern: "\\.py$", description: "输出目录内的 .py 入口脚本（估计结果交付必填，后端将在干净目录逐字节重跑校验）" }, support: { type: "array", maxItems: 50, items: { type: "string", pattern: "\\.py$" }, description: "可选：仅填入口脚本 import 的辅助 .py 模块相对路径；估计结果与诊断 JSON 请放 files，严禁放入 support" },
      method: methodDeliverSchema,
      autoReport: { type: "boolean", description: "推荐设为 true（默认 false）。设为 true 且重放通过（reproduced）时，同回合一步自动生成标准论文三线表与系数图并随响应返回，省去额外 research_report 往返；若出表失败则降级返回 autoReportError，不影响已通过的交付。" } } },
}

/** 解析输出目录内的相对路径；越界、符号链接、非普通文件一律拒绝。 */
export function resolveOutput(w: WorkspacePaths, rel: string) {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || path.isAbsolute(rel)) throw new Error(`路径无效：${rel}`)
  const root = realpathSync(w.outputs)
  const full = path.resolve(root, rel)
  if (!full.startsWith(root + path.sep)) throw new Error(`路径超出输出目录：${rel}`)
  if (!existsSync(full)) throw new Error(`文件不存在：${rel}`)
  let cursor = full
  while (cursor !== root) { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`不接受符号链接：${rel}`); cursor = path.dirname(cursor) }
  if (!statSync(full).isFile()) throw new Error(`不是普通文件：${rel}`)
  return full
}

const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":")
/** 同一FD读取、分块复制并hash；源在读取期间变化或被替换则拒绝。 */
export function copyOutputSnapshot(w: WorkspacePaths, rel: string, destination: string) {
  const source = resolveOutput(w, rel), expected = lstatSync(source)
  const input = openSync(source, SAFE_READ_OPEN_FLAGS)
  let output: number | undefined
  try {
    const before = fstatSync(input), changed = () => { throw new Error(`文件在冻结期间发生变化：${rel}`) }
    if (!before.isFile() || stamp(before) !== stamp(expected)) changed()
    mkdirSync(path.dirname(destination), { recursive: true })
    const mode = before.mode & 0o777
    const ficlone = constants.COPYFILE_FICLONE
    const excl = constants.COPYFILE_EXCL
    let cloned = false
    if (before.size >= 64 * 1024 && typeof ficlone === "number" && ficlone > 0 && typeof excl === "number" && excl > 0) {
      try {
        copyFileSync(source, destination, ficlone | excl)
        cloned = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") throw err
        // 文件系统不支持 CoW reflink 时透明回退到逐块独占写入。
      }
    }
    const buffer = Buffer.alloc(64 * 1024), hash = createHash("sha256"); let size = 0
    if (cloned) {
      while (size < before.size) {
        const n = readSync(input, buffer, 0, Math.min(buffer.length, before.size - size), null)
        if (!n) break
        hash.update(buffer.subarray(0, n)); size += n
      }
      if (size !== before.size || readSync(input, buffer, 0, 1, null) || stamp(before) !== stamp(fstatSync(input)) || resolveOutput(w, rel) !== source || stamp(before) !== stamp(lstatSync(source))) {
        try { unlinkSync(destination) } catch {}
        changed()
      }
      if (process.platform !== "win32") chmodSync(destination, mode)
      finalizeFileMode(destination, mode)
      return { size, sha256: hash.digest("hex") }
    }
    output = openSync(destination, SAFE_WRITE_EXCL_FLAGS, mode)
    while (size < before.size) {
      const n = readSync(input, buffer, 0, Math.min(buffer.length, before.size - size), null)
      if (!n) break
      let written = 0
      while (written < n) {
        const count = writeSync(output, buffer, written, n - written)
        if (!count) throw new Error(`文件冻结写入失败：${rel}`)
        written += count
      }
      hash.update(buffer.subarray(0, n)); size += n
    }
    if (size !== before.size || readSync(input, buffer, 0, 1, null) || stamp(before) !== stamp(fstatSync(input)) || resolveOutput(w, rel) !== source || stamp(before) !== stamp(lstatSync(source))) changed()
    safeFchmodSync(output, mode)
    closeSync(output); output = undefined
    finalizeFileMode(destination, mode)
    return { size, sha256: hash.digest("hex") }
  } finally { try { if (output !== undefined) closeSync(output) } finally { closeSync(input) } }
}

/** 只识别标准系数表首行，扩展名不参与估计分类。 */
function coefficientCSV(w: WorkspacePaths, rel: string) {
  const file = resolveOutput(w, rel), before = lstatSync(file), fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    if (stamp(before) !== stamp(fstatSync(fd))) throw new Error("冻结的系数表发生变化")
    const buffer = Buffer.alloc(Math.min(before.size, 64 * 1024)); let length = 0, n
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    if (length !== buffer.length || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(resolveOutput(w, rel)))) throw new Error("冻结的系数表发生变化")
    const header = buffer.toString("utf8").split(/\r?\n/, 1)[0]!.replace(/^\uFEFF/, "").trim().split(",").map(v => v.trim().replace(/^"(.*)"$/, "$1").toLowerCase())
    return header.join(",") === "term,estimate,std_error,t,p,ci_low,ci_high"
  } finally { closeSync(fd) }
}

function threadIsManaged(w: WorkspacePaths, threadId: string): boolean {
  try {
    return isManagedThread(w, threadId)
  } catch {
    // 损坏或无效档位记录按 fail-closed 视为受管，不放行脚本重放通道。
    return true
  }
}

function collectScriptTrackedOutputs(frozenWorkspace: WorkspacePaths, requested: string[]): { resultPaths: string[]; flowPaths: string[] } {
  const resultPaths: string[] = []
  const flowPaths: string[] = []
  for (const rel of requested) {
    let parsed: any = null
    try {
      const full = resolveOutput(frozenWorkspace, rel)
      if (statSync(full).size <= 2 * 1024 * 1024) parsed = JSON.parse(readFileSync(full, "utf8"))
    } catch {}
    if (parsed && summarize(parsed)) resultPaths.push(rel)
    if (parsed?.schema === "sample_flow" || path.basename(rel) === "sample_flow.json") flowPaths.push(rel)
  }
  return { resultPaths, flowPaths }
}

function assertResultMathSanity(w: WorkspacePaths, rel: string, sampleFlow?: SampleFlow) {
  let doc: any
  try {
    const full = resolveOutput(w, rel)
    if (statSync(full).size > 2 * 1024 * 1024) return
    doc = JSON.parse(readFileSync(full, "utf8"))
  } catch {
    throw new Error(`主结果文件 ${rel} 不是有效的 UTF-8 有限 JSON。`)
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`主结果文件 ${rel} 必须是 JSON 对象。`)
  if (doc.converged === false) throw new Error(`主结果 ${rel} 优化器未收敛 (converged=False)，不能正式交付。`)
  const coefs = doc.coefficients
  if (!coefs || !Array.isArray(coefs.names) || !Array.isArray(coefs.estimate) || coefs.names.length === 0) {
    throw new Error(`主结果 ${rel} 缺少有效系数数组。`)
  }
  const k = coefs.names.length
  if (coefs.estimate.length !== k) throw new Error(`主结果 ${rel} 系数向量长度不一致。`)
  const nobs = doc.nobs
  if (typeof nobs !== "number" || !Number.isSafeInteger(nobs) || nobs <= 0) {
    throw new Error(`主结果 ${rel} 样本量 nobs 无效。`)
  }
  if (sampleFlow && nobs > sampleFlow.finalRows) {
    throw new Error(`主结果样本量(${nobs})超过 SampleFlow 最终保留行数(${sampleFlow.finalRows})。`)
  }
  if (Array.isArray(doc.sample?.mask)) {
    const mask: unknown[] = doc.sample.mask
    if (mask.some(v => typeof v !== "boolean")) throw new Error(`主结果 ${rel} sample.mask 必须为布尔数组。`)
    const sum = mask.filter(Boolean).length
    if (sum !== nobs) throw new Error(`主结果 ${rel} sample.mask 计数(${sum})与 nobs(${nobs}) 不一致。`)
  }
  const rawMode = doc.inference_mode
  if (rawMode !== undefined && rawMode !== null && rawMode !== "inferential" && rawMode !== "deterministic") {
    throw new Error(`主结果 ${rel} 的 inference_mode 必须是 inferential 或 deterministic。`)
  }
  const isDet = rawMode === "deterministic"
  if (isDet && !isDeterministicMethod(doc.model_class, doc.method)) {
    throw new Error(`主结果 ${rel} 声明了 inference_mode=deterministic，但方法/模型类不符合非抽样确定性指标规范，禁止绕过标准误校验。`)
  }
  let sePresentCount = 0
  let positiveSeCount = 0
  let validCiCount = 0
  for (let i = 0; i < k; i++) {
    const est = coefs.estimate[i]
    if (typeof est !== "number" || !Number.isFinite(est)) throw new Error(`主结果 ${rel} 包含非有限估计值。`)
    const se = Array.isArray(coefs.std_error) ? coefs.std_error[i] : undefined
    let rowHasValidSe = false
    if (se !== undefined && se !== null) {
      sePresentCount++
      if (typeof se !== "number" || !Number.isFinite(se) || se < 0) throw new Error(`主结果 ${rel} 标准误必须为非负有限数。`)
      if (se === 0) {
        if (est !== 0) throw new Error(`主结果 ${rel} 非零系数的标准误必须严格大于 0 且有限。`)
        rowHasValidSe = true
      } else {
        positiveSeCount++
        rowHasValidSe = true
      }
    }
    const pv = Array.isArray(coefs.p) ? coefs.p[i] : undefined
    if (pv !== undefined && pv !== null) {
      if (typeof pv !== "number" || !Number.isFinite(pv) || pv < 0 || pv > 1) throw new Error(`主结果 ${rel} p 值超出 [0, 1] 范围。`)
    }
    const lo = Array.isArray(coefs.ci_low) ? coefs.ci_low[i] : undefined
    const hi = Array.isArray(coefs.ci_high) ? coefs.ci_high[i] : undefined
    let rowHasValidCi = false
    if (lo !== undefined && lo !== null && hi !== undefined && hi !== null) {
      if (typeof lo !== "number" || typeof hi !== "number" || !Number.isFinite(lo) || !Number.isFinite(hi) || lo > est || est > hi) {
        throw new Error(`主结果 ${rel} 置信区间 [${lo}, ${hi}] 未包含点估计 ${est}。`)
      }
      if (lo < hi || (est === 0 && lo === 0 && hi === 0)) {
        validCiCount++
        rowHasValidCi = true
      }
    }
    if (doc.structured === true && !isDet && !rowHasValidSe && !rowHasValidCi) {
      throw new Error(`主结果 ${rel} 缺少有效标准误（std_error > 0）或有限置信区间，不能正式交付。`)
    }
  }
  if (sePresentCount > 0 && positiveSeCount === 0) {
    throw new Error(`主结果 ${rel} 全部系数标准误均为 0，不能作为有效估计结果正式交付。`)
  }
  if (doc.structured === true && !isDet && positiveSeCount === 0 && validCiCount === 0) {
    throw new Error(`主结果 ${rel} 缺少有效标准误（std_error > 0）或有限置信区间，不能正式交付。`)
  }
}

const execFileAsync = promisify(execFile)
const SCRIPT_AUDIT_CACHE_MAX = 256
const scriptAuditPassCache = new Map<string, true>()

function computeScriptAuditKey(entryPath: string, supportPaths: string[]): string {
  const h = createHash("sha256")
  h.update("entry\0")
  h.update(readFileSync(entryPath))
  for (const sup of [...supportPaths].sort()) {
    h.update("\0support\0")
    h.update(path.basename(sup))
    h.update("\0")
    h.update(readFileSync(sup))
  }
  return h.digest("hex")
}

type MergedAuditAndScanResult = {
  audit: { ok: boolean; violations: Array<{ message?: string }> }
  statspai: { calls: StatspaiCallEntry[]; dynamic: StatspaiDynamicEntry[] }
}
const mergedAuditScanCache = new Map<string, MergedAuditAndScanResult>()

async function runAuditAndScanMerged(entryPath: string, supportPaths: string[], cacheKey: string): Promise<MergedAuditAndScanResult | null> {
  const hit = mergedAuditScanCache.get(cacheKey)
  if (hit) return hit
  // 1. 优先复用 POSIX 常驻只读 Python 池
  const pooled = await getSharedReadonlyPythonPool().call({
    op: "audit_and_scan",
    args: { entrypoint: entryPath, support: supportPaths },
    timeoutMs: 15_000,
  })
  if (pooled?.ok && pooled.result && typeof pooled.result === "object") {
    const r = pooled.result as any
    if (r.audit && typeof r.audit.ok === "boolean" && r.statspai) {
      const result: MergedAuditAndScanResult = {
        audit: { ok: r.audit.ok, violations: Array.isArray(r.audit.violations) ? r.audit.violations : [] },
        statspai: {
          calls: Array.isArray(r.statspai.calls) ? r.statspai.calls : [],
          dynamic: Array.isArray(r.statspai.dynamic) ? r.statspai.dynamic : [],
        },
      }
      if (mergedAuditScanCache.size >= SCRIPT_AUDIT_CACHE_MAX) {
        const oldest = mergedAuditScanCache.keys().next().value
        if (oldest !== undefined) mergedAuditScanCache.delete(oldest)
      }
      mergedAuditScanCache.set(cacheKey, result)
      return result
    }
  }
  // 2. 单次合并 CLI audit-and-scan（单次 ast.parse 同时返回审计与 statspai 扫描结果）
  const cmd = ["-P", "-m", "killstata_econometrics_engine.credibility_checks", "audit-and-scan", "--entrypoint", entryPath]
  for (const supPath of supportPaths) cmd.push("--support", supPath)
  try {
    const res = await execFileAsync(paths.python, cmd, {
      env: sanitizedPythonEnv(),
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    const parsed = JSON.parse(res.stdout) as any
    if (parsed?.audit && typeof parsed.audit.ok === "boolean" && parsed?.statspai) {
      const result: MergedAuditAndScanResult = {
        audit: { ok: parsed.audit.ok, violations: Array.isArray(parsed.audit.violations) ? parsed.audit.violations : [] },
        statspai: {
          calls: Array.isArray(parsed.statspai.calls) ? parsed.statspai.calls : [],
          dynamic: Array.isArray(parsed.statspai.dynamic) ? parsed.statspai.dynamic : [],
        },
      }
      if (mergedAuditScanCache.size >= SCRIPT_AUDIT_CACHE_MAX) {
        const oldest = mergedAuditScanCache.keys().next().value
        if (oldest !== undefined) mergedAuditScanCache.delete(oldest)
      }
      mergedAuditScanCache.set(cacheKey, result)
      return result
    }
  } catch {
    // 兼容旧引擎：回退到独立 audit-script / statspai-calls 子命令
  }
  return null
}

export async function auditScriptStatic(w: WorkspacePaths, plan: NonNullable<ReturnType<typeof planReproduction>>) {
  const entryPath = resolveOutput(w, plan.entry)
  const supportPaths = plan.support.map(sup => resolveOutput(w, sup))
  const cacheKey = computeScriptAuditKey(entryPath, supportPaths)
  if (scriptAuditPassCache.has(cacheKey)) return
  const merged = await runAuditAndScanMerged(entryPath, supportPaths, cacheKey)
  if (merged) {
    if (!merged.audit.ok) {
      const msgs = merged.audit.violations.map((v) => String(v?.message ?? "")).filter(Boolean)
      throw new Error(msgs.join(" ") || "入口脚本未通过静态物理硬红线审计（禁止全局吞警告或手敲常量结果）。")
    }
    if (scriptAuditPassCache.size >= SCRIPT_AUDIT_CACHE_MAX) {
      const oldest = scriptAuditPassCache.keys().next().value
      if (oldest !== undefined) scriptAuditPassCache.delete(oldest)
    }
    scriptAuditPassCache.set(cacheKey, true)
    return
  }
  const cmd = [paths.python, "-P", "-m", "killstata_econometrics_engine.credibility_checks", "audit-script", "--entrypoint", entryPath]
  for (const supPath of supportPaths) {
    cmd.push("--support", supPath)
  }
  let stdout: string
  try {
    const res = await execFileAsync(paths.python, cmd.slice(1), {
      env: sanitizedPythonEnv(),
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    stdout = res.stdout
  } catch (err: any) {
    throw new Error(`入口脚本静态审计失败：${err?.message ?? "未知错误"}`)
  }
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error("入口脚本静态审计返回格式无效。")
  }
  if (!parsed?.ok) {
    const msgs = Array.isArray(parsed?.violations) ? parsed.violations.map((v: any) => String(v?.message ?? "")).filter(Boolean) : []
    throw new Error(msgs.join(" ") || "入口脚本未通过静态物理硬红线审计（禁止全局吞警告或手敲常量结果）。")
  }
  if (scriptAuditPassCache.size >= SCRIPT_AUDIT_CACHE_MAX) {
    const oldest = scriptAuditPassCache.keys().next().value
    if (oldest !== undefined) scriptAuditPassCache.delete(oldest)
  }
  scriptAuditPassCache.set(cacheKey, true)
}

export async function scanStatspaiCalls(w: WorkspacePaths, plan: NonNullable<ReturnType<typeof planReproduction>>): Promise<{ calls: StatspaiCallEntry[]; dynamic: StatspaiDynamicEntry[]; scriptSha256: string }> {
  const entryPath = resolveOutput(w, plan.entry)
  const supportPaths = plan.support.map(sup => resolveOutput(w, sup))
  const scriptSha256 = computeScriptAuditKey(entryPath, supportPaths)
  const merged = await runAuditAndScanMerged(entryPath, supportPaths, scriptSha256)
  if (merged) {
    return { calls: merged.statspai.calls, dynamic: merged.statspai.dynamic, scriptSha256 }
  }
  const cmd = [paths.python, "-P", "-m", "killstata_econometrics_engine.credibility_checks", "statspai-calls", "--entrypoint", entryPath]
  for (const supPath of supportPaths) {
    cmd.push("--support", supPath)
  }
  let stdout: string
  try {
    const res = await execFileAsync(paths.python, cmd.slice(1), {
      env: sanitizedPythonEnv(),
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    stdout = res.stdout
  } catch (err: any) {
    throw new Error(`StatsPAI 调用静态扫描失败：${err?.message ?? "未知错误"}`)
  }
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error("StatsPAI 调用静态扫描返回格式无效。")
  }
  const calls: StatspaiCallEntry[] = Array.isArray(parsed?.calls) ? parsed.calls : []
  const dynamic: StatspaiDynamicEntry[] = Array.isArray(parsed?.dynamic) ? parsed.dynamic : []
  return { calls, dynamic, scriptSha256 }
}

export function extractStatspaiViolationNotes(w: WorkspacePaths, mainResultRel?: string): string[] {
  if (!mainResultRel) return []
  try {
    const full = resolveOutput(w, mainResultRel)
    if (statSync(full).size > 2 * 1024 * 1024) return []
    const doc = JSON.parse(readFileSync(full, "utf8"))
    const violations = doc?.extra?.statspai?.violations
    return translateStatspaiViolations(violations)
  } catch {
    return []
  }
}

export async function inspectFreeStatspai(
  w: WorkspacePaths,
  plan: NonNullable<ReturnType<typeof planReproduction>>,
  mainResultRel?: string,
): Promise<StatspaiClassification & { scriptSha256: string; notes: string[] }> {
  const { calls, dynamic, scriptSha256 } = await scanStatspaiCalls(w, plan)
  const classified = classifyStatspaiCalls(calls, dynamic)
  const violationNotes = extractStatspaiViolationNotes(w, mainResultRel)
  const caveatNotes = buildStatspaiCaveatNotes(classified.functions)
  const notes = [...new Set([...violationNotes, ...caveatNotes])].slice(0, 20)
  return { ...classified, scriptSha256, notes }
}

export function inspectFreeSampleDrop(w: WorkspacePaths, files: string[], mainResult?: string): {
  needsConfirm: boolean
  flowSha256: string
  startRows: number
  finalRows: number
  dropRatio: number
} | null {
  let mainNobs: number | null = null
  if (typeof mainResult === "string" && mainResult) {
    try {
      const full = resolveOutput(w, mainResult)
      if (statSync(full).size <= 2 * 1024 * 1024) {
        const doc = JSON.parse(readFileSync(full, "utf8"))
        const s = summarize(doc)
        if (s && typeof s.nobs === "number" && Number.isSafeInteger(s.nobs) && s.nobs >= 0) {
          mainNobs = s.nobs
        }
      }
    } catch {}
  } else {
    const candidateNobs: number[] = []
    for (const rel of files) {
      if (!/\.json$/i.test(rel)) continue
      try {
        const full = resolveOutput(w, rel)
        if (statSync(full).size > 2 * 1024 * 1024) continue
        const doc = JSON.parse(readFileSync(full, "utf8"))
        const s = summarize(doc)
        if (s && typeof s.nobs === "number" && Number.isSafeInteger(s.nobs) && s.nobs >= 0) {
          candidateNobs.push(s.nobs)
        }
      } catch {}
    }
    if (candidateNobs.length > 0) {
      mainNobs = Math.min(...candidateNobs)
    }
  }
  let worst: {
    needsConfirm: boolean
    flowSha256: string
    startRows: number
    finalRows: number
    dropRatio: number
  } | null = null
  for (const rel of files) {
    if (!/\.json$/i.test(rel)) continue
    try {
      const full = resolveOutput(w, rel)
      if (statSync(full).size > 2 * 1024 * 1024) continue
      const raw = readFileSync(full)
      const doc = JSON.parse(raw.toString("utf8"))
      if (doc?.schema === "sample_flow" && typeof doc.startRows === "number" && typeof doc.finalRows === "number" && doc.startRows > 0) {
        const effectiveFinal = mainNobs !== null ? Math.min(doc.finalRows, mainNobs) : doc.finalRows
        const dropRatio = (doc.startRows - effectiveFinal) / doc.startRows
        if (!worst || dropRatio >= worst.dropRatio) {
          worst = {
            needsConfirm: dropRatio > 0.30,
            flowSha256: createHash("sha256").update(raw).digest("hex"),
            startRows: doc.startRows,
            finalRows: effectiveFinal,
            dropRatio,
          }
        }
      }
    } catch {}
  }
  return worst
}

export async function precheckFreeDelivery(w: WorkspacePaths, threadId: string, args: any): Promise<{ ok: boolean; mainResult?: string; plan?: NonNullable<ReturnType<typeof planReproduction>> }> {
  const title = String(args?.title ?? "").trim()
  const summary = String(args?.summary ?? "").trim()
  if (!title || !summary || !Array.isArray(args?.files) || !args.files.length) return { ok: false }
  const requested = [...new Set<string>(args.files.map(String))]
  if (args.mainResult !== undefined) {
    try { resolveOutput(w, args.mainResult) } catch { return { ok: false } }
  }
  let plan: ReturnType<typeof planReproduction>
  try { plan = planReproduction(w, args, requested) } catch { return { ok: false } }
  if (!plan?.entry) return { ok: false }
  const isManagedSpecOrResult = threadIsManaged(w, threadId) || args?.runId !== undefined || Boolean(currentMainSpec(w, threadId)?.executionBinding)
  if (isManagedSpecOrResult) return { ok: false }
  const forceEstimation = ["method", "mainResult", "runId"].some(key => Object.hasOwn(args, key) && args[key] !== undefined) || requested.some(rel => { try { return coefficientCSV(w, rel) } catch { return false } })
  const { ledger, problems } = assessDelivery(w, threadId, { title, summary, method: args?.method }, requested, {
    forceEstimation,
    ...(args.mainResult !== undefined ? { mainResult: args.mainResult } : {}),
  })
  if (!ledger.estimation || problems.length > 0) return { ok: false }
  const checkOk = (name: string) => ledger.checks.some(c => c.name === name && c.ok)
  if (!checkOk("main_spec_confirmed") || !checkOk("sample_flow") || !checkOk("method_declared")) return { ok: false }
  try {
    await auditScriptStatic(w, plan)
    if (ledger.mainResult) assertResultMathSanity(w, ledger.mainResult, ledger.sampleFlow)
  } catch {
    return { ok: false }
  }
  return { ok: true, plan, ...(ledger.mainResult ? { mainResult: ledger.mainResult } : {}) }
}

export function writeDeliveryManifestAtomic(w: WorkspacePaths, delivery: Delivery) {
  const dir = path.join(w.deliveries, delivery.id)
  const manifestPath = path.join(dir, "manifest.json")
  const indexPath = path.join(w.deliveries, `${delivery.id}.json`)
  const payload = JSON.stringify(delivery, null, 2)
  const tmpManifest = path.join(dir, `.manifest-${randomUUID()}.tmp`)
  const tmpIndex = path.join(w.deliveries, `.${delivery.id}-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmpManifest, payload, { mode: 0o600 })
    renameSync(tmpManifest, manifestPath)
    linkSync(manifestPath, tmpIndex)
    renameSync(tmpIndex, indexPath)
  } catch (err) {
    try { if (existsSync(tmpManifest)) unlinkSync(tmpManifest) } catch {}
    try { if (existsSync(tmpIndex)) unlinkSync(tmpIndex) } catch {}
    throw err
  }
}

export type SampleDropConfirmation = boolean | { flowSha256: string; finalRows: number }
export type StatspaiUnverifiedConfirmation = boolean | { scriptSha256: string }

export async function createDelivery(w: WorkspacePaths, threadId: string, args: any, exec?: Exec, isCurrent?: () => boolean, options?: { sampleDropConfirmed?: SampleDropConfirmation; statspaiUnverifiedConfirmed?: StatspaiUnverifiedConfirmation }): Promise<Delivery> {
  const checkScope = () => { if (isCurrent && isCurrent() !== true) throw new Error("交付已取消或原回合作用域已结束，未发布清单。") }
  checkScope()

  const title = String(args?.title ?? "").trim(); const summary = String(args?.summary ?? "").trim()
  if (!title || !summary) throw new Error("title 和 summary 不能为空")
  if (!Array.isArray(args?.files) || !args.files.length) throw new Error("files 至少包含一个文件")
  const requested = [...new Set<string>(args.files.map(String))]
  if (args.runId !== undefined && (typeof args.runId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(args.runId))) throw new Error("runId必须是合法UUID")
  if (args.mainResult !== undefined) {
    const rel = args.mainResult
    if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || /[\\:\x00-\x1f\x7f]/.test(rel) || rel.split("/").some((s: string) => !s || s === "." || s === "..") || !requested.includes(rel)) throw new Error("mainResult必须是files中规范的主结果相对路径")
    resolveOutput(w, rel)
  }
  const plan = planReproduction(w, args, requested)
  // 入口脚本与依赖也属于交付内容
  const all = [...new Set([...requested, ...(plan ? [plan.entry, ...plan.support] : [])])]
  const id = randomUUID(), directory = path.join(w.deliveries, id), snap = path.join(directory, "files")
  const files: DeliveryFile[] = []; const hashes = new Map<string, string>()
  mkdirSync(w.deliveries, { recursive: true }); mkdirSync(directory) // 只清理本次独占创建的目录
  try {
    for (const rel of all) {
      const frozen = copyOutputSnapshot(w, rel, path.join(snap, rel)); hashes.set(rel, frozen.sha256)
      files.push({ path: rel, ...frozen, role: plan?.code.has(rel) ? "code" : "result" })
    }
    // 只替换输出视图；用户账本与原始输入仍属于原工作区。
    checkScope()
    const frozenWorkspace = { ...w, outputs: snap }
    const hasManagedResults = hasManagedEstimationResults(snap, requested)
    const isManagedSpecOrResult = threadIsManaged(w, threadId)
      || args?.runId !== undefined
      || Boolean(currentMainSpec(w, threadId)?.executionBinding)
    const scriptChannel = !isManagedSpecOrResult && Boolean(plan?.entry)
    const forceEstimation = hasManagedResults || ["method", "mainResult", "runId"].some(key => Object.hasOwn(args, key) && args[key] !== undefined) || requested.some(rel => coefficientCSV(frozenWorkspace, rel))
    const selection = { ...(args.runId !== undefined ? { runId: args.runId } : {}), ...(args.mainResult !== undefined ? { mainResult: args.mainResult } : {}) }
    const { ledger, problems } = assessDelivery(frozenWorkspace, threadId, { title, summary, method: args?.method }, requested, {
      forceEstimation,
      ...(args.mainResult !== undefined ? { mainResult: args.mainResult } : {}),
      ...(options?.sampleDropConfirmed !== undefined ? { sampleDropConfirmed: Boolean(options.sampleDropConfirmed) } : {}),
      ...(scriptChannel ? {} : { resolveManaged: () => assessManagedDelivery(w, snap, threadId, requested, selection) }),
    })
    checkScope()
    if (problems.length) throw new Error(problems.join(" "))
    if (scriptChannel && ledger.estimation) {
      const checkOk = (name: string) => ledger.checks.some(c => c.name === name && c.ok)
      if (!checkOk("main_spec_confirmed") || !checkOk("sample_flow") || !checkOk("method_declared")) {
        throw new Error("标准模式估计结果交付未满足主规格、样本流转或方法声明检查，未发布交付。")
      }
      const dropCheck = inspectFreeSampleDrop(frozenWorkspace, requested, ledger.mainResult ?? (typeof args.mainResult === "string" ? args.mainResult : undefined))
      const effectiveSampleFinal = dropCheck ? dropCheck.finalRows : (ledger.sampleFlow ? ledger.sampleFlow.finalRows : null)
      const needsDropConfirm = Boolean(dropCheck?.needsConfirm || (ledger.sampleFlow && ledger.sampleFlow.startRows > 0 && effectiveSampleFinal !== null && (ledger.sampleFlow.startRows - effectiveSampleFinal) / ledger.sampleFlow.startRows > 0.30))
      if (needsDropConfirm) {
        const confirm = options?.sampleDropConfirmed
        if (!confirm) {
          throw new Error("清洗/筛选后样本流失超过 30%，须先经用户确认后方可正式交付。")
        }
        if (typeof confirm === "object") {
          if (!dropCheck || dropCheck.flowSha256 !== confirm.flowSha256 || dropCheck.finalRows !== confirm.finalRows) {
            throw new Error("样本流转表 sample_flow.json 在确认后发生变化，请重新确认大比例删样后再交付。")
          }
        }
      }
      if (plan) {
        await auditScriptStatic(frozenWorkspace, plan)
      }
      if (ledger.mainResult) {
        assertResultMathSanity(frozenWorkspace, ledger.mainResult, ledger.sampleFlow)
      }
      if (!exec) {
        throw new Error("标准模式估计结果交付必须经干净目录重跑校验，当前环境无法执行复现，未发布交付。")
      }
    }
    let statspaiInfo: Delivery["statspai"] | undefined
    if (scriptChannel && ledger.estimation && plan) {
      const spCheck = await inspectFreeStatspai(frozenWorkspace, plan, ledger.mainResult ?? (typeof args.mainResult === "string" ? args.mainResult : undefined))
      let unverifiedConfirmed = false
      if (spCheck.maxTier === 3) {
        const confirm = options?.statspaiUnverifiedConfirmed
        if (!confirm) {
          throw new Error(`本次结果用到了暂无与 Stata/R 对数记录的方法（${spCheck.unverified.join("、") || "动态调用"}），须先经用户确认后方可正式交付。`)
        }
        if (typeof confirm === "object" && confirm.scriptSha256 !== spCheck.scriptSha256) {
          throw new Error("入口脚本在确认后发生变化，请重新确认后再交付。")
        }
        unverifiedConfirmed = true
        ledger.checks.push({
          name: "statspai_unverified_confirmed",
          ok: true,
          note: `用户已确认使用暂无与 Stata/R 对数记录的方法：${spCheck.unverified.join("、") || "动态调用"}`,
        })
      }
      if (spCheck.maxTier > 0 || spCheck.functions.length > 0 || spCheck.notes.length > 0) {
        statspaiInfo = {
          maxTier: spCheck.maxTier,
          functions: spCheck.functions,
          ...(unverifiedConfirmed ? { unverifiedConfirmed: true } : {}),
          ...(spCheck.notes.length ? { notes: spCheck.notes } : {}),
        }
      }
    }
    if (ledger.managed?.runId) {
      const preReceipt = readCompletedManagedRun(w, ledger.managed.runId)
      if (!preReceipt || currentMainSpec(w, threadId)?.id !== preReceipt.specId) throw new Error("当前用户主规格或私有完成来源已变化，未发布交付。")
      for (const artifact of preReceipt.artifacts) {
        const frozen = files.find(file => file.path === artifact.path)
        if (frozen && (frozen.sha256 !== artifact.sha256 || frozen.size !== artifact.bytes)) throw new Error(`受管产物 ${artifact.path} 与私有完成回执的字节不一致，未发布交付。`)
      }
      const canonical = new Set<string>([...(ledger.mainResult ? [ledger.mainResult] : []), ...preReceipt.artifacts.map(artifact => artifact.path)])
      const excluded = files.filter(file => !canonical.has(file.path))
      if (excluded.length) {
        const excludedSet = new Set(excluded.map(file => file.path))
        const kept = files.filter(file => canonical.has(file.path))
        files.length = 0; files.push(...kept)
        for (const diag of ledger.method?.diagnostics ?? []) {
          if (diag.file && excludedSet.has(diag.file)) {
            diag.present = false
            diag.note = "未纳入受管交付（原过程文件已保留在 outputs/）"
          }
        }
        const snapRoot = realpathSync(snap)
        for (const file of excluded) {
          const target = path.resolve(snapRoot, file.path)
          if (!target.startsWith(snapRoot + path.sep)) throw new Error("受管交付过滤路径越界。")
          safeRmSync(target, { force: true })
          let dir = path.dirname(target)
          while (dir !== snapRoot && dir.startsWith(snapRoot + path.sep)) {
            try { if (readdirSync(dir).length === 0) safeRmSync(dir, { recursive: true, force: true }); else break } catch { break }
            dir = path.dirname(dir)
          }
        }
      }
    }
    let reproduction: Reproduction
    if (ledger.managed?.runId && exec) {
      reproduction = await reproduceManaged(w, id, ledger.managed.runId, files, exec, isCurrent)
      checkScope()
      if (reproduction.status === "failed" || reproduction.status === "mismatch" || !reproduction.files.some(file => file.path === ledger.mainResult && file.result === "match")) throw new Error("固定主结果复现未通过，未发布正式交付。" + reproduction.reason)
    }
    else if (ledger.managed) reproduction = { status: "not_requested", reason: "当前程序调用未提供执行器，没有进行受管重放。", files: [], note: NOTE }
    else if (!plan) reproduction = { status: "not_requested", reason: "没有提供入口脚本，未做复现检查", files: [], note: NOTE }
    else if (!exec) reproduction = { status: "not_requested", reason: "当前环境无法执行复现", entrypoint: plan.entry, files: [], note: NOTE }
    else reproduction = await reproduce(frozenWorkspace, id, plan, hashes, exec)
    checkScope()
    if (scriptChannel && ledger.estimation) {
      if (reproduction.status !== "reproduced") {
        throw new Error("标准模式估计结果交付未通过干净目录重跑复现校验，未发布正式交付。" + reproduction.reason)
      }
      const matched = new Set(reproduction.files.filter(f => f.result === "match").map(f => f.path))
      const { resultPaths, flowPaths } = collectScriptTrackedOutputs(frozenWorkspace, requested)
      if (ledger.mainResult && !resultPaths.includes(ledger.mainResult)) resultPaths.push(ledger.mainResult)
      const requiredMatch = [...new Set([...resultPaths, ...flowPaths])]
      if (!resultPaths.length || !flowPaths.length) {
        throw new Error("标准模式估计结果交付缺少可校验的估计结果 JSON 或 sample_flow.json，未发布正式交付。")
      }
      const missingMatch = requiredMatch.filter(rel => !matched.has(rel))
      if (missingMatch.length) {
        throw new Error(`标准模式估计结果交付中以下关键产物未在干净目录重跑逐字节一致：${missingMatch.join("、")}，未发布正式交付。`)
      }
    }
    // 验证与诊断文件必须出自复现重跑：不满足就拒绝，并清掉刚冻结的目录。
    const recompute = applyRecompute(ledger, reproduction)
    if (recompute.length) throw new Error(recompute.join(" "))
    ledger.evidence = buildEvidence(ledger, reproduction)
    let inputs: Delivery["inputs"], environment: Delivery["environment"]
    if (ledger.managed) {
      const receipt = ledger.managed.runId && readCompletedManagedRun(w, ledger.managed.runId)
      if (!receipt || currentMainSpec(w, threadId)?.id !== receipt.specId) throw new Error("当前用户主规格或私有完成来源已变化，未发布交付。")
      for (const artifact of receipt.artifacts) {
        const frozen = files.find(file => file.path === artifact.path)
        if (frozen && (frozen.sha256 !== artifact.sha256 || frozen.size !== artifact.bytes)) throw new Error(`受管产物 ${artifact.path} 与私有完成回执的字节不一致，未发布交付。`)
      }
      inputs = receipt.prepared.inputs.flatMap(input => [{ path: input.inputName, size: input.bytes, sha256: input.sha256 }, ...(input.confirmation ? [{ path: `.ks-meta/${input.inputName}.read.json`, size: input.confirmation.bytes, sha256: input.confirmation.sha256 }] : [])]).sort((a, b) => a.path.localeCompare(b.path))
      const arF = receipt.spec.execution?.model.engine === "killstata.ar_f@1"
      const actual = arF ? receipt.observations.environment : receipt.resultRecord.environment, binding = receipt.executionBinding
      environment = { python: actual.python, numpy: actual.numpy, pandas: actual.pandas, scipy: actual.scipy,
        ...(arF ? { ar_f: "killstata.ar_f@1" } : { pyfixest: receipt.observations.fit.library_version }),
        codeSHA256: receipt.code.digest, executionSHA256: receipt.executionSHA256, productDigest: binding.productDigest, contextDigest: binding.contextDigest,
        baseInstructionsSHA256: binding.baseInstructionsSHA256, developerInstructionsSHA256: binding.developerInstructionsSHA256, conventionsSHA256: binding.conventionsSHA256,
        mode: receipt.mode, modeDeveloperInstructionsSHA256: receipt.modeDeveloperInstructionsSHA256 }
    } else {
      const codePaths = plan ? [plan.entry, ...plan.support].map((rel) => path.join(snap, rel)) : []
      const workdirFiles = collectReferencedWorkdirFiles(w, codePaths, ledger.sampleFlow?.name)
      inputs = await hashInputs(w, workdirFiles.length ? { workdirFiles } : undefined); checkScope(); environment = environmentInfo(w)
    }
    checkScope()
    const provenance = ledger.managed?.runId ? ("managed" as const) : (plan?.entry && reproduction.status === "reproduced" ? ("script_reproduced" as const) : undefined)
    const delivery: Delivery = { id, threadId, title: title.slice(0, 200), summary: summary.slice(0, 4000), createdAt: Date.now(), files, verification: "unverified",
      ...(statspaiInfo ? { statspai: statspaiInfo } : {}),
      ...(provenance ? { provenance } : {}),
      entrypoint: ledger.managed ? undefined : plan?.entry, reproduction, ledger, inputs, environment }
    const manifest = path.join(directory, "manifest.json")
    checkScope(); writeFileSync(manifest, JSON.stringify(delivery, null, 2), { flag: "wx" })
    checkScope(); linkSync(manifest, path.join(w.deliveries, id + ".json")) // 完成后独占发布，不覆盖旧清单
    return delivery
  } catch (e) { safeRmSync(directory, { recursive: true, force: true }); throw e }
}

export const deliveryById = (w: WorkspacePaths, id: string): Delivery | undefined => {
  if (!/^[0-9a-f-]{36}$/.test(id)) return undefined
  const f = path.join(w.deliveries, id + ".json"); return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Delivery) : undefined
}
/** 交付的冻结副本；路径与符号链接同样校验。 */
export function snapshotFile(w: WorkspacePaths, d: Delivery, rel: string) {
  if (!d.files.some((f) => f.path === rel)) throw new Error("交付里没有这个文件")
  const root = realpathSync(path.join(w.deliveries, d.id, "files")); const full = path.join(root, rel)
  if (!full.startsWith(root + path.sep) || lstatSync(full).isSymbolicLink() || !statSync(full).isFile()) throw new Error("文件无效")
  return full
}

export function listDeliveries(w: WorkspacePaths): Delivery[] {
  if (!existsSync(w.deliveries)) return []
  return readdirSync(w.deliveries).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(path.join(w.deliveries, f), "utf8")) as Delivery)
    .map((d) => ({ ...d, reproduction: d.reproduction ?? { status: "not_requested" as const, reason: "旧版交付，未做复现检查", files: [], note: NOTE }, inputs: d.inputs ?? [], environment: d.environment ?? {},
      files: d.files.map((f) => ({ ...f, role: f.role ?? "result" })) }))
    .sort((a, b) => b.createdAt - a.createdAt)
}
