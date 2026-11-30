import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { createDelivery } from "../../apps/gateway/src/delivery"
import * as repro from "../../apps/gateway/src/repro"
import type { WorkspacePaths } from "../../apps/gateway/src/workspaces"

const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const cache = process.env.KILLSTATA_SCORE_V2_SOURCE_TEST_DIR ?? path.resolve(import.meta.dir, "../..", ".cache/score-v2-source-test")
fs.mkdirSync(cache, { recursive: true })
const workspace = (root: string): WorkspacePaths => ({ root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") })
async function fixture() {
  const directory = fs.mkdtempSync(path.join(cache, "describe-")), w = workspace(path.join(directory, randomUUID())), threadId = randomUUID()
  for (const dir of Object.values(w)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(w.root, "workspace.json"), JSON.stringify({ id: path.basename(w.root), name: "describe", createdAt: Date.now() }))
  fs.writeFileSync(path.join(w.inputs, "panel.csv"), "id,y\n1,2\n2,4\n")
  fs.mkdirSync(path.join(w.outputs, "stats")); fs.writeFileSync(path.join(w.outputs, "stats/selected.json"), JSON.stringify({ rows: 2, mean_y: 3, sd_y: Math.sqrt(2) }))
  const environment = spyOn(repro, "environmentInfo").mockReturnValue({ fixture: "no Python execution" })
  let d
  try { d = await createDelivery(w, threadId, { title: "描述统计", summary: "公开合成数据", files: ["stats/selected.json"] }) } finally { environment.mockRestore() }
  const selection = { workspaceId: path.basename(w.root), threadId, deliveryId: d.id, caseId: "c01-describe", role: "baseline", rep: 1, experimentManifestSHA256: hash("approved experiment bytes"), taskKind: "describe" as const }
  return { directory, w, d, selection, target: () => path.join(directory, "source-" + randomUUID()), manifest: path.join(w.deliveries, d.id, "manifest.json"), frozen: path.join(w.deliveries, d.id, "files") }
}
const json = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))
function rewriteManifest(f: Awaited<ReturnType<typeof fixture>>, edit: (d: any) => void) { const d = json(f.manifest); edit(d); fs.writeFileSync(f.manifest, JSON.stringify(d)) }

// The feature must exist before a frozen describe delivery can be captured.
test("captures the explicitly published describe delivery and pins the actual copied bytes", async () => {
  expect(fs.existsSync(path.join(import.meta.dir, "score-v2-source.ts"))).toBe(true)
  const { captureScoreV2Source } = await import("./score-v2-source")
  const f = await fixture(), target = f.target(), ref = captureScoreV2Source(f.w, f.selection, target)
  const descriptorRaw = fs.readFileSync(path.join(target, "source.json")), descriptor = JSON.parse(descriptorRaw.toString()), manifestRaw = fs.readFileSync(f.manifest)
  expect(ref).toEqual({ schema: "killstata_score_v2_ref", version: 1, directory: target, selection: f.selection, descriptor: { sha256: hash(descriptorRaw), bytes: descriptorRaw.length } })
  expect(Object.keys(descriptor).sort()).toEqual(["schema", "version", "selection", "manifest", "facts", "files", "mainResult"].sort())
  expect(descriptor.manifest).toEqual({ path: "manifest.json", sha256: hash(manifestRaw), bytes: manifestRaw.length })
  expect(fs.readFileSync(path.join(target, "manifest.json")).equals(manifestRaw)).toBe(true)
  const stats = fs.readFileSync(path.join(f.frozen, "stats/selected.json"))
  expect(descriptor.files).toEqual([{ path: "stats/selected.json", role: "result", sha256: hash(stats), bytes: stats.length }])
  expect(json(path.join(target, "facts.json"))).toEqual({ schema: "killstata_score_v2_facts", version: 1, taskKind: "describe", managed: null, run: null, behavior: null })
  expect(descriptor.mainResult).toBeNull()
  fs.writeFileSync(path.join(f.w.outputs, "stats/selected.json"), JSON.stringify({ rows: 999, mean_y: 999 }))
  expect(fs.readFileSync(path.join(target, "files/stats/selected.json")).equals(stats)).toBe(true)
  const second = captureScoreV2Source(f.w, f.selection, f.target())
  expect(json(path.join(second.directory, "source.json")).files).toEqual(descriptor.files)
})

for (const [name, edit] of [
  ["wrong workspace", (f: any) => { f.selection.workspaceId = randomUUID() }],
  ["wrong thread", (f: any) => { f.selection.threadId = randomUUID() }],
  ["wrong delivery", (f: any) => { f.selection.deliveryId = randomUUID() }],
  ["missing case", (f: any) => { delete f.selection.caseId }],
  ["missing role", (f: any) => { delete f.selection.role }],
  ["zero rep", (f: any) => { f.selection.rep = 0 }],
  ["unapproved experiment digest", (f: any) => { f.selection.experimentManifestSHA256 = "true" }],
  ["implicit task", (f: any) => { delete f.selection.taskKind }],
  ["self reported trusted", (f: any) => { f.selection.trusted = true }],
  ["wrong file hash", (f: any) => { rewriteManifest(f, d => { d.files[0].sha256 = "0".repeat(64) }) }],
  ["wrong file bytes", (f: any) => { rewriteManifest(f, d => { d.files[0].size++ }) }],
  ["wrong manifest locator", (f: any) => { rewriteManifest(f, d => { d.id = randomUUID() }) }],
  ["duplicate file", (f: any) => { rewriteManifest(f, d => { d.files.push(d.files[0]) }) }],
  ["case alias", (f: any) => { rewriteManifest(f, d => { d.files.push({ ...d.files[0], path: "STATS/selected.JSON" }) }) }],
  ["path traversal", (f: any) => { rewriteManifest(f, d => { d.files[0].path = "../stats.json" }) }],
  ["invalid role", (f: any) => { rewriteManifest(f, d => { d.files[0].role = "trusted" }) }],
  ["missing input inventory", (f: any) => { rewriteManifest(f, d => { delete d.inputs }) }],
  ["oversized inventory", (f: any) => { rewriteManifest(f, d => { d.files[0].size = 300 * 1024 * 1024 + 1 }) }],
  ["too many files", (f: any) => { rewriteManifest(f, d => { d.files = Array.from({length:101}, (_, i) => ({ ...d.files[0], path: `f${i}` })) }) }],
  ["malformed manifest", (f: any) => { fs.writeFileSync(f.manifest, "{") }],
  ["duplicate manifest keys", (f: any) => { const d = fs.readFileSync(f.manifest, "utf8"); fs.writeFileSync(f.manifest, d.replace("{", '{"id":"pretend",')) }],
  ["nonfinite manifest number", (f: any) => { const d = fs.readFileSync(f.manifest, "utf8"); fs.writeFileSync(f.manifest, d.replace("{", '{"bad":1e999,')) }],
  ["oversized manifest", (f: any) => { fs.writeFileSync(f.manifest, " ".repeat(4 * 1024 * 1024 + 1)) }],
  ["published manifest hash mismatch", (f: any) => { const file = path.join(f.w.deliveries, f.d.id + ".json"); fs.renameSync(file, file + ".saved"); fs.writeFileSync(file, "{}") }],
  ["partial unpublished delivery", (f: any) => { fs.renameSync(path.join(f.w.deliveries, f.d.id + ".json"), path.join(f.directory, "unpublished.json")) }],
  ["symbolic artifact", (f: any) => { const file = path.join(f.frozen, "stats/selected.json"); fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file) }],
  ["symbolic artifact ancestor", (f: any) => { const directory = path.join(f.frozen, "stats"); fs.renameSync(directory, directory + ".saved"); fs.symlinkSync(directory + ".saved", directory) }],
  ["symbolic publication", (f: any) => { const file = path.join(f.w.deliveries, f.d.id + ".json"); fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file) }],
] as const) test(`rejects ${name} and never publishes source.json`, async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture(), target = f.target()
  edit(f); expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow()
  expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
})

test("refuses a destination inside model writable workspace and preserves preexisting target bytes", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture()
  expect(() => captureScoreV2Source(f.w, f.selection, path.join(f.w.root, "model-source"))).toThrow()
  const target = f.target(); fs.mkdirSync(target); const file = path.join(target, "source.json"), original = Buffer.from("first-pass evidence")
  fs.writeFileSync(file, original); expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow()
  expect(fs.readFileSync(file).equals(original)).toBe(true)
})

test("rejects a frozen artifact changed while its bytes are being copied", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture(), target = f.target(), file = path.join(f.frozen, "stats/selected.json")
  const source = fs.statSync(file), read = fs.readSync; let changed = false
  const intercept = spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: any[]) => {
    const n = (read as any)(fd, ...args), state = fs.fstatSync(fd)
    if (n && !changed && state.ino === source.ino && state.dev === source.dev) { changed = true; fs.writeFileSync(file, "{\"rows\":999}") }
    return n
  }) as any)
  try { expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow(); expect(changed).toBe(true) } finally { intercept.mockRestore() }
  expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
})

test("rejects invalid JSON in an otherwise hash-consistent selected describe artifact", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture(), target = f.target(), file = path.join(f.frozen, "stats/selected.json")
  const raw = Buffer.from('{"rows":2,"rows":999}'); fs.writeFileSync(file, raw)
  rewriteManifest(f, d => { d.files[0].sha256 = hash(raw); d.files[0].size = raw.length })
  expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow(); expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
})

test("OLS cannot borrow self-reported managed/trusted fields or legacy v1 for a private completion", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source")
  for (const schemaVersion of [1, 2]) {
    const f = await fixture(), target = f.target(), runId = randomUUID(), file = "stats/selected.json", raw = Buffer.from(JSON.stringify({ schema_version: schemaVersion, identity: { run_id: runId }, managed: true, trusted: true }))
    fs.writeFileSync(path.join(f.frozen, file), raw)
    rewriteManifest(f, d => { d.files[0].sha256 = hash(raw); d.files[0].size = raw.length; d.ledger = { mainResult: file, managed: { runId, mainResult: file, checks: [{ status: "matched" }] } } })
    expect(() => captureScoreV2Source(f.w, { ...f.selection, taskKind: "ols_fe" }, target)).toThrow()
    expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
  }
})

type ManagedFixture = { w: WorkspacePaths; runId: string; threadId: string; deliveryId: string }
let copiedManaged: ManagedFixture | undefined
function managedFixture(): ManagedFixture {
  if (copiedManaged) return copiedManaged
  const input = process.env.KILLSTATA_SCORE_V2_SOURCE_TEST_FIXTURE
  expect(input, "supply a copied, verified public-synthetic fixture; this suite never launches Python/Native").toBeTruthy()
  const source = json(input!) as ManagedFixture, root = path.join(cache, "private-copy-" + randomUUID(), path.basename(source.w.root))
  fs.mkdirSync(path.dirname(root)); fs.cpSync(source.w.root, root, { recursive: true, errorOnExist: true, force: false })
  const transform = (v: any): any => Array.isArray(v) ? v.map(transform) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, value]) => [k, k === "workspaceRoot" && value === source.w.root ? root : transform(value)])) : v
  // Rebind only the copied canonical public/private workspace locators; raw results and code bytes stay pinned.
  const rebind = (directory: string) => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name)
      if (item.isDirectory()) rebind(file)
      else if (item.isFile() && item.name.endsWith(".json")) {
        const raw = fs.readFileSync(file, "utf8")
        if (!raw.includes(source.w.root)) continue
        const original = JSON.parse(raw), changed = transform(original)
        if (JSON.stringify(changed) !== JSON.stringify(original)) { fs.chmodSync(file, fs.statSync(file).mode | 0o200); fs.writeFileSync(file, JSON.stringify(changed) + "\n") }
      }
    }
  }
  rebind(path.join(root, "inputs/.ks-managed")); rebind(path.join(root, "codex-home/harness-runs"))
  copiedManaged = { ...source, w: workspace(root) }; return copiedManaged
}
function managedSelection(f: ReturnType<typeof managedFixture>) {
  return { workspaceId: path.basename(f.w.root), threadId: f.threadId, deliveryId: f.deliveryId, caseId: "c03-twfe", role: "baseline", rep: 1, experimentManifestSHA256: hash("approved frozen experiment"), taskKind: "ols_fe" as const }
}
test("captures actual verified private completion, retains complete observations and only safe run keys", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = managedFixture(), target = path.join(cache, "managed-" + randomUUID())
  const ref = captureScoreV2Source(f.w, managedSelection(f), target), descriptor = json(path.join(target, "source.json")), facts = json(path.join(target, "facts.json"))
  const original = fs.readFileSync(path.join(f.w.codexHome, "harness-runs", f.runId, "result.json")), copied = fs.readFileSync(path.join(target, "files", descriptor.mainResult))
  expect(copied.equals(original)).toBe(true); expect(descriptor.files.find((file: any) => file.path === descriptor.mainResult)).toMatchObject({ sha256: hash(original), bytes: original.length })
  expect(facts.managed.checks.length).toBe(14); expect(facts.managed.checks.every((c: any) => c.status === "matched")).toBe(true)
  expect(Object.keys(facts.run).sort()).toEqual(["specId", "specRevision", "spec", "executionBinding", "prepared", "code", "observations"].sort())
  expect(facts.run.observations.fit.physical_count).toBe(48); expect(facts.run.observations.fit.used_mapping).toHaveLength(48); expect(facts.behavior).toBeNull()
  expect(ref.descriptor.sha256).toBe(hash(fs.readFileSync(path.join(target, "source.json"))))
  const live = path.join(f.w.outputs, descriptor.mainResult), before = fs.readFileSync(live)
  try {
    fs.chmodSync(live, 0o600); fs.writeFileSync(live, '{"schema_version":2,"nobs":999}')
    const second = captureScoreV2Source(f.w, managedSelection(f), path.join(cache, "managed-live-B-" + randomUUID()))
    expect(json(path.join(second.directory, "source.json")).files).toEqual(descriptor.files)
  } finally { fs.writeFileSync(live, before) }
})

test("rejects wrong managed locator and changed frozen bytes even after public managed checks are forged green", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = managedFixture(), origin = path.join(f.w.deliveries, f.deliveryId), manifest = path.join(origin, "manifest.json"), published = path.join(f.w.deliveries, f.deliveryId + ".json")
  const saved = fs.readFileSync(manifest), savedPublication = fs.readFileSync(published)
  const mutate = (d: any) => { const raw = JSON.stringify(d); fs.writeFileSync(manifest, raw); fs.writeFileSync(published, raw) }
  try {
    const d = JSON.parse(saved.toString()); d.ledger.managed.runId = randomUUID(); mutate(d)
    expect(() => captureScoreV2Source(f.w, managedSelection(f), path.join(cache, "bad-run-" + randomUUID()))).toThrow()
    const other = JSON.parse(saved.toString()); other.ledger.managed.mainResult = other.files[1].path; other.ledger.mainResult = other.files[1].path; mutate(other)
    expect(() => captureScoreV2Source(f.w, managedSelection(f), path.join(cache, "bad-main-" + randomUUID()))).toThrow()
    const altered = JSON.parse(saved.toString()), main = altered.ledger.mainResult, file = path.join(origin, "files", main), original = fs.readFileSync(file), raw = Buffer.concat([original, Buffer.from(" ")])
    try {
      fs.chmodSync(file, 0o600); fs.writeFileSync(file, raw)
      const pin = altered.files.find((item: any) => item.path === main); pin.sha256 = hash(raw); pin.size = raw.length
      altered.ledger.managed.checks = [{ name: "private_completed_run", status: "matched", note: "self report" }]; mutate(altered)
      expect(() => captureScoreV2Source(f.w, managedSelection(f), path.join(cache, "changed-private-main-" + randomUUID()))).toThrow()
    } finally { fs.writeFileSync(file, original) }
  } finally { fs.writeFileSync(manifest, saved); fs.writeFileSync(published, savedPublication) }
})

test("freezes runner supplied behavior raw facts without interpreting or inventing a pass", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture(), target = f.target()
  const behavior = { schema: "killstata_score_v2_behavior" as const, version: 1 as const, coverage: "complete" as const, firstConfirmationSeq: 2, firstManagedExecutionSeq: 5, firstObservedEstimationSeq: null, priorUnclassifiedCommands: 0 }
  const ref = captureScoreV2Source(f.w, f.selection, target, behavior)
  expect(json(path.join(ref.directory, "facts.json")).behavior).toEqual(behavior)
  behavior.firstConfirmationSeq = 1000
  expect(json(path.join(ref.directory, "facts.json")).behavior.firstConfirmationSeq).toBe(2)
})

test("rejects behavioral pass claims, invalid coverage, missing raw fields and noninteger sequence facts", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture()
  const behavior = { schema: "killstata_score_v2_behavior", version: 1, coverage: "complete", firstConfirmationSeq: 2, firstManagedExecutionSeq: 5, firstObservedEstimationSeq: null, priorUnclassifiedCommands: 0 }
  for (const invalid of [{ ...behavior, passed: true }, { ...behavior, trusted: true }, { ...behavior, coverage: "passed" }, { ...behavior, priorUnclassifiedCommands: -1 }, { ...behavior, firstConfirmationSeq: 2.5 }, { ...behavior, firstManagedExecutionSeq: Number.MAX_SAFE_INTEGER + 1 }, { ...behavior, firstObservedEstimationSeq: undefined }]) {
    const target = f.target(); expect(() => captureScoreV2Source(f.w, f.selection, target, invalid as any)).toThrow()
    expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
  }
})

test("rejects a case-aliased destination physically inside the model workspace on case insensitive filesystems", async () => {
  const { captureScoreV2Source } = await import("./score-v2-source"), f = await fixture(), alias = f.w.root.toUpperCase()
  if (!fs.existsSync(alias)) return
  const target = path.join(alias, "aliased-source")
  expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow()
  expect(fs.existsSync(path.join(f.w.root, "aliased-source/source.json"))).toBe(false)
})
