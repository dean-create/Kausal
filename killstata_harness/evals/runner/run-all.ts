// 可信parent先校批准清单并grant/close，再逐题启动同owner child；没有真实批次批准时不读key。
// bun --no-env-file evals/runner/run-all.ts --manifest <reviewed.json> --approval <fixed-control/approvals/ref.json> --out <new-results>
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { scanDir } from "./scan"
import { createExperimentOutputDirectory, parseExperimentCLI } from "./experiment-cli"
import { experimentRunId } from "./experiment"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import { summarizeControlledTrial } from "./controlled-trial"
import { sealCandidateEvaluation, sha256 } from "./promotion-evidence"

export async function runApprovedExperiment(cli: ReturnType<typeof parseExperimentCLI>) {
const prepared = cli.factory.prepare(cli.manifestPath, cli.approvalPath)
if (prepared.manifest.roles.includes("proposal")) throw new Error("提案清单须走专用启动入口。")
const out = createExperimentOutputDirectory(cli.outputDirectory, cli.controlDirectory)
// 两个父进程可能都看到空目录，只有取得独占 summary slot 的进程可写该批原始证据。
writeFileSync(path.join(out, "summary.json"), "[]\n", { flag: "wx", mode: 0o600 })
const root = path.resolve(import.meta.dir, "../..")
const py = process.env.KILLSTATA_PYTHON ?? path.join(process.env.KILLSTATA_RUNTIME_DIR ?? path.join(homedir(), ".killstata-harness/runtime"), "venv/bin/python")
const summary: any[] = [], summaryV2: any[] = []
let stopped = false
const schedule = prepared.schedule ?? prepared.manifest.cases.flatMap(c => prepared.manifest.roles.flatMap(role => Array.from({ length: c.reps }, (_, i) => ({ caseId: c.id, role, rep: i + 1 }))))
for (const { caseId, role, rep } of schedule) {
    if (stopped) break
    const c = prepared.manifest.cases.find(c => c.id === caseId)!
    const dir = path.join(out, `${c.id}-${role}-${rep}`), started = Date.now()
    const args = ["--no-env-file", path.join(root, "evals/runner/run-one.ts"), "--manifest", cli.manifestPath, "--approval", cli.approvalPath, "--case", c.id, "--rep", String(rep), "--role", role, "--out", dir, ...(cli.offlineFixture ? ["--offline-fixture", cli.offlineFixture] : []), ...(cli.target === "scnet-glm" ? ["--target", cli.target] : [])]
    const child = spawnSync(process.execPath, args, { cwd: root, env: process.env, encoding: "utf8", timeout: 3600_000 })
    const hits = existsSync(dir) ? scanDir(dir, cli.scanLiterals) : []
    if (hits.length) throw new Error("Experiment stopped: key scanner rejected output")
    let result: any = {}, score: any = {}, resultSha256: string | null = null
    try {
      const raw = readFileSync(path.join(dir, "result.json"))
      result = JSON.parse(raw.toString("utf8"))
      if (prepared.trial?.kind === "candidate_comparison") resultSha256 = sha256(raw)
    } catch {}
    const condition = prepared.trial?.productBindings.find(row => row.caseId === c.id && row.role === role)
    const expectedIndex = prepared.schedule?.findIndex(row => row.caseId === c.id && row.rep === rep && row.role === role)
    const current = result.experiment?.manifestSha256 === prepared.manifestSha256 && (!prepared.trial || result.trial?.pin?.path === prepared.manifest.controlledTrial!.path
      && result.trial.pin.sha256 === prepared.manifest.controlledTrial!.sha256 && result.trial.scheduleIndex === expectedIndex && result.trial.condition === role
      && result.trial.expectedProductDigest === condition?.product.expectedDigest && result.trial.actualProductDigest === condition?.product.expectedDigest)
    const runFailure = child.status !== 0 ? "runner_error" : !current ? "missing_or_stale_result" : result.failure ?? null
    if (child.status === 0 && current && !result.failure) {
      try {
        const verified = cli.factory.verify(cli.manifestPath, cli.approvalPath)
        if (verified.manifestSha256 !== prepared.manifestSha256 || prepared.trial && verified.approvalSha256 !== prepared.approvalSha256) throw new Error("Approved manifest changed")
        const scored = spawnSync(py, ["-I", path.join(cli.sourceRoot, prepared.manifest.scorer.path), path.join(cli.sourceRoot, c.directory), dir], { encoding: "utf8" })
        try { score = JSON.parse(readFileSync(path.join(dir, "score.json"), "utf8")) } catch {}
        if (scored.status !== 0) result.failure = "scorer_error"
      } catch { result.failure = "approval_or_source_changed_before_scoring" }
    }
    const failure = child.status !== 0 ? "runner_error" : !current ? "missing_or_stale_result" : result.failure ?? null
    let budgetIncomplete = true
    try {
      const budget = cli.factory.budgetSnapshot(cli.manifestPath, cli.approvalPath)
      const experimentId = `${prepared.manifest.experimentId}:${experimentRunId(prepared.manifestSha256, { caseId: c.id, rep, role }).slice(0, 16)}`
      const requests = budget.requests.filter(r => r.batchId === prepared.manifest.batchId && r.experimentId === experimentId && r.role === role)
      budgetIncomplete = JSON.stringify(result.budget) !== JSON.stringify(budget) || budget.blocked !== false || budget.requests.some(r => r.status === "pending") || !requests.length ||
        requests.some(r => !["completed", "incomplete"].includes(r.status) || !r.settlement?.usage)
    } catch {}
    const row = { case: c.id, rep, role, manifestSha256: prepared.manifestSha256, provider: prepared.manifest.provider, model: prepared.manifest.model, endpointId: endpointId(prepared.manifest.baseURL), failure, elapsedS: result.elapsedS, tokens: current ? result.actualTokens ?? null : null, knownTokenSubtotal: current ? result.knownTokenSubtotal ?? null : null,
      pass_all_auto: score.pass_all_auto ?? false, coef_pass: score.coef_pass, se_pass: score.se_pass, spec_pass: score.spec_pass, delivery_pass: score.delivery_pass,
      delivery_statuses: score.notes?.delivery_statuses, se_conventions: score.notes?.se_conventions_matched, failed_items: (score.items ?? []).filter((i: any) => !i.pass).map((i: any) => i.name),
      runnerExit: child.status, wallS: Math.round((Date.now() - started) / 1000), budget: current ? result.budget : undefined, ...(prepared.trial ? { trial: current ? result.trial : null } : {}),
      ...(resultSha256 ? { resultSha256 } : {}) }
    let strict: any = null
    if (prepared.manifest.scorerV2) {
      const { scoreRunV2 } = await import(path.join(root, "evals/runner/score-v2-run.ts"))
      const config = prepared.manifest.scorerV2
      strict = scoreRunV2({ sourceRoot: cli.sourceRoot, controlDirectory: cli.controlDirectory, outputDirectory: dir, python: py,
        manifestSha256: prepared.manifestSha256, caseId: c.id, role, rep, config: { ...config, oracle: config.oracles[c.id]! }, result, runFailure: runFailure ?? (budgetIncomplete ? "budget_incomplete" : null),
        verify: () => cli.factory.verify(cli.manifestPath, cli.approvalPath) })
      summaryV2.push(strict)
    }
    summary.push(row); writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n"); console.log(JSON.stringify(row))
    stopped = !!(strict ? runFailure : failure) || budgetIncomplete || (strict ? !strict.completeSuccess : !row.pass_all_auto)
}
if (prepared.manifest.scorerV2) writeFileSync(path.join(out, "summary-v2.json"), JSON.stringify(summaryV2, null, 2) + "\n", { flag: "wx", mode: 0o600 })
if (prepared.trial) writeFileSync(path.join(out, "trial-summary.json"), JSON.stringify(summarizeControlledTrial(prepared.trial, prepared.manifestSha256, summary, summaryV2), null, 2) + "\n", { flag: "wx", mode: 0o600 })
const promotionEvidence = !stopped && prepared.trial?.kind === "candidate_comparison" ? sealCandidateEvaluation({ ...cli, outputDirectory: out }, prepared, summary, summaryV2) : null
const result = { runs: summary.length, stopped, results: out, ...(promotionEvidence ? { promotionEvidence } : {}) }
console.log(JSON.stringify(result))
return result
}

if (import.meta.main) {
  const result = await runApprovedExperiment(parseExperimentCLI(process.argv.slice(2), "all"))
  if (result.stopped) process.exitCode = 1
}
