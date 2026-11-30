// 可信parent先校批准清单并grant/close，再逐题启动同owner child；没有真实批次批准时不读key。
// bun --no-env-file evals/runner/run-all.ts --manifest <reviewed.json> --approval <fixed-control/approvals/ref.json> --out <new-results>
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { scanDir } from "/Users/cw/Desktop/KillStata-main/killstata_harness/evals/runner/scan"
import { createExperimentOutputDirectory, parseExperimentCLI } from "/Users/cw/Desktop/KillStata-main/killstata_harness/evals/runner/experiment-cli"
import { endpointId } from "/Users/cw/Desktop/KillStata-main/killstata_harness/packages/model-adapter/src/accounting"

const cli = parseExperimentCLI(process.argv.slice(2), "all")
const prepared = cli.factory.prepare(cli.manifestPath, cli.approvalPath)
const out = createExperimentOutputDirectory(cli.outputDirectory, cli.controlDirectory)
const root = "/Users/cw/Desktop/KillStata-main/killstata_harness"
const py = process.env.KILLSTATA_PYTHON ?? path.join(process.env.KILLSTATA_RUNTIME_DIR ?? path.join(homedir(), ".killstata-harness/runtime"), "venv/bin/python")
const summary: any[] = [], summaryV2: any[] = []
let stopped = false
for (const c of prepared.manifest.cases) {
  for (const role of prepared.manifest.roles) for (let rep = 1; rep <= c.reps && !stopped; rep++) {
    const dir = path.join(out, `${c.id}-${role}-${rep}`), started = Date.now()
    const args = ["--no-env-file", path.join(root, "evals/runner/run-one.ts"), "--manifest", cli.manifestPath, "--approval", cli.approvalPath, "--case", c.id, "--rep", String(rep), "--role", role, "--out", dir, ...(cli.offlineFixture ? ["--offline-fixture", cli.offlineFixture] : []), ...(cli.target === "scnet-glm" ? ["--target", cli.target] : [])]
    const child = spawnSync(process.execPath, args, { cwd: root, env: process.env, encoding: "utf8", timeout: 3600_000 })
    const hits = existsSync(dir) ? scanDir(dir, cli.scanLiterals) : []
    if (hits.length) throw new Error("Experiment stopped: key scanner rejected output")
    let result: any = {}, score: any = {}
    try { result = JSON.parse(readFileSync(path.join(dir, "result.json"), "utf8")) } catch {}
    const current = result.experiment?.manifestSha256 === prepared.manifestSha256
    const runFailure = child.status !== 0 ? "runner_error" : !current ? "missing_or_stale_result" : result.failure ?? null
    if (child.status === 0 && current && !result.failure) {
      try {
        const verified = cli.factory.verify(cli.manifestPath, cli.approvalPath)
        if (verified.manifestSha256 !== prepared.manifestSha256) throw new Error("Approved manifest changed")
        const scored = spawnSync(py, ["-I", path.join(cli.sourceRoot, prepared.manifest.scorer.path), path.join(cli.sourceRoot, c.directory), dir], { encoding: "utf8" })
        try { score = JSON.parse(readFileSync(path.join(dir, "score.json"), "utf8")) } catch {}
        if (scored.status !== 0) result.failure = "scorer_error"
      } catch { result.failure = "approval_or_source_changed_before_scoring" }
    }
    const failure = child.status !== 0 ? "runner_error" : !current ? "missing_or_stale_result" : result.failure ?? null
    const row = { case: c.id, rep, role, manifestSha256: prepared.manifestSha256, provider: prepared.manifest.provider, model: prepared.manifest.model, endpointId: endpointId(prepared.manifest.baseURL), failure, elapsedS: result.elapsedS, tokens: current ? result.actualTokens ?? null : null, knownTokenSubtotal: current ? result.knownTokenSubtotal ?? null : null,
      pass_all_auto: score.pass_all_auto ?? false, coef_pass: score.coef_pass, se_pass: score.se_pass, spec_pass: score.spec_pass, delivery_pass: score.delivery_pass,
      delivery_statuses: score.notes?.delivery_statuses, se_conventions: score.notes?.se_conventions_matched, failed_items: (score.items ?? []).filter((i: any) => !i.pass).map((i: any) => i.name),
      runnerExit: child.status, wallS: Math.round((Date.now() - started) / 1000), budget: current ? result.budget : undefined }
    let strict: any = null
    if (prepared.manifest.scorerV2) {
      const { scoreRunV2 } = await import(path.join(root, "evals/runner/score-v2-run.ts"))
      const config = prepared.manifest.scorerV2
      strict = scoreRunV2({ sourceRoot: cli.sourceRoot, controlDirectory: cli.controlDirectory, outputDirectory: dir, python: py,
        manifestSha256: prepared.manifestSha256, caseId: c.id, role, rep, config: { ...config, oracle: config.oracles[c.id]! }, result, runFailure: runFailure ?? (result.budget?.blocked || (result.budget?.outstandingReservation ?? 0) > 0 ? "budget_incomplete" : null),
        verify: () => cli.factory.verify(cli.manifestPath, cli.approvalPath) })
      summaryV2.push(strict)
    }
    summary.push(row); writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n"); console.log(JSON.stringify(row))
    stopped = !!(strict ? runFailure : failure) || result.budget?.blocked === true || (result.budget?.outstandingReservation ?? 0) > 0 || (strict ? !strict.completeSuccess : !row.pass_all_auto)
  }
  if (stopped) break
}
if (prepared.manifest.scorerV2) writeFileSync(path.join(out, "summary-v2.json"), JSON.stringify(summaryV2, null, 2) + "\n", { flag: "wx", mode: 0o600 })
console.log(JSON.stringify({ runs: summary.length, stopped, results: out }))
if (stopped) process.exitCode = 1
