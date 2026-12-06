// 线程实际参数与私有绑定；均为合成目录/RPC，真实假上游另在专属集成例中观察。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
import { conventionsFile, globalConventionsFile, saveConventions, saveGlobalConventions } from "../src/conventions"
import * as receipts from "../src/instruction-snapshots"
import { readLedger } from "../src/ledger"

const ROOT = path.resolve(import.meta.dir, "../../.."), adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic-instructions" }
let savedData: string | undefined
beforeEach(() => { savedData = process.env.KILLSTATA_DATA_DIR; process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(ROOT, ".cache/thread-instructions-")) })
afterEach(() => { mock.restore(); if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = savedData })
function fake(worker: WorkspaceWorker, id = randomUUID()) {
  const calls: { method: string; params: any }[] = []
  ;(worker as any).rpc = { async request(method: string, params: any) { calls.push({ method, params }); return method === "turn/start" ? { turn: { id: randomUUID() } } : { thread: { id, turns: [] } } } }
  return { calls, id }
}
function currentWorkspace() {
  const id = createWorkspace("instruction fixture").id, w = workspacePaths(id)
  if (!receipts.readWorkspaceInstructions(w)) receipts.captureWorkspaceInstructions(w, { developerBase: "synthetic captured developer", conventionsBefore: "[", conventionsAfter: "]" })
  return { id, w }
}

test("createThread绑定私有receipt，约定按轮动态注入，已loaded线程不重写receipt", async () => {
  const id = createWorkspace("freeze before await").id, w = workspacePaths(id), worker = new WorkspaceWorker(id, adapter), rpc = fake(worker)
  saveGlobalConventions(" \nRAW-CONVENTIONS-A\r\n ")
  let release!: () => void
  worker.ensure = () => new Promise<void>(resolve => { release = resolve })
  const creating = worker.createThread(); saveGlobalConventions("RAW-CONVENTIONS-B"); release(); const thread = await creating
  const record = receipts.readThreadInstructions(w, thread)!
  expect(record.developerInstructions).toBe(rpc.calls[0]?.params.developerInstructions)
  const before = readFileSync(path.join(w.codexHome, "harness-threads", thread + ".json")); worker.ensure = async () => {}
  await worker.startTurn(thread, "next")
  const turnCall = rpc.calls.find(c => c.method === "turn/start")!
  expect(turnCall.params.collaborationMode?.settings?.developer_instructions).toContain("RAW-CONVENTIONS-B")
  expect(rpc.calls.some(c => c.method === "thread/resume")).toBe(false)
  expect(readFileSync(path.join(w.codexHome, "harness-threads", thread + ".json"))).toEqual(before)
  // 坏全局约定在 startTurn RPC 前拒绝
  writeFileSync(globalConventionsFile(), Buffer.from([0xff]))
  const callsBeforeBad = rpc.calls.length
  await expect(worker.startTurn(thread, "bad")).rejects.toBeInstanceOf(Error)
  expect(rpc.calls.length).toBe(callsBeforeBad)
})

test("约定坏UTF8或超限在RPC前拒绝，不能静默变空；空值正常绑定空hash", async () => {
  for (const raw of [Buffer.from([0xff]), Buffer.alloc(8193, 0x61)]) {
    const id = createWorkspace("bad convention").id, w = workspacePaths(id), worker = new WorkspaceWorker(id, adapter), rpc = fake(worker)
    writeFileSync(conventionsFile(w), raw)
    await expect(worker.createThread()).rejects.toBeInstanceOf(Error)
    expect(rpc.calls).toEqual([]); expect(readFileSync(conventionsFile(w))).toEqual(raw)
  }
  const id = createWorkspace("empty convention").id, w = workspacePaths(id), worker = new WorkspaceWorker(id, adapter), rpc = fake(worker)
  const thread = await worker.createThread(), record = receipts.readThreadInstructions(w, thread)!
  expect(record.conventionsText).toBe(""); expect(record.conventionsSHA256).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  expect(record.developerInstructions).not.toContain("## 研究约定"); expect(rpc.calls[0]?.params.developerInstructions).toBe(record.developerInstructions)
})

test("当前context有记录而thread缺receipt时，当前及重建Worker都不resume/fork/发turn", async () => {
  const { id, w } = currentWorkspace(), thread = randomUUID()
  for (const worker of [new WorkspaceWorker(id, adapter), new WorkspaceWorker(id, adapter)]) {
    const rpc = fake(worker)
    await expect(worker.startTurn(thread, "orphan must not run")).rejects.toBeInstanceOf(Error)
    await expect(worker.fork(thread)).rejects.toBeInstanceOf(Error)
    expect(rpc.calls.filter(c => /^(thread\/(resume|fork)|turn\/start)$/.test(c.method))).toEqual([])
    expect(worker.activeTurns()).toEqual([])
  }
  expect(receipts.readThreadInstructions(w, thread)).toBeNull()
})

test("bind写失败不loaded/注册fresh，孤儿跨Worker仍不发turn；坏或错workspace收据也拒绝", async () => {
  const { id, w } = currentWorkspace(), worker = new WorkspaceWorker(id, adapter), rpc = fake(worker), failure = Error("synthetic private write failure")
  const bind = spyOn(receipts, "bindThreadInstructions").mockImplementation(() => { throw failure })
  await expect(worker.createThread()).rejects.toBe(failure)
  expect((worker as any).loaded.has(rpc.id)).toBe(false); expect(worker.usageSnapshots()).toEqual([])
  bind.mockRestore()
  for (const candidate of [worker, new WorkspaceWorker(id, adapter)]) {
    const r = fake(candidate); await expect(candidate.startTurn(rpc.id, "no orphan turn")).rejects.toBeInstanceOf(Error)
    expect(r.calls.some(c => c.method === "turn/start")).toBe(false)
  }
  const good = fake(worker).id; await worker.createThread()
  const file = path.join(w.codexHome, "harness-threads", good + ".json"), raw = readFileSync(file)
  writeFileSync(file, '{"schema":"broken"}', { mode: 0o600 })
  const restored = new WorkspaceWorker(id, adapter), restoredRpc = fake(restored)
  await expect(restored.startTurn(good, "bad record")).rejects.toBeInstanceOf(Error); expect(restoredRpc.calls).toEqual([])
  writeFileSync(file, raw)
  const other = currentWorkspace(), foreign = path.join(other.w.codexHome, "harness-threads"); mkdirSync(foreign); writeFileSync(path.join(foreign, good + ".json"), raw, { mode: 0o600 })
  const wrong = new WorkspaceWorker(other.id, adapter), wrongRpc = fake(wrong)
  await expect(wrong.startTurn(good, "foreign record")).rejects.toBeInstanceOf(Error); expect(wrongRpc.calls).toEqual([])
})

test("legacy缺context和receipt只给原通用参数，不借当前约定base补签", async () => {
  const id = randomUUID(), w = workspacePaths(id), thread = randomUUID()
  for (const p of [w.inputs, w.outputs, w.repro, path.join(w.codexHome, "home")]) mkdirSync(p, { recursive: true })
  writeFileSync(path.join(w.root, "workspace.json"), JSON.stringify({ id, name: "legacy", createdAt: 0 })); saveConventions(w, "LIVE-MUST-NOT-BE-INJECTED")
  const worker = new WorkspaceWorker(id, adapter), rpc = fake(worker)
  const turn = await worker.startTurn(thread, "legacy continue")
  ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "completed" } } })
  const resumed = rpc.calls.find(c => c.method === "thread/resume")!
  expect(resumed.params).not.toHaveProperty("baseInstructions"); expect(resumed.params).not.toHaveProperty("developerInstructions")
  await worker.fork(thread)
  const forked = rpc.calls.find(c => c.method === "thread/fork")!
  expect(forked.params).not.toHaveProperty("baseInstructions"); expect(forked.params).not.toHaveProperty("developerInstructions")
  expect(existsSync(path.join(w.codexHome, "harness-context.json"))).toBe(false); expect(existsSync(path.join(w.codexHome, "harness-threads"))).toBe(false)
})


test("决定引文只按该线程原约定A核对，live B和legacy未知不升级；用户原话仍有效", async () => {
  const { id, w } = currentWorkspace(), thread = randomUUID(), worker = new WorkspaceWorker(id, adapter)
  fake(worker); const A = "CONVENTION-QUOTE-A-BOUND", B = "CONVENTION-QUOTE-B-LIVE", U = "EXPLICIT-USER-QUOTE-C"
  receipts.bindThreadInstructions(w, thread, { productDigest: null, contextDigest: receipts.readWorkspaceInstructions(w)!.contextDigest, conventionsText: A, baseInstructions: "base", developerInstructions: "developer A" })
  saveConventions(w, B)
  worker.readThread = async () => ({ turns: [{ items: [{ type: "userMessage", content: [{ text: U }] }] }] })
  const write = (workspace: ReturnType<typeof workspacePaths>) => {
    mkdirSync(path.join(workspace.outputs, "ledger"), { recursive: true })
    writeFileSync(path.join(workspace.outputs, "ledger/decisions.jsonl"), [A, B, U].map((user_quote, n) => JSON.stringify({ kind: "sample_filter", content: "synthetic decision " + n, basis: "fixed oracle", user_quote })).join("\n") + "\n")
  }
  write(w); await worker.syncLedger(thread)
  const decisions = readLedger(w, thread)
  expect(decisions.map(d => [d.claimed?.quote, d.decidedBy, d.claimed?.verified])).toEqual([[A, "convention", true], [B, "model_default", false], [U, "user", true]])
  const legacyId = randomUUID(), legacy = workspacePaths(legacyId), legacyThread = randomUUID()
  for (const p of [legacy.inputs, legacy.outputs, legacy.repro, path.join(legacy.codexHome, "home")]) mkdirSync(p, { recursive: true })
  saveConventions(legacy, B); write(legacy)
  const old = new WorkspaceWorker(legacyId, adapter); fake(old); await old.syncLedger(legacyThread)
  expect(readLedger(legacy, legacyThread).every(d => d.decidedBy === "model_default")).toBe(true)
})
