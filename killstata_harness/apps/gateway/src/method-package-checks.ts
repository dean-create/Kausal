// Explicit local self-checks use their own probe; no research data or execution approval is inherited.
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import path from "node:path"
import { finalizeFileMode, isSecureFileStat, SAFE_READ_OPEN_FLAGS, SAFE_WRITE_EXCL_FLAGS, safeFchmodSync } from "./lib/file-safety"
import type { MethodCheckRecord } from "../../../packages/contract/src/method-package"
import { paths } from "./config"
import { pythonReadRoots } from "./env"
import { MethodCheckError, methodEnvironmentFingerprint, readIndependentMethodControls, readMethodCheckRecords, saveMethodCheckRecord, type MethodCheckEvidence, type MethodEnvironmentPin } from "./method-check-records"
import { startMethodCheckWorker } from "./method-check-worker"
import { readMethodAsset, readMethodVersion } from "./method-packages"
import type { WorkspacePaths } from "./workspaces"
import { parseArFResultText } from "../../../packages/contract/src/arci"
import { compareArFResults } from "./arci-comparison"
import { AR_F_CASE_IDS, AR_F_PARAMETERS, AR_F_QUALIFIER, arFQualificationCase, arFQualificationReference, supportsArFQualification } from "./method-ar-f-oracle"
import type { RuntimeOracleId } from "./verification-report"
import type { OracleVerificationRecord, OracleVerificationRequest, RuntimeOracleMethod, VerificationService } from "./verifications"

export const RUNTIME_ORACLE_VALIDATOR_REFS: Readonly<Record<string, Readonly<{ method: RuntimeOracleMethod; oracleId: RuntimeOracleId }>>> = Object.freeze({
  "did-static@1": Object.freeze({ method: "did_static", oracleId: "builtin-did-static-v1" }),
  "did2s-gmm@1": Object.freeze({ method: "did2s", oracleId: "builtin-did2s-v1" }),
  "iv-2sls@1": Object.freeze({ method: "iv_2sls", oracleId: "builtin-iv-2sls-v1" }),
  "iv-test@1": Object.freeze({ method: "iv_test", oracleId: "builtin-iv-2sls-v1" }),
  "rdd-sharp@1": Object.freeze({ method: "rdd_sharp", oracleId: "builtin-rdd-sharp-v1" }),
  "psm-matching@1": Object.freeze({ method: "psm_matching", oracleId: "builtin-psm-matching-v1" }),
  "ols-free@1": Object.freeze({ method: "free_ols", oracleId: "builtin-free-ols-v1" }),
})

export function resolveRuntimeOracleRef(ref: { id: string; version: string } | null | undefined): { method: RuntimeOracleMethod; oracleId: RuntimeOracleId } | null {
  if (!ref || typeof ref.id !== "string" || typeof ref.version !== "string") return null
  const key = `${ref.id}@${ref.version}`
  return Object.hasOwn(RUNTIME_ORACLE_VALIDATOR_REFS, key) ? RUNTIME_ORACLE_VALIDATOR_REFS[key]! : null
}

export function supportsRuntimeOracle(ref: { id: string; version: string } | null | undefined): boolean {
  return resolveRuntimeOracleRef(ref) !== null
}

export async function verifyMethodArtifactWithOracle(
  service: VerificationService,
  threadId: string,
  validatorRef: { id: string; version: string } | null | undefined,
  input: Omit<OracleVerificationRequest, "method">,
  options?: { signal?: AbortSignal; isCurrent?: () => boolean },
): Promise<OracleVerificationRecord> {
  const resolved = resolveRuntimeOracleRef(validatorRef)
  need(resolved, "method_check_invalid")
  return service.verifyOracle(threadId, { ...input, method: resolved.method }, options)
}

export { MethodCheckError } from "./method-check-records"
type Options = { signal?: AbortSignal; isCurrent?: () => boolean }
const running = new Set<string>(), LIMIT = 200000, META = 2 * 1024 * 1024, BINARY = 256 * 1024 * 1024, DEADLINE = 60000
const uuid = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const digest = (v: any): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const object = (v: any): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v)
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function need(v: unknown, code: MethodCheckError["code"] = "method_check_output_invalid"): asserts v { if (!v) throw new MethodCheckError(code) }
function fields(v: any, names: string) { const keys = names.split(" "); need(object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k))); return v }
const normalizedName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-")
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs, s.nlink].join(":")
function directories(directory: string, create = false): string {
  need(path.isAbsolute(directory) && path.resolve(directory) === directory, "method_check_changed"); let current = path.parse(directory).root; const result: string[] = []
  for (const name of ["", ...directory.slice(current.length).split(path.sep).filter(Boolean)]) {
    if (name) { const aliases = readdirSync(current).filter(item => item.normalize("NFKC").toLowerCase() === name.normalize("NFKC").toLowerCase()); need(aliases.length === 0 && create || aliases.length === 1 && aliases[0] === name, "method_check_changed"); current = path.join(current, name) }
    let s: Stats; try { s = lstatSync(current) } catch (e) { if (!create || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e; mkdirSync(current, { mode: 0o700 }); s = lstatSync(current) }
    need(s.isDirectory() && !s.isSymbolicLink(), "method_check_changed"); result.push(current + "\0" + s.dev + ":" + s.ino)
  }
  return JSON.stringify(result)
}
function stable(file: string, maximum: number, mode: number | null = null) {
  const parents = directories(path.dirname(file)), before = lstatSync(file); need(isSecureFileStat(before, mode) && before.size <= maximum, "method_check_changed")
  const fd = openSync(file, SAFE_READ_OPEN_FLAGS)
  try { need(stamp(before) === stamp(fstatSync(fd)), "method_check_changed"); const raw = Buffer.alloc(before.size + 1); let length = 0, n; while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n; need(length === before.size && stamp(before) === stamp(fstatSync(fd)) && stamp(before) === stamp(lstatSync(file)) && parents === directories(path.dirname(file)), "method_check_changed"); const bytes = raw.subarray(0, length); return { raw: bytes, sha256: hash(bytes), bytes: length, stamp: stamp(before), parents, maximum, mode } } finally { closeSync(fd) }
}
type Frozen = ReturnType<typeof stable>
type Pins = Map<string, Frozen>
function recheck(pins: Pins) { try { for (const [file, previous] of pins) { const current = stable(file, previous.maximum, previous.mode); need(current.stamp === previous.stamp && current.parents === previous.parents && current.sha256 === previous.sha256 && current.bytes === previous.bytes, "method_check_changed") } } catch { throw new MethodCheckError("method_check_changed") } }
function json(raw: string): any {
  need(Buffer.byteLength(raw) <= LIMIT && Buffer.from(raw).toString("utf8") === raw); const value = JSON.parse(raw), stack: (Set<string> | null)[] = []
  for (let i = 0; i < raw.length; i++) { if (raw[i] === '"') { const start = i; for (i++; i < raw.length && raw[i] !== '"'; i++) if (raw[i] === "\\") i++; let next = i + 1; while (/\s/.test(raw[next] ?? "")) next++; if (raw[next] === ":") { const keys = stack.at(-1), key = JSON.parse(raw.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) } } else if (raw[i] === "{" || raw[i] === "[") { stack.push(raw[i] === "{" ? new Set() : null); need(stack.length <= 32) } else if (raw[i] === "}" || raw[i] === "]") stack.pop() }
  const finite = (v: any): void => { if (typeof v === "number") need(Number.isFinite(v)); else if (typeof v === "string") need(Buffer.from(v).toString("utf8") === v); else if (Array.isArray(v)) v.forEach(finite); else if (object(v)) Object.values(v).forEach(finite) }; finite(value); return value
}
function workspace(w: WorkspacePaths) {
  need(object(w) && typeof w.root === "string" && path.isAbsolute(w.root) && path.resolve(w.root) === w.root && uuid(path.basename(w.root)), "method_check_invalid")
  for (const key of ["inputs", "outputs", "repro", "deliveries"] as const) need(w[key] === path.join(w.root, key), "method_check_invalid"); need(w.codexHome === path.join(w.root, "codex-home"), "method_check_invalid")
  const file = path.join(w.root, "workspace.json"), frozen = stable(file, 16384); need(JSON.parse(frozen.raw.toString("utf8")).id === path.basename(w.root), "method_check_changed"); return new Map([[file, frozen]])
}
function source(packageId: string, contentHash: string) {
  const value = readMethodVersion(packageId, contentHash), directory = path.join(paths.data, "method-packages", packageId, "versions", contentHash), file = path.join(directory, "manifest.json"), manifest = stable(file, META, 0o600), pins: Pins = new Map([[file, manifest]]), assets = new Map<string, Buffer>()
  const expected = ["manifest.json", ...value.draft.files.map(ref => ref.path)], identity = tree(directory, expected)
  need(same(JSON.parse(manifest.raw.toString("utf8")), value), "method_check_changed")
  for (const ref of value.draft.files) { const raw = Buffer.from(readMethodAsset(packageId, contentHash, ref.path)), assetFile = path.join(directory, ref.path), frozen = stable(assetFile, 512 * 1024, 0o600); need(frozen.sha256 === ref.sha256 && frozen.bytes === ref.bytes && frozen.raw.equals(raw), "method_check_changed"); pins.set(assetFile, frozen); assets.set(ref.path, raw) }
  recheck(pins); need(tree(directory, expected) === identity, "method_check_changed"); return { value, manifest: manifest.raw, assets, pins, directory, expected, identity }
}
function write(file: string, raw: Buffer) {
  directories(path.dirname(file), true); const fd = openSync(file, SAFE_WRITE_EXCL_FLAGS, 0o444)
  try { writeFileSync(fd, raw); safeFchmodSync(fd, 0o444) } finally { closeSync(fd) }
  finalizeFileMode(file, 0o444)
  const frozen = stable(file, META, 0o444); need(frozen.sha256 === hash(raw), "method_check_changed"); return frozen
}
function tree(directory: string, expected: string[]) {
  const files = new Set(expected), folders = new Set<string>(), identities: string[] = []
  for (const file of expected) { let parent = path.posix.dirname(file); while (parent !== ".") { folders.add(parent); parent = path.posix.dirname(parent) } }
  const walk = (root: string, prefix: string) => { identities.push(prefix + directories(root)); for (const name of readdirSync(root).sort()) { const rel = prefix + name, file = path.join(root, name), s = lstatSync(file); if (s.isDirectory() && !s.isSymbolicLink()) { need(folders.delete(rel), "method_check_changed"); walk(file, rel + "/") } else need(s.isFile() && !s.isSymbolicLink() && files.delete(rel), "method_check_changed") } }
  walk(directory, ""); need(!files.size && !folders.size, "method_check_changed"); return JSON.stringify(identities)
}
function observedEnvironment(raw: string, dependenciesDeclared: Record<string, string>, pins: Pins) {
  try {
    const value = fields(json(raw), "schema version pythonVersion executable dependencies"); need(value.schema === "killstata_method_environment" && value.version === 1 && typeof value.pythonVersion === "string" && value.pythonVersion.length > 0 && value.pythonVersion.length <= 256 && !/[\x00-\x1f\x7f]/.test(value.pythonVersion))
    const binary = realpathSync(paths.python); need(value.executable === binary); const roots = pythonReadRoots(paths.python).map(root => realpathSync(root)), evidencePins: MethodEnvironmentPin[] = []
    const remember = (file: string, maximum: number) => { need(typeof file === "string" && path.isAbsolute(file) && path.resolve(file) === file && realpathSync(file) === file && (file === binary || roots.some(root => file.startsWith(root + path.sep)))); const frozen = stable(file, maximum); pins.set(file, frozen); evidencePins.push({ path: file, sha256: frozen.sha256, bytes: frozen.bytes }); return frozen }
    remember(binary, BINARY); need(Array.isArray(value.dependencies) && value.dependencies.length === Object.keys(dependenciesDeclared).length)
    const seen = new Set<string>(), dependencies: NonNullable<MethodCheckRecord["environment"]>["dependencies"] = []
    for (const rawDependency of value.dependencies) {
      const d = fields(rawDependency, "name declared actual metadataPath recordPath"); need(typeof d.name === "string" && Object.hasOwn(dependenciesDeclared, d.name) && !seen.has(normalizedName(d.name)) && d.declared === dependenciesDeclared[d.name] && (d.actual === null || typeof d.actual === "string" && d.actual.length > 0 && d.actual.length <= 128)); seen.add(normalizedName(d.name))
      if (d.actual === null) need(d.metadataPath === null && d.recordPath === null)
      else {
        need(typeof d.metadataPath === "string" && path.basename(d.metadataPath) === "METADATA" && path.basename(path.dirname(d.metadataPath)).endsWith(".dist-info"))
        const metadata = new TextDecoder("utf-8", { fatal: true }).decode(remember(d.metadataPath, META).raw).split(/\r?\n\r?\n/)[0]!, names = [...metadata.matchAll(/^Name: (.+)$/gm)], versions = [...metadata.matchAll(/^Version: (.+)$/gm)]
        need(names.length === 1 && versions.length === 1 && normalizedName(names[0]![1]!.trim()) === normalizedName(d.name) && versions[0]![1]!.trim() === d.actual)
        if (d.recordPath !== null) { need(typeof d.recordPath === "string" && path.basename(d.recordPath) === "RECORD" && path.dirname(d.recordPath) === path.dirname(d.metadataPath)); remember(d.recordPath, META) }
      }
      dependencies.push({ name: d.name, declared: d.declared, actual: d.actual })
    }
    dependencies.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    return { environment: { fingerprint: methodEnvironmentFingerprint({ pythonVersion: value.pythonVersion, dependencies }, evidencePins), pythonVersion: value.pythonVersion, dependencies }, environmentPins: evidencePins }
  } catch { throw new MethodCheckError("method_check_output_invalid") }
}
/** 复用自检的有限环境证据；不运行包，也不授执行或独立资格。 */
export function captureMethodEnvironment(raw: string, dependencies: Record<string, string>) {
  const pins: Pins = new Map(), observed = observedEnvironment(raw, dependencies, pins)
  return { ...observed, assertCurrent() { recheck(pins) } }
}
function failure(error: unknown, timedOut: boolean, aborted: boolean): MethodCheckError {
  if (object(error) && error.code === "method_check_cleanup_unconfirmed") return new MethodCheckError("method_check_cleanup_unconfirmed")
  if (timedOut) return new MethodCheckError("method_check_timeout")
  if (error instanceof MethodCheckError) return error
  const code = object(error) ? error.code : undefined
  return new MethodCheckError(code === "verification_cancelled" || aborted ? "method_check_cancelled" : code === "verification_changed" ? "method_check_changed" : ["verification_output_invalid", "verification_output_limit"].includes(code) ? "method_check_output_invalid" : "method_check_unavailable")
}
function assertIndependentApplicability(draft: ReturnType<typeof source>["value"]["draft"], input: ReturnType<typeof arFQualificationCase>) {
  const columns = input.frame.columns.map(column => column.name as string)
  need(supportsArFQualification(draft.validatorRef) && draft.resultAdapter.kind === "json" && draft.resultAdapter.path === null
    && draft.inputContract.requiredColumns.every(name => columns.includes(name)), "method_check_unavailable")
  for (const key of draft.inputContract.uniqueKeys) {
    const indexes = key.map(name => columns.indexOf(name))
    need(indexes.every(i => i >= 0) && new Set(input.rows.map(row => JSON.stringify(indexes.map(i => row[i])))).size === input.rows.length, "method_check_unavailable")
  }
  for (const [name, parameter] of Object.entries(draft.parameters)) {
    need(Object.hasOwn(AR_F_PARAMETERS, name), "method_check_unavailable")
    const value = AR_F_PARAMETERS[name as keyof typeof AR_F_PARAMETERS]
    const type = parameter.type
    const valid = type === "integer" || type === "number" ? typeof value === "number" && (type !== "integer" || Number.isSafeInteger(value))
      && (parameter.minimum === null || value >= parameter.minimum) && (parameter.maximum === null || value <= parameter.maximum)
      : type === "boolean" ? typeof value === "boolean" : typeof value === "string" && (type !== "column" || columns.includes(value))
    need(valid && (parameter.enum === null || parameter.enum.includes(value)), "method_check_unavailable")
  }
  const dependencies = new Set(Object.keys(draft.dependencies).map(normalizedName))
  need(["pandas", "numpy", "scipy"].every(name => dependencies.has(name)), "method_check_unavailable")
}
export class MethodPackageCheckService {
  private tasks = new Set<Promise<MethodCheckRecord>>()
  private controllers = new Set<AbortController>()
  private closed = false
  private closing?: Promise<void>
  private cleanupFailed = false
  constructor(private w: WorkspacePaths) { this.w = { ...w } }
  list(packageId: string, contentHash: string): MethodCheckRecord[] {
    need(uuid(packageId) && digest(contentHash), "method_check_invalid"); return readMethodCheckRecords(path.basename(this.w.root), packageId, contentHash)
  }
  create(packageId: string, contentHash: string, raw: unknown, options: Options = {}): Promise<MethodCheckRecord> {
    try {
      need(!this.closed, "method_check_unavailable"); need(uuid(packageId) && digest(contentHash) && object(raw) && Object.keys(raw).length === 1 && Object.hasOwn(raw, "kind") && (raw.kind === "self_check" || raw.kind === "independent"), "method_check_invalid")
      const key = [this.w.root, packageId, contentHash].join("\0"); need(!running.has(key), "method_check_running")
      const workspacePins = workspace(this.w), selected = source(packageId, contentHash), driverPath = path.join(paths.harnessRoot, "config/method-self-check.py"), controller = new AbortController()
      if (raw.kind === "independent") need(supportsArFQualification(selected.value.draft.validatorRef), "method_check_invalid")
      const controls = raw.kind === "independent" ? readIndependentMethodControls() : null
      const driver = controls ? null : stable(driverPath, 512 * 1024)
      running.add(key); this.controllers.add(controller)
      const task = (controls ? this.performIndependent(selected, controls, workspacePins, controller, options)
        : this.perform(selected, driverPath, driver!, workspacePins, controller, options)).finally(() => { running.delete(key); this.controllers.delete(controller) })
      this.tasks.add(task); void task.then(() => { this.tasks.delete(task) }, () => { this.tasks.delete(task) }); return task
    } catch (error) { return Promise.reject(error instanceof MethodCheckError ? error : new MethodCheckError(object(error) && error.code === "method_missing" ? "method_check_missing" : "method_check_unavailable")) }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true; for (const controller of this.controllers) controller.abort()
    return this.closing = (async () => { await Promise.allSettled([...this.tasks]); if (this.cleanupFailed) throw new MethodCheckError("method_check_cleanup_unconfirmed") })()
  }
  private async performIndependent(selected: ReturnType<typeof source>, controls: ReturnType<typeof readIndependentMethodControls>, workspacePins: Pins, controller: AbortController, options: Options): Promise<MethodCheckRecord> {
    const checkId = randomUUID(), startedAt = Date.now(), deadline = startedAt + DEADLINE, seed = randomBytes(32).toString("hex")
    const dataRoot = paths.data, python = paths.python, pins = new Map([...workspacePins, ...selected.pins])
    const { draft, packageId, contentHash } = selected.value, dependencies = draft.dependencies
    const cases: Extract<MethodCheckRecord, { kind: "independent" }>["suite"]["cases"] = []
    const proof: MethodCheckEvidence = { environmentPins: [], stdout: "", stderr: "", independent: { seed, results: [] } }
    let measured: ReturnType<typeof captureMethodEnvironment> | undefined, rejected: MethodCheckError | undefined, timedOut = false, dependencyUnavailable = false, exitCode: number | null = null
    const abort = () => controller.abort(), timer = setTimeout(() => { timedOut = true; abort() }, DEADLINE)
    options.signal?.addEventListener("abort", abort, { once: true }); if (options.signal?.aborted) abort()
    const active = () => {
      if (Date.now() >= deadline) { timedOut = true; abort() }
      need(!timedOut, "method_check_timeout"); need(!controller.signal.aborted, "method_check_cancelled")
      const current: unknown = options.isCurrent ? options.isCurrent() : true
      if (current instanceof Promise) void current.catch(() => {})
      need(current === true && paths.data === dataRoot && paths.python === python, "method_check_changed"); return true
    }
    const check = () => {
      active(); recheck(pins); measured?.assertCurrent()
      need(tree(selected.directory, selected.expected) === selected.identity && readIndependentMethodControls().sha256 === controls.sha256, "method_check_changed")
    }
    const doc = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n")
    try {
      for (const id of AR_F_CASE_IDS) {
        check(); exitCode = null
        const input = arFQualificationCase(seed, id); assertIndependentApplicability(draft, input)
        const probeId = randomUUID(), handle = await startMethodCheckWorker(probeId, [this.w.root]), w = handle.worker.paths
        const stage: Pins = new Map()
        let identity: string | undefined, files: string[] = [], output = ""
        const recheckStage = () => { recheck(stage); if (identity !== undefined) need(tree(w.inputs, files) === identity, "method_check_changed") }
        try {
          check(); const root = path.join(dataRoot, "probes", probeId)
          need(w.root === root && w.inputs === path.join(root, "inputs") && w.repro === path.join(root, "repro"), "method_check_changed")
          const code = new Map([["manifest.json", selected.manifest], ...[...selected.assets].map(([name, raw]) => ["assets/" + name, raw] as const)])
          const request = { schema: "killstata_candidate_request", version: 1, frame: { path: "frame.json", sha256: input.sha256, bytes: input.raw.length },
            code: { entrypoint: "assets/" + draft.entrypoint, files: [...code].map(([path, raw]) => ({ path, sha256: hash(raw), bytes: raw.length })) }, parameters: AR_F_PARAMETERS, dependencies }
          const entries = new Map([["frame.json", input.raw], ["request.json", doc(request)], ...controls.files.map(file => [file.name, file.raw] as const), ...[...code].map(([name, raw]) => ["code/" + name, raw] as const)])
          for (const [name, raw] of entries) { const file = path.join(w.inputs, name); stage.set(file, write(file, raw)) }
          files = [...entries.keys()]; identity = tree(w.inputs, files)
          const run = async (phase: "environment" | "run") => {
            check(); recheckStage()
            const result = await handle.worker.runVerificationCommand([python, "-I", path.join(w.inputs, "method-run.py"), phase, path.join(w.inputs, "request.json")], w.repro,
              { PYTHONPATH: "", KILLSTATA_ENGINE_METHOD_ROOT: "", PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0" }, Math.max(1, deadline - Date.now()), controller.signal, active)
            if (result.timedOut) throw new MethodCheckError("method_check_timeout")
            need(typeof result.stdout === "string" && typeof result.stderr === "string" && Buffer.byteLength(result.stdout) <= LIMIT && Buffer.byteLength(result.stderr) <= LIMIT
              && Buffer.from(result.stdout).toString("utf8") === result.stdout && Buffer.from(result.stderr).toString("utf8") === result.stderr)
            proof.stdout = result.stdout; proof.stderr = result.stderr
            if (phase === "run") exitCode = result.exitCode
            need(result.exitCode === 0, "method_check_unavailable"); check(); recheckStage(); handle.assertNoModelRequests()
            return result.stdout
          }
          if (!measured) {
            measured = captureMethodEnvironment(await run("environment"), dependencies); proof.environmentPins = measured.environmentPins
            dependencyUnavailable = measured.environment.dependencies.some(item => item.actual !== item.declared); need(!dependencyUnavailable, "method_check_unavailable")
          }
          output = await run("run")
        } catch (error) {
          let cleanupFailed = false
          try { await handle.close() } catch { this.cleanupFailed = true; cleanupFailed = true }
          try { handle.assertNoModelRequests() } catch {}
          if (cleanupFailed && !(error instanceof MethodCheckError)) throw new MethodCheckError("method_check_cleanup_unconfirmed")
          throw error
        }
        try { await handle.close() } catch { this.cleanupFailed = true; throw new MethodCheckError("method_check_cleanup_unconfirmed") }
        handle.assertNoModelRequests()
        check(); recheckStage()
        const result = stable(path.join(w.repro, "candidate.result.json"), 8192), pin = fields(json(output), "path sha256 bytes")
        need(pin.path === "candidate.result.json" && pin.sha256 === result.sha256 && pin.bytes === result.bytes)
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(result.raw), candidate = parseArFResultText(raw)
        const reference = arFQualificationReference(seed, id), comparison = compareArFResults(candidate, reference)
        need(comparison.status !== "unknown")
        cases.push({ id, status: comparison.status }); proof.independent!.results.push({ id, frameSHA256: input.sha256, reference, output: raw })
      }
    } catch (error) {
      rejected = failure(error, timedOut, controller.signal.aborted)
      if (rejected.code === "method_check_cleanup_unconfirmed") this.cleanupFailed = true
    }
    try {
      const makeRecord = (): MethodCheckRecord => {
        const matched = cases.every(item => item.status === "matched")
        return { schema: "killstata_method_check", version: 1, checkId, workspaceId: path.basename(this.w.root), packageId, contentHash, kind: "independent",
          outcome: !rejected ? matched ? "passed" : "failed" : rejected.code === "method_check_cancelled" ? "cancelled" : rejected.code === "method_check_timeout" ? "timed_out" : "unavailable",
          reasonCode: !rejected ? matched ? "comparison_matched" : "comparison_mismatched" : rejected.code === "method_check_cancelled" ? "cancelled" : rejected.code === "method_check_timeout" ? "timed_out"
            : rejected.code === "method_check_changed" ? "source_changed" : rejected.code === "method_check_cleanup_unconfirmed" ? "cleanup_unconfirmed" : dependencyUnavailable ? "dependencies_unavailable" : "execution_unavailable",
          exitCode, startedAt, completedAt: Math.max(startedAt, Date.now()), checkerSHA256: controls.sha256, environment: measured?.environment ?? null,
          suite: { ...AR_F_QUALIFIER, cases } }
      }
      let record = makeRecord()
      try { record = saveMethodCheckRecord(record, proof, rejected ? undefined : check) }
      catch (error) { if (rejected) throw failure(error, false, false); rejected = failure(error, timedOut, controller.signal.aborted); record = makeRecord(); saveMethodCheckRecord(record, proof) }
      if (rejected) throw rejected
      return record
    } finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort) }
  }
  private async perform(selected: ReturnType<typeof source>, driverPath: string, driver: Frozen, workspacePins: Pins, controller: AbortController, options: Options): Promise<MethodCheckRecord> {
    const checkId = randomUUID(), startedAt = Date.now(), deadline = startedAt + DEADLINE, dataRoot = paths.data, python = paths.python, pins: Pins = new Map([...workspacePins, ...selected.pins, [driverPath, driver]]), stagePins: Pins = new Map()
    let timedOut = false, handle: Awaited<ReturnType<typeof startMethodCheckWorker>> | undefined, rejected: MethodCheckError | undefined, dependencyUnavailable = false, exitCode: number | null = null, environment: MethodCheckRecord["environment"] = null, environmentPins: MethodEnvironmentPin[] = [], stdout = "", stderr = "", stageIdentity = "", expected: string[] = []
    const abort = () => controller.abort(), timer = setTimeout(() => { timedOut = true; controller.abort() }, DEADLINE); options.signal?.addEventListener("abort", abort, { once: true }); if (options.signal?.aborted) controller.abort()
    const active = () => { if (Date.now() >= deadline) { timedOut = true; controller.abort() }; need(!timedOut, "method_check_timeout"); need(!controller.signal.aborted, "method_check_cancelled"); let current: unknown = true; try { current = options.isCurrent ? options.isCurrent() : true; if (current instanceof Promise) void current.catch(() => {}) } catch { current = false }; need(current === true && paths.data === dataRoot && paths.python === python && path.join(paths.harnessRoot, "config/method-self-check.py") === driverPath, "method_check_changed"); return true }
    const check = () => { active(); recheck(pins); need(tree(selected.directory, selected.expected) === selected.identity, "method_check_changed"); recheck(stagePins); if (handle && expected.length) need(tree(handle.worker.paths.inputs, expected) === stageIdentity, "method_check_changed") }
    try {
      active(); handle = await startMethodCheckWorker(checkId, [this.w.root]); active()
      const w = handle.worker.paths, root = path.join(dataRoot, "probes", checkId); need(w.root === root && w.inputs === path.join(root, "inputs") && w.repro === path.join(root, "repro"), "method_check_changed"); directories(w.inputs); directories(w.repro)
      const stagedDriver = path.join(w.inputs, "method-self-check.py"), packageDirectory = path.join(w.inputs, "package"), manifest = path.join(packageDirectory, "manifest.json")
      stagePins.set(stagedDriver, write(stagedDriver, driver.raw)); stagePins.set(manifest, write(manifest, selected.manifest))
      for (const ref of selected.value.draft.files) { const file = path.join(packageDirectory, ref.path); stagePins.set(file, write(file, selected.assets.get(ref.path)!)) }
      expected = ["method-self-check.py", "package/manifest.json", ...selected.value.draft.files.map(file => "package/" + file.path)]; stageIdentity = tree(w.inputs, expected)
      const run = async (phase: "environment" | "self_check") => {
        check(); const result = await handle!.worker.runVerificationCommand([python, "-I", stagedDriver, phase, manifest], w.repro, { PYTHONPATH: "", KILLSTATA_ENGINE_METHOD_ROOT: "", PYTHONDONTWRITEBYTECODE: "1" }, Math.max(1, deadline - Date.now()), controller.signal, active)
        if (result.timedOut) throw new MethodCheckError("method_check_timeout")
        need(typeof result.stdout === "string" && typeof result.stderr === "string" && Buffer.byteLength(result.stdout) <= LIMIT && Buffer.byteLength(result.stderr) <= LIMIT && Buffer.from(result.stdout).toString("utf8") === result.stdout && Buffer.from(result.stderr).toString("utf8") === result.stderr)
        stdout = result.stdout; stderr = result.stderr; need(typeof result.exitCode === "number" && Number.isInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 255); if (phase === "self_check") exitCode = result.exitCode
        check(); handle!.assertNoModelRequests(); return result
      }
      const observed = await run("environment"); need(observed.exitCode === 0, "method_check_unavailable")
      const observation = observedEnvironment(observed.stdout, selected.value.draft.dependencies, pins); environment = observation.environment; environmentPins = observation.environmentPins
      dependencyUnavailable = environment.dependencies.some(d => d.actual !== d.declared); need(!dependencyUnavailable, "method_check_unavailable"); check()
      await run("self_check"); check()
    } catch (error) { rejected = failure(error, timedOut, controller.signal.aborted); if (rejected.code === "method_check_cleanup_unconfirmed") this.cleanupFailed = true }
    finally {
      try { await handle?.close() } catch { this.cleanupFailed = true; rejected = new MethodCheckError("method_check_cleanup_unconfirmed") }
      try { handle?.assertNoModelRequests() } catch { if (rejected?.code !== "method_check_cleanup_unconfirmed") rejected = new MethodCheckError("method_check_unavailable") }
    }
    try {
      if (!rejected) { try { check() } catch (error) { rejected = failure(error, timedOut, controller.signal.aborted) } }
      const makeRecord = (): MethodCheckRecord => ({ schema: "killstata_method_check", version: 1, checkId, workspaceId: path.basename(this.w.root), packageId: selected.value.packageId, contentHash: selected.value.contentHash, kind: "self_check",
        outcome: !rejected ? exitCode === 0 ? "passed" : "failed" : rejected.code === "method_check_cancelled" ? "cancelled" : rejected.code === "method_check_timeout" ? "timed_out" : "unavailable",
        reasonCode: !rejected ? exitCode === 0 ? "script_completed" : "script_failed" : rejected.code === "method_check_cancelled" ? "cancelled" : rejected.code === "method_check_timeout" ? "timed_out" : rejected.code === "method_check_changed" ? "source_changed" : rejected.code === "method_check_cleanup_unconfirmed" ? "cleanup_unconfirmed" : dependencyUnavailable ? "dependencies_unavailable" : "execution_unavailable",
        exitCode, startedAt, completedAt: Math.max(startedAt, Date.now()), checkerSHA256: driver.sha256, environment })
      const proof: MethodCheckEvidence = { environmentPins, stdout, stderr }; let value = makeRecord()
      try { value = saveMethodCheckRecord(value, proof, rejected ? undefined : check) }
      catch (error) { if (rejected) throw failure(error, false, false); rejected = failure(error, timedOut, controller.signal.aborted); value = makeRecord(); saveMethodCheckRecord(value, proof) }
      if (rejected) throw rejected; return value
    } finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort) }
  }
}
