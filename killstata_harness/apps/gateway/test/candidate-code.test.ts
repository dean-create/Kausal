import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { captureManagedInputs } from "../src/managed-inputs"
import type { WorkspacePaths } from "../src/workspaces"

const cache = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "ks-candidate-code-")), sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
afterAll(() => fs.rmSync(cache, { recursive: true, force: true }))
const originalData = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = originalData })
const json = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))
function fixture() {
  const data = fs.mkdtempSync(path.join(cache, "case-")), root = path.join(data, "workspaces", randomUUID())
  const w: WorkspacePaths = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const directory of Object.values(w)) fs.mkdirSync(directory, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = data
  fs.writeFileSync(path.join(root, "workspace.json"), JSON.stringify({ id: path.basename(root), name: "候选快照", createdAt: 0 }))
  fs.writeFileSync(path.join(w.inputs, "data.csv"), "y,x,z,w\n1,2,3,4\n")
  const run = randomUUID(); captureManagedInputs(w, run, [{ name: "a", inputName: "data.csv" }])
  const source = path.join(w.outputs, "code/method.py"), raw = Buffer.from("raise RuntimeError('POISON_IMPORT_MUST_NOT_RUN')\ndef run(frame, parameters):\n    return {}\n")
  fs.mkdirSync(path.dirname(source)); fs.writeFileSync(source, raw)
  const ref = { kind: "workspace_python" as const, path: "code/method.py", sha256: sha(raw), bytes: raw.length }
  return { data, w, run, source, raw, ref, snapshot: path.join(w.inputs, ".ks-managed", run, "candidate-code"), private: path.join(w.codexHome, "harness-runs", run, "candidate-code.json") }
}
async function api() {
  expect(fs.existsSync(path.join(import.meta.dir, "../src/candidate-code.ts")), "candidate snapshot helper is missing").toBe(true)
  return import("../src/candidate-code")
}

async function packageFixture() {
  const f = fixture(), store = await import("../src/method-packages"), directory = path.join(f.w.outputs, "package")
  const assets = { "method.py": f.raw.toString(), "example.py": "raise RuntimeError('POISON_EXAMPLE')\n", "check.py": "raise RuntimeError('POISON_CHECK')\n", "package-manifest.json": '{"asset":true}\n' }
  fs.mkdirSync(directory)
  for (const [name, raw] of Object.entries(assets)) fs.writeFileSync(path.join(directory, name), raw)
  const draft = { schema: "killstata_method_draft", version: 1, name: "合成候选", description: "只读候选代码", tags: [], inputContract: { description: "四角色", requiredColumns: [], uniqueKeys: [] }, parameters: {}, entrypoint: "method.py", resultAdapter: { kind: "json", path: null }, dependencies: {}, syntheticExample: "example.py", selfCheck: "check.py", validatorRef: null, applicability: "合成演示", limitations: ["未经独立核验"], files: Object.entries(assets).map(([path, raw]) => ({ path, sha256: sha(raw), bytes: Buffer.byteLength(raw) })) }
  const raw = JSON.stringify(draft) + "\n"; fs.writeFileSync(path.join(directory, "draft.json"), raw)
  const version = store.saveMethodVersion(f.w, { draftPath: "package/draft.json", expectedDraftSHA256: sha(raw), packageId: null, expectedRevision: 0, expectedContentHash: null })
  store.selectMethodVersions(f.w, { expectedRevision: 0, packages: [{ packageId: version.packageId, contentHash: version.contentHash }] })
  const ref = { kind: "method_package" as const, packageId: version.packageId, contentHash: version.contentHash, selectionRevision: 1 }
  return { ...f, ref, store, version, versionRoot: path.join(f.data, "method-packages", version.packageId, "versions", version.contentHash) }
}

test("手写毒丸只读快照双manifest同bytes，历史与current区分且不污染engine代码", async () => {
  const s = await api(), f = fixture(), before = fs.readFileSync(path.join(path.dirname(f.private), "prepared.json"))
  expect(s.readCandidateCode(f.w, f.run)).toBeNull()
  expect(s.assertCandidateCodeCurrent(f.w, f.run)).toBeNull()
  const value = s.captureCandidateCode(f.w, f.run, f.ref)
  expect(Object.keys(value).sort()).toEqual(["schema", "version", "workspaceId", "preparedRunId", "codeRef", "entrypoint", "files", "digest"].sort())
  expect(value.entrypoint).toBe("assets/code/method.py")
  expect(value.files).toEqual([{ path: value.entrypoint, sha256: sha(f.raw), bytes: f.raw.length }])
  expect(fs.readFileSync(path.join(f.snapshot, value.entrypoint))).toEqual(f.raw)
  expect(fs.readFileSync(f.private)).toEqual(fs.readFileSync(path.join(f.snapshot, "manifest.json")))
  expect(fs.statSync(f.private).mode & 0o777).toBe(0o600)
  for (const name of ["manifest.json", value.entrypoint]) expect(fs.statSync(path.join(f.snapshot, name)).mode & 0o777).toBe(0o444)
  expect(s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toEqual(value)
  fs.writeFileSync(f.source, "# changed\n")
  expect(s.readCandidateCode(f.w, f.run)).toEqual(value)
  expect(() => s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toThrow()
  expect(fs.readFileSync(path.join(path.dirname(f.private), "prepared.json"))).toEqual(before)
  expect(fs.existsSync(path.join(path.dirname(f.snapshot), "code"))).toBe(false)
  expect(fs.existsSync(path.join(path.dirname(f.private), "completed.json"))).toBe(false)
}, 15_000)

test("完整已启用包按assets命名空间固定，禁用或移走原库不妨碍历史读回", async () => {
  const s = await api(), f = await packageFixture(), value = s.captureCandidateCode(f.w, f.run, f.ref)
  expect(value.entrypoint).toBe("assets/method.py")
  expect(value.files.map(v => v.path)).toEqual(["assets/check.py", "assets/example.py", "assets/method.py", "assets/package-manifest.json", "package-manifest.json"])
  expect(json(path.join(f.snapshot, "package-manifest.json"))).toEqual(f.version)
  expect(json(path.join(f.snapshot, "assets/package-manifest.json"))).toEqual({ asset: true })
  expect(s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toEqual(value)
  f.store.selectMethodVersions(f.w, { expectedRevision: 1, packages: [] })
  expect(() => s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toThrow()
  fs.renameSync(f.versionRoot, f.versionRoot + ".saved")
  expect(s.readCandidateCode(f.w, f.run)).toEqual(value)
}, 15_000)

test("拒绝手写非UTF8字节与非规范workspace根，不发布private记录", async () => {
  const s = await api()
  const a = fixture(), raw = Buffer.from([0xff]); fs.writeFileSync(a.source, raw)
  expect(() => s.captureCandidateCode(a.w, a.run, { ...a.ref, sha256: sha(raw), bytes: raw.length })).toThrow()
  expect(fs.existsSync(a.private)).toBe(false)
  const b = fixture()
  expect(() => s.captureCandidateCode({ ...b.w, root: b.w.root + "/" }, b.run, b.ref)).toThrow()
  expect(fs.existsSync(b.private)).toBe(false)
})

test("闭ref/危险路径/错误实际SHA或bytes在写目标前拒绝，absence不造目录", async () => {
  const s = await api(), f = fixture()
  for (const ref of [null, undefined, { ...f.ref, passed: true }, { ...f.ref, kind: "command" }, ...["../method.py", "/method.py", "code//method.py", "code/.method.py", "code/ method.py", "code/method.py ", "code\\method.py", "code/x:method.py", "code/method.py;command", "code/method.PY"].map(path => ({ ...f.ref, path })), { ...f.ref, bytes: 0 }, { ...f.ref, bytes: 512 * 1024 + 1 }, { ...f.ref, bytes: f.ref.bytes + 1 }, { ...f.ref, sha256: "0".repeat(64) }, { kind: "method_package", packageId: randomUUID(), contentHash: "0".repeat(64), selectionRevision: 0 }]) {
    let caught: unknown
    try { s.captureCandidateCode(f.w, f.run, ref as any) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(s.CandidateCodeError)
    expect(String(caught)).not.toContain("/Users/"); expect(String(caught)).not.toContain("PRIVATE_CANARY")
    expect(fs.existsSync(f.snapshot)).toBe(false); expect(fs.existsSync(f.private)).toBe(false)
  }
  expect(s.assertCandidateCodeCurrent(f.w, f.run)).toBeNull()
  expect(fs.existsSync(f.snapshot)).toBe(false)
}, 15_000)

test("历史不依赖已删除手写原件，不能让无ref或不同ref复用已捕获代码", async () => {
  const s = await api(), f = fixture(), value = s.captureCandidateCode(f.w, f.run, f.ref)
  fs.renameSync(f.source, f.source + ".saved")
  expect(s.readCandidateCode(f.w, f.run)).toEqual(value)
  expect(() => s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toThrow()
  expect(() => s.assertCandidateCodeCurrent(f.w, f.run)).toThrow()
  expect(() => s.assertCandidateCodeCurrent(f.w, f.run, { ...f.ref, path: "other.py" })).toThrow()
})

test("已存在或半写的任一目标拒绝覆盖和读回，保留原字节", async () => {
  const s = await api()
  for (const kind of ["directory", "private"] as const) {
    const f = fixture(), file = kind === "private" ? f.private : path.join(f.snapshot, "manifest.json")
    if (kind === "directory") fs.mkdirSync(f.snapshot)
    fs.writeFileSync(file, "first evidence")
    expect(() => s.captureCandidateCode(f.w, f.run, f.ref)).toThrow()
    expect(() => s.readCandidateCode(f.w, f.run)).toThrow()
    expect(() => s.assertCandidateCodeCurrent(f.w, f.run)).toThrow()
    expect(fs.readFileSync(file, "utf8")).toBe("first evidence")
  }
})

test("源文件/祖先链接、硬链接和case别名拒绝，不复制到只读目标", async () => {
  const s = await api()
  for (const kind of ["file-link", "directory-link", "hard-link", "alias"] as const) {
    const f = fixture()
    if (kind === "file-link") { fs.renameSync(f.source, f.source + ".saved"); fs.symlinkSync(f.source + ".saved", f.source) }
    else if (kind === "directory-link") { fs.renameSync(path.dirname(f.source), path.dirname(f.source) + ".saved"); fs.symlinkSync(path.dirname(f.source) + ".saved", path.dirname(f.source)) }
    else if (kind === "hard-link") fs.linkSync(f.source, path.join(f.data, "hardlink.py"))
    else f.ref.path = "code/METHOD.py"
    expect(() => s.captureCandidateCode(f.w, f.run, f.ref)).toThrow()
    expect(fs.existsSync(f.private)).toBe(false)
  }
})

test("冻结清单/资产/权限/完整树被改或硬链接均拒历史读回，不从live重建", async () => {
  const s = await api()
  for (const kind of ["private", "manifest", "asset", "extra", "missing", "mode", "hard-link"] as const) {
    const f = fixture(), value = s.captureCandidateCode(f.w, f.run, f.ref), asset = path.join(f.snapshot, value.entrypoint)
    if (kind === "private") { const v = json(f.private); v.approved = true; fs.writeFileSync(f.private, JSON.stringify(v)) }
    else if (kind === "manifest") { fs.chmodSync(path.join(f.snapshot, "manifest.json"), 0o600); fs.appendFileSync(path.join(f.snapshot, "manifest.json"), " "); fs.chmodSync(path.join(f.snapshot, "manifest.json"), 0o444) }
    else if (kind === "asset") { fs.chmodSync(asset, 0o600); fs.writeFileSync(asset, "# bad\n"); fs.chmodSync(asset, 0o444) }
    else if (kind === "extra") fs.writeFileSync(path.join(f.snapshot, "unexpected.py"), "# extra\n")
    else if (kind === "missing") fs.renameSync(asset, path.join(f.data, "missing.saved"))
    else if (kind === "mode") fs.chmodSync(asset, 0o600)
    else fs.linkSync(asset, path.join(f.data, "hardlink.saved"))
    expect(() => s.readCandidateCode(f.w, f.run)).toThrow()
    expect(fs.readFileSync(f.source)).toEqual(f.raw)
  }
}, 15_000)

test("原包追加文件或依赖metadata改动使current拒绝，但冻结历史仍可读", async () => {
  const s = await api()
  for (const kind of ["extra", "dependency"] as const) {
    const f = await packageFixture(), value = s.captureCandidateCode(f.w, f.run, f.ref)
    if (kind === "extra") fs.writeFileSync(path.join(f.versionRoot, "unexpected.py"), "# extra\n")
    else { const file = path.join(f.versionRoot, "manifest.json"), record = json(file); record.draft.dependencies.synthetic = "1"; fs.writeFileSync(file, JSON.stringify(record) + "\n") }
    expect(() => s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toThrow()
    expect(s.readCandidateCode(f.w, f.run)).toEqual(value)
  }
}, 15_000)

test("同步重签两清单也不能把不同包metadata装进原contentHash", async () => {
  const s = await api(), f = await packageFixture(), value = s.captureCandidateCode(f.w, f.run, f.ref), file = path.join(f.snapshot, "package-manifest.json")
  const metadata = json(file); metadata.draft.dependencies.fake = "1"
  const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
  const raw = Buffer.from(canonical(metadata) + "\n"); fs.chmodSync(file, 0o600); fs.writeFileSync(file, raw); fs.chmodSync(file, 0o444)
  const entry = value.files.find(v => v.path === "package-manifest.json")!; entry.sha256 = sha(raw); entry.bytes = raw.length
  const { digest: _old, ...body } = value; value.digest = sha("KillStata.candidate-code.v1\0" + canonical(body))
  for (const target of [f.private, path.join(f.snapshot, "manifest.json")]) { fs.chmodSync(target, 0o600); fs.writeFileSync(target, canonical(value) + "\n"); if (target !== f.private) fs.chmodSync(target, 0o444) }
  expect(() => s.readCandidateCode(f.w, f.run)).toThrow()
}, 15_000)

for (const kind of ["source", "target", "disable"] as const) test(`最后wx登记窗口的${kind}变化撤回本次private记录`, async () => {
  const s = await api(), f = kind === "disable" ? await packageFixture() : fixture(), originalOpen = fs.openSync
  let changed = false
  const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => {
    const fd = (originalOpen as any)(file, ...args)
    if (file === f.private && !changed) {
      changed = true
      if (kind === "source") fs.writeFileSync(f.source, "# changed during publish\n")
      else if (kind === "target") fs.writeFileSync(path.join(f.snapshot, "unexpected.py"), "# extra\n")
      else (f as Awaited<ReturnType<typeof packageFixture>>).store.selectMethodVersions(f.w, { expectedRevision: 1, packages: [] })
    }
    return fd
  }) as any)
  try { expect(() => s.captureCandidateCode(f.w, f.run, f.ref)).toThrow(); expect(changed).toBe(true) } finally { intercept.mockRestore() }
  expect(fs.existsSync(f.private)).toBe(false)
  expect(fs.existsSync(f.snapshot)).toBe(true)
  expect(() => s.readCandidateCode(f.w, f.run)).toThrow()
}, 15_000)

test("同FD读源时修改实际字节拒绝，错误不泄露原IO正文", async () => {
  const s = await api(), f = fixture(), stat = fs.statSync(f.source), originalRead = fs.readSync; let changed = false
  const intercept = spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: any[]) => {
    const n = (originalRead as any)(fd, ...args), current = fs.fstatSync(fd)
    if (n && !changed && current.dev === stat.dev && current.ino === stat.ino) { changed = true; fs.writeFileSync(f.source, "# changed while reading\n") }
    return n
  }) as any)
  try { expect(() => s.captureCandidateCode(f.w, f.run, f.ref)).toThrow(); expect(changed).toBe(true) } finally { intercept.mockRestore() }
  expect(fs.existsSync(f.private)).toBe(false)
})

test("没有执行入口，也不读取原数据或无关运行home文件", async () => {
  const s = await api(), f = fixture(), privateCanary = path.join(f.w.codexHome, "unrelated.txt"), originalOpen = fs.openSync
  fs.writeFileSync(privateCanary, "PRIVATE_CANARY")
  const forbidden = new Set([privateCanary, path.join(f.w.inputs, "data.csv")])
  const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => { if (forbidden.has(file)) throw Error("PRIVATE_CANARY forbidden read"); return (originalOpen as any)(file, ...args) }) as any)
  const spawned = spyOn(Bun, "spawn").mockImplementation(() => { throw Error("PRIVATE_CANARY forbidden execution") }), synced = spyOn(Bun, "spawnSync").mockImplementation(() => { throw Error("PRIVATE_CANARY forbidden execution") })
  try { const value = s.captureCandidateCode(f.w, f.run, f.ref); expect(s.readCandidateCode(f.w, f.run)).toEqual(value); expect(s.assertCandidateCodeCurrent(f.w, f.run, f.ref)).toEqual(value); expect(spawned).not.toHaveBeenCalled(); expect(synced).not.toHaveBeenCalled() }
  finally { intercept.mockRestore(); spawned.mockRestore(); synced.mockRestore() }
})
