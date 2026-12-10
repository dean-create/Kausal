import { afterAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync } from "node:fs"
import path from "node:path"
import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/branches-http-"))
process.env.DEEPSEEK_API_KEY = "synthetic-only"
let models = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { models++; return Response.json({ error: "unexpected model request" }, { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http"), { createWorkspace, workspacePaths } = await import("../src/workspaces")
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, workspace = createWorkspace("branch HTTP"), thread = randomUUID(), run = randomUUID()
const root = `/api/workspaces/${workspace.id}`, route = root + `/threads/${thread}/runs/${run}`, headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const send = (method: string, endpoint: string, body?: BodyInit) => fetch(base + endpoint, { method, headers, body })
const request = { clientActionId: randomUUID(), expectedResultSHA256: "a".repeat(64), expectedBasisSHA256: "b".repeat(64), name: "child" }
afterAll(async () => { for (const worker of g.workers.values()) await worker.stopAndWait(); g.dropEventStreams(); g.stop(); upstream.stop(true) })
test("branch preview route validates exact review selector without starting Native", async () => {
  const endpoint = route + "/branch-basis"
  for (const query of ["", "?expectedResultSHA256=bad", "?expectedResultSHA256=" + request.expectedResultSHA256 + "&path=private", "?expectedResultSHA256=" + request.expectedResultSHA256 + "&expectedResultSHA256=" + request.expectedResultSHA256]) expect((await send("GET", endpoint + query)).status).toBe(400)
  expect((await send("GET", endpoint + "?expectedResultSHA256=" + request.expectedResultSHA256)).status).toBe(404)
  expect((await send("POST", endpoint, "{}")).status).toBe(405)
})
test("branch creation rejects malformed, oversized and authority-bearing input before allocating", async () => {
  const endpoint = route + "/branches"
  for (const body of ["{", new Uint8Array([255]), JSON.stringify({ ...request, approved: true }), JSON.stringify({ ...request, path: "../private" })]) expect((await send("POST", endpoint, body)).status).toBe(400)
  expect((await send("POST", endpoint, " ".repeat(4097))).status).toBe(413)
  expect((await send("POST", endpoint + "?retry=1", JSON.stringify(request))).status).toBe(400)
  expect((await send("DELETE", endpoint)).status).toBe(405)
  expect((await send("POST", endpoint, JSON.stringify(request))).status).toBe(404)
  expect(existsSync(path.join(workspacePaths(workspace.id).codexHome, "harness-branch-actions"))).toBe(false)
  expect(models).toBe(0); expect([...g.workers.values()].every(worker => !(worker as any).rpc)).toBe(true)
})
test("branch origin retains authentication and never invents history for an ordinary workspace", async () => {
  expect((await fetch(base + root + "/branch-origin")).status).toBe(401)
  expect((await fetch(base + root + "/branch-origin", { headers: { ...headers, origin: "http://example.invalid" } })).status).toBe(403)
  expect((await send("GET", root + "/branch-origin")).status).toBe(404)
  expect((await send("GET", root + "/branch-origin?path=private")).status).toBe(400)
  expect((await send("POST", root + "/branch-origin", "{}")).status).toBe(405)
  expect(models).toBe(0)
})
test("branch catalogs, action history and origin details have bounded read-only routes", async () => {
  const runs = root + `/threads/${thread}/branch-runs`, history = route + "/branches", details = root + "/branch-origin/details"
  const catalog = await send("GET", runs)
  expect(catalog.status).toBe(200); expect(await catalog.json()).toEqual({ runs: [], nextOffset: null, unavailable: 0 })
  const actions = await send("GET", history)
  expect(actions.status).toBe(200); expect(await actions.json()).toEqual({ entries: [], nextOffset: null })
  for (const endpoint of [runs, history]) for (const query of ["?offset=-1", "?offset=01", "?offset=0&offset=1", "?approved=true"]) expect((await send("GET", endpoint + query)).status).toBe(400)
  expect((await send("POST", runs, "{}")).status).toBe(405)
  expect((await send("GET", details)).status).toBe(404)
  expect((await send("GET", details + "?path=private")).status).toBe(400)
  expect((await send("POST", details, "{}")).status).toBe(405)
  expect(models).toBe(0); expect([...g.workers.values()].every(worker => !(worker as any).rpc)).toBe(true)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
