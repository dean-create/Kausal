import { afterAll, expect, test, spyOn } from "bun:test"
import { mkdtempSync } from "node:fs"
import path from "node:path"
import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/interaction-body-http-"))
process.env.KILLSTATA_DATA_DIR = data
process.env.DEEPSEEK_API_KEY = "synthetic-local-only"
const { startGateway } = await import("../src/http"), { createWorkspace } = await import("../src/workspaces"), { WorkspaceWorker } = await import("../src/worker")
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, workspace = createWorkspace("bounded interaction fixture"), received: unknown[] = []
const reply = spyOn(WorkspaceWorker.prototype, "reply").mockImplementation((_id, body) => { received.push(body) })
const endpoint = `${base}/api/workspaces/${workspace.id}/interactions/11111111-1111-4111-8111-111111111111`
const send = (body: BodyInit) => fetch(endpoint, { method: "POST", headers: { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }, body })
afterAll(async () => { reply.mockRestore(); for (const worker of g.workers.values()) await worker.stopAndWait(); g.dropEventStreams(); g.stop() })
test("HTTP rejects oversize and invalid encoding before replying to an interaction", async () => {
  expect((await send(JSON.stringify({ kind: "answers", answers: { q: ["x".repeat(65536)] } }))).status).toBe(413)
  expect((await send(new Uint8Array([123,34,97,34,58,34,255,34,125]))).status).toBe(400)
  expect(received).toEqual([])
  const value = { kind: "answers", answers: { q: ["  原文😀\n" + "x".repeat(4000)] } }
  expect((await send(JSON.stringify(value))).status).toBe(200); expect(received).toEqual([value])
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
