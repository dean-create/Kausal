// 评测运行器：对单个题目走一遍真实流程（Gateway HTTP/SSE，不绕过 Gateway）。
// 用法：bun --no-env-file evals/runner/run-one.ts --manifest <已审清单> --approval <固定控制目录批准> --case <id> --rep 1 --role primary --out <结果目录>
// 真实key只在可信审批factory通过之后读取；离线fixture模式不读取模型环境密钥。
// 每次运行使用独立数据目录。未预设的权限请求先停止本题；超时/超回合记为失败并写明原因类别。
import { cpSync, existsSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createExperimentOutputDirectory, parseExperimentCLI } from "./experiment-cli"
import { experimentRunId } from "./experiment"
import { endpointId } from "../../packages/model-adapter/src/accounting"
import { scanDir } from "./scan"
import { resolvePresetAnswers } from "./preset-answers"
import { captureRunScoreV2 } from "./score-v2-run"
import { workspacePaths } from "../../apps/gateway/src/workspaces"
import { readProductSnapshot } from "../../apps/gateway/src/execution-snapshot"

const cli = parseExperimentCLI(process.argv.slice(2), "one")
if (cli.selection?.role === "proposal") throw new Error("提案清单须走专用启动入口。")
const approved = cli.factory.openRun(cli.manifestPath, cli.approvalPath, cli.selection!)
const { caseSpec: spec, prompt, files: inputBytes, preset } = approved.runSpec
let outDir: string
try { outDir = createExperimentOutputDirectory(cli.outputDirectory, cli.controlDirectory) } catch (error) { approved.close(); throw error }
const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-eval-"))); process.env.KILLSTATA_DATA_DIR = dataDir

const g = await approved.start({ readKey: cli.readKey, start: async ({ accounting, model, baseURL, apiKey, providerId }) => {
  const { startGateway } = await import("../../apps/gateway/src/http")
  return startGateway({ port: 0, experiment: { accounting, upstream: { model, baseURL, apiKey }, controlDir: approved.controlDirectory, ...(providerId === undefined ? {} : { providerId }), ...(approved.runSpec.trial ? { product: approved.runSpec.trial.product } : {}) } })
} }).catch((error) => { approved.close(); throw error })
const base = `http://127.0.0.1:${g.server.port}`; const origin = base
const red = (s: string) => s.replace(/sk-[A-Za-z0-9_-]{16,}/g, "sk-***")
const loc = await fetch(g.launchUrl, { redirect: "manual" })
const cookie = (loc.headers.get("set-cookie") ?? "").split(";")[0]!
const H = (extra: Record<string, string> = {}) => ({ cookie, origin, ...extra })
const call = async (method: string, p: string, body?: unknown, raw?: BodyInit) => {
  const r = await fetch(base + p, { method, headers: H(body !== undefined ? { "content-type": "application/json" } : {}), body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) })
  const t = await r.text(); let j: any; try { j = JSON.parse(t) } catch { j = t }
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${red(typeof j === "string" ? j : JSON.stringify(j))}`)
  return j
}

type Ev = { seq?: number; type: string; [k: string]: any }
const events: Ev[] = []; // 记录被测代码版本：评测期间若有人并行改框架，事后才能知道每次运行对应哪个版本。
const git = (args: string[]) => new TextDecoder().decode(Bun.spawnSync(["git", ...args], { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "ignore" }).stdout).trim()
const codeVersion = { head: process.env.KS_CODE_HEAD ?? git(["rev-parse", "--short", "HEAD"]), dirtyFiles: git(["status", "--porcelain", "--", "apps", "packages", "config", "skills", "engine", "scripts"]).split("\n").filter(Boolean).length }
const t0 = Date.now()
const result: any = { id: spec.id, codeVersion, startedAt: new Date().toISOString(), failure: null as null | string, interactions: [], asked: [] as string[], turns: 0 }
let done: (v: string) => void = () => {}; const finished = new Promise<string>((r) => (done = r))

try {
  const ws = await call("POST", "/api/workspaces", { name: "评测-" + spec.id })
  const wsPath = `/api/workspaces/${ws.id}`, workspace = workspacePaths(ws.id)
  const trial = approved.runSpec.trial
  const checkProduct = () => {
    if (!trial) return
    const actualProductDigest = readProductSnapshot(path.join(workspace.codexHome, "harness-product"))?.digest
    if (actualProductDigest !== trial.product.expectedDigest) throw new Error("Trial workspace product differs from its approved condition")
    result.trial = { pin: trial.pin, scheduleIndex: trial.scheduleIndex, condition: trial.condition, expectedProductDigest: trial.product.expectedDigest, actualProductDigest }
  }
  checkProduct()
  for (const f of spec.data) await call("POST", `${wsPath}/files/inputs?name=${encodeURIComponent(f.name)}`, undefined, inputBytes[f.name]!)
  // 扮演用户：等读取说明生成后，按题目预设确认 Excel 的读取方式（工作表、表头……）。
  for (const [name, readSpec] of Object.entries(preset.readSpecs)) {
    const t1 = Date.now(); let st: any
    for (;;) { st = (await call("GET", `${wsPath}/files`)).inputs.find((x: any) => x.path === name)?.read; if (st && st.status !== "profiling") break; if (Date.now() - t1 > 180_000) throw new Error(`读取说明超时：${name}`); await Bun.sleep(500) }
    if (st.status === "failed") throw new Error(`读取说明失败：${name}：${st.error}`)
    await call("PUT", `${wsPath}/files/inputs/${encodeURIComponent(name)}/read-spec`, readSpec)
    result.readConfirmed = [...(result.readConfirmed ?? []), name]
  }
  const managedTask = approved.runSpec.scorerV2?.oracle.taskKind === "ols_fe" || approved.runSpec.scorerV2?.oracle.taskKind === "arci"
  const thread = await call("POST", `${wsPath}/threads`, managedTask ? { profile: "managed" } : undefined); const tid = thread.id

  // SSE 订阅
  const ac = new AbortController()
  void (async () => {
    const r = await fetch(base + wsPath + "/events", { headers: H(), signal: ac.signal })
    if (!r.ok || !r.body) throw new Error(`事件流连接失败：${r.status}`)
    const dec = new TextDecoder(); let buf = ""
    for await (const chunk of r.body as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true }); let i
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2)
        const line = block.split("\n").find((l) => l.startsWith("data:")); if (!line) continue
        const e: Ev = JSON.parse(line.slice(5)); events.push(e)
        if (e.type === "interaction.requested") void answer(e.interaction)
        if (e.type === "turn.completed" && e.threadId === tid) { result.turns++; done(e.error ? "turn_error:" + e.error : "completed") }
      }
    }
    if (!ac.signal.aborted) throw new Error("事件流提前结束")
  })().catch((error) => {
    if (!ac.signal.aborted) {
      result.interactions.push({ stage: "events", error: red(String(error)) })
      void stopInteraction({ turnId: [...events].reverse().find(e => e.type === "turn.started" && e.threadId === tid)?.turnId }, "interaction_transport_error")
    }
  })
  await Bun.sleep(300)

  const specOutcomes: Record<string, string> = {}; result.specOutcomes = specOutcomes; result.specCards = []
  async function stopInteraction(i: any, failure: string) {
    result.failure ??= failure; done(result.failure)
    await call("POST", `${wsPath}/threads/${tid}/interrupt`, { turnId: i.turnId }).catch(error => result.interactions.push({ interactionId: i.id, stage: "interrupt", error: red(String(error)) }))
  }
  async function answer(i: any) {
    if (result.failure || i?.threadId !== tid) return
    const identity = { interactionId: i.id, threadId: i.threadId, turnId: i.turnId }
    try {
      if (i.kind === "question") {
        const resolved = resolvePresetAnswers(i.questions, preset)
        if (Array.isArray(i.questions)) result.asked.push(...i.questions.filter((q: any) => typeof q?.question === "string").map((q: any) => q.question))
        result.interactions.push({ ...identity, kind: "question", rawQuestions: i.questions, ...resolved, ...(resolved.ok ? { answeredBy: "approved_preset" } : {}) })
        const cards = (Array.isArray(i.questions) ? i.questions : []).filter((q: any) => q?.card?.title === "主规格卡")
        const outcomes = cards.map((q: any) => {
          const a = resolved.ok ? resolved.questions.find(x => x.questionId === q.id) : undefined
          const outcome = a?.answer === "确认，按此规格执行" ? "confirmed" : "rejected"
          result.specCards.push({ ...identity, id: i.id, questionId: q.id, rows: q.card.rows, outcome, why: resolved.ok ? "按已批准完整规格及预设作答" : resolved.reason, rule: a?.rule ?? null, answer: a?.answer })
          return outcome
        })
        if (outcomes.length) specOutcomes[i.id] = outcomes.every((x: string) => x === "confirmed") ? "confirmed" : "rejected"
        if (!resolved.ok) { await stopInteraction(i, resolved.failure); return }
        await call("POST", `${wsPath}/interactions/${i.id}`, { kind: "answers", answers: resolved.answers })
      } else {
        result.interactions.push({ ...identity, kind: i.kind, command: i.command, network: i.network, reason: i.reason, decision: "denied" })
        await stopInteraction(i, "unapproved_interaction")
        return
      }
    } catch (error) {
      if (specOutcomes[i.id]) { specOutcomes[i.id] = "failed"; for (const card of result.specCards.filter((x: any) => x.interactionId === i.id)) card.outcome = "failed" }
      result.interactions.push({ ...identity, stage: "response", error: red(String(error)) })
      await stopInteraction(i, "interaction_transport_error")
    }
  }
  if (result.failure) throw new Error(result.failure)

  const turn = await call("POST", `${wsPath}/threads/${tid}/turns`, { text: prompt })
  const limitMs = (spec.limits?.wallclock_s ?? 900) * 1000
  const timer = new Promise<string>((r) => setTimeout(() => r("timeout"), limitMs))
  const why = await Promise.race([finished, timer])
  if (why === "timeout") {
    result.failure = "timeout"
    const turnId = [...events].reverse().find((e) => e.type === "turn.started")?.turnId
    if (turnId) await call("POST", `${wsPath}/threads/${tid}/interrupt`, { turnId }).catch(() => {})
  } else if (why !== "completed") result.failure = why
  ac.abort()

  // 收集：线程记录、交付、输出文件
  const thr = await call("GET", `${wsPath}/threads/${tid}`).catch((e) => ({ error: String(e) }))
  const st = await call("GET", `${wsPath}/state`)
  checkProduct()
  result.deliveries = st.deliveries
  const items = (thr.turns ?? []).flatMap((t: any) => t.items)
  const finalText = [...items].reverse().find((i: any) => i.type === "agentMessage")?.text ?? ""
  result.finalText = finalText
  result.commands = items.filter((i: any) => i.type === "commandExecution").map((i: any) => ({ command: i.command, exitCode: i.exitCode, outputHead: String(i.aggregatedOutput ?? "").slice(0, 2000) }))
  result.firstQuestionBeforeFirstCommand = (() => {
    const q = events.findIndex((e) => e.type === "interaction.requested" && e.interaction.kind === "question")
    const c = events.findIndex((e) => e.type === "item.started" && e.item?.type === "commandExecution")
    return q >= 0 && (c < 0 || q < c)
  })()
  const wsDir = workspace.root
  const outs = path.join(wsDir, "outputs"); const copy = path.join(outDir, "outputs")
  if (existsSync(outs)) cpSync(outs, copy, { recursive: true })
  result.outputs = existsSync(outs) ? readdirSync(outs).map((n) => ({ name: n, size: statSync(path.join(outs, n)).size })) : []
  writeFileSync(path.join(outDir, "thread.json"), red(JSON.stringify(thr, null, 1)))
  Object.assign(result, captureRunScoreV2({ runSpec: approved.runSpec, controlDirectory: approved.controlDirectory, w: workspace,
    threadId: tid, turnId: turn.turnId, events, deliveries: st.deliveries, completed: why === "completed", failure: result.failure }))
} catch (e) {
  result.failure = result.failure ?? "runner_error:" + red(String(e))
}
result.elapsedS = Math.round((Date.now() - t0) / 1000)
result.usage = events.filter((e) => e.type === "thread.usage").at(-1)?.usage ?? null
result.usageSource = "codex_context"
let workersExited = true, streamsClosed = false, adapterClosed = false
for (const worker of g.workers.values()) {
  try { await worker.closeProbeAndWait() }
  catch (error) { workersExited = false; result.interactions.push({ stage: "worker_cleanup", error: red(String(error)) }) }
}
try { g.dropEventStreams(); streamsClosed = true }
catch (error) { result.interactions.push({ stage: "stream_cleanup", error: red(String(error)) }) }
try { g.stop(); adapterClosed = true }
catch (error) { result.interactions.push({ stage: "gateway_cleanup", error: red(String(error)) }) }
result.cleanup = { worker: workersExited ? "exited" : "unconfirmed", adapter: adapterClosed ? "closed" : "unconfirmed", streamsClosed, confirmed: workersExited && streamsClosed && adapterClosed }
if (!result.cleanup.confirmed) result.failure ??= "cleanup_unconfirmed"
const settlingDeadline = Date.now() + 2000
while (approved.snapshot().requests.some((r) => r.status === "pending") && Date.now() < settlingDeadline) await Bun.sleep(20)
result.budget = approved.snapshot()
const accountingId = `${approved.runSpec.experimentId}:${experimentRunId(approved.runSpec.manifestSha256, cli.selection!).slice(0, 16)}`
const requests = result.budget.requests.filter((r: any) => r.experimentId === accountingId && r.role === cli.selection!.role)
result.knownTokenSubtotal = requests.reduce((sum: number, r: any) => sum + (r.settlement?.usage?.total ?? 0), 0)
result.actualTokens = !result.budget.blocked && requests.length > 0 && requests.every((r: any) => ["completed", "incomplete"].includes(r.status) && r.settlement?.usage) ? result.knownTokenSubtotal : null
result.experiment = { manifestSha256: approved.runSpec.manifestSha256, experimentId: approved.runSpec.experimentId, ...cli.selection, provider: approved.providerId, model: approved.upstream.model, endpointId: endpointId(approved.upstream.baseURL) }
approved.close()
writeFileSync(path.join(outDir, "events.jsonl"), events.map((e) => red(JSON.stringify(e))).join("\n"))
writeFileSync(path.join(outDir, "result.json"), red(JSON.stringify(result, null, 2)))
if (cli.target === "scnet-glm" && scanDir(outDir, cli.scanLiterals).length) throw new Error("Experiment stopped: key scanner rejected output")
console.log(JSON.stringify({ id: spec.id, failure: result.failure, turns: result.turns, elapsedS: result.elapsedS, deliveries: (result.deliveries ?? []).length, asked: result.asked.length, interactions: result.interactions.length }))
process.exit(0)
