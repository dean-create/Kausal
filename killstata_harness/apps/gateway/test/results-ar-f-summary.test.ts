// 真实扫描/摘要与原始文本；夹具仅项目cache，不启动Native/Python/Provider。
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ArFInterval, ArFResult } from "../../../packages/contract/src/arci"
import { listResults, MAX_RESULT_BYTES, scanResults, snapshotOutputs, summarize } from "../src/results"
import type { WorkspacePaths } from "../src/workspaces"

const interval = (lower: number | null, upper: number | null): ArFInterval => ({ lower, upper, lowerClosed: lower !== null, upperClosed: upper !== null })
const arF = (intervals: ArFInterval[] = [interval(null, -1.23456789012345), interval(2.34567890123456, null)]): ArFResult => ({ schema: "killstata_ar_f_result", version: 1, nobs: 48, alpha: .05, dfn: 1, dfd: 45, confidenceSet: { intervals } })
function fixture() {
  const cache = path.resolve(import.meta.dir, "../../../.cache"); mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(path.join(cache, "results-ar-f-")), w = { root, outputs: path.join(root, "outputs"), inputs: path.join(root, "inputs"), codexHome: path.join(root, "codex-home"), repro: path.join(root, "repro"), deliveries: path.join(root, "deliveries") }
  for (const folder of Object.values(w)) mkdirSync(folder, { recursive: true })
  return w satisfies WorkspacePaths
}
const linear = (names = ["x"]) => ({ schema_version: 1, label: "ordinary", dependent: "y", library: "pyfixest", model_class: "Feols", spec: "y ~ x | firm", nobs: 48, coefficients: { names, estimate: names.map(() => 2.5), std_error: [.2], p: [.01] }, vcov: { type: "CRV1" }, clusters: { variables: ["firm"], counts: { firm: 12 } }, fixed_effects: ["firm"] })

test("AR-F summaries preserve every full confidence-set topology without invented coefficients or provenance", () => {
  for (const intervals of [[], [interval(null, null)], [interval(0, 1)], [interval(null, -1), interval(2, null)], [interval(null, 1)], [interval(1, null)], [interval(2, 2)]]) {
    const result = arF(intervals), summary = summarize(result)
    expect(summary).toEqual({ label: null, dependent: null, library: "killstata.ar_f", modelClass: "ArFConfidenceSet", spec: null, vcovType: null, nobs: 48, clusters: { variables: [], counts: {} }, fixedEffects: [], terms: [], termCount: 0, arF: result })
    expect(summary).not.toHaveProperty("provenanceVerified"); expect(summary).not.toHaveProperty("known")
  }
})

test("raw duplicate keys, rounded-away integer endpoints and malformed AR-F never fall back to object acceptance", () => {
  const w = fixture(), raw = JSON.stringify(arF([interval(0, 1)])), before = snapshotOutputs(w)
  const bad = [raw.slice(0, -1) + ',"alpha":0.05}', raw.replace('"lower":0', '"lower":0,"lower":0'), raw.slice(0, -1) + ',"alph\\u0061":0.05}', raw.replace('"lower":0', '"lower":9007199254740993').replace('"upper":1', '"upper":9007199254740992'), raw.replace('"lower":0', '"lower":9007199254740992').replace('"upper":1', '"upper":9007199254740993'), JSON.stringify({ ...arF(), passed: true }), JSON.stringify({ ...arF(), dfd: 44 }), raw + " ".repeat(1024 * 1024)]
  for (const [index, text] of bad.entries()) { writeFileSync(path.join(w.outputs, `bad-${index}.json`), text); expect(summarize(JSON.parse(text), text)).toBeNull() }
  expect(scanResults(w, "thread", "turn", before)).toEqual([]); expect(listResults(w)).toEqual([])
  writeFileSync(path.join(w.outputs, "valid.json"), raw)
  expect(scanResults(w, "thread", "turn", before).map(r => r.path)).toEqual(["valid.json"])
})

test("AR-F scanning keeps original content identity, file/dir link rejection, snapshot and per-thread path rules", () => {
  const w = fixture(), raw = JSON.stringify(arF()), outside = path.join(w.root, "outside")
  mkdirSync(outside); writeFileSync(path.join(outside, "linked.json"), raw); writeFileSync(path.join(w.outputs, "prior.json"), raw)
  const before = snapshotOutputs(w); mkdirSync(path.join(w.outputs, "nested")); writeFileSync(path.join(w.outputs, "nested/result.json"), raw)
  writeFileSync(path.join(w.outputs, "ordinary.json"), '{"not_a_result":true}')
  symlinkSync(path.join(outside, "linked.json"), path.join(w.outputs, "link.json")); symlinkSync(outside, path.join(w.outputs, "linked-directory"))
  const now = Date.now(), first = scanResults(w, "thread-a", "turn-1", before, { itemId: "command-a", startedAt: now - 2000, endedAt: now })
  expect(first).toHaveLength(1); expect(first[0]).toMatchObject({ threadId: "thread-a", turnId: "turn-1", path: "nested/result.json", itemId: "command-a", summary: { arF: arF() } })
  expect(first[0]!.id).toBe(createHash("sha256").update("thread-a\0nested/result.json\0" + raw).digest("hex").slice(0, 16))
  expect(scanResults(w, "thread-a", "turn-1", before)).toEqual([])
  const changed = snapshotOutputs(w), next = arF([interval(-5, 6)]), nextRaw = JSON.stringify(next)
  writeFileSync(path.join(w.outputs, "nested/result.json"), nextRaw)
  const old = (Date.now() - 60000) / 1000; utimesSync(path.join(w.outputs, "nested/result.json"), old, old)
  const update = scanResults(w, "thread-a", "turn-2", changed, { itemId: "wrong-command", startedAt: now - 2000, endedAt: now })
  expect(update).toHaveLength(1); expect(update[0]!.itemId).toBeUndefined(); expect(update[0]!.summary.arF).toEqual(next)
  const other = scanResults(w, "thread-b", "turn-b", changed)
  expect(other).toHaveLength(1); expect(other[0]!.itemId).toBeUndefined(); expect(other[0]!.id).not.toBe(update[0]!.id)
  expect(listResults(w).filter(r => r.path === "nested/result.json")).toHaveLength(2)
  expect(readFileSync(path.join(w.outputs, "nested/result.json"), "utf8")).toBe(nextRaw)
})

test("ordinary linear summaries retain their first12 terms and existing null/cluster/FE behavior", () => {
  expect(summarize({ coefficients: { names: ["a"], estimate: [1] } })).toBeNull(); expect(summarize({ schema_version: 1 })).toBeNull()
  const value = linear(Array.from({ length: 20 }, (_, i) => "v" + i)); (value.coefficients.std_error as any) = ["bad"]
  const summary = summarize(value)!
  expect(summary.terms).toHaveLength(12); expect(summary.termCount).toBe(20); expect(summary.terms[0]).toEqual({ name: "v0", estimate: 2.5, stdError: null, p: .01 })
  expect(summary).toMatchObject({ label: "ordinary", dependent: "y", library: "pyfixest", modelClass: "Feols", spec: "y ~ x | firm", vcovType: "CRV1", nobs: 48, clusters: { variables: ["firm"], counts: { firm: 12 } }, fixedEffects: ["firm"] })
  expect(summary).not.toHaveProperty("arF")
  const w = fixture(), before = snapshotOutputs(w), large = JSON.stringify({ ...linear(), pad: "x".repeat(1024 * 1024 + 10) })
  expect(Buffer.byteLength(large)).toBeLessThan(MAX_RESULT_BYTES); writeFileSync(path.join(w.outputs, "linear.json"), large)
  const saved = scanResults(w, "linear-thread", "linear-turn", before)
  expect(saved).toHaveLength(1); expect(saved[0]!.summary).toEqual(summarize(JSON.parse(large))!); expect(saved[0]!.summary).not.toHaveProperty("arF")
})
