import assert from "node:assert/strict"

const appWindow: any = { location: { search: "?ks-replay=1" }, innerWidth: 1360 }
;(globalThis as any).window = appWindow
;(globalThis as any).requestAnimationFrame = () => 1
;(globalThis as any).cancelAnimationFrame = () => {}
const { api } = await import("../../src/api")
const callbacks: ((event: any) => void)[] = []
api.events = (_id, on) => { callbacks.push(on); return () => {} }
api.threads = async () => []
api.archivedThreads = async () => []
api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
const empty = () => ({ inputs: [], outputs: [] })
const files = (name: string) => ({ inputs: [{ path: name, size: 1, modifiedAt: 1 }], outputs: [] })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
api.files = async () => empty()
const store = await import("../../src/store")
const state = () => appWindow.__ksReplay.state()
const scenario = process.argv[2]
if (scenario === "ordering") {
  await store.openWorkspace("a")
  const old = deferred<ReturnType<typeof files>>(), recent = deferred<ReturnType<typeof files>>()
  let calls = 0
  api.files = async () => ++calls === 1 ? old.promise : recent.promise
  const first = store.refreshFiles(), second = store.refreshFiles()
  recent.resolve(files("new.csv")); await second
  old.resolve(files("old.csv")); await first
  assert.equal(state().files.inputs[0].path, "new.csv", "older file response replaced the current input list")
} else if (scenario === "immediate") {
  await store.openWorkspace("a")
  const pending = deferred<ReturnType<typeof files>>()
  api.files = async () => pending.promise
  const before = state().filesGeneration
  const refresh = store.refreshFiles()
  assert.equal(state().filesGeneration, before + 1, "profile readers were not invalidated when refresh began")
  assert.equal(store.isCurrentFilesGeneration("a", before), false)
  assert.equal(store.isCurrentFilesGeneration("a", before + 1), true)
  pending.resolve(files("new.csv")); await refresh
  const next = deferred<ReturnType<typeof files>>()
  api.files = async () => next.promise
  const after = state().filesGeneration
  appWindow.__ksReplay.emit({ seq: 1, type: "files.changed" })
  assert.equal(state().filesGeneration, after + 1, "files.changed did not immediately invalidate the old profile")
  next.resolve(files("confirmed.csv")); await Promise.resolve(); await Promise.resolve()
} else if (scenario === "initial") {
  const initial = deferred<ReturnType<typeof files>>()
  let calls = 0
  api.files = async () => ++calls === 1 ? initial.promise : files("confirmed.csv")
  const opening = store.openWorkspace("a")
  await store.refreshFiles()
  initial.resolve(files("before-confirmation.csv")); await opening
  assert.equal(state().files.inputs[0].path, "confirmed.csv", "initial workspace response overwrote a later confirmed file list")
} else if (scenario === "workspace") {
  await store.openWorkspace("a")
  const old = deferred<ReturnType<typeof files>>()
  api.files = async () => old.promise
  const refresh = store.refreshFiles(), oldEvent = callbacks[0]!
  api.files = async () => files("current.csv")
  await store.openWorkspace("b"); await store.openWorkspace("a")
  const generation = state().filesGeneration
  oldEvent({ seq: 2, type: "files.changed" })
  old.resolve(files("old-a.csv")); await refresh
  assert.equal(state().files.inputs[0].path, "current.csv")
  assert.equal(state().filesGeneration, generation, "old workspace event changed the current file generation")
} else throw Error("Unknown test scenario")
console.log(JSON.stringify({ scenario, passed: true }))
