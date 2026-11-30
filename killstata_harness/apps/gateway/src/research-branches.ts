// 分支创建操作收据；研究线程/循环仍由Native维护，事实复制不授执行权。
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ResearchBranchBasis, ResearchBranchCandidates, ResearchBranchHistory, ResearchBranchHistoryEntry, ResearchBranchOrigin, ResearchBranchPreview, ResearchBranchRecord, ResearchBranchRequest } from "../../../packages/contract/src/research-branch"
import { isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import { BranchSourceError, inspectBranchSource, readBranchCopy, readBranchOriginCopy } from "./branch-source"
import { BranchWorkspaceError, stageBranchWorkspace } from "./branch-workspace"
import { captureThreadInstructions } from "./codex-home"
import { readProductSnapshot } from "./execution-snapshot"
import { readThreadInstructions } from "./instruction-snapshots"
import { specCard } from "./ledger"
import { readCompletedManagedRun } from "./managed-run"
import { workspaceExists, workspacePaths, type WorkspacePaths } from "./workspaces"

type Code = "branch_invalid" | "branch_missing" | "branch_changed" | "branch_limit" | "branch_not_applicable" | "branch_failed" | "branch_running" | "branch_incomplete" | "branch_cancelled" | "branch_timeout" | "branch_cleanup_unknown"
export class ResearchBranchError extends Error {
  readonly status: number
  constructor(readonly code: Code) {
    super(({ branch_invalid: "研究分支请求无效。", branch_missing: "指定的研究分支或父运行不存在。", branch_changed: "所见基线、来源或创建动作已变化，请重新查看。", branch_limit: "研究分支超过固定复制限额。", branch_not_applicable: "父运行缺少创建分支所需的固定来源。", branch_failed: "研究分支创建失败，过程已保留。", branch_running: "这个创建动作正在进行。", branch_incomplete: "此前创建动作未完成，未自动重复创建。", branch_cancelled: "研究分支创建已取消，未发布。", branch_timeout: "研究分支创建超时，未发布。", branch_cleanup_unknown: "分支未发布，尚未确认新进程清理完成。" })[code])
    this.status = ({ branch_invalid: 400, branch_missing: 404, branch_changed: 409, branch_limit: 413, branch_not_applicable: 422, branch_failed: 503, branch_running: 409, branch_incomplete: 409, branch_cancelled: 409, branch_timeout: 504, branch_cleanup_unknown: 503 })[code]
  }
}
/** start返回前由工厂完成Core线程创建与命名持久化；close只关闭本动作的新线程进程。 */
export type BranchThreadHandle = { start(signal: AbortSignal): Promise<string>; close(): Promise<void> }
type Options = { signal?: AbortSignal; isCurrent?: () => boolean }
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, SHA = /^[a-f0-9]{64}$/, META = 2 * 1024 * 1024, DEADLINE = 300_000
const uuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v), digest = (v: unknown): v is string => typeof v === "string" && SHA.test(v)
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const object = (v: any): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const normalize = (v: any): any => Array.isArray(v) ? v.map(normalize) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, normalize(v[key])])) : v
const same = (a: unknown, b: unknown) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))
function need(v: unknown, code: Code = "branch_changed"): asserts v { if (!v) throw new ResearchBranchError(code) }
function fields(v: any, keys: string, code: Code = "branch_changed") { need(object(v) && same(Object.keys(v).sort(), keys.split(" ").sort()), code); return v }
const document = (v: unknown) => JSON.stringify(v) + "\n"
const stamp = (s: import("node:fs").Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function directories(directory: string) {
  let current = path.parse(directory).root; const ids: string[] = []
  for (const part of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    const stat = lstatSync(current); need(stat.isDirectory() && !stat.isSymbolicLink()); ids.push(current + "\0" + stat.dev + ":" + stat.ino)
  }
  return JSON.stringify(ids)
}
function optional(file: string) { try { return lstatSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e } }
function stable(file: string, mode: number | null = 0o600, singleLink = true) {
  const parents = directories(path.dirname(file)), before = lstatSync(file)
  need(isSecureFileStat(before, mode, { singleLink }))
  need(before.size >= 0 && before.size <= META, "branch_limit")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try {
    need(stamp(fstatSync(fd)) === stamp(before))
    const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)))
    return raw.subarray(0, length)
  } finally { closeSync(fd) }
}
function load(file: string): any {
  const raw = stable(file), value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
  need(document(value) === raw.toString("utf8")); return value
}
function ensure(directory: string) { directories(path.dirname(directory)); if (!optional(directory)) mkdirSync(directory, { mode: 0o700 }); directories(directory) }
function publish(file: string, value: unknown, committed?: () => void) {
  const body = document(value); need(Buffer.byteLength(body) <= META, "branch_limit")
  const identity = directories(path.dirname(file)), temporary = path.join(path.dirname(file), ".branch-" + randomUUID() + ".tmp")
  const fd = openSync(temporary, SAFE_WRITE_EXCL_FLAGS, 0o600)
  try { writeFileSync(fd, body); safeFchmodSync(fd, 0o600); fsyncSync(fd) } finally { closeSync(fd) }
  try { need(directories(path.dirname(file)) === identity); linkSync(temporary, file); committed?.() } finally { unlinkSync(temporary) }
}
function failure(error: unknown): ResearchBranchError {
  return error instanceof ResearchBranchError ? error : error instanceof BranchSourceError || error instanceof BranchWorkspaceError ? new ResearchBranchError(error.code) : new ResearchBranchError("branch_failed")
}
function request(raw: unknown): ResearchBranchRequest {
  const v = fields(raw, "clientActionId expectedResultSHA256 expectedBasisSHA256 name", "branch_invalid")
  need(uuid(v.clientActionId) && digest(v.expectedResultSHA256) && digest(v.expectedBasisSHA256)
    && typeof v.name === "string" && v.name.trim().length > 0 && v.name.length <= 80 && !/[\x00-\x1f\x7f]/.test(v.name) && Buffer.from(v.name).toString("utf8") === v.name, "branch_invalid")
  return { clientActionId: v.clientActionId, expectedResultSHA256: v.expectedResultSHA256, expectedBasisSHA256: v.expectedBasisSHA256, name: v.name.trim() }
}
function scope(w: WorkspacePaths, threadId: string, runId: string) {
  need(uuid(path.basename(w.root)) && uuid(threadId) && uuid(runId), "branch_invalid")
  need(same(w, workspacePaths(path.basename(w.root))), "branch_invalid"); directories(w.codexHome)
}
function record(raw: any): ResearchBranchRecord {
  const v = fields(raw, "schema version branchId clientActionId createdAt source child basisSHA256 copySHA256 templateEquivalent creationGrantsExecution")
  need(v.schema === "killstata_research_branch" && v.version === 1 && uuid(v.branchId) && uuid(v.clientActionId) && Number.isSafeInteger(v.createdAt) && v.createdAt >= 0
    && digest(v.basisSHA256) && digest(v.copySHA256) && typeof v.templateEquivalent === "boolean" && v.creationGrantsExecution === false)
  const origin = fields(v.source, "workspaceId threadId turnId runId specId specRevision resultSHA256"), child = fields(v.child, "workspace threadId"), info = fields(child.workspace, "id name createdAt")
  need(uuid(origin.workspaceId) && uuid(origin.threadId) && uuid(origin.runId) && /^[a-f0-9]{16}$/.test(origin.specId) && origin.specRevision === 1 && digest(origin.resultSHA256)
    && typeof origin.turnId === "string" && !!origin.turnId && Buffer.byteLength(origin.turnId) <= 128 && !/[\x00-\x1f\x7f]/.test(origin.turnId)
    && uuid(child.threadId) && uuid(info.id) && info.id !== origin.workspaceId && typeof info.name === "string" && info.name.length <= 80 && Number.isSafeInteger(info.createdAt) && info.createdAt >= 0)
  return v as ResearchBranchRecord
}
function copyBudget(w: WorkspacePaths, basis: ResearchBranchPreview["basis"]) {
  const product = readProductSnapshot(path.join(w.codexHome, "harness-product")); need(product)
  const originals = [...new Map(basis.inputs.map(input => [input.inputName, input])).values()]
  const a1Bytes = Object.values(product.files).reduce((sum, file) => sum + file.bytes, 0)
    + lstatSync(path.join(product.directory, "manifest.json")).size + stable(path.join(w.codexHome, "harness-context.json")).length + stable(path.join(w.root, "conventions.md")).length
  const inputFiles = originals.flatMap(input => input.confirmation ? [input, input.confirmation] : [input])
  // copy descriptor最多2MiB，创建收据预留64KiB；先拒绝超限，不复制完才发现A1成本漏算。
  const bytes = a1Bytes + [...basis.sourceFiles, ...inputFiles, ...basis.code.files, ...basis.artifacts].reduce((sum, file) => sum + file.bytes, 0)
    + 2 * Buffer.byteLength(document(basis)) + META + 64 * 1024
  const files = Object.keys(product.files).length + 3 + basis.sourceFiles.length + inputFiles.length + basis.code.files.length + basis.artifacts.length + 3 + 4
  need(bytes <= 512 * 1024 * 1024 && files <= 4096, "branch_limit")
}
function assertWorkspaceIndex(child: WorkspacePaths, value: ResearchBranchRecord) {
  need(value.child.workspace.id === path.basename(child.root) && workspaceExists(value.child.workspace.id))
  const raw = stable(path.join(child.root, "workspace.json"), null, false), index = fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)), "id name createdAt")
  // 名称可由普通重命名改变；原身份/创建时间仍绑定已完成分支。
  need(JSON.stringify(index) === raw.toString("utf8").trimEnd() && index.id === value.child.workspace.id && index.createdAt === value.child.workspace.createdAt && typeof index.name === "string")
}
/** 读取child固定事实；父目录移动/新版本代码不会被用来补写历史。 */
export function readResearchBranchOrigin(child: WorkspacePaths): ResearchBranchRecord {
  try {
    scope(child, "00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000")
    const file = path.join(child.codexHome, "harness-branch.json"); need(optional(file), "branch_missing")
    const value = record(load(file)); assertWorkspaceIndex(child, value)
    const copy = readBranchOriginCopy(child, value.branchId, value.basisSHA256)
    need(same(copy.source, value.source) && hash(stable(path.join(child.codexHome, "harness-branches", value.branchId, "copy.json"))) === value.copySHA256)
    const instructions = readThreadInstructions(child, value.child.threadId); need(instructions && instructions.source === "new_thread")
    return value
  } catch (error) { throw failure(error) }
}
export function readResearchBranchOriginDetails(child: WorkspacePaths): ResearchBranchOrigin {
  try {
    const saved = readResearchBranchOrigin(child)
    const basis = load(path.join(child.codexHome, "harness-branches", saved.branchId, "basis.json")) as ResearchBranchBasis
    need(hash("KillStata.branch-basis.v1\0" + JSON.stringify(normalize(basis))) === saved.basisSHA256 && same(basis.source, saved.source))
    return { record: saved, preview: { basis, basisSHA256: saved.basisSHA256, card: specCard(normalize(basis.spec)) } }
  } catch (error) { throw failure(error) }
}

export class ResearchBranchService {
  private running = new Set<string>()
  constructor(private w: WorkspacePaths, private thread: (workspaceId: string, name: string) => BranchThreadHandle) {}
  hasPending(): boolean { return this.running.size > 0 }
  candidates(threadId: string, offset = 0): ResearchBranchCandidates {
    try {
      scope(this.w, threadId, "00000000-0000-0000-0000-000000000000"); need(Number.isSafeInteger(offset) && offset >= 0, "branch_invalid")
      const parent = path.join(this.w.codexHome, "harness-runs"); if (!optional(parent)) return { runs: [], nextOffset: null, unavailable: 0 }
      directories(parent); const names = readdirSync(parent).filter(uuid).sort(); need(names.length <= 4096, "branch_limit")
      const selected: string[] = []; let unavailable = 0
      for (const runId of names) {
        const file = path.join(parent, runId, "completed.json"); if (!optional(file)) continue
        try { if (load(file).threadId === threadId) selected.push(runId) } catch { unavailable++ }
      }
      const runs: ResearchBranchCandidates["runs"] = []
      for (const runId of selected.slice(offset, offset + 20)) {
        try {
          const receipt = readCompletedManagedRun(this.w, runId); need(receipt && receipt.threadId === threadId)
          runs.push({ runId, turnId: receipt.turnId, specId: receipt.specId, resultSHA256: receipt.result.sha256, dependent: receipt.spec.dependent, explanatory: receipt.spec.explanatory,
            controls: receipt.spec.controls, fixedEffects: receipt.spec.fixedEffects, clusterBy: receipt.spec.clusterBy, nobs: receipt.observations.fit.statistical_nobs,
            eligible: receipt.version === 2, reason: receipt.version === 2 ? null : "这个旧运行没有完整的处理预览，暂不能创建分支。" })
        } catch { unavailable++ }
      }
      return { runs, nextOffset: offset + 20 < selected.length ? offset + 20 : null, unavailable }
    } catch (error) { throw failure(error) }
  }
  /** 创建收据投影；不将文件存在猜成研究状态，也不重启旧动作。 */
  history(threadId: string, runId: string, offset = 0): ResearchBranchHistory {
    try {
      scope(this.w, threadId, runId); need(Number.isSafeInteger(offset) && offset >= 0, "branch_invalid")
      const parent = path.join(this.w.codexHome, "harness-branch-actions", threadId, runId)
      if (!optional(parent)) return { entries: [], nextOffset: null }
      directories(parent); const names = readdirSync(parent).filter(uuid).sort(); need(names.length <= 4096, "branch_limit")
      const entries: ResearchBranchHistoryEntry[] = names.slice(offset, offset + 20).map(clientActionId => {
        const directory = path.join(parent, clientActionId), raw = fields(load(path.join(directory, "request.json")), "schema version workspaceId threadId runId at request creationGrantsExecution")
        const body = request(raw.request)
        need(raw.schema === "killstata_branch_creation_action" && raw.version === 1 && raw.workspaceId === path.basename(this.w.root) && raw.threadId === threadId && raw.runId === runId
          && raw.creationGrantsExecution === false && Number.isSafeInteger(raw.at) && raw.at >= 0 && body.clientActionId === clientActionId && same(body, raw.request))
        const entry: ResearchBranchHistoryEntry = { clientActionId, at: raw.at, name: body.name, expectedResultSHA256: body.expectedResultSHA256, expectedBasisSHA256: body.expectedBasisSHA256, status: "incomplete", record: null, error: null }
        if (optional(path.join(directory, "failure.json"))) {
          const failed = fields(load(path.join(directory, "failure.json")), "code at cleanup")
          need(["branch_invalid", "branch_missing", "branch_changed", "branch_limit", "branch_not_applicable", "branch_failed", "branch_running", "branch_incomplete", "branch_cancelled", "branch_timeout", "branch_cleanup_unknown"].includes(failed.code)
            && Number.isSafeInteger(failed.at) && failed.at >= 0 && ["unknown", "closed_or_not_started"].includes(failed.cleanup))
          entry.status = "failed"; entry.error = { code: failed.code, message: new ResearchBranchError(failed.code).message }
        } else if (this.running.has(threadId + ":" + runId + ":" + clientActionId)) entry.status = "creating"
        else if (optional(path.join(directory, "completed.json"))) {
          const saved = record(load(path.join(directory, "completed.json")))
          need(saved.clientActionId === clientActionId && saved.source.workspaceId === raw.workspaceId && saved.source.threadId === threadId && saved.source.runId === runId
            && saved.source.resultSHA256 === body.expectedResultSHA256 && saved.basisSHA256 === body.expectedBasisSHA256)
          entry.record = saved
          try { assertWorkspaceIndex(workspacePaths(saved.child.workspace.id), saved); entry.status = "created" }
          catch { entry.status = "unavailable"; entry.error = { code: "branch_missing", message: "创建记录保留，但分支工作区已移走或暂不可用。" } }
        }
        return entry
      })
      return { entries, nextOffset: offset + 20 < names.length ? offset + 20 : null }
    } catch (error) { throw failure(error) }
  }
  preview(threadId: string, runId: string, expectedResultSHA256: string): ResearchBranchPreview {
    try { scope(this.w, threadId, runId); const source = inspectBranchSource(this.w, threadId, runId, expectedResultSHA256); return { basis: source.basis, basisSHA256: source.digest, card: specCard(normalize(source.basis.spec)) } } catch (error) { throw failure(error) }
  }
  async create(threadId: string, runId: string, raw: unknown, options: Options = {}): Promise<ResearchBranchRecord> {
    let actionDirectory: string | undefined, handle: BranchThreadHandle | undefined, closing: Promise<void> | undefined, cleanupFailed = false
    let draftRoot: { root: string; identity: string } | undefined, committedRecord: ResearchBranchRecord | undefined
    let key = "", ownsKey = false, timer: ReturnType<typeof setTimeout> | undefined, cancelReason: "branch_cancelled" | "branch_timeout" | undefined
    const controller = new AbortController(), deadline = Date.now() + DEADLINE
    const close = () => closing ??= handle ? Promise.resolve().then(() => handle!.close()).catch(() => { cleanupFailed = true }) : Promise.resolve()
    const cancel = () => { cancelReason ??= "branch_cancelled"; controller.abort(); if (handle) void close() }
    const check = () => { if (Date.now() > deadline) cancelReason = "branch_timeout"; if (options.signal?.aborted) cancelReason ??= "branch_cancelled"; if (cancelReason) throw new ResearchBranchError(cancelReason); need(options.isCurrent?.() !== false) }
    try {
      scope(this.w, threadId, runId); const body = request(raw); key = threadId + ":" + runId + ":" + body.clientActionId
      need(!this.running.has(key), "branch_running"); check(); this.running.add(key); ownsKey = true
      options.signal?.addEventListener("abort", cancel, { once: true })
      timer = setTimeout(() => { cancelReason = "branch_timeout"; controller.abort(); if (handle) void close() }, DEADLINE)
      const directory = path.join(this.w.codexHome, "harness-branch-actions", threadId, runId, body.clientActionId), requestFile = path.join(directory, "request.json")
      if (optional(directory)) {
        const previous = load(requestFile)
        need(same(previous.request, body) && previous.workspaceId === path.basename(this.w.root) && previous.threadId === threadId && previous.runId === runId)
        need(!optional(path.join(directory, "failure.json")), "branch_incomplete")
        need(optional(path.join(directory, "completed.json")), "branch_incomplete")
        const saved = record(load(path.join(directory, "completed.json")))
        need(workspaceExists(saved.child.workspace.id), "branch_incomplete")
        need(same(readResearchBranchOrigin(workspacePaths(saved.child.workspace.id)), saved)); return saved
      }
      const source = inspectBranchSource(this.w, threadId, runId, body.expectedResultSHA256)
      need(source.digest === body.expectedBasisSHA256); check()
      for (const part of ["harness-branch-actions", threadId, runId]) {
        const parent = part === "harness-branch-actions" ? this.w.codexHome : part === threadId ? path.join(this.w.codexHome, "harness-branch-actions") : path.join(this.w.codexHome, "harness-branch-actions", threadId)
        ensure(path.join(parent, part))
      }
      mkdirSync(directory, { mode: 0o700 }); actionDirectory = directory
      publish(requestFile, { schema: "killstata_branch_creation_action", version: 1, workspaceId: path.basename(this.w.root), threadId, runId, at: Date.now(), request: body, creationGrantsExecution: false })
      const draft = stageBranchWorkspace(body.name, this.w, threadId), product = source.basis.product, w = draft.paths, branchId = randomUUID()
      draftRoot = { root: w.root, identity: directories(w.root) }
      const childDirectories = [w.inputs, w.outputs, w.deliveries, w.repro, w.codexHome, path.join(w.codexHome, "home")], childIdentities = childDirectories.map(directory => directories(directory))
      const childCurrent = () => need(childDirectories.every((directory, index) => directories(directory) === childIdentities[index]))
      need(draft.source.productDigest === product.digest && draft.source.contextDigest === product.contextDigest
        && draft.source.conventionsSHA256 === product.conventionsSHA256 && draft.source.developerInstructionsSHA256 === product.developerInstructionsSHA256)
      copyBudget(w, source.basis); source.copyTo(w, branchId); check()
      const instructions = captureThreadInstructions(w)
      handle = this.thread(draft.info.id, draft.info.name)
      let rejectStopped!: (error: Error) => void
      const stopped = new Promise<never>((_, reject) => { rejectStopped = reject })
      const stoppedAfterClose = () => { void close().then(() => rejectStopped(new ResearchBranchError(cleanupFailed ? "branch_cleanup_unknown" : cancelReason ?? "branch_cancelled"))) }
      controller.signal.addEventListener("abort", stoppedAfterClose, { once: true })
      let childThreadId: string
      try {
        // 取消只在自有进程已关闭后收尾；迟到的start结果不能继续发布。
        const starting = Promise.resolve().then(() => { check(); return handle!.start(controller.signal) })
        if (controller.signal.aborted) stoppedAfterClose()
        childThreadId = await Promise.race([starting, stopped])
      } finally { controller.signal.removeEventListener("abort", stoppedAfterClose) }
      check()
      need(uuid(childThreadId))
      const actual = readThreadInstructions(w, childThreadId)
      need(actual && actual.source === "new_thread" && actual.parentThreadId === null && Object.entries(instructions).every(([field, value]) => actual[field as keyof typeof actual] === value))
      source.assertCurrent(); const copy = readBranchCopy(w, branchId, source.digest); need(same(copy.source, source.basis.source)); check()
      childCurrent(); need(!optional(path.join(w.root, "workspace.json")))
      const value: ResearchBranchRecord = {
        schema: "killstata_research_branch", version: 1, branchId, clientActionId: body.clientActionId, createdAt: Date.now(), source: source.basis.source,
        child: { workspace: draft.info, threadId: childThreadId }, basisSHA256: source.digest,
        copySHA256: hash(stable(path.join(w.codexHome, "harness-branches", branchId, "copy.json"))), templateEquivalent: draft.templateEquivalent, creationGrantsExecution: false,
      }
      publish(path.join(w.codexHome, "harness-branch.json"), record(value))
      publish(path.join(directory, "completed.json"), value)
      source.assertCurrent(); childCurrent(); check()
      publish(path.join(w.root, "workspace.json"), draft.info, () => { committedRecord = value })
      return value
    } catch (error) {
      // 索引已由本动作独占发布即完成；随后自有temp清理失败不能改报失败或关闭已发布child。
      if (committedRecord) return committedRecord
      await close(); const rejected = cleanupFailed ? new ResearchBranchError("branch_cleanup_unknown") : cancelReason ? new ResearchBranchError(cancelReason) : failure(error)
      if (draftRoot) try {
        if (directories(draftRoot.root) === draftRoot.identity && optional(path.join(draftRoot.root, "workspace.json"))) {
          renameSync(path.join(draftRoot.root, "workspace.json"), path.join(draftRoot.root, ".unpublished-workspace-" + randomUUID() + ".json"))
        }
      } catch { /* 不跟随已被替换的目录；保留异常动作，绝不自动重建。 */ }
      if (actionDirectory) try { publish(path.join(actionDirectory, "failure.json"), { code: rejected.code, at: Date.now(), cleanup: cleanupFailed ? "unknown" : "closed_or_not_started" }) } catch { /* 磁盘失败也不能改成成功或重做旧动作。 */ }
      throw rejected
    } finally {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener("abort", cancel)
      if (ownsKey) this.running.delete(key)
    }
  }
}
