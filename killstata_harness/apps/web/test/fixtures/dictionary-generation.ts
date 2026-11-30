import assert from "node:assert/strict"
const appWindow: any = { location: { search: "?ks-replay=1" }, innerWidth: 1360 }
;(globalThis as any).window = appWindow
;(globalThis as any).requestAnimationFrame = () => 1
;(globalThis as any).cancelAnimationFrame = () => {}
const { api } = await import("../../src/api")
let fileCalls = 0
const callbacks: ((event: any) => void)[] = []
api.events = (_id, on) => { callbacks.push(on); return () => {} }
api.files = async () => { fileCalls++; return { inputs: [{ path: "a.csv", size: 1, modifiedAt: 1 }], outputs: [] } }
api.threads = async () => []; api.archivedThreads = async () => []; api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
const store = await import("../../src/store")
await store.openWorkspace("a")
const state = () => appWindow.__ksReplay.state(), old = callbacks[0]!, files = state().filesGeneration
old({ type: "dictionary.changed", inputName: "a.csv", revision: 1, digest: "a".repeat(64) })
assert.equal(fileCalls, 1); assert.equal(state().filesGeneration, files)
assert.equal(store.isCurrentDictionaryGeneration("a", "a.csv", files, 0), false)
assert.equal(store.isCurrentDictionaryGeneration("a", "a.csv", files, 1), true)
assert.equal(store.isCurrentDictionaryGeneration("a", "b.csv", files, 0), true)
assert.deepEqual(store.getCurrentDictionaryResource("a", "a.csv", files), { generation: 1, revision: 1, digest: "a".repeat(64) })
await store.openWorkspace("b"); await store.openWorkspace("a")
old({ type: "dictionary.changed", inputName: "a.csv", revision: 9, digest: "b".repeat(64) })
assert.deepEqual(state().dictionaryResources, {}); assert.equal(store.isCurrentDictionaryGeneration("a", "a.csv", files, 1), false)
console.log(JSON.stringify({ passed: true }))
