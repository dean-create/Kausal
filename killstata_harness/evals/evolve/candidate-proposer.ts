// 可信操作者启动一个有界提案回合。普通研究完成和浏览器请求不会启动提案。
import { spawnSync } from "node:child_process"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pythonBin } from "../../apps/gateway/src/env"
import { assertProductSnapshotSources, type ProductSnapshotRef } from "../../apps/gateway/src/execution-snapshot"
import { startProbeWorker } from "../../apps/gateway/src/probe-worker"
import type { GatewayEvent } from "../../packages/contract/src"
import { readControlledBytes, uniqueControlJSON, type TrialPin } from "../runner/controlled-trial"
import { captureExperimentSourcePins, createPlanExperimentPolicy, type ExperimentManifest, type ExperimentPolicy, type ExperimentStart } from "../runner/experiment"
import { parseExperimentCLI } from "../runner/experiment-cli"
import { isDigest, privateChild, publishControlRecord, sha256 } from "../runner/promotion-evidence"

const CASE = "evolution-proposal", ROLE = "proposal", LIMIT = 256 * 1024, MAX_OUTPUT = 4096
const selection = { caseId: CASE, rep: 1, role: ROLE }
type Scope = { start: TrialPin; ordinal: number; baseProduct: ProductSnapshotRef }
type Budget = Pick<ExperimentManifest, "model" | "createdAt" | "expiresAt" | "maxInputBytes" | "maxOutputTokens" | "reservationTokens" | "estimatedTokens">
type CLI = Pick<ReturnType<typeof parseExperimentCLI>, "sourceRoot" | "controlDirectory" | "factory" | "manifestPath" | "approvalPath" | "readKey">
type View = { experimentId: string; baseProductDigest: string; prompt: string }
type Accepted = { status: "offline_passed"; candidate: TrialPin; offlineCheck: TrialPin } | { status: "offline_rejected"; candidate: TrialPin; reason: string }
type Outcome = Accepted | { status: "proposal_failed" | "proposal_rejected"; reason: string }
const encode = (body: unknown) => Buffer.from(JSON.stringify(body) + "\n")
const keys = (value: any, list: string) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(" ") === list.split(" ").sort().join(" ")
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)
const relative = (v: unknown): v is string => typeof v === "string" && v.length <= 300 && !/[\\:\x00-\x1f\x7f]/.test(v) && v.split("/").every(part => part && part !== "." && part !== "..")
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
class ProposalError extends Error {
  constructor(readonly code: string) { super("受控提案无法继续。"); this.name = "ProposalError" }
}
function need(ok: unknown, code = "proposal_scope"): asserts ok { if (!ok) throw new ProposalError(code) }

function python(root: string, mode: "view" | "accept", body: unknown) {
  const raw = encode(body); need(raw.length <= 512 * 1024)
  const r = spawnSync(pythonBin(), ["-I", "-B", path.join(import.meta.dir, "evolution_proposal.py"), mode, root], { input: raw, timeout: 20_000, maxBuffer: 1024 * 1024, env: { PATH: process.env.PATH } })
  const code = r.stderr?.toString("utf8").trim()
  need(!r.error && r.status === 0 && !code, code === "proposal_edit_invalid" ? code : "proposal_source_unavailable")
  return uniqueControlJSON(r.stdout)
}

function view(root: string, scope: Scope): View {
  need(keys(scope, "start ordinal baseProduct") && keys(scope?.start, "path sha256") && relative(scope.start.path) && isDigest(scope.start.sha256)
    && keys(scope.baseProduct, "directory expectedDigest") && relative(scope.baseProduct.directory) && isDigest(scope.baseProduct.expectedDigest) && positive(scope.ordinal) && scope.ordinal <= 8)
  const result: View = python(root, "view", { start: scope.start, ordinal: scope.ordinal })
  need(uuid(result.experimentId) && result.baseProductDigest === scope.baseProduct.expectedDigest && typeof result.prompt === "string" && Buffer.byteLength(result.prompt) <= LIMIT)
  assertProductSnapshotSources({ ...scope.baseProduct, directory: path.join(root, scope.baseProduct.directory) }, { baseInstructions: path.join(root, "config/base-instructions.md"), compactPrompt: path.join(root, "config/compact-prompt.md"), skills: path.join(root, "skills") })
  return result
}
const caseDirectory = (experiment: string, ordinal: number) => `.evolution/proposals/${experiment}/${ordinal}/case`

/** 只准备可审清单。所有请求仍由已有审批与原 Factory 准入。 */
export function prepareCandidateProposal(policy: ExperimentPolicy, scope: Scope, budget: Budget) {
  const root = path.resolve(policy.sourceRoot), material = view(root, scope)
  need(keys(budget, "model createdAt expiresAt maxInputBytes maxOutputTokens reservationTokens estimatedTokens") && typeof budget.model === "string" && !!budget.model.trim()
    && positive(budget.createdAt) && positive(budget.expiresAt) && budget.expiresAt > budget.createdAt && positive(budget.maxInputBytes)
    && positive(budget.maxOutputTokens) && budget.maxOutputTokens <= MAX_OUTPUT && positive(budget.reservationTokens) && budget.reservationTokens >= budget.maxOutputTokens && positive(budget.estimatedTokens))
  const sourcePins = captureExperimentSourcePins(policy), scorer = { path: "evals/score.py", sha256: sourcePins["evals/score.py"]!, version: "proposal-offline@1" }
  need(isDigest(scorer.sha256) && isDigest(sourcePins["codex.lock"]))
  const directory = caseDirectory(material.experimentId, scope.ordinal)
  const slot = privateChild(privateChild(privateChild(path.join(root, ".evolution"), "proposals"), material.experimentId), String(scope.ordinal), true)
  const files = { "case.json": encode({ schema: "killstata_evolution_proposal_case", version: 1, id: CASE, data: [], scope }), "prompt.txt": Buffer.from(material.prompt, "utf8") }
  const c = privateChild(slot, "case", true)
  for (const [name, raw] of Object.entries(files)) writeFileSync(path.join(c, name), raw, { flag: "wx", mode: 0o444 })
  const manifest: ExperimentManifest = { schema: "killstata_experiment_manifest", version: 1, ...budget, provider: policy.provider ?? "deepseek", experimentId: material.experimentId,
    batchId: `evolve-${material.experimentId}-${scope.ordinal}`, sourcePins, scorer, roles: [ROLE], baseURL: policy.allowedBaseURL, maxRequests: 1,
    stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: CASE, directory, reps: 1,
      files: Object.fromEntries(Object.entries(files).map(([name, raw]) => [name, sha256(raw)])), preset: { mainSpecCard: null, answers: [], readSpecs: {} } }] }
  const raw = encode(manifest), manifestPath = path.join(slot, "manifest.json")
  need(raw.length <= LIMIT && view(root, scope).prompt === material.prompt)
  writeFileSync(manifestPath, raw, { flag: "wx", mode: 0o444 })
  return { manifestPath, manifestSha256: sha256(raw), reviewOnly: true }
}

function readCase(root: string, m: ExperimentManifest) {
  const c = m.cases[0]
  need(!m.controlledTrial && m.roles.length === 1 && m.roles[0] === ROLE && m.maxRequests === 1 && m.maxOutputTokens <= MAX_OUTPUT
    && m.cases.length === 1 && c?.id === CASE && c.reps === 1 && keys(c.files, "case.json prompt.txt") && relative(c.directory))
  const raw = readControlledBytes(root, `${c.directory}/case.json`, 16 * 1024), data = uniqueControlJSON(raw)
  need(sha256(raw) === c.files["case.json"] && keys(data, "schema version id data scope") && data.schema === "killstata_evolution_proposal_case"
    && data.version === 1 && data.id === CASE && Array.isArray(data.data) && data.data.length === 0)
  const scope: Scope = data.scope, material = view(root, scope)
  const prompt = readControlledBytes(root, `${c.directory}/prompt.txt`, LIMIT)
  need(material.experimentId === m.experimentId && c.directory === caseDirectory(m.experimentId, scope.ordinal)
    && m.batchId === `evolve-${material.experimentId}-${scope.ordinal}` && sha256(prompt) === c.files["prompt.txt"] && prompt.equals(Buffer.from(material.prompt, "utf8")))
  const lock = readControlledBytes(root, "codex.lock", 8192), version = /^runtime=npm:@openai\/codex@(\d+\.\d+\.\d+)$/m.exec(lock.toString("utf8"))?.[1]
  need(version && sha256(lock) === m.sourcePins["codex.lock"])
  return { scope, material, version }
}

async function produce(start: ExperimentStart, packet: ReturnType<typeof readCase>, owner: string, source: string, bindingId: string, isCurrent: () => boolean): Promise<string> {
  const stop = new AbortController(), clock = setTimeout(() => stop.abort(), 120_000)
  let handle: Awaited<ReturnType<typeof startProbeWorker>> | undefined
  let unsubscribe: (() => void) | undefined
  try {
    handle = await startProbeWorker({ availability: "available", bindingId, providerId: start.providerId ?? "deepseek", modelId: start.model,
      upstream: { model: start.model, baseURL: start.baseURL, apiKey: start.apiKey, imageInput: false }, accounting: start.accounting,
      deniedRoots: [owner, source], expectedCodexVersion: packet.version, isCurrent }, { signal: stop.signal, textOnly: { expectedUserText: packet.material.prompt } })
    const worker = handle.worker, thread = await worker.createThread()
    type End = Extract<GatewayEvent, { type: "turn.completed" }>
    const completion = new Promise<End | null>(resolve => {
      unsubscribe = worker.subscribe(e => { if (e.type === "turn.completed" && e.threadId === thread) resolve(e) })
      stop.signal.addEventListener("abort", () => resolve(null), { once: true })
    })
    const turn = await worker.startTurn(thread, packet.material.prompt), end = await completion
    need(end?.turnId === turn && end.status === "completed" && !end.error, "proposal_native_failed")
    const actual = (await worker.readThread(thread)).turns.find((item: any) => item.id === turn)
    const messages = actual?.items?.filter((item: any) => item.type === "agentMessage")
    need(Array.isArray(messages) && messages.length === 1 && typeof messages[0].text === "string" && Buffer.byteLength(messages[0].text) <= LIMIT, "proposal_native_failed")
    return messages[0].text
  } finally { unsubscribe?.(); clearTimeout(clock); await handle?.close() }
}

/** 按确切批准清单执行一次；原 run claim、共享 owner 和请求预留/结算均继续使用。 */
export async function runCandidateProposal(cli: CLI) {
  const verified = cli.factory.verify(cli.manifestPath, cli.approvalPath), root = cli.sourceRoot, { manifest, manifestSha256, approvalSha256 } = verified
  const packet = readCase(root, manifest)
  const verifyCurrent = () => {
    const current = cli.factory.verify(cli.manifestPath, cli.approvalPath)
    need(current.manifestSha256 === manifestSha256 && current.approvalSha256 === approvalSha256)
    const again = readCase(root, current.manifest)
    need(again.version === packet.version && again.material.prompt === packet.material.prompt)
  }
  const prepared = cli.factory.prepare(cli.manifestPath, cli.approvalPath)
  need(prepared.manifestSha256 === manifestSha256 && prepared.approvalSha256 === approvalSha256)
  const run = cli.factory.openRun(cli.manifestPath, cli.approvalPath, selection)
  try {
    const control = privateChild(privateChild(cli.controlDirectory, "evolution-proposals"), `${manifest.experimentId}-${packet.scope.ordinal}`, true)
    publishControlRecord(control, "attempt.json", encode({ schema: "killstata_evolution_proposal_attempt", version: 1, start: packet.scope.start, ordinal: packet.scope.ordinal, manifestSha256, approvalSha256 }), verifyCurrent)
    let reply: string | undefined, outcome: Outcome = { status: "proposal_failed", reason: "proposal_native_failed" }
    try { reply = await run.start({ readKey: cli.readKey, start: value => produce(value, packet, cli.controlDirectory, root, manifestSha256, () => { verifyCurrent(); return true }) }) } catch {}
    const budget = run.snapshot(), requests = budget.requests.filter(request => request.batchId === manifest.batchId)
    const knownTokens = requests.reduce((sum, request) => sum + (request.settlement?.usage?.total ?? 0), 0), unknownRequests = requests.filter(request => !request.settlement?.usage).length
    if (unknownRequests || budget.blocked) outcome = { status: "proposal_failed", reason: "proposal_usage_unavailable" }
    else if (reply && requests.length === 1 && requests[0]?.status === "completed") {
      try {
        verifyCurrent()
        const proposal = uniqueControlJSON(Buffer.from(reply, "utf8"))
        outcome = python(root, "accept", { start: packet.scope.start, ordinal: packet.scope.ordinal, proposal }) as Accepted
      } catch { outcome = { status: "proposal_rejected", reason: "proposal_payload_rejected" } }
    }
    const result = { ...outcome, knownTokens, unknownRequests, requests: requests.length }
    publishControlRecord(control, "result.json", encode({ schema: "killstata_evolution_proposal_result", version: 1, manifestSha256, ...result }), () => {})
    return result
  } finally { run.close() }
}

if (import.meta.main) {
  try {
    const [command, ...args] = process.argv.slice(2)
    if (command === "prepare") {
      need(args.length === 1 && !!args[0] && lstatSync(args[0]).isFile() && lstatSync(args[0]).size <= 16 * 1024)
      const value = uniqueControlJSON(readFileSync(args[0]))
      need(keys(value, "scope budget"))
      console.log(JSON.stringify(prepareCandidateProposal(createPlanExperimentPolicy(), value.scope, value.budget)))
    } else {
      need(command === "start")
      const result = await runCandidateProposal(parseExperimentCLI(args, "all"))
      console.log(JSON.stringify(result)); if (result.status !== "offline_passed") process.exitCode = 1
    }
  } catch (error) { console.error(error instanceof ProposalError ? error.code : "proposal_refused"); process.exitCode = 1 }
}
