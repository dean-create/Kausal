import { afterAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/verifications-http-"))
process.env.DEEPSEEK_API_KEY = "synthetic-only"
let models = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { models++; return Response.json({ error: "unexpected model request" }, { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http"), { createWorkspace } = await import("../src/workspaces")
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, workspace = createWorkspace("verification HTTP"), thread = randomUUID(), run = randomUUID()
const root = `/api/workspaces/${workspace.id}/threads/${thread}`, headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const send = (method: string, route: string, body?: BodyInit) => fetch(base + route, { method, headers, body })
afterAll(async () => { for (const worker of g.workers.values()) await worker.stopAndWait(); g.dropEventStreams(); g.stop(); upstream.stop(true) })
test("verification candidate index is bounded and read-only without a Native session", async () => {
  const response = await send("GET", root + "/verification-runs")
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ runs: [], nextOffset: null })
  expect(models).toBe(0); expect([...g.workers.values()].every(w => !(w as any).rpc)).toBe(true)
})
test("verification HTTP refuses extra or ambiguous query, malformed bodies and oversize before execution", async () => {
  for (const query of ["?offset=-1", "?offset=01", "?offset=0&offset=1", "?path=../private"]) expect((await send("GET", root + "/verification-runs" + query)).status).toBe(400)
  const route = root + `/runs/${run}/verifications`
  expect((await send("POST", route, " ".repeat(4097))).status).toBe(413)
  expect((await send("POST", route, new Uint8Array([255]))).status).toBe(400)
  expect((await send("POST", route, "{")).status).toBe(400)
  expect((await send("GET", route + "?checks=all")).status).toBe(400)
  expect((await send("DELETE", route)).status).toBe(405)
  expect((await send("POST", route, JSON.stringify({ expectedResultSHA256: "a".repeat(64), checks: [], tol: 1e9 }))).status).toBe(400)
  expect(models).toBe(0)
})
test("verification routes retain authentication and return missing instead of inventing a run", async () => {
  expect((await fetch(base + root + "/verification-runs")).status).toBe(401)
  expect((await send("GET", root + `/runs/${run}/verifications/${randomUUID()}`)).status).toBe(404)
  expect(models).toBe(0)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
