// 真实Gateway/Codex repro命令，不启动模型回合；上游请求必须始终为0。
import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const ROOT = path.resolve(import.meta.dir, "../../.."), data = mkdtempSync(path.join(ROOT, ".cache/data-profile-http-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "synthetic-profile-key"
let upstreamRequests = 0
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { upstreamRequests++; return new Response("unexpected model request", { status: 500 }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http"), { paths } = await import("../src/config"), { WorkspaceWorker } = await import("../src/worker")
const g = startGateway({ port: 0 }), base = `http://127.0.0.1:${g.server.port}`, headers = { origin: base, cookie: `ks_session=${g.session}` }
const call = (method: string, route: string, body?: unknown) => fetch(base + route, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
const endpoint = (id: string, name: string, q = "") => `/api/workspaces/${id}/files/inputs/${encodeURIComponent(name)}/data-profile${q ? "?" + q : ""}`
const upload = (id: string, name: string, bytes: string | Buffer) => fetch(`${base}/api/workspaces/${id}/files/inputs?name=${encodeURIComponent(name)}`, { method: "POST", headers, body: bytes })
async function ready(id: string, name: string, first?: any) {
  const initial = first ?? await (await call("GET", endpoint(id, name, "refresh=1"))).json()
  expect(initial).toHaveProperty("jobId")
  const started = Date.now()
  for (;;) {
    const response = await call("GET", endpoint(id, name, "jobId=" + initial.jobId)), body: any = await response.json()
    expect(response.status).toBe(body.status === "pending" ? 202 : 200)
    if (body.status !== "pending") return body
    if (Date.now() - started > 90000) throw Error("profile did not complete")
    await Bun.sleep(30)
  }
}
let workspace: string, firstJob: any
beforeAll(async () => {
  workspace = (await (await call("POST", "/api/workspaces", { name: "画像" })).json()).id
  for (const name of ["synthetic_panel_predictors.csv", "synthetic_panel_outcomes.csv"]) expect((await upload(workspace, name, readFileSync(path.join(ROOT, "engine/tests/fixtures", name)))).status).toBe(201)
})
afterAll(async () => { for (const worker of g.workers.values()) await worker.stopAndWait(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

test("两CSV经真实repro执行得到48/50画像，原输入不改且没有模型请求", async () => {
  for (const [name, rows] of [["synthetic_panel_predictors.csv", 48], ["synthetic_panel_outcomes.csv", 50]] as const) {
    const input = path.join(data, "workspaces", workspace, "inputs", name), before = readFileSync(input)
    const response = await call("GET", endpoint(workspace, name, "refresh=1")), pending: any = await response.json()
    expect(response.status).toBe(202); expect(pending.status).toBe("pending")
    const body = await ready(workspace, name, pending)
    expect(body.status).toBe("ready"); expect(body.profile.table.rows).toBe(rows); expect(body.profile.scope).toMatchObject({ kind: "full", observedRows: rows, populationRows: rows })
    expect(body.profile.readDiagnostics.confirmedByUser).toBe(false); expect(body.profile.evidence.sourceAuthentication).toBe("unverified")
    expect(body.binding.inputSHA256).toBe(body.profile.inputSHA256); expect(body.binding.readSpecHash).toBe(body.profile.readSpecHash)
    expect(readFileSync(input)).toEqual(before); expect(upstreamRequests).toBe(0)
    if (rows === 48) firstJob = pending
  }
}, 180000)

test("现Host/Origin/认证保护与新query/name校验实际拒绝", async () => {
  const route = endpoint(workspace, "synthetic_panel_predictors.csv")
  expect((await fetch(base + route)).status).toBe(401)
  expect((await fetch(base + route, { headers: { ...headers, origin: "http://outside.invalid" } })).status).toBe(403)
  expect((await fetch(base + route, { headers: { ...headers, host: "outside.invalid" } })).status).toBe(403)
  for (const q of ["bad=1", "refresh=1&refresh=1", "column=x&column=x", "section=unknown"]) expect((await call("GET", endpoint(workspace, "synthetic_panel_predictors.csv", q))).status).toBe(400)
  const traversal = `/api/workspaces/${workspace}/files/inputs/..%2Fsynthetic_panel_predictors.csv/data-profile`
  expect((await call("GET", traversal)).status).toBe(400)
  expect(upstreamRequests).toBe(0)
})

test("真实超过统计上限的CSV明确sample范围，观测唯一不升级全表主键", async () => {
  const text = "unit_id,x\n" + Array.from({ length: 20005 }, (_, i) => `${i + 1},${i % 17}`).join("\n") + "\n"
  expect((await upload(workspace, "sample.csv", text)).status).toBe(201)
  const body = await ready(workspace, "sample.csv")
  expect(body.status).toBe("ready"); expect(body.profile.table.rows).toBe(20005)
  expect(body.profile.scope).toMatchObject({ kind: "sample", observedRows: 20000, populationRows: 20005, strategy: "evenly_spaced_v1" })
  expect(body.profile.keyCandidates.find((k: any) => k.columns.join() === "unit_id")).toMatchObject({ observedUnique: true, fullTableUnique: null })
  expect(upstreamRequests).toBe(0)
}, 120000)

test("含引号与shell片段的文件名仍只作为argv数据读取", async () => {
  const name = "literal';touch pwned;'.csv"
  expect((await upload(workspace, name, "x\n1\n2\n")).status).toBe(201)
  const body = await ready(workspace, name)
  expect(body.status).toBe("ready"); expect(body.binding.inputName).toBe(name); expect(body.profile.table.rows).toBe(2)
  const worker = g.workers.get(workspace)!
  expect(existsSync(path.join(worker.paths.repro, "pwned"))).toBe(false); expect(existsSync(path.join(worker.paths.outputs, "pwned"))).toBe(false)
  expect(upstreamRequests).toBe(0)
}, 120000)

test("真实profile按列读取不刷其它section，删除后旧job失效", async () => {
  const response = await call("GET", endpoint(workspace, "synthetic_panel_predictors.csv", "jobId=" + firstJob.jobId + "&column=unit_id&section=columns")), body: any = await response.json()
  expect(response.status).toBe(200); expect(body.profile.columns.map((c: any) => c.name)).toEqual(["unit_id"])
  expect(body.profile).not.toHaveProperty("keyCandidates"); expect(body.profile.readDiagnostics.warningOmissionReason).toBe("column_selection")
  expect((await call("DELETE", `/api/workspaces/${workspace}/files/inputs/synthetic_panel_predictors.csv`)).status).toBe(200)
  const stale = await call("GET", endpoint(workspace, "synthetic_panel_predictors.csv", "jobId=" + firstJob.jobId))
  expect(stale.status).toBe(409); expect((await stale.json()).code).toBe("profile_stale")
})

test("合成Excel先409，确认后就绪，同sheet改文本参数使旧job拒绝", async () => {
  const source = path.join(data, "book.xlsx")
  const fixture = spawnSync(paths.python, ["-I", "-B", "-c", "from openpyxl import Workbook;import sys;w=Workbook();s=w.active;s.title='Data';s.append(['unit_id','year','x']);s.append([1,2020,3]);s.append([2,2021,4]);w.save(sys.argv[1])", source], { encoding: "utf8" })
  expect(fixture.status).toBe(0); expect((await upload(workspace, "book.xlsx", readFileSync(source))).status).toBe(201)
  expect((await call("GET", endpoint(workspace, "book.xlsx"))).status).toBe(409)
  for (let i = 0; i < 1000; i++) {
    const files: any = await (await call("GET", `/api/workspaces/${workspace}/files`)).json()
    if (files.inputs.find((f: any) => f.path === "book.xlsx")?.read?.status !== "profiling") break
    await Bun.sleep(30)
  }
  const spec = { sheet: "Data", headerRows: 1, nameRow: 1, namesMode: "row", footerRows: 0, textColumnIndexes: [] as number[] }
  expect((await call("PUT", `/api/workspaces/${workspace}/files/inputs/book.xlsx/read-spec`, spec)).status).toBe(200)
  const old = await ready(workspace, "book.xlsx")
  expect(old.status).toBe("ready"); expect(old.profile.table.rows).toBe(2); expect(old.profile.readDiagnostics.confirmedByUser).toBe(true)
  expect((await call("PUT", `/api/workspaces/${workspace}/files/inputs/book.xlsx/read-spec`, { ...spec, textColumnIndexes: [0] })).status).toBe(200)
  const rejected = await call("GET", endpoint(workspace, "book.xlsx", "jobId=" + old.jobId))
  expect(rejected.status).toBe(409); expect((await rejected.json()).code).toBe("profile_stale")
  const current = await ready(workspace, "book.xlsx"); expect(current.status).toBe("ready")
  expect(current.binding.confirmationSHA256).not.toBe(old.binding.confirmationSHA256); expect(current.binding.readSpecHash).not.toBe(old.binding.readSpecHash)
  expect(upstreamRequests).toBe(0)
}, 180000)

test("真实repro档案拒绝写原输入，profile完成不主动发files.changed", async () => {
  const worker = g.workers.get(workspace)!, input = path.join(data, "workspaces", workspace, "inputs", "synthetic_panel_outcomes.csv"), original = readFileSync(input)
  await worker.ensure()
  const denied = await (worker as any).exec([paths.python, "-c", "from pathlib import Path;import sys;Path(sys.argv[1]).write_text('changed')", input], worker.paths.repro, 10000)
  expect(denied.exitCode).not.toBe(0); expect(readFileSync(input)).toEqual(original)
  const events: any[] = [], unsubscribe = worker.subscribe(e => events.push(e))
  try { expect((await ready(workspace, "synthetic_panel_outcomes.csv")).status).toBe("ready") } finally { unsubscribe() }
  expect(events.filter(e => e.type === "files.changed")).toEqual([]); expect(upstreamRequests).toBe(0)
}, 120000)

test("旧exec未返且新job失败时workspace仍409，源删除后迟到完成不复建workspace", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(WorkspaceWorker.prototype, "profileDataInput")
  expect(typeof descriptor?.value).toBe("function")
  const isolated = (await (await call("POST", "/api/workspaces", { name: "生命周期" })).json()).id
  expect((await upload(isolated, "hold.csv", "x\n1\n")).status).toBe(201)
  let release!: () => void, returned!: () => void, count = 0
  const ended = new Promise<void>(resolve => { returned = resolve })
  WorkspaceWorker.prototype.profileDataInput = async () => {
    count++; if (count === 1) { await new Promise<void>(resolve => { release = resolve }); returned() }
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false }
  }
  try {
    const old: any = await (await call("GET", endpoint(isolated, "hold.csv", "refresh=1"))).json()
    const input = path.join(data, "workspaces", isolated, "inputs", "hold.csv"); chmodSync(input, 0o644); writeFileSync(input, "x\n2\n")
    const failed = await ready(isolated, "hold.csv"); expect(failed.status).toBe("failed")
    expect((await call("DELETE", `/api/workspaces/${isolated}`)).status).toBe(409)
    expect((await call("DELETE", `/api/workspaces/${isolated}/files/inputs/hold.csv`)).status).toBe(200)
    expect((await call("DELETE", `/api/workspaces/${isolated}`)).status).toBe(409)
    expect((await call("GET", endpoint(isolated, "hold.csv", "jobId=" + old.jobId))).status).toBe(409)
    release(); await ended; await Bun.sleep(10)
    expect((await call("DELETE", `/api/workspaces/${isolated}`)).status).toBe(200)
    await Bun.sleep(10); expect(existsSync(path.join(data, "workspaces", isolated))).toBe(false)
  } finally { Object.defineProperty(WorkspaceWorker.prototype, "profileDataInput", descriptor!); release?.() }
  expect(upstreamRequests).toBe(0)
}, 120000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
