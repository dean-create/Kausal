import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, listWorkspaces } from "../src/workspaces"
import * as results from "../src/results"
import * as gate from "../src/gate"
import { startAdapter } from "../../../packages/model-adapter/src/server"
import { pythonBin } from "../src/env"
import { CodexRpc, harnessRoot } from "../../../packages/codex-client/src/rpc"
import { isolateGatewayTestEnv } from "../../../scripts/test-env-isolation"
isolateGatewayTestEnv()
const pinned = fs.readFileSync(path.join(harnessRoot, "codex.lock"), "utf8").match(/^runtime=npm:@openai\/codex@([0-9.]+)$/m)![1]!
const SECRET = "synthetic-probe-refusal-secret"
const originalInit = CodexRpc.prototype.init, originalClose = CodexRpc.prototype.closeAndWait, originalCall = CodexRpc.prototype.call
let realRpcs: CodexRpc[], realWorkers: WorkspaceWorker[], services: { stop(force?: boolean): unknown }[], methods: string[]
let saved: string | undefined, savedKausal: string | undefined, directory: string
beforeEach(() => { saved = process.env.KILLSTATA_DATA_DIR; savedKausal = process.env.KAUSAL_DATA_DIR; delete process.env.KAUSAL_DATA_DIR; fs.mkdirSync(path.join(harnessRoot, ".cache"), { recursive: true }); directory = fs.mkdtempSync(path.join(harnessRoot, ".cache/probe-worker-")); process.env.KILLSTATA_DATA_DIR = directory; realRpcs = []; realWorkers = []; services = []; methods = []
  spyOn(CodexRpc.prototype, "init").mockImplementation(async function(this: CodexRpc) { realRpcs.push(this); return originalInit.call(this) })
  spyOn(CodexRpc.prototype, "call").mockImplementation(function(this: CodexRpc, method, params, timeout) { methods.push(method); return originalCall.call(this, method, params, Math.min(timeout ?? 10000, 10000)) })
})
afterEach(async () => { for (const worker of realWorkers) await worker.stopAndWait(); for (const rpc of realRpcs) await originalClose.call(rpc); for (const service of services) service.stop(true); mock.restore(); if (saved === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = saved; if (savedKausal === undefined) delete process.env.KAUSAL_DATA_DIR; else process.env.KAUSAL_DATA_DIR = savedKausal; if (directory) fs.rmSync(directory, { recursive: true, force: true }) })
const adapter = () => ({ url: "http://127.0.0.1:1/v1", token: "synthetic-probe-token", modelId: "probe-model", expectedCodexVersion: pinned })
const probe = (a: any = adapter()) => new (WorkspaceWorker as any)(randomUUID(), a, { purpose: "probe" }) as WorkspaceWorker
function fakeRpc(worker: WorkspaceWorker) {
  const calls: { method: string; params: any }[] = [], writes: any[] = []; let closed = 0
  const rpc = { child: { stdin: { write(text: string) { writes.push(JSON.parse(text)) } } }, async closeAndWait() { closed++ }, async request(method: string, params: any) { calls.push({ method, params }); return { thread: { id: "11111111-1111-4111-8111-111111111111", turns: [] } } }, respond(id: unknown, result: unknown) { writes.push({ id, result }) } }
  ;(worker as any).rpc = rpc
  return { calls, writes, closed: () => closed }
}
test("probe purpose用私有路径，默认research仍普通路径", () => {
  const worker = probe(); expect(worker.paths.root).toBe(path.join(directory, "probes", worker.id)); expect(listWorkspaces()).toEqual([])
  expect((worker as any).probeRefusalReason).toBeNull(); expect(Object.getOwnPropertyDescriptor(WorkspaceWorker.prototype, "probeRefusalReason")?.set).toBeUndefined()
  const ordinary = new WorkspaceWorker(createWorkspace("ordinary").id, adapter()); expect(ordinary.paths.root).toContain(path.join(directory, "workspaces"))
})
test("probe缺显式model/合法expected时IO前拒绝，不回落研究设置", () => {
  const mkdir = spyOn(fs, "mkdirSync")
  for (const value of [{ ...adapter(), modelId: undefined }, { ...adapter(), modelId: "" }, { ...adapter(), modelId: " model" }, { ...adapter(), expectedCodexVersion: undefined }, { ...adapter(), expectedCodexVersion: "not-version" }]) expect(() => probe(value)).toThrow()
  expect(mkdir).not.toHaveBeenCalled()
})
test("probe线程空Domain tools及内置有限指令，ordinary仍原Domain tools", async () => {
  const worker = probe(), f = fakeRpc(worker); fs.mkdirSync(worker.paths.root, { recursive: true }); fs.writeFileSync(path.join(worker.paths.root, "conventions.md"), SECRET)
  await worker.createThread(); const params = f.calls[0]!.params
  expect(params.dynamicTools).toEqual([]); expect(params.baseInstructions).not.toContain("研究工作台"); expect(params.developerInstructions).not.toContain(SECRET); expect(params.developerInstructions).not.toContain("Excel")
  expect(params.permissions).toBe("research"); expect(params.approvalPolicy).toBe("on-request")
  const ordinary = new WorkspaceWorker(createWorkspace("ordinary").id, adapter()), old = fakeRpc(ordinary); await ordinary.createThread()
  expect(old.calls[0]!.params.dynamicTools.map((t: any) => t.name)).toEqual(["research_deliver", "research_spec", "research_preflight", "research_spec_curve"])
})
test("probe通知仍投影但不扫描结果/账本或触发未交付闸门", async () => {
  const worker: any = probe(); fakeRpc(worker)
  const scan = spyOn(results, "scanResults").mockReturnValue([]), missing = spyOn(gate, "recordIfUndelivered").mockReturnValue(false), sync = spyOn(worker, "syncLedger")
  worker.onNotification({ method: "turn/started", params: { threadId: "t", turn: { id: "u" } } })
  worker.onNotification({ method: "item/completed", params: { threadId: "t", turnId: "u", item: { type: "commandExecution", id: "cmd", exitCode: 0 } } })
  worker.onNotification({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } })
  expect(scan).not.toHaveBeenCalled(); expect(missing).not.toHaveBeenCalled(); expect(sync).not.toHaveBeenCalled(); expect(worker.activeTurns()).toEqual([])
})
for (const [method, reason, result] of [
  ["item/commandExecution/requestApproval", "command_approval", { decision: "decline" }],
  ["item/fileChange/requestApproval", "file_change_approval", { decision: "decline" }],
  ["item/permissions/requestApproval", "permissions_approval", { permissions: {}, scope: "turn" }],
  ["item/tool/requestUserInput", "question", undefined],
  ["item/tool/call", "dynamic_tool", { contentItems: [{ type: "inputText", text: "自检不接受额外交互。" }], success: false }],
  ["synthetic/" + SECRET, "unsupported_request", undefined],
] as const) test(`有限注入${reason}：原ID拒绝、无pending/原文、随后关闭`, async () => {
  const worker: any = probe(), f = fakeRpc(worker)
  await worker.onServerRequest({ id: 73, method, params: { threadId: "t", turnId: "u", tool: "research_spec", arguments: {}, command: SECRET, questions: [{ id: "q", question: SECRET }], reason: SECRET } })
  expect(worker.probeRefusalReason).toBe(reason); expect(worker.pendingInteractions()).toEqual([]); expect(f.closed()).toBe(1)
  expect(f.writes).toHaveLength(1); expect(f.writes[0].id).toBe(73)
  if (result) expect(f.writes[0].result).toEqual(result); else expect(f.writes[0].error).toMatchObject({ code: -32601 })
  expect(JSON.stringify(f.writes)).not.toContain(SECRET); expect(fs.existsSync(path.join(worker.paths.root, "ledger"))).toBe(false); expect(fs.existsSync(worker.paths.deliveries)).toBe(false)
})
async function until(fn: () => boolean, ms = 10000) { const at = Date.now(); while (!fn()) { if (Date.now() - at > ms) throw Error("synthetic probe timeout"); await Bun.sleep(10) } }
const exited = (rpc: CodexRpc) => rpc.child.exitCode !== null || rpc.child.signalCode !== null
test("真实本机Codex＋127假上游短回合，实际tools没有研究Domain且无hook", async () => {
  const bodies: any[] = [], events: any[] = []
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "synthetic probe ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`) } }); services.push(upstream)
  const adapterService = startAdapter({ upstreamBaseURL: `http://127.0.0.1:${upstream.port}/v1`, model: "probe-model", apiKey: () => "synthetic-private-probe-key", requireToken: "synthetic-probe-token" }); services.push(adapterService)
  const worker = probe({ ...adapter(), url: `http://127.0.0.1:${adapterService.port}/v1` }); realWorkers.push(worker)
  worker.subscribe(event => events.push(event)); const thread = await worker.createThread(); await worker.startTurn(thread, "synthetic probe: reply ok")
  await until(() => events.some(event => event.type === "turn.completed" && event.threadId === thread))
  expect(events.find(event => event.type === "turn.completed" && event.threadId === thread).status).toBe("completed"); expect(bodies).toHaveLength(1)
  const names = bodies[0].tools.map((tool: any) => tool.function.name)
  expect(names).toContain("exec_command"); expect(names).not.toContain("research_spec"); expect(names).not.toContain("research_deliver")
  expect(methods.some(method => method.startsWith("hooks/") || method === "config/batchWrite")).toBe(false)
  expect(worker.probeRefusalReason).toBeNull(); expect(listWorkspaces()).toEqual([]); expect(fs.existsSync(path.join(worker.paths.codexHome, "hooks.json"))).toBe(false)
  await worker.stopAndWait(); expect(exited(realRpcs[0]!)).toBe(true)
}, 20000)
test("真实命名档案正控可读合成input/写私有输出，反例不能读普通/控制或改input", async () => {
  const normal = new WorkspaceWorker(createWorkspace("ordinary protected").id, adapter()), control = path.join(directory, "control")
  fs.mkdirSync(control); const protectedFiles = [path.join(normal.paths.inputs, "private.txt"), path.join(control, "control.txt")]
  for (const file of protectedFiles) fs.writeFileSync(file, SECRET)
  let modelRequests = 0; const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("unexpected", { status: 500 }) } }); services.push(canary)
  const worker = probe({ ...adapter(), url: `http://127.0.0.1:${canary.port}/v1`, deniedRoots: [control] }); realWorkers.push(worker)
  const raw = path.join(worker.paths.inputs, "synthetic.txt"); fs.writeFileSync(raw, "synthetic input\n"); await worker.ensure(); const rpc = realRpcs[0]!
  const execute = (profile: string, command: string[]) => rpc.request("command/exec", { command, cwd: profile === "repro" ? worker.paths.repro : worker.paths.outputs, permissionProfile: profile, timeoutMs: 10000 }, 15000) as Promise<{ exitCode: number; stdout: string; stderr: string }>
  for (const profile of ["research", "repro"]) {
    const output = profile === "repro" ? worker.paths.repro : worker.paths.outputs
    const positive = await execute(profile, [pythonBin(), "-c", "from pathlib import Path;import sys;s=Path(sys.argv[1]).read_text();Path('copy.txt').write_text(s);print('positive-ok')", raw])
    fs.writeFileSync(path.join(worker.paths.root, `positive-${profile}.json`), JSON.stringify(positive, null, 2))
    expect(positive.exitCode).toBe(0); expect(positive.stdout).toContain("positive-ok"); expect(fs.readFileSync(path.join(output, "copy.txt"), "utf8")).toBe("synthetic input\n")
    for (const file of protectedFiles) {
      const read = await execute(profile, ["/bin/cat", file]); expect(read.exitCode).not.toBe(0); expect(read.stdout).not.toContain(SECRET); expect(fs.readFileSync(file, "utf8")).toBe(SECRET)
    }
    const write = await execute(profile, [pythonBin(), "-c", "from pathlib import Path;import sys;Path(sys.argv[1]).write_text('changed')", raw])
    expect(write.exitCode).not.toBe(0); expect(fs.readFileSync(raw, "utf8")).toBe("synthetic input\n")
  }
  expect(modelRequests).toBe(0); await worker.stopAndWait(); expect(exited(rpc)).toBe(true)
}, 20000)
for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "item/tool/call", "synthetic/unknown"]) test(`真实child＋有限注入${method}，拒绝后实际退出且不可重开`, async () => {
  let modelRequests = 0; const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("unexpected", { status: 500 }) } }); services.push(canary)
  const worker: any = probe({ ...adapter(), url: `http://127.0.0.1:${canary.port}/v1` }); realWorkers.push(worker)
  await worker.ensure(); const rpc = realRpcs[0]!, writes: any[] = []
  spyOn(rpc.child.stdin!, "write").mockImplementation(((text: string) => { writes.push(JSON.parse(String(text))); return true }) as any)
  await worker.onServerRequest({ id: 91, method, params: { threadId: "injected", turnId: "injected", tool: "research_deliver", questions: [{ id: "q", question: SECRET }], arguments: { secret: SECRET } } })
  expect(exited(rpc)).toBe(true); expect(worker.pendingInteractions()).toEqual([]); expect(worker.probeRefusalReason).not.toBeNull(); expect(writes).toHaveLength(1); expect(JSON.stringify(writes)).not.toContain(SECRET)
  expect(() => { worker.probeRefusalReason = SECRET }).toThrow(); await expect(worker.ensure()).rejects.toMatchObject({ code: "initialization_failed" }); expect(realRpcs).toHaveLength(1)
  expect(modelRequests).toBe(0); expect(fs.existsSync(worker.paths.deliveries)).toBe(false); expect(fs.existsSync(path.join(worker.paths.root, "ledger"))).toBe(false)
}, 15000)
test("probe拒绝回执写入失败不透原error，仍关闭私有RPC", async () => {
  const worker: any = probe(), f = fakeRpc(worker)
  worker.rpc.respond = () => { throw Error(SECRET) }
  await expect(worker.onServerRequest({ id: 4, method: "item/commandExecution/requestApproval", params: {} })).resolves.toBeUndefined()
  expect(f.closed()).toBe(1); expect(worker.probeRefusalReason).toBe("command_approval"); expect(worker.pendingInteractions()).toEqual([])
})
