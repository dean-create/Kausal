// Fixed trusted local commands only; this report never authorizes candidate execution.
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { paths } from "../../apps/gateway/src/config"
import { startMethodCheckWorker } from "../../apps/gateway/src/method-check-worker"

const MODES = ["fork", "spawn", "cpu", "file"] as const
type Mode = typeof MODES[number]
type Observation = "not_run" | "blocked" | "allowed" | "enforced" | "not_enforced" | "unavailable"
type ModeReport = { observation: Observation; exitCode: number | null; reasonCode: string; childWaited: boolean | null; commandCompleted: boolean }
export type ResourceCanaryReport = {
  schema: "killstata_resource_capability"; version: 1; checkId: string; scriptSHA256: string | null; pythonSHA256: string | null
  scope: "fixed_trusted_commands"; outcome: "observed" | "unavailable" | "cancelled" | "timed_out"; reasonCode: string
  modes: Record<Mode, ModeReport>; capabilities: { forkBlocked: boolean | null; spawnBlocked: boolean | null; cpuHardLimit: boolean | null; fileLimit: boolean | null }
  cleanup: "confirmed" | "unconfirmed"; authority: "none"; unverified: string[]
}
type Options = { signal?: AbortSignal; isCurrent?: () => boolean }
const LIMIT = 200_000, FILE_LIMIT = 1024*1024, DEADLINE = 60_000
const FRAME_FIELDS = "schema version mode event result reason soft hard attempted childCreated childWaited childExitCode bytes cpuSeconds".split(" ")
const REASONS = "canary_error resource_unavailable unsupported_platform root_forbidden unsafe_workdir fork_denied spawn_denied fork_allowed spawn_allowed child_wait_failed limit_armed soft_signal cpu_limit_not_enforced cpu_limit_not_observed file_limit_enforced file_limit_not_enforced canary_io".split(" ")
let running = false
class CanaryError extends Error { constructor(readonly code: string) { super(code) } }
function need(ok: unknown, code = "canary_output_invalid"): asserts ok { if (!ok) throw new CanaryError(code) }
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const hash = (raw: Buffer) => createHash("sha256").update(raw).digest("hex")
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeMs, s.ctimeMs].join(":")
function directories(directory: string) {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory, "source_changed")
  let cursor = path.parse(directory).root
  const identities = []
  for (const part of ["", ...directory.slice(cursor.length).split(path.sep).filter(Boolean)]) {
    if (part) cursor = path.join(cursor, part)
    const stat = fs.lstatSync(cursor); need(stat.isDirectory() && !stat.isSymbolicLink(), "source_changed")
    identities.push([stat.dev, stat.ino])
  }
  return JSON.stringify(identities)
}
function stable(file: string, maximum: number, mode?: number) {
  const parents = directories(path.dirname(file)), before = fs.lstatSync(file)
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1 && before.size <= maximum && (mode === undefined || (before.mode & 0o777) === mode), "source_changed")
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    need(stamp(before) === stamp(fs.fstatSync(fd)), "source_changed")
    const raw = fs.readFileSync(fd)
    need(raw.length === before.size && stamp(before) === stamp(fs.fstatSync(fd)) && stamp(before) === stamp(fs.lstatSync(file)) && directories(path.dirname(file)) === parents, "source_changed")
    return { raw, sha256: hash(raw), stamp: stamp(before), parents }
  } finally { fs.closeSync(fd) }
}
function parseFrames(raw: string, mode: Mode) {
  need(Buffer.byteLength(raw) <= LIMIT && Buffer.from(raw).toString("utf8") === raw)
  const lines = raw.trim().split("\n"); need(lines.length > 0 && lines.length <= 3)
  return lines.map(line => {
    const f = JSON.parse(line)
    need(object(f) && Object.keys(f).length === FRAME_FIELDS.length && FRAME_FIELDS.every(k => Object.hasOwn(f, k)))
    const keys = [...line.matchAll(/"((?:\\.|[^"\\])*)"\s*:/g)].map(match => JSON.parse('"'+match[1]+'"'))
    need(keys.length === FRAME_FIELDS.length && new Set(keys).size === keys.length)
    need(f.schema === "killstata_offline_resource_canary" && f.version === 1 && f.mode === mode && ["armed", "soft", "result"].includes(f.event)
      && [null, "blocked", "allowed", "enforced", "not_enforced", "not_observed", "unavailable"].includes(f.result) && REASONS.includes(f.reason))
    need(["attempted", "childCreated", "childWaited"].every(k => typeof f[k] === "boolean") && ["soft", "hard", "bytes"].every(k => f[k] === null || uint(f[k])))
    need(f.childExitCode === null || typeof f.childExitCode === "number" && Number.isSafeInteger(f.childExitCode) && Math.abs(f.childExitCode) <= 255)
    need(f.cpuSeconds === null || typeof f.cpuSeconds === "number" && Number.isFinite(f.cpuSeconds) && f.cpuSeconds >= 0 && f.cpuSeconds <= 60)
    return f
  })
}
function observe(mode: Mode, result: { exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }): ModeReport {
  need(typeof result.stdout === "string" && typeof result.stderr === "string" && Buffer.byteLength(result.stderr) <= LIMIT && result.stderr === "")
  need(typeof result.exitCode === "number" && Number.isInteger(result.exitCode) && Math.abs(result.exitCode) <= 255, "command_terminal_invalid")
  const frames = parseFrames(result.stdout, mode), last = frames.at(-1)!
  if (frames.some(f => f.childCreated && !f.childWaited)) throw new CanaryError("child_cleanup_unconfirmed")
  const base = { exitCode: result.exitCode, childWaited: last.childCreated ? last.childWaited : null, commandCompleted: true }
  if (frames.length === 1 && last.event === "result" && last.result === "unavailable" && result.exitCode === 0)
    return { ...base, observation: "unavailable", reasonCode: last.reason }
  if (mode === "fork" || mode === "spawn") {
    need(frames.length === 1 && last.event === "result" && result.exitCode === 0 && last.soft === 0 && last.hard === 0 && last.attempted)
    need(last.result === "blocked" && !last.childCreated && !last.childWaited && last.reason === mode+"_denied"
      || last.result === "allowed" && last.childCreated && last.childWaited && last.childExitCode !== null && last.reason === mode+"_allowed")
    return { ...base, observation: last.result, reasonCode: last.reason }
  }
  if (mode === "cpu") {
    const armed = frames[0]!, soft = frames[1]
    need(armed.event === "armed" && armed.result === null && armed.reason === "limit_armed" && frames.every(f => f.soft === 1 && f.hard === 2 && f.attempted && !f.childCreated))
    if (result.exitCode === 137) {
      if (frames.length === 2 && soft !== undefined && soft.event === "soft" && soft.result === null && soft.reason === "soft_signal" && soft.cpuSeconds !== null)
        return { ...base, observation: "enforced", reasonCode: "cpu_hard_terminal_observed" }
      return { ...base, observation: "unavailable", reasonCode: "cpu_terminal_not_proven" }
    }
    need(result.exitCode === 0 && last.event === "result" && ["not_enforced", "not_observed"].includes(last.result) && last.reason === "cpu_limit_"+last.result)
    if (last.result === "not_enforced") { need(last.cpuSeconds >= 2.25); return { ...base, observation: "not_enforced", reasonCode: last.reason } }
    return { ...base, observation: "unavailable", reasonCode: last.reason }
  }
  need(frames.length === 1 && last.event === "result" && result.exitCode === 0 && last.soft === FILE_LIMIT && last.hard === FILE_LIMIT && last.attempted && !last.childCreated)
  need(last.result === "enforced" && last.bytes === FILE_LIMIT && last.reason === "file_limit_enforced"
    || last.result === "not_enforced" && last.bytes === FILE_LIMIT+1 && last.reason === "file_limit_not_enforced")
  return { ...base, observation: last.result, reasonCode: last.reason }
}
function reason(error: unknown) {
  if (error instanceof CanaryError) return error.code
  const code = object(error) ? error.code : undefined
  return code === "method_check_cleanup_unconfirmed" ? "cleanup_unconfirmed" : code === "method_check_model_request" ? "model_request"
    : code === "verification_cancelled" ? "cancelled" : code === "verification_changed" ? "source_changed" : "canary_unavailable"
}
const nullCaps = () => ({ forkBlocked: null, spawnBlocked: null, cpuHardLimit: null, fileLimit: null })

export async function runResourceCanary(options: Options = {}): Promise<ResourceCanaryReport> {
  const report: ResourceCanaryReport = { schema: "killstata_resource_capability", version: 1, checkId: randomUUID(), scriptSHA256: null, pythonSHA256: null,
    scope: "fixed_trusted_commands", outcome: "unavailable", reasonCode: "not_started", modes: Object.fromEntries(MODES.map(mode => [mode, { observation: "not_run", exitCode: null, reasonCode: "not_started", childWaited: null, commandCompleted: false }])) as Record<Mode, ModeReport>,
    capabilities: nullCaps(), cleanup: "confirmed", authority: "none", unverified: ["narrow_environment", "filesystem_isolation", "temporary_directory", "scientific_threads", "arbitrary_descendants"] }
  if (!object(options) || Object.keys(options).some(k => !["signal", "isCurrent"].includes(k)) || options.signal !== undefined && !(options.signal instanceof AbortSignal) || options.isCurrent !== undefined && typeof options.isCurrent !== "function") { report.reasonCode = "invalid_options"; return report }
  if (running) { report.reasonCode = "already_running"; return report }
  if (!["darwin", "linux"].includes(process.platform) || process.geteuid?.() === 0) { report.reasonCode = "unsupported_platform_or_root"; return report }
  running = true
  const controller = new AbortController(), deadline = Date.now()+DEADLINE, data = paths.data, python = paths.python
  let handle: Awaited<ReturnType<typeof startMethodCheckWorker>> | undefined, mode: Mode | undefined, failure: string | undefined, timedOut = false, childUnknown = false
  let staged = "", scriptFile = "", binaryFile = "", sourcePin: ReturnType<typeof stable>, binaryPin: ReturnType<typeof stable>, stagePin: ReturnType<typeof stable>, stageIdentity = ""
  const abort = () => controller.abort(), timer = setTimeout(() => { timedOut = true; controller.abort() }, DEADLINE)
  options.signal?.addEventListener("abort", abort, { once: true }); if (options.signal?.aborted) controller.abort()
  const active = () => {
    if (Date.now() >= deadline) { timedOut = true; controller.abort() }
    if (timedOut) throw new CanaryError("timed_out")
    if (controller.signal.aborted) throw new CanaryError("cancelled")
    let current: unknown = true
    try { current = options.isCurrent?.() ?? true; if (current instanceof Promise) void current.catch(() => {}) } catch { current = false }
    need(current === true && paths.data === data && paths.python === python, "source_changed")
    return true
  }
  const check = () => {
    active()
    for (const [file, previous, maximum] of [[scriptFile, sourcePin, 65536], [binaryFile, binaryPin, 256*1024*1024], ...(staged ? [[staged, stagePin, 65536]] : [])] as [string, ReturnType<typeof stable>, number][]) {
      const next = stable(file, maximum, file === staged ? 0o444 : undefined)
      need(next.sha256 === previous.sha256 && next.stamp === previous.stamp && next.parents === previous.parents, "source_changed")
    }
    need(fs.realpathSync(python) === binaryFile, "source_changed")
    if (handle) need(directories(handle.worker.paths.inputs) === stageIdentity && fs.readdirSync(handle.worker.paths.inputs).sort().join("\0") === "offline_resource_canary.py", "source_changed")
  }
  try {
    active(); scriptFile = path.join(import.meta.dir, "offline_resource_canary.py"); sourcePin = stable(scriptFile, 65536)
    need(path.isAbsolute(python), "canary_unavailable"); binaryFile = fs.realpathSync(python); binaryPin = stable(binaryFile, 256*1024*1024)
    report.scriptSHA256 = sourcePin.sha256; report.pythonSHA256 = binaryPin.sha256
    handle = await startMethodCheckWorker(report.checkId, []); active(); report.cleanup = "unconfirmed"
    const w = handle.worker.paths, root = path.join(data, "probes", report.checkId)
    need(w.root === root && w.inputs === path.join(root, "inputs") && w.repro === path.join(root, "repro") && w.codexHome === path.join(root, "codex-home"), "source_changed")
    directories(w.inputs); directories(w.repro); staged = path.join(w.inputs, "offline_resource_canary.py")
    fs.writeFileSync(staged, sourcePin.raw, { flag: "wx", mode: 0o444 }); fs.chmodSync(staged, 0o444); stagePin = stable(staged, 65536, 0o444); stageIdentity = directories(w.inputs)
    for (mode of MODES) {
      check(); handle.assertNoModelRequests()
      const result = await handle.worker.runVerificationCommand([python, "-I", "-B", staged, mode], w.repro,
        { PYTHONPATH: "", KILLSTATA_ENGINE_METHOD_ROOT: "", PYTHONDONTWRITEBYTECODE: "1" }, Math.max(1, Math.min(10_000, deadline-Date.now())), controller.signal, active)
      report.modes[mode].exitCode = typeof result.exitCode === "number" && Number.isInteger(result.exitCode) ? result.exitCode : null
      report.modes[mode].commandCompleted = typeof result.exitCode === "number" && Number.isInteger(result.exitCode)
      check(); handle.assertNoModelRequests(); if (result.timedOut) throw new CanaryError("timed_out")
      report.modes[mode] = observe(mode, result)
    }
  } catch (error) {
    const caught = reason(error)
    failure = ["cleanup_unconfirmed", "child_cleanup_unconfirmed"].includes(caught) ? caught : timedOut ? "timed_out" : controller.signal.aborted ? "cancelled" : caught
    childUnknown = ["cleanup_unconfirmed", "child_cleanup_unconfirmed"].includes(failure)
    if (childUnknown) report.cleanup = "unconfirmed"
    if (mode) report.modes[mode] = { ...report.modes[mode], observation: "unavailable", reasonCode: failure }
  } finally {
    try { await handle?.close(); if (!childUnknown) report.cleanup = "confirmed" } catch { failure = "cleanup_unconfirmed"; report.cleanup = "unconfirmed" }
    try { handle?.assertNoModelRequests() } catch { failure ??= "model_request" }
    clearTimeout(timer); options.signal?.removeEventListener("abort", abort); running = false
  }
  if (!failure) {
    try {
      check()
      const observation = report.modes.file.observation
      if (observation === "enforced" || observation === "not_enforced") {
        const file = path.join(handle!.worker.paths.repro, "resource-canary-file.bin"), stat = fs.lstatSync(file)
        need(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === (observation === "enforced" ? FILE_LIMIT : FILE_LIMIT+1), "file_evidence_invalid")
      }
    } catch (error) {
      failure = reason(error)
      report.modes.file = { ...report.modes.file, observation: "unavailable", reasonCode: failure }
    }
  }
  if (report.cleanup === "confirmed" && !failure) {
    const cap = (observed: Observation, yes: Observation, no: Observation): boolean | null => observed === yes ? true : observed === no ? false : null
    report.capabilities = { forkBlocked: cap(report.modes.fork.observation, "blocked", "allowed"), spawnBlocked: cap(report.modes.spawn.observation, "blocked", "allowed"),
      cpuHardLimit: cap(report.modes.cpu.observation, "enforced", "not_enforced"), fileLimit: cap(report.modes.file.observation, "enforced", "not_enforced") }
  }
  report.outcome = failure === "cancelled" ? "cancelled" : failure === "timed_out" ? "timed_out" : failure || MODES.some(key => report.modes[key].observation === "unavailable" || report.modes[key].observation === "not_run") ? "unavailable" : "observed"
  report.reasonCode = failure ?? (report.outcome === "observed" ? "fixed_commands_observed" : "capability_not_observed")
  return report
}
