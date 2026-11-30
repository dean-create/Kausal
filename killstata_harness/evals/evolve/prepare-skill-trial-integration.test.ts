import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { prepareSkillSelectionTrial } from "./prepare-skill-trial"
import { createExperimentFactory, type ExperimentPolicy } from "../runner/experiment"
import { BudgetOwner } from "../runner/budget"

test("prepared review enters the original factory only after a separate synthetic approval", () => {
  const root = mkdtempSync(path.resolve(import.meta.dir, "../../.cache/skill-trial-integration-")), control = path.join(root, "control"), trialId = randomUUID()
  const sha = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex")
  const put = (name: string, value: string) => { const full = path.join(root, name); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, value); return sha(value) }
  put("config/base-instructions.md", "Synthetic base only\n"); put("config/compact-prompt.md", "Synthetic compact only\n")
  put("skills/panel/SKILL.md", "---\nname: panel\ndescription: panel fixed effects\n---\nSynthetic instructions only\n")
  const scorer = put("score.py", "# never execute\n"), scorerV2 = put("score_v2.py", "# never execute strict scorer\n")
  const files = Object.fromEntries(Object.entries({ "case.json": JSON.stringify({ id: "c1", data: [{ name: "data.csv" }] }), "prompt.txt": "panel fixed effects\n", "data.csv": "x,y\n1,2\n" }).map(([name, value]) => [name, put(`evals/cases/c1/${name}`, value)]))
  const oracle = put("evals/oracles-v2/c1.json", JSON.stringify({ schema: "killstata_score_v2_oracle", version: 1, caseId: "c1", taskKind: "ols_fe" }))
  const policy: ExperimentPolicy = { sourceRoot: root, controlDirectory: control, ownerId: "synthetic-builder-integration", limit: 10000, sourcePaths: ["config", "skills", "score.py", "score_v2.py", "evals/cases", "evals/oracles-v2"], allowedBaseURL: "http://127.0.0.1:1/v1", now: () => 2000 }
  const draft: any = { schema: "killstata_experiment_manifest", version: 1, experimentId: trialId, batchId: "synthetic-new-batch", provider: "deepseek", createdAt: 1000, expiresAt: 10000,
    scorer: { path: "score.py", sha256: scorer, version: "synthetic-v1" }, scorerV2: { path: "score_v2.py", sha256: scorerV2, version: "2.1.0", deliverySelection: "unique", oracles: { c1: { path: "evals/oracles-v2/c1.json", sha256: oracle, taskKind: "ols_fe" } } },
    roles: ["none", "static", "retrieved"], model: "synthetic-model", baseURL: policy.allowedBaseURL, maxRequests: 6, maxInputBytes: 10000, maxOutputTokens: 20, reservationTokens: 200, estimatedTokens: 1000,
    stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: "c1", directory: "evals/cases/c1", reps: 1, files, preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  const registration: any = { trialId, purpose: "screening", split: [{ caseId: "c1", partition: "development", use: "affected", inputSeed: null }], schedule: ["retrieved", "none", "static"].map(role => ({ caseId: "c1", rep: 1, role })),
    criteria: { primaryContrast: { baselineRole: "static", treatmentRole: "retrieved" }, metric: "actualTokens", aggregate: "per_case_median_paired_saved", minSavedTokens: 1, requiredRegression: "stop", sentinelRegression: "stop" } }
  const prepared = prepareSkillSelectionTrial(policy, draft, registration), factory = createExperimentFactory(policy)
  expect(prepared.reviewOnly).toBe(true); expect(existsSync(control)).toBe(false)
  expect(() => factory.prepare(prepared.manifestPath, path.join(control, "approvals/missing.json"))).toThrow()
  expect(existsSync(control)).toBe(false)
  BudgetOwner.create(control, { ownerId: policy.ownerId, limit: policy.limit }); mkdirSync(path.join(control, "approvals"))
  const approval = path.join(control, "approvals/synthetic.json")
  writeFileSync(approval, JSON.stringify({ schema: "killstata_evolution_eval_approval", version: 1, approvalRef: "synthetic test only; no real permission", manifestSha256: prepared.manifestSha256, trialSha256: prepared.trialPin.sha256, approvedAt: 1500, expiresAt: 9000 }))
  const approved = factory.prepare(prepared.manifestPath, approval)
  expect(approved.schedule).toEqual(registration.schedule)
  const run = factory.openRun(prepared.manifestPath, approval, registration.schedule[0])
  try {
    const trial = JSON.parse(readFileSync(path.join(root, prepared.trialPin.path), "utf8")), binding = trial.productBindings.find((b: any) => b.caseId === "c1" && b.role === "retrieved")
    expect(run.runSpec.trial).toEqual({ pin: prepared.trialPin, scheduleIndex: 0, condition: "retrieved", product: { directory: path.join(root, binding.product.directory), expectedDigest: binding.product.expectedDigest } })
    expect(run.snapshot()).toMatchObject({ knownSpent: 0, requestCount: 0, blocked: false })
  } finally { run.close() }
})
