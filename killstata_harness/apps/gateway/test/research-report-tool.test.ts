import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as child from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { REPORT_FILE_NAMES, type ReportRequest } from "../../../packages/contract/src"
import type { ManagedExec, ManagedRunScope } from "../src/managed-run"
import type { WorkspacePaths } from "../src/workspaces"

const own = path.resolve(import.meta.dir, "../../../.cache/model-report-tool-tests"), sha = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex")
const previous = Object.fromEntries(["KILLSTATA_DATA_DIR", "KILLSTATA_RUNTIME_DIR", "KILLSTATA_PYTHON"].map(key => [key, process.env[key]]))
let paths: typeof import("../src/config").paths, service: typeof import("../src/reports"), originalEngine: string
const guards = [spyOn(Bun, "spawn"), spyOn(Bun, "spawnSync"), spyOn(child, "spawn"), spyOn(child, "spawnSync"), spyOn(child, "exec"), spyOn(child, "execSync"), spyOn(child, "execFile"), spyOn(child, "execFileSync"), spyOn(child, "fork"), spyOn(globalThis, "fetch")]
for (const guard of guards) guard.mockImplementation((() => { throw Error("forbidden execution/network") }) as any)
beforeAll(async () => {
  fs.mkdirSync(own, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = path.join(own, "data")
  process.env.KILLSTATA_RUNTIME_DIR = path.join(own, "runtime")
  process.env.KILLSTATA_PYTHON = path.join(own, "python-must-not-execute")
  paths = (await import("../src/config")).paths; originalEngine = paths.engine
  service = await import("../src/reports")
})
afterAll(() => {
  try { expect(guards.map(guard => guard.mock.calls.length)).toEqual(guards.map(() => 0)) }
  finally {
    for (const guard of guards) guard.mockRestore()
    if (paths) paths.engine = originalEngine
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
})
async function api() {
  const file = path.resolve(import.meta.dir, "../src/research-report-tool.ts")
  expect(fs.existsSync(file), "new model report module is not implemented").toBe(true)
  return import(file) as Promise<typeof import("../src/research-report-tool")>
}
function fixture() {
  const base = fs.mkdtempSync(path.join(own, "fixture-")), root = path.join(base, randomUUID())
  const w: WorkspacePaths = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const dir of Object.values(w)) fs.mkdirSync(dir, { recursive: true })
  const engine = path.join(base, "engine"); fs.mkdirSync(path.join(engine, "src/killstata_econometrics_engine"), { recursive: true })
  for (const name of ["pyproject.toml", "requirements.lock", "src/killstata_econometrics_engine/managed_execution.py", "src/killstata_econometrics_engine/report_export.py"]) fs.writeFileSync(path.join(engine, name), "# synthetic renderer identity; no execution\n")
  paths.engine = engine
  const id = randomUUID(), threadId = randomUUID(), frozen = path.join(w.deliveries, id, "files"), model = path.join(frozen, "models/main.json")
  fs.mkdirSync(path.dirname(model), { recursive: true })
  const raw = Buffer.from(JSON.stringify({ schema_version: 1, label: "historical synthetic model", coefficients: { names: ["x"], estimate: [1] } }) + "\n")
  fs.writeFileSync(model, raw)
  const delivery = { id, threadId, createdAt: 1, files: [{ path: "models/main.json", role: "result", size: raw.length, sha256: sha(raw) }], ledger: { mainResult: "models/main.json" } }
  const manifest = path.join(w.deliveries, id + ".json"); fs.writeFileSync(manifest, JSON.stringify(delivery) + "\n")
  const report: ReportRequest = { title: "标准表图", interpretation: "opaque-token-canary <script>not authority</script>", limitations: "调用方文字", precision: 4, uncertainty: "ci", stars: false, models: [{ path: "models/main.json", label: "历史已发布结果", role: "main" }] }
  const scope: Pick<ManagedRunScope, "threadId" | "turnId" | "mode" | "isCurrent"> = { threadId, turnId: randomUUID(), mode: "default", isCurrent: () => true }
  return { w, id, threadId, model, manifest, frozen, raw, delivery, report, scope, calls: 0 }
}
type Fixture = ReturnType<typeof fixture>
const wrapper = (f: Fixture) => ({ deliveryId: f.id, report: structuredClone(f.report) })
function fake(f: Fixture): ManagedExec {
  return async (command, cwd, env, timeout) => {
    f.calls++
    expect(command.slice(0, 4)).toEqual([paths.python, "-P", "-m", "killstata_econometrics_engine.report_export"])
    const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!, request = JSON.parse(fs.readFileSync(manifest, "utf8"))
    expect(cwd).toBe(path.dirname(output)); expect(timeout).toBe(600000)
    expect(env.PYTHONPATH).toBe(path.join(path.dirname(manifest), "code/src"))
    expect(fs.readFileSync(path.join(path.dirname(manifest), request.models[0].file))).toEqual(f.raw)
    expect(fs.statSync(manifest).mode & 0o777).toBe(0o444)
    fs.mkdirSync(output)
    const files = REPORT_FILE_NAMES.map(name => { const raw = Buffer.from("synthetic fixed renderer: " + name + "\n"); fs.writeFileSync(path.join(output, name), raw); return { path: name, sha256: sha(raw), bytes: raw.length } })
    return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ schema: "killstata_report_files", version: 1, exportId: request.exportId, files }), stderr: "opaque-token-canary " + f.w.root }
  }
}
function snapshot(root: string): unknown[] {
  if (!fs.existsSync(root)) return []
  const result: unknown[] = []
  const visit = (dir: string, prefix: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const rel = prefix + name, file = path.join(dir, name), stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) result.push([rel, "link", fs.readlinkSync(file)])
      else if (stat.isDirectory()) visit(file, rel + "/")
      else result.push([rel, stat.mode & 0o777, sha(fs.readFileSync(file))])
    }
  }
  visit(root, ""); return result
}
const published = (f: Fixture) => fs.existsSync(path.join(f.w.root, "reports")) ? fs.readdirSync(path.join(f.w.root, "reports")).filter(name => name.endsWith(".json")).sort() : []
async function failure(operation: () => Promise<unknown>) { try { await operation(); return undefined } catch (error) { return error } }

test("可信 expectedThreadId 在发布快照读取后、目录/exec前拒绝异线程；旧四参调用和历史同线程兼容", async () => {
  const f = fixture(), before = snapshot(f.w.deliveries)
  const rejected = await failure(() => service.createReport(f.w, f.id, f.report, fake(f), () => true, randomUUID()))
  expect(f.calls).toBe(0); expect(rejected).toBeInstanceOf(service.ReportsError)
  expect((rejected as InstanceType<typeof service.ReportsError>).code).toBe("report_missing")
  expect(fs.existsSync(path.join(f.w.root, "reports"))).toBe(false)
  expect(fs.existsSync(path.join(f.w.inputs, ".ks-reports"))).toBe(false)
  expect(snapshot(f.w.deliveries)).toEqual(before)
  const legacy = await service.createReport(f.w, f.id, f.report, fake(f))
  const historical = await service.createReport(f.w, f.id, f.report, fake(f), () => true, f.threadId)
  expect(legacy.threadId).toBe(f.threadId); expect(historical.threadId).toBe(f.threadId)
  expect(historical.id).not.toBe(legacy.id); expect(f.calls).toBe(2)
  expect(snapshot(f.w.deliveries)).toEqual(before)
})

test("闭 Schema 精确对齐冻结契约；短模型调用复用固定renderer/九文件，只回相对下载URL和短投影", async () => {
  const module = await api(), schema = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/research-report-schema.json"), "utf8"))
  expect(module.reportToolSpec.name).toBe("research_report")
  expect(module.reportToolSpec.inputSchema).toEqual(schema)
  const f = fixture(), before = snapshot(f.w.deliveries)
  const value = await module.createResearchReport(f.w, wrapper(f), f.scope, fake(f))
  expect(f.calls).toBe(1); expect(published(f)).toEqual([value.id + ".json"])
  expect(Object.keys(value).sort()).toEqual(["bundleUrl", "deliveryId", "files", "id", "notice"])
  expect(value.deliveryId).toBe(f.id); expect(value.files.map(item => item.path)).toEqual([...REPORT_FILE_NAMES])
  expect(value.bundleUrl).toBe(`/api/workspaces/${path.basename(f.w.root)}/reports/${value.id}/bundle`)
  for (const item of value.files) {
    expect(Object.keys(item).sort()).toEqual(["bytes", "path", "sha256", "url"])
    expect(item.url).toBe(`/api/workspaces/${path.basename(f.w.root)}/reports/${value.id}/files/${item.path}`)
    expect(sha(service.readReportFile(f.w, value.id, item.path).raw)).toBe(item.sha256)
  }
  expect(service.readReport(f.w, value.id)?.threadId).toBe(f.threadId)
  expect(JSON.stringify(value)).not.toContain(f.w.root); expect(JSON.stringify(value)).not.toContain("opaque-token-canary")
  expect(snapshot(f.w.deliveries)).toEqual(before)
})

test("wrapper/参数/线程/源/策略真正拒绝：每项0新exec/0新公开manifest，旧交付与旧报告bytes不变", async () => {
  const module = await api()
  const cases: [string, (f: Fixture, raw: any) => void, InstanceType<typeof service.ReportsError>["code"]][] = [
    ["wrapper extra policy", (_f, raw) => { raw.policy = { mode: "default" } }, "report_invalid"],
    ["missing report", (_f, raw) => { delete raw.report }, "report_invalid"],
    ["bad uuid", (_f, raw) => { raw.deliveryId = "../private-token" }, "report_invalid"],
    ["report extra", (_f, raw) => { raw.report.code = "must not execute" }, "report_invalid"],
    ["model extra", (_f, raw) => { raw.report.models[0].threadId = randomUUID() }, "report_invalid"],
    ["precision", (_f, raw) => { raw.report.precision = 13 }, "report_invalid"],
    ["role", (_f, raw) => { raw.report.models[0].role = "certified" }, "report_invalid"],
    ["duplicate path", (_f, raw) => { raw.report.models.push(raw.report.models[0]) }, "report_invalid"],
    ["escape path", (_f, raw) => { raw.report.models[0].path = "../outside.json" }, "report_invalid"],
    ["absolute path", (f, raw) => { raw.report.models[0].path = f.model }, "report_invalid"],
    ["unselected path", (_f, raw) => { raw.report.models[0].path = "unpublished.json" }, "report_invalid"],
    ["unpublished delivery", (_f, raw) => { raw.deliveryId = randomUUID() }, "report_missing"],
    ["foreign thread", f => { f.scope.threadId = randomUUID() }, "report_missing"],
    ["source hash", f => { fs.writeFileSync(f.model, Buffer.from(f.raw).fill(120)) }, "report_changed"],
    ["source missing", f => { fs.renameSync(f.model, f.model + ".withheld") }, "report_io"],
    ["source link", f => { fs.renameSync(f.model, f.model + ".saved"); fs.symlinkSync(f.model + ".saved", f.model) }, "report_changed"],
    ["plan policy", f => { f.scope.mode = "plan" }, "report_cancelled"],
    ["not current", f => { f.scope.isCurrent = () => false }, "report_cancelled"],
    ["pending turn", f => { f.scope.turnId = "pending" }, "report_cancelled"],
    ["callback throw", f => { f.scope.isCurrent = () => { throw Error("opaque-token-canary " + f.w.root) } }, "report_io"],
  ]
  for (const [name, change, code] of cases) {
    const f = fixture(), old = await service.createReport(f.w, f.id, f.report, fake(f)); f.calls = 0
    const raw = wrapper(f); change(f, raw)
    const oldDeliveries = snapshot(f.w.deliveries), oldReports = snapshot(path.join(f.w.root, "reports"))
    const rejected = await failure(() => module.createResearchReport(f.w, raw, f.scope, fake(f)))
    expect(rejected, name).toBeInstanceOf(service.ReportsError)
    expect((rejected as InstanceType<typeof service.ReportsError>).code, name).toBe(code)
    expect((rejected as Error).message, name).not.toContain(f.w.root)
    expect((rejected as Error).message, name).not.toContain("opaque-token-canary")
    expect(f.calls, name).toBe(0); expect(published(f), name).toEqual([old.id + ".json"])
    expect(snapshot(f.w.deliveries), name).toEqual(oldDeliveries)
    expect(snapshot(path.join(f.w.root, "reports")), name).toEqual(oldReports)
  }
})

test("存储期间失效0exec；exec已开始后取消/来源变更/异常均不发布新manifest，旧报告不变", async () => {
  const module = await api()
  for (const kind of ["before-exec", "cancel", "thread-change", "exec-error"]) {
    const f = fixture(), old = await service.createReport(f.w, f.id, f.report, fake(f)); f.calls = 0
    const oldReports = snapshot(path.join(f.w.root, "reports")); let alive = true
    f.scope.isCurrent = () => alive
    const write = fs.writeFileSync
    const intercept = kind === "before-exec" ? spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
      const result = (write as any)(file, ...args)
      if (typeof file === "string" && file.endsWith("/request.json")) alive = false
      return result
    }) as any) : undefined
    const exec: ManagedExec = async (...args) => {
      if (kind === "exec-error") { f.calls++; throw Error("opaque-token-canary " + f.w.root) }
      const result = await fake(f)(...args)
      await Promise.resolve()
      if (kind === "cancel") alive = false
      if (kind === "thread-change") fs.writeFileSync(f.manifest, JSON.stringify({ ...f.delivery, threadId: randomUUID() }) + "\n")
      return result
    }
    let rejected: unknown
    try { rejected = await failure(() => module.createResearchReport(f.w, wrapper(f), f.scope, exec)) } finally { intercept?.mockRestore() }
    expect(rejected, kind).toBeInstanceOf(service.ReportsError)
    expect((rejected as InstanceType<typeof service.ReportsError>).code, kind).toBe(kind === "thread-change" ? "report_changed" : kind === "exec-error" ? "report_io" : "report_cancelled")
    expect((rejected as Error).message, kind).not.toContain("opaque-token-canary")
    expect(f.calls, kind).toBe(kind === "before-exec" ? 0 : 1)
    expect(published(f), kind).toEqual([old.id + ".json"])
    expect(snapshot(path.join(f.w.root, "reports")), kind).toEqual(oldReports)
  }
})
