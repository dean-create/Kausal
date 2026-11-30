// research_deliver 的后端校验：模型只能选择输出目录内的真实文件，清单由 Gateway 写入沙箱外。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync, writeSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { finalizeFileMode, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync, safeRmSync } from "./lib/file-safety"
import type { Delivery, DeliveryFile, Reproduction } from "../../../packages/contract/src"
import { NOTE, hashInputs, environmentInfo, planReproduction, reproduce, type Exec } from "./repro"
import { applyRecompute, assessDelivery, buildEvidence, currentMainSpec } from "./ledger"
import { assessManagedDelivery, hasManagedEstimationResults } from "./managed-delivery"
import { readCompletedManagedRun } from "./managed-run"
import { reproduceManaged } from "./managed-repro"
import { summarize } from "./results"
import { isManagedThread } from "./thread-profiles"
import type { WorkspacePaths } from "./workspaces"

const methodDeliverSchema = {
  type: "object", additionalProperties: false, required: ["kind", "implementation"], description: "估计结果的交付必须声明方法。kind：ols / panel_fe / did / staggered_did / event_study / iv / rdd / psm / other。implementation：library（用成熟库）或 handwritten（自己手写估计量，必须附 recovery 与 crosscheck 两份验证文件，否则拒绝交付）。diagnostics：该方法必做诊断（如 did 的 pretrend、iv 的 first_stage_f、rdd 的 density_test 与 bandwidth_sensitivity、psm 的 common_support 与 balance）逐项指向已交付的文件。",
  properties: { kind: { type: "string" }, implementation: { type: "string", enum: ["library", "handwritten"] }, library: { type: "string", description: "用到的库与函数，如 pyfixest.feols" },
    diagnostics: { type: "array", maxItems: 30, items: { type: "object", additionalProperties: false, required: ["name", "file"], properties: { name: { type: "string" }, file: { type: "string" } } } },
    validation: { type: "array", maxItems: 10, items: { type: "object", additionalProperties: false, required: ["kind", "file"], properties: { kind: { type: "string", enum: ["recovery", "crosscheck"] }, file: { type: "string" } } } } },
}

export const deliverToolSpec = {
  name: "research_deliver",
  description: "正式交付研究成果。files 是输出目录内的相对路径（报告、表图、结果数据、程序）。Core 会冻结这些文件并记录哈希。受管主结果使用已确认的固定输入和代码重放；附带的自由脚本不参与受管重放。其它交付可提供 entrypoint（从原始输入生成产物的 .py 相对路径）和 support，Core 会在干净目录重跑并比较。复现只说明程序可重跑，不代表结论已被核验。",
  inputSchema: { type: "object", additionalProperties: false, required: ["title", "summary", "files"],
    properties: { title: { type: "string" }, summary: { type: "string" }, files: { type: "array", minItems: 1, maxItems: 100, items: { type: "string" } },
      mainResult: { type: "string", description: "files中明确选择的主结果相对路径；仅定位，不授来源认证" }, runId: { type: "string", description: "已完成受管运行的UUID；仅定位，须与私有完成回执核对" },
      entrypoint: { type: "string", description: "输出目录内的 .py 入口脚本" }, support: { type: "array", maxItems: 50, items: { type: "string" } },
      method: methodDeliverSchema } },
}
export const freeDeliverToolSpec = {
  name: "research_deliver",
  description: "标准模式正式交付研究成果。提交估计结果必须先通过 research_spec 确认主规格卡，并同时提供 entrypoint（从原始输入 ../inputs/ 独立生成全部产物的 .py 相对路径）、sample_flow.json、mainResult 与 method；后端将在干净目录 100% 逐字节重跑 entrypoint 并校验全部估计结果 JSON 与 sample_flow.json 一致后才发布正式交付，不带 entrypoint 的裸估计 JSON 会被确定性拒收。非估计类资料（纯数据体检、描述统计等）可直接交付。复现只说明程序可重跑，不代表结论已被核验。",
  inputSchema: { type: "object", additionalProperties: false, required: ["title", "summary", "files"],
    properties: { title: { type: "string" }, summary: { type: "string" }, files: { type: "array", minItems: 1, maxItems: 100, items: { type: "string" } },
      mainResult: { type: "string", description: "files中明确选择的主结果相对路径；仅定位，不授来源认证" },
      entrypoint: { type: "string", description: "输出目录内的 .py 入口脚本（估计结果交付必填，后端将在干净目录逐字节重跑校验）" }, support: { type: "array", maxItems: 50, items: { type: "string" } },
      method: methodDeliverSchema } },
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
    output = openSync(destination, SAFE_WRITE_EXCL_FLAGS, mode)
    const buffer = Buffer.alloc(64 * 1024), hash = createHash("sha256"); let size = 0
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

export async function createDelivery(w: WorkspacePaths, threadId: string, args: any, exec?: Exec, isCurrent?: () => boolean): Promise<Delivery> {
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
      ...(scriptChannel ? {} : { resolveManaged: () => assessManagedDelivery(w, snap, threadId, requested, selection) }),
    })
    checkScope()
    if (problems.length) throw new Error(problems.join(" "))
    if (scriptChannel && ledger.estimation) {
      const checkOk = (name: string) => ledger.checks.some(c => c.name === name && c.ok)
      if (!checkOk("main_spec_confirmed") || !checkOk("sample_flow") || !checkOk("method_declared")) {
        throw new Error("标准模式估计结果交付未满足主规格、样本流转或方法声明检查，未发布交付。")
      }
      if (!exec) {
        throw new Error("标准模式估计结果交付必须经干净目录重跑校验，当前环境无法执行复现，未发布交付。")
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
    } else { inputs = await hashInputs(w); checkScope(); environment = environmentInfo(w) }
    checkScope()
    const provenance = ledger.managed?.runId ? ("managed" as const) : (plan?.entry && reproduction.status === "reproduced" ? ("script_reproduced" as const) : undefined)
    const delivery: Delivery = { id, threadId, title: title.slice(0, 200), summary: summary.slice(0, 4000), createdAt: Date.now(), files, verification: "unverified",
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
