import { expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { readCompletedManagedRun } from "../src/managed-run"
import type { WorkspacePaths } from "../src/workspaces"

const CACHE = path.join(paths.harnessRoot, ".cache/s09-branch-source-20261115"), hash = (v: Buffer) => createHash("sha256").update(v).digest("hex")
async function api() { expect(fs.existsSync(path.resolve(import.meta.dir, "../src/branch-source.ts")), "branch source module missing").toBe(true); return import("../src/branch-source") }
function fixture(baseDirectory?: string) {
  const original = JSON.parse(fs.readFileSync(process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE ?? path.join(paths.harnessRoot, ".cache/managed-v2-frozen-fixture.json"), "utf8"))
  const base = baseDirectory ?? fs.mkdtempSync(path.join(CACHE, "fixture-")), root = path.join(base, "workspaces", path.basename(original.w.root))
  fs.cpSync(original.w.root, root, { recursive: true, preserveTimestamps: true })
  const w = Object.fromEntries(Object.entries(original.w).map(([key, value]) => [key, (value as string).replace(original.w.root, root)])) as WorkspacePaths
  const rebase = (value: any): boolean => { let changed = false; if (value && typeof value === "object") for (const key of Object.keys(value)) { if (key === "workspaceRoot" && value[key] === original.w.root) { value[key] = root; changed = true } else if (rebase(value[key])) changed = true }; return changed }
  const visit = (directory: string) => { for (const name of fs.readdirSync(directory)) { const file = path.join(directory, name), stat = fs.lstatSync(file); if (stat.isDirectory()) visit(file); else if (name.endsWith(".json")) { const value = JSON.parse(fs.readFileSync(file, "utf8")); if (rebase(value)) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(value) + "\n"); fs.chmodSync(file, stat.mode & 0o777) } } } }
  visit(path.join(w.inputs, ".ks-managed")); visit(path.join(w.codexHome, "harness-runs"))
  fs.rmSync(path.join(w.codexHome, "harness-prefix-cache"), { recursive: true, force: true })
  const receipt = readCompletedManagedRun(w, original.runId)!
  expect(receipt?.version).toBe(2)
  for (const name of ["auth.json", "config.toml", "history.jsonl", "harness-usage"]) fs.writeFileSync(path.join(w.codexHome, name), "PRIVATE-CANARY")
  return { w, base, receipt, threadId: receipt.threadId, runId: receipt.runId }
}
function child(base: string) {
  return workspaceAt(path.join(base, "workspaces", randomUUID()))
}
function workspaceAt(root: string) {
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), repro: path.join(root, "repro"), deliveries: path.join(root, "deliveries"), codexHome: path.join(root, "codex-home") }
  for (const d of [w.inputs, w.outputs, w.repro, w.deliveries, path.join(w.codexHome, "home")]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  return w
}
function files(root: string, prefix = ""): Record<string, string> { return Object.fromEntries(fs.readdirSync(root).sort().flatMap(name => { const rel = prefix ? prefix + "/" + name : name, full = path.join(root, name); return fs.lstatSync(full).isDirectory() ? Object.entries(files(full, rel)) : [[rel, hash(fs.readFileSync(full))]] })) }
function expectCode(run: () => unknown, code: string) { let error: any; try { run() } catch (e) { error = e }; expect(error?.code).toBe(code); expect(String(error)).not.toContain("/Users/"); expect(String(error)).not.toContain("PRIVATE-CANARY") }

test("exact v2 source and independent copies preserve origin IDs, input/code bytes and unknown environment", async () => {
  const { inspectBranchSource } = await api(), f = fixture(), before = files(f.w.root)
  const source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), w = child(f.base), id = randomUUID()
  expect(source.basis.source).toMatchObject({ workspaceId: path.basename(f.w.root), threadId: f.threadId, runId: f.runId, resultSHA256: f.receipt.result.sha256 })
  expect(source.basis.spec).toEqual(f.receipt.spec); expect(source.basis.environment.cacheReusable).toBe(false)
  expect(source.basis.environment.platform).toBeNull(); expect(source.basis.environment.previewPythonSHA256).toMatch(/^[a-f0-9]{64}$/)
  expect(source.basis.inputs[0]?.effectiveReadSHA256).toBe(f.receipt.observations.reads[0].receipt.rowIdentity.readSha256)
  expect(source.files.some(item => /(?:auth|config\.toml|history|usage)/.test(item.path))).toBe(false)
  const receipt = source.copyTo(w, id)
  expect(receipt.basisSHA256).toBe(source.digest); expect(receipt.childWorkspaceId).toBe(path.basename(w.root))
  expect(fs.existsSync(path.join(w.codexHome, "harness-branches", id, "copy.json"))).toBe(true)
  expect(JSON.parse(fs.readFileSync(path.join(w.inputs, "research-branch.json"), "utf8"))).toEqual(source.basis)
  expect(source.basis.decision).not.toHaveProperty("value")
  for (const artifact of f.receipt.artifacts) expect(hash(fs.readFileSync(path.join(w.inputs, ".ks-branch", id, "artifacts", path.basename(artifact.path))))).toBe(artifact.sha256)
  const origin = JSON.parse(fs.readFileSync(path.join(w.codexHome, "harness-branches", id, "source/codex-home/harness-runs", f.runId, "completed.json"), "utf8"))
  expect(origin.workspaceId).toBe(f.receipt.workspaceId); expect(origin.runId).toBe(f.runId); expect(origin.workspaceRoot).toBe(f.w.root)
  for (const input of f.receipt.prepared.inputs) {
    const original = path.join(f.w.inputs, ".ks-managed", f.runId, "inputs", input.inputName), copied = path.join(w.inputs, input.inputName)
    expect(fs.readFileSync(copied)).toEqual(fs.readFileSync(original)); expect(fs.lstatSync(copied).ino).not.toBe(fs.lstatSync(original).ino); expect(fs.lstatSync(copied).nlink).toBe(1); expect(fs.lstatSync(copied).mode & 0o777).toBe(0o444)
  }
  for (const file of receipt.files) expect(hash(fs.readFileSync(path.join(w.root, file.path)))).toBe(file.sha256)
  expect(files(f.w.root)).toEqual(before)
  expect(fs.existsSync(path.join(w.root, "ledger"))).toBe(false); expect(fs.existsSync(path.join(w.codexHome, "harness-runs"))).toBe(false)
  expect(fs.readdirSync(w.outputs)).toEqual([]); expect(fs.existsSync(path.join(w.root, "workspace.json"))).toBe(false)
}, 30_000)

test("private copy reads after parent removal and rejects changed bytes or an incomplete descriptor", async () => {
  const { inspectBranchSource, readBranchCopy } = await api()
  for (const kind of ["recovery", "copied-source", "visible-input", "receipt"]) {
    const f = fixture(), source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), w = child(f.base), id = randomUUID(), expected = source.copyTo(w, id)
    fs.renameSync(f.w.root, f.w.root + ".saved")
    if (kind === "recovery") { expect(readBranchCopy(w, id, source.digest)).toEqual(expected); continue }
    const target = kind === "copied-source" ? path.join(w.codexHome, "harness-branches", id, "source/codex-home/harness-runs", f.runId, "result.json") : kind === "visible-input" ? path.join(w.inputs, f.receipt.prepared.inputs[0]!.inputName) : path.join(w.codexHome, "harness-branches", id, "copy.json")
    fs.chmodSync(target, 0o600)
    if (kind === "receipt") { const value = JSON.parse(fs.readFileSync(target, "utf8")); value.files.pop(); fs.writeFileSync(target, JSON.stringify(value) + "\n") }
    else fs.writeFileSync(target, "PRIVATE-CANARY")
    expectCode(() => readBranchCopy(w, id, source.digest), "branch_changed")
  }
}, 30_000)

test("malformed identity/hash and foreign run scope reject before any copy", async () => {
  const { inspectBranchSource } = await api(), f = fixture()
  for (const args of [["../bad", f.runId, f.receipt.result.sha256], [f.threadId, "../bad", f.receipt.result.sha256], [f.threadId, f.runId, "BAD"]]) expectCode(() => inspectBranchSource(f.w, args[0]!, args[1]!, args[2]!), "branch_invalid")
  expectCode(() => inspectBranchSource(f.w, randomUUID(), f.runId, f.receipt.result.sha256), "branch_missing")
  expectCode(() => inspectBranchSource(f.w, f.threadId, randomUUID(), f.receipt.result.sha256), "branch_missing")
  expectCode(() => inspectBranchSource(f.w, f.threadId, f.runId, "0".repeat(64)), "branch_changed")
}, 30_000)

test("fixed input links, source drift and oversized source reject without a completed copy", async () => {
  const { inspectBranchSource } = await api()
  for (const kind of ["link", "drift", "limit"]) {
    const f = fixture(), fixed = path.join(f.w.inputs, ".ks-managed", f.runId, "inputs", f.receipt.prepared.inputs[0]!.inputName)
    if (kind === "link") { fs.renameSync(fixed, fixed + ".saved"); fs.symlinkSync(fixed + ".saved", fixed); expectCode(() => inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), "branch_changed") }
    if (kind === "limit") { fs.chmodSync(fixed, 0o644); fs.truncateSync(fixed, 512 * 1024 * 1024 + 1); expectCode(() => inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), "branch_limit") }
    if (kind === "drift") {
      const source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), w = child(f.base), id = randomUUID()
      fs.chmodSync(fixed, 0o644); fs.writeFileSync(fixed, "changed source")
      expectCode(() => source.assertCurrent(), "branch_changed"); expectCode(() => source.copyTo(w, id), "branch_changed")
      expect(fs.existsSync(path.join(w.codexHome, "harness-branches", id, "copy.json"))).toBe(false)
    }
  }
}, 30_000)

test("copy-time source or child directory replacement cannot publish private completion", async () => {
  const { inspectBranchSource } = await api()
  for (const kind of ["source", "child-directory"]) {
    const f = fixture(), source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), w = child(f.base), id = randomUUID(), write = fs.writeFileSync
    let changed = false
    const hook = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
      const result = (write as any)(file, ...args)
      if (!changed && typeof file === "string" && file === path.join(w.codexHome, "harness-branches", id, "basis.json")) {
        changed = true
        if (kind === "source") { const target = path.join(f.w.codexHome, "harness-runs", f.runId, "completed.json"); write(target, "PRIVATE-CANARY") }
        else { fs.renameSync(w.outputs, w.outputs + ".saved"); fs.symlinkSync(f.w.outputs, w.outputs) }
      }
      return result
    }) as any)
    try { expectCode(() => source.copyTo(w, id), "branch_changed") } finally { hook.mockRestore() }
    expect(changed).toBe(true); expect(fs.existsSync(path.join(w.codexHome, "harness-branches", id, "copy.json"))).toBe(false)
  }
}, 30_000)

test("source and child ancestor identities reject both directions even through a filesystem case alias", async () => {
  const { inspectBranchSource } = await api()
  for (const direction of ["child-in-source", "source-in-child"]) {
    const outer = path.join(CACHE, randomUUID()), f = direction === "child-in-source" ? fixture() : fixture(outer)
    const actual = direction === "child-in-source" ? workspaceAt(path.join(f.w.root, "nested", randomUUID())) : workspaceAt(outer)
    const alias = Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, value.replace("s09-branch-source-20261115", "S09-BRANCH-SOURCE-20261115")])) as WorkspacePaths
    // APFS上跑实际别名；区分大小写的文件系统仍验证双向嵌套，不能虚报别名覆盖。
    const selected = fs.existsSync(alias.root) ? alias : actual
    expect(fs.realpathSync(selected.root)).toBe(fs.realpathSync(actual.root))
    const source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), id = randomUUID()
    expectCode(() => source.copyTo(selected, id), "branch_invalid")
    expect(fs.existsSync(path.join(actual.codexHome, "harness-branches", id, "copy.json"))).toBe(false)
  }
}, 30_000)

test("a directory swap at final copy receipt publication rejects and leaves no readable completion", async () => {
  const { inspectBranchSource, readBranchCopy } = await api(), f = fixture(), source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), w = child(f.base), id = randomUUID(), write = fs.writeFileSync
  let replaced = false
  const hook = spyOn(fs, "writeFileSync").mockImplementation(((file: any, ...args: any[]) => {
    if (!replaced && file === path.join(w.codexHome, "harness-branches", id, "copy.json")) { replaced = true; fs.renameSync(w.outputs, w.outputs + ".saved"); fs.symlinkSync(f.w.outputs, w.outputs) }
    return (write as any)(file, ...args)
  }) as any)
  try { expectCode(() => source.copyTo(w, id), "branch_changed") } finally { hook.mockRestore() }
  expect(replaced).toBe(true)
  fs.renameSync(w.outputs, w.outputs + ".linked"); fs.renameSync(w.outputs + ".saved", w.outputs)
  expectCode(() => readBranchCopy(w, id, source.digest), "branch_changed")
  expect(fs.existsSync(path.join(w.codexHome, "harness-branches", id, "copy.json"))).toBe(false)
}, 30_000)

test("reading an existing copy rejects a linked unused output directory without the parent", async () => {
  const { inspectBranchSource, readBranchCopy } = await api(), f = fixture(), source = inspectBranchSource(f.w, f.threadId, f.runId, f.receipt.result.sha256), w = child(f.base), id = randomUUID()
  source.copyTo(w, id); fs.renameSync(f.w.root, f.w.root + ".saved")
  fs.renameSync(w.outputs, w.outputs + ".saved"); fs.symlinkSync(path.join(f.w.root + ".saved", "outputs"), w.outputs)
  expectCode(() => readBranchCopy(w, id, source.digest), "branch_changed")
}, 30_000)
