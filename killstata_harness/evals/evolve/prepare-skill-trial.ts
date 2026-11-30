// 仅准备可审核冻结材料；不签发评测批准，也不创建预算owner。
import { createHash } from "node:crypto"
import * as cp from "node:child_process"
import * as fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual, types } from "node:util"
import { createExperimentFactory, captureExperimentSourcePins, type ExperimentManifest, type ExperimentPolicy, type RunSelection } from "../../evals/runner/experiment"
import { uniqueControlJSON, type TrialPin } from "../../evals/runner/controlled-trial"
import { captureProductSnapshot, readProductSnapshot, retrieveProductSkills, assertProductSnapshotSources, type ProductSnapshot, type ProductSnapshotRef } from "../../apps/gateway/src/execution-snapshot"
import { pythonBin } from "../../apps/gateway/src/env"
import { trialScopeSHA256 } from "../../evals/evolve/trial-scope"

export type SkillTrialDraft = Omit<ExperimentManifest, "sourcePins" | "controlledTrial"> & Required<Pick<ExperimentManifest, "scorerV2">>
export type SkillTrialRegistration = { trialId: string; purpose: "screening" | "repeated_comparison"; split: { caseId: string; partition: "development" | "holdout"; use: "affected" | "sentinel"; inputSeed: null }[]; schedule: RunSelection[]; criteria: {
  primaryContrast: { baselineRole: "static"; treatmentRole: "retrieved" }; metric: "actualTokens"; aggregate: "per_case_median_paired_saved"; minSavedTokens: number; requiredRegression: "stop"; sentinelRegression: "stop"
} }
export type CandidateTrialRegistration = Omit<SkillTrialRegistration, "criteria"> & { start: TrialPin; candidate: TrialPin; offlineCheck: TrialPin; baseProduct: ProductSnapshotRef;
  criteria: Omit<SkillTrialRegistration["criteria"], "primaryContrast"> & { primaryContrast: { baselineRole: "baseline"; treatmentRole: "candidate" } }
}
export type PreparedSkillTrial = { trialPin: TrialPin; manifestPath: string; manifestSha256: string; reviewOnly: true }
export class SkillTrialPreparationError extends Error {
  readonly code = "SKILL_TRIAL_PREPARATION"
  constructor() { super("技能条件实验准备失败；没有创建批准或运行。"); this.name = "SkillTrialPreparationError" }
}
const ROLES = ["none", "static", "retrieved"], LIMIT = 256 * 1024, GOVERNANCE_LIMIT = 4 * 1024 * 1024
const MODULES = path.resolve(import.meta.dir, "../../evals/evolve")
const PRELUDE = "import sys,json\nsys.path.insert(0,sys.argv[1])\n"
const CAPTURE = PRELUDE + "from evolution_governance import capture_governance\nvalue=capture_governance(sys.argv[2])\nsys.stdout.buffer.write((json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'))+'\\n').encode('utf-8'))\n"
const FREEZE = PRELUDE + "from evolution_trials import freeze_trial\nvalue=freeze_trial(sys.argv[2],sys.stdin.buffer.read(262145))\nsys.stdout.buffer.write((json.dumps(value,sort_keys=True,separators=(',',':'))+'\\n').encode('utf-8'))\n"
const CANDIDATE = PRELUDE + "from evolution_offline import assert_offline_current\nfrom evolution_records import _canonical,read_candidate\nfrom mine_v2 import _json\nargs=_json(sys.stdin.buffer.read(16385)); root=sys.argv[2]\nproof=assert_offline_current(root,args['offlineCheck'],args['start'],args['candidate'])\nsys.stdout.buffer.write(_canonical({'proof':proof,'targets':read_candidate(root,args['candidate'])['targets']}))\n"
const sha = (raw: Buffer) => createHash("sha256").update(raw).digest("hex")
function need(value: unknown): asserts value { if (!value) throw new SkillTrialPreparationError() }
const fields = (v: any, names: string) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(" ") === names.split(" ").sort().join(" ")
const uint = (v: unknown, minimum = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= minimum
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
function copyJSON<T>(value: T): T {
  let nodes = 0; const ancestors = new Set<object>()
  function visit(v: any, depth: number) {
    need(depth <= 64 && ++nodes <= 65536)
    if (v === null || typeof v === "boolean") return
    if (typeof v === "string") { need(Buffer.from(v).toString("utf8") === v); return }
    if (typeof v === "number") { need(Number.isFinite(v)); return }
    need(v && typeof v === "object" && !types.isProxy(v) && !ancestors.has(v) && [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(v)))
    const descriptors = Object.getOwnPropertyDescriptors(v), keys = Reflect.ownKeys(v); need(keys.every(key => typeof key === "string")); ancestors.add(v)
    if (Array.isArray(v)) need(keys.length === v.length + 1 && Array.from({ length: v.length }, (_, i) => Object.hasOwn(descriptors, String(i))).every(Boolean))
    for (const key of keys) { if (Array.isArray(v) && key === "length") continue; const d = descriptors[key as string]!; need("value" in d && d.enumerable); visit(d.value, depth + 1) }
    ancestors.delete(v)
  }
  visit(value, 0); const raw = Buffer.from(JSON.stringify(value) + "\n"); need(raw.length <= LIMIT); return uniqueControlJSON(raw) as T
}
function relative(value: string) { need(typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 512 && value.normalize("NFC") === value && !/[\\:\x00-\x1f\x7f]/.test(value) && value.split("/").every(p => p && p !== "." && p !== ".." && p.trim() === p)); return value }
function directories(root: string, rel = "", create = false) {
  let cursor = path.parse(root).root
  for (const part of [...root.slice(cursor.length).split(path.sep).filter(Boolean), ...rel.split("/").filter(Boolean)]) {
    cursor = path.join(cursor, part)
    let stat: fs.Stats
    try { stat = fs.lstatSync(cursor) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; if (!create) return false; fs.mkdirSync(cursor, { mode: 0o700 }); stat = fs.lstatSync(cursor) }
    need(stat.isDirectory() && !stat.isSymbolicLink())
  }
  return true
}
function absent(root: string, rel: string) {
  relative(rel); if (!directories(root, path.posix.dirname(rel))) return
  try { fs.lstatSync(path.join(root, rel)); need(false) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
}
function exclusive(root: string, rel: string) { relative(rel); directories(root, path.posix.dirname(rel), true); fs.mkdirSync(path.join(root, rel), { mode: 0o700 }); need(directories(root, rel) && fs.readdirSync(path.join(root, rel)).length === 0) }
function bytes(root: string, rel: string, maximum = 128 * 1024 * 1024) {
  relative(rel); need(directories(root, path.posix.dirname(rel))); const file = path.join(root, rel), before = fs.lstatSync(file)
  const stamp = (s: fs.Stats) => [s.dev, s.ino, s.nlink, s.mode, s.size, s.mtimeMs, s.ctimeMs].join(":")
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1 && before.size <= maximum)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    need(stamp(fs.fstatSync(fd)) === stamp(before)); const raw = Buffer.alloc(before.size + 1); let size = 0, n
    while (size < raw.length && (n = fs.readSync(fd, raw, size, raw.length - size, size)) > 0) size += n
    need(size === before.size && stamp(fs.fstatSync(fd)) === stamp(before) && stamp(fs.lstatSync(file)) === stamp(before) && directories(root, path.posix.dirname(rel)))
    return raw.subarray(0, size)
  } finally { fs.closeSync(fd) }
}
function write(root: string, rel: string, raw: Buffer) { relative(rel); directories(root, path.posix.dirname(rel), true); fs.writeFileSync(path.join(root, rel), raw, { flag: "wx", mode: 0o600 }); need(bytes(root, rel, Math.max(LIMIT, raw.length)).equals(raw)) }
function python(binary: string, code: string, root: string, input?: Buffer) {
  const value = cp.spawnSync(binary, ["-I", "-B", "-c", code, MODULES, root], { input, timeout: 20000, maxBuffer: GOVERNANCE_LIMIT + 4096, env: { PATH: path.dirname(binary) + ":/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" } })
  need(!value.error && value.status === 0 && value.stderr.length === 0 && value.stdout.length <= GOVERNANCE_LIMIT)
  return Buffer.from(value.stdout)
}

/** 固定源码、治理与三个条件；失败保留不完整独占材料，不自动重试。 */
export function prepareSkillSelectionTrial(policy: ExperimentPolicy, rawDraft: SkillTrialDraft, rawRegistration: SkillTrialRegistration): PreparedSkillTrial {
  return prepareTrial(policy, rawDraft, rawRegistration, "skill_selection")
}

/** 只制作可审材料，原预算与评测批准仍由原入口复核。 */
export function prepareCandidateComparisonTrial(policy: ExperimentPolicy, rawDraft: SkillTrialDraft, rawRegistration: CandidateTrialRegistration): PreparedSkillTrial {
  return prepareTrial(policy, rawDraft, rawRegistration, "candidate_comparison")
}

type CandidateProof = { proof: { baseProductDigest: string; governance: TrialPin }; targets: { path: string; expectedBaseHash: string; contentSHA256: string; bytes: number }[] }

function candidateProduct(root: string, productDir: string, base: ProductSnapshot, candidate: TrialPin, targets: CandidateProof["targets"]): ProductSnapshot {
  const override = new Map(targets.map(t => [t.path, t])), baseDir = path.relative(root, base.directory), stage = productDir + "/overlay"
  const objects = path.posix.dirname(candidate.path) + "/objects"
  exclusive(root, stage)
  directories(root, stage + "/skills", true)
  need(targets.every(t => Object.hasOwn(base.files, t.path) && base.files[t.path]!.sha256 === t.expectedBaseHash))
  for (const [name, asset] of Object.entries(base.files)) {
    const changed = override.get(name), key = stage + "/" + name
    const raw = bytes(root, changed ? `${objects}/${changed.contentSHA256}` : `${baseDir}/${name}`, 1024 * 1024)
    need(sha(raw) === (changed?.contentSHA256 ?? asset.sha256) && raw.length === (changed?.bytes ?? asset.bytes))
    write(root, key, raw)
    fs.chmodSync(path.join(root, key), asset.mode)
  }
  return captureProductSnapshot(path.join(root, productDir, "candidate"), { baseInstructions: path.join(root, stage, "base-instructions.md"), compactPrompt: path.join(root, stage, "compact-prompt.md"), skills: path.join(root, stage, "skills") })
}

function prepareTrial(policy: ExperimentPolicy, rawDraft: SkillTrialDraft, rawRegistration: SkillTrialRegistration | CandidateTrialRegistration, kind: "skill_selection" | "candidate_comparison"): PreparedSkillTrial {
  try {
    const draft = copyJSON(rawDraft), r = copyJSON(rawRegistration), root = path.resolve(policy.sourceRoot)
    const proposal = kind === "candidate_comparison" ? r as CandidateTrialRegistration : null
    const roles = proposal ? ["baseline", "candidate"] : ROLES
    need(fields(draft, "schema version experimentId batchId provider createdAt expiresAt scorer scorerV2 roles model baseURL maxRequests maxInputBytes maxOutputTokens reservationTokens estimatedTokens stopConditions cases"))
    need(draft.schema === "killstata_experiment_manifest" && draft.version === 1 && fields(r, "trialId purpose split schedule criteria" + (proposal ? " start candidate offlineCheck baseProduct" : "")) && uuid(r.trialId) && draft.experimentId === r.trialId && isDeepStrictEqual(draft.roles, roles) && draft.scorerV2)
    if (proposal) need(fields(proposal.baseProduct, "directory expectedDigest") && relative(proposal.baseProduct.directory) && hash(proposal.baseProduct.expectedDigest))
    need(directories(root) && uint(draft.createdAt) && uint(draft.expiresAt) && draft.expiresAt > draft.createdAt && uint(draft.maxRequests, 1) && uint(draft.maxInputBytes) && uint(draft.maxOutputTokens, 1) && uint(draft.reservationTokens, draft.maxOutputTokens) && uint(draft.estimatedTokens, 1))
    need(fields(draft.stopConditions, "unknownUsage provider402 scopeViolation caseFailure") && Object.values(draft.stopConditions).every(v => v === "stop"))
    need(Array.isArray(draft.cases) && draft.cases.length >= 1 && draft.cases.length <= 16 && new Set(draft.cases.map(c => c.id)).size === draft.cases.length && Array.isArray(r.split) && r.split.length === draft.cases.length && r.split.every(row => row.inputSeed === null))
    const factory = createExperimentFactory(policy), initialPins = factory.sourcePins(), prompts = new Map<string, string>()
    need(fields(draft.scorer, "path sha256 version") && initialPins[draft.scorer.path] === draft.scorer.sha256 && hash(draft.scorer.sha256))
    const cfg = draft.scorerV2!
    need(fields(cfg, "path sha256 version deliverySelection oracles") && cfg.deliverySelection === "unique" && initialPins[cfg.path] === cfg.sha256 && hash(cfg.sha256) && isDeepStrictEqual(Object.keys(cfg.oracles).sort(), draft.cases.map(c => c.id).sort()))
    const casePins = () => draft.cases.map(c => {
      need(fields(c, "id directory reps files preset") && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(c.id) && uint(c.reps, 1) && c.reps <= 512)
      const prefix = relative(c.directory) + "/", actual = captureExperimentSourcePins({ ...policy, sourcePaths: [c.directory] })
      need(isDeepStrictEqual(Object.fromEntries(Object.entries(actual).map(([name, pin]) => [name.slice(prefix.length), pin])), c.files) && hash(c.files["prompt.txt"]) && hash(c.files["case.json"]))
      const source = uniqueControlJSON(bytes(root, prefix + "case.json")); need(source.id === c.id && Array.isArray(source.data) && source.data.every((item: any) => item && hash(c.files[item.name])))
      const oracle = cfg.oracles[c.id]!; need(fields(oracle, "path sha256 taskKind") && hash(oracle.sha256) && initialPins[oracle.path] === oracle.sha256 && ["describe", "ols_fe", "arci"].includes(oracle.taskKind))
      const prompt = bytes(root, prefix + "prompt.txt", 16 * 1024); need(sha(prompt) === c.files["prompt.txt"]); prompts.set(c.id, new TextDecoder("utf-8", { fatal: true }).decode(prompt))
      return actual
    })
    const originalCases = casePins(), productDir = ".evolution/products/" + r.trialId, governancePath = ".evolution/governance/" + r.trialId + ".json", trialPath = ".evolution/trials/" + r.trialId + "/manifest.json", reviewDir = ".evolution/reviews/" + r.trialId
    for (const slot of [productDir, path.posix.dirname(trialPath), reviewDir, ...(proposal ? [] : [governancePath])]) absent(root, slot)
    const configuredPython = pythonBin(), binary = fs.realpathSync(configuredPython); need(path.isAbsolute(configuredPython) && fs.lstatSync(binary).isFile())
    const proofInput = proposal && Buffer.from(JSON.stringify({ start: proposal.start, candidate: proposal.candidate, offlineCheck: proposal.offlineCheck }))
    const proofRaw = proofInput && python(binary, CANDIDATE, root, proofInput)
    const checked = proofRaw ? uniqueControlJSON(proofRaw) as CandidateProof : null
    const governanceRaw = checked ? bytes(root, checked.proof.governance.path, GOVERNANCE_LIMIT) : python(binary, CAPTURE, root)
    const governance = checked ? checked.proof.governance : { path: governancePath, sha256: sha(governanceRaw) }
    need(sha(governanceRaw) === governance.sha256)
    if (!proposal) { uniqueControlJSON(governanceRaw); write(root, governancePath, governanceRaw) }
    const live = { baseInstructions: path.join(root, "config/base-instructions.md"), compactPrompt: path.join(root, "config/compact-prompt.md"), skills: path.join(root, "skills") }
    exclusive(root, productDir)
    const base = proposal ? readProductSnapshot(path.join(root, proposal.baseProduct.directory)) : captureProductSnapshot(path.join(root, productDir, "static"), live, { kind: "static" })
    need(base)
    const ref = (product: ProductSnapshot) => ({ directory: relative(path.relative(root, product.directory).split(path.sep).join("/")), expectedDigest: product.digest })
    const baseRef = ref(base), bindings: any[] = []
    const dynamicPins: Record<string, string> = { [governance.path]: governance.sha256 }
    const products = [base]
    if (proposal) {
      need(checked && checked.proof.baseProductDigest === base.digest && isDeepStrictEqual(proposal.baseProduct, baseRef))
      assertProductSnapshotSources({ directory: base.directory, expectedDigest: base.digest }, live)
      const selected = candidateProduct(root, productDir, base, proposal.candidate, checked.targets)
      products.push(selected)
      for (const p of [proposal.start, proposal.candidate, proposal.offlineCheck]) dynamicPins[p.path] = p.sha256
      for (const c of draft.cases) for (const role of roles) bindings.push({ caseId: c.id, role, product: role === "baseline" ? baseRef : ref(selected), selection: { kind: "static" }, selectionSource: "operator_frozen", retrieval: null })
    } else {
      const fixed = { baseInstructions: path.join(base.directory, "base-instructions.md"), compactPrompt: path.join(base.directory, "compact-prompt.md"), skills: path.join(base.directory, "skills") }
      const none = captureProductSnapshot(path.join(root, productDir, "none"), fixed, { kind: "none" }); products.push(none)
      exclusive(root, productDir + "/retrieved")
      for (const c of draft.cases) {
        const retrieval = retrieveProductSkills({ directory: base.directory, expectedDigest: base.digest }, prompts.get(c.id)!)
        const selected = captureProductSnapshot(path.join(root, productDir, "retrieved", c.id), fixed, { kind: "retrieved", names: retrieval.names }); products.push(selected)
        for (const role of roles) bindings.push({ caseId: c.id, role, product: ref(role === "none" ? none : role === "static" ? base : selected), selection: role === "retrieved" ? { kind: role, names: retrieval.names } : { kind: role }, selectionSource: role === "retrieved" ? retrieval.ruleVersion : "operator_frozen", retrieval: role === "retrieved" ? { querySHA256: retrieval.querySHA256, sourceProductDigest: retrieval.sourceProductDigest, fallback: retrieval.fallback } : null })
      }
    }
    for (const product of products) for (const name of ["manifest.json", ...Object.keys(product.files)]) { const rel = ref(product).directory + "/" + name; dynamicPins[rel] = sha(bytes(root, rel)) }
    const P = { ...draft, sourcePins: Object.fromEntries(Object.entries({ ...initialPins, ...dynamicPins }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) }
    const scope = trialScopeSHA256(P, trialPath), trial = { schema: "killstata_evolution_trial", version: 1, kind, trialId: r.trialId, start: proposal?.start ?? null, candidate: proposal?.candidate ?? null, offlineCheck: proposal?.offlineCheck ?? null, baseProduct: baseRef, governance, batchScopeSHA256: scope, purpose: r.purpose, split: r.split, productBindings: bindings, schedule: r.schedule, criteria: r.criteria }
    const trialPin = uniqueControlJSON(python(binary, FREEZE, root, Buffer.from(JSON.stringify(trial) + "\n"))) as TrialPin
    need(fields(trialPin, "path sha256") && trialPin.path === trialPath && hash(trialPin.sha256) && sha(bytes(root, trialPath, LIMIT)) === trialPin.sha256)
    const allowed = new Set(draft.cases.flatMap(c => Array.from({ length: c.reps }, (_, i) => roles.map(role => JSON.stringify([c.id, i + 1, role])))).flat())
    need(allowed.size <= 512 && allowed.size <= draft.maxRequests && r.schedule.length === allowed.size && r.schedule.every(row => allowed.delete(JSON.stringify([row.caseId, row.rep, row.role]))) && !allowed.size)
    const M = { ...P, controlledTrial: trialPin, sourcePins: { ...P.sourcePins, [trialPin.path]: trialPin.sha256 } }
    need(trialScopeSHA256(M, trialPath) === scope); const raw = Buffer.from(JSON.stringify(M) + "\n"); need(raw.length <= LIMIT)
    exclusive(root, reviewDir)
    need(isDeepStrictEqual(factory.sourcePins(), initialPins) && isDeepStrictEqual(casePins(), originalCases) && bytes(root, governance.path, GOVERNANCE_LIMIT).equals(governanceRaw))
    need(proofInput && proofRaw ? python(binary, CANDIDATE, root, proofInput).equals(proofRaw) : python(binary, CAPTURE, root).equals(governanceRaw))
    assertProductSnapshotSources({ directory: base.directory, expectedDigest: base.digest }, live)
    for (const product of products) need(readProductSnapshot(product.directory)?.digest === product.digest)
    for (const [file, expected] of Object.entries(dynamicPins)) need(sha(bytes(root, file)) === expected)
    need(pythonBin() === configuredPython && fs.realpathSync(configuredPython) === binary)
    const manifest = reviewDir + "/manifest.json"; write(root, manifest, raw)
    return { trialPin, manifestPath: path.join(root, manifest), manifestSha256: sha(raw), reviewOnly: true }
  } catch (error) { if (error instanceof SkillTrialPreparationError) throw error; throw new SkillTrialPreparationError() }
}
