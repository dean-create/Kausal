import { afterEach, beforeEach, expect, test } from "bun:test"
import * as React from "react"
import type { ResearchBranchRecord, WorkspaceInfo } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import * as store from "../src/store"

const parent = "11111111-1111-4111-8111-111111111111", thread = "22222222-2222-4222-8222-222222222222"
const child = "33333333-3333-4333-8333-333333333333", childThread = "44444444-4444-4444-8444-444444444444", decoy = "55555555-5555-4555-8555-555555555555"
const record: ResearchBranchRecord = { schema: "killstata_research_branch", version: 1, branchId: "66666666-6666-4666-8666-666666666666", clientActionId: "77777777-7777-4777-8777-777777777777", createdAt: 1,
  source: { workspaceId: parent, threadId: thread, turnId: "original-turn", runId: "88888888-8888-4888-8888-888888888888", specId: "a".repeat(16), specRevision: 1, resultSHA256: "a".repeat(64) },
  child: { workspace: { id: child, name: "actual branch", createdAt: 1 }, threadId: childThread }, basisSHA256: "b".repeat(64), copySHA256: "c".repeat(64), templateEquivalent: true, creationGrantsExecution: false }
const savedAPI = { ...api }, savedWindow = (globalThis as any).window, savedRAF = globalThis.requestAnimationFrame, savedCancel = globalThis.cancelAnimationFrame
let reads: string[], requests: number, workspaces: WorkspaceInfo[]
function state() {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, previous = internal.H
  internal.H = { useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() }
  try { return store.useStore(s => s) } finally { internal.H = previous }
}
beforeEach(() => {
  ;(globalThis as any).window = { innerWidth: 1200, location: { search: "" } }
  globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0) as unknown as number
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  store.resetDemo(); setDemoReadOnly(false); reads = []; requests = 0
  workspaces = [{ id: parent, name: "parent", createdAt: 0 }, record.child.workspace]
  api.events = () => () => {}
  api.workspaces = async () => { requests++; return workspaces }
  api.files = async () => ({ inputs: [], outputs: [] })
  api.threads = async id => (id === child ? [decoy, childThread] : [thread]).map(id => ({ id, title: id, updatedAt: 1 }))
  api.archivedThreads = async () => []
  api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
  api.readThread = async (_id, id) => { reads.push(id); return { turns: [{ id: "turn", status: "completed", items: [{ id: "original", type: "userMessage", content: [{ type: "text", text: id }] }] }] } }
  api.startTurn = async () => { throw Error("navigation must never start a model turn") }
})
afterEach(async () => {
  store.resetDemo(); setDemoReadOnly(false)
  await new Promise(resolve => setTimeout(resolve, 0))
  Object.assign(api, savedAPI)
  if (savedWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = savedWindow
  globalThis.requestAnimationFrame = savedRAF; globalThis.cancelAnimationFrame = savedCancel
})
function navigation() {
  expect(typeof (store as any).openResearchBranch).toBe("function")
  expect(typeof (store as any).openResearchBranchSource).toBe("function")
  return store
}
test("branch navigation opens its exact returned thread, never the first listed or a new model turn", async () => {
  const s = navigation(); await s.openWorkspace(parent); reads = []
  await s.openResearchBranch(record, { workspaceId: parent, threadId: thread })
  expect(reads).toEqual([childThread, childThread]); expect(state().workspaceId).toBe(child); expect(state().threadId).toBe(childThread)
  expect(state().items[0]?.content[0].text).toBe(childThread); expect(state().canvasTab).toBe("branches")
  await s.openResearchBranchSource(record.source, { workspaceId: child, threadId: childThread })
  expect(state().workspaceId).toBe(parent); expect(state().threadId).toBe(thread)
})
test("a deferred branch navigation cannot overwrite a later workspace or thread choice", async () => {
  const s = navigation(); await s.openWorkspace(parent)
  let release!: (value: WorkspaceInfo[]) => void
  api.workspaces = () => new Promise(resolve => { release = resolve })
  const navigating = s.openResearchBranch(record, { workspaceId: parent, threadId: thread })
  await s.openThread(decoy); reads = []
  release(workspaces); await navigating
  expect(state().workspaceId).toBe(parent); expect(state().threadId).toBe(decoy); expect(reads).toEqual([])
})
test("missing source, malformed IDs and demo do not change the current research", async () => {
  const s = navigation(); await s.openWorkspace(child); await s.openThread(childThread)
  workspaces = [record.child.workspace]
  await expect(s.openResearchBranchSource(record.source, { workspaceId: child, threadId: childThread })).rejects.toThrow("移走")
  expect(state().workspaceId).toBe(child); expect(state().threadId).toBe(childThread)
  const before = requests
  await expect(s.openResearchBranchSource({ ...record.source, workspaceId: "../settings" }, { workspaceId: child, threadId: childThread })).rejects.toThrow("标识")
  expect(requests).toBe(before)
  s.beginDemo({ meta: { thread: "demo" } } as any)
  await s.openResearchBranch(record, { workspaceId: parent, threadId: thread })
  expect(requests).toBe(before); expect(state().threadId).toBe("demo")
})

test("source lookup failures leave the current child history and fixed-source panel intact", async () => {
  const s = navigation()
  for (const method of ["readThread", "files", "threads", "state"]) {
    await s.openWorkspace(child); await s.openThread(childThread); s.openCanvas("branches")
    const previous = state(), stubs = { ...api }
    ;(api as any)[method] = async () => { throw Error("source lookup failed") }
    try {
      await expect(s.openResearchBranchSource(record.source, { workspaceId: child, threadId: childThread })).rejects.toThrow("source lookup failed")
      expect(state().workspaceId).toBe(child); expect(state().threadId).toBe(childThread)
      expect(state().items).toEqual(previous.items); expect(state().canvasTab).toBe("branches")
    } finally { Object.assign(api, stubs) }
  }
})
