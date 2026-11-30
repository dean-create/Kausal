// 有界的私有观察事实；不控制研究生命周期，不保存正文或替代用量账本。
import * as fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import type { DiagnosticsObservations } from "../../../packages/contract/src"
import type { WorkspacePaths } from "./workspaces"

const MAX_BYTES = 2 * 1024 * 1024, MAX_ROWS = 10000, MAX_LINE = 16 * 1024, GAP_BYTES = 1024
export const OBSERVATION_FEATURES = ["trusted_state_v1", "upstream_output_limit_v1"] as const
const methods = ["item/tool/call", "item/tool/requestUserInput", "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"]
const tools = ["research_spec", "research_run", "research_deliver", "research_dictionary", "research_inspect", "research_state", "research_methods", "research_report", "unknown"]
const codes = ["none", "usage_missing", "request_aborted", "target_changed_before_fetch", "fetch_failed", "http_4xx", "http_5xx", "http_other", "upstream_stream_failed", "downstream_failed", "downstream_cancelled", "stream_abandoned", "unknown"]
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v))
function need(v: unknown): asserts v { if (!v) throw Error("invalid observation") }
function exact(v: unknown, fields: string): asserts v is Record<string, any> { need(object(v) && JSON.stringify(Reflect.ownKeys(v).sort()) === JSON.stringify(fields.split(" ").filter(Boolean).sort()) && Object.values(Object.getOwnPropertyDescriptors(v)).every(d => "value" in d)) }
const hash = (v: string) => createHash("sha256").update(v).digest("hex")
export type ObservationSource = { kind: "turn"; id: string } | { kind: "item"; id: string } | { kind: "upstream"; id: string } | { kind: "rpc"; rpcInstanceId: string; requestId: string | number; method: string }
export type ObservationInput = { threadId: string; turnId: string; source: ObservationSource; event: string; phase: string; payload: Record<string, unknown> }
type Row = ObservationInput & { schema: "killstata_outcome_event"; version: 2; kind: "observation"; eventId: string; at: number }
function build(input: unknown, at: number): Row {
  exact(input, "threadId turnId source event phase payload"); need(uuid(input.threadId) && uuid(input.turnId) && uint(at))
  const s = input.source; need(object(s)); let source: ObservationSource
  if (s.kind === "rpc") { exact(s, "kind rpcInstanceId requestId method"); need(uuid(s.rpcInstanceId) && (id(s.requestId) || uint(s.requestId)) && methods.includes(s.method)); source = { kind: s.kind, rpcInstanceId: s.rpcInstanceId, requestId: s.requestId, method: s.method } }
  else { exact(s, "kind id"); need(["turn", "item", "upstream"].includes(s.kind) && (s.kind === "item" ? id(s.id) : uuid(s.id))); source = { kind: s.kind, id: s.id } }
  const p = input.payload; need(object(p)); const pick = (fields: string) => Object.fromEntries(fields.split(" ").filter(Boolean).map(k => [k, p[k]]))
  let payload: Record<string, any>; const event = input.event, phase = input.phase
  if (event === "turn" || event === "cancel" || event === "coverage") need(source.kind === "turn" && source.id === input.turnId)
  else if (event === "interaction" || event === "gateway_tool" || event === "trusted_api" || event === "trusted_read") { need(source.kind === "rpc"); if (event === "trusted_api" || event === "trusted_read") need(source.method === "item/tool/call") }
  else need(event === "command" && source.kind === "item" || event === "upstream" && source.kind === "upstream")
  if (event === "turn" && phase === "binding") {
    const fields = "productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256 modeInstructionsSHA256 instructionSource serverVersion"
    exact(p, fields + (Object.hasOwn(p, "bindingSource") || Object.hasOwn(p, "runtimeSource") ? " bindingSource runtimeSource" : ""))
    need(fields.split(" ").slice(0, 6).every(k => p[k] === null || sha(p[k])) && ["new_thread", "fork", "unknown"].includes(p.instructionSource) && (p.serverVersion === null || typeof p.serverVersion === "string" && p.serverVersion.length <= 80 && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(p.serverVersion)))
    if (Object.hasOwn(p, "bindingSource")) need(p.bindingSource === "gateway_requested" && p.runtimeSource === (p.serverVersion === null ? "unknown" : "server_reported"))
    payload = { ...pick(fields), bindingSource: "gateway_requested", runtimeSource: p.serverVersion === null ? "unknown" : "server_reported" }
  } else if (event === "turn" && (phase === "started" || phase === "terminal")) {
    const fields = (phase === "started" ? "collector" : "collector status") + (Object.hasOwn(p, "features") ? " features" : "")
    exact(p, fields); need(["complete", "partial"].includes(p.collector) && (phase === "started" || ["completed", "failed", "interrupted", "unknown"].includes(p.status)))
    if (Object.hasOwn(p, "features")) need(Array.isArray(p.features) && p.features.length <= OBSERVATION_FEATURES.length && new Set(p.features).size === p.features.length && p.features.every((v: any) => OBSERVATION_FEATURES.includes(v)))
    payload = pick(fields); if (Object.hasOwn(p, "features")) payload.features = [...p.features].sort()
  } else if (event === "interaction") {
    need(["requested", "received", "decision", "dispatch", "resolved"].includes(phase)); const fields = phase === "decision" ? "kind choice" : phase === "dispatch" ? "kind status" : phase === "resolved" ? "kind code" : "kind"
    exact(p, fields); need(["question", "command", "fileChange", "permissions", "spec"].includes(p.kind))
    if (phase === "decision") need(["approve", "refuse", "unknown"].includes(p.choice))
    if (phase === "dispatch") need(["written", "failed", "not_attempted"].includes(p.status))
    if (phase === "resolved") need(["core_resolved", "cancelled", "worker_exited"].includes(p.code))
    payload = pick(fields)
  } else if (event === "trusted_api") {
    need(phase === "parameter_rejected"); exact(p, "api code"); need(p.api === "research_state" && p.code === "invalid_parameters"); payload = pick("api code")
  } else if (event === "trusted_read") {
    need(phase === "returned"); exact(p, "api readSHA256"); need(p.api === "research_state" && sha(p.readSHA256)); payload = pick("api readSHA256")
  } else if (event === "gateway_tool") {
    need(phase === "requested" || phase === "terminal"); exact(p, phase === "requested" ? "tool" : "tool success dispatch"); need(tools.includes(p.tool))
    if (phase === "terminal") need((p.success === null || typeof p.success === "boolean") && ["returned", "failed"].includes(p.dispatch)); payload = pick(phase === "requested" ? "tool" : "tool success dispatch")
  } else if (event === "command") {
    need(phase === "started" || phase === "terminal"); exact(p, phase === "started" ? "" : "status exitCode durationMs")
    if (phase === "terminal") need(["completed", "failed", "interrupted", "unknown"].includes(p.status) && (p.exitCode === null || typeof p.exitCode === "number" && Number.isSafeInteger(p.exitCode)) && (p.durationMs === null || uint(p.durationMs))); payload = pick(phase === "started" ? "" : "status exitCode durationMs")
  } else if (event === "cancel") { need(["requested", "ack", "terminal"].includes(phase)); exact(p, phase === "terminal" ? "status" : ""); if (phase === "terminal") need(p.status === "interrupted"); payload = pick(phase === "terminal" ? "status" : "")
  } else if (event === "coverage") { need(phase === "gap" || phase === "limit"); exact(p, "code"); need(p.code === (phase === "limit" ? "limit" : "recording_failed")); payload = pick("code")
  } else {
    need(event === "upstream" && ["observed", "sent", "terminal"].includes(phase)); const response = phase === "terminal" && (Object.hasOwn(p, "responseOutcome") || Object.hasOwn(p, "outputLimitCode")), fields = "requestedModelSHA256 endpointId inputBytes" + (phase === "terminal" ? " outcome reportedTokens elapsedMs code" : "") + (response ? " responseOutcome outputLimitCode" : "")
    exact(p, fields); need(sha(p.requestedModelSHA256) && typeof p.endpointId === "string" && /^endpoint:[a-f0-9]{64}$/.test(p.endpointId) && uint(p.inputBytes))
    if (phase === "terminal") need(["completed", "incomplete", "unknown"].includes(p.outcome) && (p.reportedTokens === null || uint(p.reportedTokens)) && (p.elapsedMs === null || uint(p.elapsedMs)) && codes.includes(p.code) && (p.outcome === "unknown" ? p.reportedTokens === null : uint(p.reportedTokens)))
    if (response) need(["completed", "incomplete", "unknown"].includes(p.responseOutcome) && p.outputLimitCode === (p.responseOutcome === "incomplete" ? "max_output_tokens" : p.responseOutcome === "completed" ? "none" : "unknown") && (p.outcome === "unknown" || p.outcome === p.responseOutcome))
    payload = pick(fields)
  }
  const eventId = hash("KillStata.observation.v2\0" + JSON.stringify([input.threadId, input.turnId, source, event, phase]))
  return { schema: "killstata_outcome_event", version: 2, kind: "observation", eventId, threadId: input.threadId, turnId: input.turnId, at, source, event, phase, payload }
}
export function isObservationRow(value: unknown): boolean { try { return object(value) && (value.schema === "killstata_outcome_event" || value.kind === "observation") } catch { return false } }
const semantic = (r: Row) => JSON.stringify([r.threadId, r.turnId, r.source, r.event, r.phase, r.payload])
function parse(line: string): any {
  const value = JSON.parse(line), keys: (Set<string> | null)[] = []
  for (let i = 0; i < line.length; i++) { if (line[i] === '"') { const start = i; for (i++; i < line.length && line[i] !== '"'; i++) if (line[i] === "\\") i++; let next = i + 1; while (/\s/.test(line[next] ?? "")) next++; if (line[next] === ":") { const set = keys.at(-1), key = JSON.parse(line.slice(start, i + 1)); need(set && !set.has(key)); set.add(key) } } else if (line[i] === "{" || line[i] === "[") { keys.push(line[i] === "{" ? new Set() : null); need(keys.length <= 32) } else if (line[i] === "}" || line[i] === "]") keys.pop() }
  return value
}
function scan(raw: Buffer) {
  const rows: Row[] = []; let invalid = 0, lines = 0, limited = raw.length > MAX_BYTES
  if (limited) return { rows, invalid, lines, limited }
  let text: string; try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw) } catch { return { rows, invalid: 1, lines, limited } }
  let offset = 0
  while (offset < text.length) {
    const end = text.indexOf("\n", offset); if (end === -1) { invalid++; break }
    const line = text.slice(offset, end); offset = end + 1; lines++
    if (lines > MAX_ROWS || Buffer.byteLength(line) > MAX_LINE) { limited = true; continue }
    try { const v = parse(line); if (!isObservationRow(v)) continue; exact(v, "schema version kind eventId threadId turnId at source event phase payload"); need(v.schema === "killstata_outcome_event" && v.version === 2 && v.kind === "observation"); const r = build({ threadId: v.threadId, turnId: v.turnId, source: v.source, event: v.event, phase: v.phase, payload: v.payload }, v.at); need(r.eventId === v.eventId); rows.push(r); if (r.event === "coverage" && r.phase === "limit") limited = true } catch { invalid++ }
  }
  return { rows, invalid, lines, limited }
}
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeMs, s.ctimeMs].join(":")
function parents(dir: string) { let current = path.parse(dir).root; const ids: string[] = []; for (const name of dir.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, name); const s = fs.lstatSync(current); need(s.isDirectory() && !s.isSymbolicLink()); ids.push([s.dev, s.ino, s.mode].join(":")) }; return JSON.stringify(ids) }
type HistoryIndex = { stamp: string; parents: string; lines: number; limited: boolean; ids: Map<string, Set<string>> }
export class ObservationRecorder {
  private indices = new Map<string, HistoryIndex>()
  constructor(private w: WorkspacePaths) {}
  private remember(file: string, index: HistoryIndex) { this.indices.delete(file); this.indices.set(file, index); if (this.indices.size > 8) this.indices.delete(this.indices.keys().next().value!) }
  record(input: unknown): boolean {
    let fd: number | undefined, currentFile: string | undefined
    try {
      const r = build(input, Date.now()), root = this.w.root; need(path.isAbsolute(root) && path.resolve(root) === root && uuid(path.basename(root))); parents(root)
      const dir = path.join(root, "outcomes"); try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
      const parent = parents(dir), file = path.join(dir, r.threadId + ".jsonl"); let before: fs.Stats | undefined
      currentFile = file
      try { before = fs.lstatSync(file); need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1 && before.size <= MAX_BYTES) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
      fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (before ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL), 0o600)
      const opened = fs.fstatSync(fd); need(opened.isFile() && opened.nlink === 1 && opened.size <= MAX_BYTES && (!before || stamp(before) === stamp(opened)))
      let history = this.indices.get(file)
      if (history && (history.stamp !== stamp(opened) || history.parents !== parent)) { this.indices.delete(file); history = undefined }
      const length = opened.size
      if (!history) {
        const data = Buffer.alloc(length + 1); let size = 0, n
        while (size < data.length && (n = fs.readSync(fd, data, size, data.length - size, size)) > 0) size += n
        need(size === length && stamp(fs.fstatSync(fd)) === stamp(opened) && stamp(fs.lstatSync(file)) === stamp(opened) && parents(dir) === parent)
        const parsed = scan(data.subarray(0, size)); if (parsed.invalid) return false
        const ids = new Map<string, Set<string>>()
        for (const row of parsed.rows) { const values = ids.get(row.eventId) ?? new Set<string>(); values.add(semantic(row)); ids.set(row.eventId, values) }
        history = { stamp: stamp(opened), parents: parent, lines: parsed.lines, limited: parsed.limited, ids }
      }
      need(stamp(fs.fstatSync(fd)) === stamp(opened) && stamp(fs.lstatSync(file)) === stamp(opened) && parents(dir) === parent)
      if (history.limited) { this.remember(file, history); return false }
      const value = semantic(r), sameId = history.ids.get(r.eventId), conflict = sameId !== undefined && (sameId.size > 1 || !sameId.has(value))
      if (sameId?.has(value)) { this.remember(file, history); return !conflict }
      let written = r, bytes = Buffer.from(JSON.stringify(written) + "\n"), accepted = !conflict
      need(bytes.length <= MAX_LINE)
      if (length + bytes.length > MAX_BYTES - GAP_BYTES || history.lines + 1 > MAX_ROWS - 1) {
        written = build({ threadId: r.threadId, turnId: r.turnId, source: { kind: "turn", id: r.turnId }, event: "coverage", phase: "limit", payload: { code: "limit" } }, r.at); bytes = Buffer.from(JSON.stringify(written) + "\n"); accepted = false
        if (length + bytes.length > MAX_BYTES || history.lines + 1 > MAX_ROWS) return false
      }
      let offset = 0; while (offset < bytes.length) { const written = fs.writeSync(fd, bytes, offset, bytes.length - offset); need(written > 0); offset += written }; fs.fsyncSync(fd)
      const after = fs.fstatSync(fd); need(after.dev === opened.dev && after.ino === opened.ino && after.size === length + bytes.length && after.nlink === 1 && stamp(after) === stamp(fs.lstatSync(file)) && parents(dir) === parent)
      const values = history.ids.get(written.eventId) ?? new Set<string>(); values.add(semantic(written)); history.ids.set(written.eventId, values)
      history.stamp = stamp(after); history.lines++; history.limited = written.event === "coverage" && written.phase === "limit"; this.remember(file, history)
      return accepted
    } catch { if (currentFile) this.indices.delete(currentFile); else this.indices.clear(); return false } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch { if (currentFile) this.indices.delete(currentFile) } }
  }
}

export function projectObservations(raw: Buffer | null, threadId: string, turnId?: string): DiagnosticsObservations {
  const names = ["questions", "answersReceived", "localApprovals", "localRefusals", "gatewayTools", "gatewayToolFailures", "commands", "failedCommands", "cancelRequested", "cancelAcknowledged", "cancelCompleted", "upstreamObserved", "upstreamAttempts", "upstreamKnown", "upstreamUnknown"] as const
  const extraNames = ["apiParameterRejects", "trustedStateReads", "repeatedTrustedStateReads", "upstreamOutputLimits"] as const
  const counts = Object.fromEntries([...names, ...extraNames].map(n => [n, null])) as DiagnosticsObservations["counts"]
  const result: DiagnosticsObservations = { coverage: "missing", counting: "unique_observed_events", uniqueEvents: null, duplicateRows: 0, conflicts: 0, invalidRows: 0, counts, commandDurationMs: null, upstreamElapsedMs: null, reportedTokens: null, versions: { instructions: "unknown", runtime: "unknown", routing: "unknown" } }
  if (!uuid(threadId) || turnId !== undefined && !uuid(turnId) || raw !== null && !Buffer.isBuffer(raw)) { result.coverage = "invalid"; result.invalidRows = 1; return result }; if (raw === null) return result
  const parsed = scan(raw); result.invalidRows = parsed.invalid
  const unique = new Map<string, Row>(), conflicts = new Set<string>()
  for (const r of parsed.rows) { if (r.threadId !== threadId) { result.invalidRows++; continue }; if (turnId !== undefined && r.turnId !== turnId) continue; const prior = unique.get(r.eventId); if (!prior) unique.set(r.eventId, r); else if (semantic(prior) === semantic(r)) result.duplicateRows++; else conflicts.add(r.eventId) }
  result.conflicts = conflicts.size; for (const key of conflicts) unique.delete(key)
  if (!unique.size) { result.coverage = parsed.limited ? "limit" : result.invalidRows || result.conflicts ? "invalid" : "missing"; return result }
  result.uniqueEvents = unique.size
  const rows = [...unique.values()], turns = new Set(rows.map(r => r.turnId)), requests = new Map<string, Row[]>()
  for (const r of rows) if (r.event === "upstream") { const key = r.turnId + ":" + JSON.stringify(r.source), list = requests.get(key) ?? []; list.push(r); requests.set(key, list) }
  const requestsClosed = [...requests.values()].every(list => list.some(r => r.phase === "observed") && list.some(r => r.phase === "terminal" && (r.payload.outcome === "unknown" || list.some(s => s.phase === "sent"))))
  const complete = requestsClosed && !parsed.limited && !result.invalidRows && !result.conflicts && !rows.some(r => r.event === "coverage") && [...turns].every(t => rows.some(r => r.turnId === t && r.event === "turn" && r.phase === "started" && r.payload.collector === "complete") && rows.some(r => r.turnId === t && r.event === "turn" && r.phase === "terminal" && r.payload.collector === "complete"))
  result.coverage = parsed.limited ? "limit" : complete ? "complete" : "partial"
  const inc = (name: typeof names[number] | typeof extraNames[number]) => { const next = (counts[name] ?? 0) + 1; if (uint(next)) counts[name] = next }
  const overflow = new Set<string>()
  const sum = (key: "commandDurationMs" | "upstreamElapsedMs" | "reportedTokens", n: unknown) => { if (uint(n) && !overflow.has(key)) { const next = (result[key] ?? 0) + n; result[key] = uint(next) ? next : null; if (!uint(next)) overflow.add(key) } }
  const readKeys = new Set<string>()
  if (!result.conflicts) for (const r of rows) {
    const p = r.payload
    if (r.event === "trusted_api") inc("apiParameterRejects")
    if (r.event === "trusted_read") { inc("trustedStateReads"); const key = r.turnId + ":" + p.readSHA256; if (readKeys.has(key)) inc("repeatedTrustedStateReads"); readKeys.add(key) }
    if (r.event === "interaction") { if (r.phase === "requested" && p.kind === "question") inc("questions"); if (r.phase === "received") inc("answersReceived"); if (r.phase === "decision" && p.choice === "approve") inc("localApprovals"); if (r.phase === "decision" && p.choice === "refuse") inc("localRefusals") }
    if (r.event === "gateway_tool") { if (r.phase === "requested") inc("gatewayTools"); if (r.phase === "terminal" && (p.success === false || p.dispatch === "failed")) inc("gatewayToolFailures") }
    if (r.event === "command") { if (r.phase === "started") inc("commands"); if (r.phase === "terminal") { if (p.status === "failed" || typeof p.exitCode === "number" && p.exitCode !== 0) inc("failedCommands"); sum("commandDurationMs", p.durationMs) } }
    if (r.event === "cancel") inc(r.phase === "requested" ? "cancelRequested" : r.phase === "ack" ? "cancelAcknowledged" : "cancelCompleted")
    if (r.event === "upstream") { if (r.phase === "observed") inc("upstreamObserved"); if (r.phase === "sent") inc("upstreamAttempts"); if (r.phase === "terminal") { inc(p.outcome === "unknown" ? "upstreamUnknown" : "upstreamKnown"); sum("upstreamElapsedMs", p.elapsedMs); sum("reportedTokens", p.reportedTokens); if (p.responseOutcome === "incomplete" && p.outputLimitCode === "max_output_tokens") inc("upstreamOutputLimits") } }
  }
  if (complete) for (const name of names) counts[name] ??= 0
  const covered = (feature: typeof OBSERVATION_FEATURES[number]) => complete && [...turns].every(t => ["started", "terminal"].every(phase => rows.some(r => r.turnId === t && r.event === "turn" && r.phase === phase && Array.isArray(r.payload.features) && r.payload.features.includes(feature))))
  if (covered("trusted_state_v1")) for (const name of ["apiParameterRejects", "trustedStateReads", "repeatedTrustedStateReads"] as const) counts[name] ??= 0
  if (covered("upstream_output_limit_v1") && rows.filter(r => r.event === "upstream" && r.phase === "terminal").every(r => r.payload.responseOutcome === "completed" || r.payload.responseOutcome === "incomplete")) counts.upstreamOutputLimits ??= 0
  const starts = rows.filter(r => r.event === "command" && r.phase === "started"), ends = rows.filter(r => r.event === "command" && r.phase === "terminal")
  if (!complete || !ends.length || starts.length !== ends.length || !ends.every(r => uint(r.payload.durationMs) && starts.some(s => s.turnId === r.turnId && JSON.stringify(s.source) === JSON.stringify(r.source)))) result.commandDurationMs = null
  const measuredUpstream = complete && requests.size > 0 && [...requests.values()].every(list => list.some(r => r.phase === "sent") && list.some(r => r.phase === "terminal" && r.payload.outcome !== "unknown" && uint(r.payload.reportedTokens) && uint(r.payload.elapsedMs)))
  if (!measuredUpstream) { result.reportedTokens = null; result.upstreamElapsedMs = null }
  const bindings = rows.filter(r => r.event === "turn" && r.phase === "binding"), routes = rows.filter(r => r.event === "upstream")
  const instructions = new Set(bindings.filter(r => r.payload.instructionSource !== "unknown").map(r => JSON.stringify([r.payload.productDigest, r.payload.contextDigest, r.payload.baseInstructionsSHA256, r.payload.developerInstructionsSHA256, r.payload.conventionsSHA256, r.payload.modeInstructionsSHA256])))
  const runtimes = new Set(bindings.map(r => r.payload.serverVersion).filter(v => v !== null)), routing = new Set(routes.map(r => JSON.stringify([r.payload.requestedModelSHA256, r.payload.endpointId])))
  result.versions = { instructions: instructions.size > 1 ? "mixed" : instructions.size === 1 && bindings.every(r => r.payload.instructionSource !== "unknown") ? "recorded" : "unknown", runtime: runtimes.size > 1 ? "mixed" : runtimes.size === 1 && bindings.every(r => r.payload.serverVersion !== null) ? "server_reported" : "unknown", routing: routing.size > 1 ? "mixed" : routing.size === 1 ? "recorded" : "unknown" }
  return result
}
