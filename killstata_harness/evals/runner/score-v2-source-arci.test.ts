import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import type { WorkspacePaths } from "../../apps/gateway/src/workspaces"
import { captureScoreV2Source, type ScoreV2SourceSelection } from "./score-v2-source"

const hash = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex")
const json = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))
const cache = process.env.KILLSTATA_SCORE_V2_ARCI_TEST_DIR ?? path.resolve(import.meta.dir, "../..", ".cache/score-v2-source-arci-test")
fs.mkdirSync(cache, { recursive: true })
const workspace = (root: string): WorkspacePaths => ({ root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") })
function fixture(sourceFile = process.env.KILLSTATA_SCORE_V2_ARCI_FIXTURE ?? path.resolve(".cache/s10-arci-managed-actual-20261116/fixture.json")) {
  const source = json(sourceFile), directory = fs.mkdtempSync(path.join(cache, "arci-")), root = path.join(directory, path.basename(source.w.root))
  fs.cpSync(source.w.root, root, { recursive: true, errorOnExist: true, force: false })
  const transform = (value: any): any => Array.isArray(value) ? value.map(transform) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "workspaceRoot" && item === source.w.root ? root : transform(item)])) : value
  const rebind = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) rebind(file)
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        const raw = fs.readFileSync(file, "utf8")
        if (!raw.includes(source.w.root)) continue
        const before = JSON.parse(raw), after = transform(before)
        if (JSON.stringify(before) !== JSON.stringify(after)) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(after) + "\n") }
      }
    }
  }
  rebind(path.join(root, "inputs/.ks-managed")); rebind(path.join(root, "codex-home/harness-runs"))
  const w = workspace(root), threadId: string = source.scope?.threadId ?? source.threadId, runId: string = source.runId, deliveryId: string = source.deliveryId
  const selection = { workspaceId: path.basename(root), threadId, deliveryId, caseId: "synthetic-arci", role: "baseline", rep: 1, experimentManifestSHA256: hash("approved synthetic source test"), taskKind: "arci" as const }
  return { w, directory, runId, selection, target: () => path.join(directory, "protected-" + randomUUID()), manifest: path.join(w.deliveries, deliveryId, "manifest.json"), published: path.join(w.deliveries, deliveryId + ".json"), privateRoot: path.join(w.codexHome, "harness-runs", runId) }
}

test("captures actual ARCI private v3 with exact original bytes and seven safe run keys", () => {
  const f = fixture(), target = f.target(), ref = captureScoreV2Source(f.w, f.selection, target)
  const descriptor = json(path.join(target, "source.json")), facts = json(path.join(target, "facts.json"))
  const original = fs.readFileSync(path.join(f.privateRoot, "result.json")), copied = fs.readFileSync(path.join(target, "files", descriptor.mainResult))
  expect(copied.equals(original)).toBe(true)
  expect(ref.selection).toEqual(f.selection)
  expect(ref.descriptor).toEqual({ sha256: hash(fs.readFileSync(path.join(target, "source.json"))), bytes: fs.statSync(path.join(target, "source.json")).size })
  expect(descriptor.mainResult).toBe(`managed/${f.runId}/model.result.json`)
  expect(facts.managed.runId).toBe(f.runId)
  expect(facts.managed.checks).toHaveLength(16)
  expect(facts.managed.checks.every((check: any) => check.status === "matched")).toBe(true)
  expect(Object.keys(facts.run).sort()).toEqual(["specId", "specRevision", "spec", "executionBinding", "prepared", "code", "observations"].sort())
  expect(facts.run.observations.version).toBe(3)
  expect(facts.run.observations.resultKind).toBe("arci")
  expect(Object.keys(facts.run.observations.environment).sort()).toEqual(["numpy", "pandas", "python", "scipy"])
  expect(facts.run.observations.fit.used_positions).toEqual(Array.from({ length: 16 }, (_, i) => i))
  expect(facts.run.observations.fit.dropped_positions).toEqual([])
  expect(facts.behavior).toBeNull()
  expect(Object.hasOwn(json(path.join(target, "files", descriptor.mainResult)), "identity")).toBe(false)
})

type Fixture = ReturnType<typeof fixture>
function write(file: string, raw: Buffer | string) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, raw) }
function editJSON(file: string, edit: (value: any) => void) { const value = json(file); edit(value); write(file, JSON.stringify(value) + "\n") }
function publish(f: Fixture, edit: (value: any) => void) {
  const value = json(f.manifest); edit(value)
  const raw = JSON.stringify(value) + "\n"; write(f.manifest, raw); write(f.published, raw)
}
function rejected(f: Fixture, selected: ScoreV2SourceSelection = f.selection) {
  const target = f.target()
  expect(() => captureScoreV2Source(f.w, selected, target)).toThrow()
  expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
}

test("cold Bun process captures private v3 without executing Python or using live output identity", () => {
  const f = fixture(), main = json(f.manifest).ledger.mainResult
  write(path.join(f.w.outputs, main), '{"nobs":999,"trusted":true}')
  const target = f.target(), input = { w: f.w, selection: f.selection, target }
  const script = `import {captureScoreV2Source} from ${JSON.stringify(path.join(import.meta.dir, "score-v2-source.ts"))}; import fs from "node:fs"; const f=${JSON.stringify(input)}; const ref=captureScoreV2Source(f.w,f.selection,f.target); const facts=JSON.parse(fs.readFileSync(ref.directory+"/facts.json","utf8")); console.log(JSON.stringify({checks:facts.managed.checks.length,version:facts.run.observations.version,kind:facts.run.observations.resultKind,nobs:facts.run.observations.fit.result.nobs}));`
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" })
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  expect(JSON.parse(child.stdout.toString())).toEqual({ checks: 16, version: 3, kind: "arci", nobs: 16 })
  expect(json(path.join(target, "source.json")).selection).toEqual(f.selection)
})

test("an OLS selection cannot relabel an otherwise valid ARCI private completion", () => {
  const f = fixture(), target = f.target()
  expect(() => captureScoreV2Source(f.w, { ...f.selection, taskKind: "ols_fe" }, target)).toThrow("score_v2_source_receipt_kind")
  expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
})

test("an ARCI selection cannot borrow an actual verified Feols private completion", () => {
  const source = process.env.KILLSTATA_SCORE_V2_SOURCE_TEST_FIXTURE ?? path.resolve(".cache/s04c-score-source-impl-20261114/fixture.json")
  const f = fixture(source), target = f.target()
  expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow("score_v2_source_receipt_kind")
  expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
})

for (const [name, mutate] of [
  ["missing explicit run", (d: any) => { delete d.ledger.managed.runId }],
  ["missing explicit main", (d: any) => { delete d.ledger.managed.mainResult }],
  ["mismatched ledger main", (d: any) => { d.ledger.mainResult = d.files[1].path }],
  ["unknown private run", (d: any) => { d.ledger.managed.runId = randomUUID() }],
  ["same-run process JSON as main", (d: any) => { d.ledger.mainResult = d.ledger.managed.mainResult = d.files.find((x: any) => x.path.endsWith("run.observed.json")).path }],
  ["unselected main", (d: any) => { d.files = d.files.filter((x: any) => x.path !== d.ledger.mainResult) }],
  ["invented input pin", (d: any) => { d.inputs[0].sha256 = "0".repeat(64) }],
] as const) test(`ARCI rejects ${name} despite hash-consistent published manifest`, () => {
  const f = fixture(); publish(f, mutate); rejected(f)
})

for (const [name, edit] of [
  ["missing completed private", (f: Fixture) => { fs.renameSync(path.join(f.privateRoot, "completed.json"), path.join(f.directory, "missing-completed.saved")) }],
  ["legacy private kind", (f: Fixture) => editJSON(path.join(f.privateRoot, "completed.json"), d => { d.version = 2; delete d.resultKind })],
  ["wrong private result kind", (f: Fixture) => editJSON(path.join(f.privateRoot, "completed.json"), d => { d.resultKind = "ols_fe" })],
  ["private extra trusted", (f: Fixture) => editJSON(path.join(f.privateRoot, "completed.json"), d => { d.trusted = true })],
  ["wrong private thread", (f: Fixture) => editJSON(path.join(f.privateRoot, "completed.json"), d => { d.threadId = randomUUID() })],
  ["wrong private model", (f: Fixture) => editJSON(path.join(f.privateRoot, "completed.json"), d => { d.spec.execution.model.engine = "pyfixest.feols@0.60.0" })],
  ["source-only public green", (f: Fixture) => { fs.renameSync(f.privateRoot, f.privateRoot + ".saved"); publish(f, d => { d.ledger.managed.checks = [{ name: "private_completed_run", status: "matched" }]; d.ledger.managed.trusted = true }) }],
] as const) test(`ARCI rejects ${name} without publishing a descriptor`, () => {
  const f = fixture(); edit(f); rejected(f)
})

for (const [name, change] of [
  ["semantic-equal changed bytes", (raw: string) => raw + " "],
  ["rounded fractional nobs", (raw: string) => raw.replace('"nobs": 16', '"nobs": 16.0000000000000001')],
  ["extra qualification", (raw: string) => raw.replace("{", '{"trusted":true,')],
  ["duplicate key", (raw: string) => raw.replace("{", '{"nobs":16,')],
  ["half-written main", () => '{"schema":"killstata_ar_f_result",'],
] as const) test(`ARCI rejects ${name} with recomputed public file pins`, () => {
  const f = fixture(), main = json(f.manifest).ledger.mainResult, file = path.join(f.w.deliveries, f.selection.deliveryId, "files", main)
  const before = fs.readFileSync(file, "utf8"), raw = change(before)
  expect(raw).not.toBe(before); write(file, raw)
  publish(f, d => { const entry = d.files.find((x: any) => x.path === main); entry.sha256 = hash(raw); entry.size = Buffer.byteLength(raw) })
  rejected(f)
})

for (const name of ["publication", "artifact", "private"] as const) test(`ARCI rejects linked ${name}`, () => {
  const f = fixture(), main = json(f.manifest).ledger.mainResult
  const file = name === "publication" ? f.published : name === "private" ? path.join(f.privateRoot, "completed.json") : path.join(f.w.deliveries, f.selection.deliveryId, "files", main)
  fs.renameSync(file, file + ".saved"); fs.symlinkSync(file + ".saved", file); rejected(f)
})

test("ARCI rejects unpublished completion, extra caller authority and wrong selected thread", () => {
  const f = fixture(); rejected(f, { ...f.selection, trusted: true } as ScoreV2SourceSelection)
  rejected(f, { ...f.selection, threadId: randomUUID() })
  fs.renameSync(f.published, f.published + ".saved"); rejected(f)
})

for (const name of ["manifest", "artifact"] as const) test(`ARCI final guard rejects ${name} changed after source copy`, () => {
  const f = fixture(), target = f.target(), privateStat = fs.statSync(path.join(f.privateRoot, "completed.json"))
  const originalRead = fs.readSync, main = json(f.manifest).ledger.mainResult
  const original = name === "manifest" ? f.manifest : path.join(f.w.deliveries, f.selection.deliveryId, "files", main)
  let changed = false
  const intercept = spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: any[]) => {
    const n = (originalRead as any)(fd, ...args), state = fs.fstatSync(fd)
    if (n && !changed && state.ino === privateStat.ino && state.dev === privateStat.dev) {
      changed = true; fs.chmodSync(original, 0o600); fs.appendFileSync(original, " ")
    }
    return n
  }) as any)
  try { expect(() => captureScoreV2Source(f.w, f.selection, target)).toThrow("score_v2_source_changed"); expect(changed).toBe(true) }
  finally { intercept.mockRestore() }
  expect(fs.existsSync(path.join(target, "source.json"))).toBe(false)
})
