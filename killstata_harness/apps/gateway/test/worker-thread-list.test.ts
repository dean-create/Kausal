// 合成RPC保留固定Native已实测字段；不制造用户消息，不启动模型。
import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { bindThreadInstructions, readThreadInstructions } from "../src/instruction-snapshots"
import { paths } from "../src/config"

const originalData = process.env.KILLSTATA_DATA_DIR
const fixtures = path.join(paths.harnessRoot, ".cache/s09-empty-thread-catalog-20261115/fixtures")
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic-list" }
type Call = { method: string; params: any }
type Handler = (method: string, params: any) => unknown | Promise<unknown>
function connect(worker: WorkspaceWorker, handler: Handler) {
  const calls: Call[] = []
  const rpc = { async request(method: string, params: any) { calls.push({ method, params }); return await handler(method, params) } }
  ;(worker as any).rpc = rpc
  return { calls, rpc }
}
function fixture() {
  mkdirSync(fixtures, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(fixtures, "worker-thread-list-"))
  const id = createWorkspace("thread list fixture").id, w = workspacePaths(id), threadId = randomUUID()
  const worker = new WorkspaceWorker(id, adapter)
  const metadata = (thread = threadId, archived = false) => ({
    id: thread, environments: null, extra: null, sessionId: thread, forkedFromId: null, parentThreadId: null,
    preview: "", ephemeral: false, section: null, sectionEnteredAt: null, projectId: null, historyMode: "legacy",
    modelProvider: "adapter", model: null, reasoningEffort: null, createdAt: 100, updatedAt: 123, recencyAt: 123,
    status: { type: "notLoaded" }, path: path.join(w.codexHome, archived ? "archived_sessions" : "sessions/2026/11/15", `rollout-2026-11-15T10-00-00-${thread}.jsonl`),
    cwd: w.outputs, cliVersion: "0.166.0", originator: "killstata", source: "vscode", canAcceptDirectInput: null,
    threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: "Original empty branch", daybreakEnabled: null, turns: [],
  })
  const bind = (thread = threadId, parentThreadId: string | null = null) => bindThreadInstructions(w, thread, { productDigest: null, contextDigest: null, conventionsText: "", baseInstructions: "captured base", developerInstructions: "captured developer", parentThreadId })
  return { id, w, worker, threadId, metadata, bind, file: path.join(w.codexHome, "harness-threads", threadId + ".json") }
}

test("cold worker lists the original empty created thread by its genuine instruction receipt without resume or a turn", async () => {
  const f = fixture()
  connect(f.worker, method => { expect(method === "thread/start" || method === "thread/name/set").toBe(true); return { thread: f.metadata() } })
  expect(await f.worker.createThread()).toBe(f.threadId)
  await f.worker.renameThread(f.threadId, "Original empty branch")
  const receipt = readFileSync(f.file), cold = new WorkspaceWorker(f.id, adapter)
  const rpc = connect(cold, method => method === "thread/list" ? { data: [], nextCursor: null } : { thread: f.metadata() })
  expect(await cold.listThreads()).toEqual([{ id: f.threadId, title: "Original empty branch", updatedAt: 123000 }])
  expect(rpc.calls).toEqual([{ method: "thread/list", params: { limit: 100, sortKey: "updated_at", archived: false } }, { method: "thread/read", params: { threadId: f.threadId, includeTurns: false } }])
  expect(readFileSync(f.file)).toEqual(receipt); expect(cold.activeTurns()).toEqual([])
})

test("archived empty forks are never restored to the active list using a nonexistent archived metadata field", async () => {
  const f = fixture(), parent = randomUUID(); f.bind(f.threadId, parent)
  writeFileSync(path.join(f.w.root, "thread-forks.json"), JSON.stringify({ [f.threadId]: parent }))
  const rpc = connect(f.worker, method => method === "thread/list" ? { data: [] } : { thread: f.metadata(f.threadId, true) })
  expect(f.metadata()).not.toHaveProperty("archived")
  expect(await f.worker.listThreads()).toEqual([])
  expect(rpc.calls.map(c => c.method)).toEqual(["thread/list", "thread/read"])
  rpc.calls.length = 0
  connect(f.worker, method => { expect(method).toBe("thread/list"); return { data: [f.metadata(f.threadId, true)] } })
  expect(await f.worker.listThreads(true)).toEqual([{ id: f.threadId, title: "Original empty branch", updatedAt: 123000, forkedFrom: parent }])
})

test("unarchive and a second cold worker restore the same receipt ID; Core listed rows retain their fields and deduplicate", async () => {
  const f = fixture(), existingId = randomUUID(), parent = randomUUID(); f.bind()
  writeFileSync(path.join(f.w.root, "thread-forks.json"), JSON.stringify({ [existingId]: parent }))
  let archived = true
  const handler: Handler = method => method === "thread/list" ? { data: [{ ...f.metadata(existingId), name: "Existing original", updatedAt: 200 }] } : { thread: f.metadata(f.threadId, archived) }
  connect(f.worker, handler)
  expect((await f.worker.listThreads()).map(t => t.id)).toEqual([existingId])
  archived = false
  const cold = new WorkspaceWorker(f.id, adapter); connect(cold, handler)
  expect(await cold.listThreads()).toEqual([{ id: existingId, title: "Existing original", updatedAt: 200000, forkedFrom: parent }, { id: f.threadId, title: "Original empty branch", updatedAt: 123000 }])
  const listed = connect(cold, (method, params) => {
    if (method === "thread/list") return { data: [{ ...f.metadata(), name: null, preview: "Original preview" }] }
    expect(params.threadId).toBe(existingId); throw Error(`thread/read: thread not loaded: ${existingId}`)
  })
  expect(await cold.listThreads()).toEqual([{ id: f.threadId, title: "Original preview", updatedAt: 123000 }])
  expect(listed.calls.filter(c => c.method === "thread/read").map(c => c.params.threadId)).toEqual([existingId])
})

test("only direct receipt filenames identify threads; parent IDs and nested source copies cannot create list candidates", async () => {
  const f = fixture(), parent = randomUUID(), nested = randomUUID(); f.bind(f.threadId, parent)
  mkdirSync(path.join(f.w.codexHome, "harness-threads", "copied-parent"))
  writeFileSync(path.join(f.w.codexHome, "harness-threads", "copied-parent", parent + ".json"), readFileSync(f.file))
  writeFileSync(path.join(f.w.codexHome, "harness-threads", "invalid-id.json"), readFileSync(f.file))
  writeFileSync(path.join(f.w.outputs, "research-branch.json"), JSON.stringify({ source: { threadId: nested, parentThreadId: parent } }))
  const rpc = connect(f.worker, method => method === "thread/list" ? { data: [] } : { thread: f.metadata() })
  expect((await f.worker.listThreads()).map(t => t.id)).toEqual([f.threadId])
  expect(rpc.calls.filter(c => c.method === "thread/read").map(c => c.params.threadId)).toEqual([f.threadId])
})

test("broken, foreign, permissive-mode and linked private receipts are truly rejected before any metadata lookup", async () => {
  for (const kind of ["broken", "foreign", "mode", "file-link", "directory-link", "missing"]) {
    const f = fixture(); f.bind()
    if (kind === "broken") writeFileSync(f.file, "{not-json}\n")
    if (kind === "foreign") { const v = JSON.parse(readFileSync(f.file, "utf8")); v.workspaceId = randomUUID(); writeFileSync(f.file, JSON.stringify(v) + "\n") }
    if (kind === "mode") chmodSync(f.file, 0o644)
    if (kind === "file-link") { renameSync(f.file, f.file + ".saved"); symlinkSync(f.file + ".saved", f.file) }
    if (kind === "directory-link") { const d = path.dirname(f.file); renameSync(d, d + "-saved"); symlinkSync(d + "-saved", d) }
    if (kind === "missing") renameSync(f.file, f.file + ".saved")
    if (kind === "missing") expect(readThreadInstructions(f.w, f.threadId)).toBeNull()
    else expect(() => readThreadInstructions(f.w, f.threadId)).toThrow()
    const rpc = connect(f.worker, method => { expect(method).toBe("thread/list"); return { data: [] } })
    expect(await f.worker.listThreads()).toEqual([]); expect(rpc.calls.map(c => c.method)).toEqual(["thread/list"])
  }
})

test("foreign IDs, cwd, Core home, archive directories and malformed metadata cannot be guessed active", async () => {
  const mutations = [
    (m: any) => ({ ...m, id: randomUUID() }),
    (m: any) => ({ ...m, cwd: path.join(path.dirname(m.cwd), "foreign-outputs") }),
    (m: any) => ({ ...m, path: m.path.replace("/codex-home/", "/foreign-codex-home/") }),
    (m: any) => ({ ...m, path: m.path.replace("/sessions/", "/sessions-foreign/") }),
    (m: any) => ({ ...m, path: m.path.replace("/sessions/", "/sessions/../archived_sessions/") }),
    (m: any) => ({ ...m, path: null }),
    (m: any) => ({ ...m, path: m.path + "\0" }),
    (m: any) => ({ ...m, ephemeral: true }),
    (m: any) => ({ ...m, name: { injected: true } }),
    (m: any) => ({ ...m, updatedAt: "123" }),
  ]
  for (const mutate of mutations) {
    const f = fixture(); f.bind()
    const rpc = connect(f.worker, method => method === "thread/list" ? { data: [] } : { thread: mutate(f.metadata()) })
    expect(await f.worker.listThreads()).toEqual([]); expect(rpc.calls.map(c => c.method)).toEqual(["thread/list", "thread/read"])
  }
})

test("only the exact Core same-ID not-loaded response is skipped; unknown metadata failures stay visible", async () => {
  const f = fixture(); f.bind()
  const missing = Error(`thread/read: thread not loaded: ${f.threadId}`)
  connect(f.worker, method => { if (method === "thread/list") return { data: [] }; throw missing })
  expect(await f.worker.listThreads()).toEqual([])
  for (const error of [Error("thread/read: list_turns is not supported yet"), Error("thread/read: synthetic failure"), Error(`thread/read: thread not loaded: ${randomUUID()}`), Error(missing.message + " extra")]) {
    connect(f.worker, method => { if (method === "thread/list") return { data: [] }; throw error })
    await expect(f.worker.listThreads()).rejects.toBe(error)
  }
})

test("a pending listing cannot combine replies across a stopped or replaced RPC", async () => {
  for (const boundary of ["thread/list", "thread/read"]) {
    const f = fixture(); f.bind(); let foreignCalls = 0
    connect(f.worker, method => {
      if (method === boundary) (f.worker as any).rpc = { request() { foreignCalls++; return { thread: f.metadata() } } }
      return method === "thread/list" ? { data: [] } : { thread: f.metadata() }
    })
    await expect(f.worker.listThreads()).rejects.toMatchObject({ code: "state_changed" }); expect(foreignCalls).toBe(0)
  }
})

test("legacy empty fork uses its old private hint only after Core confirms the original parent and current workspace", async () => {
  const f = fixture(), parent = randomUUID(), index = path.join(f.w.root, "thread-forks.json")
  writeFileSync(index, JSON.stringify({ [f.threadId]: parent }))
  const before = readFileSync(index)
  const rpc = connect(f.worker, method => method === "thread/list" ? { data: [] } : { thread: { ...f.metadata(), forkedFromId: parent } })
  expect(await f.worker.listThreads()).toEqual([{ id: f.threadId, title: "Original empty branch", updatedAt: 123000, forkedFrom: parent }])
  expect(rpc.calls.map(c => c.method)).toEqual(["thread/list", "thread/read"])
  expect(existsSync(f.file)).toBe(false); expect(readFileSync(index)).toEqual(before)
})

test("legacy fork hints with a wrong Core parent, linked index or corrupt receipt cannot supply active threads", async () => {
  for (const kind of ["parent", "linked-index", "broken-index", "bad-id", "corrupt-receipt", "linked-receipt-directory"]) {
    const f = fixture(), parent = randomUUID(), index = path.join(f.w.root, "thread-forks.json")
    writeFileSync(index, JSON.stringify({ [f.threadId]: parent }))
    if (kind === "linked-index") { renameSync(index, index + ".saved"); symlinkSync(index + ".saved", index) }
    if (kind === "broken-index") writeFileSync(index, "null")
    if (kind === "bad-id") writeFileSync(index, JSON.stringify({ "../invalid": parent, [f.threadId]: "not-a-uuid" }))
    if (kind === "corrupt-receipt") { f.bind(); writeFileSync(f.file, "{broken}") }
    if (kind === "linked-receipt-directory") { f.bind(); const d = path.dirname(f.file); renameSync(d, d + "-saved"); symlinkSync(d + "-saved", d) }
    const rpc = connect(f.worker, method => method === "thread/list" ? { data: [] } : { thread: { ...f.metadata(), forkedFromId: kind === "parent" ? randomUUID() : parent } })
    expect(await f.worker.listThreads()).toEqual([])
    expect(rpc.calls.map(c => c.method)).toEqual(kind === "parent" ? ["thread/list", "thread/read"] : ["thread/list"])
  }
})
