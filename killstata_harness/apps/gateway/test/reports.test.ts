import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { REPORT_FILE_NAMES, type ReportRequest } from "../../../packages/contract/src"
import type { ManagedExec } from "../src/managed-run"
import type { WorkspacePaths } from "../src/workspaces"
import { paths } from "../src/config"

const originalEngine = paths.engine
const own = path.join(paths.harnessRoot, ".cache/s06-report-service-20261115/runtime")
fs.mkdirSync(own, { recursive: true })
afterEach(() => { paths.engine = originalEngine })
const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const api = async () => { const file = path.resolve(import.meta.dir, "../src/reports.ts"); expect(fs.existsSync(file)).toBe(true); return import(file) }
function fixture() {
  const base = fs.mkdtempSync(path.join(own, "fixture-")), root = path.join(base, randomUUID())
  const w: WorkspacePaths = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const dir of Object.values(w)) fs.mkdirSync(dir, { recursive: true })
  const engine = path.join(base, "engine"); fs.mkdirSync(path.join(engine, "src/killstata_econometrics_engine"), { recursive: true })
  for (const name of ["pyproject.toml", "requirements.lock", "src/killstata_econometrics_engine/managed_execution.py", "src/killstata_econometrics_engine/report_export.py"]) fs.writeFileSync(path.join(engine, name), "# synthetic code identity; never executed\n")
  paths.engine = engine
  const id = randomUUID(), threadId = randomUUID(), frozen = path.join(w.deliveries, id, "files")
  fs.mkdirSync(path.join(frozen, "models"), { recursive: true })
  const raw = Buffer.from(JSON.stringify({ schema_version: 1, label: "旧合成模型", coefficients: { names: ["x"], estimate: [2.5] } }) + "\n")
  fs.writeFileSync(path.join(frozen, "models/main.json"), raw); fs.writeFileSync(path.join(frozen, "observed.json"), "{\"status\":\"completed\"}\n")
  const d = { id, threadId, title: "synthetic published fixture", files: [{ path: "models/main.json", role: "result", size: raw.length, sha256: hash(raw) }, { path: "observed.json", role: "result", size: 23, sha256: hash("{\"status\":\"completed\"}\n") }], ledger: { mainResult: "models/main.json" } }
  d.files[1]!.size = fs.statSync(path.join(frozen, "observed.json")).size
  const manifest = path.join(w.deliveries, id + ".json"); fs.writeFileSync(manifest, JSON.stringify(d))
  const request: ReportRequest = { title: "研究表", interpretation: "调用方解释", limitations: "未经独立核验", precision: 3, uncertainty: "se", stars: true, models: [{ path: "models/main.json", label: "自选标签", role: "exploratory" }] }
  return { w, id, threadId, frozen, manifest, d, raw, request, engine }
}
type Fixture = ReturnType<typeof fixture>
function fake(f: Fixture, edit?: (value: any, output: string, request: any) => void): ManagedExec {
  return async (command, cwd, env, timeout) => {
    const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!, request = JSON.parse(fs.readFileSync(manifest, "utf8"))
    expect(command.slice(0, 4)).toEqual([paths.python, "-P", "-m", "killstata_econometrics_engine.report_export"])
    expect(Object.keys(env).sort()).toEqual(["MPLBACKEND", "MPLCONFIGDIR", "NUMBA_CACHE_DIR", "PATH", "PYTHONDONTWRITEBYTECODE", "PYTHONHASHSEED", "PYTHONPATH", "XDG_CACHE_HOME"])
    expect(env.PATH).toBe(path.dirname(paths.python) + ":/usr/bin:/bin"); expect(env.PYTHONPATH).toBe(path.join(f.w.inputs, ".ks-reports", request.exportId, "code/src")); expect(timeout).toBe(600_000)
    expect(fs.existsSync(path.join(f.w.codexHome, "harness-reports", request.exportId, "renderer.json"))).toBe(true)
    expect(fs.statSync(manifest).mode & 0o777).toBe(0o444); expect(fs.readFileSync(path.join(path.dirname(manifest), "model-0.json"))).toEqual(f.raw)
    expect(fs.statSync(path.join(path.dirname(manifest), "model-0.json")).mode & 0o777).toBe(0o444)
    expect(cwd).toBe(path.dirname(output)); expect(output).toBe(path.join(f.w.repro, "report-" + request.exportId, "files"))
    expect(request.models[0]).toMatchObject({ file: "model-0.json", sha256: hash(f.raw), bytes: f.raw.length, label: f.request.models[0]!.label, role: f.request.models[0]!.role })
    fs.mkdirSync(output)
    const value = { schema: "killstata_report_files", version: 1, exportId: request.exportId, files: REPORT_FILE_NAMES.map(name => {
      const raw = Buffer.from("fake render contract: " + name); fs.writeFileSync(path.join(output, name), raw); return { path: name, sha256: hash(raw), bytes: raw.length }
    }) }
    edit?.(value, output, request)
    return { exitCode: 0, stdout: JSON.stringify(value), stderr: "untrusted stderr must not leak", timedOut: false }
  }
}
function published(f: Fixture) { const p = path.join(f.w.root, "reports"); return fs.existsSync(p) ? fs.readdirSync(p).filter(n => n.endsWith(".json")) : [] }

test("显式冻结来源→固定导出合同→私有九文件→发布/列表/同Buffer下载；不改旧交付", async () => {
  const service = await api(), f = fixture(), original = fs.readFileSync(f.manifest)
  const record = await service.createReport(f.w, f.id, f.request, fake(f))
  expect(record).toMatchObject({ schema: "killstata_report", version: 1, workspaceId: path.basename(f.w.root), deliveryId: f.id, threadId: f.threadId, options: { title: "研究表" } })
  expect(record.rendererFingerprint).toHaveLength(64); expect(record.models[0]).toMatchObject({ path: "models/main.json", role: "exploratory", sha256: hash(f.raw), bytes: f.raw.length })
  expect(record.files.map((x: any) => x.path)).toEqual([...REPORT_FILE_NAMES]); expect(service.readReport(f.w, record.id)).toEqual(record)
  expect(service.listReports(f.w, f.id)).toEqual([record]); expect(service.listReports(f.w, randomUUID())).toEqual([])
  for (const name of REPORT_FILE_NAMES) { const downloaded = service.readReportFile(f.w, record.id, name); expect(Buffer.isBuffer(downloaded.raw)).toBe(true); expect(hash(downloaded.raw)).toBe(record.files.find((v: any) => v.path === name).sha256) }
  const second = await service.createReport(f.w, f.id, f.request, fake(f)); expect(second.id).not.toBe(record.id); expect(service.listReports(f.w, f.id)).toHaveLength(2)
  expect(fs.readFileSync(f.manifest)).toEqual(original); expect(fs.readFileSync(path.join(f.frozen, "models/main.json"))).toEqual(f.raw)
  expect(service.readReport(f.w, randomUUID())).toBeNull()
})

test("请求类型/未知字段/重复路径/未发布或越界模型在exec之前拒绝，错误不泄路径", async () => {
  const service = await api(); let calls = 0
  const never: ManagedExec = async () => { calls++; throw Error("must not execute") }
  for (const edit of [(r: any) => { r.extra = true }, (r: any) => { r.precision = true }, (r: any) => { r.models = [] }, (r: any) => { r.models.push(r.models[0]) }, (r: any) => { r.models[0].path = "../escape.json" }, (r: any) => { r.models[0].path = "not-published.json" }, (r: any) => { r.models[0].role = "certified" }, (r: any) => { r.title = "x".repeat(501) }]) {
    const f = fixture(), request = structuredClone(f.request); edit(request)
    try { await service.createReport(f.w, f.id, request, never); throw Error("accepted") } catch (e) { expect(e).toBeInstanceOf(service.ReportsError); expect((e as Error).message).not.toContain(f.w.root) }
    expect(published(f)).toEqual([])
  }
  const f = fixture(); await expect(service.createReport(f.w, randomUUID(), f.request, never)).rejects.toBeInstanceOf(service.ReportsError)
  await expect(service.createReport(f.w, "../wrong", f.request, never)).rejects.toBeInstanceOf(service.ReportsError); expect(calls).toBe(0)
})

test("输出坏身份/hash/名字/目录/总量/链接、执行错误与取消无发布，旧报告保留", async () => {
  const service = await api()
  for (const kind of ["identity", "hash", "name", "extra", "missing", "link", "ancestor", "large", "total", "timeout", "exit", "throw", "cancel"] as const) {
    const f = fixture(), previous = await service.createReport(f.w, f.id, f.request, fake(f)), old = service.readReportFile(f.w, previous.id, "table.csv").raw
    let current = true
    const exec = fake(f, (v, out) => {
      if (kind === "identity") v.exportId = randomUUID()
      if (kind === "hash") v.files[0].sha256 = "0".repeat(64)
      if (kind === "name") v.files[0].path = "../table.json"
      if (kind === "extra") fs.writeFileSync(path.join(out, "extra.txt"), "extra")
      if (kind === "missing") fs.renameSync(path.join(out, "table.csv"), path.join(path.dirname(out), "removed.csv"))
      if (kind === "link") { fs.renameSync(path.join(out, "table.csv"), path.join(path.dirname(out), "other.csv")); fs.symlinkSync("../other.csv", path.join(out, "table.csv")) }
      if (kind === "ancestor") { fs.renameSync(out, out + ".kept"); fs.symlinkSync(out + ".kept", out) }
      if (kind === "large") { fs.truncateSync(path.join(out, "table.csv"), 16 * 1024 * 1024 + 1); v.files[2].bytes = 16 * 1024 * 1024 + 1 }
      if (kind === "total") for (const file of v.files) file.bytes = 8 * 1024 * 1024
      if (kind === "cancel") current = false
    })
    const wrapped: ManagedExec = async (...args) => { if (kind === "throw") throw Error("secret path " + f.w.root); const r = await exec(...args); return { ...r, exitCode: kind === "exit" ? 2 : 0, timedOut: kind === "timeout" } }
    await expect(service.createReport(f.w, f.id, f.request, wrapped, () => current)).rejects.toBeInstanceOf(service.ReportsError)
    expect(published(f)).toEqual([previous.id + ".json"]); expect(service.readReportFile(f.w, previous.id, "table.csv").raw).toEqual(old)
    expect(fs.readdirSync(f.w.repro).length).toBeGreaterThanOrEqual(1)
  }
})

test("原来源/manifest/固定副本/固定代码变化或祖先链接拒绝；不靠live输出", async () => {
  const service = await api()
  for (const kind of ["source", "manifest", "snapshot", "code", "source-link", "source-dir-link", "private-link"] as const) {
    const f = fixture(); let calls = 0
    if (kind === "source-link") { const file = path.join(f.frozen, "models/main.json"); fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file) }
    if (kind === "source-dir-link") { const dir = path.join(f.frozen, "models"); fs.renameSync(dir, dir + ".saved"); fs.symlinkSync(dir + ".saved", dir) }
    if (kind === "private-link") fs.symlinkSync(f.w.outputs, path.join(f.w.root, "reports"))
    const exec = fake(f, (_v, _out, request) => {
      if (kind === "source") fs.writeFileSync(path.join(f.frozen, "models/main.json"), "later")
      if (kind === "manifest") fs.writeFileSync(f.manifest, JSON.stringify({ ...f.d, title: "changed" }))
      if (kind === "snapshot") { const p = path.join(f.w.inputs, ".ks-reports", request.exportId, "model-0.json"); fs.chmodSync(p, 0o644); fs.writeFileSync(p, "changed") }
      if (kind === "code") { const p = path.join(f.w.inputs, ".ks-reports", request.exportId, "code/src/killstata_econometrics_engine/report_export.py"); fs.chmodSync(p, 0o600); fs.writeFileSync(p, "# changed fixed code") }
    })
    await expect(service.createReport(f.w, f.id, f.request, async (...args: Parameters<ManagedExec>) => { calls++; return exec(...args) })).rejects.toBeInstanceOf(service.ReportsError)
    if (["source-link", "source-dir-link", "private-link"].includes(kind)) expect(calls).toBe(0)
    expect(published(f)).toEqual([])
  }
})

test("报告执行绑定预先固定renderer，live实现后来改动不改变已固定版本", async () => {
  const service = await api(), f = fixture(), original = fs.readFileSync(path.join(f.engine, "src/killstata_econometrics_engine/report_export.py"))
  const record = await service.createReport(f.w, f.id, f.request, fake(f, () => { fs.writeFileSync(path.join(f.engine, "src/killstata_econometrics_engine/report_export.py"), "# later live implementation") }))
  const { readReportRenderer } = await import("../src/report-renderer"), fixed = readReportRenderer(f.w, record.id)!
  expect(fixed.origin).toBe("captured_before_execution"); expect(fixed.digest).toBe(record.rendererFingerprint)
  expect(fs.readFileSync(path.join(fixed.codeRoot, "src/killstata_econometrics_engine/report_export.py"))).toEqual(original)
  expect(service.readReport(f.w, record.id)).toEqual(record)
})

test("报告只读拒绝坏record/下载篡改/链接/越界/读取中变化，返回原Buffer", async () => {
  const service = await api(), f = fixture(), record = await service.createReport(f.w, f.id, f.request, fake(f)), target = path.join(f.w.root, "reports", record.id, "files/table.csv"), original = fs.readFileSync(target)
  expect(() => service.readReportFile(f.w, record.id, "../table.csv")).toThrow(service.ReportsError)
  fs.chmodSync(target, 0o600); fs.writeFileSync(target, "changed"); expect(() => service.readReportFile(f.w, record.id, "table.csv")).toThrow(service.ReportsError); fs.writeFileSync(target, original)
  fs.renameSync(target, target + ".saved"); fs.symlinkSync(target + ".saved", target); expect(() => service.readReportFile(f.w, record.id, "table.csv")).toThrow(service.ReportsError); fs.renameSync(target + ".saved", target)
  const read = fs.readSync, open = fs.openSync; let changed = false, selected = -1
  const opened = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => { const fd = (open as any)(file, ...args); if (file === target) selected = fd; return fd }) as any)
  const intercept = spyOn(fs, "readSync").mockImplementation(((fd: any, ...args: any[]) => { const n = (read as any)(fd, ...args); if (!changed && n && fd === selected) { changed = true; fs.writeFileSync(target, original.map(x => x ^ 1)) }; return n }) as any)
  try { expect(() => service.readReportFile(f.w, record.id, "table.csv")).toThrow(service.ReportsError) } finally { intercept.mockRestore(); opened.mockRestore(); fs.writeFileSync(target, original) }
  expect(changed).toBe(true)
  const manifest = path.join(f.w.root, "reports", record.id + ".json"), saved = fs.readFileSync(manifest); fs.chmodSync(manifest, 0o600); fs.writeFileSync(manifest, JSON.stringify({ ...record, workspaceId: randomUUID() })); expect(() => service.readReport(f.w, record.id)).toThrow(service.ReportsError); fs.writeFileSync(manifest, saved)
})

test("UI候选只按已发布模型摘要识别，主身份只按账本；非模型忽略、坏hash拒绝", async () => {
  const service = await api(), f = fixture()
  expect(service.listReportCandidates(f.w, f.id)).toEqual([{ path: "models/main.json", label: "旧合成模型", role: "main" }])
  fs.writeFileSync(path.join(f.frozen, "observed.json"), "changed"); expect(() => service.listReportCandidates(f.w, f.id)).toThrow(service.ReportsError)
})

test("未选择的大型其他产物不套用模型64MiB上限；发布失败不覆盖旧报告", async () => {
  const service = await api(), f = fixture()
  f.d.files.push({ path: "unselected.bin", role: "result", size: 128 * 1024 * 1024, sha256: "0".repeat(64) })
  fs.writeFileSync(f.manifest, JSON.stringify(f.d))
  const record = await service.createReport(f.w, f.id, f.request, fake(f)), before = service.readReportFile(f.w, record.id, "table.csv").raw
  const linker = spyOn(fs, "linkSync").mockImplementation(() => { throw Error("private-path must not leak") })
  try { await expect(service.createReport(f.w, f.id, f.request, fake(f))).rejects.toBeInstanceOf(service.ReportsError) } finally { linker.mockRestore() }
  expect(published(f)).toEqual([record.id + ".json"]); expect(service.readReportFile(f.w, record.id, "table.csv").raw).toEqual(before)
})

test("createReport 透传可写缓存环境变量且退出非 0 时透传脱敏失败原因不吞错", async () => {
  const service = await api(), f = fixture()
  let seenEnv: Record<string, string> | undefined
  await service.createReport(f.w, f.id, f.request, async (command, cwd, env, timeoutMs) => {
    seenEnv = env
    return fake(f)(command, cwd, env, timeoutMs)
  })
  expect(seenEnv?.MPLBACKEND).toBe("Agg")
  expect(seenEnv?.MPLCONFIGDIR).toBeTruthy()
  expect(seenEnv?.XDG_CACHE_HOME).toBeTruthy()
  expect(seenEnv?.NUMBA_CACHE_DIR).toBeTruthy()

  let caught: Error | null = null
  try {
    await service.createReport(f.w, f.id, f.request, async () => ({
      exitCode: 1,
      stdout: JSON.stringify({ error: "DEPENDENCY_MISSING", message: "报告导出依赖不可用。" }),
      stderr: "",
      timedOut: false,
    }))
  } catch (e) { caught = e as Error }
  expect(caught).toBeInstanceOf(service.ReportsError)
  expect(caught?.message).toContain("报告导出依赖不可用")
})
