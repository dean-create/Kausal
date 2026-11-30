import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { paths } from "../src/config"
import { inventoryManagedCode, MAX_MANAGED_CODE_FILE_BYTES } from "../src/managed-code"
import type { WorkspacePaths } from "../src/workspaces"

const cache = path.join(paths.harnessRoot, ".cache/s06-renderer-snapshot-20261115/runtime")
fs.mkdirSync(cache, { recursive: true })
const api = async () => { const file = path.resolve(import.meta.dir, "../src/report-renderer.ts"); expect(fs.existsSync(file)).toBe(true); return import(file) }
function fixture() {
  const base = fs.mkdtempSync(path.join(cache, "fixture-")), root = path.join(base, randomUUID()), engine = path.join(base, "engine"), id = randomUUID()
  const w: WorkspacePaths = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const dir of Object.values(w)) fs.mkdirSync(dir, { recursive: true })
  const files = { "pyproject.toml": "[project]\nname='synthetic-renderer'\n", "requirements.lock": "python-docx==1.2.0\n", "src/killstata_econometrics_engine/__init__.py": "", "src/killstata_econometrics_engine/managed_execution.py": "# fixed entry for shared inventory\n", "src/killstata_econometrics_engine/report_export.py": "from .helper import VALUE\n", "src/killstata_econometrics_engine/helper.py": "VALUE = 'A'\n", "src/z.py": "# last\n" }
  for (const [name, raw] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(engine, name)), { recursive: true }); fs.writeFileSync(path.join(engine, name), raw) }
  fs.mkdirSync(path.join(engine, "src/__pycache__")); fs.writeFileSync(path.join(engine, "src/__pycache__/ignored.pyc"), "ignored")
  fs.writeFileSync(path.join(engine, "src/unrelated.csv"), "not code")
  const inputParent = path.join(w.inputs, ".ks-reports", id), code = path.join(inputParent, "code"), privateParent = path.join(w.codexHome, "harness-reports", id), descriptor = path.join(privateParent, "renderer.json")
  return { w, id, engine, files, inputParent, code, privateParent, descriptor }
}
const rewrite = (file: string, change: (v: any) => void) => { const value = JSON.parse(fs.readFileSync(file, "utf8")); change(value); fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(value) + "\n") }

test("捕获复用真实inventory摘要/所有代码0444/私有0600，序列化不带codeRoot，不动原report", async () => {
  const service = await api(), f = fixture(), expected = inventoryManagedCode(f.engine)
  fs.mkdirSync(f.inputParent, { recursive: true }); fs.writeFileSync(path.join(f.inputParent, "request.json"), "old request")
  fs.mkdirSync(path.join(f.w.root, "reports")); fs.writeFileSync(path.join(f.w.root, "reports", f.id + ".json"), "old record")
  expect(service.readReportRenderer(f.w, f.id)).toBeNull()
  const captured = service.captureReportRenderer(f.w, f.id, f.engine)
  expect(captured).toEqual({ schema: "killstata_report_renderer", version: 1, workspaceId: path.basename(f.w.root), reportId: f.id, origin: "captured_before_execution", ...expected, codeRoot: f.code })
  const raw = fs.readFileSync(f.descriptor), serialized = JSON.parse(raw.toString())
  expect(serialized.codeRoot).toBeUndefined(); expect(fs.statSync(f.descriptor).mode & 0o777).toBe(0o600)
  for (const file of captured.files) { expect(fs.readFileSync(path.join(f.code, file.path)).equals(fs.readFileSync(path.join(f.engine, file.path)))).toBe(true); expect(fs.statSync(path.join(f.code, file.path)).mode & 0o777).toBe(0o444) }
  expect(fs.existsSync(path.join(f.code, "src/unrelated.csv"))).toBe(false); expect(fs.existsSync(path.join(f.code, "src/__pycache__"))).toBe(false)
  expect(service.readReportRenderer(f.w, f.id)).toEqual(captured)
  captured.files[0].sha256 = "0".repeat(64); expect(fs.readFileSync(f.descriptor)).toEqual(raw); expect(service.readReportRenderer(f.w, f.id).files[0].sha256).not.toBe(captured.files[0].sha256)
  expect(fs.readFileSync(path.join(f.inputParent, "request.json"), "utf8")).toBe("old request"); expect(fs.readFileSync(path.join(f.w.root, "reports", f.id + ".json"), "utf8")).toBe("old record")
})

test("同ID幂等保原origin/字节，不随live改变或缺失；exact恢复只记录调用方选择", async () => {
  const service = await api()
  for (const origin of ["captured_before_execution", "recovered_exact_fingerprint"] as const) {
    const f = fixture(), captured = service.captureReportRenderer(f.w, f.id, f.engine, origin), original = fs.readFileSync(f.descriptor)
    fs.writeFileSync(path.join(f.engine, "src/killstata_econometrics_engine/helper.py"), "VALUE = 'B'\n")
    fs.renameSync(f.engine, f.engine + ".offline")
    expect(service.captureReportRenderer(f.w, f.id, f.engine, origin === "captured_before_execution" ? "recovered_exact_fingerprint" : "captured_before_execution")).toEqual(captured)
    expect(service.readReportRenderer(f.w, f.id)).toEqual(captured); expect(fs.readFileSync(f.descriptor)).toEqual(original)
  }
})

test("坏id/workspace/origin/engine路径与源链接/缺锁/超限在发布前拒绝", async () => {
  const service = await api()
  for (const kind of ["id", "workspace", "origin", "relative", "source-link", "ancestor-link", "lock", "large"] as const) {
    const f = fixture(); let root = f.engine
    if (kind === "source-link") fs.symlinkSync(path.join(f.engine, "src/z.py"), path.join(f.engine, "src/linked.py"))
    if (kind === "ancestor-link") { root = f.engine + ".link"; fs.symlinkSync(f.engine, root) }
    if (kind === "lock") fs.renameSync(path.join(f.engine, "requirements.lock"), path.join(f.engine, "lock.kept"))
    if (kind === "large") fs.writeFileSync(path.join(f.engine, "src/z.py"), Buffer.alloc(MAX_MANAGED_CODE_FILE_BYTES + 1))
    expect(() => service.captureReportRenderer(kind === "workspace" ? { ...f.w, inputs: f.w.outputs } : f.w, kind === "id" ? "../bad" : f.id, kind === "relative" ? "./engine" : root, kind === "origin" ? "approved" : undefined)).toThrow(service.ReportRendererError)
    expect(fs.existsSync(f.descriptor)).toBe(false)
  }
})

test("空/坏半目标与父链接不是legacy缺来源，不覆盖旧文件", async () => {
  const service = await api()
  for (const kind of ["code", "private", "private-empty", "input-parent-link", "private-parent-link"] as const) {
    const f = fixture(), outside = path.join(f.w.root, "outside"); fs.mkdirSync(outside)
    if (kind === "code") { fs.mkdirSync(f.code, { recursive: true }); fs.writeFileSync(path.join(f.code, "old.txt"), "old") }
    if (kind === "private" || kind === "private-empty") { fs.mkdirSync(f.privateParent, { recursive: true }); if (kind === "private") fs.writeFileSync(f.descriptor, "old") }
    if (kind === "input-parent-link") fs.symlinkSync(outside, path.join(f.w.inputs, ".ks-reports"))
    if (kind === "private-parent-link") fs.symlinkSync(outside, path.join(f.w.codexHome, "harness-reports"))
    expect(() => service.readReportRenderer(f.w, f.id)).toThrow(service.ReportRendererError); expect(() => service.captureReportRenderer(f.w, f.id, f.engine)).toThrow(service.ReportRendererError)
    if (kind === "code") expect(fs.readFileSync(path.join(f.code, "old.txt"), "utf8")).toBe("old")
    if (kind === "private") expect(fs.readFileSync(f.descriptor, "utf8")).toBe("old")
    expect(fs.readdirSync(outside)).toEqual([])
  }
})

test("sidecar错误身份/hash/字段/权限与副本缺失/额外文件/cache/链接均硬拒，不借live修补", async () => {
  const service = await api()
  for (const kind of ["id", "hash", "origin", "codeRoot", "descriptor-mode", "file-mode", "changed", "extra-py", "extra-data", "cache", "empty-dir", "missing", "link"] as const) {
    const f = fixture(); service.captureReportRenderer(f.w, f.id, f.engine)
    const file = path.join(f.code, "src/z.py")
    if (kind === "id") rewrite(f.descriptor, d => { d.reportId = randomUUID() })
    if (kind === "hash") rewrite(f.descriptor, d => { d.files[0].sha256 = "0".repeat(64) })
    if (kind === "origin") rewrite(f.descriptor, d => { d.origin = "approved" })
    if (kind === "codeRoot") rewrite(f.descriptor, d => { d.codeRoot = f.engine })
    if (kind === "descriptor-mode") fs.chmodSync(f.descriptor, 0o644)
    if (kind === "file-mode") fs.chmodSync(file, 0o644)
    if (kind === "changed") { fs.chmodSync(file, 0o600); fs.writeFileSync(file, "# replaced\n") }
    if (kind === "extra-py" || kind === "extra-data") fs.writeFileSync(path.join(f.code, "src", kind === "extra-py" ? "unknown.py" : "unknown.csv"), "unknown")
    if (kind === "cache") { fs.mkdirSync(path.join(f.code, "src/__pycache__")); fs.writeFileSync(path.join(f.code, "src/__pycache__/unknown.pyc"), "unknown") }
    if (kind === "empty-dir") fs.mkdirSync(path.join(f.code, "src/unknown"))
    if (kind === "missing") fs.renameSync(file, file + ".saved")
    if (kind === "link") { fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file) }
    const before = fs.readFileSync(f.descriptor)
    expect(() => service.readReportRenderer(f.w, f.id)).toThrow(service.ReportRendererError); expect(() => service.captureReportRenderer(f.w, f.id, f.engine)).toThrow(service.ReportRendererError)
    expect(fs.readFileSync(f.descriptor)).toEqual(before)
  }
})

test("复制中早先源变更/新增代码/同FD变更拒绝，不签发私有renderer描述", async () => {
  const service = await api()
  for (const kind of ["earlier", "listing", "same-fd"] as const) {
    const f = fixture(), open = fs.openSync, read = fs.readSync, destination = path.join(f.code, "src/z.py"), source = path.join(f.engine, "src/z.py")
    let changed = false, readingFD = -1, copying = false
    const opened = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => {
      const fd = (open as any)(file, ...args)
      if (file === destination) { copying = true; if (kind !== "same-fd" && !changed) { changed = true; fs.writeFileSync(path.join(f.engine, kind === "earlier" ? "src/killstata_econometrics_engine/helper.py" : "src/new.py"), "# later\n") } }
      if (file === source) readingFD = fd
      return fd
    }) as any)
    const reading = spyOn(fs, "readSync").mockImplementation(((fd: any, ...args: any[]) => { const n = (read as any)(fd, ...args); if (kind === "same-fd" && copying && fd === readingFD && n && !changed) { changed = true; fs.writeFileSync(source, "# later\n") }; return n }) as any)
    try { expect(() => service.captureReportRenderer(f.w, f.id, f.engine)).toThrow(service.ReportRendererError) } finally { reading.mockRestore(); opened.mockRestore() }
    expect(changed).toBe(true); expect(fs.existsSync(f.descriptor)).toBe(false)
  }
})
