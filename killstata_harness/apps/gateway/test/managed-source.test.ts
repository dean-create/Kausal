// 使用原公开v2固定事实；thread工厂为明确替身，零模型、拟合及研究Python。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { captureThreadInstructions } from "../src/codex-home"
import { paths } from "../src/config"
import { resolveEffectiveConventionsStrict, saveConventions } from "../src/conventions"
import { readDataChangePreview } from "../src/data-changes"
import { bindThreadInstructions, readThreadInstructions } from "../src/instruction-snapshots"
import { readLedger } from "../src/ledger"
import { captureManagedApproval } from "../src/managed-approval"
import { assertManagedInputsCurrent } from "../src/managed-inputs"
import { copyIntoInputs } from "../src/local-files"
import { readBranchCopy } from "../src/branch-source"
import { inventoryManagedCode } from "../src/managed-code"
import { readCompletedManagedRun } from "../src/managed-run"
import { preparePrefixCache } from "../src/prefix-cache"
import { ResearchBranchService, readResearchBranchOriginDetails } from "../src/research-branches"
import { createWorkspace, renameWorkspace, trashFile, workspacePaths } from "../src/workspaces"

const ROOT = paths.harnessRoot, candidate = path.resolve(import.meta.dir, "../src/managed-source.ts")
const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object"
  ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
let savedData: string | undefined, engineRoot: string
beforeEach(() => {
  savedData = process.env.KILLSTATA_DATA_DIR; engineRoot = paths.engine
  process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/s09-managed-source-"))
})
afterEach(() => {
  mock.restore(); paths.engine = engineRoot
  if (savedData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = savedData
})
async function api() {
  expect(fs.existsSync(candidate), "trusted managed source resolver is missing").toBe(true)
  return import(candidate) as Promise<typeof import("../src/managed-source")>
}
function fixture() {
  const file = process.env.KILLSTATA_MANAGED_V2_TEST_FIXTURE ?? path.join(ROOT, ".cache/managed-v2-frozen-fixture.json")
  const original = JSON.parse(fs.readFileSync(file, "utf8")), w = workspacePaths(path.basename(original.w.root))
  fs.mkdirSync(path.dirname(w.root), { recursive: true, mode: 0o700 })
  fs.cpSync(original.w.root, w.root, { recursive: true, preserveTimestamps: true })
  const rebase = (value: any): boolean => {
    let changed = false
    if (value && typeof value === "object") for (const key of Object.keys(value)) {
      if (key === "workspaceRoot" && value[key] === original.w.root) { value[key] = w.root; changed = true }
      else if (rebase(value[key])) changed = true
    }
    return changed
  }
  const visit = (directory: string) => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name), stat = fs.lstatSync(file)
      if (stat.isDirectory()) visit(file)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(fs.readFileSync(file, "utf8"))
        if (rebase(value)) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(value) + "\n"); fs.chmodSync(file, stat.mode & 0o777) }
      }
    }
  }
  visit(path.join(w.inputs, ".ks-managed")); visit(path.join(w.codexHome, "harness-runs"))
  fs.rmSync(path.join(w.codexHome, "harness-prefix-cache"), { recursive: true, force: true })
  for (const name of fs.readdirSync(path.join(w.inputs, ".ks-managed"))) {
    fs.rmSync(path.join(w.inputs, ".ks-managed", name, "prefix-cache"), { recursive: true, force: true })
    fs.rmSync(path.join(w.inputs, ".ks-managed", name, "prefix-cache.json"), { force: true })
  }
  for (const name of fs.readdirSync(path.join(w.codexHome, "harness-runs"))) {
    fs.rmSync(path.join(w.codexHome, "harness-runs", name, "prefix-cache.report.json"), { force: true })
    fs.rmSync(path.join(w.codexHome, "harness-runs", name, "prefix-cache.json"), { force: true })
  }
  const receipt = readCompletedManagedRun(w, original.runId)!
  expect(receipt.version).toBe(2)
  const service = new ResearchBranchService(w, workspaceId => ({
    async start() { const child = workspacePaths(workspaceId), id = randomUUID(); bindThreadInstructions(child, id, captureThreadInstructions(child)); return id },
    async close() {},
  }))
  const preview = service.preview(receipt.threadId, receipt.runId, receipt.result.sha256)
  return {
    w, receipt, preview,
    async branch() {
      const current = service.preview(receipt.threadId, receipt.runId, receipt.result.sha256)
      const record = await service.create(receipt.threadId, receipt.runId, { clientActionId: randomUUID(), expectedResultSHA256: receipt.result.sha256, expectedBasisSHA256: current.basisSHA256, name: "fixed execution source" })
      const child = workspacePaths(record.child.workspace.id), directory = path.join(child.codexHome, "harness-branches", record.branchId)
      return { record, child, directory, code: path.join(directory, "source/inputs/.ks-managed", receipt.runId, "code") }
    },
  }
}

function cachedFixture() {
  const f = fixture(), id = f.receipt.executionBinding.preparedRunId, receipt = readDataChangePreview(f.w, id)!, p = receipt.preview
  const stage = preparePrefixCache(f.w, { threadId: receipt.threadId, runId: id, codeSHA256: receipt.code.digest, pythonSHA256: receipt.python.sha256,
    prepared: receipt.prepared, plan: receipt.spec.execution!, readPreview: previous => readDataChangePreview(f.w, previous) })
  const output = path.join(f.w.repro, "preview-" + id), directory = path.join(output, "prefix-cache")
  fs.mkdirSync(directory, { recursive: true })
  // 明确Node transport fixture；真实科研收据沿用原bytes，不声称这些packet已由Python解码。
  const environment = { pythonVersion: "Node transport fixture", pythonImplementation: "CPython", pythonSHA256: receipt.python.sha256,
    platform: { system: "fixture", release: "fixture", machine: "fixture", byteorder: "little" }, pandasVersion: p.implementation.pandas, numpyVersion: p.implementation.numpy,
    variables: Object.fromEntries("PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split(" ").map(k => [k, k === "PYTHONHASHSEED" ? "0" : null])) }
  const environmentSHA256 = sha(canonical(environment))
  const entries = p.steps.map((step: any, index: number) => {
    const key = sha("KillStata.materialized-prefix.v1\0" + JSON.stringify([step.prefixHash, receipt.code.digest, receipt.python.sha256, environmentSHA256]))
    const pair = (suffix: string, raw: Buffer) => {
      const rel = "prefix-cache/" + key + suffix; fs.writeFileSync(path.join(output, rel), raw)
      return { path: rel, sha256: sha(raw), bytes: raw.length }
    }
    return { index, status: "computed", key, prefixHash: step.prefixHash, packet: pair(".frame.json", Buffer.from('{"fixture":"Node transport only"}\n')),
      step: pair(".step.json", Buffer.from(JSON.stringify(step) + "\n")), reason: null, source: null }
  })
  const report = Buffer.from(JSON.stringify({ schema: "killstata_prefix_cache_report", version: 2, workspaceId: receipt.workspaceId, threadId: receipt.threadId, runId: id,
    codeSHA256: receipt.code.digest, pythonSHA256: receipt.python.sha256, environment, environmentSHA256, entries }) + "\n")
  fs.writeFileSync(path.join(output, "prefix-cache.report.json"), report)
  expect(stage.finish(p, JSON.stringify({ preparedRunId: id, prefixCache: { path: "prefix-cache.report.json", sha256: sha(report), bytes: report.length } }), output)).toMatchObject({ computed: p.steps.length, reused: 0 })
  return { ...f, originalPreview: receipt, group: path.join(f.w.codexHome, "harness-prefix-cache", id) }
}

test("普通工作区继续使用live engine，不产生来源批准或继承cache", async () => {
  const { resolveManagedExecutionSource } = await api(), w = workspacePaths(createWorkspace("ordinary").id), before = paths.engine
  const source = resolveManagedExecutionSource(w)
  expect(source.engineRoot).toBe(before); expect(source.inheritedCache).toBeUndefined()
  expect(source.assertCurrent()).toBeUndefined(); expect(paths.engine).toBe(before)
})

test("branch只选child私有固定code；live修改不影响，旧父无cache不补签", async () => {
  const { resolveManagedExecutionSource } = await api(), f = fixture(), b = await f.branch()
  const live = path.join(process.env.KILLSTATA_DATA_DIR!, "live-engine"); fs.cpSync(b.code, live, { recursive: true }); paths.engine = live
  const source = resolveManagedExecutionSource(b.child), file = path.join(live, "src/killstata_econometrics_engine/managed_execution.py")
  expect(source.engineRoot).toBe(b.code); expect(source.inheritedCache).toBeUndefined()
  expect(inventoryManagedCode(source.engineRoot).digest).toBe(f.preview.basis.code.digest)
  fs.chmodSync(file, 0o600); fs.appendFileSync(file, "\n# changed live only\n")
  expect(source.assertCurrent()).toBeUndefined()
  expect(resolveManagedExecutionSource(b.child).engineRoot).toBe(b.code)
  expect(paths.engine).toBe(live); expect(readLedger(b.child, b.record.child.threadId)).toEqual([])
  expect(f.preview.basis.environment.cacheReusable).toBe(false)
}, 30_000)

test("父目录移走前后均只读取child固定副本，原执行身份不成为child批准", async () => {
  const { resolveManagedExecutionSource } = await api(), f = fixture(), b = await f.branch(), source = resolveManagedExecutionSource(b.child)
  fs.renameSync(f.w.root, f.w.root + ".saved")
  expect(source.assertCurrent()).toBeUndefined()
  expect(resolveManagedExecutionSource(b.child).engineRoot).toBe(b.code)
  expect(readLedger(b.child, f.receipt.threadId)).toEqual([])
  expect(readLedger(b.child, b.record.child.threadId)).toEqual([])
}, 30_000)

test("branch私有目录存在时，缺失/损坏/链接marker或缺失source都拒绝，不fallback", async () => {
  const { resolveManagedExecutionSource } = await api(), f = fixture(), before = paths.engine
  for (const kind of ["missing-marker", "bad-marker", "marker-symlink", "missing-source", "source-symlink"] as const) {
    const b = await f.branch(), marker = path.join(b.child.codexHome, "harness-branch.json"), source = path.join(b.directory, "source")
    if (kind === "missing-marker" || kind === "marker-symlink") { fs.renameSync(marker, marker + ".saved"); if (kind === "marker-symlink") fs.symlinkSync(marker + ".saved", marker) }
    if (kind === "bad-marker") fs.writeFileSync(marker, "not JSON")
    if (kind === "missing-source" || kind === "source-symlink") { fs.renameSync(source, source + ".saved"); if (kind === "source-symlink") fs.symlinkSync(source + ".saved", source) }
    expect(() => resolveManagedExecutionSource(b.child), kind).toThrow()
    expect(paths.engine).toBe(before)
  }
}, 30_000)

test("已选择code的bytes/同bytes换inode/目录链接或私有metadata变化均拒绝", async () => {
  const { resolveManagedExecutionSource } = await api(), f = fixture()
  for (const kind of ["code-bytes", "code-same-bytes", "code-hardlink", "code-directory", "marker", "basis", "copy", "workspace", "instructions", "visible-basis"] as const) {
    const b = await f.branch(), source = resolveManagedExecutionSource(b.child)
    let file = path.join(b.code, "src/killstata_econometrics_engine/managed_execution.py")
    if (kind === "code-directory") { fs.renameSync(b.code, b.code + ".saved"); fs.symlinkSync(b.code + ".saved", b.code) }
    else if (kind === "code-same-bytes" || kind === "code-hardlink") {
      fs.renameSync(file, file + ".saved")
      if (kind === "code-hardlink") fs.linkSync(file + ".saved", file)
      else fs.cpSync(file + ".saved", file)
    } else {
      if (kind === "marker") file = path.join(b.child.codexHome, "harness-branch.json")
      if (kind === "basis" || kind === "copy") file = path.join(b.directory, kind + ".json")
      if (kind === "workspace") file = path.join(b.child.root, "workspace.json")
      if (kind === "instructions") file = path.join(b.child.codexHome, "harness-threads", b.record.child.threadId + ".json")
      if (kind === "visible-basis") file = path.join(b.child.inputs, "research-branch.json")
      fs.chmodSync(file, 0o600)
      if (kind === "workspace") { const value = JSON.parse(fs.readFileSync(file, "utf8")); value.createdAt++; fs.writeFileSync(file, JSON.stringify(value)) }
      else fs.appendFileSync(file, "\n")
    }
    expect(() => source.assertCurrent(), kind).toThrow()
    if (kind === "code-bytes") expect(() => resolveManagedExecutionSource(b.child)).toThrow()
  }
}, 180_000)

test("assertCurrent不重复读取无关私有raw输入或父路径，仍复核实际使用的代码及metadata", async () => {
  const { resolveManagedExecutionSource } = await api(), f = fixture(), b = await f.branch(), source = resolveManagedExecutionSource(b.child)
  const originalOpen = fs.openSync, opened: string[] = [], privateInputs = path.join(b.directory, "source/inputs/.ks-managed")
  const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => {
    const name = String(file); opened.push(name)
    if (name.startsWith(f.w.root + path.sep) || name.startsWith(privateInputs + path.sep) && name.slice(privateInputs.length + 1).split(path.sep)[1] === "inputs") throw Error("unexpected unselected data read")
    return (originalOpen as any)(file, ...args)
  }) as any)
  try { expect(source.assertCurrent()).toBeUndefined() } finally { intercept.mockRestore() }
  expect(opened.some(file => file.endsWith("/managed_execution.py"))).toBe(true)
  expect(opened.some(file => file.endsWith("/basis.json"))).toBe(true)
}, 30_000)

test("显式复制的Node group给出原parent身份descriptor，parentgone后仍读child source", async () => {
  const { resolveManagedExecutionSource } = await api(), f = cachedFixture(), b = await f.branch(), source = resolveManagedExecutionSource(b.child), inherited = source.inheritedCache!
  expect(inherited, "exported Node group must be in branch source").toBeDefined()
  expect(inherited.directory).toBe(path.join(b.directory, "source/codex-home/harness-prefix-cache", f.originalPreview.preparedRunId))
  expect(inherited.source).toEqual({ workspaceId: f.originalPreview.workspaceId, workspaceRoot: f.w.root, threadId: f.originalPreview.threadId, preparedRunId: f.originalPreview.preparedRunId })
  expect(inherited.preview).toEqual(f.originalPreview)
  const index = fs.readFileSync(path.join(inherited.directory, "index.json"))
  expect(inherited.indexSHA256).toBe(sha(index)); expect(inherited.indexBytes).toBe(index.length)
  fs.renameSync(f.w.root, f.w.root + ".saved")
  expect(inherited.assertCurrent()).toBeUndefined(); expect(source.assertCurrent()).toBeUndefined()
  expect(resolveManagedExecutionSource(b.child).inheritedCache!.preview.workspaceRoot).toBe(f.w.root)
  expect(readLedger(b.child, b.record.child.threadId)).toEqual([])
}, 30_000)

test("已选cache的原preview/index/pair bytes及links变动均拒绝", async () => {
  const { resolveManagedExecutionSource } = await api(), f = cachedFixture()
  for (const kind of ["preview", "index", "frame", "step", "same-bytes", "symlink", "ancestor"] as const) {
    const b = await f.branch(), source = resolveManagedExecutionSource(b.child), inherited = source.inheritedCache!
    expect(inherited).toBeDefined()
    const group = inherited.directory, index = JSON.parse(fs.readFileSync(path.join(group, "index.json"), "utf8"))
    let file = path.join(group, "index.json")
    if (kind === "preview") file = path.join(b.directory, "source/codex-home/harness-runs", f.originalPreview.preparedRunId, "preview.json")
    if (kind === "frame" || kind === "step" || kind === "symlink") file = path.join(group, index.entries[0][kind === "frame" ? "packet" : "step"].path)
    if (kind === "ancestor") { fs.renameSync(group, group + ".saved"); fs.symlinkSync(group + ".saved", group) }
    else if (kind === "same-bytes" || kind === "symlink") { fs.renameSync(file, file + ".saved"); if (kind === "symlink") fs.symlinkSync(file + ".saved", file); else fs.cpSync(file + ".saved", file) }
    else { fs.chmodSync(file, 0o600); fs.appendFileSync(file, "changed") }
    expect(() => inherited.assertCurrent(), kind).toThrow()
    expect(source.assertCurrent()).toBeUndefined()
  }
}, 120_000)

test("父cache缺index或旧version不复制、不生成descriptor，固定代码仍可选择", async () => {
  const { resolveManagedExecutionSource } = await api()
  for (const kind of ["missing", "old"] as const) {
    const f = cachedFixture(), indexFile = path.join(f.group, "index.json")
    if (kind === "missing") fs.renameSync(indexFile, indexFile + ".saved")
    else { const index = JSON.parse(fs.readFileSync(indexFile, "utf8")); index.version = 1; fs.writeFileSync(indexFile, JSON.stringify(index) + "\n") }
    const b = await f.branch(), source = resolveManagedExecutionSource(b.child)
    expect(source.engineRoot).toBe(b.code); expect(source.inheritedCache).toBeUndefined()
    expect(source.assertCurrent()).toBeUndefined()
    process.env.KILLSTATA_DATA_DIR = fs.mkdtempSync(path.join(ROOT, ".cache/s09-managed-source-"))
  }
}, 30_000)

test("工作区重命名与新约定不改变旧thread固定source，身份错配仍拒绝", async () => {
  const { resolveManagedExecutionSource } = await api(), f = fixture(), b = await f.branch(), source = resolveManagedExecutionSource(b.child)
  const original = readThreadInstructions(b.child, b.record.child.threadId)!, index = path.join(b.child.root, "workspace.json")
  renameWorkspace(b.record.child.workspace.id, "重命名后的工作区")
  expect(source.assertCurrent()).toBeUndefined()
  saveConventions(b.child, "新线程按年份聚类，旧线程保持原约定。")
  const nextId = randomUUID(), next = bindThreadInstructions(b.child, nextId, captureThreadInstructions(b.child))
  expect(resolveEffectiveConventionsStrict(b.child)).toBe("新线程按年份聚类，旧线程保持原约定。")
  expect(readThreadInstructions(b.child, b.record.child.threadId)).toEqual(original)
  expect(source.assertCurrent()).toBeUndefined(); expect(resolveManagedExecutionSource(b.child).engineRoot).toBe(source.engineRoot)
  const valid = fs.readFileSync(index)
  for (const change of [
    (v: any) => v.id = randomUUID(), (v: any) => v.createdAt++, (v: any) => v.name = "", (v: any) => v.name = "bad\nname",
    (v: any) => v.name = "x".repeat(81), (v: any) => v.name = 1, (v: any) => v.approved = true,
  ]) {
    const value = JSON.parse(valid.toString()); change(value); fs.writeFileSync(index, JSON.stringify(value))
    expect(() => source.assertCurrent()).toThrow()
  }
  fs.writeFileSync(index, valid); expect(source.assertCurrent()).toBeUndefined()
}, 30_000)

test("已创建分支允许重新导入活动输入，旧私有来源保持且缓存失效", async () => {
  const { resolveManagedExecutionSource } = await api(), f = cachedFixture(), b = await f.branch()
  const original = resolveManagedExecutionSource(b.child), name = f.receipt.spec.execution!.reads[0]!.inputName
  const active = path.join(b.child.inputs, name), prior = fs.readFileSync(active), external = fs.mkdtempSync(path.join(ROOT, ".cache/source-reimport-")), replacement = path.join(external, name)
  fs.writeFileSync(replacement, Buffer.concat([prior, Buffer.from("\n")]))
  const old = trashFile(b.child, active); expect(fs.readFileSync(old)).toEqual(prior)
  await copyIntoInputs(b.child.inputs, replacement, { limit: 1024 * 1024 })
  expect(original.assertCurrent()).toBeUndefined()
  const current = resolveManagedExecutionSource(b.child), origin = readResearchBranchOriginDetails(b.child)
  expect(current.engineRoot).toBe(original.engineRoot); expect(origin.record).toEqual(b.record)
  // 创建/发布时仍须核所有副本；只有历史origin读取允许活动数据继续演化。
  expect(() => readBranchCopy(b.child, b.record.branchId, b.record.basisSHA256)).toThrow()
  const spec = f.receipt.spec, binding = captureManagedApproval(b.child, b.record.child.threadId, spec.execution!.reads)
  const prepared = assertManagedInputsCurrent(b.child, binding.preparedRunId)
  const stage = preparePrefixCache(b.child, { threadId: b.record.child.threadId, runId: binding.preparedRunId, codeSHA256: current.inheritedCache!.preview.code.digest,
    pythonSHA256: current.inheritedCache!.preview.python.sha256, prepared, plan: spec.execution!, readPreview: id => readDataChangePreview(b.child, id), inherited: current.inheritedCache })
  expect(stage.input.entries).toEqual([])
  expect(readLedger(b.child, b.record.child.threadId)).toEqual([])
}, 30_000)
