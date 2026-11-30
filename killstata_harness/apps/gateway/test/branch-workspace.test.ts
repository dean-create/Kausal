// 文件工作区准备，不创建Native会话，不复制决定或授执行权。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { captureThreadInstructions, developerInstructionsBase } from "../src/codex-home"
import { readConventionsStrict, saveConventions } from "../src/conventions"
import { readProductSnapshot } from "../src/execution-snapshot"
import { bindThreadInstructions, readWorkspaceInstructions } from "../src/instruction-snapshots"
import { createWorkspace, listWorkspaces, workspaceExists, workspacePaths } from "../src/workspaces"

const ROOT = path.resolve(import.meta.dir, "../../..")
let savedData: string | undefined
beforeEach(() => {
  savedData = process.env.KILLSTATA_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/branch-workspace-"))
})
afterEach(() => {
  mock.restore()
  if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = savedData
})
async function api() {
  expect(fs.existsSync(path.join(ROOT, "apps/gateway/src/branch-workspace.ts")), "branch workspace preparation is missing").toBe(true)
  return import("../src/branch-workspace")
}
function fixture() {
  const info = createWorkspace("parent"), w = workspacePaths(info.id), threadId = randomUUID()
  saveConventions(w, "  ORIGINAL-THREAD-CONVENTIONS\r\n ")
  const instructions = bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  if (instructions.productDigest === null || instructions.contextDigest === null) throw Error("fixture must have fixed product and context")
  fs.writeFileSync(path.join(w.codexHome, "auth.json"), "PRIVATE_AUTH_CANARY")
  fs.writeFileSync(path.join(w.codexHome, "config.toml"), "PRIVATE_CONFIG_CANARY")
  fs.mkdirSync(path.join(w.codexHome, "sessions")); fs.writeFileSync(path.join(w.codexHome, "sessions/history.jsonl"), "PRIVATE_HISTORY_CANARY")
  fs.writeFileSync(path.join(w.inputs, "same.csv"), "parent-input\n")
  fs.writeFileSync(path.join(w.outputs, "same.txt"), "parent-output\n")
  return { info, w, threadId, instructions: { ...instructions, productDigest: instructions.productDigest, contextDigest: instructions.contextDigest } }
}
function files(directory: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(directory).sort().flatMap(name => {
    const full = path.join(directory, name), rel = prefix ? prefix + "/" + name : name
    return fs.lstatSync(full).isDirectory() ? Object.entries(files(full, rel)) : [[rel, fs.readFileSync(full).toString("base64")]]
  }))
}

test("继承父产品与原thread约定，生成child路径且不提前发布workspace", async () => {
  const { stageBranchWorkspace } = await api(), f = fixture(), before = files(f.w.root)
  saveConventions(f.w, "LIVE-CONVENTIONS-MUST-NOT-BE-COPIED")
  const parent = files(f.w.root), draft = stageBranchWorkspace("  child  ", f.w, f.threadId)
  expect(draft.info.name).toBe("child"); expect(draft.info.id).not.toBe(f.info.id)
  expect(draft.paths).toEqual(workspacePaths(draft.info.id))
  expect(workspaceExists(draft.info.id)).toBe(false); expect(listWorkspaces().map(w => w.id)).toEqual([f.info.id])
  expect(readConventionsStrict(draft.paths)).toBe(f.instructions.conventionsText)
  const childContext = readWorkspaceInstructions(draft.paths)!, parentContext = readWorkspaceInstructions(f.w)!
  expect(childContext.developerBase).toBe(developerInstructionsBase(draft.paths))
  expect(childContext.developerBase).not.toContain(f.w.root)
  expect(childContext.contextDigest).not.toBe(parentContext.contextDigest)
  expect(childContext.conventionsBefore).toBe(parentContext.conventionsBefore)
  expect(childContext.conventionsAfter).toBe(parentContext.conventionsAfter)
  expect(draft.templateEquivalent).toBe(true)
  expect(draft.source).toEqual({ workspaceId: f.info.id, threadId: f.threadId, productDigest: f.instructions.productDigest, contextDigest: f.instructions.contextDigest, conventionsSHA256: f.instructions.conventionsSHA256, developerInstructionsSHA256: f.instructions.developerInstructionsSHA256 })
  expect(readProductSnapshot(path.join(draft.paths.codexHome, "harness-product"))?.digest).toBe(f.instructions.productDigest)
  expect(files(f.w.root)).toEqual(parent); expect(before["codex-home/auth.json"]).toBe(parent["codex-home/auth.json"])
  expect(fs.readdirSync(draft.paths.inputs)).toEqual([]); expect(fs.readdirSync(draft.paths.outputs)).toEqual([])
  for (const name of ["auth.json", "config.toml", "sessions", "harness-ledger", "harness-answers", "harness-usage", "harness-threads", "harness-runs"]) expect(fs.existsSync(path.join(draft.paths.codexHome, name))).toBe(false)
})

test("两个草稿同名写入及产品修改互不影响，父文件inode与字节保留", async () => {
  const { stageBranchWorkspace } = await api(), f = fixture(), before = files(f.w.root)
  const a = stageBranchWorkspace("A", f.w, f.threadId), b = stageBranchWorkspace("B", f.w, f.threadId)
  for (const key of ["inputs", "outputs", "repro", "deliveries"] as const) {
    fs.writeFileSync(path.join(a.paths[key], "same.txt"), "A")
    fs.writeFileSync(path.join(b.paths[key], "same.txt"), "B")
    expect(fs.readFileSync(path.join(a.paths[key], "same.txt"), "utf8")).toBe("A")
    expect(fs.readFileSync(path.join(b.paths[key], "same.txt"), "utf8")).toBe("B")
  }
  const relative = "harness-product/base-instructions.md", original = path.join(f.w.codexHome, relative)
  for (const child of [a, b]) {
    const file = path.join(child.paths.codexHome, relative)
    expect(fs.lstatSync(file).ino).not.toBe(fs.lstatSync(original).ino)
    expect(fs.lstatSync(file).nlink).toBe(1)
    expect(fs.lstatSync(child.paths.root).mode & 0o777).toBe(0o700)
  }
  fs.writeFileSync(path.join(a.paths.codexHome, relative), "changed child A")
  expect(fs.readFileSync(path.join(b.paths.codexHome, relative))).toEqual(fs.readFileSync(original))
  expect(files(f.w.root)).toEqual(before)
})

test("legacy未知、错thread或非canonical父路径在分配前拒绝", async () => {
  const { stageBranchWorkspace } = await api(), f = fixture(), parent = path.dirname(f.w.root)
  const before = fs.readdirSync(parent).sort()
  for (const [workspace, thread] of [[f.w, randomUUID()], [f.w, "../foreign"], [{ ...f.w, inputs: f.w.outputs }, f.threadId]] as const) {
    expect(() => stageBranchWorkspace("bad", workspace, thread)).toThrow()
    expect(fs.readdirSync(parent).sort()).toEqual(before)
  }
  const record = path.join(f.w.codexHome, "harness-context.json")
  fs.renameSync(record, record + ".saved")
  expect(() => stageBranchWorkspace("legacy", f.w, f.threadId)).toThrow()
  expect(fs.readdirSync(parent).sort()).toEqual(before)
})

test("旧模板差异明确保留，child始终由可信生成器生成自己的路径", async () => {
  const { stageBranchWorkspace } = await api(), f = fixture()
  // 独立历史workspace使用旧模板，仍有真实私有收据；它不满足中性路径等价。
  const other = createWorkspace("historical"), w = workspacePaths(other.id), threadId = randomUUID()
  const contextFile = path.join(w.codexHome, "harness-context.json")
  fs.renameSync(contextFile, contextFile + ".saved")
  const { captureWorkspaceInstructions } = await import("../src/instruction-snapshots")
  captureWorkspaceInstructions(w, { developerBase: "HISTORICAL DEVELOPER\n", conventionsBefore: "\nOLD-BEFORE\n", conventionsAfter: "\nOLD-AFTER" })
  saveConventions(w, " ORIGINAL "); bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  const draft = stageBranchWorkspace("old source", w, threadId), context = readWorkspaceInstructions(draft.paths)!
  expect(draft.templateEquivalent).toBe(false)
  expect(context.developerBase).toBe(developerInstructionsBase(draft.paths))
  expect(context.conventionsBefore).toBe("\nOLD-BEFORE\n"); expect(context.conventionsAfter).toBe("\nOLD-AFTER")
  expect(workspaceExists(draft.info.id)).toBe(false); expect(workspaceExists(f.info.id)).toBe(true)
})

test("私有来源在准备中变化时不发布，错误不泄露私有路径或异常文本", async () => {
  const { stageBranchWorkspace } = await api(), f = fixture(), parent = path.dirname(f.w.root), write = fs.writeFileSync
  const record = path.join(f.w.codexHome, "harness-threads", f.threadId + ".json")
  let changed = false
  const writing = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
    const result = (write as any)(file, ...args)
    if (!changed && typeof file === "string" && file.endsWith("/conventions.md") && !file.startsWith(f.w.root + path.sep)) {
      changed = true; write(record, "PRIVATE_SOURCE_CORRUPTED_CANARY")
    }
    return result
  }) as any)
  let caught: unknown
  try { stageBranchWorkspace("changed", f.w, f.threadId) } catch (error) { caught = error } finally { writing.mockRestore() }
  expect(changed).toBe(true); expect(caught).toBeInstanceOf(Error)
  expect(String(caught)).not.toContain(f.w.root); expect(String(caught)).not.toContain("PRIVATE_SOURCE_CORRUPTED_CANARY")
  const children = fs.readdirSync(parent).filter(id => id !== f.info.id)
  expect(children).toHaveLength(1)
  expect(fs.existsSync(path.join(parent, children[0]!, "workspace.json"))).toBe(false)
  expect(listWorkspaces().map(w => w.id)).toEqual([f.info.id])
})

test("任一子目录在准备中被链接或新目录替换均拒绝，父文件不变", async () => {
  const { stageBranchWorkspace, BranchWorkspaceError } = await api()
  for (const member of ["inputs", "outputs", "deliveries", "repro", "home"] as const) for (const kind of ["link", "directory"]) {
    const f = fixture(), before = files(f.w.root), write = fs.writeFileSync
    let changed = false, childRoot = ""
    const writing = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
      const result = (write as any)(file, ...args)
      if (!changed && typeof file === "string" && file.endsWith("/conventions.md") && !file.startsWith(f.w.root + path.sep)) {
        changed = true; childRoot = path.dirname(file)
        const relative = member === "home" ? "codex-home/home" : member, target = path.join(childRoot, relative)
        fs.renameSync(target, target + ".saved")
        if (kind === "link") fs.symlinkSync(path.join(f.w.root, relative), target)
        else fs.mkdirSync(target, { mode: 0o700 })
      }
      return result
    }) as any)
    let draft: ReturnType<typeof stageBranchWorkspace> | undefined, caught: unknown
    try { draft = stageBranchWorkspace("replaced child", f.w, f.threadId) } catch (error) { caught = error } finally { writing.mockRestore() }
    expect(changed).toBe(true); expect(caught).toBeInstanceOf(BranchWorkspaceError); expect(draft).toBeUndefined()
    expect(fs.existsSync(path.join(childRoot, "workspace.json"))).toBe(false)
    expect(files(f.w.root)).toEqual(before)
  }
})
