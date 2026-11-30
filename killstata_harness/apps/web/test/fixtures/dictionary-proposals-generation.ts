import assert from "node:assert/strict"
const appWindow: any = { location: { search: "?ks-replay=1" }, innerWidth: 1360 }
;(globalThis as any).window = appWindow
;(globalThis as any).requestAnimationFrame = () => 1
;(globalThis as any).cancelAnimationFrame = () => {}
const { api } = await import("../../src/api")
let receive!: (event: any) => void, fileCalls = 0
api.events = (_id, on) => { receive = on; return () => {} }
api.files = async () => { fileCalls++; return { inputs: [{ path: "a.csv", size: 1, modifiedAt: 1 }], outputs: [] } }
api.threads = async () => []; api.archivedThreads = async () => []; api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
const store = await import("../../src/store")
await store.openWorkspace("a")
const state = () => appWindow.__ksReplay.state(), files = state().filesGeneration
receive({ type: "dictionary.changed", inputName: "a.csv", revision: 1, digest: "a".repeat(64) })
receive({ type: "dictionary.proposed", inputName: "a.csv", proposalId: "p", baseRevision: 1, digest: "b".repeat(64) })
assert.equal(store.isCurrentDictionaryGeneration("a", "a.csv", files, 1), true, "model proposal invalidated user drafts")
assert.equal(store.isCurrentDictionaryProposalsGeneration("a", "a.csv", files, 0), false)
assert.equal(store.isCurrentDictionaryProposalsGeneration("a", "a.csv", files, 1), true)
assert.equal(state().filesGeneration, files); assert.equal(fileCalls, 1)
receive({ type: "resync" })
assert.equal(store.isCurrentDictionaryProposalsGeneration("a", "a.csv", files, 1), false)
assert.equal(fileCalls, 1)
const old = receive
await store.openWorkspace("b"); await store.openWorkspace("a")
old({ type: "dictionary.proposed", inputName: "a.csv", proposalId: "old", baseRevision: 1, digest: "b".repeat(64) })
assert.equal(store.isCurrentDictionaryProposalsGeneration("a", "a.csv", files, 1), false)
assert.deepEqual(state().dictionaryProposalGenerations, {})
console.log(JSON.stringify({ passed: true }))
