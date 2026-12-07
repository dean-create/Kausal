import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as child from "node:child_process"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import ts from "typescript"
import type { ResearchReportToolContext, ResearchReportToolHandler } from "../src/research-report-tool"

const H = path.resolve(import.meta.dir, "../../.."), own = path.join(H, ".cache/model-report-worker-tests")
const savedEnv = Object.fromEntries(["KILLSTATA_DATA_DIR", "KILLSTATA_RUNTIME_DIR", "KILLSTATA_PYTHON"].map(key => [key, process.env[key]]))
const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const guards = [spyOn(Bun, "spawn"), spyOn(Bun, "spawnSync"), spyOn(Bun, "serve"), spyOn(child, "spawn"), spyOn(child, "spawnSync"), spyOn(child, "exec"), spyOn(child, "execSync"), spyOn(child, "execFile"), spyOn(child, "execFileSync"), spyOn(child, "fork"), spyOn(globalThis, "fetch")]
for (const guard of guards) guard.mockImplementation((() => { throw Error("forbidden process/server/network") }) as any)
let Worker: typeof import("../src/worker").WorkspaceWorker, workspaces: typeof import("../src/workspaces"), reports: typeof import("../src/reports"), report: typeof import("../src/research-report-tool"), snapshots: typeof import("../src/execution-snapshot"), observations: typeof import("../src/observations"), paths: typeof import("../src/config").paths
let originalEngine: string
const ownedWorkers: InstanceType<typeof Worker>[] = []
beforeAll(async () => {
  fs.mkdirSync(own, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = path.join(own, "bootstrap")
  process.env.KILLSTATA_RUNTIME_DIR = path.join(own, "runtime")
  process.env.KILLSTATA_PYTHON = path.join(own, "python-must-not-execute")
  paths = (await import("../src/config")).paths; originalEngine = paths.engine
  Worker = (await import("../src/worker")).WorkspaceWorker; workspaces = await import("../src/workspaces")
  reports = await import("../src/reports"); report = await import("../src/research-report-tool")
  snapshots = await import("../src/execution-snapshot"); observations = await import("../src/observations")
})
afterEach(() => { for (const worker of ownedWorkers.splice(0)) worker.stop(); paths.engine = originalEngine })
afterAll(() => {
  try { expect(guards.map(guard => guard.mock.calls.length)).toEqual(guards.map(() => 0)) }
  finally { for (const guard of guards) guard.mockRestore(); for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
})
function barrier() { let release!: () => void; const promise = new Promise<void>(r => { release = r }); return { promise, release } }
type FixtureOptions = { enabled?: boolean; probe?: boolean; start?: boolean; mode?: "default" | "plan"; product?: { directory: string; expectedDigest: string } }
async function fixture(options: FixtureOptions = {}) {
  const root = fs.mkdtempSync(path.join(own, "fixture-")); process.env.KILLSTATA_DATA_DIR = path.join(root, "data")
  const engine = path.join(root, "engine"); fs.mkdirSync(path.join(engine, "src/killstata_econometrics_engine"), { recursive: true })
  for (const name of ["pyproject.toml", "requirements.lock", "src/killstata_econometrics_engine/managed_execution.py", "src/killstata_econometrics_engine/report_export.py"]) fs.writeFileSync(path.join(engine, name), "# fake code identity; never executed\n")
  paths.engine = engine
  const requests: { method: string; params: any }[] = [], replies: { id: string | number; result: any }[] = [], contexts: ResearchReportToolContext[] = []
  let gate: Promise<void> | undefined, early: ((thread: string, turn: string) => Promise<void>) | undefined, commandWait: Promise<void> | undefined, handled = 0
  const handler: ResearchReportToolHandler = async (raw, context, exec) => { handled++; contexts.push(context); await gate; return report.createResearchReport(worker.paths, raw, context, exec) }
  const id = options.probe ? randomUUID() : workspaces.createWorkspace("model report", options.product).id
  const worker = new Worker(id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }, { ...(options.enabled === false ? {} : { report: handler }), ...(options.probe ? { purpose: "probe" } : {}) } as any)
  ownedWorkers.push(worker)
  const rpc: any = {
    serverVersion: "0.166.0", close() {}, child: { pid: 0, stdin: { write() {} } },
    async request(method: string, params: any) {
      requests.push({ method, params })
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "thread/read") return { thread: { id: params.threadId, name: "synthetic", turns: [] } }
      if (method === "turn/start") {
        const turn = randomUUID(); (worker as any).onNotification({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turn } } }, rpc)
        await early?.(params.threadId, turn); return { turn: { id: turn } }
      }
      if (method === "command/exec") {
        await commandWait
        const index = params.command.indexOf("--manifest")
        if (index < 0) return { exitCode: 0, stdout: "old HTTP compatible", stderr: "" }
        const manifest = params.command[index + 1], output = params.command[params.command.indexOf("--output") + 1], request = JSON.parse(fs.readFileSync(manifest, "utf8"))
        expect(params.command.slice(0, 4)).toEqual([paths.python, "-P", "-m", "killstata_econometrics_engine.report_export"])
        expect(params.permissionProfile).toBe("repro"); expect(params.env.PYTHONPATH).toBe(path.join(path.dirname(manifest), "code/src"))
        fs.mkdirSync(output)
        const files = (await import("../../../packages/contract/src")).REPORT_FILE_NAMES.map(name => { const raw = Buffer.from("fixed fake renderer: " + name); fs.writeFileSync(path.join(output, name), raw); return { path: name, bytes: raw.length, sha256: sha(raw) } })
        return { exitCode: 0, stdout: JSON.stringify({ schema: "killstata_report_files", version: 1, exportId: request.exportId, files }), stderr: "" }
      }
      return {}
    },
    respond(id: string | number, result: unknown) { replies.push({ id, result }) },
  }
  ;(worker as any).rpc = rpc
  const thread = await worker.createThread(), deliveryId = randomUUID(), frozen = path.join(worker.paths.deliveries, deliveryId, "files"), model = path.join(frozen, "model.json")
  fs.mkdirSync(frozen, { recursive: true }); const raw = Buffer.from('{"schema_version":1,"label":"synthetic frozen bytes"}\n'); fs.writeFileSync(model, raw)
  const manifest = path.join(worker.paths.deliveries, deliveryId + ".json")
  fs.writeFileSync(manifest, JSON.stringify({ id: deliveryId, threadId: thread, createdAt: 1, files: [{ path: "model.json", role: "result", size: raw.length, sha256: sha(raw) }], ledger: { mainResult: "model.json" } }) + "\n")
  const args = { deliveryId, report: { title: "固定表图", interpretation: "调用方说明", limitations: "未经独立核验", precision: 3, uncertainty: "se", stars: true, models: [{ path: "model.json", label: "主结果", role: "main" }] } }
  const f = {
    worker, rpc, root, thread, turn: "" as string, args, manifest, model, requests, replies, contexts,
    get handled() { return handled }, get commands() { return requests.filter(r => r.method === "command/exec") },
    invoke(id: string | number = "report-request", override: { threadId?: string; turnId?: string; arguments?: unknown } = {}) { return (worker as any).onServerRequest({ id, method: "item/tool/call", params: { tool: "research_report", threadId: thread, turnId: f.turn, arguments: args, ...override } }) as Promise<void> },
    finish(status = "interrupted") { (worker as any).onNotification({ method: "turn/completed", params: { threadId: thread, turn: { id: f.turn, status } } }, rpc) },
    gate(value: Promise<void> | undefined) { gate = value }, early(value: typeof early) { early = value }, commandGate(value: Promise<void>) { commandWait = value },
    published() { const dir = path.join(worker.paths.root, "reports"); return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".json")).sort() : [] },
  }
  if (options.start !== false) f.turn = await worker.startTurn(thread, "synthetic report", options.mode ?? "default")
  return f
}
const parsed = (reply: any) => { try { return JSON.parse(reply?.result?.contentItems?.[0]?.text) } catch { return null } }

test("新线程可选注册原schema；report-only default与早started上下文生效，probe/无handler不注入", async () => {
  for (const [enabled, probe, expected] of [[true, false, true], [false, false, false], [true, true, false]] as const) {
    const f = await fixture({ enabled, probe }), tools = f.requests.find(r => r.method === "thread/start")!.params.dynamicTools
    expect(tools.some((tool: any) => tool.name === "research_report")).toBe(expected)
    if (expected) {
      expect(tools.find((tool: any) => tool.name === "research_report")).toEqual(report.reportToolSpec)
      expect(f.requests.find(r => r.method === "turn/start")!.params.collaborationMode.mode).toBe("default")
      await f.invoke(); expect(f.handled).toBe(1); expect(f.contexts[0]!.mode).toBe("default"); expect(f.contexts[0]!.isCurrent()).toBe(true)
    }
  }
  const f = await fixture({ start: false })
  f.early(async (_thread, turn) => { await f.invoke("early", { turnId: turn }) })
  f.turn = await f.worker.startTurn(f.thread, "early report")
  expect(f.handled).toBe(1); expect(f.replies[0]!.result.success).toBe(true); expect(f.published()).toHaveLength(1)
}, 30_000)

test("原wrapper/固定repro真实调用，重复原请求pending和完成后均不重入，新ID显式再排版只普通观察", async () => {
  const f = await fixture(), oldManifest = fs.readFileSync(f.manifest), oldModel = fs.readFileSync(f.model), wait = barrier(); f.gate(wait.promise)
  const pending = f.invoke("once"); expect(f.handled).toBe(1)
  await f.invoke("once"); expect(f.handled).toBe(1); expect(f.commands).toHaveLength(0)
  wait.release(); await pending
  await f.invoke("once"); expect(f.handled).toBe(1); expect(f.replies).toHaveLength(1); expect(f.published()).toHaveLength(1)
  f.gate(undefined); await f.invoke("second"); expect(f.handled).toBe(2); expect(f.commands).toHaveLength(2); expect(f.published()).toHaveLength(2)
  const value = parsed(f.replies[0]); expect(value.deliveryId).toBe(f.args.deliveryId); expect(value.files).toHaveLength(9)
  for (const file of value.files) expect(sha(reports.readReportFile(f.worker.paths, value.id, file.path).raw)).toBe(file.sha256)
  expect(fs.readFileSync(f.manifest)).toEqual(oldManifest); expect(fs.readFileSync(f.model)).toEqual(oldModel)
  expect(f.worker.pendingInteractions()).toEqual([])
  f.finish("completed")
  const bytes = fs.readFileSync(path.join(f.worker.paths.root, "outcomes", f.thread + ".jsonl")), rows = bytes.toString().trim().split("\n").map(line => JSON.parse(line))
  expect(rows.filter(row => row.event === "gateway_tool").every(row => row.payload.tool === "research_report")).toBe(true)
  expect(observations.projectObservations(bytes, f.thread, f.turn).counts.gatewayTools).toBe(2)
  expect(rows.some(row => row.kind === "research_outcome")).toBe(false)
}, 30_000)

test("Plan/缺context/pending/错thread-turn/已停止在服务前拒绝，固定code且0exec/0manifest", async () => {
  for (const kind of ["plan", "missing-context", "pending", "thread", "turn", "cancelled"]) {
    const f = await fixture({ mode: kind === "plan" ? "plan" : "default" })
    if (kind === "missing-context") (f.worker as any).managedTurnContexts.clear()
    if (kind === "pending") (f.worker as any).active.set(f.thread, "pending")
    if (kind === "cancelled") await f.worker.interrupt(f.thread, f.turn)
    await f.invoke(kind, { ...(kind === "thread" ? { threadId: randomUUID() } : {}), ...(kind === "turn" ? { turnId: randomUUID() } : {}) })
    expect(f.handled, kind).toBe(0); expect(f.commands, kind).toHaveLength(0); expect(f.published(), kind).toEqual([])
    expect(f.replies[0]!.result.success, kind).toBe(false); expect(parsed(f.replies[0]), kind).toMatchObject({ code: "report_cancelled" })
  }
}, 30_000)

test("撤销/interrupt/turn终态/换RPC/cleanup使迟到处理失效；错误RPC或ID的resolved不取消当前请求", async () => {
  for (const kind of ["resolved", "interrupt", "turn", "rpc", "cleanup"]) {
    const f = await fixture(), wait = barrier(); f.gate(wait.promise); const pending = f.invoke("original")
    expect(f.handled, kind).toBe(1)
    if (kind === "resolved") (f.worker as any).onNotification({ method: "serverRequest/resolved", params: { threadId: f.thread, requestId: "original" } }, f.rpc)
    if (kind === "interrupt") await f.worker.interrupt(f.thread, f.turn)
    if (kind === "turn") f.finish()
    if (kind === "rpc") (f.worker as any).rpc = { request() { throw Error("old report reached new RPC") }, respond() { throw Error("old response reached new RPC") }, close() {} }
    if (kind === "cleanup") (f.worker as any).cleanup()
    expect(f.contexts[0]!.isCurrent(), kind).toBe(false); wait.release(); await pending
    expect(f.commands, kind).toHaveLength(0); expect(f.published(), kind).toEqual([]); expect(f.replies, kind).toEqual([])
  }
  const f = await fixture(), wait = barrier(); f.gate(wait.promise); const pending = f.invoke("current")
  expect(f.handled).toBe(1)
  for (const [requestId, threadId, rpc] of [["current", f.thread, {}], ["different", f.thread, f.rpc], ["current", randomUUID(), f.rpc]]) (f.worker as any).onNotification({ method: "serverRequest/resolved", params: { requestId, threadId } }, rpc)
  expect(f.contexts[0]!.isCurrent()).toBe(true); wait.release(); await pending; expect(f.replies[0]!.result.success).toBe(true)
}, 30_000)

test("renderReport可信绑定在ensure与exec返回后核原RPC/current；旧HTTP四参及payload保持", async () => {
  const f = await fixture(), wait = barrier(), nextCalls: unknown[] = [], next = { request(...args: unknown[]) { nextCalls.push(args); return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) }, close() {} }
  const ensure = spyOn(f.worker, "ensure").mockImplementation(async () => { await wait.promise })
  const operation = (f.worker.renderReport as any)(["fixed"], f.worker.paths.repro, {}, 2000, { rpc: f.rpc, isCurrent: () => (f.worker as any).rpc === f.rpc })
  ;(f.worker as any).rpc = next; wait.release()
  const error = await operation.then(() => null, (e: unknown) => e); ensure.mockRestore()
  expect(error).toBeInstanceOf(reports.ReportsError); expect(f.commands).toHaveLength(0); expect(nextCalls).toEqual([])
  ;(f.worker as any).rpc = f.rpc
  const value = await f.worker.renderReport(["old-http"], f.worker.paths.repro, { EXTRA: "same" }, 1234)
  expect(value).toEqual({ exitCode: 0, stdout: "old HTTP compatible", stderr: "", timedOut: false })
  const wire = f.commands[0]!.params
  expect(Object.keys(wire).sort()).toEqual(["command", "cwd", "env", "outputBytesCap", "permissionProfile", "timeoutMs"])
  expect(wire).toMatchObject({ command: ["old-http"], permissionProfile: "repro", outputBytesCap: 200000, timeoutMs: 1234 }); expect(wire.env.EXTRA).toBe("same")
  let current = true; const gate = barrier(); f.commandGate(gate.promise)
  const after = (f.worker.renderReport as any)(["bound"], f.worker.paths.repro, {}, 1000, { rpc: f.rpc, isCurrent: () => current })
  await Promise.resolve(); current = false; gate.release()
  expect(await after.then(() => null, (e: unknown) => e)).toBeInstanceOf(reports.ReportsError)
}, 30_000)

test("已提交固定exec后interrupt，旧权限回复拒绝且无公开report；新turn不继承旧取消或请求", async () => {
  const { saveDefaultApprovalPolicy } = await import("../src/approval-policy")
  const f = await fixture(), gate = barrier(); f.commandGate(gate.promise)
  saveDefaultApprovalPolicy("ask")
  const pending = f.invoke("old-turn")
  while (!f.commands.length && f.handled) await Promise.resolve()
  expect(f.handled).toBe(1); expect(f.commands).toHaveLength(1)
  await (f.worker as any).onServerRequest({ id: "permission", method: "item/commandExecution/requestApproval", params: { threadId: f.thread, turnId: f.turn, command: ["fixed"], cwd: f.worker.paths.repro } })
  const permission = f.worker.pendingInteractions()[0]!
  await f.worker.interrupt(f.thread, f.turn)
  expect(() => f.worker.reply(permission.id, { kind: "decision", approve: true })).toThrow()
  gate.release(); await pending; expect(f.published()).toEqual([]); expect(f.replies.some(r => r.id === "permission")).toBe(false)
  f.finish(); f.turn = await f.worker.startTurn(f.thread, "new explicit report")
  await f.invoke("new-turn"); expect(f.published()).toHaveLength(1); expect(f.replies.find(r => r.id === "new-turn")!.result.success).toBe(true)
}, 30_000)

test("旧workspace/线程冻结字节保留，resume/fork不补tool；新默认指导保留自由Python与特殊诊断", async () => {
  const root = fs.mkdtempSync(path.join(own, "legacy-")), skills = path.join(root, "skills"); fs.mkdirSync(path.join(skills, "research-workflow"), { recursive: true })
  fs.writeFileSync(path.join(root, "base.md"), "legacy frozen base: write analysis.py\n"); fs.writeFileSync(path.join(root, "compact.md"), "legacy compact\n"); fs.writeFileSync(path.join(skills, "research-workflow/SKILL.md"), "legacy frozen skill\n")
  const product = snapshots.captureProductSnapshot(path.join(root, "product"), { baseInstructions: path.join(root, "base.md"), compactPrompt: path.join(root, "compact.md"), skills })
  const f = await fixture({ enabled: false, start: false, product: { directory: product.directory, expectedDigest: product.digest } })
  const receipt = fs.readFileSync(path.join(f.worker.paths.codexHome, "harness-threads", f.thread + ".json")), manifest = fs.readFileSync(path.join(f.worker.paths.codexHome, "harness-product/manifest.json"))
  const next = new Worker(f.worker.id, { url: "http://127.0.0.1:1", token: "synthetic", modelId: "synthetic" }, { report: async () => { throw Error("not invoked") } } as any); ownedWorkers.push(next); (next as any).rpc = f.rpc
  await next.startTurn(f.thread, "resume")
  const resume = f.requests.find(r => r.method === "thread/resume")!.params
  expect(resume).not.toHaveProperty("dynamicTools"); expect(resume.baseInstructions).toBe("legacy frozen base: write analysis.py\n")
  ;(next as any).active.clear(); (next as any).managedTurnContexts.clear()
  await next.fork(f.thread)
  const fork = f.requests.find(r => r.method === "thread/fork")!.params
  expect(fork).not.toHaveProperty("dynamicTools"); expect(fork.baseInstructions).toBe(resume.baseInstructions)
  await next.createThread(); const starts = f.requests.filter(r => r.method === "thread/start")
  expect(starts.at(-1)!.params.dynamicTools.some((tool: any) => tool.name === "research_report")).toBe(true)
  expect(starts.at(-1)!.params.baseInstructions).toBe(resume.baseInstructions)
  expect(fs.readFileSync(path.join(f.worker.paths.codexHome, "harness-threads", f.thread + ".json"))).toEqual(receipt)
  expect(fs.readFileSync(path.join(f.worker.paths.codexHome, "harness-product/manifest.json"))).toEqual(manifest)
  const base = fs.readFileSync(path.join(H, "config/base-instructions.md"), "utf8"), skill = fs.readFileSync(path.join(H, "skills/research-workflow/SKILL.md"), "utf8")
  expect(base).toContain("research_report"); expect(skill).toContain("research_report")
  for (const text of [base, skill]) for (const name of ["runId", "mainResult", "model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"]) expect(text).toContain(name)
  for (const text of ["entrypoint", "support", "report.md", "analysis.py", "诊断"]) expect(skill).toContain(text)
}, 30_000)

test("真实HTTP worker工厂闭包注入已CAS createResearchReport；C1b observer方法逐字节不变", async () => {
  const source = fs.readFileSync(path.join(H, "apps/gateway/src/http.ts"), "utf8"), file = ts.createSourceFile("http.ts", source, ts.ScriptTarget.ES2022, true)
  let declaration: ts.VariableDeclaration | undefined
  const visit = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && node.name.getText(file) === "worker" && node.initializer && ts.isArrowFunction(node.initializer)) declaration = node; ts.forEachChild(node, visit) }; visit(file)
  expect(declaration).toBeDefined()
  const code = ts.transpileModule(`(function(){ const ${declaration!.getText(file)}; return worker; })()`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  let options: any; const seen: unknown[][] = [], wp = { synthetic: "workspace" }, raw = {}, context = {}, exec = () => {}
  class CapturedWorker { constructor(_id: unknown, _adapter: unknown, value: unknown) { options = value } }
  const pkgCalls: unknown[] = []
  const factory = new Function(
    "workers",
    "WorkspaceWorker",
    "adapterInfo",
    "workspacePaths",
    "createResearchReport",
    "experiment",
    "captureWorkerUpstream",
    "createResearchPackagesHandler",
    "paths",
    `return ${code}`,
  )(
    new Map(),
    CapturedWorker,
    {},
    () => wp,
    (...args: unknown[]) => { seen.push(args); return Promise.resolve("wrapped") },
    undefined,
    () => ({ upstream: { baseURL: "http://127.0.0.1:9/v1", model: "deepseek-chat" }, binding: { provider: "deepseek", model: "deepseek-chat" } }),
    (opts: unknown) => { pkgCalls.push(opts); return { kind: "packages-stub" } },
    { python: "/synthetic/python", harnessRoot: "/synthetic/harness", engine: "/synthetic/engine" },
  )
  const first = factory("workspace"); expect(factory("workspace")).toBe(first); expect(typeof options.report).toBe("function")
  expect(pkgCalls).toEqual([{ pythonBin: "/synthetic/python", harnessRoot: "/synthetic/harness", engineDir: "/synthetic/engine", workspace: wp }])
  expect(await options.report(raw, context, exec)).toBe("wrapped"); expect(seen).toEqual([[wp, raw, context, exec]])
  const worker = fs.readFileSync(path.join(H, "apps/gateway/src/worker.ts"), "utf8"), block = worker.slice(worker.indexOf("  /** 可信验证入口"), worker.indexOf("  /** 在 repro 权限档案"))
  expect(sha(block)).toBe("0fac2f9f7782c04d590986d97c0975d5b742a20d48235fe09e2b7066632209ec")
}, 30_000)
