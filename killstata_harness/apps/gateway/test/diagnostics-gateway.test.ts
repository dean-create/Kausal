// Production routing with synthetic private records; no Native or model turn.
import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
test("诊断真实HTTP只读、沿用认证、默认导出无原文且版本变化409", async () => {
  const root = path.resolve(import.meta.dir, "../../.."), before = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(root, ".cache/s11-http-"))
  const { startGateway } = await import("../src/http"), { createWorkspace, workspacePaths } = await import("../src/workspaces")
  const workspaceId = createWorkspace("合成诊断").id, w = workspacePaths(workspaceId), thread = randomUUID(), turn = randomUUID()
  const rawSecret = "PRIVATE_CELL_9182 sk-SYNTHETIC_DIAGNOSTICS_SECRET /private/person.csv"
  fs.mkdirSync(path.join(w.root, "outcomes"), { mode: 0o700 })
  const file = path.join(w.root, "outcomes", thread + ".jsonl"), row = { at: 10, kind: "turn_completed", threadId: thread, turnId: turn, status: "failed", commands: 3, tokenSource: "codex_context", tokens: 120, activeSeconds: 2, waitingSeconds: 1, message: rawSecret, extra: { answers: [rawSecret] } }
  fs.writeFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 })
  const hash = () => createHash("sha256").update(fs.readFileSync(file)).digest("hex"), initial = hash()
  const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, route = `${base}/api/workspaces/${workspaceId}/threads/${thread}/diagnostics?turnId=${turn}`, headers = { origin: base, cookie: `ks_session=${g.session}` }
  const exportRoute = `${base}/api/workspaces/${workspaceId}/threads/${thread}/diagnostics/export?turnId=${turn}`
  try {
    expect((await fetch(route)).status).toBe(401)
    expect((await fetch(route, { headers: { ...headers, origin: "https://outside.invalid" } })).status).toBe(403)
    const response = await fetch(route, { headers }); expect(response.status).toBe(200)
    const view: any = await response.json(); expect(view.scope).toEqual({ workspaceId, threadId: thread, turnId: turn }); expect(view.observed.turn.commands).toBe(3)
    expect(g.workers.size).toBe(0); expect(hash()).toBe(initial)
    const download = await fetch(exportRoute, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ snapshotId: view.snapshotId }) })
    expect(download.status).toBe(200); const payload = await download.json(); expect(payload).toEqual(view.exportPreview)
    const text = JSON.stringify(payload); for (const forbidden of [rawSecret, "PRIVATE_CELL_9182", workspaceId, thread, turn, view.snapshotId]) expect(text).not.toContain(forbidden)
    expect(hash()).toBe(initial); expect(g.workers.size).toBe(0)
    fs.appendFileSync(file, JSON.stringify({ ...row, at: 11 }) + "\n")
    const changed = await fetch(exportRoute, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ snapshotId: view.snapshotId }) })
    expect(changed.status).toBe(409); expect(await changed.text()).not.toContain(rawSecret); expect(g.workers.size).toBe(0)
  } finally {
    await g.closeMethodChecks(); for (const worker of g.workers.values()) await worker.stopAndWait(); g.stop()
    if (before === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = before
  }
})

test("ObservationRecorder 与 exportDiagnostics 产出严格符合 s11-a@1 闭白名单（供 mine_v2 离线消费）", async () => {
  const root = path.resolve(import.meta.dir, "../../.."), before = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(root, ".cache/s11-gw-"))
  const { startGateway } = await import("../src/http"), { createWorkspace, workspacePaths } = await import("../src/workspaces")
  const { ObservationRecorder } = await import("../src/observations"), { appendOutcome } = await import("../src/outcomes")
  const workspaceId = createWorkspace("观测契约").id, w = workspacePaths(workspaceId), thread = randomUUID(), turn = randomUUID()
  appendOutcome(w, { at: 100, kind: "turn_completed", threadId: thread, turnId: turn, status: "completed", commands: 1, activeSeconds: 2, waitingSeconds: 1 })
  const rec = new ObservationRecorder(w)
  expect(rec.record({ threadId: thread, turnId: turn, source: { kind: "turn", id: turn }, event: "turn", phase: "started", payload: { collector: "complete", features: ["trusted_state_v1", "upstream_output_limit_v1"] } })).toBe(true)
  expect(rec.record({ threadId: thread, turnId: turn, source: { kind: "turn", id: turn }, event: "turn", phase: "terminal", payload: { collector: "complete", status: "completed", features: ["trusted_state_v1", "upstream_output_limit_v1"] } })).toBe(true)
  expect(rec.record({ threadId: thread, turnId: turn, source: { kind: "rpc", rpcInstanceId: randomUUID(), requestId: "r1", method: "item/tool/call" }, event: "trusted_read", phase: "returned", payload: { api: "research_state", readSHA256: "a".repeat(64) } })).toBe(true)
  const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, headers = { origin: base, cookie: `ks_session=${g.session}` }
  try {
    const viewRes = await fetch(`${base}/api/workspaces/${workspaceId}/threads/${thread}/diagnostics`, { headers })
    expect(viewRes.status).toBe(200)
    const view: any = await viewRes.json()
    const expRes = await fetch(`${base}/api/workspaces/${workspaceId}/threads/${thread}/diagnostics/export`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ snapshotId: view.snapshotId }),
    })
    expect(expRes.status).toBe(200)
    const exp: any = await expRes.json()
    expect(Object.keys(exp).sort()).toEqual(["candidateCauses", "coverage", "environment", "modelAlias", "observed", "reproducedEvidence", "ruleVersion", "schema", "selection", "version", "versions"])
    expect(exp.schema).toBe("killstata_diagnostics_export")
    expect(exp.version).toBe(1)
    expect(exp.ruleVersion).toBe("s11-a@1")
    expect(exp.versions.historicalRuntime).toBe("unknown")
    expect(exp.observed.usage.rawRequestsVerified).toBe(false)
    expect(exp.observed.observations.coverage).toBe("complete")
    expect(exp.observed.observations.counts.trustedStateReads).toBe(1)
    expect(exp.reproducedEvidence).toEqual([])
    expect(exp.candidateCauses.every((c: any) => c.evidenceLevel === "candidate")).toBe(true)
    const serialized = JSON.stringify(exp)
    expect(serialized).not.toContain(workspaceId)
    expect(serialized).not.toContain(thread)
    expect(serialized).not.toContain(turn)
  } finally {
    await g.closeMethodChecks(); for (const worker of g.workers.values()) await worker.stopAndWait(); g.stop()
    if (before === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = before
  }
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
