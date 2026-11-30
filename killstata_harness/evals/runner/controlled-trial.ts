// 可信评测控制层；数据承诺、当前产品与批准各自验证，不接模型提供的 readiness。
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import path from "node:path"
import { pythonBin } from "../../apps/gateway/src/env"
import { assertProductSnapshotSources, readProductSnapshot, retrieveProductSkills, type ProductSnapshotRef, type ProductSkillSelection } from "../../apps/gateway/src/execution-snapshot"
import { trialScopeSHA256 } from "../evolve/trial-scope"
import type { ExperimentManifest, RunSelection } from "./experiment"

export type TrialPin = { path: string; sha256: string }
type Binding = { caseId: string; role: string; product: ProductSnapshotRef; selection: ProductSkillSelection; selectionSource: "operator_frozen" | "metadata_idf@1"; retrieval: null | { querySHA256: string; sourceProductDigest: string; fallback: string | null } }
export type ControlledTrialValue = { trialId: string; governance: TrialPin; baseProduct: ProductSnapshotRef; batchScopeSHA256: string; purpose: "screening" | "repeated_comparison"; split: { caseId: string; partition: string; use: string; inputSeed: number | null }[]; productBindings: Binding[]; schedule: RunSelection[]; criteria: { minSavedTokens: number } }
  & ({ kind: "skill_selection"; start: null; candidate: null; offlineCheck: null } | { kind: "candidate_comparison"; start: TrialPin; candidate: TrialPin; offlineCheck: TrialPin })
type Trial = ControlledTrialValue
export type ControlledTrial = { pin: TrialPin; value: Trial; sourcePins: Record<string, string>; bindings: Map<string, ProductSnapshotRef> }
export class ControlledTrialError extends Error {
  readonly code = "CONTROLLED_TRIAL"
  constructor() { super("受控实验的冻结范围、当前产品或评测批准无效。"); this.name = "ControlledTrialError" }
}
function need(ok: unknown): asserts ok { if (!ok) throw new ControlledTrialError() }
const hash = (b: string | Buffer) => createHash("sha256").update(b).digest("hex")
const fields = (v: any, names: string) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(" ") === names.split(" ").sort().join(" ")
const relative = (v: unknown): v is string => typeof v === "string" && !!v && v.length <= 512 && !/[\\:\x00-\x1f\x7f]/.test(v) && v.split("/").every(p => p && p !== "." && p !== "..")
export function readControlledBytes(root: string, relativePath: string, max: number): Buffer {
  need(relative(relativePath)); let cursor = root
  for (const name of relativePath.split("/")) { cursor = path.join(cursor, name); need(!lstatSync(cursor).isSymbolicLink()) }
  const before = lstatSync(cursor), stamp = (s: typeof before) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode, s.nlink].join(":")
  need(before.isFile() && before.nlink === 1 && before.size <= max)
  const fd = openSync(cursor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    need(stamp(fstatSync(fd)) === stamp(before)); const raw = Buffer.alloc(before.size + 1); let length = 0, n
    while (length < raw.length && (n = readSync(fd, raw, length, raw.length - length, length)) > 0) length += n
    need(length === before.size && stamp(fstatSync(fd)) === stamp(before) && stamp(lstatSync(cursor)) === stamp(before)); return raw.subarray(0, length)
  } finally { closeSync(fd) }
}

/** 有界 JSON 且重复字段必须拒绝；不改变普通旧清单的解析行为。 */
export function uniqueControlJSON(raw: Buffer): any {
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(raw), value = JSON.parse(source), stack: (Set<string> | null)[] = []
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '"') {
        const start = i
        for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++
        let next = i + 1; while (/\s/.test(source[next] ?? "")) next++
        if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
      } else if (source[i] === "{" || source[i] === "[") { stack.push(source[i] === "{" ? new Set() : null); need(stack.length <= 64) }
      else if (source[i] === "}" || source[i] === "]") stack.pop()
    }
    return value
  } catch { throw new ControlledTrialError() }
}

export function assertControlledTrial(root: string, m: ExperimentManifest, approval: any, manifestSHA256: string, now: number, cases: Map<string, { files: Record<string, Buffer> }>): ControlledTrial {
  try {
    need(fields(m, "schema version experimentId batchId provider createdAt expiresAt sourcePins scorer scorerV2 roles model baseURL maxRequests maxInputBytes maxOutputTokens reservationTokens estimatedTokens stopConditions cases controlledTrial"))
    const pin = m.controlledTrial!
    need(fields(pin, "path sha256") && /^\.evolution\/trials\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/manifest\.json$/.test(pin.path) && /^[a-f0-9]{64}$/.test(pin.sha256) && m.sourcePins[pin.path] === pin.sha256)
    need(fields(approval, "schema version approvalRef manifestSha256 trialSha256 approvedAt expiresAt") && approval.schema === "killstata_evolution_eval_approval" && approval.version === 1
      && approval.manifestSha256 === manifestSHA256 && approval.trialSha256 === pin.sha256 && typeof approval.approvalRef === "string" && !!approval.approvalRef.trim() && approval.approvalRef.length <= 512 && !/[\x00-\x1f\x7f]/.test(approval.approvalRef)
      && Number.isSafeInteger(approval.approvedAt) && Number.isSafeInteger(approval.expiresAt) && approval.approvedAt >= m.createdAt && approval.approvedAt <= now && approval.expiresAt > now && approval.expiresAt <= m.expiresAt)
    const raw = readControlledBytes(root, pin.path, 256 * 1024); need(hash(raw) === pin.sha256)
    const checked = spawnSync(pythonBin(), ["-I", "-B", path.resolve(import.meta.dir, "../evolve/evolution_control.py"), root], { input: JSON.stringify(pin), encoding: "utf8", timeout: 20000, maxBuffer: 512 * 1024, env: { PATH: process.env.PATH } })
    need(checked.status === 0 && !checked.error && !checked.stderr)
    const value = uniqueControlJSON(Buffer.from(checked.stdout)) as Trial
    need(value.kind === "skill_selection" || value.kind === "candidate_comparison")
    const roles = value.kind === "skill_selection" ? ["none", "static", "retrieved"] : ["baseline", "candidate"]
    need(value.trialId === m.experimentId && value.batchScopeSHA256 === trialScopeSHA256(m, pin.path) && m.scorerV2
      && JSON.stringify(m.roles) === JSON.stringify(roles))
    need(value.split.length === m.cases.length && value.split.every(row => cases.has(row.caseId) && row.inputSeed === null))
    need(m.cases.reduce((sum, c) => sum + c.reps * m.roles.length, 0) <= 512)
    const allowed = new Set(m.cases.flatMap(c => Array.from({ length: c.reps }, (_, i) => m.roles.map(role => JSON.stringify([c.id, i + 1, role]))).flat()))
    need(value.schedule.length === allowed.size && value.schedule.every(row => allowed.delete(JSON.stringify([row.caseId, row.rep, row.role]))) && !allowed.size)
    const sourcePins: Record<string, string> = { [pin.path]: pin.sha256 }, bindings = new Map<string, ProductSnapshotRef>()
    const addPin = (name: string, max: number) => { const raw = readControlledBytes(root, name, max); sourcePins[name] = hash(raw); return raw }
    need(hash(addPin(value.governance.path, 4 * 1024 * 1024)) === value.governance.sha256)
    const products = new Map<string, NonNullable<ReturnType<typeof readProductSnapshot>>>()
    function product(ref: ProductSnapshotRef) {
      need(relative(ref.directory)); const full = path.join(root, ref.directory), key = `${ref.directory}:${ref.expectedDigest}`
      if (!products.has(key)) {
        const snapshot = readProductSnapshot(full); need(snapshot && snapshot.digest === ref.expectedDigest)
        addPin(`${ref.directory}/manifest.json`, 256 * 1024)
        for (const [name, asset] of Object.entries(snapshot.files)) need(hash(addPin(`${ref.directory}/${name}`, 1024 * 1024)) === asset.sha256)
        products.set(key, snapshot)
      }
      return products.get(key)!
    }
    const base = product(value.baseProduct), baseRef = { directory: base.directory, expectedDigest: base.digest }
    assertProductSnapshotSources(baseRef, { baseInstructions: path.join(root, "config/base-instructions.md"), compactPrompt: path.join(root, "config/compact-prompt.md"), skills: path.join(root, "skills") })
    const treatment = value.kind === "candidate_comparison" ? { ...base.files } : null
    if (value.kind === "candidate_comparison") {
      for (const p of [value.start, value.offlineCheck]) need(hash(addPin(p.path, 64 * 1024)) === p.sha256)
      const candidateRaw = addPin(value.candidate.path, 64 * 1024)
      need(hash(candidateRaw) === value.candidate.sha256)
      const { targets } = uniqueControlJSON(candidateRaw) as { targets: { path: string; expectedBaseHash: string; contentSHA256: string; bytes: number }[] }
      for (const target of targets) {
        const previous = Object.hasOwn(base.files, target.path) ? base.files[target.path] : undefined
        need(previous && previous.sha256 === target.expectedBaseHash)
        treatment![target.path] = { ...previous, sha256: target.contentSHA256, bytes: target.bytes }
      }
    }
    for (const row of value.productBindings) {
      need(cases.has(row.caseId)); const actual = product(row.product), selection = row.selection
      const expected = treatment ? (row.role === "candidate" ? treatment : base.files)
        : Object.fromEntries(Object.entries(base.files).filter(([name]) => !name.startsWith("skills/") || selection.kind === "static" || selection.kind === "retrieved" && selection.names.includes(name.split("/")[1]!)))
      need(JSON.stringify(actual.files) === JSON.stringify(expected))
      if (row.selectionSource === "metadata_idf@1") {
        const retrieved = retrieveProductSkills(baseRef, new TextDecoder("utf-8", { fatal: true }).decode(cases.get(row.caseId)!.files["prompt.txt"]!))
        need(selection.kind === "retrieved" && JSON.stringify(retrieved.names) === JSON.stringify(selection.names)
          && row.retrieval?.querySHA256 === retrieved.querySHA256 && row.retrieval.sourceProductDigest === retrieved.sourceProductDigest && row.retrieval.fallback === retrieved.fallback)
      }
      bindings.set(`${row.caseId}:${row.role}`, { directory: actual.directory, expectedDigest: actual.digest })
    }
    need(hash(readControlledBytes(root, pin.path, 256 * 1024)) === pin.sha256)
    return { pin: { ...pin }, value, sourcePins, bindings }
  } catch (error) { if (error instanceof ControlledTrialError) throw error; throw new ControlledTrialError() }
}

/** 只总结这一批准批次；缺项、重复与未知费用保留，不能择优补成配对。 */
export function summarizeControlledTrial(trial: ControlledTrialValue, manifestSha256: string, rows: any[], strictRows: any[]) {
  const [baselineRole, treatmentRole] = trial.kind === "candidate_comparison" ? ["baseline", "candidate"] : ["static", "retrieved"]
  const key = (row: any) => JSON.stringify([row.case, row.rep, row.role])
  const grouped = (list: any[]) => {
    const groups = new Map<string, any[]>()
    for (const row of list) { const k = key(row); groups.set(k, [...(groups.get(k) ?? []), row]) }
    return groups
  }
  const results = grouped(rows), strict = grouped(strictRows)
  const observations = trial.schedule.map(selected => {
    const k = key({ case: selected.caseId, ...selected }), rs = results.get(k), ss = strict.get(k)
    const row = rs?.length === 1 && rs[0].manifestSha256 === manifestSha256 ? rs[0] : null
    const score = ss?.length === 1 && ss[0].manifestSha256 === manifestSha256 ? ss[0] : null
    const actualTokens = row && Number.isSafeInteger(row.tokens) && row.tokens >= 0 ? row.tokens as number : null
    return { ...selected, actualTokens, failure: row?.failure ?? null, strictSuccess: score ? score.completeSuccess === true : null, complete: !!row && !row.failure && actualTokens !== null && score?.completeSuccess === true }
  })
  const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[middle]! : sorted[middle - 1]! / 2 + sorted[middle]! / 2 }
  const cases = trial.split.map(selected => {
    const reps = [...new Set(trial.schedule.filter(row => row.caseId === selected.caseId).map(row => row.rep))].sort((a, b) => a - b)
    const pairs = reps.map(rep => {
      const baseline = observations.find(row => row.caseId === selected.caseId && row.rep === rep && row.role === baselineRole)
      const treatment = observations.find(row => row.caseId === selected.caseId && row.rep === rep && row.role === treatmentRole)
      return { rep, baselineTokens: baseline?.actualTokens ?? null, treatmentTokens: treatment?.actualTokens ?? null,
        savedTokens: baseline?.complete && treatment?.complete ? baseline.actualTokens! - treatment.actualTokens! : null }
    })
    const saved = pairs.flatMap(pair => pair.savedTokens === null ? [] : [pair.savedTokens])
    return { ...selected, pairs, medianSavedTokens: saved.length ? median(saved) : null, savedRange: saved.length ? [Math.min(...saved), Math.max(...saved)] : null }
  })
  const complete = rows.length === trial.schedule.length && strictRows.length === trial.schedule.length && observations.every(row => row.complete)
  const affected = cases.filter(row => row.use === "affected")
  const repeated = affected.length > 0 && affected.every(row => row.pairs.length >= 3 && row.medianSavedTokens !== null)
  const status = !complete ? "insufficient_evidence" : trial.purpose === "screening" ? "screening_only" : !repeated ? "insufficient_evidence"
    : affected.every(row => row.medianSavedTokens! >= trial.criteria.minSavedTokens) ? "small_sample_improvement" : "no_improvement"
  return { schema: "killstata_evolution_trial_summary", version: 1, manifestSha256, kind: trial.kind, purpose: trial.purpose, status, complete, observations, cases }
}
