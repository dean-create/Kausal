// 只读工程事实投影；不恢复会话/用量，不把记录或候选原因当作因果复现。
import * as fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import type { DiagnosticsCoverage, DiagnosticsCoverageMap, DiagnosticsExport, DiagnosticsObserved, DiagnosticsView, DiagnosticsVersions, TokenCounts } from "../../../packages/contract/src"
import type { WorkspacePaths } from "./workspaces"
import { readThreadInstructions } from "./instruction-snapshots"
import { readAnswerReceipts } from "./answer-receipts"
import { validateUsageSnapshot } from "./usage"
import { isObservationRow, projectObservations } from "./observations"

export class DiagnosticsError extends Error {
  readonly status: number
  constructor(readonly code: "diagnostics_invalid" | "diagnostics_changed" | "diagnostics_unavailable") {
    super(({ diagnostics_invalid: "诊断请求或工作区无效。", diagnostics_changed: "诊断事实已变化，请重新预览。", diagnostics_unavailable: "诊断当前无法安全读取。" })[code])
    this.status = ({ diagnostics_invalid: 400, diagnostics_changed: 409, diagnostics_unavailable: 503 })[code]
  }
}
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const object = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeMs, s.ctimeMs].join(":")
function need(value: unknown): asserts value { if (!value) throw new DiagnosticsError("diagnostics_invalid") }
const coverage = (status: DiagnosticsCoverage["status"], records: number | null = null, invalidRows = 0, omitted: number | null = null): DiagnosticsCoverage => ({ status, records, invalidRows, omitted })
const empty = (): TokenCounts => ({ input: null, output: null, total: null, cachedInput: null })
const counts = (v: TokenCounts): TokenCounts => ({ input: v.input, output: v.output, total: v.total, cachedInput: v.cachedInput })
function directories(directory: string) {
  let current = path.parse(directory).root; const marks: string[] = []
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, segment); const s = fs.lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); marks.push(s.dev + ":" + s.ino + ":" + s.mode) }
  return JSON.stringify(marks)
}
function scope(w: WorkspacePaths, threadId: string, turnId?: string) {
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && !/[\0\r\n]/.test(w.root) && uuid(path.basename(w.root)) && uuid(threadId) && (turnId === undefined || uuid(turnId)))
  for (const [key, name] of [["inputs", "inputs"], ["outputs", "outputs"], ["deliveries", "deliveries"], ["repro", "repro"], ["codexHome", "codex-home"]] as const) need(w[key] === path.join(w.root, name))
  directories(w.root)
  return { workspaceId: path.basename(w.root), threadId, turnId: turnId ?? null }
}
type Raw = { status: "complete" | "missing" | "invalid" | "limit"; bytes: Buffer | null; fingerprint: string }
/** 固定来源，同FD、单链接、有界读取；原文件和目录均不创建或修复。 */
function read(file: string, maximum: number): Raw {
  let fd: number | undefined, mark = ""
  try {
    const parents = directories(path.dirname(file)), expected = fs.lstatSync(file); mark = stamp(expected)
    if (!expected.isFile() || expected.isSymbolicLink() || expected.nlink !== 1) return { status: "invalid", bytes: null, fingerprint: hash("invalid:" + mark) }
    if (expected.size > maximum) return { status: "limit", bytes: null, fingerprint: hash("limit:" + mark) }
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const before = fs.fstatSync(fd); need(stamp(before) === mark)
    const buffer = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < buffer.length && (n = fs.readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += n
    need(length === before.size && stamp(fs.fstatSync(fd)) === mark && stamp(fs.lstatSync(file)) === mark && directories(path.dirname(file)) === parents)
    const bytes = buffer.subarray(0, length); return { status: "complete", bytes, fingerprint: hash(bytes) }
  } catch (e) { const status = (e as NodeJS.ErrnoException).code === "ENOENT" && !mark ? "missing" : "invalid"; return { status, bytes: null, fingerprint: hash(status + ":" + mark) } }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}
const text = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes)
function json(value: string): any {
  const result = JSON.parse(value), stack: (Set<string> | null)[] = []
  for (let i = 0; i < value.length; i++) { if (value[i] === '"') { const start = i; for (i++; i < value.length && value[i] !== '"'; i++) if (value[i] === "\\") i++; let next = i + 1; while (/\s/.test(value[next] ?? "")) next++; if (value[next] === ":") { const keys = stack.at(-1), key = JSON.parse(value.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) } } else if (value[i] === "{" || value[i] === "[") { stack.push(value[i] === "{" ? new Set() : null); need(stack.length <= 64) } else if (value[i] === "}" || value[i] === "]") stack.pop() }
  return result
}
type Kind = keyof NonNullable<DiagnosticsObserved["outcomeRecords"]>
type Row = { kind: Kind; turnId: string | null; status: "completed" | "failed" | "interrupted" | null; commands: number | null; activeMs: number | null; waitingMs: number | null; contextTokens: number | null; limit: boolean }
const kinds = ["turn_completed", "turn_halted", "delivery_created", "delivery_refused"] as const
function row(raw: unknown, threadId: string): Row {
  need(object(raw) && uint(raw.at) && raw.threadId === threadId && kinds.includes(raw.kind) && (raw.turnId == null || uuid(raw.turnId)))
  const number = (value: unknown, multiplier = 1) => { if (value == null) return null; need(uint(value) && uint(value * multiplier)); return value * multiplier }
  need(raw.status == null || ["completed", "failed", "interrupted"].includes(raw.status))
  const tokens = number(raw.tokens)
  return { kind: raw.kind, turnId: raw.turnId ?? null, status: raw.status ?? null, commands: number(raw.commands), activeMs: number(raw.activeSeconds, 1000), waitingMs: number(raw.waitingSeconds, 1000), contextTokens: raw.tokenSource === "codex_context" ? tokens : null, limit: raw.kind === "turn_halted" && ["tokens", "commands", "wallclock", "repeat_error", "memory"].includes(raw.haltKind) }
}
function outcomes(raw: Raw, threadId: string, turnId?: string): { rows: Row[] | null; coverage: DiagnosticsCoverage } {
  if (raw.status !== "complete") return { rows: null, coverage: coverage(raw.status) }
  let content: string
  try { content = text(raw.bytes!) } catch { return { rows: null, coverage: coverage("invalid") } }
  const rows: Row[] = []; let offset = 0, lines = 0, valid = 0, invalid = 0, omitted = 0, limit = false
  while (offset < content.length) {
    const end = content.indexOf("\n", offset)
    if (end === -1) { omitted++; break }
    const line = content.slice(offset, end); offset = end + 1
    if (!line.trim()) continue
    if (++lines > 10000 || Buffer.byteLength(line) > 64 * 1024) { omitted++; limit = true; continue }
    try { const parsed = json(line); if (isObservationRow(parsed)) continue; const value = row(parsed, threadId); valid++; if (turnId === undefined || value.turnId === turnId) rows.push(value) } catch { invalid++ }
  }
  return { rows: valid === 0 && (invalid > 0 || omitted > 0) ? null : rows, coverage: coverage(limit ? "limit" : !valid && invalid ? "invalid" : "partial", rows.length, invalid, omitted) }
}
function environment(): DiagnosticsExport["environment"] {
  const version = typeof Bun === "undefined" ? null : Bun.version
  return { context: "current_gateway", platform: ["darwin", "linux", "win32"].includes(process.platform) ? process.platform as "darwin" | "linux" | "win32" : "other", arch: ["arm64", "x64"].includes(process.arch) ? process.arch as "arm64" | "x64" : "other", bunVersion: typeof version === "string" && version.length <= 80 && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version) ? version : null }
}

export function readDiagnostics(w: WorkspacePaths, threadId: string, turnId?: string): DiagnosticsView {
  try {
    const selected = scope(w, threadId, turnId), facts: unknown[] = []
    const capture = (name: string, file: string, maximum: number) => { const value = read(file, maximum); facts.push([name, value.status, value.fingerprint]); return value }
    const source = capture("outcomes", path.join(w.root, "outcomes", threadId + ".jsonl"), 2 * 1024 * 1024), recorded = outcomes(source, threadId, turnId)
    const usageRaw = capture("usage", path.join(w.root, "usage", threadId + ".json"), 64 * 1024)
    let usage: ReturnType<typeof validateUsageSnapshot>, usageCoverage = coverage(usageRaw.status)
    if (usageRaw.status === "complete") try { usage = validateUsageSnapshot(json(text(usageRaw.bytes!)), threadId); need(usage); usageCoverage = coverage(usage.consumption.source === "unknown" || !usage.consumption.complete || turnId !== undefined && usage.consumption.turnId !== turnId ? "partial" : "complete", 1, 0, 0) } catch { usageCoverage = coverage("invalid") }
    const versions: DiagnosticsVersions = { productDigest: null, instructionSource: "unknown", modelBinding: "unknown", historicalRuntime: "unknown" }
    const instructionRaw = capture("instructions", path.join(w.codexHome, "harness-threads", threadId + ".json"), 256 * 1024)
    let instructionCoverage = coverage(instructionRaw.status)
    if (instructionRaw.status === "complete") try { const value = readThreadInstructions(w, threadId); need(value); versions.productDigest = value.productDigest; versions.instructionSource = value.source; instructionCoverage = coverage(value.productDigest === null ? "partial" : "complete", 1, 0, 0); facts.push(["instructionReferences", hash(JSON.stringify(value))]) } catch (e: any) { instructionCoverage = coverage(e?.code === "instructions_limit" || e?.code === "snapshot_limit" ? "limit" : "invalid") }
    const binding = capture("binding", path.join(w.root, "thread-bindings.json"), 256 * 1024)
    let bindingCoverage = coverage(binding.status)
    if (binding.status === "complete") try {
      const value = json(text(binding.bytes!)); need(object(value)); const entry = Object.hasOwn(value, threadId) ? value[threadId] : null
      if (entry === null) bindingCoverage = coverage("missing")
      else { need(object(entry) && [entry.provider, entry.model].every(v => typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 1000)); versions.modelBinding = "recorded"; bindingCoverage = coverage("complete", 1, 0, 0) }
    } catch { bindingCoverage = coverage("invalid") }
    let answers: DiagnosticsObserved["answers"] = null, answerCoverage = coverage("missing")
    try {
      directories(path.join(w.root, "answer-receipts", threadId))
      const value = readAnswerReceipts(w, threadId), records = value.records.filter(v => turnId === undefined || v.received.source.turnId === turnId)
      facts.push(["answers", hash(JSON.stringify(value))]); answerCoverage = coverage(value.omitted ? "limit" : "complete", records.length, 0, value.omitted)
      answers = { received: records.length, dispatched: records.filter(v => v.dispatch?.rpc.status === "written").length, confirmedSpecs: new Set(records.flatMap(v => v.dispatch?.gateway.status === "returned" && v.dispatch.gateway.confirmedSpecId ? [v.dispatch.gateway.confirmedSpecId] : [])).size, nativeAcknowledgement: "unknown" }
    } catch (e: any) { const status = e?.code === "ENOENT" ? "missing" : e?.code === "answer_limit" ? "limit" : "invalid"; answerCoverage = coverage(status); facts.push(["answers", status]) }
    const covers: DiagnosticsCoverageMap = { outcomes: recorded.coverage, usage: usageCoverage, instructions: instructionCoverage, answers: answerCoverage, modelBinding: bindingCoverage }
    const rows = recorded.rows, outcomeRecords = rows === null ? null : { turn_completed: 0, turn_halted: 0, delivery_created: 0, delivery_refused: 0 }
    if (outcomeRecords) for (const value of rows!) outcomeRecords[value.kind]++
    const complete = (rows ?? []).filter(v => v.kind === "turn_completed" && v.turnId === turnId), ambiguous = complete.length > 1, finished = complete.length === 1 ? complete[0] : undefined
    const timing = turnId !== undefined && usage?.timing?.turnId === turnId ? usage.timing : null
    const observedTurn: DiagnosticsObserved["turn"] = turnId === undefined ? null : { status: ambiguous ? null : finished?.status ?? null, commands: ambiguous ? null : finished?.commands ?? null, activeMs: ambiguous ? null : timing?.activeMs ?? finished?.activeMs ?? null, waitingMs: ambiguous ? null : timing?.waitingMs ?? finished?.waitingMs ?? null, contextTokens: ambiguous ? null : finished?.contextTokens ?? null }
    const applicable = usage !== undefined && (turnId === undefined || usage.consumption.turnId === turnId), reported = applicable && usage!.consumption.source === "provider_reported" && (turnId === undefined ? usage!.consumption.cumulative.total : usage!.consumption.turn.total) !== null
    const observations = projectObservations(source.status === "complete" ? source.bytes : null, threadId, turnId)
    if (source.status !== "complete") observations.coverage = source.status
    const observed: DiagnosticsObserved = { observations, outcomeRecords, outcomeCounting: "record_rows", turn: observedTurn,
      usage: { source: reported ? "provider_snapshot" : "unknown", turn: reported && turnId !== undefined ? counts(usage!.consumption.turn) : empty(), cumulative: reported && turnId === undefined ? counts(usage!.consumption.cumulative) : empty(), recordedComplete: applicable ? usage!.consumption.complete : null, rawRequestsVerified: false, knownRequests: null, unknownRequests: null, pendingRequests: null },
      answers, cpuMs: null, modelMs: null, networkMs: null, repeatedReads: null, apiUsageErrors: null, repairs: null }
    const candidateCauses: DiagnosticsView["candidateCauses"] = []
    if (outcomeRecords && outcomeRecords.delivery_refused > 0) candidateCauses.push({ code: "delivery_rework", evidenceLevel: "candidate" })
    if ((observedTurn?.waitingMs ?? 0) > 0 || turnId === undefined && rows?.some(v => (v.waitingMs ?? 0) > 0)) candidateCauses.push({ code: "waiting_for_decision", evidenceLevel: "candidate" })
    if (rows?.some(v => v.limit)) candidateCauses.push({ code: "limit_reached", evidenceLevel: "candidate" })
    if (Object.values(covers).some(v => v.status !== "complete")) candidateCauses.push({ code: "incomplete_records", evidenceLevel: "candidate" })
    const exportPreview: DiagnosticsExport = { schema: "killstata_diagnostics_export", version: 1, ruleVersion: "s11-a@1", selection: turnId === undefined ? "thread" : "turn", modelAlias: versions.modelBinding === "recorded" ? "model-1" : null, versions, coverage: covers, observed, candidateCauses, reproducedEvidence: [], environment: environment() }
    const snapshotId = hash("KillStata.diagnostics.v1\0" + JSON.stringify([selected, facts, exportPreview]))
    return { schema: "killstata_diagnostics", version: 1, ruleVersion: "s11-a@1", scope: selected, snapshotId, versions, coverage: covers, observed, candidateCauses, reproducedEvidence: [], exportPreview }
  } catch (e) { if (e instanceof DiagnosticsError) throw e; throw new DiagnosticsError("diagnostics_unavailable") }
}

export function exportDiagnostics(w: WorkspacePaths, threadId: string, raw: unknown, turnId?: string): DiagnosticsExport {
  try { need(object(raw) && Object.keys(raw).length === 1 && Object.hasOwn(raw, "snapshotId") && Object.values(Object.getOwnPropertyDescriptors(raw)).every(v => "value" in v) && typeof raw.snapshotId === "string" && /^[a-f0-9]{64}$/.test(raw.snapshotId)) } catch { throw new DiagnosticsError("diagnostics_invalid") }
  const view = readDiagnostics(w, threadId, turnId)
  if (view.snapshotId !== (raw as { snapshotId: string }).snapshotId) throw new DiagnosticsError("diagnostics_changed")
  return view.exportPreview
}
