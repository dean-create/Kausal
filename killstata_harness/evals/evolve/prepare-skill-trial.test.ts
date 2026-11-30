import { expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import * as fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { createExperimentFactory, type ExperimentPolicy } from "../../evals/runner/experiment"
import { readProductSnapshot } from "../../apps/gateway/src/execution-snapshot"
import { pythonBin } from "../../apps/gateway/src/env"
import { trialScopeSHA256 } from "../../evals/evolve/trial-scope"
import { prepareSkillSelectionTrial, SkillTrialPreparationError } from "./prepare-skill-trial"

const ROOT = path.resolve(import.meta.dir, "../.."), AREA = path.join(ROOT, ".cache/s12-skill-trial-builder-20261116")
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
function fixture() {
  fs.mkdirSync(path.join(AREA, "fixtures"), { recursive: true }); const root = fs.mkdtempSync(path.join(AREA, "fixtures/root-")), control = path.join(root, "never-open-owner"), trialId = randomUUID()
  const put = (file: string, value: string, mode = 0o644) => { const full = path.join(root, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, value, { mode }); fs.chmodSync(full, mode); return sha(value) }
  put("config/base-instructions.md", "synthetic base only\n"); put("config/compact-prompt.md", "synthetic compact only\n")
  const descriptions = { "data-check": "universal data", "research-workflow": "universal workflow", panel: "panel fixed effect", iv: "instrumental variables" }
  for (const [name, description] of Object.entries(descriptions)) {
    put(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${description}\n---\nSynthetic instructions.\n`)
    put(`skills/${name}/helper.py`, `raise RuntimeError("MUST_NOT_EXECUTE_${name}")\n`, 0o755)
  }
  put("score.py", "# synthetic old scorer, never executed\n"); put("score_v2.py", "# synthetic strict scorer, never executed\n"); put("evals/runner/guard.ts", "// protected synthetic governance\n")
  const cases = ["panel-case", "iv-case"].map((id, index) => {
    const directory = "evals/cases/" + id
    const files = { "prompt.txt": index ? "instrumental variables\n\n" : "panel fixed effect\n\n", "case.json": JSON.stringify({ id, data: [{ name: "data.csv" }] }), "data.csv": "x,y\n1,2\n", "reference.json": JSON.stringify({ poisonQuery: index ? "panel fixed effect" : "instrumental variables" }) }
    for (const [name, value] of Object.entries(files)) put(directory + "/" + name, value)
    put("evals/oracles-v2/" + id + ".json", JSON.stringify({ schema: "killstata_score_v2_oracle", version: 1, caseId: id, taskKind: "ols_fe" }))
    return { id, directory, reps: 1, files: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, sha(value)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }
  })
  const policy: ExperimentPolicy = { sourceRoot: root, controlDirectory: control, ownerId: "never-initialize", limit: null, sourcePaths: ["config", "skills", "score.py", "score_v2.py", "evals/cases", "evals/oracles-v2", "evals/runner"], allowedBaseURL: "https://synthetic.invalid/v1", now: () => 2000 }
  const sourcePins = createExperimentFactory(policy).sourcePins()
  const draft: any = { schema: "killstata_experiment_manifest", version: 1, experimentId: trialId, batchId: "synthetic-review-batch", provider: "deepseek", createdAt: 1000, expiresAt: 10000,
    scorer: { path: "score.py", sha256: sourcePins["score.py"], version: "synthetic-v1" }, scorerV2: { path: "score_v2.py", sha256: sourcePins["score_v2.py"], version: "2.1.0", deliverySelection: "unique", oracles: Object.fromEntries(cases.map(c => [c.id, { path: "evals/oracles-v2/" + c.id + ".json", sha256: sourcePins["evals/oracles-v2/" + c.id + ".json"], taskKind: "ols_fe" }])) },
    roles: ["none", "static", "retrieved"], model: "synthetic-model", baseURL: policy.allowedBaseURL, maxRequests: 12, maxInputBytes: 10000, maxOutputTokens: 50, reservationTokens: 500, estimatedTokens: 3000,
    stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases }
  const registration: any = { trialId, purpose: "screening", split: cases.map(c => ({ caseId: c.id, partition: "development", use: "affected", inputSeed: null })), schedule: cases.flatMap(c => ["retrieved", "none", "static"].map(role => ({ caseId: c.id, rep: 1, role }))),
    criteria: { primaryContrast: { baselineRole: "static", treatmentRole: "retrieved" }, metric: "actualTokens", aggregate: "per_case_median_paired_saved", minSavedTokens: 1, requiredRegression: "stop", sentinelRegression: "stop" } }
  return { root, control, trialId, put, policy, draft, registration }
}
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))

test("三条件按完整固定prompt自动检索、复制helper和mode，冻结Scope/Trial但没有批准或owner", () => {
  const f = fixture(), original = structuredClone(f.draft), prepared: any = prepareSkillSelectionTrial(f.policy, f.draft, f.registration)
  expect(prepared.reviewOnly).toBe(true); expect(Object.keys(prepared).sort()).toEqual(["manifestPath", "manifestSha256", "reviewOnly", "trialPin"])
  expect(f.draft).toEqual(original); expect(fs.existsSync(f.control)).toBe(false)
  const manifest = read(prepared.manifestPath), trial = read(path.join(f.root, prepared.trialPin.path))
  expect(manifest.controlledTrial).toEqual(prepared.trialPin); expect(sha(fs.readFileSync(prepared.manifestPath))).toBe(prepared.manifestSha256)
  expect(manifest.sourcePins[prepared.trialPin.path]).toBe(prepared.trialPin.sha256); expect(trial.batchScopeSHA256).toBe(trialScopeSHA256(manifest, prepared.trialPin.path))
  for (const [key, value] of Object.entries(original)) expect(manifest[key]).toEqual(value)
  expect(trial.kind).toBe("skill_selection"); expect([trial.start, trial.candidate, trial.offlineCheck]).toEqual([null, null, null]); expect(trial.schedule).toEqual(f.registration.schedule)
  for (const row of trial.productBindings) {
    const product = readProductSnapshot(path.join(f.root, row.product.directory))!; expect(product.digest).toBe(row.product.expectedDigest)
    const names = Object.keys(product.files).filter(name => name.endsWith("/SKILL.md")).map(name => name.split("/")[1])
    expect(names).toEqual(row.role === "none" ? [] : row.role === "static" ? ["data-check", "iv", "panel", "research-workflow"] : ["data-check", row.caseId === "panel-case" ? "panel" : "iv", "research-workflow"].sort())
    for (const name of names) { const file = `skills/${name}/helper.py`; expect(fs.readFileSync(path.join(product.directory, file))).toEqual(fs.readFileSync(path.join(f.root, file))); expect(fs.statSync(path.join(product.directory, file)).mode & 0o777).toBe(0o755) }
    if (row.role === "retrieved") { const c = f.draft.cases.find((c: any) => c.id === row.caseId); expect(row.selectionSource).toBe("metadata_idf@1"); expect(row.retrieval.querySHA256).toBe(c.files["prompt.txt"]) }
  }
  const checked = cp.spawnSync(pythonBin(), ["-I", "-B", path.join(ROOT, "evals/evolve/evolution_control.py"), f.root], { input: JSON.stringify(prepared.trialPin), encoding: "utf8", timeout: 20000, env: { PATH: "/usr/bin:/bin" } })
  expect({ status: checked.status, stderr: checked.stderr }).toEqual({ status: 0, stderr: "" }); expect(JSON.parse(checked.stdout)).toEqual(trial)
  expect(() => createExperimentFactory(f.policy).prepare(prepared.manifestPath, path.join(f.control, "approvals/missing.json"))).toThrow(); expect(fs.existsSync(f.control)).toBe(false)
  const old = fs.readFileSync(prepared.manifestPath); expect(() => prepareSkillSelectionTrial(f.policy, f.draft, f.registration)).toThrow(SkillTrialPreparationError); expect(fs.readFileSync(prepared.manifestPath)).toEqual(old)
})

test("错ID/roles/seed、无严格scorer、坏case pin/链接及旧slot确实拒绝，不创建review或owner", () => {
  for (const mode of ["id", "roles", "seed", "scorer", "case", "link", "slot", "stop", "self_pin"] as const) {
    const f = fixture()
    if (mode === "id") f.registration.trialId = randomUUID()
    if (mode === "roles") f.draft.roles.reverse()
    if (mode === "seed") f.registration.split[0].inputSeed = 0
    if (mode === "scorer") delete f.draft.scorerV2
    if (mode === "case") f.draft.cases[0].files["data.csv"] = "0".repeat(64)
    if (mode === "link") { const target = path.join(f.root, f.draft.cases[0].directory, "data.csv"); fs.renameSync(target, target + ".original"); fs.symlinkSync(target + ".original", target) }
    if (mode === "slot") fs.mkdirSync(path.join(f.root, ".evolution/products", f.trialId), { recursive: true })
    if (mode === "stop") f.draft.stopConditions.unknownUsage = "continue"
    if (mode === "self_pin") f.draft.sourcePins = {}
    expect(() => prepareSkillSelectionTrial(f.policy, f.draft, f.registration)).toThrow(SkillTrialPreparationError)
    expect(fs.existsSync(path.join(f.root, ".evolution/reviews", f.trialId, "manifest.json"))).toBe(false); expect(fs.existsSync(f.control)).toBe(false)
  }
})

test("freeze之后产品来源漂移拒绝末尾发布，已留材料保留且不自动重试", () => {
  const f = fixture(), original = cp.spawnSync; let mutated = false
  const hook = spyOn(cp, "spawnSync").mockImplementation(((...args: any[]) => {
    const outcome = (original as any)(...args)
    if (!mutated && args[1]?.some((part: unknown) => typeof part === "string" && part.includes("freeze_trial"))) { mutated = true; f.put("skills/panel/helper.py", "raise RuntimeError('changed but never executed')\n", 0o755) }
    return outcome
  }) as any)
  try { expect(() => prepareSkillSelectionTrial(f.policy, f.draft, f.registration)).toThrow(SkillTrialPreparationError) } finally { hook.mockRestore() }
  expect(mutated).toBe(true); expect(fs.existsSync(path.join(f.root, ".evolution/products", f.trialId))).toBe(true)
  expect(fs.existsSync(path.join(f.root, ".evolution/trials", f.trialId))).toBe(true); expect(fs.existsSync(path.join(f.root, ".evolution/reviews", f.trialId, "manifest.json"))).toBe(false); expect(fs.existsSync(f.control)).toBe(false)
})

test("Python冻结真正执行严格Trial规则：不完整role block不能发布review", () => {
  const f = fixture(), original = cp.spawnSync; let froze = false; f.registration.schedule.splice(0, 1)
  const hook = spyOn(cp, "spawnSync").mockImplementation(((...args: any[]) => { if (args[1]?.some((part: unknown) => typeof part === "string" && part.includes("freeze_trial"))) froze = true; return (original as any)(...args) }) as any)
  try { expect(() => prepareSkillSelectionTrial(f.policy, f.draft, f.registration)).toThrow(SkillTrialPreparationError) } finally { hook.mockRestore() }
  expect(froze).toBe(true)
  expect(fs.existsSync(path.join(f.root, ".evolution/reviews", f.trialId, "manifest.json"))).toBe(false); expect(fs.existsSync(f.control)).toBe(false)
})

test("审核slot创建后替换旧材料或改变来源，均不发布清单", () => {
  for (const mode of ["old_material", "late_source"]) {
    const f = fixture(), destination = path.join(f.root, ".evolution/reviews", f.trialId), old = path.join(f.root, ".evolution/reviews/old-material")
    fs.mkdirSync(old, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(old, "prior.txt"), "keep existing material\n")
    const original = fs.mkdirSync; let injected = false
    const hook = spyOn(fs, "mkdirSync").mockImplementation(((target: any, options: any) => {
      const result = (original as any)(target, options)
      if (!injected && String(target) === destination) {
        injected = true
        if (mode === "late_source") f.put("config/compact-prompt.md", "changed after slot creation\n")
        else { fs.renameSync(destination, destination + ".owned"); fs.renameSync(old, destination) }
      }
      return result
    }) as any)
    try { expect(() => prepareSkillSelectionTrial(f.policy, f.draft, f.registration)).toThrow(SkillTrialPreparationError) } finally { hook.mockRestore() }
    expect(injected).toBe(true)
    expect(fs.existsSync(path.join(destination, "manifest.json"))).toBe(false)
    expect(fs.readFileSync(path.join(mode === "old_material" ? destination : old, "prior.txt"), "utf8")).toBe("keep existing material\n")
    expect(fs.existsSync(f.control)).toBe(false)
  }
})
