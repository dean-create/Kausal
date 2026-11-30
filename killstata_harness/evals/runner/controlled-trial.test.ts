import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { BudgetOwner } from "./budget"
import { createExperimentFactory, type ExperimentPolicy } from "./experiment"
import { captureProductSnapshot } from "../../apps/gateway/src/execution-snapshot"
import { pythonBin } from "../../apps/gateway/src/env"
import { trialScopeSHA256 } from "../evolve/trial-scope"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import { runControlledTrial } from "../evolve/run-controlled-trial"
import * as trialPreparation from "../evolve/prepare-skill-trial"
import * as promotion from "./promotion-evidence"
import * as application from "../evolve/apply-candidate"
import * as activation from "../evolve/create-applied-workspace"
import { createWorkspace, listWorkspaces, workspacePaths } from "../../apps/gateway/src/workspaces"
import { readThreadInstructions } from "../../apps/gateway/src/instruction-snapshots"
import { WorkspaceWorker } from "../../apps/gateway/src/worker"

const ROOT = path.resolve(import.meta.dir, "../.."), sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex")
function fixture(options: { legacyApproval?: boolean; badSelection?: boolean; currentBaseMismatch?: boolean; emptySkills?: boolean; repeated?: boolean; candidate?: "valid" | "extra" | "wrongTarget" | "forgedReceipt" } = {}) {
  const dir = mkdtempSync(path.join(ROOT, ".cache/controlled-trial-test-")), sourceRoot = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  const put = (name: string, content: string) => { const file = path.join(sourceRoot, name); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content) }
  put("config/base-instructions.md", "Synthetic base.\n"); put("config/compact-prompt.md", "Synthetic compact.\n")
  if (options.emptySkills) mkdirSync(path.join(sourceRoot, "skills"))
  else {
    for (const name of ["data-check", "fe", "iv"]) put(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${name === "fe" ? "panel fixed effects" : name === "iv" ? "instrumental variables" : "data validation"}\n---\nSynthetic ${name}.\n`)
    put("skills/fe/helper.py", "# retained helper\n")
  }
  put("score.py", "# synthetic legacy scorer\n"); put("score-v2.py", "# synthetic strict scorer\n")
  const inputs: Record<string, string> = { "case.json": JSON.stringify({ id: "c1", data: [{ name: "data.csv" }] }), "prompt.txt": "panel fixed effects\n", "data.csv": "x,y\n1,2\n" }
  const caseIds = options.repeated ? ["c1", "sentinel"] : ["c1"]
  const caseFiles = caseIds.map(id => { const complete = { ...inputs, "case.json": JSON.stringify({ id, data: [{ name: "data.csv" }] }) }; return { id, complete } })
  for (const { id, complete } of caseFiles) {
    for (const [name, content] of Object.entries(complete)) put(`evals/cases/${id}/${name}`, content)
    put(`evals/oracles-v2/${id}.json`, JSON.stringify({ schema: "killstata_score_v2_oracle", version: 1, caseId: id, taskKind: "ols_fe" }))
  }
  mkdirSync(path.join(sourceRoot, "products"))
  const source = { baseInstructions: path.join(sourceRoot, "config/base-instructions.md"), compactPrompt: path.join(sourceRoot, "config/compact-prompt.md"), skills: path.join(sourceRoot, "skills") }
  const snapshots = Object.fromEntries(["static", "none", "retrieved"].map(role => [role, captureProductSnapshot(path.join(sourceRoot, "products", role), source,
    role === "retrieved" ? { kind: "retrieved", names: options.emptySkills ? [] : options.badSelection ? ["iv"] : ["data-check", "fe"] } : { kind: role as "static" | "none" })]))
  if (options.currentBaseMismatch) put("config/base-instructions.md", "Changed live base before freezing the manifest.\n")
  const ref = (role: string) => ({ directory: `products/${role}`, expectedDigest: snapshots[role]!.digest })
  const py = (code: string, input = "") => {
    const r = spawnSync(pythonBin(), ["-I", "-B", "-c", `import sys;sys.path.insert(0,sys.argv[1]);${code}`, path.join(ROOT, "evals/evolve"), sourceRoot], { input, encoding: "utf8", timeout: 10000 })
    if (r.status !== 0) throw Error(`Synthetic fixture failed: ${r.stderr}`)
    return JSON.parse(r.stdout)
  }
  const governance = py("import json,pathlib,hashlib;from evolution_governance import capture_governance;raw=(json.dumps(capture_governance(sys.argv[2]),sort_keys=True,separators=(',',':'))+'\\n').encode();p=pathlib.Path(sys.argv[2])/'governance.json';p.write_bytes(raw);print(json.dumps({'path':'governance.json','sha256':hashlib.sha256(raw).hexdigest()}))")
  let proposal: { start: any; candidate: any; offlineCheck: any } | undefined
  const roles = options.candidate ? ["baseline", "candidate"] : ["none", "static", "retrieved"]
  if (options.candidate) {
    const exp = randomUUID(), id = randomUUID(), findingId = "read_repeat-11111111"
    const body = "Synthetic base.\nReuse the imported data description before reopening source files.\n"
    const rationale = `弱点：${findingId}\n预期改善：保持原数据画像，减少重读。\n`
    const artifact = (file: string, content: string) => { put(file, content); return { path: file, sha256: sha(content) } }
    const report = artifact("report.json", JSON.stringify({ schema: "weakness_report", version: 2, findings: [{ id: findingId }] }))
    const evidence = artifact("cause.txt", "Synthetic independent cause reproduction\n")
    const qualification = artifact("qualification.json", JSON.stringify({ schema: "killstata_evolution_qualification", version: 1, reportSHA256: report.sha256, findingId, classification: "skill_or_prompt", basis: "independent_cause_reproduction", evidence }))
    const targets = [{ path: "base-instructions.md", expectedBaseHash: sha("Synthetic base.\n") }]
    const start = py("import json;from evolution_records import freeze_start;print(json.dumps(freeze_start(sys.argv[2],sys.stdin.buffer.read())))", JSON.stringify({ schema: "killstata_evolution_start", version: 1, experimentId: exp, report, findingId, qualification, governance, targets, baseProductDigest: snapshots.static!.digest, proposalLimits: { maxCandidates: 1, maxTargetBytes: 16384, maxTotalBytes: 32768, maxRationaleBytes: 1024 } }))
    const draft = `drafts/${exp}/${id}`
    put(`${draft}/base-instructions.md`, body); put(`${draft}/rationale.md`, rationale)
    const candidate = py("import json;from evolution_records import freeze_candidate;print(json.dumps(freeze_candidate(sys.argv[2],sys.stdin.buffer.read())))", JSON.stringify({ schema: "killstata_evolution_candidate_input", version: 1, start, candidateId: id, candidateOrdinal: 1, targets: [{ ...targets[0], newSHA256: sha(body) }], rationaleSHA256: sha(rationale) }))
    const offlineCheck = options.candidate === "forgedReceipt" ? artifact("offline.json", '{"passed":true}') :
      py("import json;from evolution_offline import freeze_offline;print(json.dumps(freeze_offline(sys.argv[2],json.load(sys.stdin))))", JSON.stringify(candidate))
    proposal = { start, candidate, offlineCheck }
    const treatment = `${draft}/treatment.md`
    put(treatment, options.candidate === "wrongTarget" ? body + "Different candidate bytes.\n" : body)
    let skills = source.skills
    if (options.candidate === "extra") { put("wrong-skills/fe/SKILL.md", "Different skill subset.\n"); skills = path.join(sourceRoot, "wrong-skills") }
    snapshots.candidate = captureProductSnapshot(path.join(sourceRoot, "products/candidate"), { ...source, skills, baseInstructions: path.join(sourceRoot, treatment) })
  }
  BudgetOwner.create(controlDirectory, { ownerId: "synthetic-controlled", limit: 10000 }); mkdirSync(path.join(controlDirectory, "approvals"))
  const policy: ExperimentPolicy = { sourceRoot, controlDirectory, ownerId: "synthetic-controlled", limit: 10000, sourcePaths: ["config", "skills", "score.py", "score-v2.py", "evals/cases", "evals/oracles-v2"], allowedBaseURL: "http://127.0.0.1:12345/v1", now: () => 2000 }
  const factory = createExperimentFactory(policy), trialId = randomUUID(), trialPath = `.evolution/trials/${trialId}/manifest.json`
  const used = proposal ? ["static", "candidate"] : Object.keys(snapshots)
  const dynamicPaths = ["governance.json", ...Object.values(proposal ?? {}).map(pin => pin.path), ...used.flatMap(role => [`products/${role}/manifest.json`, ...Object.keys(snapshots[role]!.files).map(file => `products/${role}/${file}`)])]
  const sourcePins = { ...factory.sourcePins(), ...Object.fromEntries(dynamicPaths.map(file => [file, sha(readFileSync(path.join(sourceRoot, file)))])) }
  const manifest: any = { schema: "killstata_experiment_manifest", version: 1, provider: "deepseek", experimentId: trialId, batchId: "synthetic-controlled-1", createdAt: 1000, expiresAt: 10000,
    sourcePins, scorer: { path: "score.py", sha256: sourcePins["score.py"], version: "synthetic-v1" }, scorerV2: { path: "score-v2.py", sha256: sourcePins["score-v2.py"], version: "synthetic-v2", deliverySelection: "unique", oracles: { c1: { path: "evals/oracles-v2/c1.json", sha256: sourcePins["evals/oracles-v2/c1.json"], taskKind: "ols_fe" } } },
    roles, model: "fake-model", baseURL: policy.allowedBaseURL, maxRequests: 8, maxInputBytes: 10000, maxOutputTokens: 20, reservationTokens: 200, estimatedTokens: 1000,
    stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: "c1", directory: "evals/cases/c1", reps: 1, files: Object.fromEntries(Object.entries(inputs).map(([name, content]) => [name, sha(content)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  if (options.repeated) {
    manifest.cases = caseFiles.map(({ id, complete }) => ({ id, directory: `evals/cases/${id}`, reps: id === "c1" ? 3 : 1,
      files: Object.fromEntries(Object.entries(complete).map(([name, content]) => [name, sha(content)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }))
    for (const { id } of caseFiles) manifest.scorerV2.oracles[id] = { path: `evals/oracles-v2/${id}.json`, sha256: sourcePins[`evals/oracles-v2/${id}.json`], taskKind: "ols_fe" }
  }
  const trial: any = { schema: "killstata_evolution_trial", version: 1, kind: "skill_selection", trialId, start: null, candidate: null, offlineCheck: null, baseProduct: ref("static"), governance,
    batchScopeSHA256: trialScopeSHA256(manifest, trialPath), purpose: "screening", split: [{ caseId: "c1", partition: "development", use: "affected", inputSeed: null }],
    productBindings: ["none", "static", "retrieved"].map(role => ({ caseId: "c1", role, product: ref(role), selection: role === "retrieved" ? { kind: role, names: ["data-check", "fe"] } : { kind: role },
      selectionSource: role === "retrieved" ? "metadata_idf@1" : "operator_frozen", retrieval: role === "retrieved" ? { querySHA256: sha(inputs["prompt.txt"]!), sourceProductDigest: snapshots.static!.digest, fallback: null } : null })),
    schedule: ["retrieved", "none", "static"].map(role => ({ caseId: "c1", rep: 1, role })), criteria: { primaryContrast: { baselineRole: "static", treatmentRole: "retrieved" }, metric: "actualTokens", aggregate: "per_case_median_paired_saved", minSavedTokens: 1, requiredRegression: "stop", sentinelRegression: "stop" } }
  if (proposal) {
    Object.assign(trial, proposal, { kind: "candidate_comparison", productBindings: roles.map(role => ({ caseId: "c1", role, product: ref(role === "baseline" ? "static" : "candidate"), selection: { kind: "static" }, selectionSource: "operator_frozen", retrieval: null })), schedule: ["candidate", "baseline"].map(role => ({ caseId: "c1", rep: 1, role })) })
    trial.criteria.primaryContrast = { baselineRole: "baseline", treatmentRole: "candidate" }
    if (options.repeated) {
      trial.purpose = "repeated_comparison"
      trial.split = [{ caseId: "c1", partition: "holdout", use: "affected", inputSeed: null }, { caseId: "sentinel", partition: "holdout", use: "sentinel", inputSeed: null }]
      trial.productBindings = caseIds.flatMap(caseId => trial.productBindings.map((row: any) => ({ ...row, caseId })))
      trial.schedule = manifest.cases.flatMap((c: any) => Array.from({ length: c.reps }, (_, i) => ["candidate", "baseline"].map(role => ({ caseId: c.id, rep: i + 1, role }))).flat())
    }
  }
  const pin = py("import json;from evolution_trials import freeze_trial;print(json.dumps(freeze_trial(sys.argv[2],sys.stdin.buffer.read())))", JSON.stringify(trial))
  manifest.controlledTrial = pin; manifest.sourcePins[pin.path] = pin.sha256
  const manifestPath = path.join(dir, "manifest.json"), approvalPath = path.join(controlDirectory, "approvals/eval.json")
  const approve = (legacy = !!options.legacyApproval) => {
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(approvalPath, JSON.stringify({ schema: legacy ? "killstata_experiment_approval" : "killstata_evolution_eval_approval", version: 1, manifestSha256: sha(readFileSync(manifestPath)), ...(legacy ? {} : { trialSha256: pin.sha256 }), approvalRef: "synthetic-human-only", approvedAt: 1500, expiresAt: 9000 }))
  }
  approve()
  return { dir, sourceRoot, controlDirectory, policy, manifest, trial, pin, factory, manifestPath, approvalPath, approve }
}

function completedComparison(f: ReturnType<typeof fixture>) {
  const prepared = f.factory.prepare(f.manifestPath, f.approvalPath)
  const rows = [], scores = [], outputDirectory = path.join(f.dir, "comparison-results")
  for (const [i, selection] of f.trial.schedule.entries()) {
    const run = f.factory.openRun(f.manifestPath, f.approvalPath, selection)
    const tokens = selection.role === "candidate" ? 9 : 14, requestId = `synthetic-promotion-${i}`
    try {
      run.start({ readKey: () => "synthetic-key", start: () => undefined })
      run.accounting.reserve({ requestId, threadId: null, turnId: null, model: f.manifest.model, endpointId: endpointId(f.manifest.baseURL), inputBytes: 1, maxOutputTokens: 20, startedAt: 2000 })
      run.accounting.settle({ requestId, threadId: null, turnId: null, model: f.manifest.model, endpointId: endpointId(f.manifest.baseURL), inputBytes: 1, maxOutputTokens: 20, startedAt: 2000 }, { outcome: "completed", rawUsage: { prompt_tokens: tokens - 1, completion_tokens: 1, total_tokens: tokens } })
    } finally { run.close() }
    const proof = { case: selection.caseId, rep: selection.rep, role: selection.role, manifestSha256: prepared.manifestSha256, failure: null }
    const result = { ...proof, tokens, trial: { pin: f.pin, scheduleIndex: i, condition: selection.role, expectedProductDigest: run.runSpec.trial!.product.expectedDigest, actualProductDigest: run.runSpec.trial!.product.expectedDigest } }
    const score = { ...proof, scorerVersion: f.manifest.scorerV2.version, completeSuccess: true,
      sections: Object.fromEntries(["engineering", "numerical", "necessaryDecisions", "delivery"].map(k => [k, { required: true, status: "matched" }])) }
    const directory = path.join(outputDirectory, `${selection.caseId}-${selection.role}-${selection.rep}`), rawResult = JSON.stringify(result), rawScore = JSON.stringify({ ...score, items: ["synthetic strict report item"] })
    mkdirSync(directory, { recursive: true }); writeFileSync(path.join(directory, "result.json"), rawResult); writeFileSync(path.join(directory, "score-v2.json"), rawScore)
    rows.push({ ...result, resultSha256: sha(rawResult) }); scores.push({ ...score, reportSha256: sha(rawScore) })
  }
  return { prepared, rows, scores, outputDirectory }
}

test("promotion seal binds strict evidence to the original ledger and refuses a changed usage row", () => {
  const f = fixture({ candidate: "valid", repeated: true })
  const { prepared, rows, scores, outputDirectory } = completedComparison(f)
  const context = { ...f, outputDirectory, offline: true }
  expect(promotion.sealCandidateEvaluation(context, prepared, [{ ...rows[0]!, tokens: 0 }, ...rows.slice(1)], scores)).toBeNull()
  expect(promotion.sealCandidateEvaluation(context, prepared, rows, scores.map((row, i) => i === 0 ? { ...row, sections: { ...row.sections, necessaryDecisions: { required: true, status: "unknown" } } } : row))).toBeNull()
  const strictFile = path.join(outputDirectory, "c1-candidate-1/score-v2.json"), originalReport = readFileSync(strictFile)
  writeFileSync(strictFile, originalReport.toString("utf8").replace("synthetic strict report item", "different unchanged-summary item"))
  expect(() => promotion.sealCandidateEvaluation(context, prepared, rows, scores)).toThrow()
  writeFileSync(strictFile, originalReport)
  const pin = promotion.sealCandidateEvaluation(context, prepared, rows, scores)
  expect(pin).not.toBeNull()
  const evidence = JSON.parse(readFileSync(path.join(f.controlDirectory, pin!.path), "utf8"))
  expect(evidence).toMatchObject({ lane: "fixture", manifestSha256: prepared.manifestSha256, candidate: f.trial.candidate, trial: f.pin, status: "small_sample_improvement" })
  expect(evidence.observations.map((row: any) => row.actualTokens)).toEqual(rows.map(row => row.tokens))
  expect(evidence.reports[0].strictSha256).toBe(sha(originalReport))
  expect(() => promotion.sealCandidateEvaluation(context, prepared, rows, scores)).toThrow()
  expect(sha(readFileSync(path.join(f.controlDirectory, pin!.path)))).toBe(pin!.sha256)
}, 30_000)

test("independent application publishes exact versions and Native cold-boots both products and rollback", async () => {
  const f = fixture({ candidate: "valid", repeated: true })
  const { prepared, rows, scores, outputDirectory } = completedComparison(f)
  const receipt = promotion.sealCandidateEvaluation({ ...f, outputDirectory, offline: true }, prepared, rows, scores)!
  const worktree = (args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: f.sourceRoot, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" })
    expect(result.status).toBe(0)
  }
  worktree(["init", "-q"]); worktree(["add", "config/base-instructions.md"])
  worktree(["-c", "user.name=Synthetic", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "isolated fixture baseline"])
  const applyApprovalPath = path.join(f.controlDirectory, "approvals/apply.json"), target = path.join(f.sourceRoot, "config/base-instructions.md")
  const approval = { schema: "killstata_evolution_apply_approval", version: 1, approvalRef: "synthetic-apply-only", evidenceSha256: receipt.sha256,
    manifestSha256: prepared.manifestSha256, trialSha256: f.pin.sha256, candidateSha256: f.trial.candidate.sha256,
    expectedBaseDigest: f.trial.baseProduct.expectedDigest, candidateDigest: f.trial.productBindings.find((row: any) => row.role === "candidate").product.expectedDigest, approvedAt: 12000, expiresAt: 16000 }
  const options = { manifestPath: f.manifestPath, evalApprovalPath: f.approvalPath, applyApprovalPath, evidenceSha256: receipt.sha256, manifestSha256: prepared.manifestSha256, lane: "fixture" as const }
  const policy = { ...f.policy, now: () => 13000 }
  const old = readFileSync(target), ledgerPath = path.join(f.controlDirectory, "ledger.jsonl"), ledger = readFileSync(ledgerPath)
  expect(() => application.applyCandidateEvaluation(policy, { ...options, applyApprovalPath: f.approvalPath })).toThrow("应用批准")
  writeFileSync(applyApprovalPath, JSON.stringify({ ...approval, expiresAt: 12500 }))
  expect(() => application.applyCandidateEvaluation(policy, options)).toThrow("应用批准")
  writeFileSync(applyApprovalPath, JSON.stringify(approval))
  expect(() => application.applyCandidateEvaluation(policy, { ...options, lane: "provider" })).toThrow()
  writeFileSync(target, "Dirty staged version\n"); worktree(["add", "config/base-instructions.md"]); writeFileSync(target, old)
  expect(() => application.applyCandidateEvaluation(policy, options)).toThrow("应用基线")
  expect(existsSync(path.join(f.controlDirectory, "evolution-applied"))).toBe(false)
  worktree(["add", "config/base-instructions.md"])

  const applied = application.applyCandidateEvaluation(policy, options)
  const raw = readFileSync(path.join(f.controlDirectory, applied.path))
  expect(sha(raw)).toBe(applied.sha256)
  const record = JSON.parse(raw.toString("utf8"))
  expect(record).toMatchObject({ evidence: receipt, baseProduct: { expectedDigest: approval.expectedBaseDigest }, candidateProduct: { expectedDigest: approval.candidateDigest } })
  expect(readFileSync(path.join(f.controlDirectory, record.baseProduct.directory, "base-instructions.md"))).toEqual(old)
  expect(readFileSync(path.join(f.controlDirectory, record.candidateProduct.directory, "base-instructions.md"), "utf8")).toContain("Reuse the imported data description")
  expect(readFileSync(target)).toEqual(old)
  expect(readFileSync(ledgerPath)).toEqual(ledger)
  expect(() => application.applyCandidateEvaluation(policy, options)).toThrow()
  expect(readFileSync(path.join(f.controlDirectory, applied.path))).toEqual(raw)

  const savedData = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = path.join(f.dir, "activation-data")
  try {
    const pick = { lane: "fixture" as const, manifestSha256: prepared.manifestSha256, appliedSha256: applied.sha256, name: "Synthetic research" }
    expect(() => activation.createAppliedWorkspace(policy, { ...pick, appliedSha256: "0".repeat(64), side: "candidate" })).toThrow()
    const oldWorkspace = createWorkspace("Existing base research", { ...f.trial.baseProduct, directory: path.join(f.sourceRoot, f.trial.baseProduct.directory) })
    const upgraded = activation.createAppliedWorkspace(policy, { ...pick, side: "candidate" })
    const restored = activation.createAppliedWorkspace(policy, { ...pick, side: "base" })
    expect(upgraded.id).not.toBe(restored.id)
    const file = (id: string) => path.join(workspacePaths(id).codexHome, "harness-product/base-instructions.md")
    expect(readFileSync(file(upgraded.id), "utf8")).toContain("Reuse the imported data description")
    expect(readFileSync(file(restored.id))).toEqual(old)
    writeFileSync(path.join(f.sourceRoot, "evals/score.py"), "late governance change\n")
    expect(() => activation.createAppliedWorkspace(policy, { ...pick, side: "base" })).toThrow()
    expect(new Set(listWorkspaces().map(w => w.id))).toEqual(new Set([oldWorkspace.id, upgraded.id, restored.id]))
    expect(readFileSync(file(upgraded.id), "utf8")).toContain("Reuse the imported data description")
    expect(readFileSync(file(restored.id))).toEqual(old)

    let upstreamRequests = 0
    const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { upstreamRequests++; return new Response("unexpected model request", { status: 500 }) } })
    const selections = [[oldWorkspace, approval.expectedBaseDigest], [upgraded, approval.candidateDigest], [restored, approval.expectedBaseDigest]] as const
    const pids: number[][] = []
    try {
      for (const [ws, expectedDigest] of selections) {
        const observations: number[] = []
        const worker = new WorkspaceWorker(ws.id, { url: `http://127.0.0.1:${local.port}/v1`, token: "synthetic", modelId: "synthetic-evolution", expectedCodexVersion: "0.166.0" })
        try {
          for (const _ of [1, 2]) {
            const tid = await worker.createThread(), child = (worker as any).rpc.child as { pid: number | undefined; exitCode: number | null; signalCode: string | null }
            expect(readThreadInstructions(workspacePaths(ws.id), tid)).toMatchObject({ productDigest: expectedDigest, baseInstructions: readFileSync(file(ws.id), "utf8") })
            expect(readFileSync(path.join(workspacePaths(ws.id).codexHome, "skills/fe/helper.py"), "utf8")).toBe("# retained helper\n")
            expect(child.pid).toBeGreaterThan(0); observations.push(child.pid!)
            await worker.stopAndWait()
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
          }
        } finally { await worker.stopAndWait() }
        expect(new Set(observations).size).toBe(2); pids.push(observations)
      }
      expect(upstreamRequests).toBe(0)
      console.log(JSON.stringify({ ownedNativePidsByWorkspace: pids, allExited: true, upstreamRequests }))
    } finally { local.stop(true) }
  } finally { if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = savedData }
}, 45000)

test("controlled manifest rejects legacy approval before owner mutation", () => {
  const f = fixture({ legacyApproval: true }), before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
  expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
  expect(existsSync(path.join(f.controlDirectory, "runs"))).toBe(false)
}, 30_000)

test("approved candidate comparison resolves the exact checked product for each role", () => {
  const f = fixture({ candidate: "valid" })
  expect(f.factory.prepare(f.manifestPath, f.approvalPath).schedule).toEqual(f.trial.schedule)
  for (const [i, selection] of f.trial.schedule.entries()) {
    const run = f.factory.openRun(f.manifestPath, f.approvalPath, selection)
    try {
      const binding = f.trial.productBindings.find((b: any) => b.role === selection.role)
      expect(run.runSpec.trial).toEqual({ pin: f.pin, scheduleIndex: i, condition: selection.role, product: { directory: path.join(f.sourceRoot, binding.product.directory), expectedDigest: binding.product.expectedDigest } })
      expect(run.snapshot().requestCount).toBe(0)
    } finally { run.close() }
  }
}, 30_000)

test.each([false, true])("candidate preparation builds review-only materials accepted by the original factory (empty skills=%s)", (emptySkills) => {
  const f = fixture({ candidate: "valid", emptySkills }), before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
  const trialId = randomUUID(), { sourcePins, controlledTrial, ...draft } = f.manifest
  const { purpose, split, schedule, criteria, start, candidate, offlineCheck, baseProduct } = f.trial
  const result = trialPreparation.prepareCandidateComparisonTrial(f.policy, { ...draft, experimentId: trialId, batchId: "review-only-candidate" },
    { trialId, purpose, split, schedule, criteria, start, candidate, offlineCheck, baseProduct })
  expect(result.reviewOnly).toBe(true)
  const approvalPath = path.join(f.controlDirectory, "approvals/candidate-eval.json")
  expect(existsSync(approvalPath)).toBe(false)
  expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
  writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_evolution_eval_approval", version: 1, manifestSha256: result.manifestSha256, trialSha256: result.trialPin.sha256, approvalRef: "synthetic candidate approval", approvedAt: 1500, expiresAt: 9000 }))
  const prepared = f.factory.prepare(result.manifestPath, approvalPath)
  expect(prepared.schedule).toEqual(schedule)
  expect(prepared.trial?.kind).toBe("candidate_comparison")
  expect(prepared.trial?.productBindings.find(x => x.role === "candidate")?.product.expectedDigest).toEqual(f.trial.productBindings.find((x: any) => x.role === "candidate").product.expectedDigest)
}, 30_000)

test("fresh evaluation approval cannot bless forged offline proof or unrelated product edits", () => {
  for (const candidate of ["extra", "wrongTarget", "forgedReceipt"] as const) {
    const f = fixture({ candidate }), before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
    expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow("受控实验")
    expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
  }
}, 30_000)

test("frozen schedule and exact product enter the original factory run", () => {
  const f = fixture(), prepared = f.factory.prepare(f.manifestPath, f.approvalPath) as any
  expect(prepared.schedule).toEqual(f.trial.schedule)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.trial.schedule[0])
  try {
    expect((run.runSpec as any).trial).toEqual({ pin: f.pin, scheduleIndex: 0, condition: "retrieved", product: { directory: path.join(f.sourceRoot, "products/retrieved"), expectedDigest: f.trial.productBindings[2].product.expectedDigest } })
    let keys = 0
    run.start({ readKey: () => { keys++; return "synthetic-key" }, start: () => "synthetic-start" })
    expect(keys).toBe(1)
    expect(run.snapshot().requestCount).toBe(0)
  } finally { run.close() }
}, 30_000)

test("changed scope, product subset and current base are refused without new grants", () => {
  for (const mode of ["scope", "product", "base"] as const) {
    const f = fixture({ badSelection: mode === "product" }), before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
    if (mode === "scope") { f.manifest.maxRequests++; f.approve() }
    if (mode === "base") { writeFileSync(path.join(f.sourceRoot, "config/base-instructions.md"), "changed current base\n"); f.manifest.sourcePins["config/base-instructions.md"] = sha("changed current base\n"); f.approve() }
    expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
    expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
  }
}, 30_000)

test("approval bytes replaced after openRun cannot read a key", () => {
  const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
  const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.trial.schedule[0]); let keys = 0
  writeFileSync(f.approvalPath, readFileSync(f.approvalPath, "utf8") + " ")
  try { expect(() => run.start({ readKey: () => { keys++; return "synthetic-key" }, start: () => {} })).toThrow(); expect(keys).toBe(0) } finally { run.close() }
}, 30_000)

test("current base cannot differ even when scope and all source pins match", () => {
  const f = fixture({ currentBaseMismatch: true }), before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
  expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow("受控实验")
  expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
}, 30_000)

test("importing the shared run-all execution body has no CLI or owner side effects", () => {
  const r = spawnSync(process.execPath, ["--no-env-file", "-e", `await import(${JSON.stringify(path.join(ROOT, "evals/runner/run-all.ts"))});console.log('IMPORTED_WITHOUT_RUNNING')`], { cwd: ROOT, encoding: "utf8", timeout: 10000, env: { PATH: process.env.PATH } })
  expect({ status: r.status, stdout: r.stdout.trim() }).toEqual({ status: 0, stdout: "IMPORTED_WITHOUT_RUNNING" })
}, 30_000)

test("each controlled reserve rechecks approval and unknown usage retains its reservation", () => {
  for (const mode of ["approval", "unknown"]) {
    const f = fixture(); f.factory.prepare(f.manifestPath, f.approvalPath)
    const run = f.factory.openRun(f.manifestPath, f.approvalPath, f.trial.schedule[0])
    const request = { requestId: "synthetic-trial-request", threadId: null, turnId: null, model: f.manifest.model, endpointId: endpointId(f.manifest.baseURL), inputBytes: 10, maxOutputTokens: 20, startedAt: 2000 }
    try {
      run.start({ readKey: () => "synthetic-key", start: ({ accounting }) => {
        if (mode === "approval") {
          writeFileSync(f.approvalPath, readFileSync(f.approvalPath, "utf8") + " ")
          expect(() => accounting.reserve(request)).toThrow()
          expect(run.snapshot().requestCount).toBe(0)
        } else {
          accounting.reserve(request)
          expect(() => accounting.settle(request, { outcome: "unknown", reason: "stream_failed" })).toThrow()
          expect(run.snapshot()).toMatchObject({ blocked: true, outstandingReservation: 200, knownSpent: 0, requestCount: 1 })
          expect(run.snapshot().requests[0]).toMatchObject({ status: "unknown" })
        }
      } })
    } finally { run.close() }
    if (mode === "unknown") {
      const before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
      expect(() => f.factory.prepare(f.manifestPath, f.approvalPath)).toThrow()
      expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
    }
  }
}, 30_000)

test("the callable requires the separately reviewed Trial pin before granting a batch", async () => {
  const f = fixture(), offlineFixture = path.join(f.dir, "offline-fixture.json"), outDirectory = path.join(f.dir, "out")
  writeFileSync(offlineFixture, JSON.stringify({ schema: "killstata_offline_experiment_fixture", version: 1, ...f.policy }))
  const before = readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))
  await expect(runControlledTrial({ trialPin: { ...f.pin, sha256: "0".repeat(64) }, manifestPath: f.manifestPath, evalApprovalPath: f.approvalPath, outDirectory, offlineFixture })).rejects.toThrow()
  expect(readFileSync(path.join(f.controlDirectory, "ledger.jsonl"))).toEqual(before)
  expect(existsSync(outDirectory)).toBe(false)
}, 30_000)
