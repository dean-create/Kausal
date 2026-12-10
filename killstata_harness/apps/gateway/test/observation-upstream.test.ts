// Production adapter wiring, synthetic upstream and Worker identity; no Native.
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
test("实际sent只传meta，原会计次序保持且迟到terminal仍归原owner", async () => {
  const root = path.resolve(import.meta.dir, "../../.."), before = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(root, ".cache/upstream-observation-"))
  const trace: string[] = [], recorded: unknown[] = [], threadId = randomUUID(), turnId = randomUUID(); let release!: () => void
  const gate = new Promise<void>(yes => { release = yes })
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { trace.push("fetch"); await gate; return new Response('data: {"choices":[{"delta":{"content":"PRIVATE_MODEL_TEXT"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } }) } })
  const { startGateway } = await import("../src/http"), { createWorkspace } = await import("../src/workspaces")
  const g = startGateway({ port: 0, experiment: { providerId: "deepseek", upstream: { baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: "synthetic-key-only", model: "synthetic-model" }, accounting: { maxOutputTokens: 256, reserve() { trace.push("reserve") }, settle() { trace.push("settle") } }, controlDir: path.join(process.env.KILLSTATA_DATA_DIR, "control") } })
  const workspaceId = createWorkspace("上游观察夹具").id, base = `http://127.0.0.1:${g.server.port}`, headers = { origin: base, cookie: `ks_session=${g.session}` }
  await fetch(`${base}/api/workspaces/${workspaceId}/conventions`, { headers })
  const original = g.workers.get(workspaceId)!, worker = original as any
  worker.ownsThread = (id: string) => id === threadId; worker.usageRequestStarted = () => trace.push("usage_started"); worker.usageRequestFinished = () => trace.push("usage_finished")
  worker.observeUpstream = (...args: any[]) => { trace.push(args[0]); recorded.push(args) }
  let newOwnerEvents = 0
  try {
    const response = fetch(`http://127.0.0.1:${g.adapter.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${worker.adapter.token}`, "thread-id": threadId, "x-codex-turn-metadata": JSON.stringify({ turn_id: turnId }) }, body: JSON.stringify({ model: "ignored", input: [{ role: "user", content: [{ type: "input_text", text: "PRIVATE_PROMPT_CANARY" }] }], stream: true, max_output_tokens: 256 }) })
    const deadline = Date.now() + 2000
    while (!trace.includes("fetch") && Date.now() < deadline) await Bun.sleep(5)
    expect(trace).toContain("fetch")
    g.workers.set(workspaceId, { ownsThread: () => true, observeUpstream() { newOwnerEvents++ }, stop() {}, async stopAndWait() {} } as any)
    release(); await (await response).text()
    const settled = Date.now() + 1000; while (!trace.includes("terminal") && Date.now() < settled) await Bun.sleep(5)
    expect(trace).toEqual(["reserve", "usage_started", "observed", "sent", "fetch", "settle", "usage_finished", "terminal"])
    expect(newOwnerEvents).toBe(0); expect(JSON.stringify(recorded)).not.toContain("PRIVATE_PROMPT_CANARY"); expect(JSON.stringify(recorded)).not.toContain("PRIVATE_MODEL_TEXT")
    expect((recorded as any[]).every(args => args[1].threadId === threadId && args[1].turnId === turnId)).toBe(true)
  } finally {
    release(); await original.stopAndWait(); await g.closeMethodChecks(); g.stop(); upstream.stop(true)
    if (before === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = before
  }
}, 5000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
