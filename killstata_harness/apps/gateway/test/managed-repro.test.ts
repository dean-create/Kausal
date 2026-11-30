import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DeliveryFile } from "../../../packages/contract/src"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { readCompletedManagedRun, runManagedExecution } from "../src/managed-run"
import { prepareDataChangePreview } from "../src/data-changes"
import { cloneManagedFixture, managedFixtureIndex } from "./fixtures/managed-v2"

const previous = process.env.KILLSTATA_DATA_DIR
afterEach(() => { if (previous === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = previous })
const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
let completedFixture: { w: ReturnType<typeof workspacePaths>; runId: string; files: DeliveryFile[] } | undefined
function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name), stat = lstatSync(file)
      if (stat.isDirectory()) visit(file); else result[path.relative(root, file)] = stat.isSymbolicLink() ? "LINK" : hash(readFileSync(file))
    }
  }
  visit(root); return result
}
function fixture() {
  mkdirSync(path.resolve(import.meta.dir, "../../../.cache"), { recursive: true })
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/managed-repro-fixture-"))
  const w = workspacePaths(createWorkspace("固定重放合成夹具").id), threadId = randomUUID()
  bindThreadInstructions(w, threadId, captureThreadInstructions(w))
  writeFileSync(path.join(w.inputs, "data.csv"), "x,y\n" + Array.from({ length: 12 }, (_, i) => `${i},${7 + i*3 + (i % 3)*.2}\n`).join(""))
  mkdirSync(path.join(w.inputs, ".ks-meta")); writeFileSync(path.join(w.inputs, ".ks-meta/data.csv.read.json"), JSON.stringify({ sha256: hash(readFileSync(path.join(w.inputs, "data.csv"))), textColumnIndexes: [] }))
  const spec = parseMainSpec({ dependent: "y", explanatory: ["x"], sample: "公开合成", inference: "iid", identification: "机械字节一致性", execution: { reads: [{ name: "a", inputName: "data.csv" }], steps: [], data: "a", model: { vcov: "iid" } } })
  return { w, spec, scope: { threadId, turnId: randomUUID(), mode: "default" as const, modeDeveloperInstructionsSHA256: hash("actual fixture turn"), isCurrent: () => true } }
}
const out = (command: string[]) => command[command.indexOf("--output") + 1]!

test("一次actual service加一次actual clone；其余反例只fakeExec，旧事实不改", async () => {
  const module = path.resolve(import.meta.dir, "../src/managed-repro.ts")
  expect(existsSync(module)).toBe(true)
  const { reproduceManaged } = await import(module), reuse = process.env.KILLSTATA_TEST_MANAGED_REPRO_FIXTURE
  const saved = reuse ? cloneManagedFixture(JSON.parse(readFileSync(reuse, "utf8"))) : undefined
  const f: ReturnType<typeof fixture> = saved ?? fixture(); let actualCalls = 0, actualFitCalls = 0
  const launch = (command: string[], cwd: string, env: Record<string, string>, timeout: number) => {
    actualCalls++; if (command[3] === "killstata_econometrics_engine.managed_execution") actualFitCalls++
    expect(command.slice(1, 3)).toEqual(["-P", "-m"])
    expect(["killstata_econometrics_engine.managed_preview", "killstata_econometrics_engine.managed_execution"]).toContain(command[3])
    const runtime = path.join(f.w.repro, "fixture-runtime")
    for (const name of ["home", "tmp", "mpl", "jit-cache"]) mkdirSync(path.join(runtime, name), { recursive: true, mode: 0o700 })
    const childEnv = { PATH: path.dirname(command[0]!) + ":/usr/bin:/bin", MPLBACKEND: "Agg", HOME: path.join(runtime, "home"), TMPDIR: path.join(runtime, "tmp"), MPLCONFIGDIR: path.join(runtime, "mpl"), NUMBA_CACHE_DIR: path.join(runtime, "jit-cache"), ...env }
    expect(childEnv.PATH).toBe(path.dirname(command[0]!) + ":/usr/bin:/bin")
    return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
      const child = spawn(command[0]!, command.slice(1), { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
      let stdout = "", stderr = "", timedOut = false
      child.stdout.on("data", chunk => { stdout += chunk }); child.stderr.on("data", chunk => { stderr += chunk })
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeout)
      child.on("error", e => { clearTimeout(timer); reject(e) }); child.on("close", exitCode => { clearTimeout(timer); const outcome = { exitCode, stdout, stderr, timedOut }; writeFileSync(path.join(runtime, `actual-${actualCalls}.json`), JSON.stringify({ command, cwd, env: childEnv, outcome }) + "\n"); resolve(outcome) })
    })
  }
  let run: Awaited<ReturnType<typeof runManagedExecution>>
  if (saved) run = saved.completed
  else {
    const preview = await prepareDataChangePreview(f.w, f.spec, f.scope, launch), decision = confirmMainSpec(f.w, f.scope.threadId, "approved", f.spec, preview.binding)
    run = await runManagedExecution(f.w, f.scope, decision.id, launch)
  }
  const receipt = readCompletedManagedRun(f.w, run.runId)!
  expect(receipt.version).toBe(2); expect(receipt.observations.fit.physical_count).toBe(12); expect(receipt.observations.fit.statistical_nobs).toBe(12)
  expect(receipt.artifacts.map(a => path.basename(a.path))).toEqual(["model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json"])
  const files: DeliveryFile[] = receipt.artifacts.map(item => ({ path: item.path, sha256: item.sha256, size: item.bytes, role: "result" }))
  const raw = new Map(receipt.artifacts.map(item => [path.basename(item.path), readFileSync(path.join(f.w.outputs, item.path))]))
  if (!saved) writeFileSync(managedFixtureIndex("managed-repro"), JSON.stringify(cloneManagedFixture({ ...f, completed: run, runId: run.runId, files })) + "\n")
  const fake = async (command: string[]) => { mkdirSync(out(command), { recursive: true }); for (const [name, bytes] of raw) writeFileSync(path.join(out(command), name), bytes); return { exitCode: 0, stdout: "", stderr: "", timedOut: false } }
  writeFileSync(path.join(f.w.inputs, "data.csv"), "later live data; must not be used\n")
  const before = { inputs: tree(f.w.inputs), outputs: tree(f.w.outputs), private: tree(f.w.codexHome) }
  const deliveryId = randomUUID(), cloneBase = path.join(f.w.repro, "managed-replay-" + deliveryId)
  const result = await reproduceManaged(f.w, deliveryId, run.runId, files, async (command: string[], cwd: string, timeout: number, env?: Record<string, string>) => {
    expect(env?.PYTHONPATH).toBe(path.join(cloneBase, path.basename(f.w.root), "inputs", ".ks-managed", run.runId, "code", "src"))
    expect(env?.PYTHONHASHSEED).toBe("0"); expect(env?.PYTHONDONTWRITEBYTECODE).toBe("1")
    return saved ? fake(command) : launch(command, cwd, env!, timeout)
  })
  expect(result.status).toBe("reproduced"); expect(result.files.map((file: any) => file.result)).toEqual(["match", "match", "match", "match"])
  expect(actualCalls).toBe(saved ? 0 : 3); expect(actualFitCalls).toBe(saved ? 0 : 2); expect(existsSync(cloneBase)).toBe(false)
  const alias = files.map(file => ({ ...file, path: "alias-" + path.basename(file.path) }))
  expect((await reproduceManaged(f.w, randomUUID(), run.runId, alias, fake)).status).toBe("reproduced")
  const unknown = { path: "report.md", size: 5, sha256: hash("draft"), role: "code" as const }
  const mixed = await reproduceManaged(f.w, randomUUID(), run.runId, [...files, unknown], fake)
  expect(mixed.status).toBe("not_comparable"); expect(mixed.files.at(-1)?.result).toBe("unchecked")
  let calls = 0
  const never = async () => { calls++; throw new Error("unexpected execution") }
  const bad = [{ ...files[0]!, sha256: "0".repeat(64) }, ...alias]
  expect((await reproduceManaged(f.w, randomUUID(), run.runId, bad, never)).status).toBe("mismatch")
  expect((await reproduceManaged(f.w, randomUUID(), run.runId, files, never, () => false)).status).toBe("failed")
  expect(calls).toBe(0)
  const frozen = path.join(f.w.inputs, ".ks-managed", run.runId, "inputs/data.csv"), frozenBytes = readFileSync(frozen), frozenMode = lstatSync(frozen).mode & 0o777
  for (const kind of ["data", "code", "link", "original", "scope", "timeout", "nonzero", "result"] as const) {
    let current = true
    const id = randomUUID(), replayRoot = path.join(f.w.repro, "managed-replay-" + id)
    const outcome = await reproduceManaged(f.w, id, run.runId, files, async (command: string[]) => {
      const value = await fake(command), manifest = command[command.indexOf("--manifest") + 1]!, snapshot = path.dirname(manifest)
      if (kind === "data") { const file = path.join(snapshot, "inputs/data.csv"); chmodSync(file, 0o644); writeFileSync(file, "changed clone data") }
      if (kind === "code") { const file = path.join(snapshot, "code/src/killstata_econometrics_engine/managed_execution.py"); chmodSync(file, 0o644); writeFileSync(file, "changed clone code") }
      if (kind === "link") { const file = path.join(snapshot, "inputs/data.csv"); renameSync(file, file + ".original"); symlinkSync(path.join(f.w.inputs, "data.csv"), file) }
      if (kind === "original") { chmodSync(frozen, 0o644); writeFileSync(frozen, "changed original snapshot") }
      if (kind === "scope") current = false
      if (kind === "result") writeFileSync(path.join(out(command), "model.result.json"), "changed replay result")
      return { ...value, exitCode: kind === "nonzero" ? 1 : 0, timedOut: kind === "timeout" }
    }, () => current)
    if (kind === "original") { writeFileSync(frozen, frozenBytes); chmodSync(frozen, frozenMode) }
    expect(outcome.status).toBe(kind === "result" ? "mismatch" : "failed"); expect(existsSync(replayRoot)).toBe(false)
  }
  const oldId = randomUUID(), old = path.join(f.w.repro, "managed-replay-" + oldId)
  mkdirSync(old); writeFileSync(path.join(old, "keep"), "old clone")
  expect((await reproduceManaged(f.w, oldId, run.runId, files, never)).status).toBe("failed")
  expect(readFileSync(path.join(old, "keep"), "utf8")).toBe("old clone")
  const linkId = randomUUID(), oldLink = path.join(f.w.repro, "managed-replay-" + linkId)
  symlinkSync(f.w.outputs, oldLink, "dir")
  expect((await reproduceManaged(f.w, linkId, run.runId, files, never)).status).toBe("failed"); expect(lstatSync(oldLink).isSymbolicLink()).toBe(true)
  expect({ inputs: tree(f.w.inputs), outputs: tree(f.w.outputs), private: tree(f.w.codexHome) }).toEqual(before)
  expect(actualCalls).toBe(saved ? 0 : 3)
  console.log(JSON.stringify({ actualPythonCalls: actualCalls, actualFitCalls, actualReproCalls: saved ? 0 : 1, reusedFixture: !!saved }))
  completedFixture = { w: f.w, runId: run.runId, files }
}, 60_000)

test("复用实际夹具的fakeExec：根或repro祖先替换后拒绝且保留foreign文件", async () => {
  const module = path.resolve(import.meta.dir, "../src/managed-repro.ts"), { reproduceManaged } = await import(module)
  const actual = completedFixture ?? cloneManagedFixture(JSON.parse(readFileSync(process.env.KILLSTATA_TEST_MANAGED_REPRO_FIXTURE!, "utf8")))
  const original = tree(actual.w.root), base = mkdtempSync(path.resolve(import.meta.dir, "../../../.cache/managed-repro-ancestor-")), root = path.join(base, path.basename(actual.w.root))
  cpSync(actual.w.root, root, { recursive: true, preserveTimestamps: true })
  const w = Object.fromEntries(Object.entries(actual.w).map(([key, value]) => [key, (value as string).replace(actual.w.root, root)])) as ReturnType<typeof workspacePaths>
  const rewrite = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name), stat = lstatSync(file)
      if (stat.isDirectory()) rewrite(file)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(readFileSync(file, "utf8")); let changed = false
        const visit = (item: any) => { if (item && typeof item === "object") for (const key of Object.keys(item)) { if (key === "workspaceRoot" && item[key] === actual.w.root) { item[key] = root; changed = true } else visit(item[key]) } }
        visit(value); if (changed) { chmodSync(file, 0o600); writeFileSync(file, JSON.stringify(value) + "\n"); chmodSync(file, stat.mode & 0o777) }
      }
    }
  }
  rewrite(path.join(w.inputs, ".ks-managed")); rewrite(path.join(w.codexHome, "harness-runs"))
  const receipt = readCompletedManagedRun(w, actual.runId)!, raw = new Map(receipt.artifacts.map(item => [path.basename(item.path), readFileSync(path.join(w.outputs, item.path))]))
  for (const kind of ["positive", "extra_code", "output_link", "root_replacement", "ancestor_replacement"] as const) {
    const id = randomUUID(), replay = path.join(w.repro, "managed-replay-" + id)
    const result = await reproduceManaged(w, id, actual.runId, actual.files, async (command: string[]) => {
      mkdirSync(out(command), { recursive: true }); for (const [name, bytes] of raw) writeFileSync(path.join(out(command), name), bytes)
      if (kind === "extra_code") writeFileSync(path.join(path.dirname(command[command.indexOf("--manifest") + 1]!), "code/src/extra.py"), "# extra")
      if (kind === "output_link") { const file = path.join(out(command), "model.result.json"); renameSync(file, file + ".original"); symlinkSync(path.join(w.outputs, actual.files[0].path), file) }
      if (kind === "root_replacement") { renameSync(replay, replay + ".owned"); mkdirSync(replay); writeFileSync(path.join(replay, "foreign-keep"), "foreign root") }
      if (kind === "ancestor_replacement") { renameSync(w.repro, w.repro + ".original"); mkdirSync(w.repro); renameSync(path.join(w.repro + ".original", "managed-replay-" + id), replay); writeFileSync(path.join(replay, "foreign-keep"), "foreign ancestor") }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false }
    })
    expect(result.status).toBe(kind === "positive" ? "reproduced" : "failed")
    expect(existsSync(path.join(replay, "foreign-keep"))).toBe(kind === "root_replacement" || kind === "ancestor_replacement")
  }
  expect(tree(actual.w.root)).toEqual(original)
})

test.skipIf(!process.env.KILLSTATA_TEST_MANAGED_REPRO_LEGACY_FIXTURE)("受控历史v1只读与fake三文件重放，原夹具零修改", async () => {
  const source = JSON.parse(readFileSync(process.env.KILLSTATA_TEST_MANAGED_REPRO_LEGACY_FIXTURE!, "utf8")), before = tree(source.w.root)
  const f = cloneManagedFixture(source), receipt = readCompletedManagedRun(f.w, f.runId)!
  expect(receipt.version).toBe(1); expect(receipt.artifacts).toHaveLength(3)
  const files: DeliveryFile[] = receipt.artifacts.map(a => ({ path: a.path, sha256: a.sha256, size: a.bytes, role: "result" }))
  const { reproduceManaged } = await import("../src/managed-repro")
  const result = await reproduceManaged(f.w, randomUUID(), f.runId, files, async command => {
    mkdirSync(out(command), { recursive: true })
    for (const a of receipt.artifacts) writeFileSync(path.join(out(command), path.basename(a.path)), readFileSync(path.join(f.w.outputs, a.path)))
    return { exitCode: 0, stdout: "historical frozen bytes", stderr: "", timedOut: false }
  })
  expect(result.status).toBe("reproduced"); expect(result.files.map(file => file.result)).toEqual(["match", "match", "match"])
  expect(tree(source.w.root)).toEqual(before)
})
