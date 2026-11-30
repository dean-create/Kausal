import assert from "node:assert/strict"
const appWindow: any = { location: { search: "?ks-replay=1" }, innerWidth: 1360 }
;(globalThis as any).window = appWindow
;(globalThis as any).requestAnimationFrame = () => 1
;(globalThis as any).cancelAnimationFrame = () => {}
const { api } = await import("../../src/api")
let receive!: (event: any) => void, connected!: (value: boolean) => void
let fileCalls = 0, stateCalls = 0
api.events = (_id, on, connection) => { receive = on; connected = connection; return () => {} }
api.files = async () => { fileCalls++; return { inputs: [{ path: "a.csv", size: 1, modifiedAt: 1 }], outputs: [] } }
api.threads = async () => []; api.archivedThreads = async () => []
api.state = async () => { stateCalls++; return { pending: [], deliveries: [], active: [], usage: [] } }
const store = await import("../../src/store")
await store.openWorkspace("a")
const state = () => appWindow.__ksReplay.state()
receive({ type: "dictionary.changed", inputName: "a.csv", revision: 1, digest: "a".repeat(64) })
const files = state().filesGeneration, dictionary = state().dictionaryResources["a.csv"].generation
assert.equal(store.isCurrentDictionaryGeneration("a", "a.csv", files, dictionary), true)
// Another local client may save revision 2 while this event connection is down.
connected(true); connected(false); connected(true)
await Promise.resolve(); await Promise.resolve()
const afterReconnect = store.isCurrentDictionaryGeneration("a", "a.csv", files, dictionary)
receive({ type: "resync", seq: 0 })
await Promise.resolve(); await Promise.resolve()
const afterResync = store.isCurrentDictionaryGeneration("a", "a.csv", files, dictionary)
console.log(JSON.stringify({ afterReconnect, afterResync, files, dictionary, now: state().dictionaryResources["a.csv"], fileCalls, stateCalls }))
assert.equal(afterResync, false, "a server resync gap must invalidate loaded dictionary resources without discarding drafts")
