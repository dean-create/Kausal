import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import * as snapshots from "../src/execution-snapshot"

const ROOT = path.resolve(import.meta.dir, "../../..")
function api() {
  const clone = (snapshots as any).cloneProductSnapshot
  expect(typeof clone, "product snapshot clone is missing").toBe("function")
  return clone as (destination: string, source: string, expectedDigest: string) => snapshots.ProductSnapshot
}
function fixture(empty = false) {
  const root = fs.mkdtempSync(path.join(ROOT, ".cache/product-clone-")), skills = path.join(root, "skills")
  fs.mkdirSync(skills)
  const sources = { baseInstructions: path.join(root, "base.md"), compactPrompt: path.join(root, "compact.md"), skills }
  fs.writeFileSync(sources.baseInstructions, "父产品A\n"); fs.writeFileSync(sources.compactPrompt, "压缩A\n")
  if (!empty) {
    fs.mkdirSync(path.join(skills, "panel/helpers"), { recursive: true })
    fs.writeFileSync(path.join(skills, "panel/SKILL.md"), "技能A\n")
    fs.writeFileSync(path.join(skills, "panel/helpers/run.py"), "print('A')\n", { mode: 0o755 })
    fs.writeFileSync(path.join(skills, "panel/helpers/data.bin"), Buffer.from([0, 255, 17]))
  }
  const source = path.join(root, "parent"), destination = path.join(root, "child"), original = snapshots.captureProductSnapshot(source, sources)
  return { root, source, destination, original, sources }
}

test("精确克隆父快照且不读取live默认，文件及manifest不共享inode，双向写互不影响", () => {
  const clone = api(), f = fixture(), before = fs.readFileSync(path.join(f.source, "manifest.json"))
  fs.writeFileSync(f.sources.baseInstructions, "LIVE-B-MUST-NOT-APPEAR")
  const result = clone(f.destination, f.source, f.original.digest)
  expect(result).toEqual({ ...f.original, directory: f.destination })
  expect(snapshots.readProductSnapshot(f.destination)).toEqual(result)
  expect(fs.readFileSync(path.join(f.destination, "manifest.json"))).toEqual(before)
  for (const name of ["manifest.json", ...Object.keys(f.original.files)]) {
    const parent = path.join(f.source, name), child = path.join(f.destination, name), a = fs.lstatSync(parent), b = fs.lstatSync(child)
    expect(fs.readFileSync(child)).toEqual(fs.readFileSync(parent)); expect(b.isSymbolicLink()).toBe(false)
    expect(b.nlink).toBe(1); expect([b.dev, b.ino]).not.toEqual([a.dev, a.ino])
    expect(b.mode & 0o777).toBe(name === "manifest.json" ? 0o600 : f.original.files[name]!.mode)
  }
  const parentBase = fs.readFileSync(path.join(f.source, "base-instructions.md"))
  fs.writeFileSync(path.join(f.destination, "base-instructions.md"), "child only")
  expect(fs.readFileSync(path.join(f.source, "base-instructions.md"))).toEqual(parentBase)
  fs.writeFileSync(path.join(f.source, "compact-prompt.md"), "parent only")
  expect(fs.readFileSync(path.join(f.destination, "compact-prompt.md"), "utf8")).toBe("压缩A\n")
})

test("无技能快照也能精确克隆，不要求不存在的skills目录", () => {
  const clone = api(), f = fixture(true)
  expect(fs.existsSync(path.join(f.source, "skills"))).toBe(false)
  expect(clone(f.destination, f.source, f.original.digest).files).toEqual(f.original.files)
})

test("坏digest、legacy缺失与源内容损坏均拒绝且不占目标", () => {
  const clone = api()
  for (const expected of ["a".repeat(64), "bad", null]) {
    const f = fixture(); expect(() => clone(f.destination, f.source, expected as any)).toThrow(); expect(fs.existsSync(f.destination)).toBe(false)
  }
  const missing = fixture(); expect(() => clone(missing.destination, path.join(missing.root, "missing"), missing.original.digest)).toThrow()
  expect(fs.existsSync(missing.destination)).toBe(false)
  for (const change of [
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(path.join(f.source, "base-instructions.md"), "tampered"),
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(path.join(f.source, "auth.json"), "PRIVATE-CANARY"),
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(path.join(f.source, "manifest.json"), "{}"),
  ]) {
    const f = fixture(); change(f)
    expect(() => clone(f.destination, f.source, f.original.digest)).toThrow(); expect(fs.existsSync(f.destination)).toBe(false)
  }
})

test("已存在目标、双向嵌套及源目标祖先链接均拒绝，旧字节保留", () => {
  const clone = api(), existing = fixture(); fs.mkdirSync(existing.destination); fs.writeFileSync(path.join(existing.destination, "keep.txt"), "old")
  expect(() => clone(existing.destination, existing.source, existing.original.digest)).toThrow()
  expect(fs.readFileSync(path.join(existing.destination, "keep.txt"), "utf8")).toBe("old")
  const nested = fixture(), original = fs.readFileSync(path.join(nested.source, "manifest.json"))
  for (const destination of [nested.source, path.join(nested.source, "nested"), nested.root]) expect(() => clone(destination, nested.source, nested.original.digest)).toThrow()
  expect(fs.readFileSync(path.join(nested.source, "manifest.json"))).toEqual(original)
  expect(fs.existsSync(path.join(nested.source, "nested"))).toBe(false)
  for (const kind of ["source", "destination", "ancestor"]) {
    const f = fixture(), alias = path.join(f.root, "alias")
    if (kind === "source") { fs.symlinkSync(f.source, alias); expect(() => clone(f.destination, alias, f.original.digest)).toThrow() }
    if (kind === "destination") { fs.symlinkSync(f.source, f.destination); expect(() => clone(f.destination, f.source, f.original.digest)).toThrow() }
    if (kind === "ancestor") { const actual = path.join(f.root, "actual"); fs.mkdirSync(actual); fs.symlinkSync(actual, alias); expect(() => clone(path.join(alias, "child"), f.source, f.original.digest)).toThrow(); expect(fs.readdirSync(actual)).toEqual([]) }
  }
})

test("复制期间源内容、manifest、同字节inode或清单集合改变均不发布manifest", () => {
  const clone = api()
  for (const kind of ["content", "manifest", "same-bytes", "set"]) {
    const f = fixture(), write = fs.writeFileSync; let changed = false
    const intercept = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
      const result = (write as any)(file, ...args)
      if (!changed && typeof file === "string" && file.startsWith(f.destination + path.sep)) {
        changed = true
        if (kind === "content") write(path.join(f.source, "base-instructions.md"), "modified")
        if (kind === "manifest") write(path.join(f.source, "manifest.json"), "{}")
        if (kind === "same-bytes") { const source = path.join(f.source, "base-instructions.md"), raw = fs.readFileSync(source); fs.renameSync(source, path.join(f.root, "saved-base")); write(source, raw) }
        if (kind === "set") write(path.join(f.source, "auth.json"), "PRIVATE-CANARY")
      }
      return result
    }) as any)
    try { expect(() => clone(f.destination, f.source, f.original.digest)).toThrow() } finally { intercept.mockRestore() }
    expect(changed).toBe(true); expect(fs.existsSync(f.destination)).toBe(true)
    expect(fs.existsSync(path.join(f.destination, "manifest.json"))).toBe(false)
  }
})
