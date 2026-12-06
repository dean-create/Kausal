import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { unzipSync } from "fflate"
import { PORTABLE_REPRODUCTION_FILES, REPORT_FILE_NAMES } from "../../../packages/contract/src"
import { paths } from "../src/config"
import { buildManagedPortableBundle } from "../src/portable-repro"
import { createDelivery } from "../src/delivery"
import { createReport } from "../src/reports"
import { inventoryManagedCode } from "../src/managed-code"
import type { WorkspacePaths } from "../src/workspaces"

const harness = path.resolve(import.meta.dir, "../../.."), cache = path.join(harness, ".cache/report-portable-tests")
fs.mkdirSync(cache, { recursive: true })
const original = { harnessRoot: paths.harnessRoot, engine: paths.engine }
afterEach(() => { paths.harnessRoot = original.harnessRoot; paths.engine = original.engine })
const sha = (raw: Buffer | Uint8Array | string) => createHash("sha256").update(raw).digest("hex")
const api = async () => { const file = path.resolve(import.meta.dir, "../src/report-portable-repro.ts"); expect(fs.existsSync(file)).toBe(true); return import(file) }
const archive = (raw: Buffer) => Object.fromEntries(Object.entries(unzipSync(raw)).map(([name, value]) => [name, Buffer.from(value)]))
const modify = (file: string, raw: Buffer | string) => { fs.chmodSync(file, 0o600); fs.writeFileSync(file, raw) }
// 共享受管夹具含真实Python预览+拟合（独立复跑实测5.72s，458断言），加上克隆与报告构建。
// 30秒是如实时限声明（Bun默认5秒），不改断言、不放宽数值容差；超时仍按失败处理。
const TIMEOUT = 30000
const t = (name: string, run: () => Promise<void> | void) => test(name, run, TIMEOUT)

function inventory(root: string) {
  const entries: Record<string, string> = {}
  const visit = (directory: string) => { for (const name of fs.readdirSync(directory)) { const file = path.join(directory, name), stat = fs.lstatSync(file); if (stat.isDirectory()) visit(file); else entries[path.relative(root, file)] = sha(fs.readFileSync(file)) } }
  visit(root); return entries
}
function clone(w: WorkspacePaths) {
  const root = path.join(fs.mkdtempSync(path.join(cache, "clone-")), path.basename(w.root))
  fs.cpSync(w.root, root, { recursive: true, preserveTimestamps: true })
  const copied = Object.fromEntries(Object.entries(w).map(([key, value]) => [key, value.replace(w.root, root)])) as WorkspacePaths
  const rebase = (value: any): boolean => { let changed = false; if (value && typeof value === "object") for (const key of Object.keys(value)) { if (key === "workspaceRoot" && value[key] === w.root) { value[key] = root; changed = true } else if (rebase(value[key])) changed = true } return changed }
  const visit = (directory: string) => { for (const name of fs.readdirSync(directory)) { const file = path.join(directory, name), stat = fs.lstatSync(file); if (stat.isDirectory()) visit(file); else if (name.endsWith(".json")) { const value = JSON.parse(fs.readFileSync(file, "utf8")); if (rebase(value)) { modify(file, JSON.stringify(value) + "\n"); fs.chmodSync(file, stat.mode & 0o777) } } } }
  visit(path.join(copied.inputs, ".ks-managed")); visit(path.join(copied.codexHome, "harness-runs"))
  return copied
}
async function fixture(precision = 3, uncertainty: "ci" | "se" = "ci") {
  paths.harnessRoot = process.env.KILLSTATA_REPORT_PORTABLE_ASSET_ROOT ?? harness
  const { policyManagedFixture } = await import("./fixtures/policy-v2")
  const base = await policyManagedFixture(), w = clone(base.w)
  const { readCompletedManagedRun } = await import("../src/managed-run"), receipt = readCompletedManagedRun(w, base.completed.runId)!
  const delivery = await createDelivery(w, receipt.threadId, { title: "报告完整链文件合同", summary: "Node测试使用明示假renderer，不证明数学或Office内容", files: [receipt.result.path], method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" } })
  const files = Object.fromEntries(REPORT_FILE_NAMES.map(name => [name, Buffer.from("test renderer file contract: " + name + "\n")]))
  let childCalls = 0
  const report = await createReport(w, delivery.id, { title: "Report contract", interpretation: "", limitations: "", precision, uncertainty, stars: true, models: [{ path: receipt.result.path, label: "Main", role: "main" }] }, async (_command, _cwd, _env, _timeout) => {
    childCalls++
    const output = _command[_command.indexOf("--output") + 1]!
    const reportId = path.basename(path.dirname(output)).slice(7)
    expect(_env.PYTHONPATH).toBe(path.join(w.inputs, ".ks-reports", reportId, "code", "src"))
    expect(JSON.parse(fs.readFileSync(path.join(w.codexHome, "harness-reports", reportId, "renderer.json"), "utf8")).origin).toBe("captured_before_execution")
    fs.mkdirSync(output)
    for (const name of REPORT_FILE_NAMES) fs.writeFileSync(path.join(output, name), files[name]!)
    return { exitCode: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ schema: "killstata_report_files", version: 1, exportId: path.basename(path.dirname(output)).slice(7), files: REPORT_FILE_NAMES.map(name => ({ path: name, sha256: sha(files[name]!), bytes: files[name]!.length })) }) }
  })
  expect(childCalls).toBe(1)
  return { w, delivery, report, receipt, files, reportFile: path.join(w.root, "reports", report.id + ".json") }
}

t("v2保留真实C1全部分析字节，报告版本/源/角色准确且重复同ZIP", async () => {
  const service = await api(), f = await fixture(), base = archive(buildManagedPortableBundle(f.w, f.delivery.id).raw)
  const first = service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id), before = inventory(f.w.root), second = service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id)
  expect(first.raw).toEqual(second.raw); expect(first.sha256).toBe(sha(first.raw)); expect(first.bytes).toBe(first.raw.length); expect(inventory(f.w.root)).toEqual(before)
  const entries = archive(first.raw), manifest = JSON.parse(entries["manifest.json"]!.toString())
  expect(manifest).toMatchObject({ version: 2, workspaceId: f.report.workspaceId, deliveryId: f.delivery.id, report: { id: f.report.id, rendererDigest: f.report.rendererFingerprint } })
  for (const [name, raw] of Object.entries(base)) if (name !== "manifest.json" && name !== "README.md") expect(entries[name]!.equals(raw)).toBe(true)
  expect(manifest.expected.map((file: any) => file.path)).toEqual([...PORTABLE_REPRODUCTION_FILES])
  expect(Object.keys(entries).sort()).toEqual(["manifest.json", ...manifest.files.map((file: any) => file.path)].sort())
  for (const file of manifest.files) { expect(sha(entries[file.path]!)).toBe(file.sha256); expect(entries[file.path]!.length).toBe(file.bytes) }
  expect(JSON.parse(entries["report/record.json"]!.toString())).toEqual(f.report)
  const renderer = JSON.parse(entries["report/renderer-manifest.json"]!.toString())
  expect(renderer.codeRoot).toBeUndefined(); expect(renderer.digest).toBe(f.report.rendererFingerprint)
  for (const file of renderer.files) { expect(sha(entries["report/code/" + file.path]!)).toBe(file.sha256); expect(manifest.files.find((item: any) => item.path === "report/code/" + file.path).role).toBe("renderer") }
  for (const name of REPORT_FILE_NAMES) expect(entries["report/expected/" + name]!.equals(f.files[name]!)).toBe(true)
  expect(Object.keys(entries).some(name => name.startsWith("report/model") || name.includes("codex-home"))).toBe(false)
})

t("错误归属/多模型/模型路径hashbytes或缺九产物确拒，不静默遗漏", async () => {
  const service = await api()
  for (const kind of ["delivery", "thread", "models", "modelPath", "modelHash", "modelBytes", "missingFile", "changedFile"] as const) {
    const f = await fixture(), report = structuredClone(f.report)
    if (kind === "delivery") report.deliveryId = randomUUID()
    if (kind === "thread") report.threadId = randomUUID()
    if (kind === "models") report.models.push({ ...report.models[0]!, id: "model-1", path: "other.json" })
    if (kind === "modelPath") report.models[0]!.path = "other.json"
    if (kind === "modelHash") report.models[0]!.sha256 = "0".repeat(64)
    if (kind === "modelBytes") report.models[0]!.bytes++
    if (kind === "missingFile") fs.renameSync(path.join(f.w.root, "reports", f.report.id, "files/table.md"), path.join(f.w.root, "saved-table.md"))
    if (kind === "changedFile") modify(path.join(f.w.root, "reports", f.report.id, "files/table.md"), "changed")
    if (report !== f.report) modify(f.reportFile, JSON.stringify(report) + "\n")
    expect(() => service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id)).toThrow(service.ReportPortableReproductionError)
  }
})

t("合法主结果交付别名保留，只靠原主JSON字节绑定且不改报告metadata路径", async () => {
  const service = await api(), f = await fixture(), alias = "renamed-main.json", delivery = structuredClone(f.delivery), report = structuredClone(f.report)
  fs.copyFileSync(path.join(f.w.deliveries, f.delivery.id, "files", f.receipt.result.path), path.join(f.w.deliveries, f.delivery.id, "files", alias))
  delivery.files[0]!.path = alias; delivery.ledger!.mainResult = alias; delivery.ledger!.managed!.mainResult = alias
  fs.writeFileSync(path.join(f.w.deliveries, f.delivery.id + ".json"), JSON.stringify(delivery))
  report.models[0]!.path = alias; modify(f.reportFile, JSON.stringify(report) + "\n")
  const entries = archive(service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id).raw)
  expect(JSON.parse(entries["report/record.json"]!.toString()).models[0].path).toBe(alias)
  expect(sha(entries["expected/model.result.json"]!)).toBe(f.report.models[0]!.sha256)
})

t("新报告执行前已captured固定代码；坏sidecar硬错，live变化不改原报告", async () => {
  const service = await api(), f = await fixture()
  const renderer = await import("../src/report-renderer"), first = renderer.readReportRenderer(f.w, f.report.id)
  expect(first).not.toBeNull(); expect(first!.origin).toBe("captured_before_execution")
  const saved = renderer.readReportRenderer(f.w, f.report.id)!
  expect(saved.origin).toBe("captured_before_execution")
  const record = fs.readFileSync(f.reportFile), before = REPORT_FILE_NAMES.map(name => fs.readFileSync(path.join(f.w.root, "reports", f.report.id, "files", name)))
  const root = path.join(fs.mkdtempSync(path.join(cache, "different-engine-")), "engine")
  fs.mkdirSync(root)
  for (const file of inventoryManagedCode(paths.engine).files) { fs.mkdirSync(path.dirname(path.join(root, file.path)), { recursive: true }); fs.copyFileSync(path.join(paths.engine, file.path), path.join(root, file.path)) }
  fs.appendFileSync(path.join(root, "src/killstata_econometrics_engine/report.py"), "\n# later live implementation\n")
  paths.engine = root
  expect(service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id).bytes).toBeGreaterThan(0)
  expect(fs.readFileSync(f.reportFile)).toEqual(record)
  REPORT_FILE_NAMES.forEach((name, i) => expect(fs.readFileSync(path.join(f.w.root, "reports", f.report.id, "files", name))).toEqual(before[i]!))
  const descriptor = path.join(f.w.codexHome, "harness-reports", f.report.id, "renderer.json")
  modify(descriptor, "{}")
  expect(() => service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id)).toThrow(service.ReportPortableReproductionError)
})

t("无sidecar旧报告仅exact指纹可恢复；漂移/半目标不覆盖", async () => {
  const service = await api()
  for (const kind of ["exact", "drift", "partial"] as const) {
    const f = await fixture(), code = path.join(f.w.inputs, ".ks-reports", f.report.id, "code"), privateRoot = path.join(f.w.codexHome, "harness-reports", f.report.id)
    expect(fs.existsSync(code)).toBe(true); expect(fs.existsSync(privateRoot)).toBe(true)
    fs.renameSync(code, code + "-kept"); fs.renameSync(privateRoot, privateRoot + "-kept")
    const renderer = await import("../src/report-renderer")
    expect(renderer.readReportRenderer(f.w, f.report.id)).toBeNull()
    if (kind === "exact") {
      const record = fs.readFileSync(f.reportFile), files = REPORT_FILE_NAMES.map(name => fs.readFileSync(path.join(f.w.root, "reports", f.report.id, "files", name)))
      const entries = archive(service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id).raw)
      expect(renderer.readReportRenderer(f.w, f.report.id)!.origin).toBe("recovered_exact_fingerprint")
      expect(JSON.parse(entries["manifest.json"]!.toString()).report.rendererOrigin).toBe("recovered_exact_fingerprint")
      expect(fs.readFileSync(f.reportFile)).toEqual(record)
      REPORT_FILE_NAMES.forEach((name, index) => expect(fs.readFileSync(path.join(f.w.root, "reports", f.report.id, "files", name))).toEqual(files[index]!))
      continue
    }
    if (kind === "drift") { const report = { ...f.report, rendererFingerprint: "0".repeat(64) }; modify(f.reportFile, JSON.stringify(report) + "\n") }
    else fs.mkdirSync(code)
    const before = inventory(f.w.root)
    expect(() => service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id)).toThrow(service.ReportPortableReproductionError)
    expect(inventory(f.w.root)).toEqual(before)
  }
})

t("链接/限额/中途改写/取消被拒，错误文案不泄路径", async () => {
  const service = await api()
  for (const kind of ["fileLink", "ancestorLink", "limit", "interpose", "analysisInterpose", "cancel", "lateCancel"] as const) {
    const f = await fixture(), file = path.join(f.w.root, "reports", f.report.id, "files/table.md"), dir = path.dirname(file)
    if (kind === "fileLink") { fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file) }
    if (kind === "ancestorLink") { fs.renameSync(dir, dir + ".saved"); fs.symlinkSync(dir + ".saved", dir) }
    if (kind === "limit") { fs.chmodSync(file, 0o600); fs.truncateSync(file, 16 * 1024 * 1024 + 1) }
    let calls = 0, changed = false, selected = -1
    const opened = fs.openSync, reading = fs.readSync
    const open = spyOn(fs, "openSync").mockImplementation(((name: any, ...args: any[]) => { const fd = (opened as any)(name, ...args); if (name === file) selected = fd; return fd }) as any)
    const read = spyOn(fs, "readSync").mockImplementation(((fd: any, ...args: any[]) => { const n = (reading as any)(fd, ...args); if (["interpose", "analysisInterpose", "lateCancel"].includes(kind) && fd === selected && n && !changed) { changed = true; if (kind === "interpose") modify(file, "same stage changed"); if (kind === "analysisInterpose") modify(path.join(f.w.deliveries, f.delivery.id, "files", f.receipt.result.path), "analysis changed after C1") } return n }) as any)
    try { service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id, () => (kind !== "cancel" || ++calls < 5) && (kind !== "lateCancel" || !changed)); throw new Error("bad case accepted") }
    catch (error) { expect(error).toBeInstanceOf(service.ReportPortableReproductionError); expect((error as Error).message).not.toContain(f.w.root) }
    finally { open.mockRestore(); read.mockRestore() }
    if (["interpose", "analysisInterpose", "lateCancel"].includes(kind)) expect(changed).toBe(true)
  }
})

t("冻结报告的3CI/5SE原bytes分别保留；显式真实来源不写回", async () => {
  const service = await api(), reuse = process.env.KILLSTATA_REPORT_PORTABLE_WORKSPACE
  let originals: Record<string, string> | undefined, fixtures: { w: WorkspacePaths; delivery: { id: string }; report: import("../../../packages/contract/src").ReportRecord }[]
  if (reuse) {
    originals = inventory(reuse)
    const source = Object.fromEntries(["root", "inputs", "outputs", "deliveries", "repro", "codexHome"].map(key => [key, key === "root" ? reuse : path.join(reuse, key === "codexHome" ? "codex-home" : key)])) as WorkspacePaths
    const w = clone(source)
    fixtures = ["44641fa3-1954-4dd0-9ea9-01a2cf48ccb4", "8f510f4e-e226-4a91-a91f-f2a41bca71ca"].map(id => { const report = JSON.parse(fs.readFileSync(path.join(w.root, "reports", id + ".json"), "utf8")); return { w, report, delivery: { id: report.deliveryId } } })
    paths.harnessRoot = process.env.KILLSTATA_REPORT_PORTABLE_ASSET_ROOT ?? harness
  } else fixtures = [await fixture(3, "ci"), await fixture(5, "se")]
  for (const [index, f] of fixtures.entries()) {
    const originalRecord = fs.readFileSync(path.join(f.w.root, "reports", f.report.id + ".json")), originals = REPORT_FILE_NAMES.map(name => fs.readFileSync(path.join(f.w.root, "reports", f.report.id, "files", name)))
    const entries = archive(service.buildReportPortableBundle(f.w, f.delivery.id, f.report.id).raw), record = JSON.parse(entries["report/record.json"]!.toString())
    expect(record.options).toMatchObject(index ? { precision: 5, uncertainty: "se" } : { precision: 3, uncertainty: "ci" })
    expect(entries["report/record.json"]!.equals(originalRecord)).toBe(true)
    REPORT_FILE_NAMES.forEach((name, i) => { expect(entries["report/expected/" + name]!.equals(originals[i]!)).toBe(true); expect(sha(entries["report/expected/" + name]!)).toBe(f.report.files.find(file => file.path === name)!.sha256) })
    expect(fs.readFileSync(path.join(f.w.root, "reports", f.report.id + ".json"))).toEqual(originalRecord)
  }
  if (reuse) expect(inventory(reuse)).toEqual(originals!)
})

t("research_report 工具契约与 portable-repro.py 端到端支持 preset: ej_zh + uncertainty: t", async () => {
  const { reportToolSpec, createResearchReport } = await import("../src/research-report-tool")
  const { spawnSync } = await import("node:child_process")
  const { sanitizedPythonEnv } = await import("../src/codex-home")
  const reportSchema = reportToolSpec.inputSchema.properties.report.properties
  expect(reportSchema.uncertainty.enum).toContain("t")
  expect(reportSchema.preset.enum).toContain("ej_zh")
  expect(reportToolSpec.inputSchema.properties.report.required).not.toContain("preset")

  paths.harnessRoot = process.env.KILLSTATA_REPORT_PORTABLE_ASSET_ROOT ?? harness
  const { policyManagedFixture } = await import("./fixtures/policy-v2")
  const base = await policyManagedFixture(), w = clone(base.w)
  const { readCompletedManagedRun } = await import("../src/managed-run"), receipt = readCompletedManagedRun(w, base.completed.runId)!
  const delivery = await createDelivery(w, receipt.threadId, {
    title: "经济研究中文体例与 t 值",
    summary: "端到端验证 preset=ej_zh 与 uncertainty=t",
    files: [receipt.result.path],
    method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
  })
  const realExec = async (command: string[], cwd: string, env: Record<string, string>, timeoutMs: number) => {
    const proc = spawnSync(command[0]!, command.slice(1), {
      cwd,
      env: { ...sanitizedPythonEnv(), ...env },
      encoding: "utf8",
      timeout: timeoutMs,
    })
    return { exitCode: proc.status, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "", timedOut: false }
  }
  const reportResult = await createResearchReport(
    w,
    {
      deliveryId: delivery.id,
      report: {
        title: "基准回归结果（经济研究体例）",
        interpretation: "",
        limitations: "",
        precision: 3,
        uncertainty: "t",
        stars: true,
        preset: "ej_zh",
        models: [{ path: receipt.result.path, label: "(1) 基准", role: "main" }],
      },
    },
    { threadId: receipt.threadId, turnId: randomUUID(), mode: "default", isCurrent: () => true },
    realExec,
  )
  const service = await api()
  const bundle = service.buildReportPortableBundle(w, delivery.id, reportResult.id)
  const entries = archive(bundle.raw)
  const record = JSON.parse(entries["report/record.json"]!.toString("utf8"))
  expect(record.options.preset).toBe("ej_zh")
  expect(record.options.uncertainty).toBe("t")

  const unpackDir = fs.mkdtempSync(path.join(cache, "ej-zh-t-repro-"))
  for (const [rel, raw] of Object.entries(entries)) {
    const dst = path.join(unpackDir, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.writeFileSync(dst, raw)
  }
  const bundlePath = path.join(unpackDir, "report-bundle.zip")
  fs.writeFileSync(bundlePath, bundle.raw)
  const reproOut = path.join(unpackDir, "repro-out")
  const repro = spawnSync(paths.python, [bundlePath, "--output", reproOut], {
    cwd: unpackDir,
    env: sanitizedPythonEnv(),
    encoding: "utf8",
    timeout: 60_000,
  })
  expect({ exitCode: repro.status, stderr: repro.stderr }).toEqual({ exitCode: 0, stderr: "" })
  const reproJson = JSON.parse(repro.stdout)
  expect(reproJson).toMatchObject({ status: "strict_bytes_match", reason: "analysis_and_report_artifacts_match" })
})
