import { expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { captureProductSnapshot } from "../src/execution-snapshot"

const ROOT = path.resolve(import.meta.dir, "../../.."), hash = (s: string) => createHash("sha256").update(s).digest("hex")
async function api() { expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/instruction-snapshots.ts")), "private instruction receipt store is missing").toBe(true); return import("../src/instruction-snapshots") }
function fixture() {
  const directory = fs.mkdtempSync(path.join(ROOT, ".cache/instructions-")), id = randomUUID(), root = path.join(directory, id), codexHome = path.join(root, "codex-home")
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 })
  const baseInstructions = path.join(directory, "base.md"), compactPrompt = path.join(directory, "compact.md"), skills = path.join(directory, "skills")
  fs.writeFileSync(baseInstructions, "BASE A\n"); fs.writeFileSync(compactPrompt, "COMPACT A\n"); fs.mkdirSync(skills)
  const product = captureProductSnapshot(path.join(codexHome, "harness-product"), { baseInstructions, compactPrompt, skills })
  return { w: { root, codexHome }, id, product, file: path.join(codexHome, "harness-context.json"), directory }
}
const template = { developerBase: "developer base\n", conventionsBefore: "\n## 约定\n", conventionsAfter: "\nend" }
const receiptInput = (productDigest: string | null, contextDigest: string | null) => ({ productDigest, contextDigest, conventionsText: "  聚类按地区\n", baseInstructions: "BASE A\n", developerInstructions: "实际developer\n  聚类按地区\n" })
const receiptFile = (w: { codexHome: string }, id: string) => path.join(w.codexHome, "harness-threads", id + ".json")
function edit(file: string, change: (v: any) => void) { const raw = JSON.parse(fs.readFileSync(file, "utf8")); change(raw); fs.writeFileSync(file, JSON.stringify(raw) + "\n") }

test("缺私有文件为legacy null，不补拍或创建收据目录", async () => {
  const { readWorkspaceInstructions, readThreadInstructions } = await api(), f = fixture()
  expect(readWorkspaceInstructions(f.w)).toBeNull(); expect(readThreadInstructions(f.w, randomUUID())).toBeNull()
  expect(fs.existsSync(f.file)).toBe(false); expect(fs.existsSync(path.join(f.w.codexHome, "harness-threads"))).toBe(false)
})

test("context绑定工作区与原始模板，摘要确定且0600不可覆盖", async () => {
  const { captureWorkspaceInstructions, readWorkspaceInstructions } = await api(), f = fixture()
  const context = captureWorkspaceInstructions(f.w, template)
  expect(context).toMatchObject({ workspaceId: f.id, ...template })
  const body = { workspaceId: f.id, ...template }
  expect(context.contextDigest).toBe(hash("KillStata.workspace-instructions.v1\0" + JSON.stringify(body)))
  expect(readWorkspaceInstructions(f.w)).toEqual(context); expect(fs.statSync(f.file).mode & 0o777).toBe(0o600)
  const bytes = fs.readFileSync(f.file); expect(() => captureWorkspaceInstructions(f.w, { ...template, developerBase: "B" })).toThrow()
  expect(fs.readFileSync(f.file)).toEqual(bytes)
})

test("线程保存实际全文与SHA，空约定明确记录且不从当前文件补签", async () => {
  const { captureWorkspaceInstructions, bindThreadInstructions, readThreadInstructions } = await api(), f = fixture(), id = randomUUID()
  const context = captureWorkspaceInstructions(f.w, template), input = { ...receiptInput(f.product.digest, context.contextDigest), conventionsText: "" }
  const r = bindThreadInstructions(f.w, id, input)
  expect(r).toMatchObject({ workspaceId: f.id, threadId: id, source: "new_thread", parentThreadId: null, ...input, conventionsSHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" })
  expect(r.baseInstructionsSHA256).toBe(hash(input.baseInstructions)); expect(r.developerInstructionsSHA256).toBe(hash(input.developerInstructions))
  fs.writeFileSync(path.join(f.w.root, "conventions.md"), "以后新线程用的新约定")
  expect(readThreadInstructions(f.w, id)).toEqual(r)
  const file = receiptFile(f.w, id), original = fs.readFileSync(file); expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(() => bindThreadInstructions(f.w, id, { ...input, developerInstructions: "B" })).toThrow(); expect(fs.readFileSync(file)).toEqual(original)
})

test("各自未知digest可为null，fork只记合法非自身parent身份", async () => {
  const { bindThreadInstructions, readThreadInstructions } = await api(), f = fixture(), child = randomUUID(), parent = randomUUID()
  const input = { ...receiptInput(null, null), parentThreadId: parent }
  const r = bindThreadInstructions(f.w, child, input)
  expect(r).toMatchObject({ source: "fork", parentThreadId: parent, productDigest: null, contextDigest: null })
  expect(readThreadInstructions(f.w, child)).toEqual(r)
  expect(() => bindThreadInstructions(f.w, parent, { ...input, parentThreadId: parent })).toThrow()
})

test("已知product/context引用必须匹配本工作区canonical记录，丢失后不能继续读为已固定", async () => {
  const { captureWorkspaceInstructions, bindThreadInstructions, readThreadInstructions } = await api(), f = fixture()
  const context = captureWorkspaceInstructions(f.w, template), id = randomUUID(), input = receiptInput(f.product.digest, context.contextDigest)
  for (const changed of [{ ...input, productDigest: "a".repeat(64) }, { ...input, contextDigest: "b".repeat(64) }]) expect(() => bindThreadInstructions(f.w, randomUUID(), changed)).toThrow()
  bindThreadInstructions(f.w, id, input)
  fs.renameSync(f.file, f.file + ".saved"); expect(() => readThreadInstructions(f.w, id)).toThrow(); fs.renameSync(f.file + ".saved", f.file)
  const product = path.join(f.w.codexHome, "harness-product"); fs.renameSync(product, product + ".saved")
  expect(() => readThreadInstructions(f.w, id)).toThrow()
})

test("错workspace/thread、错全文hash、未知版本和额外字段实际拒绝", async () => {
  const { captureWorkspaceInstructions, bindThreadInstructions, readWorkspaceInstructions, readThreadInstructions } = await api()
  for (const mutate of [(v: any) => v.workspaceId = randomUUID(), (v: any) => v.contextDigest = "a".repeat(64), (v: any) => v.version = 2]) {
    const f = fixture(); captureWorkspaceInstructions(f.w, template); edit(f.file, mutate); expect(() => readWorkspaceInstructions(f.w)).toThrow()
  }
  for (const mutate of [(v: any) => v.threadId = randomUUID(), (v: any) => v.workspaceId = randomUUID(), (v: any) => v.developerInstructionsSHA256 = "a".repeat(64), (v: any) => v.source = "new_thread", (v: any) => v.extra = "bad"]) {
    const f = fixture(), id = randomUUID(); bindThreadInstructions(f.w, id, { ...receiptInput(null, null), parentThreadId: randomUUID() }); edit(receiptFile(f.w, id), mutate)
    expect(() => readThreadInstructions(f.w, id)).toThrow()
  }
})

test("路径/身份/文本类型、UTF8与大小限制均在写入前拒绝", async () => {
  const { captureWorkspaceInstructions, bindThreadInstructions, readThreadInstructions } = await api(), f = fixture()
  for (const id of ["../escape", "a".repeat(36), "x/y", "", "FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF"]) {
    expect(() => bindThreadInstructions(f.w, id, receiptInput(null, null))).toThrow(); expect(() => readThreadInstructions(f.w, id)).toThrow()
  }
  for (const value of ["a".repeat(65537), "\ud800", "bad\0text", null]) expect(() => captureWorkspaceInstructions(f.w, { ...template, developerBase: value } as any)).toThrow()
  expect(() => bindThreadInstructions(f.w, randomUUID(), { ...receiptInput(null, null), conventionsText: "a".repeat(8193) })).toThrow()
  expect(() => captureWorkspaceInstructions({ ...f.w, codexHome: f.directory }, template)).toThrow()
  expect(fs.existsSync(f.file)).toBe(false); expect(fs.existsSync(path.join(f.w.codexHome, "harness-threads"))).toBe(false)
})

test("私有目录/文件链接、坏UTF8/大文件/错误权限不被当作legacy缺失", async () => {
  const { captureWorkspaceInstructions, readWorkspaceInstructions, readThreadInstructions } = await api()
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { fs.renameSync(f.file, f.file + ".saved"); fs.symlinkSync(f.file + ".saved", f.file) },
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(f.file, Buffer.from([255])),
    (f: ReturnType<typeof fixture>) => fs.writeFileSync(f.file, Buffer.alloc(256 * 1024 + 1, 97)),
    (f: ReturnType<typeof fixture>) => fs.chmodSync(f.file, 0o644),
  ]) { const f = fixture(); captureWorkspaceInstructions(f.w, template); mutate(f); expect(() => readWorkspaceInstructions(f.w)).toThrow() }
  const f = fixture(), outside = path.join(f.directory, "outside"); fs.mkdirSync(outside); fs.symlinkSync(outside, path.join(f.w.codexHome, "harness-threads"))
  expect(() => readThreadInstructions(f.w, randomUUID())).toThrow(); expect(fs.readdirSync(outside)).toEqual([])
})

test("原子发布失败保旧文件/有限错误，不能留下可读的半份收据", async () => {
  const { bindThreadInstructions, readThreadInstructions } = await api(), f = fixture(), id = randomUUID()
  const mock = spyOn(fs, "linkSync").mockImplementation(() => { throw Error("PRIVATE_CANARY_CREDENTIAL_TEXT") })
  let caught: unknown
  try { bindThreadInstructions(f.w, id, receiptInput(null, null)) } catch (error) { caught = error } finally { mock.mockRestore() }
  expect(caught).toBeDefined(); expect(String(caught)).not.toContain("PRIVATE_CANARY")
  expect(readThreadInstructions(f.w, id)).toBeNull(); expect(fs.readdirSync(path.join(f.w.codexHome, "harness-threads"))).toEqual([])
})
