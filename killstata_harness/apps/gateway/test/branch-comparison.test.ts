// Scope/immutable-source checks exercise the real reader wrapper without Native or fitting.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { createHash } from "node:crypto"
import { ResearchBranchError } from "../src/research-branches"

const file = path.join(import.meta.dir, "../src/branch-comparison.ts")
const uid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`
async function exercise(raw: any = {}, options: { foreign?: boolean; missing?: boolean; changed?: boolean } = {}) {
  const child = { root: "/synthetic/" + uid(1), codexHome: "/synthetic/" + uid(1) + "/codex-home" }, threadId = uid(2), runId = uid(3)
  const spec = {}, parentReceipt = { spec, observations: {}, resultRecord: {}, workspaceId: uid(6), threadId: uid(7), runId: uid(4), turnId: "parent-turn", specId: "e".repeat(16), specRevision: 1, version: 2, status: "completed", result: { sha256: "b".repeat(64) } }, parentRaw = Buffer.from(JSON.stringify(parentReceipt))
  const privateRel = "codex-home/harness-runs/" + uid(4) + "/completed.json", digest = createHash("sha256").update(parentRaw).digest("hex")
  const origin = { record: { branchId: uid(5), basisSHA256: "a".repeat(64), child: { threadId, workspace: { id: uid(1) } }, source: { workspaceId: uid(6), threadId: uid(7), runId: uid(4), turnId: "parent-turn", specId: "e".repeat(16), specRevision: 1, resultSHA256: "b".repeat(64) } },
    preview: { basis: { sourceFiles: [{ path: privateRel, sha256: digest, bytes: parentRaw.length }] } } }
  let reads = 0, comparisons = 0
  const source = readFileSync(file, "utf8").replace(/^import .*\n/gm, "").replaceAll("export ", "")
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const context = vm.createContext({ path, Buffer, TextDecoder, createHash, ResearchBranchError,
    readResearchBranchOriginDetails: () => origin,
    readCompletedManagedRun: () => { reads++; return options.missing ? null : { ...parentReceipt, workspaceId: uid(1), threadId: options.foreign ? uid(9) : threadId, runId, turnId: "child-turn", specId: "f".repeat(16), specRevision: 1, result: { sha256: "c".repeat(64) } } },
    readFileSync: () => options.changed ? Buffer.from("changed") : parentRaw,
    lstatSync: () => ({ isDirectory: () => true, isSymbolicLink: () => false, isFile: () => true, size: parentRaw.length, dev: 1, ino: 1, mtimeMs: 1, ctimeMs: 1, mode: 0o600 }),
    fstatSync: () => ({ size: parentRaw.length, dev: 1, ino: 1, mtimeMs: 1, ctimeMs: 1, mode: 0o600 }), openSync: () => 1, closeSync() {}, constants: { O_RDONLY: 0, O_NOFOLLOW: 0, O_NONBLOCK: 0 },
    compareResearchBranchRuns: () => { comparisons++; return { sample: { status: "matched" } } } })
  const read = new vm.Script(js + "\nreadResearchBranchComparison", { filename: file }).runInContext(context)
  try { return { value: read(child, threadId, { expectedBasisSHA256: "a".repeat(64), runId, expectedResultSHA256: "c".repeat(64), ...raw }), reads, comparisons } }
  catch (error) { return { error: error as ResearchBranchError, reads, comparisons } }
}
test("comparison only uses the explicit run and hash; no receipt remains incomplete", async () => {
  const completed = await exercise(); expect(completed.value.status).toBe("completed"); expect(completed.comparisons).toBe(1)
  const absent = await exercise({}, { missing: true }); expect(absent.value.status).toBe("incomplete"); expect(absent.value.comparison).toBeNull(); expect(absent.comparisons).toBe(0)
})
test("wrong scope, hash, altered source and extra authority fields never compare", async () => {
  for (const [raw, options, code] of [
    [{ expectedBasisSHA256: "d".repeat(64) }, {}, "branch_changed"], [{ expectedResultSHA256: "d".repeat(64) }, {}, "branch_changed"],
    [{}, { foreign: true }, "branch_missing"], [{}, { changed: true }, "branch_changed"], [{ runId: "../escape" }, {}, "branch_invalid"], [{ approved: true }, {}, "branch_invalid"],
  ] as const) {
    const row = await exercise(raw, options); expect(row.error?.code).toBe(code); expect(row.comparisons).toBe(0)
  }
})
