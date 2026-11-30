// 合成产品/工作区，仅IO与既有prepare消费；不启动Worker/Native/模型或Python。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID, createHash } from "node:crypto"
import * as fs from "node:fs"
import * as childProcess from "node:child_process"
import path from "node:path"
import { captureProductSnapshot, readProductSnapshot, cloneProductSnapshot } from "../src/execution-snapshot"
import { createWorkspace, listWorkspaces, workspacePaths } from "../src/workspaces"
import { paths } from "../src/config"
import { prepareCodexHome, captureThreadInstructions, baseInstructions } from "../src/codex-home"
import { bindThreadInstructions, readThreadInstructions } from "../src/instruction-snapshots"

const ROOT = path.resolve(import.meta.dir, "../../..")
const parent = process.env.KILLSTATA_PRODUCT_TEST_ROOT ?? path.join(ROOT, ".cache/s12-product-tests")
const adapter = { url: "http://127.0.0.1:1/v1", modelId: "synthetic-product-conditions" }
let directory: string, sources: { baseInstructions: string; compactPrompt: string; skills: string }
let savedPaths: typeof sources, savedEnv: Record<string, string | undefined>, spawn: ReturnType<typeof spyOn>, prefix: ReturnType<typeof spyOn>
beforeEach(() => {
  fs.mkdirSync(parent, { recursive: true }); directory = fs.mkdtempSync(path.join(parent, "case-"))
  savedEnv = Object.fromEntries(["KILLSTATA_DATA_DIR", "KILLSTATA_RUNTIME_DIR", "KILLSTATA_PYTHON", "KILLSTATA_GATE"].map(key => [key, process.env[key]]))
  process.env.KILLSTATA_DATA_DIR = path.join(directory, "data"); process.env.KILLSTATA_RUNTIME_DIR = path.join(directory, "runtime")
  process.env.KILLSTATA_PYTHON = path.join(directory, "runtime/venv/bin/not-a-real-python"); process.env.KILLSTATA_GATE = "off"
  prefix = spyOn(childProcess, "execFileSync").mockImplementation((() => directory) as any)
  spawn = spyOn(childProcess, "spawn").mockImplementation((() => { throw new Error("unexpected child process") }) as any)
  savedPaths = { baseInstructions: paths.baseInstructions, compactPrompt: paths.compactPrompt, skills: paths.skills }
  sources = { baseInstructions: path.join(directory, "base.md"), compactPrompt: path.join(directory, "compact.md"), skills: path.join(directory, "skills") }
  fs.mkdirSync(path.join(sources.skills, "alpha/helpers"), { recursive: true }); fs.mkdirSync(path.join(sources.skills, "beta"))
  fs.writeFileSync(sources.baseInstructions, "base-A\n"); fs.writeFileSync(sources.compactPrompt, "compact-A\n")
  fs.writeFileSync(path.join(sources.skills, "alpha/SKILL.md"), "alpha-A\n")
  fs.writeFileSync(path.join(sources.skills, "alpha/helpers/run.py"), "raise RuntimeError('HELPER_NOT_EXECUTED')\n", { mode: 0o755 })
  fs.writeFileSync(path.join(sources.skills, "alpha/helpers/data.bin"), Buffer.from([0, 255, 17]))
  fs.writeFileSync(path.join(sources.skills, "beta/SKILL.md"), "beta-A\n")
  Object.assign(paths, sources)
})
afterEach(() => {
  expect(spawn).not.toHaveBeenCalled()
  mock.restore(); Object.assign(paths, savedPaths)
  for (const [key, value] of Object.entries(savedEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value
})
const capture = (name: string, selection?: any) => (captureProductSnapshot as any)(path.join(directory, name), sources, selection)
const selected = (snapshot: ReturnType<typeof captureProductSnapshot>) => Object.keys(snapshot.files)
const canonical = (id: string) => path.join(workspacePaths(id).codexHome, "harness-product")
const bytesHash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")

test("默认static规范字节保持；none/空retrieved只有base/compact，retrieved保完整helper", () => {
  const ordinary = capture("default"), all = capture("static", { kind: "static" })
  expect(fs.readFileSync(path.join(ordinary.directory, "manifest.json"))).toEqual(fs.readFileSync(path.join(all.directory, "manifest.json")))
  const none = capture("none", { kind: "none" }), empty = capture("empty", { kind: "retrieved", names: [] })
  expect(selected(none)).toEqual(["base-instructions.md", "compact-prompt.md"])
  expect(empty.digest).toBe(none.digest)
  const subset = capture("subset", { kind: "retrieved", names: ["alpha"] })
  expect(selected(subset)).toEqual(["base-instructions.md", "compact-prompt.md", "skills/alpha/SKILL.md", "skills/alpha/helpers/data.bin", "skills/alpha/helpers/run.py"])
  expect(fs.readFileSync(path.join(subset.directory, "skills/alpha/helpers/data.bin"))).toEqual(Buffer.from([0, 255, 17]))
  expect(fs.statSync(path.join(subset.directory, "skills/alpha/helpers/run.py")).mode & 0o777).toBe(0o755)
  expect(readProductSnapshot(subset.directory)?.digest).toBe(subset.digest)
  expect(capture("unordered", { kind: "retrieved", names: ["beta", "alpha"] }).digest).toBe(all.digest)
})

test("闭选择与受限ASCII名单拒绝null、未知kind、附加字段、重复、越界与未知skill", () => {
  const invalid = [null, {}, { kind: "wrong" }, { kind: "none", names: [] }, { kind: "static", extra: true }, { kind: "retrieved", names: "alpha" },
    { kind: "retrieved", names: ["alpha", "alpha"] }, { kind: "retrieved", names: ["alpha", "ALPHA"] }, { kind: "retrieved", names: ["../alpha"] },
    { kind: "retrieved", names: ["alpha/helpers"] }, { kind: "retrieved", names: ["不存在"] }, { kind: "retrieved", names: ["absent"] },
    { kind: "retrieved", names: Array.from({ length: 513 }, (_, n) => "skill"+n) }]
  for (const [index, value] of invalid.entries()) {
    const destination = path.join(directory, "bad-"+index)
    expect(() => (captureProductSnapshot as any)(destination, sources, value)).toThrow()
    expect(fs.existsSync(path.join(destination, "manifest.json"))).toBe(false)
  }
})

test("明确retrieved不隐去缺marker/非目录/链接；未选helper不混入，none不依赖skills目录", () => {
  fs.mkdirSync(path.join(sources.skills, "unmarked")); fs.writeFileSync(path.join(sources.skills, "plain"), "not skill")
  for (const name of ["unmarked", "plain"]) expect(() => capture("bad-"+name, { kind: "retrieved", names: [name] })).toThrow()
  fs.symlinkSync(path.join(sources.skills, "alpha/helpers/run.py"), path.join(sources.skills, "beta/link.py"))
  expect(capture("only-alpha", { kind: "retrieved", names: ["alpha"] }).files["skills/beta/link.py"]).toBeUndefined()
  expect(() => capture("selected-link", { kind: "retrieved", names: ["beta"] })).toThrow()
  expect(() => capture("static-link")).toThrow()
  const missing = { ...sources, skills: path.join(directory, "missing-skills") }
  const none = (captureProductSnapshot as any)(path.join(directory, "no-skills-source"), missing, { kind: "none" })
  expect(selected(none)).toEqual(["base-instructions.md", "compact-prompt.md"])
})

test("caller在复制期间变更kind/names不改变已固定选择", () => {
  const selection: any = { kind: "retrieved", names: ["alpha"] }, destination = path.join(directory, "fixed-selection"), write = fs.writeFileSync
  Object.defineProperty(selection.names, "map", { value: () => selection.names }) // 不借用caller的数组方法或返回对象。
  let changed = false
  const intercept = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
    const result = (write as any)(file, ...args)
    if (!changed && typeof file === "string" && file.startsWith(destination + path.sep)) { changed = true; selection.kind = "static"; selection.names.splice(0, 1, "beta") }
    return result
  }) as any)
  try {
    const snapshot = (captureProductSnapshot as any)(destination, sources, selection)
    expect(changed).toBe(true); expect(selected(snapshot).filter(name => name.endsWith("/SKILL.md"))).toEqual(["skills/alpha/SKILL.md"])
  } finally { intercept.mockRestore() }
})

test("默认旧capture/clone核心保留；所选源复制期间改变不发布新manifest", () => {
  const original = capture("original"), copy = cloneProductSnapshot(path.join(directory, "copy"), original.directory, original.digest)
  expect(copy.files).toEqual(original.files); expect(copy.digest).toBe(original.digest)
  const destination = path.join(directory, "changing-source"), write = fs.writeFileSync; let changed = false
  const intercept = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
    const result = (write as any)(file, ...args)
    if (!changed && typeof file === "string" && file.startsWith(destination + path.sep)) { changed = true; write(path.join(sources.skills, "alpha/helpers/run.py"), "changed bytes") }
    return result
  }) as any)
  try {
    expect(() => capture("changing-source", { kind: "retrieved", names: ["alpha"] })).toThrow()
    expect(fs.existsSync(path.join(destination, "manifest.json"))).toBe(false)
  } finally { intercept.mockRestore() }
})

test("显式ref新workspace/oldRef回滚各自重物化固定版本，旧thread不重签且live毒化不回退", () => {
  const a = capture("product-A"), refA = { directory: a.directory, expectedDigest: a.digest }
  fs.writeFileSync(sources.baseInstructions, "base-B\n"); fs.writeFileSync(sources.compactPrompt, "compact-B\n")
  const b = capture("product-B", { kind: "none" }), refB = { directory: b.directory, expectedDigest: b.digest }
  fs.writeFileSync(sources.baseInstructions, "LIVE-POISON"); fs.writeFileSync(sources.compactPrompt, "LIVE-POISON")
  const first = (createWorkspace as any)("A", refA), second = (createWorkspace as any)("B", refB), rollback = (createWorkspace as any)("A rollback", refA)
  expect(new Set([first.id, second.id, rollback.id]).size).toBe(3)
  const wA = workspacePaths(first.id), wB = workspacePaths(second.id), wR = workspacePaths(rollback.id)
  const threadId = randomUUID(), receipt = bindThreadInstructions(wA, threadId, captureThreadInstructions(wA))
  const before = bytesHash(path.join(canonical(first.id), "manifest.json"))
  for (let n = 0; n < 2; n++) {
    for (const workspace of [wA, wB, wR]) prepareCodexHome(workspace, adapter.url, { modelId: adapter.modelId })
    expect(baseInstructions(wA)).toBe("base-A\n"); expect(baseInstructions(wB)).toBe("base-B\n"); expect(baseInstructions(wR)).toBe("base-A\n")
    expect(fs.existsSync(path.join(wA.codexHome, "skills/alpha/helpers/run.py"))).toBe(true)
    expect(fs.readdirSync(path.join(wB.codexHome, "skills"))).toEqual([])
    fs.writeFileSync(path.join(wB.codexHome, "skills/stale.txt"), "must disappear")
  }
  expect(readThreadInstructions(wA, threadId)).toEqual(receipt)
  expect(bytesHash(path.join(canonical(first.id), "manifest.json"))).toBe(before)
  expect(readProductSnapshot(canonical(first.id))?.digest).toBe(a.digest)
  expect(readProductSnapshot(canonical(second.id))?.digest).toBe(b.digest)
  expect(prefix).toHaveBeenCalled() // prefix探测仅替身，无解释器进程。
})

test("null/坏ref/错digest/链接与缺来源拒绝且不发布，不静默捕获live", () => {
  const product = capture("reference"), ref = { directory: product.directory, expectedDigest: product.digest }
  const alias = path.join(directory, "source-link"); fs.symlinkSync(product.directory, alias)
  for (const value of [null, {}, { ...ref, extra: true }, { ...ref, expectedDigest: "0".repeat(64) }, { ...ref, directory: "relative" },
    { ...ref, directory: alias }, { ...ref, directory: path.join(directory, "absent") }]) {
    const before = listWorkspaces()
    expect(() => (createWorkspace as any)("must reject", value)).toThrow()
    expect(listWorkspaces()).toEqual(before)
  }
  const ordinary = createWorkspace("undefined preserves legacy default")
  expect(readProductSnapshot(canonical(ordinary.id))?.digest).toBe(product.digest)
})
