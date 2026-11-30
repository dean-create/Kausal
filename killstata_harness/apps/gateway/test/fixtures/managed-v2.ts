import { createHash } from "node:crypto"
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { WorkspacePaths } from "../../src/workspaces"

const cache = path.resolve(import.meta.dir, "../../../../.cache/s05-fixture-migration-20261115")
const hash = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex")
export function managedFixtureIndex(name: string) {
  mkdirSync(cache, { recursive: true })
  return path.join(cache, name + "-fixture.json")
}

// 只改私有路径定位；预览、输入、结果原始bytes保持原样。
export function cloneManagedFixture<T extends { w: WorkspacePaths }>(original: T, omitCompleted = false): T {
  mkdirSync(cache, { recursive: true })
  const base = mkdtempSync(path.join(cache, "clone-")), root = path.join(base, path.basename(original.w.root))
  cpSync(original.w.root, root, { recursive: true, preserveTimestamps: true,
    filter: file => !(omitCompleted && path.basename(file) === "completed.json" && file.startsWith(original.w.codexHome + path.sep)) })
  const w = Object.fromEntries(Object.entries(original.w).map(([key, value]) => [key, value.replace(original.w.root, root)])) as WorkspacePaths
  const rebase = (value: any): boolean => {
    let changed = false
    if (value && typeof value === "object") for (const key of Object.keys(value)) {
      if (key === "workspaceRoot" && value[key] === original.w.root) { value[key] = root; changed = true }
      else if (rebase(value[key])) changed = true
    }
    return changed
  }
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name), stat = lstatSync(file)
      if (stat.isDirectory()) visit(file)
      else if (name.endsWith(".json")) {
        const value = JSON.parse(readFileSync(file, "utf8"))
        if (rebase(value)) { chmodSync(file, 0o600); writeFileSync(file, JSON.stringify(value) + "\n"); chmodSync(file, stat.mode & 0o777) }
      }
    }
  }
  visit(path.join(w.inputs, ".ks-managed")); visit(path.join(w.codexHome, "harness-runs"))
  const copied = JSON.parse(JSON.stringify(original)); rebase(copied); copied.w = w
  if (copied.scope) copied.scope.isCurrent = () => true
  return copied
}

export function replayManagedExecution(w: WorkspacePaths, runId: string, command: string[]) {
  const manifest = command[command.indexOf("--manifest") + 1]!, output = command[command.indexOf("--output") + 1]!
  const execution = JSON.parse(readFileSync(manifest, "utf8")), prior = path.join(w.codexHome, "harness-runs", runId)
  const observed = JSON.parse(readFileSync(path.join(prior, "observed.json"), "utf8")), result = JSON.parse(readFileSync(path.join(prior, "result.json"), "utf8"))
  const preview = readFileSync(path.join(prior, "data.preview.observed.json"))
  for (const key of ["workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256"]) observed[key] = execution[key]
  Object.assign(result.identity, { run_id: execution.runId, spec_id: execution.specId, code_sha256: execution.codeSHA256 })
  const raw = Buffer.from(JSON.stringify(result) + "\n")
  observed.result = { path: "model.result.json", sha256: hash(raw), bytes: raw.length }
  observed.preview = { path: "data.preview.observed.json", sha256: hash(preview), bytes: preview.length }
  mkdirSync(output, { recursive: true })
  writeFileSync(path.join(output, "model.result.json"), raw); writeFileSync(path.join(output, "run.observed.json"), JSON.stringify(observed) + "\n")
  writeFileSync(path.join(output, "model.result.csv"), readFileSync(path.join(w.outputs, `managed/${runId}/model.result.csv`)))
  writeFileSync(path.join(output, "data.preview.observed.json"), preview)
  return { exitCode: 0, stdout: "frozen fixture replay", stderr: "", timedOut: false }
}
