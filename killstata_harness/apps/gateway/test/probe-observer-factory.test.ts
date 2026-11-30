import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { CapturedTarget } from "../src/probe-target"
import { startAdapter, type ProbeWireObserver } from "../../../packages/model-adapter/src/server"
import { parseCodexServerVersion } from "../../../packages/codex-client/src/identity"

const services: { stop(force?: boolean): unknown }[] = []
afterEach(() => { for (const service of services.splice(0)) service.stop(true) })

test("私有factory固定透传observer，close/双guard保持且不启动Native", async () => {
  const workers: FakeWorker[] = []
  class FakeWorker {
    ensures = 0; closed = 0
    constructor(readonly id: string, readonly adapter: { url: string; token: string }, readonly options: unknown) { workers.push(this) }
    async ensure() { this.ensures++ }
    async closeProbeAndWait() { this.closed++ }
  }
  // Exercise the actual factory body with only the Native-owning constructor replaced.
  const raw = readFileSync(path.join(import.meta.dir, "../src/probe-worker.ts"), "utf8"), source = raw.replace(/^import .*\n/gm, "").replace(/^export /gm, "")
  if (source.includes("import ")) throw Error("Factory import layout changed")
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const startProbeWorker = new Function("randomUUID", "startAdapter", "parseCodexServerVersion", "WorkspaceWorker", body + "\nreturn startProbeWorker;")(randomUUID, startAdapter, parseCodexServerVersion, FakeWorker) as typeof import("../src/probe-worker").startProbeWorker
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response('data: {"choices":[{"index":0,"delta":{"content":"fixed"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}\n\ndata: [DONE]\n\n') } }); services.push(upstream)
  const wires: string[] = [], terminals: string[] = []
  const observer: ProbeWireObserver = { sent(meta, encoded) { wires.push(encoded) }, finished(meta, terminal) { terminals.push(terminal.outcome) } }
  const target: CapturedTarget = { availability: "available", providerId: "deepseek", bindingId: "a".repeat(64), modelId: "synthetic-model", expectedCodexVersion: "0.166.0", deniedRoots: [],
    upstream: { baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: "synthetic-factory-observer", model: "synthetic-model" }, isCurrent: () => true }
  const handle = await startProbeWorker(target, { probeObserve: observer }), worker = workers.at(-1)!
  try {
    expect(worker.options).toEqual({ purpose: "probe" }); expect(worker.ensures).toBe(1)
    const response = await fetch(worker.adapter.url + "/responses", { method: "POST", headers: { authorization: "Bearer " + worker.adapter.token, "content-type": "application/json" }, body: JSON.stringify({ model: "synthetic-model", input: [{ role: "user", content: "fixed factory challenge" }] }) })
    expect(await response.text()).toContain("response.completed"); expect(wires).toHaveLength(1); expect(terminals).toEqual(["completed"])
    await handle.close(); expect(worker.closed).toBe(1); expect(handle.close()).toBe(handle.close()); expect(wires).toHaveLength(1)
  } finally { await handle.close() }
})
