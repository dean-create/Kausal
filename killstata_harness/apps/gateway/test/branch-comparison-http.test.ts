// 固定v2事实的独立副本；只替代分支thread创建，不发Native、模型或拟合。
import { afterAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const ROOT = path.resolve(import.meta.dir, "../../.."), savedData = process.env.KILLSTATA_DATA_DIR
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(ROOT, ".cache/branch-comparison-http-"))
process.env.DEEPSEEK_API_KEY = "synthetic-only"
let models = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { models++; return Response.json({ error: "unexpected model request" }, { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http"), { createWorkspace, workspacePaths } = await import("../src/workspaces")
const { ResearchBranchService } = await import("../src/research-branches"), { readCompletedManagedRun } = await import("../src/managed-run")
const { captureThreadInstructions } = await import("../src/codex-home"), { bindThreadInstructions } = await import("../src/instruction-snapshots"), { readLedger } = await import("../src/ledger")

// HTTP按data/workspaces寻址；普通clone helper的独立root布局不适用。
function parentFixture() {
  const original = JSON.parse(readFileSync(process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE ?? path.join(ROOT, ".cache/managed-v2-frozen-fixture.json"), "utf8"))
  const w = workspacePaths(path.basename(original.w.root))
  mkdirSync(path.dirname(w.root), { recursive: true, mode: 0o700 }); cpSync(original.w.root, w.root, { recursive: true, preserveTimestamps: true })
  const rebase = (value: any): boolean => {
    let changed = false
    if (value && typeof value === "object") for (const key of Object.keys(value)) {
      if (key === "workspaceRoot" && value[key] === original.w.root) { value[key] = w.root; changed = true }
      else if (rebase(value[key])) changed = true
    }
    return changed
  }
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name), stat = lstatSync(file)
      if (stat.isDirectory()) visit(file)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(readFileSync(file, "utf8"))
        if (rebase(value)) { chmodSync(file, 0o600); writeFileSync(file, JSON.stringify(value) + "\n"); chmodSync(file, stat.mode & 0o777) }
      }
    }
  }
  visit(path.join(w.inputs, ".ks-managed")); visit(path.join(w.codexHome, "harness-runs"))
  const receipt = readCompletedManagedRun(w, original.runId)!
  expect(receipt.version).toBe(2)
  return { w, receipt }
}
const { w: parent, receipt } = parentFixture()
let threads = 0
const service = new ResearchBranchService(parent, childId => ({
  async start() { threads++; const w = workspacePaths(childId), id = randomUUID(); bindThreadInstructions(w, id, captureThreadInstructions(w)); return id },
  async close() {},
}))
const preview = service.preview(receipt.threadId, receipt.runId, receipt.result.sha256)
const origin = await service.create(receipt.threadId, receipt.runId, { clientActionId: randomUUID(), expectedBasisSHA256: preview.basisSHA256, expectedResultSHA256: receipt.result.sha256, name: "HTTP comparison branch" })
const child = workspacePaths(origin.child.workspace.id), ordinary = createWorkspace("unrelated comparison workspace")
const request = { expectedBasisSHA256: origin.basisSHA256, runId: randomUUID(), expectedResultSHA256: "a".repeat(64) }
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, headers = { origin: base, cookie: `ks_session=${g.session}` }
const route = `/api/workspaces/${origin.child.workspace.id}/threads/${origin.child.threadId}/branch-comparison`, query = new URLSearchParams(request).toString()
const send = (endpoint = route, params = query, method = "GET") => fetch(base + endpoint + "?" + params, { method, headers })
afterAll(async () => {
  for (const worker of g.workers.values()) await worker.stopAndWait()
  g.dropEventStreams(); g.stop(); upstream.stop(true)
  if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = savedData
})

test("comparison GET returns the explicit incomplete selection from a real branch without granting execution", async () => {
  const before = readdirSync(child.codexHome).sort(), response = await send()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ schema: "killstata_branch_comparison", version: 1, branchId: origin.branchId, basisSHA256: origin.basisSHA256, parent: origin.source,
    childScope: { workspaceId: origin.child.workspace.id, threadId: origin.child.threadId }, selection: { runId: request.runId, expectedResultSHA256: request.expectedResultSHA256 }, status: "incomplete", child: null, comparison: null })
  expect(origin.creationGrantsExecution).toBe(false); expect(readLedger(child, origin.child.threadId)).toEqual([])
  expect(readdirSync(child.codexHome).sort()).toEqual(before)
  expect(threads).toBe(1); expect(models).toBe(0); expect([...g.workers.values()].every(w => !(w as any).rpc)).toBe(true)
})

test("comparison GET rejects missing, repeated, unknown and malformed selectors and other methods", async () => {
  const bad = ["", query + "&approved=true", query + "&path=private"]
  for (const key of Object.keys(request)) {
    const missing = new URLSearchParams(request); missing.delete(key); bad.push(missing.toString())
    bad.push(query + "&" + key + "=" + request[key as keyof typeof request])
    for (const value of ["", "bad", "../escape"]) { const malformed = new URLSearchParams(request); malformed.set(key, value); bad.push(malformed.toString()) }
  }
  for (const params of bad) {
    const response = await send(route, params)
    expect(response.status, params).toBe(400); expect(await response.json()).toMatchObject({ code: "branch_invalid" })
  }
  for (const method of ["POST", "PUT", "DELETE"]) expect((await send(route, query, method)).status).toBe(405)
  const changed = new URLSearchParams(request); changed.set("expectedBasisSHA256", "0".repeat(64))
  const stale = await send(route, changed.toString())
  expect(stale.status).toBe(409); expect(await stale.json()).toMatchObject({ code: "branch_changed" })
  expect(threads).toBe(1); expect(models).toBe(0); expect([...g.workers.values()].every(w => !(w as any).rpc)).toBe(true)
})

test("comparison GET retains authentication, Host, Origin and exact workspace/thread ownership", async () => {
  expect((await fetch(base + route + "?" + query)).status).toBe(401)
  expect((await fetch(base + route + "?" + query, { headers: { ...headers, origin: "http://example.invalid" } })).status).toBe(403)
  expect((await fetch(base + route + "?" + query, { headers: { ...headers, host: "example.invalid" } })).status).toBe(403)
  for (const endpoint of [route.replace(origin.child.threadId, randomUUID()), route.replace(origin.child.workspace.id, ordinary.id), route.replace(origin.child.workspace.id, path.basename(parent.root)), route.replace(origin.child.workspace.id, randomUUID())]) {
    const response = await send(endpoint)
    expect(response.status).toBe(404); expect(await response.text()).not.toContain(parent.root)
  }
  expect(readLedger(child, origin.child.threadId)).toEqual([])
  expect(threads).toBe(1); expect(models).toBe(0); expect([...g.workers.values()].every(w => !(w as any).rpc)).toBe(true)
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
