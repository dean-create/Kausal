import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { captureProductSnapshot } from "../../apps/gateway/src/execution-snapshot"
import { pythonBin } from "../../apps/gateway/src/env"
import { BudgetOwner } from "../runner/budget"
import { createExperimentFactory, type ExperimentPolicy } from "../runner/experiment"
import { prepareCandidateProposal, runCandidateProposal } from "./candidate-proposer"

const H = path.resolve(import.meta.dir, "../.."), digest = (s: string) => createHash("sha256").update(s).digest("hex")
const ORIGINAL = "Prefer using the already inspected data description.\n"

function fixture(mode: "text" | "tool" | "unknown", port: number) {
  const dir = mkdtempSync(path.join(H, ".cache/s12-proposer-20261116/fixture-")), root = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  const write = (name: string, raw: string) => {
    const location = path.join(root, name)
    mkdirSync(path.dirname(location), { recursive: true }); writeFileSync(location, raw)
    return { path: name, sha256: digest(raw) }
  }
  const base = write("config/base-instructions.md", ORIGINAL)
  write("config/compact-prompt.md", "Synthetic compact.\n"); mkdirSync(path.join(root, "skills"))
  write("evals/score.py", "PROTECTED_SCORER_CANARY\n"); write("evals/cases/holdout/answer.json", '{"canary":"PRIVATE_HOLDOUT_CANARY"}')
  write("codex.lock", readFileSync(path.join(H, "codex.lock"), "utf8"))
  const product = captureProductSnapshot(path.join(root, "product"), { baseInstructions: path.join(root, "config/base-instructions.md"), compactPrompt: path.join(root, "config/compact-prompt.md"), skills: path.join(root, "skills") })
  const experimentId = "9bb6e9dd-f3b4-4846-8f85-5d84f4bf6dd3", findingId = "read_repeat-11111111"
  const py = (code: string, data?: unknown) => {
    const r = spawnSync(pythonBin(), ["-I", "-B", "-c", `import sys;sys.path.insert(0,sys.argv[1]);${code}`, import.meta.dir, root], { input: data === undefined ? undefined : JSON.stringify(data), encoding: "utf8", timeout: 10000 })
    if (r.status !== 0) throw new Error("synthetic setup failed")
    return JSON.parse(r.stdout)
  }
  const governance = write("gov.json", JSON.stringify(py("import json;from evolution_governance import capture_governance;print(json.dumps(capture_governance(sys.argv[2])))")))
  const report = write("report.json", JSON.stringify({ schema: "weakness_report", version: 2, findings: [{ id: findingId, examples: ["PRIVATE_WEAKNESS_CANARY"] }] }))
  const evidence = write("independent.txt", "PRIVATE_REPRODUCTION_CANARY\n")
  const qualification = write("qualification.json", JSON.stringify({ schema: "killstata_evolution_qualification", version: 1, reportSHA256: report.sha256, findingId, classification: "skill_or_prompt", basis: "independent_cause_reproduction", evidence }))
  const start = py("import json;from evolution_records import freeze_start;print(json.dumps(freeze_start(sys.argv[2],sys.stdin.buffer.read())))", {
    schema: "killstata_evolution_start", version: 1, experimentId, report, findingId, qualification, governance, baseProductDigest: product.digest, targets: [{ path: "base-instructions.md", expectedBaseHash: base.sha256 }],
    proposalLimits: { maxCandidates: 1, maxTargetBytes: 8192, maxTotalBytes: 8192, maxRationaleBytes: 1024 },
  })
  const ownerId = `synthetic-proposer-${mode}`, limit = 5000
  BudgetOwner.create(controlDirectory, { ownerId, limit }); mkdirSync(path.join(controlDirectory, "approvals"))
  const policy: ExperimentPolicy = { sourceRoot: root, controlDirectory, ownerId, limit, allowedBaseURL: `http://127.0.0.1:${port}/v1`, sourcePaths: ["config", "skills", "evals/score.py", "codex.lock"], now: () => 2000 }
  const prepared = prepareCandidateProposal(policy, { start, ordinal: 1, baseProduct: { directory: "product", expectedDigest: product.digest } }, { model: "DeepSeek-synthetic", createdAt: 1000, expiresAt: 9000, maxInputBytes: 65536, maxOutputTokens: 1024, reservationTokens: 2048, estimatedTokens: 2048 })
  const approvalPath = path.join(controlDirectory, "approvals/start.json")
  const approve = () => writeFileSync(approvalPath, JSON.stringify({ schema: "killstata_experiment_approval", version: 1, manifestSha256: prepared.manifestSha256, approvedAt: 1500, expiresAt: 8000, approvalRef: "synthetic operator start" }))
  const cli = { sourceRoot: root, controlDirectory, factory: createExperimentFactory(policy), manifestPath: prepared.manifestPath, approvalPath, readKey: () => "synthetic-proposal-key" }
  return { cli, approve, root, dir, start, experimentId, prepared, ownerId, limit }
}

test.each(["text", "tool", "unknown"] as const)("actual Native proposal with localhost upstream", async (mode) => {
  const requests: any[] = []
  const proposal = { edits: [{ target: "base-instructions.md", before: ORIGINAL, after: ORIGINAL + "Reuse already confirmed descriptions before reopening inputs.\n" }], improvement: "减少重复读取" }
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.json())
    const delta = mode === "tool" ? { tool_calls: [{ index: 0, id: "call-marker", type: "function", function: { name: "update_plan", arguments: '{"plan":[]}' } }] } : { content: JSON.stringify(proposal) }
    const parts = [{ choices: [{ delta }] }, { choices: [{ delta: {}, finish_reason: "stop" }], ...(mode === "unknown" ? {} : { usage: { prompt_tokens: 22, completion_tokens: 11, total_tokens: 33 } }) }]
    return new Response(parts.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } })
  const previous = process.env.KILLSTATA_DATA_DIR
  try {
    if (upstream.port === undefined) throw new Error("local proposal fixture did not bind a port")
    const f = fixture(mode, upstream.port)
    process.env.KILLSTATA_DATA_DIR = path.join(f.dir, "data")
    expect(existsSync(f.cli.approvalPath)).toBe(false)
    await expect(runCandidateProposal(f.cli)).rejects.toBeInstanceOf(Error)
    expect(requests).toHaveLength(0)
    f.approve()
    const result = await runCandidateProposal(f.cli)
    expect(requests).toHaveLength(1)
    const request = requests[0]!, raw = JSON.stringify(request)
    const review = JSON.parse(readFileSync(f.prepared.manifestPath, "utf8")), expected = readFileSync(path.join(f.root, review.cases[0].directory, "prompt.txt"), "utf8")
    expect(request.messages).toEqual([{ role: "user", content: expected }])
    expect(request).not.toHaveProperty("tools"); expect(request).not.toHaveProperty("tool_choice")
    for (const marker of ["PRIVATE_WEAKNESS_CANARY", "PRIVATE_REPRODUCTION_CANARY", "PRIVATE_HOLDOUT_CANARY", "PROTECTED_SCORER_CANARY", "synthetic-proposal-key"]) expect(raw).not.toContain(marker)
    const candidate = path.join(f.root, ".evolution/candidates", f.experimentId, "1/manifest.json")
    expect(result.status).toBe(mode === "text" ? "offline_passed" : "proposal_failed")
    expect(result.knownTokens).toBe(mode === "unknown" ? 0 : 33)
    expect(result.unknownRequests).toBe(mode === "unknown" ? 1 : 0)
    const owner = BudgetOwner.open(f.cli.controlDirectory, { expectedOwnerId: f.ownerId, expectedLimit: f.limit })
    try { expect(owner.snapshot()).toMatchObject({ blocked: mode === "unknown", outstandingReservation: mode === "unknown" ? 2048 : 0, requestCount: 1 }) }
    finally { owner.close() }
    expect(existsSync(candidate)).toBe(mode === "text")
    if (mode === "text") expect(existsSync(path.join(f.root, ".evolution/offline", f.experimentId, "1/manifest.json"))).toBe(true)
    await expect(runCandidateProposal(f.cli)).rejects.toBeInstanceOf(Error)
    expect(requests).toHaveLength(1)
    console.log(JSON.stringify({ mode, ...result }))
  } finally { await upstream.stop(true); if (previous === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previous }
}, 45000)
