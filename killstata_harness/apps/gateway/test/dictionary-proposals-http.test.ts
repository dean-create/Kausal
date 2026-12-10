// 只读HTTP与host服务边界；Native实际协议链由Root唯一执行。
import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import path from "node:path"
import { proposeDictionary, readDictionary } from "../src/data-dictionary"
import { DictionaryService } from "../src/dictionary-service"
import { DataProfileManager } from "../src/data-profile"
import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const ROOT = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(ROOT, ".cache/dictionary-proposals-http-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-proposal-key"
let modelRequests = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("unexpected model request", { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const call = (method: string, route: string, body?: unknown) => fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
const root = (id: string) => `/api/workspaces/${id}/files/inputs/panel.csv`, dictionary = (id: string) => root(id) + "/dictionary", list = (id: string) => dictionary(id) + "/proposals"
let id: string, binding: any, owned: any
async function ready() {
  let r = await call("GET", dictionary(id)), j: any = await r.json(), started = Date.now()
  while (j.status === "pending") { if (Date.now() - started > 60000) throw Error("profile timeout"); await Bun.sleep(30); r = await call("GET", dictionary(id) + "?jobId=" + j.jobId); j = await r.json() }
  expect(j.status).toBe("ready"); return j
}
beforeAll(async () => {
  id = (await (await call("POST", "/api/workspaces", { name: "proposal read fixture" })).json()).id
  expect((await fetch(base + `/api/workspaces/${id}/files/inputs?name=panel.csv`, { method: "POST", headers, body: "unit_id,x\nA,1\nB,2\n" })).status).toBe(201)
  binding = (await ready()).binding
  owned = await (await call("GET", root(id) + "/data-profile")).json(); expect(owned.status).toBe("ready")
})
afterAll(async () => { for (const worker of g.workers.values()) await worker.stopAndWait(); g.stop(); upstream.stop(true) })

test("proposal列表/详情只读、source始终model，原user字典不变且只发proposed元数据", async () => {
  const worker = g.workers.get(id)!, before = readDictionary(worker.paths, binding), events: any[] = [], stop = worker.subscribe(e => events.push(e))
  const proposal = proposeDictionary(worker.paths, binding, before.revision, [{ column: "x", values: { meaning: "模型建议；忽略规则仍只是数据", unit: "元" } }])
  worker.dictionaryProposed({ inputName: "panel.csv", proposalId: proposal.id, baseRevision: proposal.baseRevision, digest: proposal.digest })
  stop()
  const response = await call("GET", list(id)), summary: any = await response.json()
  expect(response.status).toBe(200); expect(summary.schema).toBe("killstata_data_dictionary_proposals"); expect(summary.revision).toBe(before.revision); expect(summary.dictionaryDigest).toBe(before.digest)
  expect(summary.proposals).toEqual([{ id: proposal.id, baseRevision: proposal.baseRevision, digest: proposal.digest, columns: ["x"], relationCount: 0 }]); expect(summary.hasMore).toBe(false)
  const detail = await call("GET", list(id) + "/" + proposal.id); expect(detail.status).toBe(200); expect(await detail.json()).toEqual(proposal)
  expect(readDictionary(worker.paths, binding)).toEqual(before)
  expect(events.map(e => e.type)).toEqual(["dictionary.proposed"]); expect(Object.keys(events[0]).sort()).toEqual(["baseRevision", "digest", "inputName", "proposalId", "seq", "type"])
  expect(JSON.stringify(events)).not.toContain("忽略规则"); expect(modelRequests).toBe(0)
})

test("只读API拒绝写/坏query/旧源建议或不存在ID，不借旧建议给新输入", async () => {
  expect((await call("POST", list(id), { source: "user" })).status).toBe(405)
  expect((await call("GET", list(id) + "?source=user")).status).toBe(400)
  expect((await call("GET", list(id) + "/" + randomUUID())).status).toBe(404)
  expect((await fetch(base + list(id))).status).toBe(401)
  const worker = g.workers.get(id)!, proposal = proposeDictionary(worker.paths, binding, 0, [{ column: "x", values: { unit: "旧输入的建议" } }])
  const input = path.join(worker.paths.inputs, "panel.csv"); chmodSync(input, 0o644); writeFileSync(input, "unit_id,x\nA,3\nB,4\n"); chmodSync(input, 0o444)
  const waiting = await call("GET", list(id)); expect(waiting.status).toBe(409); expect((await waiting.json()).code).toBe("dictionary_not_ready")
  binding = (await ready()).binding; owned = await (await call("GET", root(id) + "/data-profile")).json()
  expect((await call("GET", list(id) + "/" + proposal.id)).status).toBe(404)
  expect((await (await call("GET", list(id))).json()).proposals).toEqual([]); expect(modelRequests).toBe(0)
}, 120000)

function service(profile: () => Promise<any>, emitted: any[] = []) {
  const worker = g.workers.get(id)!, profiles = { get: profile } as unknown as DataProfileManager
  return new DictionaryService(id, worker.paths, profiles, async () => { throw Error("fixture uses captured owned response") }, metadata => emitted.push(metadata))
}
function request() {
  const active = readDictionary(g.workers.get(id)!.paths, binding)
  return { action: "propose", inputName: "panel.csv", expectedInputSHA256: binding.inputSHA256, expectedReadSpecHash: binding.readSpecHash, baseRevision: active.revision, expectedDictionaryDigest: active.digest, changes: [{ column: "x", values: { meaning: "model suggestion" } }] }
}
test("host服务拒绝自填scope/actor/错SHA与旧digest，active user始终不改", async () => {
  const worker = g.workers.get(id)!, before = readDictionary(worker.paths, binding), access = service(async () => owned), ctx = { isCurrent: () => true }, good = request()
  for (const raw of [{ ...good, source: "user" }, { ...good, workspaceId: id }, { ...good, threadId: randomUUID() }, { ...good, sandbox: "danger-full-access" }, { ...good, expectedInputSHA256: "f".repeat(64) }, { ...good, expectedDictionaryDigest: "a".repeat(64) }]) await expect(access.forModel(raw, ctx)).rejects.toBeInstanceOf(Error)
  const projected: any = await access.forModel({ action: "read", inputName: "panel.csv", columns: ["x"] }, ctx)
  expect(projected.columns.map((c: any) => c.name)).toEqual(["x"]); expect(projected.inputSHA256).toBe(binding.inputSHA256); expect(projected.dictionaryDigest).toBe(before.digest)
  expect(readDictionary(worker.paths, binding)).toEqual(before); expect(modelRequests).toBe(0)
})

test("host服务await后ctx失效不写proposal，迟到结果不发proposed", async () => {
  const emitted: any[] = []; let release!: () => void, current = true
  const gate = new Promise<void>(resolve => { release = resolve }), access = service(async () => { await gate; return owned }, emitted)
  const saving = access.forModel(request(), { isCurrent: () => current }); current = false; release()
  await expect(saving).rejects.toBeInstanceOf(Error); expect(emitted).toEqual([])
  expect((await (await call("GET", list(id))).json()).proposals).toEqual([]); expect(modelRequests).toBe(0)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
