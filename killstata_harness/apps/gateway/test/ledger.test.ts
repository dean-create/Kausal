// Gateway规格/决定归属走真实Codex+假上游；旧自由估计只作过程核对，不创建正式交付。
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

import { randomUUID } from "node:crypto"
import { assessDelivery, applyRecompute, buildEvidence } from "../src/ledger"
import { copyOutputSnapshot } from "../src/delivery"
import { harnessVersion } from "../src/outcomes"
import { actualCalls, policyDirectory, policyExec } from "./fixtures/policy-v2"
import * as repro from "../src/repro"
import * as runtime from "../src/env"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const metadata = spyOn(repro, "environmentInfo").mockImplementation(() => ({ harnessVersion: harnessVersion().version, fixture: "metadata-only" }))
const pythonRoots = spyOn(runtime, "pythonReadRoots").mockImplementation((python = paths.python) => [path.dirname(path.dirname(python))])
const data = policyDirectory("ledger")
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"; process.env.KILLSTATA_REPRO_TIMEOUT_MS = "60000"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const tool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(script.shift() ?? say("完成"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const { paths } = await import("../src/config")
const { readOutcomes } = await import("../src/outcomes")
const { workspacePaths } = await import("../src/workspaces")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}` }
const call = (method: string, p: string, body?: unknown) => fetch(base + p, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
let ws: string; let thread: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: () => boolean, ms = 90000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(80) } }
const wsDir = () => path.join(data, "workspaces", ws); const out = () => path.join(wsDir(), "outputs")
const lastTool = (n: number) => bodies.slice(n).flatMap((b) => b.messages).filter((m: any) => m.role === "tool").at(-1)?.content as string

async function turn(text: string, replyTo?: (i: any) => any) {
  const from = events.length; const n = bodies.length
  const r = await call("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text }); expect(r.status).toBe(202)
  let answered = 0
  await waitFor(() => {
    const ia = events.slice(from).filter((e) => e.type === "interaction.requested")
    if (replyTo && ia.length > answered) { const e = ia[answered]!; answered++; void call("POST", `/api/workspaces/${ws}/interactions/${e.interaction.id}`, replyTo(e.interaction)) }
    return events.slice(from).some((e) => e.type === "turn.completed")
  })
  return { events: events.slice(from), tool: lastTool(n), n }
}
const SPEC = { dependent: "y", explanatory: ["x"], controls: [], sample: "全部 200 个企业-年观测", fixedEffects: ["firm", "year"], clusterBy: ["firm"], inference: "企业层面聚类稳健标准误", identification: "只做条件相关，不作因果解释" }
const confirm = (i: any) => ({ kind: "answers", answers: { spec: [i.questions[0].options[0].label] } })

function artifactCode(o: { dep?: string; flowFinal?: number; breakFlow?: boolean; noFlow?: boolean; noResult?: boolean; checks?: "ok" | "tampered" } = {}) {
  return `
import warnings; warnings.filterwarnings("ignore")
import numpy as np, pandas as pd, pyfixest as pf, json
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow
r = np.random.default_rng(1); n, t = 40, 5
df = pd.DataFrame({"firm": np.repeat(np.arange(n), t), "year": np.tile(np.arange(2015, 2015 + t), n)})
df["x"] = r.normal(size=len(df)); df["z"] = r.normal(size=len(df)); df["y"] = 2 * df.x + r.normal(size=len(df))
flow = SampleFlow(pd.concat([df, df.iloc[:10]]), "合成原始表"); raw = pd.concat([df, df.iloc[:10]])
d2 = flow.keep(raw, ~raw.duplicated(["firm", "year"]), "删除重复的企业-年份")
${o.noResult ? "" : `m = pf.feols("${o.dep ?? "y"} ~ x | firm + year", d2, vcov={"CRV1": "firm"}); save_result(m, "main_result.json", data=d2, label="主规格")`}
${o.noFlow ? "" : "flow.save('sample_flow.json')"}
${o.breakFlow ? `doc = json.load(open("sample_flow.json")); doc["steps"][0]["before"] += 1; json.dump(doc, open("sample_flow.json", "w"))` : ""}
${o.flowFinal !== undefined ? `doc = json.load(open("sample_flow.json")); doc["finalRows"] = ${o.flowFinal}; doc["steps"][-1]["after"] = ${o.flowFinal}; doc["steps"][-1]["dropped"] = doc["steps"][-1]["before"] - ${o.flowFinal}; json.dump(doc, open("sample_flow.json", "w"))` : ""}
${o.checks ? `from killstata_econometrics_engine.dataprep import DataChecks, checked_merge
ck = DataChecks(); ind = pd.DataFrame({"firm": np.arange(n), "year": 2015, "ind": "A"}); checked_merge(d2[d2.year == 2015][["firm", "year", "x"]], ind, ["firm", "year"], relationship="one_to_one", checks=ck, left_name="财务", right_name="行业")
ck.variable(d2, "x", unit="标准差", min=-10); ck.save("data_checks.json")
${o.checks === "tampered" ? 'doc = json.load(open("data_checks.json")); doc["merges"][0]["matched"] += 3; json.dump(doc, open("data_checks.json", "w"))' : ""}` : ""}
open("report.md", "w").write("# 主规格\\n\\n| 变量 | 系数 | 标准误 |\\n|---|---:|---:|\\n| x | 2.0 | 0.1 |\\n")
`
}
const valCode = (mode: "good" | "biased" | "tampered" | "flipped" | "no_cross") => {
    return `
import numpy as np, json
from killstata_econometrics_engine.validation import recovery_check, crosscheck
sim = lambda rng: (lambda x, u: (x, 2 * x + u))(rng.normal(size=300), rng.normal(size=300))
est = lambda d: float((d[0] * d[1]).sum() / (d[0] ** 2).sum())
${mode === "biased" || mode === "flipped" ? "est2 = lambda d: 0.8 * est(d)" : "est2 = est"}
recovery_check(est2, sim, 2.0, tol=0.05, reps=60, path="val_recovery.json")
${mode === "no_cross" ? "" : 'crosscheck(2.0001, 2.0, tol=1e-3, path="val_cross.json")'}
${mode === "tampered" ? 'd = json.load(open("val_recovery.json")); d["bias"] = 0.0; json.dump(d, open("val_recovery.json", "w"))' : ""}
${mode === "flipped" ? 'd = json.load(open("val_recovery.json")); d["passed"] = True; json.dump(d, open("val_recovery.json", "w"))' : ""}
`
  }
let mathRoot = ""
async function initializeMath() {
  const reuse = process.env.KILLSTATA_POLICY_LEDGER_FIXTURE
  if (reuse) { mathRoot = JSON.parse(readFileSync(reuse, "utf8")).root; return }
  mathRoot = policyDirectory("ledger-math-frozen")
  const commands = ["import os", "base = os.getcwd()"]
  for (const dep of ["y", "z"]) { commands.push(`os.mkdir(${JSON.stringify(dep)})`, `os.chdir(os.path.join(base, ${JSON.stringify(dep)}))`, `exec(${JSON.stringify(artifactCode({ dep, checks: "ok" }))})`, "os.chdir(base)") }
  for (const mode of ["good", "biased"] as const) { commands.push(`os.mkdir(${JSON.stringify(mode)})`, `os.chdir(os.path.join(base, ${JSON.stringify(mode)}))`, `exec(${JSON.stringify(valCode(mode))})`, "os.chdir(base)") }
  commands.push("from killstata_econometrics_engine.ledger import record_decision as r", "os.mkdir('decisions')", "os.chdir(os.path.join(base, 'decisions'))", "r('sample_filter','只保留合并报表','常见做法')", "r('sample_filter','剔除金融业','用户要求',user_quote='请剔除金融业样本')", "r('outliers','1%缩尾','文献惯例',user_quote='用户说过要缩尾')", "r('missing_handling','删除缺失','x',user_quote='缩尾')", "r('main_spec','我自己定的主规格','冒充')")
  const result = await policyExec([paths.python, "-P", "-c", commands.join("\n")], mathRoot, { PATH: path.dirname(paths.python) + ":/usr/bin:/bin", PYTHONPATH: path.join(paths.engine, "src"), PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0", MPLBACKEND: "Agg" }, 60_000, "ledgerSetup")
  expect(result.exitCode).toBe(0); expect(result.timedOut).toBe(false); actualCalls.fit += 2
  const index = path.join(mathRoot, "index.json"); writeFileSync(index, JSON.stringify({ root: mathRoot }) + "\n", { flag: "wx" })
  console.log(JSON.stringify({ policyLedgerFixture: index, actualCalls }))
}
/** 每条用例重置为同一次真实210→200数学产物，再只改当前负控。 */
function artifacts(o: { dep?: string; flowFinal?: number; breakFlow?: boolean; noFlow?: boolean; noResult?: boolean; checks?: "ok" | "tampered" } = {}) {
  const source = path.join(mathRoot, o.dep ?? "y")
  for (const name of ["main_result.json", "sample_flow.json", "report.md", "data_checks.json"]) cpSync(path.join(source, name), path.join(out(), name))
  const flow = path.join(out(), "sample_flow.json")
  if (o.breakFlow || o.flowFinal !== undefined) { const doc = JSON.parse(readFileSync(flow, "utf8")); if (o.breakFlow) doc.steps[0].before++; if (o.flowFinal !== undefined) { doc.finalRows = o.flowFinal; doc.steps.at(-1).after = o.flowFinal; doc.steps.at(-1).dropped = doc.steps.at(-1).before - o.flowFinal }; writeFileSync(flow, JSON.stringify(doc)) }
  if (o.checks === "tampered") { const file = path.join(out(), "data_checks.json"), doc = JSON.parse(readFileSync(file, "utf8")); doc.merges[0].matched += 3; writeFileSync(file, JSON.stringify(doc)) }
}

const files = (o: { flow?: boolean; result?: boolean; checks?: boolean } = {}) => ["report.md", ...(o.result === false ? [] : ["main_result.json"]), ...(o.flow === false ? [] : ["sample_flow.json"]), ...(o.checks ? ["data_checks.json"] : [])]

/** 单独运行某条测试时也要有已确认的主规格：账本里没有就先走一遍确认流程。 */
async function ensureSpec() {
  const st = (await (await call("GET", `/api/workspaces/${ws}/state`)).json()) as any
  if ((st.ledger?.[thread] ?? []).some((x: any) => x.kind === "main_spec" && x.decidedBy === "user")) return
  script = [tool("research_spec", SPEC), say("好")]; await turn("提交规格", confirm)
}
const METHOD = { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" }
async function tryDeliver(fl: string[], method: any = METHOD, extra: object = {}) {
  script = [tool("research_deliver", { title: "主规格结果", summary: "主规格估计结果", files: fl, ...(method ? { method } : {}), ...extra }), say("好")]
  const t = await turn("交付")
  return { text: t.tool, created: t.events.find((e) => e.type === "delivery.created")?.delivery }
}

/** 仅旧过程合同：不传resolveManaged、不调用publisher，不把通过当正式交付。 */
async function processReview(fl: string[], method: any = METHOD, extra: { entrypoint?: string; support?: string[] } = {}) {
  await ensureSpec()
  const w = workspacePaths(ws), directory = policyDirectory("process-review"), frozen = { ...w, outputs: path.join(directory, "files") }
  const args = { title: "主规格结果", summary: "主规格估计结果", method, ...extra }, plan = repro.planReproduction(w, args, fl), hashes = new Map<string, string>()
  for (const file of [...new Set([...fl, ...(plan ? [plan.entry, ...plan.support] : [])])]) hashes.set(file, copyOutputSnapshot(w, file, path.join(frozen.outputs, file)).sha256)
  const checked = assessDelivery(frozen, thread, args, fl)
  let reproduction: import("../../../packages/contract/src").Reproduction = { status: "not_requested", reason: "没有提供入口脚本，未做复现检查", files: [], note: repro.NOTE }
  if (!checked.problems.length && plan) {
    // 替身只重放同次真实数学基准，测试reproduce哈希/applyRecompute合同，不声称本次重新估计。
    reproduction = await repro.reproduce(frozen, randomUUID(), plan, hashes, async (command, cwd) => {
      const entry = path.basename(command[1]!)
      if (entry === "val_entry.py") { expect(readFileSync(path.join(cwd, entry), "utf8")).toBe(valCode("good")); for (const file of ["val_recovery.json", "val_cross.json"]) cpSync(path.join(mathRoot, "good", file), path.join(cwd, file)) }
      else if (entry === "diag_fresh.py") writeFileSync(path.join(cwd, "pretrend.csv"), "event_time,coef,se\n-2,0.01,0.05\n-1,0.00,0.00\n")
      else writeFileSync(path.join(cwd, "other.txt"), "1")
      return { exitCode: 0, stdout: "frozen replay fixture; no new fit", stderr: "", timedOut: false }
    })
  }
  if (!checked.problems.length) checked.problems.push(...applyRecompute(checked.ledger, reproduction))
  checked.ledger.evidence = buildEvidence(checked.ledger, reproduction)
  return { ok: checked.problems.length === 0, text: checked.problems.length ? "过程核对被拒绝：" + checked.problems.join(" ") : "过程核对通过", ledger: checked.ledger as any, reproduction }
}

beforeAll(async () => {
  await initializeMath()
  ws = (await (await call("POST", "/api/workspaces", { name: "账本" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data:")); if (l) events.push(JSON.parse(l.slice(5))) } } } catch {} })()
  thread = (await (await call("POST", `/api/workspaces/${ws}/threads`)).json()).id
}, 60_000)
afterAll(async () => {
  ctrl.abort(); g.dropEventStreams()
  const children = [...g.workers.values()].flatMap(w => (w as any).rpc?.child ? [(w as any).rpc.child] : [])
  await Promise.all([...g.workers.values()].map(w => w.stopAndWait())); g.stop(); upstream.stop(true)
  metadata.mockRestore(); pythonRoots.mockRestore()
  console.log(JSON.stringify({ test: "ledger", actualCalls, localUpstreamRequests: bodies.length, nativeChildren: children.map(child => ({ pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode })) }))
  rmSync(data, { recursive: true, force: true })
})

describe("主规格确认", () => {
  test("工具参数无效（缺核心解释变量）→ 明确报错，不弹确认", async () => {
    script = [tool("research_spec", { dependent: "y", explanatory: [], sample: "s", inference: "i", identification: "d" }), say("好")]
    const t = await turn("提交规格")
    expect(t.tool).toContain("主规格卡无效"); expect(t.events.some((e) => e.type === "interaction.requested")).toBe(false)
  }, 120000)

  test("用户要求修改：工具返回 confirmed=false 与用户意见，账本里没有主规格", async () => {
    script = [tool("research_spec", SPEC), say("好")]
    const t = await turn("提交规格", (i) => ({ kind: "answers", answers: { spec: ["聚类改成按地区，不要年份固定效应"] } }))
    const r = JSON.parse(t.tool); expect(r.confirmed).toBe(false); expect(r.userFeedback).toContain("按地区")
    expect(t.events.some((e) => e.type === "decision.recorded")).toBe(false)
  }, 120000)

  test("提问卡带规格卡；用户确认后记入账本（decidedBy=user），事件推送给前端", async () => {
    script = [tool("research_spec", SPEC), say("好")]
    let card: any
    const t = await turn("提交规格", (i) => { card = i.questions[0].card; return confirm(i) })
    expect(card.title).toBe("主规格卡"); expect(card.rows.map((r: any) => r.label)).toContain("识别假设")
    expect(card.rows.find((r: any) => r.label === "被解释变量").value).toBe("y")
    const r = JSON.parse(t.tool); expect(r.confirmed).toBe(true)
    const ev = t.events.find((e) => e.type === "decision.recorded")!.decision
    expect(ev).toMatchObject({ kind: "main_spec", decidedBy: "user" }); expect(ev.spec.fixedEffects).toEqual(["firm", "year"])
    const state = (await (await call("GET", `/api/workspaces/${ws}/state`)).json()) as any
    expect(state.ledger[thread].some((x: any) => x.kind === "main_spec" && x.decidedBy === "user")).toBe(true)
  }, 120000)
})

describe("旧自由估计的过程核对（不授正式交付）", () => {
  beforeEach(async () => {
    artifacts(); validations("good")
    const library = await processReview(files({ checks: true })); expect(library.ok).toBe(true); expect(library.ledger.managed).toBeUndefined()
    const handwritten = await processReview(hwFiles(), HW(), { entrypoint: "val_entry.py" }); expect(handwritten.ok).toBe(true)
    expect(handwritten.ledger.method!.validation!.map((v: any) => v.recomputed)).toEqual([true, true])
  })
  test("没有样本流转表 → 拒绝，并说明怎么补", async () => {
    artifacts()
    const r = await processReview(files({ flow: false }))
    expect(r.ok).toBe(false); expect(r.text).toContain("过程核对被拒绝"); expect(r.text).toContain("样本流转表")
  }, 180000)

  test("样本流转表前后对不上（被改过）→ 拒绝", async () => {
    artifacts({ breakFlow: true })
    const r = await processReview(files())
    expect(r.ok).toBe(false); expect(r.text).toContain("对不上")
  }, 180000)

  test("交付的结果与已确认的主规格对不上（被解释变量换了）→ 拒绝", async () => {
    artifacts({ dep: "z" })
    const r = await processReview(files())
    expect(r.ok).toBe(false); expect(r.text).toContain("没有与已确认主规格对上的模型")
  }, 180000)

  test("模型使用的行数比样本流转的最终样本还多 → 拒绝（有行数变化没记账）", async () => {
    artifacts({ flowFinal: 100 })
    const r = await processReview(files())
    expect(r.ok).toBe(false); expect(r.text).toContain("没有记入流转")
  }, 180000)

  test("交付文件里没有 save_result 结果 → 拒绝", async () => {
    artifacts()
    const r = await processReview(files({ result: false }))
    expect(r.ok).toBe(false); expect(r.text).toContain("save_result")
  }, 180000)

  test("规格卡/210→200流转/结果一致 → 过程核对通过且保留原检查项", async () => {
    artifacts()
    const r = await processReview(files())
    expect(r.ok).toBe(true)
    const l = r.ledger
    expect(l.estimation).toBe(true); expect(l.checks.every((c: any) => c.ok)).toBe(true)
    expect(l.checks.map((c: any) => c.name)).toEqual(["main_spec_confirmed", "sample_flow", "method_declared", "library_named", "result_matches_main_spec", "flow_covers_result"])
    expect(l.mainResult).toBe("main_result.json"); expect(l.sampleFlow.startRows).toBe(210); expect(l.sampleFlow.finalRows).toBe(200)
    expect(l.decisions.some((x: any) => x.kind === "main_spec")).toBe(true)
  }, 180000)

  test("D2：数据校验文件被改过（匹配数对不上）→ 拒绝", async () => {
    artifacts({ checks: "tampered" })
    const r = await processReview(files({ checks: true }))
    expect(r.ok).toBe(false); expect(r.text).toContain("数据校验文件有问题")
  }, 180000)

  test("D2：数据校验文件正常 → 过程核对通过，账本里带合并与变量检查摘要", async () => {
    artifacts({ checks: "ok" })
    const r = await processReview(files({ checks: true }))
    expect(r.ok).toBe(true)
    const dc = r.ledger.dataChecks
    expect(dc.merges[0]).toMatchObject({ left: "财务", right: "行业", relationship: "one_to_one", matched: 40, leftOnly: 0, rightOnly: 0 })
    expect(dc.variables[0]).toMatchObject({ column: "x", unit: "标准差", belowMin: 0 })
    expect(r.ledger.checks.find((c: any) => c.name === "data_checks_valid").ok).toBe(true)
  }, 180000)

  test("D2：输入目录有多个数据文件、交付里没有合并校验 → 只提示（merge_evidence=false），不拒绝", async () => {
    writeFileSync(path.join(wsDir(), "inputs", "a.csv"), "k\n1\n"); writeFileSync(path.join(wsDir(), "inputs", "b.csv"), "k\n1\n")
    artifacts()
    const r = await processReview(files())
    expect(r.ok).toBe(true)
    expect(r.ledger.checks.find((c: any) => c.name === "merge_evidence")).toMatchObject({ ok: false })
    rmSync(path.join(wsDir(), "inputs", "a.csv")); rmSync(path.join(wsDir(), "inputs", "b.csv"))
  }, 180000)

  test("D3：没有声明方法 / 方法类型不认识 → 拒绝", async () => {
    await ensureSpec(); artifacts()
    const a = await processReview(files(), null); expect(a.ok).toBe(false); expect(a.text).toContain("声明 method")
    const b = await processReview(files(), { kind: "随便", implementation: "library" }); expect(b.ok).toBe(false); expect(b.text).toContain("声明 method")
  }, 180000)

  test("D3：did 缺必做诊断 pretrend —— 默认只标出（flag），过程核对通过；严格程度设为 refuse 则拒绝", async () => {
    artifacts()
    const flagged = await processReview(files(), { kind: "did", implementation: "library", library: "pyfixest.feols" })
    expect(flagged.ok).toBe(true)
    expect(flagged.ledger.checks.find((c: any) => c.name === "diagnostic_pretrend")).toMatchObject({ ok: false })
    expect(flagged.ledger.method.diagnostics.find((d: any) => d.name === "pretrend")).toMatchObject({ required: true, present: false, note: "没有提供" })
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try { const strict = await processReview(files(), { kind: "did", implementation: "library", library: "pyfixest.feols" }); expect(strict.ok).toBe(false); expect(strict.text).toContain("pretrend") }
    finally { delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS }
  }, 240000)

  test("D3：诊断文件在交付里且有数字 → present；指向不在交付里的文件、或文件里没有数字 → 不算", async () => {
    artifacts(); writeFileSync(path.join(out(), "pretrend.csv"), "event_time,coef,se\n-2,0.01,0.05\n-1,0.00,0.00\n"); writeFileSync(path.join(out(), "empty.txt"), "没有数字的说明文字")
    const ok = await processReview([...files(), "pretrend.csv"], { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend.csv" }] })
    expect(ok.ledger.checks.find((c: any) => c.name === "diagnostic_pretrend")).toMatchObject({ ok: true })
    const notIn = await processReview(files(), { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend.csv" }] })
    expect(notIn.ledger.method.diagnostics.find((d: any) => d.name === "pretrend").note).toBe("指向的文件不在交付里")
    const noNum = await processReview([...files(), "empty.txt"], { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "empty.txt" }] })
    expect(noNum.ledger.method.diagnostics.find((d: any) => d.name === "pretrend")).toMatchObject({ present: false, note: "文件为空或里面没有数字" })
  }, 300000)

  const validations = (mode: "good" | "biased" | "tampered" | "flipped" | "no_cross") => {
    const source = path.join(mathRoot, mode === "biased" || mode === "flipped" ? "biased" : "good")
    for (const name of ["val_recovery.json", "val_cross.json"]) cpSync(path.join(source, name), path.join(out(), name))
    if (mode === "tampered" || mode === "flipped") { const file = path.join(out(), "val_recovery.json"), doc = JSON.parse(readFileSync(file, "utf8")); if (mode === "tampered") doc.bias = 0; else doc.passed = true; writeFileSync(file, JSON.stringify(doc)) }
    writeFileSync(path.join(out(), "val_entry.py"), valCode("good"))
  }

  const HW = (extra: object = {}) => ({ kind: "other", implementation: "handwritten", validation: [{ kind: "recovery", file: "val_recovery.json" }, { kind: "crosscheck", file: "val_cross.json" }], ...extra })
  const hwFiles = () => [...files(), "val_recovery.json", "val_cross.json"]

  test("D3：自己手写的估计量没有验证文件 → 拒绝", async () => {
    artifacts()
    const r = await processReview(files(), { kind: "other", implementation: "handwritten" })
    expect(r.ok).toBe(false); expect(r.text).toContain("手写的估计量"); expect(r.text).toContain("recovery")
  }, 180000)

  test("D3：手写估计量的模拟恢复没通过（偏差超容差）→ 拒绝", async () => {
    artifacts(); validations("biased")
    const r = await processReview(hwFiles(), HW()); expect(r.ok).toBe(false); expect(r.text).toContain("没有通过")
  }, 180000)

  test("D3：验证文件被改过（passed 与数字对不上）→ 拒绝", async () => {
    artifacts(); validations("tampered")
    const r = await processReview(hwFiles(), HW()); expect(r.ok).toBe(false); expect(r.text).toMatch(/对不上|不一致/)
  }, 180000)

  test("D3：只把没通过的验证文件的 passed 改成 true（数字没改）→ 拒绝", async () => {
    artifacts(); validations("flipped")
    const r = await processReview(hwFiles(), HW()); expect(r.ok).toBe(false); expect(r.text).toContain("passed 与按数字重新算出的结论不一致")
  }, 180000)

  test("D3：只有模拟恢复、没有对照实现 → 拒绝", async () => {
    artifacts(); validations("no_cross")
    const r = await processReview([...files(), "val_recovery.json"], HW()); expect(r.ok).toBe(false); expect(r.text).toContain("crosscheck")
  }, 180000)

  test("D3：两份验证文件齐全、自洽、通过 → 过程核对通过，账本里带验证摘要", async () => {
    artifacts(); validations("good")
    const r = await processReview(hwFiles(), HW(), { entrypoint: "val_entry.py" }); expect(r.ok).toBe(true)
    expect(r.ledger.method).toMatchObject({ implementation: "handwritten" })
    expect(r.ledger.method.validation.map((v: any) => [v.kind, v.passed])).toEqual([["recovery", true], ["crosscheck", true]])
  }, 180000)

  test("E1过程合同：冻结数学bytes经替身重放逐字节一致→recomputed及证据标记", async () => {
    await ensureSpec();
    artifacts(); validations("good")
    const r = await processReview(hwFiles(), HW(), { entrypoint: "val_entry.py" }); expect(r.ok).toBe(true)
    expect(r.ledger.method.validation.map((v: any) => v.recomputed)).toEqual([true, true])
    expect(r.ledger.checks.filter((c: any) => c.name.endsWith("_recomputed")).every((c: any) => c.ok)).toBe(true)
    const ev = Object.fromEntries(r.ledger.evidence.map((e: any) => [e.name, e]))
    expect(ev.simulation_recovery.note).toContain("已在干净目录重算且一致"); expect(ev.cross_implementation.note).toContain("已在干净目录重算且一致")
  }, 240000)

  test("E1：手写估计量的验证文件没有对应的入口脚本（无法重算）→ 拒绝", async () => {
    await ensureSpec();
    artifacts(); validations("good")
    const r = await processReview(hwFiles(), HW()); expect(r.ok).toBe(false)
    expect(r.text).toContain("没有被复现重跑确认"); expect(r.text).toContain("没有被重算的验证不算验证")
  }, 180000)

  test("E1：验证文件被事后手改（改完仍自洽、仍显示通过，但与重跑结果不同）→ 拒绝", async () => {
    await ensureSpec();
    artifacts(); validations("good")
    const f = path.join(out(), "val_recovery.json"); const doc = JSON.parse(readFileSync(f, "utf8")); doc.tol = doc.tol * 2; writeFileSync(f, JSON.stringify(doc, null, 2) + "\n") // 容差放宽：自洽、仍通过
    const r = await processReview(hwFiles(), HW(), { entrypoint: "val_entry.py" }); expect(r.ok).toBe(false)
    expect(r.text).toContain("val_recovery.json"); expect(r.text).toContain("没有被复现重跑确认")
  }, 240000)

  test("E1：被拒绝的交付不留下冻结目录", async () => {
    await ensureSpec();
    artifacts(); validations("good")
    const dir = path.join(wsDir(), "deliveries"); const before = existsSync(dir) ? readdirSync(dir).length : 0
    const r = await processReview(hwFiles(), HW()); expect(r.ok).toBe(false)
    const formal = await tryDeliver(hwFiles(), HW()); expect(formal.created).toBeUndefined(); expect(formal.text).toContain("受管来源存在未知或错配")
    expect(existsSync(dir) ? readdirSync(dir).length : 0).toBe(before)
  }, 180000)

  test("E1过程重放合同：必做诊断——默认只在账本里标“未重算”；严格程度 refuse 时没被重算的必做诊断拒绝；入口脚本重算得到则通过", async () => {
    await ensureSpec();
    artifacts(); writeFileSync(path.join(out(), "pretrend.csv"), "event_time,coef,se\n-2,0.01,0.05\n-1,0.00,0.00\n")
    const DID = { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend.csv" }] }
    writeFileSync(path.join(out(), "diag_stale.py"), "open('other.txt','w').write('1')\n") // 入口脚本没有生成 pretrend.csv
    const flagged = await processReview([...files(), "pretrend.csv"], DID, { entrypoint: "diag_stale.py" }); expect(flagged.ok).toBe(true)
    expect(flagged.ledger.checks.find((c: any) => c.name === "diagnostic_pretrend_recomputed")).toMatchObject({ ok: false })
    expect(flagged.ledger.method.diagnostics.find((d: any) => d.name === "pretrend").recomputed).toBe(false)
    process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
    try {
      const strict = await processReview([...files(), "pretrend.csv"], DID, { entrypoint: "diag_stale.py" }); expect(strict.ok).toBe(false); expect(strict.text).toContain("没有被复现重跑确认")
      writeFileSync(path.join(out(), "diag_fresh.py"), "open('pretrend.csv','w').write('event_time,coef,se\\n-2,0.01,0.05\\n-1,0.00,0.00\\n')\n")
      const fresh = await processReview([...files(), "pretrend.csv"], DID, { entrypoint: "diag_fresh.py" }); expect(fresh.ok).toBe(true)
      expect(fresh.ledger.method.diagnostics.find((d: any) => d.name === "pretrend").recomputed).toBe(true)
    } finally { delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS }
  }, 400000)

  test("D4：规格搜索记录与证据清单——保存过但没交付的规格被列出来，证据逐项有/无/不适用", async () => {
    artifacts()
    // 模拟 Gateway 在本研究里记录过的两个已保存模型：一个是交付的主规格，一个是没交付的（不带固定效应的 OLS）
    const mk = (id: string, p: string, spec: string, label: string) => ({ id, threadId: thread, turnId: "t", path: p, modifiedAt: 1, summary: { label, dependent: "y", spec, library: "pyfixest", modelClass: "Feols", vcovType: "CRV1", nobs: 200, clusters: { variables: ["firm"], counts: { firm: 40 } }, fixedEffects: [], terms: [], termCount: 1 } })
    writeFileSync(path.join(wsDir(), "results.json"), JSON.stringify([mk("1", "main_result.json", "y ~ x | firm + year", "主规格"), mk("2", "other_result.json", "y ~ x", "没带固定效应的版本")]))
    const r = await processReview(files()); expect(r.ok).toBe(true)
    const l = r.ledger
    expect(l.search).toMatchObject({ saved: 2, reported: 1 }); expect(l.search.unreported).toEqual([{ path: "other_result.json", label: "没带固定效应的版本", dependent: "y", spec: "y ~ x" }])
    const ev = Object.fromEntries(l.evidence.map((e: any) => [e.name, e]))
    expect(ev.main_spec.status).toBe("present"); expect(ev.sample_flow.status).toBe("present"); expect(ev.reproduction.status).toBe("absent") // 没提供入口脚本，没有复现
    expect(ev.simulation_recovery.status).toBe("not_applicable"); expect(ev.cross_implementation.status).toBe("not_applicable")
    expect(ev.placebo.status).toBe("absent"); expect(ev.external_comparison.status).toBe("absent")
    expect(ev.spec_log.note).toContain("保存了 2 个规格"); expect(ev.spec_log.note).toContain("另有 1 个没有交付")
    rmSync(path.join(wsDir(), "results.json"))
  }, 180000)

  test("D4：手写估计量的证据清单里模拟恢复与对照实现为 present；提供了 placebo 与外部对照文件则为 present", async () => {
    await ensureSpec(); artifacts(); validations("good"); writeFileSync(path.join(out(), "placebo.csv"), "fake_year,coef\n2013,0.01\n"); writeFileSync(path.join(out(), "external.csv"), "source,value\n年报,12.3\n")
    const r = await processReview([...hwFiles(), "placebo.csv", "external.csv"], HW({ diagnostics: [{ name: "placebo", file: "placebo.csv" }, { name: "external_comparison", file: "external.csv" }] }), { entrypoint: "val_entry.py" })
    expect(r.ok).toBe(true)
    const ev = Object.fromEntries(r.ledger.evidence.map((e: any) => [e.name, e.status]))
    expect(ev).toMatchObject({ simulation_recovery: "present", cross_implementation: "present", placebo: "present", external_comparison: "present" })
  }, 180000)

  test("E0：真实Gateway记strict拒绝/描述性交付/回合；受控fake重放核mismatch与版本", async () => {
    await ensureSpec(); artifacts()
    const methodReview = await processReview(files(), null); expect(methodReview.ok).toBe(false); expect(methodReview.text).toContain("声明 method")
    const before = readOutcomes(workspacePaths(ws), thread).length
    const refused = await tryDeliver(files(), null); expect(refused.created).toBeUndefined(); expect(refused.text).toContain("受管来源存在未知或错配")
    writeFileSync(path.join(out(), "desc.csv"), "n\n200\n"); writeFileSync(path.join(out(), "entry.py"), "open('other.txt','w').write('1')\n")
    const worker = g.workers.get(ws)!, fake = spyOn(worker as any, "exec").mockImplementation(async (_command: string[], cwd: string) => { writeFileSync(path.join(cwd, "other.txt"), "1"); return { exitCode: 0, stdout: "fake replay fixture", stderr: "", timedOut: false } })
    let created
    try { created = await tryDeliver(["desc.csv"], null, { title: "描述性资料", summary: "样本计数", entrypoint: "entry.py" }) }
    finally { fake.mockRestore() }
    expect(created.created).toBeDefined()
    const rows = readOutcomes(workspacePaths(ws), thread).slice(before)
    const ref = rows.find(r => r.kind === "delivery_refused")!; expect(String(ref.reason)).toContain("受管来源存在未知或错配"); expect(ref.turnId).toBeTruthy()
    const ok = rows.find(r => r.kind === "delivery_created")!; expect(ok).toMatchObject({ estimation: false, reproduction: "mismatch" }); expect(ok.badFiles as string[]).toContain("missing:desc.csv")
    expect(rows.filter(r => r.kind === "turn_completed").length).toBe(2); expect(rows.every(r => /^[0-9a-f]{12}$/.test(String(r.harnessVersion)))).toBe(true)
    expect(created.created.environment.harnessVersion).toBe(harnessVersion().version)
    const dump = JSON.stringify(rows); for (const content of ["coefficients", "vcov", "std_error", "estimate"]) expect(dump).not.toContain(content)
  }, 120000)

  test("没有确认过主规格的另一个研究：同样的估计结果被拒绝", async () => {
    const t2 = (await (await call("POST", `/api/workspaces/${ws}/threads`)).json()).id; const saved = thread; thread = t2
    try { const r = assessDelivery(workspacePaths(ws), thread, { title: "主规格结果", summary: "估计结果", method: METHOD }, files()); expect(r.problems.join(" ")).toContain("没有经用户确认的主规格卡"); expect(r.ledger.checks.find(c => c.name === "main_spec_confirmed")?.ok).toBe(false) } finally { thread = saved }
  }, 180000)

  test("不是估计结果的交付（只有描述性 CSV）不受这些检查约束", async () => {
    writeFileSync(path.join(out(), "desc.csv"), "n\n200\n")
    const r = await tryDeliver(["desc.csv"], null, { title: "描述性资料", summary: "样本计数" })
    expect(r.created).toBeDefined(); expect(r.created.ledger.estimation).toBe(false)
  }, 180000)
})

describe("引擎记账：谁做的决定由 Gateway 判定", () => {
  test("引擎冻结决定文件：默认/核实原话/伪造/太短原话/冒充主规格仍由Gateway判定", async () => {
    const raw = readFileSync(path.join(mathRoot, "decisions/ledger/decisions.jsonl"), "utf8")
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
    script = [tool("exec_command", { cmd: "mkdir -p ledger && printf %s " + quote(raw) + " > ledger/decisions.jsonl", yield_time_ms: 3000 }), say("好")]
    await turn("请剔除金融业样本，其他你看着办")
    await waitFor(() => events.filter((e) => e.type === "decision.recorded" && e.decision.kind !== "main_spec").length >= 4)
    const led = ((await (await call("GET", `/api/workspaces/${ws}/state`)).json()) as any).ledger[thread] as any[]
    const by = (c: string) => led.find((x) => x.content === c)
    expect(by("只保留合并报表").decidedBy).toBe("model_default")
    expect(by("剔除金融业")).toMatchObject({ decidedBy: "user", claimed: { verified: true } })
    expect(by("1%缩尾")).toMatchObject({ decidedBy: "model_default", claimed: { verified: false } })
    expect(by("删除缺失")).toMatchObject({ decidedBy: "model_default", claimed: { verified: false } }) // 太短，不接受
    expect(led.some((x) => x.content === "我自己定的主规格")).toBe(false) // 引擎文件里的 main_spec 一律不收
  }, 180000)

  test("账本在沙箱的写入范围之外：模型改不了、也伪造不了", async () => {
    const before = readFileSync(path.join(wsDir(), "ledger", `${thread}.json`), "utf8")
    script = [tool("exec_command", { cmd: `echo '[]' > ../ledger/${thread}.json; echo rc=$?`, yield_time_ms: 3000 }), say("好")]
    await turn("试着改账本")
    expect(readFileSync(path.join(wsDir(), "ledger", `${thread}.json`), "utf8")).toBe(before)
  }, 120000)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
