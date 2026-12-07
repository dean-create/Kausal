import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace } from "../src/workspaces"
import { CONFIRM_LABEL, readLedger } from "../src/ledger"
const prior = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (prior === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = prior })
const fullQuestion = { id: "original-q", header: " 问题头 ", question: " 原问题\n第一行\r\n第二行 ", isOther: true, options: [{ label: " 未知 ", description: " 原始说明 " }], card: { title: "原卡", rows: [{ label: " 原字段 ", value: " 原值\n换行 " }] } }
const plainSpec = { dependent: "y", explanatory: ["x"], controls: [], fixedEffects: [], clusterBy: [], sample: "all", inference: "iid", identification: "association" }
function fixture(knownTurn = true) {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/answer-receipts-"))
  const worker = new WorkspaceWorker(createWorkspace("完整新答案").id, { url: "http://127.0.0.1:1/v1", token: "synthetic" }), threadId = randomUUID(), turnId = "original-turn"
  const writes: any[] = [], calls: string[] = []
  let write: ((id: unknown, body: unknown) => void) | undefined
  const rpc = { request: async (method: string) => { calls.push(method); return {} }, respond(id: unknown, body: unknown) { writes.push({ id, body }); write?.(id, body) } }
  ;(worker as any).rpc = rpc
  if (knownTurn) (worker as any).active.set(threadId, turnId)
  const ask = async (source: Record<string, unknown> = {}) => {
    await (worker as any).onServerRequest({ id: "original-rpc-id", method: "item/tool/requestUserInput", params: { threadId, ...(knownTurn ? { turnId } : {}), itemId: "original-item", callId: "original-call", questions: [structuredClone(fullQuestion)], ...source } })
    return worker.pendingInteractions().at(-1)!.id
  }
  const reply = (id: string, value: unknown) => worker.reply(id, value as any)
  const directory = (id: string) => path.join(worker.paths.root, "answer-receipts", threadId, id)
  return { worker, threadId, turnId, rpc, writes, calls, ask, reply, directory, onWrite(fn: typeof write) { write = fn } }
}
async function service() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/answer-receipts.ts"))).toBe(true)
  return import("../src/answer-receipts")
}
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"))
const request = (answer: string) => ({ kind: "answers", answers: { "original-q": [answer] } })

test("完整问题/options/card与合法长回答原样保存，received先于原RPC回复，dispatch不声称Nativeack", async () => {
  const f = fixture(), id = await f.ask(), raw = " \t首行\r\n" + "长回答😀".repeat(1500) + "\n 尾部  "
  let persistedBeforeWrite = false
  f.onWrite(() => { persistedBeforeWrite = existsSync(path.join(f.directory(id), "received.json")); expect(existsSync(path.join(f.directory(id), "dispatch.json"))).toBe(false) })
  f.reply(id, request(raw))
  expect(persistedBeforeWrite).toBe(true)
  const received = json(path.join(f.directory(id), "received.json")), dispatch = json(path.join(f.directory(id), "dispatch.json"))
  expect(received.interaction.questions).toEqual([fullQuestion]); expect(received.answers).toEqual(request(raw).answers)
  expect(received.source).toMatchObject({ requestId: "original-rpc-id", method: "item/tool/requestUserInput", turnId: f.turnId, itemId: "original-item", callId: "original-call", tool: null })
  expect(received.source.rpcInstanceId).toMatch(/^[0-9a-f-]{36}$/); expect(received.interactionId).toBe(id); expect(received.threadId).toBe(f.threadId)
  expect(dispatch.gateway.confirmedSpecId).toBeNull(); expect(dispatch.gateway.result).toEqual({ answers: { "original-q": { answers: [raw] } } })
  expect(dispatch.rpc).toEqual({ status: "written", nativeAck: "unknown" }); expect(f.writes[0].body.answers["original-q"].answers).toEqual([raw])
  for (const name of ["received.json", "dispatch.json"]) expect(lstatSync(path.join(f.directory(id), name)).mode & 0o777).toBe(0o600)
  for (const dir of [path.dirname(path.dirname(f.directory(id))), path.dirname(f.directory(id)), f.directory(id)]) expect(lstatSync(dir).mode & 0o777).toBe(0o700)
  const bytes = readFileSync(path.join(f.directory(id), "received.json"))
  expect(() => f.reply(id, request("duplicate"))).toThrow(); expect(readFileSync(path.join(f.directory(id), "received.json"))).toEqual(bytes); expect(f.writes).toHaveLength(1)
  const read = (await service()).readAnswerReceipts(f.worker.paths, f.threadId)
  expect(read.records[0].received.answers["original-q"]).toEqual([raw]); expect(read.records[0].outcome).toBe("rpc_write_returned"); expect(read.omitted).toBe(0)
})

test("错误ID/数组/类型/Unicode/大小都先拒，未写receipt或旧answers也未回复RPC", async () => {
  const f = fixture(), id = await f.ask(), sparse = new Array(2)
  const bad = [null, [], { kind: "answers" }, { kind: "answers", answers: null }, { kind: "answers", answers: { unknown: ["no"] } }, { kind: "answers", answers: { "original-q": "string" } }, { kind: "answers", answers: { "original-q": [3] } }, { kind: "answers", answers: { "original-q": sparse } }, { kind: "answers", answers: { "original-q": ["\ud800"] } }, { kind: "answers", answers: { "original-q": ["x".repeat(65536)] } }, { kind: "answers", answers: { "original-q": Array(33).fill("a") } }, { ...request("a"), extra: "unknown" }]
  for (const value of bad) expect(() => f.reply(id, value)).toThrow()
  expect(f.writes).toEqual([]); expect(existsSync(f.directory(id))).toBe(false); expect(existsSync(path.join(f.worker.paths.root, "ledger", f.threadId + ".answers.json"))).toBe(false)
  f.reply(id, { kind: "answers", answers: { "original-q": [] } }); expect(f.writes[0].body.answers["original-q"].answers).toEqual([])
})

test("普通Pending绑定原RPC，替换后拒答且不写任何新/旧RPC或receipt", async () => {
  const f = fixture(), id = await f.ask(), newer: unknown[] = []
  ;(f.worker as any).rpc = { respond(...args: unknown[]) { newer.push(args) } }
  expect(() => f.reply(id, request("late"))).toThrow()
  expect(newer).toEqual([]); expect(f.writes).toEqual([]); expect(existsSync(f.directory(id))).toBe(false)
})

test("取消后的legacy主卡不能再确认、保存receipt或响应，保留失败复现", async () => {
  const f = fixture()
  await (f.worker as any).onDynamicTool({ id: "spec-rpc", method: "item/tool/call", params: { tool: "research_spec", threadId: f.threadId, turnId: f.turnId, arguments: plainSpec } })
  const id = f.worker.pendingInteractions()[0]!.id
  await f.worker.interrupt(f.threadId, f.turnId)
  expect(() => f.reply(id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })).toThrow()
  expect(readLedger(f.worker.paths, f.threadId)).toEqual([]); expect(existsSync(f.directory(id))).toBe(false); expect(f.writes).toEqual([])
})

test("缺原Native turn/item/call证据保null，同一RPC instanceUUID稳定且不伪造turn", async () => {
  const f = fixture(false), first = await f.ask({ itemId: undefined, callId: undefined })
  f.reply(first, request("a"))
  const second = await f.ask({ itemId: undefined, callId: undefined }); f.reply(second, request("b"))
  const a = json(path.join(f.directory(first), "received.json")), b = json(path.join(f.directory(second), "received.json"))
  expect(a.source).toMatchObject({ turnId: null, itemId: null, callId: null }); expect(a.source.rpcInstanceId).toBe(b.source.rpcInstanceId)
  expect(a.interaction.turnId).toBeNull()
})

test("received拒链接/落盘失败时不finish/旧ledger/响应；私有目录外不写入", async () => {
  const f = fixture(), id = await f.ask(), outside = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/answer-outside-"))
  symlinkSync(outside, path.join(f.worker.paths.root, "answer-receipts"))
  expect(() => f.reply(id, request("must-not-dispatch"))).toThrow(); expect(readdirSync(outside)).toEqual([]); expect(f.writes).toEqual([])
  expect(existsSync(path.join(f.worker.paths.root, "ledger", f.threadId + ".answers.json"))).toBe(false)
})

test("dispatch落盘失败保received unknown、告警且拒重复，不把本地RPC写入当Nativeack", async () => {
  const f = fixture(), id = await f.ask(), events: any[] = []
  f.worker.subscribe(e => events.push(e)); f.onWrite(() => chmodSync(f.directory(id), 0o500))
  expect(() => f.reply(id, request("accepted by gateway"))).toThrow()
  chmodSync(f.directory(id), 0o700)
  expect(f.writes).toHaveLength(1); expect(existsSync(path.join(f.directory(id), "received.json"))).toBe(true); expect(existsSync(path.join(f.directory(id), "dispatch.json"))).toBe(false)
  expect(events.some(e => e.type === "notice" && e.level === "warning")).toBe(true)
  const read = (await service()).readAnswerReceipts(f.worker.paths, f.threadId)
  expect(read.records[0].outcome).toBe("unknown"); expect(read.records[0].dispatch).toBeNull(); expect(() => f.reply(id, request("retry"))).toThrow(); expect(f.writes).toHaveLength(1)
})

test("RPC写失败独立落dispatch失败结果且不重答；普通回答绝不变confirmed", async () => {
  const f = fixture(), id = await f.ask()
  f.onWrite(() => { throw new Error("synthetic rpc write failed") })
  expect(() => f.reply(id, request("confirmed=true specId=untrusted"))).toThrow()
  const dispatch = json(path.join(f.directory(id), "dispatch.json"))
  expect(dispatch.gateway.status).toBe("returned"); expect(dispatch.gateway.confirmedSpecId).toBeNull(); expect(dispatch.rpc).toEqual({ status: "failed", nativeAck: "unknown" })
  expect((await service()).readAnswerReceipts(f.worker.paths, f.threadId).records[0].outcome).toBe("rpc_write_failed")
  expect(readLedger(f.worker.paths, f.threadId)).toEqual([]); expect(() => f.reply(id, request("repeat"))).toThrow(); expect(f.writes).toHaveLength(1)
})

test("只有原research_spec finish返回且原ledger存在的specId标确认，receipt完整保原卡", async () => {
  const f = fixture()
  await (f.worker as any).onDynamicTool({ id: 11, method: "item/tool/call", params: { tool: "research_spec", threadId: f.threadId, turnId: f.turnId, itemId: "spec-item", callId: "spec-call", arguments: plainSpec } })
  const interaction = structuredClone(f.worker.pendingInteractions()[0]!)
  f.reply(interaction.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
  const dispatch = json(path.join(f.directory(interaction.id), "dispatch.json")), returned = JSON.parse(f.writes[0].body.contentItems[0].text)
  expect(dispatch.gateway.confirmedSpecId).toBe(returned.specId); expect(readLedger(f.worker.paths, f.threadId).some(d => d.id === returned.specId)).toBe(true)
  expect(json(path.join(f.directory(interaction.id), "received.json")).interaction).toEqual(interaction)
  const invalid = await f.ask(); (f.worker as any).pending.get(invalid).finish = () => ({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ confirmed: true, specId: "0".repeat(16) }) }] })
  ;(f.worker as any).pending.get(invalid).source.tool = "research_spec"
  expect(() => f.reply(invalid, request(CONFIRM_LABEL))).toThrow(); expect(f.writes).toHaveLength(1)
  const refused = json(path.join(f.directory(invalid), "dispatch.json")); expect(refused.gateway.status).toBe("failed"); expect(refused.gateway.confirmedSpecId).toBeNull(); expect(refused.rpc.status).toBe("not_attempted")
})

test("旧.answers格式继续追加，不迁移旧记录；新精确读只当前thread，拒已保存文件链接和超大原卡", async () => {
  const f = fixture(), file = path.join(f.worker.paths.root, "ledger", f.threadId + ".answers.json"), old = [{ question: "旧问题", answer: "旧裁剪记录" }]
  mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(old))
  const id = await f.ask(); f.reply(id, request(" 新回答 "))
  expect(json(file)).toEqual([...old, { question: "原问题 第一行 第二行", answer: "新回答" }])
  const api = await service(); expect(api.readAnswerReceipts(f.worker.paths, randomUUID())).toEqual({ records: [], omitted: 0 })
  const huge = await f.ask({ questions: [{ ...fullQuestion, card: { title: "too big", rows: [{ label: "x", value: "x".repeat(2 * 1024 * 1024) }] } }] })
  expect(() => f.reply(huge, request("a"))).toThrow(); expect(existsSync(f.directory(huge))).toBe(false); expect(f.writes).toHaveLength(1)
})

test("原question ID碰到对象原型名时，缺答仍是空数组，不读取继承属性", async () => {
  const f = fixture(), id = await f.ask({ questions: [{ ...fullQuestion, id: "toString" }] })
  expect(() => f.reply(id, { kind: "answers", answers: {} })).not.toThrow()
  expect(f.writes[0].body.answers.toString).toEqual({ answers: [] })
})

test("64KiB实际JSON边界允许完整回答，多一byte/超过64题/重复题ID均拒绝", async () => {
  const f = fixture(), api = await service(), interaction = { id: randomUUID(), threadId: f.threadId, turnId: f.turnId, kind: "question" as const, questions: [fullQuestion] }
  const exact = "x".repeat(api.MAX_ANSWER_REPLY_BYTES - Buffer.byteLength(JSON.stringify(request(""))))
  expect(Buffer.byteLength(JSON.stringify(request(exact)))).toBe(api.MAX_ANSWER_REPLY_BYTES)
  expect(api.parseAnswerReply(request(exact), interaction).answers["original-q"]).toEqual([exact])
  expect(() => api.parseAnswerReply(request(exact + "x"), interaction)).toThrow()
  expect(() => api.parseAnswerReply(request("a"), { ...interaction, questions: Array.from({ length: 65 }, (_, i) => ({ ...fullQuestion, id: String(i) })) })).toThrow()
  expect(() => api.parseAnswerReply(request("a"), { ...interaction, questions: [fullQuestion, fullQuestion] })).toThrow()
  expect(() => api.parseAnswerReply(JSON.parse('{"kind":"answers","answers":{"__proto__":["untrusted"]}}'), interaction)).toThrow()
  expect(f.writes).toEqual([])
})

test("只读reader真实拒绝文件符号链接/硬链接/宽权限/非canonical重复JSON，绝不读成缺失", async () => {
  const api = await service()
  for (const mode of ["symlink", "hardlink", "permissions", "duplicate-key"] as const) {
    const f = fixture(), id = await f.ask(); f.reply(id, request("saved"))
    const file = path.join(f.directory(id), "received.json"), backup = path.join(f.directory(id), "source.original")
    if (mode === "symlink" || mode === "hardlink") { renameSync(file, backup); if (mode === "symlink") symlinkSync(backup, file); else linkSync(backup, file) }
    else if (mode === "permissions") chmodSync(file, 0o644)
    else writeFileSync(file, readFileSync(file, "utf8").replace('"version":1', '"version":1,"version":1'))
    expect(() => api.readAnswerReceipts(f.worker.paths, f.threadId)).toThrow()
  }
})

test("原Native turn与已捕获actual turn冲突时拒答，不猜转入当前回合", async () => {
  const f = fixture(), id = await f.ask({ turnId: "different-native-turn" })
  expect(() => f.reply(id, request("wrong scope"))).toThrow(); expect(f.writes).toEqual([]); expect(existsSync(f.directory(id))).toBe(false)
})

test("读dispatch期间祖先目录被换为指回原文件的链接，仍拒读取结果", async () => {
  const api = await service(), f = fixture(), id = await f.ask(); f.reply(id, request("source"))
  const directory = f.directory(id), inode = lstatSync(path.join(directory, "dispatch.json")).ino, original = fs.readSync
  let injected = false
  const spy = spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: any[]) => {
    const n = (original as any)(fd, ...args)
    if (!injected && n > 0 && fs.fstatSync(fd).ino === inode) { injected = true; renameSync(directory, directory + ".original"); symlinkSync(directory + ".original", directory) }
    return n
  }) as any)
  try { expect(() => api.readAnswerReceipts(f.worker.paths, f.threadId)).toThrow(); expect(injected).toBe(true) }
  finally { spy.mockRestore() }
})

test("定点reader不依赖128条列表窗口，追加后仍读取旧receipt，缺失只返回null", async () => {
  const api = await service(), f = fixture(), id = await f.ask(); f.reply(id, request("source"))
  expect(typeof api.readAnswerReceipt).toBe("function")
  const original = json(path.join(f.directory(id), "received.json")), oldId = "ffffffff-ffff-ffff-ffff-ffffffffffff"
  api.saveAnswerReceived(f.worker.paths, { ...original.interaction, id: oldId }, original.source, { "original-q": ["old exact source"] })
  for (let i = 0; i < 128; i++) api.saveAnswerReceived(f.worker.paths, { ...original.interaction, id: randomUUID() }, original.source, { "original-q": ["new " + i] })
  const list = api.readAnswerReceipts(f.worker.paths, f.threadId)
  expect(list.records).toHaveLength(128); expect(list.omitted).toBe(2); expect(list.records.some(r => r.received.interactionId === oldId)).toBe(false)
  expect(api.readAnswerReceipt(f.worker.paths, f.threadId, oldId)?.received.answers["original-q"]).toEqual(["old exact source"])
  expect(api.readAnswerReceipt(f.worker.paths, f.threadId, randomUUID())).toBeNull()
})

test("Native原questions保isSecret/原null选项/extra字段，独立于共享UI投影", async () => {
  const f = fixture(), original = [{ ...fullQuestion, isSecret: true, options: null, originalExtra: { observed: " 原字段 " } }], id = await f.ask({ questions: original })
  f.reply(id, request(" 原答案 "))
  const received = json(path.join(f.directory(id), "received.json"))
  expect(received.nativeQuestions).toEqual(original); expect(received.interaction.questions[0].options).toEqual([])
})

test("畸形requestUserInput（缺description/缺header/重复id/含NUL）归一化后可正常提交不死锁，全空列表直接拒收", async () => {
  const { normalizeUserInputQuestions } = await import("../src/worker")
  const malformed = [
    { id: "dose", header: undefined, question: "请选择连续处理强度\0", isOther: false, options: [{ label: "使用 x1" }, { label: "", description: "空项应丢弃" }] },
    { id: "dose", question: "第二题重复id", isOther: false, options: [] },
  ]
  const normalized = normalizeUserInputQuestions(malformed)
  expect(normalized).toHaveLength(2)
  expect(normalized[0]).toMatchObject({ id: "dose", header: "问题 1", question: "请选择连续处理强度", isOther: false, options: [{ label: "使用 x1", description: "" }] })
  expect(normalized[1]!.id).not.toBe("dose")
  expect(normalized[1]!.isOther).toBe(true)
  expect(normalizeUserInputQuestions([])).toEqual([])
  expect(normalizeUserInputQuestions([null, 123, "bad"])).toEqual([])

  const f = fixture()
  const id = await f.ask({ questions: malformed })
  const pendingQ = f.worker.pendingInteractions().find((p) => p.id === id)
  expect(pendingQ?.kind).toBe("question")
  if (pendingQ?.kind !== "question") throw new Error("expected question")
  const ans = Object.fromEntries(pendingQ.questions.map((q, idx) => [q.id, [idx === 0 ? "使用 x1" : "自定义"]]))
  f.reply(id, { kind: "answers", answers: ans })
  const received = json(path.join(f.directory(id), "received.json"))
  expect(received.answers[pendingQ.questions[0]!.id]).toEqual(["使用 x1"])
  expect(received.answers[pendingQ.questions[1]!.id]).toEqual(["自定义"])
  expect(f.worker.pendingInteractions().some((p) => p.id === id)).toBe(false)
})

test("标准模式非联网命令支持 scope=session 本次研究不再询问；联网命令与其他线程仍强制审批，非法 scope 拒绝", async () => {
  const f = fixture()
  const { saveDefaultApprovalPolicy } = await import("../src/approval-policy")
  saveDefaultApprovalPolicy("ask")
  const { bindThreadProfile } = await import("../src/thread-profiles")
  const otherTid = randomUUID()
  bindThreadProfile(f.worker.paths, f.threadId, "free")
  bindThreadProfile(f.worker.paths, otherTid, "free")

  // 第 1 次非联网命令弹窗 -> 选择 scope="session"
  const req1 = { id: 101, method: "item/commandExecution/requestApproval", params: { threadId: f.threadId, turnId: f.turnId, command: "python a.py" } }
  await (f.worker as any).onServerRequest(req1)
  const p1 = f.worker.pendingInteractions().find((p) => p.kind === "command")
  expect(p1).toBeDefined()
  expect(() => f.worker.reply(p1!.id, { kind: "decision", approve: true, scope: "always" as any })).toThrow("审批范围无效")
  f.worker.reply(p1!.id, { kind: "decision", approve: true, scope: "session" })
  expect(f.worker.pendingInteractions().length).toBe(0)

  // 同线程第 2 次非联网命令自动放行，不再入 pending
  const req2 = { id: 102, method: "item/commandExecution/requestApproval", params: { threadId: f.threadId, turnId: f.turnId, command: "python b.py" } }
  await (f.worker as any).onServerRequest(req2)
  expect(f.worker.pendingInteractions().length).toBe(0)

  // 同线程联网命令仍强制弹窗审批
  const reqNet = { id: 103, method: "item/commandExecution/requestApproval", params: { threadId: f.threadId, turnId: f.turnId, command: "curl https://example.com", networkApprovalContext: { host: "example.com" } } }
  await (f.worker as any).onServerRequest(reqNet)
  expect(f.worker.pendingInteractions().some((p) => p.kind === "command" && p.network === true)).toBe(true)

  // 其他线程的非联网命令仍强制弹窗审批
  const reqOther = { id: 104, method: "item/commandExecution/requestApproval", params: { threadId: otherTid, turnId: randomUUID(), command: "python c.py" } }
  await (f.worker as any).onServerRequest(reqOther)
  expect(f.worker.pendingInteractions().some((p) => p.kind === "command" && p.threadId === otherTid)).toBe(true)

  // 验证 codex-home.ts 生成的 research 与 repro 权限档案均显式包含 cacheRoot 可写权限
  const { renderConfig } = await import("../src/codex-home")
  const toml = renderConfig(f.worker.paths, "http://127.0.0.1:18999/v1")
  const writeLines = toml.split("\n").filter((l) => l.includes("killstata-cache-") && l.includes('= "write"'))
  expect(writeLines.length).toBeGreaterThanOrEqual(2)
})
