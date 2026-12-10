// Authenticated production routing, no probe/model turn is started here.
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
test("能力路由沿用本机认证；评测Gateway拒额外探针而不触会计", async () => {
  const root = path.resolve(import.meta.dir, "../../.."), before = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(root, ".cache/capability-routing-"))
  const { startGateway } = await import("../src/http")
  let accountingCalls = 0
  const g = startGateway({ port: 0, experiment: { providerId: "deepseek", upstream: { baseURL: "http://127.0.0.1:9/v1", apiKey: "synthetic-unused-key", model: "synthetic-capability" }, accounting: { maxOutputTokens: 256, reserve() { accountingCalls++ }, settle() { accountingCalls++ } }, controlDir: path.join(process.env.KILLSTATA_DATA_DIR, "control") } })
  const base = `http://127.0.0.1:${g.server.port}`, route = base + "/api/settings/capabilities/check", body = JSON.stringify({ bindingId: "a".repeat(64), expectedRevision: 0 })
  const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
  try {
    expect((await fetch(route, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body })).status).toBe(401)
    expect((await fetch(route, { method: "POST", headers: { ...headers, origin: "https://outside.invalid" }, body })).status).toBe(403)
    expect((await fetch(route, { method: "POST", headers: { ...headers, host: "outside.invalid" }, body })).status).toBe(403)
    const denied = await fetch(route, { method: "POST", headers, body })
    expect(denied.status).toBe(403); expect(await denied.json()).toEqual({ error: "当前评测批次未授权额外能力探针。", code: "capability_invalid" })
    expect((await fetch(route, { headers })).status).toBe(405)
    expect(accountingCalls).toBe(0)
  } finally {
    await g.closeMethodChecks(); g.stop()
    if (before === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = before
  }
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
