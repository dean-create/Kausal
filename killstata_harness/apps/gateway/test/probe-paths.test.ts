import { afterEach, beforeEach, expect, spyOn, mock, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import * as workspaces from "../src/workspaces"
const ROOT = path.resolve(import.meta.dir, "../../..")
let directory: string, saved: string | undefined
beforeEach(() => { saved = process.env.KILLSTATA_DATA_DIR; directory = fs.mkdtempSync(path.join(ROOT, ".cache/probe-paths-")); process.env.KILLSTATA_DATA_DIR = directory; expect(typeof (workspaces as any).createProbePaths).toBe("function") })
afterEach(() => { mock.restore(); if (saved === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = saved })
const create = (id: unknown) => { expect(workspaces).toHaveProperty("createProbePaths"); return (workspaces as any).createProbePaths(id) as workspaces.WorkspacePaths }
test("私有路径独占创建0700，普通列表/附件路径没有probe", () => {
  const normal = workspaces.createWorkspace("ordinary"), id = randomUUID(), p = create(id)
  expect(p.root).toBe(path.join(directory, "probes", id)); expect(p.inputs).toBe(path.join(p.root, "inputs"))
  for (const d of [p.root, p.inputs, p.outputs, p.repro, p.codexHome, path.join(p.codexHome, "home")]) expect(fs.statSync(d).mode & 0o777).toBe(0o700)
  expect(fs.existsSync(path.join(p.root, "workspace.json"))).toBe(false); expect(fs.existsSync(p.deliveries)).toBe(false)
  expect(workspaces.listWorkspaces().map(x => x.id)).toEqual([normal.id]); expect(workspaces.workspaceExists(id)).toBe(false)
  expect(workspaces.workspacePaths(id).root).toBe(path.join(directory, "workspaces", id)); expect(fs.existsSync(workspaces.workspacePaths(id).root)).toBe(false)
})
test("坏id在路径IO前拒绝，不执行对象toString", () => {
  let coerced = 0; const mkdir = spyOn(fs, "mkdirSync"), stat = spyOn(fs, "lstatSync")
  for (const id of ["", "../escape", "/absolute", "a".repeat(35), "A".repeat(36), null, 1, { toString() { coerced++; return randomUUID() } }]) expect(() => create(id)).toThrow()
  expect(coerced).toBe(0); expect(mkdir).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled()
})
test("已有run/文件/链接均拒绝，原目录和目标字节不改", () => {
  fs.mkdirSync(path.join(directory, "probes"))
  for (const kind of ["directory", "file", "link"] as const) {
    const id = randomUUID(), run = path.join(directory, "probes", id), protectedFile = path.join(directory, kind + ".txt"); fs.writeFileSync(protectedFile, "synthetic preserved")
    if (kind === "directory") { fs.mkdirSync(run); fs.writeFileSync(path.join(run, "before"), "old") }
    if (kind === "file") fs.writeFileSync(run, "old")
    if (kind === "link") fs.symlinkSync(protectedFile, run)
    expect(() => create(id)).toThrow(); expect(fs.readFileSync(protectedFile, "utf8")).toBe("synthetic preserved")
    expect(kind === "directory" ? fs.readdirSync(run) : kind === "file" ? fs.readFileSync(run, "utf8") : fs.readlinkSync(run)).toEqual(kind === "directory" ? ["before"] : kind === "file" ? "old" : protectedFile)
  }
})
test("probes父symlink/非目录拒绝，不在目标创建run", () => {
  const outside = fs.mkdtempSync(path.join(ROOT, ".cache/probe-path-target-")), id = randomUUID(), parent = path.join(directory, "probes")
  fs.symlinkSync(outside, parent); expect(() => create(id)).toThrow(); expect(fs.readdirSync(outside)).toEqual([])
  fs.renameSync(parent, parent + ".preserved-link"); fs.writeFileSync(parent, "preserved parent"); expect(() => create(id)).toThrow(); expect(fs.readFileSync(parent, "utf8")).toBe("preserved parent")
})
