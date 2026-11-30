// 实验候选执行事实；内部样本未知，不签发受管completed或独立资格。
import * as fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import type { WorkspacePaths } from "./workspaces"
import type { ManagedRunScope } from "./managed-run"
import type { ManagedExecutionSource } from "./managed-source"
import type { ExecResult } from "./repro"
import { paths } from "./config"
import { parseArFResultText } from "../../../packages/contract/src/arci"
import { parseMainSpec, readApprovedManagedSpec } from "./ledger"
import { assertDataChangePreviewCurrent, readDataChangePreview, verifyDataChangePreview } from "./data-changes"
import { captureManagedInputs, assertManagedInputsCurrent } from "./managed-inputs"
import { captureManagedCode, readManagedCode } from "./managed-code"
import { captureCandidateCode, assertCandidateCodeCurrent } from "./candidate-code"
import { preparePrefixCache } from "./prefix-cache"
import { captureMethodEnvironment } from "./method-package-checks"
import { startMethodCheckWorker } from "./method-check-worker"
import { compareArFResults, AR_F_COMPARISON_TOLERANCE } from "./arci-comparison"
import type { ArFComparison } from "./arci-comparison"

export type CandidateTrustedExec = (command: string[], cwd: string, env: Record<string, string>, timeout: number, signal: AbortSignal, isCurrent: () => boolean) => Promise<ExecResult>
type Code = "candidate_run_invalid" | "candidate_run_changed" | "candidate_run_running" | "candidate_run_cancelled" | "candidate_run_timeout" | "candidate_run_failed" | "candidate_run_output_invalid" | "candidate_run_cleanup_unconfirmed"
type Reason = "comparison_matched" | "comparison_mismatched" | "reference_unavailable" | "execution_failed" | "output_invalid" | "source_changed" | "cancelled" | "timed_out" | "cleanup_unconfirmed" | "model_request" | "dependencies_unavailable" | "not_applicable"
export class CandidateRunError extends Error {
  constructor(readonly code: Code, readonly reasonCode: Reason = code === "candidate_run_changed" ? "source_changed" : code === "candidate_run_cancelled" ? "cancelled" : code === "candidate_run_timeout" ? "timed_out" : code === "candidate_run_cleanup_unconfirmed" ? "cleanup_unconfirmed" : code === "candidate_run_output_invalid" ? "output_invalid" : "execution_failed") {
    super(({ candidate_run_invalid: "实验候选执行参数或批准无效。", candidate_run_changed: "实验候选的批准、来源或作用域已变化。", candidate_run_running: "当前线程已有实验候选正在执行。", candidate_run_cancelled: "实验候选执行已取消。", candidate_run_timeout: "实验候选执行超过固定时限。", candidate_run_failed: "实验候选执行未能完成。", candidate_run_output_invalid: "实验候选的固定输出无效。", candidate_run_cleanup_unconfirmed: "实验候选进程清理未确认，未发布比较。" })[code])
  }
}
const MAX = 64 * 1024 * 1024, META = 2 * 1024 * 1024, RESULT = 1024 * 1024, LOG = 200000, DEADLINE = 120000
const busy = new Set<string>(), UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, SHA = /^[a-f0-9]{64}$/
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const count = (v: any) => Number.isSafeInteger(v) && v >= 0
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : object(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const document = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n")
function need(ok: unknown, code: Code = "candidate_run_output_invalid"): asserts ok { if (!ok) throw new CandidateRunError(code) }
function fields(v: any, keys: string) { need(object(v) && same(Object.keys(v).sort(), keys.split(" ").sort())); return v }
const fold = (v: string) => v.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ")
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
const safeReadFlags = () => fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
const safeWriteExclFlags = () => fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
const isSecureFile = (s: fs.Stats, mode: number | null = null) =>
  s.isFile() && !s.isSymbolicLink() && s.nlink === 1 && (process.platform === "win32" || mode === null || (s.mode & 0o777) === mode)
function directory(name: string): string {
  need(typeof name === "string" && path.isAbsolute(name) && path.resolve(name) === name && !/[\x00-\x1f\x7f]/.test(name), "candidate_run_changed"); let current = path.parse(name).root; const ids: string[] = []
  for (const part of ["", ...name.slice(current.length).split(path.sep).filter(Boolean)]) { if (part) { const aliases = fs.readdirSync(current).filter(n => fold(n) === fold(part)); need(aliases.length === 1 && aliases[0] === part, "candidate_run_changed"); current = path.join(current, part) }; const s = fs.lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink(), "candidate_run_changed"); ids.push(current + "\0" + s.dev + ":" + s.ino) }
  return JSON.stringify(ids)
}
function stable(file: string, maximum = META, mode: number | null = null) {
  const parents = directory(path.dirname(file)), aliases = fs.readdirSync(path.dirname(file)).filter(n => fold(n) === fold(path.basename(file))), before = fs.lstatSync(file)
  need(aliases.length === 1 && aliases[0] === path.basename(file) && isSecureFile(before, mode) && count(before.size) && before.size <= maximum, "candidate_run_changed")
  const fd = fs.openSync(file, safeReadFlags())
  try { need(stamp(before) === stamp(fs.fstatSync(fd)), "candidate_run_changed"); const buffer = Buffer.alloc(before.size + 1); let size = 0, n; while (size < buffer.length && (n = fs.readSync(fd, buffer, size, buffer.length - size, size)) > 0) size += n; need(size === before.size && stamp(before) === stamp(fs.fstatSync(fd)) && stamp(before) === stamp(fs.lstatSync(file)) && parents === directory(path.dirname(file)), "candidate_run_changed"); const raw = buffer.subarray(0, size); return { raw, sha256: hash(raw), bytes: size, stamp: stamp(before), parents, maximum, mode } } finally { fs.closeSync(fd) }
}
type Frozen = ReturnType<typeof stable>
type Pins = Map<string, Frozen>
const asset = (v: Frozen, name: string) => ({ path: name, sha256: v.sha256, bytes: v.bytes })
function recheck(pins: Pins) { for (const [file, before] of pins) { const after = stable(file, before.maximum, before.mode); need(after.stamp === before.stamp && after.parents === before.parents && after.sha256 === before.sha256 && after.bytes === before.bytes, "candidate_run_changed") } }
function write(file: string, raw: Buffer, mode = 0o600) {
  const ensure = (dir: string): void => { if (!fs.existsSync(dir)) { ensure(path.dirname(dir)); fs.mkdirSync(dir, { mode: 0o700 }) }; directory(dir) }; ensure(path.dirname(file))
  const fd = fs.openSync(file, safeWriteExclFlags(), mode)
  try { fs.writeFileSync(fd, raw); if (process.platform !== "win32") fs.fchmodSync(fd, mode); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  if (process.platform === "win32" && (mode & 0o222) === 0) fs.chmodSync(file, mode)
  const value = stable(file, Math.max(META, raw.length), mode); need(value.raw.equals(raw), "candidate_run_changed"); return value
}
function json(raw: Buffer) {
  try {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), stack: (Set<string> | null)[] = []
  for (let i = 0; i < text.length; i++) { if (text[i] === '"') { const start = i; for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++; let next = i + 1; while (/\s/.test(text[next] ?? "")) next++; if (text[next] === ":") { const keys = stack.at(-1), key = JSON.parse(text.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) } } else if (text[i] === "{" || text[i] === "[") { stack.push(text[i] === "{" ? new Set() : null); need(stack.length <= 64) } else if (text[i] === "}" || text[i] === "]") stack.pop() }
  return JSON.parse(text)
  } catch (e) { if (e instanceof CandidateRunError) throw e; throw new CandidateRunError("candidate_run_output_invalid") }
}
function arci(raw: Buffer) { try { return parseArFResultText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)) } catch { throw new CandidateRunError("candidate_run_output_invalid") } }
function tree(root: string, expected: string[]) {
  const files = new Set(expected), folders = new Set<string>(), ids: string[] = []
  for (const file of files) { let parent = path.posix.dirname(file); while (parent !== ".") { folders.add(parent); parent = path.posix.dirname(parent) } }
  const walk = (dir: string, prefix: string) => { ids.push(prefix + directory(dir)); for (const name of fs.readdirSync(dir).sort()) { const rel = prefix + name, full = path.join(dir, name), s = fs.lstatSync(full); if (s.isDirectory() && !s.isSymbolicLink()) { need(folders.delete(rel), "candidate_run_changed"); walk(full, rel + "/") } else need(isSecureFile(s, 0o444) && files.delete(rel), "candidate_run_changed") } }
  walk(root, ""); need(!files.size && !folders.size, "candidate_run_changed"); return canonical(ids)
}
function environment(v: any) { fields(v, "python numpy pandas scipy"); need(Object.values(v).every(s => typeof s === "string" && !!s.trim() && Buffer.byteLength(s) <= 4096 && !/[\x00-\x1f\x7f]/.test(s))); return v }
function checkFrame(frame: any, reference: any, roles: any, preview: any, matrix: string) {
  fields(frame, "schema version rows roles columns"); need(frame.schema === "killstata_candidate_frame" && frame.version === 1 && count(frame.rows) && frame.rows > 3 && same(frame.roles, roles) && Array.isArray(frame.columns) && frame.columns.length === 4)
  const numbers = frame.columns.map((c: any, i: number) => { fields(c, "name dtype values"); need(c.name === Object.values(roles)[i] && ["int64", "Int64", "float64", "Float64", "object"].includes(c.dtype) && Array.isArray(c.values) && c.values.length === frame.rows); return c.values.map((v: any) => { let n: number; if (Array.isArray(v) && v.length === 2 && v[0] === "int64" && typeof v[1] === "string" && /^(?:0|-?[1-9][0-9]{0,18})$/.test(v[1])) { const b = BigInt(v[1]); n = Number(b); need(b >= -9223372036854775808n && b <= 9223372036854775807n && BigInt(n) === b) } else { need(Array.isArray(v) && v.length === 3 && v[0] === "float64" && v[1] === "finite" && typeof v[2] === "string" && /^[a-f0-9]{16}$/.test(v[2])); n = Buffer.from(v[2], "hex").readDoubleBE() }; need(Number.isFinite(n)); return n }) })
  const header = Buffer.from(canonical({ roles, rows: frame.rows, columns: Object.values(roles), dtype: "float64-le" })), size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(header.length)); const values = Buffer.alloc(frame.rows * 32)
  for (let row = 0; row < frame.rows; row++) for (let col = 0; col < 4; col++) values.writeDoubleLE(numbers[col][row], (row * 4 + col) * 8)
  need(SHA.test(matrix) && matrix === hash(Buffer.concat([Buffer.from("KillStata.ar-f-matrix.v1\0"), size, header, values])))
  fields(reference, "schema version rows proof components columns"); need(reference.schema === "killstata_materialized_frame" && reference.version === 1 && reference.rows === frame.rows && reference.proof.rows === frame.rows && same(reference.proof.lineage, preview.final.proof.lineage))
  const components = preview.final.proof.lineage.components; need(same(reference.components, components.map((c: any) => [c.column, c.source_ref, c.namespace])) && Array.isArray(reference.columns) && reference.columns.length === 4 + components.length)
  for (const c of frame.columns) need(same(reference.columns.find((v: any) => v.name === c.name), c))
  for (const [i, c] of components.entries()) { const column = reference.columns.find((v: any) => v.name === c.column); need(column && Array.isArray(column.values) && column.values.length === frame.rows && column.values.every((v: any, row: number) => preview.final.mapping[row][i] === null ? same(v, ["none"]) || same(v, ["pd.NA"]) : same(v, ["str", preview.final.mapping[row][i]]))) }
  return numbers
}
function applicable(draft: any, frame: any, numbers: number[][], parameters: Record<string, any>) {
  const valid = () => { if (draft.resultAdapter?.kind !== "json" || draft.resultAdapter.path !== null || !draft.inputContract.requiredColumns.every((v: string) => frame.columns.some((c: any) => c.name === v))) return false
    for (const keys of draft.inputContract.uniqueKeys) { if (!keys.every((v: string) => frame.columns.some((c: any) => c.name === v))) return false; const positions = keys.map((v: string) => frame.columns.findIndex((c: any) => c.name === v)); if (new Set(Array.from({ length: frame.rows }, (_, row) => JSON.stringify(positions.map((i: number) => numbers[i]![row])))).size !== frame.rows) return false }
    return Object.entries(draft.parameters).every(([name, raw]) => { if (!Object.hasOwn(parameters, name)) return false; const p = raw as any, v = parameters[name], numeric = p.type === "number" || p.type === "integer"; return (numeric ? typeof v === "number" && Number.isFinite(v) && (p.type !== "integer" || Number.isSafeInteger(v)) && (p.minimum === null || v >= p.minimum) && (p.maximum === null || v <= p.maximum) : p.type === "boolean" ? typeof v === "boolean" : (p.type === "string" || p.type === "column") && typeof v === "string" && (p.type !== "column" || frame.columns.some((c: any) => c.name === v))) && (p.enum === null || p.enum.includes(v)) }) }
  if (!valid()) throw new CandidateRunError("candidate_run_failed", "not_applicable")
}
const unknown = (): ArFComparison => ({ status: "unknown", checks: [{ name: "reference_available", status: "unknown", expected: true, observed: null }], tolerance: { ...AR_F_COMPARISON_TOLERANCE } })
type Handle = Awaited<ReturnType<typeof startMethodCheckWorker>>

export class CandidateRunService {
  private tasks = new Set<Promise<any>>()
  private controllers = new Set<AbortController>()
  private closed = false
  private closing?: Promise<void>
  private cleanupFailed = false
  constructor(private w: WorkspacePaths, private factory: typeof startMethodCheckWorker = startMethodCheckWorker) { this.w = { ...w } }
  create(specId: string, scope: ManagedRunScope, execTrusted: CandidateTrustedExec, source?: ManagedExecutionSource): Promise<any> {
    try {
      need(!this.closed, "candidate_run_failed"); need(typeof specId === "string" && /^[a-f0-9]{16}$/.test(specId) && UUID.test(scope.threadId) && typeof scope.turnId === "string" && !!scope.turnId && scope.turnId !== "pending" && scope.mode === "default" && SHA.test(scope.modeDeveloperInstructionsSHA256) && typeof execTrusted === "function", "candidate_run_invalid")
      const current: unknown = scope.isCurrent(); if (current instanceof Promise) void current.catch(() => {}); need(current === true, "candidate_run_changed"); const key = this.w.root + "\0" + scope.threadId; need(!busy.has(key), "candidate_run_running")
      const approved = readApprovedManagedSpec(this.w, scope.threadId, specId), spec = parseMainSpec(approved.decision.spec); need(spec.execution?.model.engine === "killstata.ar_f@1" && spec.execution.codeRef, "candidate_run_invalid")
      const preview = assertDataChangePreviewCurrent(this.w, spec, scope, approved.decision.executionBinding!.preparedRunId, source), originalCandidate = assertCandidateCodeCurrent(this.w, preview.preparedRunId, spec.execution.codeRef); need(originalCandidate, "candidate_run_changed")
      const controller = new AbortController(); this.controllers.add(controller); busy.add(key)
      const task = this.perform(specId, scope, execTrusted, source, approved, spec, preview, originalCandidate, controller).finally(() => { busy.delete(key); this.controllers.delete(controller) })
      this.tasks.add(task); void task.then(() => this.tasks.delete(task), () => this.tasks.delete(task)); return task
    } catch (error) { return Promise.reject(error instanceof CandidateRunError ? error : new CandidateRunError("candidate_run_changed")) }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true; for (const controller of this.controllers) controller.abort()
    return this.closing = (async () => { await Promise.allSettled([...this.tasks]); if (this.cleanupFailed) throw new CandidateRunError("candidate_run_cleanup_unconfirmed") })()
  }
  private async perform(specId: string, scope: ManagedRunScope, execTrusted: CandidateTrustedExec, source: ManagedExecutionSource | undefined, approved: any, spec: any, preview: any, originalCandidate: any, controller: AbortController) {
    const w = this.w, startedAt = Date.now(), deadline = startedAt + DEADLINE, context = { threadId: scope.threadId, turnId: scope.turnId, mode: scope.mode, modeDeveloperInstructionsSHA256: scope.modeDeveloperInstructionsSHA256 }, runId = randomUUID(), candidateId = randomUUID(), referenceId = randomUUID(), dataRoot = paths.data, python = paths.python, harness = paths.harnessRoot, engine = source?.engineRoot ?? paths.engine
    const snapshot = path.join(w.inputs, ".ks-managed", runId), privateRoot = path.join(w.codexHome, "harness-runs", runId), output = path.join(w.repro, "candidate-" + runId + "-prepared"), candidateRoot = path.join(dataRoot, "probes", candidateId), referenceRoot = path.join(dataRoot, "probes", referenceId)
    let prepared: any = null, code: any = null, candidateCode: any = null, execution: any = null, provided: any = null, comparison = unknown(), failure: CandidateRunError | undefined, timedOut = false, changed = false, cache: ReturnType<typeof preparePrefixCache> | undefined
    const candidate: any = { probeId: candidateId, environmentExitCode: null, exitCode: null, environment: null, result: null }, reference: any = { probeId: referenceId, exitCode: null, result: null, observed: null, environment: null }, cleanup = { candidate: "confirmed", reference: "confirmed" }
    const pins: Pins = new Map(), stages: { root: string; files: string[]; identity: string }[] = [], owned = new Map<Handle, Promise<void> | null>(), published: Pins = new Map(), storage = new Map<string, string>()
    let environmentGuard: (() => void) | undefined
    const active = () => {
      if (Date.now() >= deadline) { timedOut = true; controller.abort() }
      if (timedOut) throw new CandidateRunError("candidate_run_timeout")
      if (changed) throw new CandidateRunError("candidate_run_changed")
      need(!controller.signal.aborted, "candidate_run_cancelled")
      let current: unknown; try { current = scope.isCurrent(); if (current instanceof Promise) void current.catch(() => {}) } catch { current = false }
      need(current === true && same(context, { threadId: scope.threadId, turnId: scope.turnId, mode: scope.mode, modeDeveloperInstructionsSHA256: scope.modeDeveloperInstructionsSHA256 }) && paths.data === dataRoot && paths.python === python && paths.harnessRoot === harness && (source?.engineRoot ?? paths.engine) === engine, "candidate_run_changed"); return true
    }
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, DEADLINE), poll = setInterval(() => { try { active() } catch (e) { if (e instanceof CandidateRunError && e.code === "candidate_run_changed") changed = true; controller.abort() } }, 50)
    const remember = (file: string, maximum = META, mode: number | null = null, expected?: { sha256: string; bytes: number }) => { const v = stable(file, maximum, mode); if (expected) need(v.sha256 === expected.sha256 && v.bytes === expected.bytes, "candidate_run_changed"); pins.set(file, v); return v }
    const put = (file: string, raw: Buffer, mode = 0o444) => { const v = write(file, raw, mode); pins.set(file, v); return v }
    const check = () => {
      active()
      try { source?.assertCurrent(); need(same(readApprovedManagedSpec(w, context.threadId, specId), approved), "candidate_run_changed"); need(same(assertDataChangePreviewCurrent(w, spec, scope, preview.preparedRunId, source), preview), "candidate_run_changed"); if (prepared) need(same(assertManagedInputsCurrent(w, runId), prepared), "candidate_run_changed"); if (code) need(same(readManagedCode(w, runId), code), "candidate_run_changed"); if (candidateCode) need(same(assertCandidateCodeCurrent(w, runId, spec.execution.codeRef), candidateCode), "candidate_run_changed"); cache?.assertCurrent(); environmentGuard?.(); recheck(pins); for (const s of stages) need(tree(s.root, s.files) === s.identity, "candidate_run_changed"); for (const [dir, identity] of storage) need(directory(dir) === identity, "candidate_run_changed") } catch { throw new CandidateRunError("candidate_run_changed") }
    }
    const normalize = (e: any): CandidateRunError => e?.code === "method_check_cleanup_unconfirmed" ? new CandidateRunError("candidate_run_cleanup_unconfirmed") : timedOut ? new CandidateRunError("candidate_run_timeout") : changed || e?.code === "verification_changed" ? new CandidateRunError("candidate_run_changed") : e instanceof CandidateRunError ? e : controller.signal.aborted || e?.code === "verification_cancelled" ? new CandidateRunError("candidate_run_cancelled") : new CandidateRunError("candidate_run_failed")
    const noModel = (handle: Handle) => { try { handle.assertNoModelRequests() } catch { throw new CandidateRunError("candidate_run_failed", "model_request") } }
    const close = async (handle: Handle, phase: "candidate" | "reference") => {
      let promise = owned.get(handle); if (!promise) { promise = Promise.resolve().then(() => handle.close()); owned.set(handle, promise) }
      try { await promise } catch { cleanup[phase] = "unconfirmed"; this.cleanupFailed = true; throw new CandidateRunError("candidate_run_cleanup_unconfirmed") }
      noModel(handle)
    }
    const result = (value: ExecResult, phase: string, target: any, field = "exitCode") => {
      need(typeof value.stdout === "string" && typeof value.stderr === "string" && Buffer.byteLength(value.stdout) <= LOG && Buffer.byteLength(value.stderr) <= LOG && Buffer.from(value.stdout).toString("utf8") === value.stdout && Buffer.from(value.stderr).toString("utf8") === value.stderr)
      write(path.join(privateRoot, phase + ".stdout.txt"), Buffer.from(value.stdout)); write(path.join(privateRoot, phase + ".stderr.txt"), Buffer.from(value.stderr))
      if (value.timedOut) throw new CandidateRunError("candidate_run_timeout")
      need(count(value.exitCode) && value.exitCode! <= 255); target[field] = value.exitCode; need(value.exitCode === 0, "candidate_run_failed"); return value
    }
    const smallPin = (raw: string, name: string, dir: string, maximum = META) => { const p = fields(json(Buffer.from(raw)), "path sha256 bytes"); need(p.path === name && SHA.test(p.sha256) && count(p.bytes) && p.bytes > 0); const saved = remember(path.join(dir, name), maximum); need(saved.sha256 === p.sha256 && saved.bytes === p.bytes); return saved }
    const newHandle = async (id: string, denied: string[], root: string) => { check(); let h: Handle; try { h = await this.factory(id, denied) } catch (e: any) { if (e?.code === "method_check_cleanup_unconfirmed") { cleanup[root === candidateRoot ? "candidate" : "reference"] = "unconfirmed"; this.cleanupFailed = true }; throw e }; owned.set(h, null); active(); need(h.worker.paths.root === root && h.worker.paths.inputs === path.join(root, "inputs") && h.worker.paths.repro === path.join(root, "repro"), "candidate_run_changed"); return h }
    const stage = (root: string, entries: Map<string, Buffer>) => { for (const [name, raw] of entries) put(path.join(root, name), raw); const files = [...entries.keys()]; stages.push({ root, files, identity: tree(root, files) }) }
    try {
      check(); const driver = remember(path.join(harness, "config/method-run.py"), 512 * 1024), helper = remember(path.join(harness, "config/method-self-check.py"), 512 * 1024)
      prepared = captureManagedInputs(w, runId, spec.execution.reads); storage.set(privateRoot, directory(privateRoot)); storage.set(snapshot, directory(snapshot)); need(same({ reads: prepared.reads, inputs: prepared.inputs }, { reads: approved.prepared.reads, inputs: approved.prepared.inputs }), "candidate_run_changed")
      code = captureManagedCode(w, runId, engine); need(code.digest === preview.code.digest && same(code.files, preview.code.files), "candidate_run_changed")
      candidateCode = captureCandidateCode(w, runId, spec.execution.codeRef); need(same([candidateCode.codeRef, candidateCode.entrypoint, candidateCode.files], [originalCandidate.codeRef, originalCandidate.entrypoint, originalCandidate.files]), "candidate_run_changed")
      const old = remember(path.join(w.codexHome, "harness-runs", preview.preparedRunId, "preview.observed.json"), MAX, 0o600, preview.observed), manifest = { schema: "killstata_candidate_prepare", version: 1, workspaceId: prepared.workspaceId, threadId: context.threadId, turnId: context.turnId, runId, specId, specRevision: 1, codeSHA256: code.digest, spec, preview: { preparedRunId: preview.preparedRunId, sha256: old.sha256, bytes: old.bytes } }
      execution = asset(put(path.join(snapshot, "candidate-execution.json"), document(manifest)), "candidate-execution.json"); put(path.join(snapshot, "expected-preview.json"), old.raw)
      const candidateDir = path.join(snapshot, "candidate-code"), codeAssets = new Map<string, Buffer>()
      for (const f of candidateCode.files) codeAssets.set(f.path, remember(path.join(candidateDir, f.path), 512 * 1024, 0o444, f).raw)
      codeAssets.set("manifest.json", remember(path.join(candidateDir, "manifest.json"), 512 * 1024, 0o444).raw)
      const engineAssets = new Map<string, Buffer>(); for (const f of code.files) engineAssets.set(f.path, remember(path.join(snapshot, "code", f.path), 1024 * 1024, 0o444, f).raw)
      cache = preparePrefixCache(w, { threadId: context.threadId, runId, codeSHA256: code.digest, pythonSHA256: preview.python.sha256, prepared, plan: spec.execution, readPreview: id => readDataChangePreview(w, id), isCurrent: active, ...(source?.inheritedCache ? { inherited: source.inheritedCache } : {}) })
      check(); const prepResult = result(await execTrusted([python, "-P", "-m", "killstata_econometrics_engine.candidate_input", "prepare", "--manifest", path.join(snapshot, "candidate-execution.json"), "--output", output], w.repro, { PYTHONPATH: path.join(snapshot, "code/src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" }, Math.max(1, deadline - Date.now()), controller.signal, active), "prepare", provided = { exitCode: null }); check()
      const reportRaw = smallPin(prepResult.stdout, "prepared.json", output, MAX), report = fields(json(reportRaw.raw), "schema version workspaceId threadId turnId runId specId codeSHA256 preview frame referenceFrame matrixSHA256 environment")
      need(report.schema === "killstata_candidate_prepared" && report.version === 1); for (const key of ["workspaceId", "threadId", "turnId", "runId", "specId", "codeSHA256"]) need(report[key] === (manifest as any)[key])
      let actualPreview: any; try { actualPreview = verifyDataChangePreview(report.preview, { ...manifest, preparedRunId: runId }, prepared) } catch { throw new CandidateRunError("candidate_run_output_invalid") }; need(same(actualPreview, preview.preview)); environment(report.environment)
      const readFrame = (ref: any, name: string) => { fields(ref, "path sha256 bytes"); need(ref.path === name && SHA.test(ref.sha256) && count(ref.bytes) && ref.bytes > 0); return remember(path.join(output, name), MAX, null, ref) }
      const frameRaw = readFrame(report.frame, "frame.json"), referenceRaw = readFrame(report.referenceFrame, "reference-frame.json"), frame = json(frameRaw.raw), referencePacket = json(referenceRaw.raw), model = spec.execution.model, roles = { dependent: spec.dependent, endogenous: spec.explanatory[0], instrument: model.instrument, control: spec.controls[0] }, parameters = { ...roles, alpha: .05, intercept: true, homoskedastic: true, missing: "error" }
      const numbers = checkFrame(frame, referencePacket, roles, actualPreview, report.matrixSHA256); provided = { ...provided, report: asset(reportRaw, "prepared.json"), frame: report.frame, referenceFrame: report.referenceFrame, rows: frame.rows, matrixSHA256: report.matrixSHA256, environment: report.environment, previewDigest: preview.previewDigest }
      const dependencies: Record<string, string> = { numpy: report.environment.numpy, pandas: report.environment.pandas, scipy: report.environment.scipy }, seen = new Map(Object.entries(dependencies).map(([k, v]) => [k, v]))
      if (spec.execution.codeRef.kind === "method_package") { const draft = json(codeAssets.get("package-manifest.json")!).draft; applicable(draft, frame, numbers, parameters); for (const [name, declared] of Object.entries(draft.dependencies)) { const key = name.toLowerCase().replace(/[-_.]+/g, "-"); if (typeof declared !== "string" || seen.has(key) && seen.get(key) !== declared) throw new CandidateRunError("candidate_run_failed", "dependencies_unavailable"); if (!seen.has(key)) { dependencies[name] = declared; seen.set(key, declared) } } }
      const c = await newHandle(candidateId, [w.root, referenceRoot], candidateRoot), inputs = c.worker.paths.inputs, request = { schema: "killstata_candidate_request", version: 1, frame: report.frame, code: { entrypoint: candidateCode.entrypoint, files: [...codeAssets].map(([name, raw]) => ({ path: name, sha256: hash(raw), bytes: raw.length })) }, parameters, dependencies }
      const entries = new Map<string, Buffer>([["frame.json", frameRaw.raw], ["method-run.py", driver.raw], ["environment-helper.py", helper.raw], ["request.json", document(request)]])
      for (const name of ["ar_f_result.py", "errors.py"]) { const raw = engineAssets.get("src/killstata_econometrics_engine/" + name); need(raw); entries.set("validation/" + name, raw) }; for (const [name, raw] of codeAssets) entries.set("code/" + name, raw); stage(inputs, entries)
      const run = async (phase: "environment" | "run") => { check(); const out = await c.worker.runVerificationCommand([python, "-I", path.join(inputs, "method-run.py"), phase, path.join(inputs, "request.json")], c.worker.paths.repro, { PYTHONPATH: "", KILLSTATA_ENGINE_METHOD_ROOT: "", PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" }, Math.max(1, deadline - Date.now()), controller.signal, active); const value = result(out, phase, candidate, phase === "environment" ? "environmentExitCode" : "exitCode"); check(); noModel(c); return value }
      const measured = captureMethodEnvironment((await run("environment")).stdout, dependencies); candidate.environment = { ...measured.environment, environmentPins: measured.environmentPins }; environmentGuard = measured.assertCurrent
      need(measured.environment.pythonVersion === report.environment.python && measured.environment.dependencies.every(d => d.actual === d.declared), "candidate_run_failed"); check(); await run("run"); await close(c, "candidate"); check()
      const originalResult = remember(path.join(c.worker.paths.repro, "candidate.result.json"), RESULT); candidate.result = asset(originalResult, "candidate.result.json"); candidate.outputValid = false; write(path.join(privateRoot, "candidate.result.json"), originalResult.raw)
      const numeric = arci(originalResult.raw); need(numeric.nobs === frame.rows); candidate.outputValid = true
      try {
        const r = await newHandle(referenceId, [w.root, candidateRoot], referenceRoot), referenceInputs = r.worker.paths.inputs, referenceRequest = { schema: "killstata_candidate_reference_request", version: 1, roles, frame: report.referenceFrame }, referenceEntries = new Map<string, Buffer>([["reference-frame.json", referenceRaw.raw], ["reference-request.json", document(referenceRequest)]])
        for (const [name, raw] of engineAssets) referenceEntries.set("engine/" + name, raw); stage(referenceInputs, referenceEntries); check()
        const refOutput = result(await r.worker.runVerificationCommand([python, "-P", "-m", "killstata_econometrics_engine.candidate_input", "reference", "--manifest", path.join(referenceInputs, "reference-request.json"), "--output", r.worker.paths.repro], r.worker.paths.repro, { PYTHONPATH: path.join(referenceInputs, "engine/src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" }, Math.max(1, deadline - Date.now()), controller.signal, active), "reference", reference); check(); await close(r, "reference"); check()
        const observedRaw = smallPin(refOutput.stdout, "reference.observed.json", r.worker.paths.repro, MAX), observed = fields(json(observedRaw.raw), "schema version roles frame fit result environment"), refRaw = remember(path.join(r.worker.paths.repro, "reference.result.json"), RESULT), refNumeric = arci(refRaw.raw), fit = fields(observed.fit, "schema version entrypoint roles parameters input expected actual input_mapping used_mapping used_positions dropped_positions physical_count matrix_sha256 result")
        need(observed.schema === "killstata_candidate_reference_observations" && observed.version === 1 && same(observed.roles, roles) && same(observed.frame, report.referenceFrame) && same(observed.result, asset(refRaw, "reference.result.json")) && same(environment(observed.environment), report.environment))
        const lineage = actualPreview.final.proof.lineage, mapping = actualPreview.final.mapping
        need(fit.schema === "killstata_managed_ar_f_observations" && fit.version === 1 && fit.entrypoint === "fit_managed_ar_f" && same(fit.roles, roles) && same(fit.parameters, { alpha: .05, intercept: true, homoskedastic: true, missing: "error" }) && [fit.input, fit.expected, fit.actual].every(v => same(v, lineage)) && same(fit.input_mapping, mapping) && same(fit.used_mapping, mapping) && same(fit.used_positions, Array.from({ length: frame.rows }, (_, i) => i)) && same(fit.dropped_positions, []) && fit.physical_count === frame.rows && fit.matrix_sha256 === report.matrixSHA256 && same(fit.result, refNumeric) && refNumeric.nobs === frame.rows)
        reference.result = asset(refRaw, "reference.result.json"); reference.observed = asset(observedRaw, "reference.observed.json"); reference.environment = observed.environment; write(path.join(privateRoot, "reference.result.json"), refRaw.raw); write(path.join(privateRoot, "reference.observed.json"), observedRaw.raw); comparison = compareArFResults(numeric, refNumeric)
      } catch (error) { const e = normalize(error); check(); if (["candidate_run_changed", "candidate_run_cancelled", "candidate_run_timeout", "candidate_run_cleanup_unconfirmed"].includes(e.code) || e.reasonCode === "model_request") throw e; reference.reasonCode = "reference_unavailable"; comparison = unknown() }
    } catch (error) { failure = normalize(error); if (failure.code === "candidate_run_cleanup_unconfirmed") this.cleanupFailed = true }
    finally { for (const handle of owned.keys()) try { await close(handle, handle.worker.paths.root === candidateRoot ? "candidate" : "reference") } catch (error) { failure = normalize(error) } }
    const rollback = () => { for (const [file, value] of published) { try { const actual = fs.lstatSync(file); if ([actual.dev, actual.ino].join(":") === value.stamp.split(":").slice(0, 2).join(":")) { if (process.platform === "win32" && !actual.isSymbolicLink() && (actual.mode & 0o200) === 0) try { fs.chmodSync(file, 0o644) } catch {}; fs.unlinkSync(file) } } catch {} }; published.clear() }
    const terminal = () => {
      const outcome = failure ? failure.code === "candidate_run_cancelled" ? "cancelled" : failure.code === "candidate_run_timeout" ? "timed_out" : failure.code === "candidate_run_cleanup_unconfirmed" ? "unavailable" : "failed" : comparison.status === "unknown" ? "unavailable" : "success"
      const record = { schema: "killstata_candidate_run", version: 1, workspaceId: path.basename(w.root), threadId: context.threadId, turnId: context.turnId, runId, specId, startedAt, completedAt: Math.max(startedAt, Date.now()), outcome, reasonCode: failure?.reasonCode ?? (comparison.status === "matched" ? "comparison_matched" : comparison.status === "mismatched" ? "comparison_mismatched" : "reference_unavailable"), scope: context, codeRef: spec.execution.codeRef, prepared, code, candidateCode, execution, approvedPreview: { preparedRunId: preview.preparedRunId, observed: preview.observed, previewDigest: preview.previewDigest }, provided, candidate, reference, comparison, cleanup, internalSample: "unknown", independent: "unverified" }
      const raw = document(record); need(raw.length <= META); for (const [dir, id] of storage) need(directory(dir) === id, "candidate_run_changed"); return write(path.join(privateRoot, "candidate-evidence.json"), raw)
    }
    try {
      if (!failure) {
        check(); const publicRoot = path.join(w.outputs, "candidate", runId), raw = stable(path.join(privateRoot, "candidate.result.json"), RESULT, 0o600)
        published.set(path.join(publicRoot, "candidate.result.json"), write(path.join(publicRoot, "candidate.result.json"), raw.raw, 0o444)); published.set(path.join(publicRoot, "comparison.json"), write(path.join(publicRoot, "comparison.json"), document(comparison), 0o444)); check()
      }
      const saved = terminal(); if (!failure) { published.set(path.join(privateRoot, "candidate-evidence.json"), saved); check() }
      if (failure) throw failure
      const raw = stable(path.join(w.outputs, "candidate", runId, "candidate.result.json"), RESULT, 0o444)
      return { kind: "candidate_run", status: "experimental", runId, specId, result: asset(raw, `candidate/${runId}/candidate.result.json`), comparison, internalSample: "unknown", independent: "unverified" }
    } catch (error) {
      const prior = failure; failure = normalize(error); rollback()
      if (!prior) try { terminal() } catch {}
      throw failure
    } finally { clearTimeout(timer); clearInterval(poll) }
  }
}
