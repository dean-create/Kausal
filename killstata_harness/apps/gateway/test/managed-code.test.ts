import { afterAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { captureManagedInputs } from "../src/managed-inputs"
import type { WorkspacePaths } from "../src/workspaces"

const ROOT = path.resolve(import.meta.dir, "../../.."), hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
const tempBase = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "ks-managed-code-"))
afterAll(() => fs.rmSync(tempBase, { recursive: true, force: true }))
async function api() {
  expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/managed-code.ts")), "managed code preparation API is missing").toBe(true)
  return import("../src/managed-code")
}
function fixture(reverse = false) {
  const base = fs.mkdtempSync(path.join(tempBase, "case-")), root = path.join(base, randomUUID()), engine = path.join(base, "engine")
  const w: WorkspacePaths = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const directory of Object.values(w)) fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(w.inputs, "data.csv"), "id,y\r\n1,2\r\n")
  const files = [["pyproject.toml", "[project]\nname='synthetic-runner'\n"], ["requirements.lock", "pandas==3.0.5\n"], ["src/killstata_econometrics_engine/__init__.py", ""], ["src/killstata_econometrics_engine/managed_execution.py", "from .helper import VALUE\nprint(VALUE)\n"], ["src/killstata_econometrics_engine/helper.py", "VALUE = 'A'\n"], ["src/a.py", "# source A\n"], ["src/z.py", "# source Z\n"]]
  for (const [rel, content] of reverse ? [...files].reverse() : files) { const file = path.join(engine, rel!); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content!) }
  fs.mkdirSync(path.join(engine, "src/__pycache__")); fs.writeFileSync(path.join(engine, "src/__pycache__/ignored.pyc"), "not-code")
  fs.writeFileSync(path.join(engine, "src/unrelated.csv"), "data-must-not-be-copied")
  const run = randomUUID(); captureManagedInputs(w, run, [{ name: "data", inputName: "data.csv" }])
  return { w, engine, run, code: path.join(w.inputs, ".ks-managed", run, "code"), private: path.join(w.codexHome, "harness-runs", run, "code.json") }
}
const rewrite = (file: string, edit: (value: any) => void) => { const value = JSON.parse(fs.readFileSync(file, "utf8")); edit(value); fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(value) + "\n") }

test("只读代码清单复用原摘要和范围，返回值改动不影响后续读回", async () => {
  const m = await api(), f = fixture(), inventory = (m as any).inventoryManagedCode
  expect(typeof inventory).toBe("function")
  const value = inventory(f.engine)
  expect(value.digest).toBe(m.fingerprintManagedCode(f.engine))
  expect(fs.existsSync(f.code)).toBe(false); expect(fs.existsSync(f.private)).toBe(false)
  const fixed = m.captureManagedCode(f.w, f.run, f.engine)
  expect(value.files).toEqual(fixed.files); expect(value.digest).toBe(fixed.digest)
  value.files[0].sha256 = "0".repeat(64)
  expect(inventory(f.engine).files).toEqual(fixed.files)
})

test("只读代码摘要与固定副本同源，live新增/改字节必须改变且不创建新运行", async () => {
  const m = await api(), f = fixture()
  expect(typeof (m as any).fingerprintManagedCode).toBe("function")
  const before = (m as any).fingerprintManagedCode(f.engine)
  expect(m.captureManagedCode(f.w, f.run, f.engine).digest).toBe(before)
  const stored = fs.readFileSync(f.private)
  fs.writeFileSync(path.join(f.engine, "src/new.py"), "# new source\n")
  const added = (m as any).fingerprintManagedCode(f.engine)
  expect(added).not.toBe(before)
  fs.writeFileSync(path.join(f.engine, "src/a.py"), "# changed source\n")
  expect((m as any).fingerprintManagedCode(f.engine)).not.toBe(added)
  expect(fs.readFileSync(f.private)).toEqual(stored)
})

test("固定真实代码A后live改B仍读A，清单双向同字节，输入和旧prepared不变", async () => {
  const { captureManagedCode, readManagedCode } = await api(), f = fixture()
  const input = fs.readFileSync(path.join(f.w.inputs, "data.csv")), prepared = fs.readFileSync(path.join(path.dirname(f.private), "prepared.json"))
  expect(readManagedCode(f.w, f.run)).toBeNull(); const value = captureManagedCode(f.w, f.run, f.engine)
  const helper = "src/killstata_econometrics_engine/helper.py", source = path.join(f.engine, helper)
  fs.writeFileSync(source, "VALUE = 'B'\n")
  expect(readManagedCode(f.w, f.run)).toEqual(value); expect(fs.readFileSync(path.join(f.code, helper), "utf8")).toBe("VALUE = 'A'\n")
  expect(value.status).toBe("code_prepared"); expect(Object.keys(value)).not.toContain("approved")
  expect(value.files.find(file => file.path === helper)).toEqual({ path: helper, sha256: hash("VALUE = 'A'\n"), bytes: 12 })
  expect(fs.readFileSync(f.private)).toEqual(fs.readFileSync(path.join(f.code, "manifest.json")))
  expect(value.files.some(file => file.path.endsWith(".csv") || file.path.includes("__pycache__"))).toBe(false)
  expect(fs.readFileSync(path.join(f.w.inputs, "data.csv"))).toEqual(input)
  expect(fs.readFileSync(path.join(path.dirname(f.private), "prepared.json"))).toEqual(prepared)
  value.files[0]!.sha256 = "0".repeat(64); expect(readManagedCode(f.w, f.run)?.files[0]!.sha256).not.toBe(value.files[0]!.sha256)
})

test("摘要只按有序路径和字节稳定，遍历顺序/工作区不同不变，字节或路径变化必变", async () => {
  const { captureManagedCode } = await api(), a = fixture(), b = fixture(true)
  const original = captureManagedCode(a.w, a.run, a.engine)
  expect(captureManagedCode(b.w, b.run, b.engine).digest).toBe(original.digest)
  expect(original.digest).toBe(hash("KillStata.managed-code.v1\0" + JSON.stringify(original.files)))
  for (const kind of ["bytes", "path"]) {
    const f = fixture()
    if (kind === "bytes") fs.writeFileSync(path.join(f.engine, "src/a.py"), "# source B\n")
    else fs.renameSync(path.join(f.engine, "src/a.py"), path.join(f.engine, "src/b.py"))
    expect(captureManagedCode(f.w, f.run, f.engine).digest).not.toBe(original.digest)
  }
})

test("缺prepared、错run/workspace、旧空目录或private文件均拒绝，旧字节保留", async () => {
  const { captureManagedCode, readManagedCode } = await api()
  for (const kind of ["directory", "private"]) {
    const f = fixture()
    if (kind === "directory") { fs.mkdirSync(f.code); fs.writeFileSync(path.join(f.code, "old.txt"), "old") }
    else fs.writeFileSync(f.private, "old")
    expect(() => captureManagedCode(f.w, f.run, f.engine)).toThrow(); expect(() => readManagedCode(f.w, f.run)).toThrow()
    expect(fs.readFileSync(kind === "directory" ? path.join(f.code, "old.txt") : f.private, "utf8")).toBe("old")
  }
  const original = fixture(); captureManagedCode(original.w, original.run, original.engine)
  const other = fixture(); fs.cpSync(original.code, other.code, { recursive: true }); fs.copyFileSync(original.private, other.private)
  expect(() => readManagedCode(other.w, other.run)).toThrow() // 双方已有真实prepared也不能借另workspace/run的代码记录。
  const f = fixture(); expect(() => captureManagedCode(f.w, randomUUID(), f.engine)).toThrow()
  expect(() => readManagedCode({ ...f.w, root: f.w.root + "-wrong" }, f.run)).toThrow()
  rewrite(path.join(path.dirname(f.private), "prepared.json"), value => { value.status = "approved" })
  expect(() => captureManagedCode(f.w, f.run, f.engine)).toThrow(); expect(fs.existsSync(f.code)).toBe(false)
})

test("private/public/实际代码/额外清单文件篡改与坏半目录硬错，不借live重建", async () => {
  const { captureManagedCode, readManagedCode } = await api()
  for (const kind of ["private", "public", "asset", "extra", "missing", "identity", "extra-cache"]) {
    const f = fixture(); captureManagedCode(f.w, f.run, f.engine)
    if (kind === "private") rewrite(f.private, value => { value.status = "approved" })
    else if (kind === "identity") rewrite(f.private, value => { value.workspaceId = randomUUID() })
    else if (kind === "public") rewrite(path.join(f.code, "manifest.json"), value => { value.digest = "0".repeat(64) })
    else if (kind === "extra-cache") { const directory = path.join(f.code, "src/killstata_econometrics_engine/__pycache__"); fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "managed_execution.cpython-312.pyc"), "unchecked-bytecode") }
    else if (kind === "extra") fs.writeFileSync(path.join(f.code, "src/extra.py"), "# surprise\n")
    else { const file = path.join(f.code, "src/a.py"); if (kind === "missing") fs.renameSync(file, file + ".kept"); else { fs.chmodSync(file, 0o600); fs.writeFileSync(file, "# changed\n") } }
    expect(() => readManagedCode(f.w, f.run)).toThrow(); expect(fs.readFileSync(path.join(f.engine, "src/a.py"), "utf8")).toBe("# source A\n")
  }
})

test("源/祖先/目标链接、缺入口/锁、超限在发布前拒绝，不碰原输入", async () => {
  const { captureManagedCode, MAX_MANAGED_CODE_FILE_BYTES } = await api()
  for (const kind of ["file-link", "directory-link", "engine-link", "target-link", "entry", "lock", "oversize"]) {
    const f = fixture(); let engine = f.engine
    if (kind === "file-link") fs.symlinkSync(path.join(f.engine, "src/a.py"), path.join(f.engine, "src/linked.py"))
    else if (kind === "directory-link") fs.symlinkSync(path.join(f.engine, "src/killstata_econometrics_engine"), path.join(f.engine, "src/linked"))
    else if (kind === "engine-link") { engine = f.engine + "-link"; fs.symlinkSync(f.engine, engine) }
    else if (kind === "target-link") fs.symlinkSync(f.engine, f.code)
    else if (kind === "entry") fs.renameSync(path.join(f.engine, "src/killstata_econometrics_engine/managed_execution.py"), path.join(f.engine, "entry.kept"))
    else if (kind === "lock") fs.renameSync(path.join(f.engine, "requirements.lock"), path.join(f.engine, "lock.kept"))
    else fs.writeFileSync(path.join(f.engine, "src/a.py"), Buffer.alloc(MAX_MANAGED_CODE_FILE_BYTES + 1))
    expect(() => captureManagedCode(f.w, f.run, engine)).toThrow(); expect(fs.existsSync(f.private)).toBe(false)
    expect(fs.readFileSync(path.join(f.w.inputs, "data.csv"), "utf8")).toBe("id,y\r\n1,2\r\n")
  }
})

test("整批复制期间早先源改写/新增.py及同FD改写均拒绝，不发布code.json", async () => {
  const { captureManagedCode } = await api()
  for (const kind of ["earlier", "listing", "same-fd"]) {
    const f = fixture(), open = fs.openSync, read = fs.readSync; let changed = false, sourceFD = -1
    const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...rest: any[]) => {
      const fd = (open as any)(file, ...rest)
      if (file === path.join(f.engine, "src/z.py")) {
        sourceFD = fd
        if (kind !== "same-fd" && !changed) { changed = true; fs.writeFileSync(path.join(f.engine, kind === "earlier" ? "src/a.py" : "src/new.py"), "# source B\n") }
      }
      return fd
    }) as any)
    const reading = spyOn(fs, "readSync").mockImplementation(((fd: any, ...rest: any[]) => {
      const n = (read as any)(fd, ...rest)
      if (kind === "same-fd" && fd === sourceFD && n && !changed) { changed = true; fs.writeFileSync(path.join(f.engine, "src/z.py"), "# source B\n") }
      return n
    }) as any)
    try { expect(() => captureManagedCode(f.w, f.run, f.engine)).toThrow() } finally { intercept.mockRestore(); reading.mockRestore() }
    expect(changed).toBe(true); expect(fs.existsSync(f.private)).toBe(false)
  }
})
