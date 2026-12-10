// 真实HTTP与Codex受限画像，公开CSV/合成Excel；模型上游请求始终0。
import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const ROOT = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(ROOT, ".cache/dictionary-http-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-dictionary-key"
let modelRequests = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("unexpected model request", { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http"), { paths } = await import("../src/config"), { WorkspaceWorker } = await import("../src/worker"), { DataProfileManager } = await import("../src/data-profile")
const originalProfile = WorkspaceWorker.prototype.profileDataInput; let computations = 0
WorkspaceWorker.prototype.profileDataInput = function(file, output) { computations++; return originalProfile.call(this, file, output) }
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, headers = { origin: base, cookie: `ks_session=${g.session}` }
const call = (method: string, route: string, body?: unknown) => fetch(base + route, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
const endpoint = (id: string, name: string, query = "") => `/api/workspaces/${id}/files/inputs/${encodeURIComponent(name)}/dictionary${query ? "?" + query : ""}`
const upload = (id: string, name: string, bytes: Buffer | string) => fetch(`${base}/api/workspaces/${id}/files/inputs?name=${encodeURIComponent(name)}`, { method: "POST", headers, body: bytes })
const A = "synthetic_panel_predictors.csv", B = "synthetic_panel_outcomes.csv"
let workspace: string
async function ready(id: string, name: string) {
  let response = await call("GET", endpoint(id, name)), body: any = await response.json()
  expect([200, 202]).toContain(response.status); expect(body.schema).toBe("killstata_data_dictionary_response")
  const started = Date.now()
  while (body.status === "pending") {
    if (Date.now() - started > 90000) throw Error("dictionary profile did not settle")
    await Bun.sleep(30); response = await call("GET", endpoint(id, name, "jobId=" + body.jobId)); body = await response.json()
    expect(response.status).toBe(body.status === "pending" ? 202 : 200)
  }
  expect(body.status).toBe("ready"); return body
}
const save = (id: string, name: string, current: any, changes: any[], relations?: any[]) => call("PUT", endpoint(id, name), { expectedBinding: current.binding, expectedRevision: current.dictionary.revision, changes, ...(relations === undefined ? {} : { relations }) })
beforeAll(async () => {
  workspace = (await (await call("POST", "/api/workspaces", { name: "dictionary" })).json()).id
  for (const name of [A, B]) expect((await upload(workspace, name, readFileSync(path.join(ROOT, "engine/tests/fixtures", name)))).status).toBe(201)
})
afterAll(async () => {
  WorkspaceWorker.prototype.profileDataInput = originalProfile
  for (const worker of g.workers.values()) await worker.stopAndWait()
  g.stop(); upstream.stop(true)
})

test("空字典经owned画像返回未知，部分用户保存/CAS及元数据事件不触发重算", async () => {
  const first = await call("GET", endpoint(workspace, A)), pending: any = await first.json()
  expect(first.status).toBe(202); expect(pending.status).toBe("pending")
  const initial = await ready(workspace, A)
  expect(initial.dictionary.revision).toBe(0); expect(initial.dictionary.source).toBe("unconfirmed")
  expect(initial.binding.columns).toEqual(["unit_id", "year", "x"])
  expect(initial.dictionary.columns.every((c: any) => c.meaning === null && c.unit === null && c.roles.length === 0)).toBe(true)
  const worker = g.workers.get(workspace)!, events: any[] = [], stop = worker.subscribe(e => events.push(e)), before = computations
  try {
    const response = await save(workspace, A, initial, [{ column: "unit_id", values: { meaning: "仅为用户声明的观测代码", roles: ["entity_key"] } }]), saved: any = await response.json()
    expect(response.status).toBe(200); expect(saved.status).toBe("ready"); expect(saved.dictionary.revision).toBe(1); expect(saved.dictionary.source).toBe("user")
    expect(saved.dictionary.columns[0]).toMatchObject({ name: "unit_id", meaning: "仅为用户声明的观测代码", roles: ["entity_key"], unit: null })
    expect(saved.dictionary.columns[1].meaning).toBeNull(); expect(saved.dictionary.columns[1].roles).toEqual([])
    const change = events.filter(e => e.type === "dictionary.changed"); expect(change).toHaveLength(1)
    expect(Object.keys(change[0]).sort()).toEqual(["digest", "inputName", "revision", "seq", "type"]); expect(change[0]).toMatchObject({ inputName: A, revision: 1, digest: saved.dictionary.digest })
    expect(events.some(e => e.type === "files.changed")).toBe(false); expect(computations).toBe(before)
    expect((await ready(workspace, A)).dictionary).toEqual(saved.dictionary)
    const stale = await save(workspace, A, initial, [{ column: "x", values: { meaning: "stale" } }])
    expect(stale.status).toBe(409); expect((await stale.json()).code).toBe("dictionary_conflict")
  } finally { stop() }
  expect(modelRequests).toBe(0)
}, 120000)

test("本机认证/Host/Origin、坏query/body/actor字段真正拒绝，不开放proposal写入口", async () => {
  const current = await ready(workspace, A), route = endpoint(workspace, A), payload = { expectedBinding: current.binding, expectedRevision: current.dictionary.revision, changes: [] }
  expect((await fetch(base + route)).status).toBe(401)
  expect((await fetch(base + route, { headers: { ...headers, origin: "http://outside.invalid" } })).status).toBe(403)
  expect((await fetch(base + route, { headers: { ...headers, host: "outside.invalid" } })).status).toBe(403)
  for (const q of ["source=user", "refresh=1", "column=x", "jobId=bad", `jobId=${current.jobId}&jobId=${current.jobId}`]) expect((await call("GET", endpoint(workspace, A, q))).status).toBe(400)
  expect((await call("PUT", endpoint(workspace, A, "jobId=" + current.jobId), payload)).status).toBe(400)
  for (const body of [null, [], { ...payload, source: "user" }, { ...payload, actor: "model" }, { ...payload, expectedBinding: { ...current.binding, inputSHA256: "bad" } },
    { ...payload, changes: [{ column: "x", values: { roles: ["admin"] } }] }, { ...payload, changes: [{ column: "absent", values: { meaning: "x" } }] },
    { ...payload, changes: [{ column: "x", values: { source: "user" } }] }]) expect((await call("PUT", route, body)).status).toBe(400)
  const oversized = await fetch(base + route, { method: "PUT", headers, body: Buffer.alloc(1024 * 1024 + 1, 0x61) })
  expect(oversized.status).toBe(413); expect((await oversized.json()).code).toBe("dictionary_limit")
  expect((await call("POST", route, payload)).status).toBe(405)
  expect((await call("POST", route + "/proposals", { ...payload, source: "user" })).status).toBe(405)
  const wrong = await call("PUT", route, { ...payload, expectedBinding: { ...current.binding, columns: [...current.binding.columns].reverse() } })
  expect(wrong.status).toBe(409); expect((await wrong.json()).code).toBe("dictionary_conflict")
  expect((await ready(workspace, A)).dictionary.revision).toBe(current.dictionary.revision)
  expect(modelRequests).toBe(0)
})

test("显式关系核对他表实际binding；旧关系GET可读、省略保原，显式旧binding409或[]清空", async () => {
  let a = await ready(workspace, A); const b = await ready(workspace, B)
  const relation = { other: b.binding, columns: ["unit_id"], otherColumns: ["unit_id"], meaning: "same_observation_unit", note: "用户声明；不授权合并" }
  const created = await save(workspace, A, a, [], [relation]); expect(created.status).toBe(200); a = await created.json()
  expect(a.dictionary.relations).toEqual([relation])
  const otherFile = path.join(data, "workspaces", workspace, "inputs", B); chmodSync(otherFile, 0o644); writeFileSync(otherFile, readFileSync(otherFile, "utf8") + "U_NEW,2021,1\n"); chmodSync(otherFile, 0o444)
  const newer = await ready(workspace, B); expect(newer.binding.inputSHA256).not.toBe(b.binding.inputSHA256); expect(newer.dictionary.revision).toBe(0)
  const before = computations, history = await ready(workspace, A); expect(history.dictionary.relations).toEqual([relation]); expect(computations).toBe(before)
  const unrelated = await save(workspace, A, history, [{ column: "x", values: { meaning: "只改本列含义" } }]); expect(unrelated.status).toBe(200); a = await unrelated.json()
  expect(a.dictionary.relations).toEqual([relation])
  const stale = await save(workspace, A, a, [], [relation]); expect(stale.status).toBe(409); expect((await stale.json()).code).toBe("dictionary_conflict")
  const bad = await save(workspace, A, a, [], [{ ...relation, other: newer.binding, otherColumns: ["not-a-column"] }]); expect(bad.status).toBe(400)
  const clear = await save(workspace, A, a, [], []); expect(clear.status).toBe(200); expect((await clear.json()).dictionary.relations).toEqual([])
  expect(modelRequests).toBe(0)
}, 120000)

test("输入版本变化不借旧用户声明；旧job/旧expectedBinding均拒绝", async () => {
  const old = await ready(workspace, A), input = path.join(data, "workspaces", workspace, "inputs", A)
  chmodSync(input, 0o644); writeFileSync(input, readFileSync(input, "utf8") + "U_NEW,2021,1\n"); chmodSync(input, 0o444)
  const current = await ready(workspace, A)
  expect(current.binding.inputSHA256).not.toBe(old.binding.inputSHA256); expect(current.dictionary.revision).toBe(0)
  expect(current.dictionary.source).toBe("unconfirmed"); expect(current.dictionary.columns.every((c: any) => c.meaning === null && !c.roles.length)).toBe(true)
  expect((await call("GET", endpoint(workspace, A, "jobId=" + old.jobId))).status).toBe(409)
  const stale = await save(workspace, A, old, [{ column: "x", values: { meaning: "must not copy" } }]); expect(stale.status).toBe(409)
  expect((await ready(workspace, A)).dictionary.revision).toBe(0); expect(modelRequests).toBe(0)
}, 120000)

test("未确认Excel沿原409，实际读法变化后字典未知且旧绑定不可写", async () => {
  const file = path.join(data, "dictionary.xlsx"), built = spawnSync(paths.python, ["-I", "-B", "-c", "from openpyxl import Workbook;import sys;w=Workbook();s=w.active;s.title='Data';s.append(['unit_id','year','x']);s.append([1,2020,3]);s.append([2,2021,4]);w.save(sys.argv[1])", file], { encoding: "utf8" })
  expect(built.status).toBe(0); expect((await upload(workspace, "dictionary.xlsx", readFileSync(file))).status).toBe(201)
  const denied = await call("GET", endpoint(workspace, "dictionary.xlsx")); expect(denied.status).toBe(409); expect((await denied.json()).code).toBe("inputs_unconfirmed")
  const started = Date.now()
  for (;;) {
    const listing: any = await (await call("GET", `/api/workspaces/${workspace}/files`)).json()
    if (listing.inputs.find((f: any) => f.path === "dictionary.xlsx")?.read?.status !== "profiling") break
    if (Date.now() - started > 60000) throw Error("Excel profile timeout"); await Bun.sleep(30)
  }
  const spec = { sheet: "Data", headerRows: 1, nameRow: 1, namesMode: "row", footerRows: 0, textColumnIndexes: [] as number[] }
  expect((await call("PUT", `/api/workspaces/${workspace}/files/inputs/dictionary.xlsx/read-spec`, spec)).status).toBe(200)
  const old = await ready(workspace, "dictionary.xlsx"); expect((await save(workspace, "dictionary.xlsx", old, [{ column: "unit_id", values: { meaning: "用户声明代码" } }])).status).toBe(200)
  expect((await call("PUT", `/api/workspaces/${workspace}/files/inputs/dictionary.xlsx/read-spec`, { ...spec, textColumnIndexes: [0] })).status).toBe(200)
  const current = await ready(workspace, "dictionary.xlsx"); expect(current.binding.readSpecHash).not.toBe(old.binding.readSpecHash)
  expect(current.dictionary.revision).toBe(0); expect(current.dictionary.columns[0].meaning).toBeNull()
  expect((await save(workspace, "dictionary.xlsx", old, [])).status).toBe(409); expect(modelRequests).toBe(0)
}, 120000)

test("PUT的owned来源await期间已删除workspace，404且不重建或启动新计算", async () => {
  const isolated = (await (await call("POST", "/api/workspaces", { name: "deleted dictionary" })).json()).id
  expect((await upload(isolated, "gone.csv", "id,x\nA,1\nB,2\n")).status).toBe(201)
  const current = await ready(isolated, "gone.csv"), original = DataProfileManager.prototype.get
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  DataProfileManager.prototype.get = async function(...args) { if (args[0] === isolated) { entered(); await gate } return original.apply(this, args) }
  try {
    const before = computations, saving = save(isolated, "gone.csv", current, [{ column: "id", values: { meaning: "late save" } }]); await waiting
    expect((await call("DELETE", `/api/workspaces/${isolated}`)).status).toBe(200); release()
    expect((await saving).status).toBe(404); expect(existsSync(path.join(data, "workspaces", isolated))).toBe(false); expect(computations).toBe(before)
  } finally { DataProfileManager.prototype.get = original; release?.() }
  expect(modelRequests).toBe(0)
}, 120000)

test("画像failed只返有限状态、不暴露stderr或写入字典，PUT pending明确409", async () => {
  const isolated = (await (await call("POST", "/api/workspaces", { name: "failed dictionary" })).json()).id
  expect((await upload(isolated, "failed.csv", "id,x\nA,1\n")).status).toBe(201)
  const original = WorkspaceWorker.prototype.profileDataInput; let release!: () => void
  WorkspaceWorker.prototype.profileDataInput = async () => { await new Promise<void>(resolve => { release = resolve }); return { exitCode: 1, stdout: "", stderr: "PRIVATE-RAW-DICTIONARY-MUST-NOT-LEAK", timedOut: false } }
  try {
    const response = await call("GET", endpoint(isolated, "failed.csv")), pending: any = await response.json(); expect(response.status).toBe(202)
    const notReady = await call("PUT", endpoint(isolated, "failed.csv"), { expectedBinding: { workspaceId: isolated, inputName: "failed.csv", inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), columns: ["id", "x"] }, expectedRevision: 0, changes: [] })
    expect(notReady.status).toBe(409); expect((await notReady.json()).code).toBe("dictionary_not_ready"); release()
    let body: any
    for (let i = 0; i < 100; i++) { const r = await call("GET", endpoint(isolated, "failed.csv", "jobId=" + pending.jobId)); body = await r.json(); if (body.status !== "pending") { expect(r.status).toBe(200); break }; await Bun.sleep(10) }
    expect(body.status).toBe("failed"); expect(body.code).toBe("profile_failed"); expect(JSON.stringify(body)).not.toContain("PRIVATE-RAW")
    expect(existsSync(path.join(data, "workspaces", isolated, "data-dictionaries"))).toBe(false)
  } finally { WorkspaceWorker.prototype.profileDataInput = original; release?.() }
  expect(modelRequests).toBe(0)
}, 120000)


test("关系await期间本表变化时提交前拒绝，不把迟到保存写进旧来源历史", async () => {
  const a = await ready(workspace, A), b = await ready(workspace, B), original = DataProfileManager.prototype.get
  const files = (root: string): string[] => !existsSync(root) ? [] : readdirSync(root).flatMap(name => { const f = path.join(root, name); return statSync(f).isDirectory() ? files(f) : [f] })
  const historyRoot = path.join(data, "workspaces", workspace, "data-dictionaries"), before = files(historyRoot).sort()
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  DataProfileManager.prototype.get = async function(...args) { if (args[0] === workspace && args[2] === B) { entered(); await gate } return original.apply(this, args) }
  try {
    const saving = save(workspace, A, a, [], [{ other: b.binding, columns: ["unit_id"], otherColumns: ["unit_id"], meaning: "unknown", note: null }]); await waiting
    const input = path.join(data, "workspaces", workspace, "inputs", A); chmodSync(input, 0o644); writeFileSync(input, readFileSync(input, "utf8") + "U_RACE,2022,2\n"); chmodSync(input, 0o444); release()
    const response = await saving; expect(response.status).toBe(409); expect((await response.json()).code).toBe("dictionary_conflict")
    expect(files(historyRoot).sort()).toEqual(before)
  } finally { DataProfileManager.prototype.get = original; release?.() }
  expect(modelRequests).toBe(0)
}, 120000)

test("坏最新历史只返回有限不可用错误，不泄露正文或回退旧版本", async () => {
  const current = await ready(workspace, A), savedResponse = await save(workspace, A, current, [{ column: "x", values: { meaning: "synthetic meaning" } }]); expect(savedResponse.status).toBe(200)
  const saved: any = await savedResponse.json(), root = path.join(data, "workspaces", workspace, "data-dictionaries")
  const folder = readdirSync(root).find(name => {
    const file = path.join(root, name, "revisions", saved.dictionary.revision + ".json")
    return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).binding.inputSHA256 === current.binding.inputSHA256
  })!
  const latest = path.join(root, folder, "revisions", saved.dictionary.revision + ".json"), original = readFileSync(latest)
  writeFileSync(latest, '{"meaning":"PRIVATE-HISTORY-MUST-NOT-LEAK"')
  try {
    const response = await call("GET", endpoint(workspace, A)), body: any = await response.json()
    expect(response.status).toBe(503); expect(body.code).toBe("dictionary_unavailable"); expect(JSON.stringify(body)).not.toContain("PRIVATE-HISTORY")
    expect(body).not.toHaveProperty("dictionary")
  } finally { writeFileSync(latest, original) }
  expect(readFileSync(latest)).toEqual(original); expect(modelRequests).toBe(0)
})

test("GET 与 PUT /dictionary 透传一致性告警（consistencyIssues）及跨工作区只读建议（suggestions）", async () => {
  const ws1 = (await (await call("POST", "/api/workspaces", { name: "dict-memory-src" })).json()).id
  expect((await upload(ws1, "panel_mem.csv", "id_col,const_col,y\n1,5,10\n2,5,20\n")).status).toBe(201)
  const srcReady = await ready(ws1, "panel_mem.csv")
  const srcSaved = await save(ws1, "panel_mem.csv", srcReady, [
    { column: "id_col", values: { meaning: "企业编号", roles: ["entity_key"] } },
    { column: "const_col", values: { meaning: "常量列", roles: ["treatment"] } },
  ])
  expect(srcSaved.status).toBe(200)
  const srcBody: any = await srcSaved.json()
  expect(srcBody.consistencyIssues?.some((i: any) => i.column === "const_col" && i.code === "role_constant_column")).toBe(true)

  const ws2 = (await (await call("POST", "/api/workspaces", { name: "dict-memory-dst" })).json()).id
  expect((await upload(ws2, "panel_mem.csv", "id_col,const_col,y\n3,5,30\n4,5,40\n")).status).toBe(201)
  const dstReady = await ready(ws2, "panel_mem.csv")
  expect(dstReady.dictionary.revision).toBe(0)
  expect(dstReady.dictionary.source).toBe("unconfirmed")
  expect(dstReady.suggestions?.some((s: any) => s.source === "suggested" && s.column === "id_col" && s.values.meaning === "企业编号")).toBe(true)

  const dstPut = await save(ws2, "panel_mem.csv", dstReady, [{ column: "const_col", values: { roles: ["outcome"] } }])
  expect(dstPut.status).toBe(200)
  const dstPutBody: any = await dstPut.json()
  expect(dstPutBody.consistencyIssues?.some((i: any) => i.column === "const_col" && i.code === "role_constant_column")).toBe(true)
  expect(modelRequests).toBe(0)
}, 120000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
