import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "../../.."), hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
async function api() {
  expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/execution-snapshot.ts")), "product snapshot module is missing").toBe(true)
  return import("../src/execution-snapshot")
}
function fixture(reverse = false) {
  const root = fs.mkdtempSync(path.join(ROOT, ".cache/snapshot-"))
  const sources = { baseInstructions: path.join(root, "base.md"), compactPrompt: path.join(root, "compact.md"), skills: path.join(root, "skills") }
  fs.mkdirSync(sources.skills); fs.writeFileSync(sources.baseInstructions, "产品基础指令A\n"); fs.writeFileSync(sources.compactPrompt, "研究压缩A\n")
  const files: [string, Buffer | string, number][] = [["panel/SKILL.md", "面板技能A\n", 0o644], ["panel/helpers/run.py", "print('A')\n", 0o744], ["panel/helpers/data.bin", Buffer.from([0, 255, 17]), 0o644], ["report/SKILL.md", "报告技能A\n", 0o644]]
  for (const [name, value, mode] of reverse ? [...files].reverse() : files) { const f = path.join(sources.skills, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, value, { mode }) }
  fs.writeFileSync(path.join(sources.skills, "AGENTS.md"), "此根规则不能进入快照")
  fs.writeFileSync(path.join(sources.skills, "CLAUDE.md"), "此旧根规则不能进入快照")
  fs.mkdirSync(path.join(sources.skills, "not-a-skill")); fs.writeFileSync(path.join(sources.skills, "not-a-skill/private.txt"), "未选目录不读取")
  return { root, sources, destination: path.join(root, "snapshot") }
}
function editManifest(directory: string, change: (m: any) => void) {
  const f = path.join(directory, "manifest.json"), m = JSON.parse(fs.readFileSync(f, "utf8")); change(m); fs.writeFileSync(f, JSON.stringify(m) + "\n")
}

test("缺目录只返回legacy null；已存在的不完整目录必须拒绝", async () => {
  const { readProductSnapshot } = await api(), f = fixture()
  expect(readProductSnapshot(f.destination)).toBeNull(); expect(fs.existsSync(f.destination)).toBe(false)
  fs.mkdirSync(f.destination); expect(() => readProductSnapshot(f.destination)).toThrow()
})

test("固定字节、清单、执行位和摘要往返，根规则与无SKILL目录不进入快照", async () => {
  const { captureProductSnapshot, readProductSnapshot } = await api(), f = fixture(), value = captureProductSnapshot(f.destination, f.sources)
  expect(value.baseInstructions).toBe("产品基础指令A\n"); expect(value.compactPrompt).toBe("研究压缩A\n")
  expect(Object.keys(value.files)).toEqual(["base-instructions.md", "compact-prompt.md", "skills/panel/SKILL.md", "skills/panel/helpers/data.bin", "skills/panel/helpers/run.py", "skills/report/SKILL.md"])
  expect(value.files["base-instructions.md"]).toEqual({ sha256: hash("产品基础指令A\n"), bytes: Buffer.byteLength("产品基础指令A\n"), mode: 0o644 })
  expect(fs.readFileSync(path.join(f.destination, "skills/panel/helpers/data.bin"))).toEqual(Buffer.from([0, 255, 17]))
  expect(value.files["skills/panel/helpers/run.py"]!.mode).toBe(0o744)
  expect(fs.lstatSync(path.join(f.destination, "skills/panel/helpers/run.py")).mode & 0o777).toBe(0o744)
  expect(fs.existsSync(path.join(f.destination, "skills/AGENTS.md"))).toBe(false)
  expect(fs.existsSync(path.join(f.destination, "skills/CLAUDE.md"))).toBe(false)
  expect(readProductSnapshot(f.destination)).toEqual(value)
  expect(JSON.stringify(JSON.parse(fs.readFileSync(path.join(f.destination, "manifest.json"), "utf8")))).not.toContain(f.root)
})

test("同字节不同遍历顺序/路径摘要相同，改指令/helper/执行位摘要各自变化", async () => {
  const { captureProductSnapshot } = await api(), a = fixture(), b = fixture(true)
  const original = captureProductSnapshot(a.destination, a.sources).digest
  expect(captureProductSnapshot(b.destination, b.sources).digest).toBe(original)
  for (const change of [
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(f.sources.baseInstructions, "产品基础指令B\n"),
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(f.sources.compactPrompt, "研究压缩B\n"),
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(path.join(f.sources.skills, "panel/helpers/data.bin"), Buffer.from([0, 254, 17])),
    (f: ReturnType<typeof fixture>) => fs.chmodSync(path.join(f.sources.skills, "panel/helpers/run.py"), 0o644),
  ]) { const f = fixture(); change(f); expect(captureProductSnapshot(f.destination, f.sources).digest).not.toBe(original) }
})

test("已有目标拒绝覆盖并保原字节，目标不能位于技能源树内", async () => {
  const { captureProductSnapshot } = await api(), f = fixture(); captureProductSnapshot(f.destination, f.sources)
  const before = fs.readFileSync(path.join(f.destination, "manifest.json"))
  expect(() => captureProductSnapshot(f.destination, f.sources)).toThrow()
  expect(fs.readFileSync(path.join(f.destination, "manifest.json"))).toEqual(before)
  const nested = path.join(f.sources.skills, "new-snapshot")
  expect(() => captureProductSnapshot(nested, f.sources)).toThrow(); expect(fs.existsSync(nested)).toBe(false)
})

test("源文件、已选技能后代及祖先链接拒绝，外部原件不变", async () => {
  const { captureProductSnapshot } = await api()
  for (const kind of ["base", "helper", "skill", "ancestor"]) {
    const f = fixture(), original = fs.readFileSync(f.sources.baseInstructions)
    if (kind === "base") { const alias = path.join(f.root, "alias.md"); fs.symlinkSync(f.sources.baseInstructions, alias); f.sources.baseInstructions = alias }
    if (kind === "helper") fs.symlinkSync(f.sources.baseInstructions, path.join(f.sources.skills, "panel/link.md"))
    if (kind === "skill") fs.symlinkSync(path.join(f.sources.skills, "panel"), path.join(f.sources.skills, "alias"))
    if (kind === "ancestor") { const alias = path.join(f.root, "alias"); fs.symlinkSync(f.sources.skills, alias); f.sources.skills = alias }
    expect(() => captureProductSnapshot(f.destination, f.sources)).toThrow()
    expect(fs.readFileSync(f.sources.baseInstructions)).toEqual(original)
    expect(fs.existsSync(f.destination)).toBe(false)
  }
})

test("坏UTF8、NUL指令、超限文件与非法参数在占用目标之前拒绝", async () => {
  const { captureProductSnapshot, MAX_PRODUCT_FILE_BYTES } = await api()
  for (const raw of [Buffer.from([255]), Buffer.from("hello\0world"), Buffer.alloc(MAX_PRODUCT_FILE_BYTES + 1, 97)]) {
    const f = fixture(); fs.writeFileSync(f.sources.baseInstructions, raw)
    expect(() => captureProductSnapshot(f.destination, f.sources)).toThrow(); expect(fs.existsSync(f.destination)).toBe(false)
  }
  const f = fixture()
  expect(() => captureProductSnapshot(f.destination, { ...f.sources, baseInstructions: "relative.md" })).toThrow()
  expect(() => captureProductSnapshot(f.destination, { ...f.sources, extra: "ignored" } as any)).toThrow()
})

test("坏manifest版本/路径/尺寸/hash/mode与未列文件不能读为快照", async () => {
  const { captureProductSnapshot, readProductSnapshot } = await api()
  for (const mutate of [
    (m: any) => m.version = 2, (m: any) => m.digest = "a".repeat(64),
    (m: any) => m.files["base-instructions.md"].bytes++, (m: any) => m.files["base-instructions.md"].sha256 = "b".repeat(64),
    (m: any) => m.files["skills/panel/helpers/run.py"].mode = 0o4777,
    (m: any) => m.files["../escape"] = m.files["base-instructions.md"],
    (m: any) => m.files["/absolute"] = m.files["base-instructions.md"],
    (m: any) => m.files["skills/panel/../escape"] = m.files["base-instructions.md"],
  ]) { const f = fixture(); captureProductSnapshot(f.destination, f.sources); editManifest(f.destination, mutate); expect(() => readProductSnapshot(f.destination)).toThrow() }
  const f = fixture(); captureProductSnapshot(f.destination, f.sources)
  fs.writeFileSync(path.join(f.destination, "extra.txt"), "not listed"); expect(() => readProductSnapshot(f.destination)).toThrow()
})

test("内容同尺寸篡改、丢文件、链接或helper执行位变化一律硬错", async () => {
  const { captureProductSnapshot, readProductSnapshot } = await api()
  for (const mutate of [
    (d: string) => fs.writeFileSync(path.join(d, "base-instructions.md"), "产品基础指令B\n"),
    (d: string) => fs.renameSync(path.join(d, "compact-prompt.md"), path.join(d, "missing.md")),
    (d: string) => fs.chmodSync(path.join(d, "skills/panel/helpers/run.py"), 0o644),
    (d: string) => { fs.renameSync(path.join(d, "compact-prompt.md"), path.join(d, "outside.md")); fs.symlinkSync(path.join(d, "outside.md"), path.join(d, "compact-prompt.md")) },
  ]) { const f = fixture(); captureProductSnapshot(f.destination, f.sources); mutate(f.destination); expect(() => readProductSnapshot(f.destination)).toThrow() }
})

test("源在复制期间变化不发布manifest，失败目录保留而非覆盖旧快照", async () => {
  const { captureProductSnapshot } = await api(), f = fixture(), write = fs.writeFileSync
  let changed = false
  const mock = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
    const result = (write as any)(file, ...args)
    if (!changed && typeof file === "string" && file.startsWith(f.destination + path.sep)) { changed = true; write(f.sources.baseInstructions, "产品基础指令B\n") }
    return result
  }) as any)
  try { expect(() => captureProductSnapshot(f.destination, f.sources)).toThrow() } finally { mock.mockRestore() }
  expect(changed).toBe(true); expect(fs.existsSync(f.destination)).toBe(true)
  expect(fs.existsSync(path.join(f.destination, "manifest.json"))).toBe(false)
})


test("SKILL.md目录不能冒充可加载技能文件", async () => {
  const { captureProductSnapshot } = await api(), f = fixture(), marker = path.join(f.sources.skills, "panel/SKILL.md")
  fs.renameSync(marker, marker + ".old"); fs.mkdirSync(marker)
  expect(() => captureProductSnapshot(f.destination, f.sources)).toThrow()
  expect(fs.existsSync(f.destination)).toBe(false)
})

test("严格umask仍保留helper原执行位", async () => {
  const { captureProductSnapshot } = await api(), f = fixture(), helper = path.join(f.sources.skills, "panel/helpers/run.py")
  fs.chmodSync(helper, 0o755); const previous = process.umask(0o077)
  try { const value = captureProductSnapshot(f.destination, f.sources); expect(value.files["skills/panel/helpers/run.py"]!.mode).toBe(0o755); expect(fs.lstatSync(path.join(f.destination, "skills/panel/helpers/run.py")).mode & 0o111).toBe(0o111) }
  finally { process.umask(previous) }
})


test("超长清单在复制前按manifest限额拒绝，不能捕获后才读不回", async () => {
  const { captureProductSnapshot } = await api(), f = fixture()
  const directory = path.join(f.sources.skills, "panel", ...Array.from({ length: 3 }, () => "a".repeat(200)))
  fs.mkdirSync(directory, { recursive: true })
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(directory, `f${i}.bin`), "a")
  expect(() => captureProductSnapshot(f.destination, f.sources)).toThrow()
  expect(fs.existsSync(f.destination)).toBe(false)
})
