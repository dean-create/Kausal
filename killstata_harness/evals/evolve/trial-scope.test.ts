import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
const file = path.join(import.meta.dir, "trial-scope.ts"), trialPath = ".evolution/trials/00000000-0000-4000-8000-000000000001/manifest.json", sha = "a".repeat(64)
async function api() { expect(fs.existsSync(file), "trial scope helper is missing").toBe(true); return import("./trial-scope") }
function manifest(): any { return { schema: "killstata_experiment_manifest", version: 1, experimentId: "exp", batchId: "batch", createdAt: 1, expiresAt: 100, provider: "deepseek", sourcePins: { "apps/code.ts": sha, ".evolution/products/p/manifest.json": "b".repeat(64), ".evolution/other/control.json": "c".repeat(64) }, scorer: { path: "score.py", sha256: sha, version: "1" }, scorerV2: { path: "score-v2.py", sha256: sha, version: "2", deliverySelection: "unique", oracles: { c1: { path: "oracle.json", sha256: sha, taskKind: "describe" } } }, roles: ["none", "static", "retrieved"], model: "synthetic", baseURL: "https://synthetic.invalid/v1", maxRequests: 10, maxInputBytes: 10000, maxOutputTokens: 256, reservationTokens: 1000, estimatedTokens: 10000, stopConditions: { unknownUsage: "stop", provider402: "stop", scopeViolation: "stop", caseFailure: "stop" }, cases: [{ id: "c1", directory: "cases/c1", reps: 3, files: { "case.json": sha, "data.csv": sha }, preset: { mainSpecCard: null, answers: [], readSpecs: { x: { "2": null, "10": [true, 1, "x"] } } } }] } }
const full = (p: any, linkSHA = sha) => ({ ...p, sourcePins: { ...p.sourcePins, [trialPath]: linkSHA }, controlledTrial: { path: trialPath, sha256: linkSHA } })
const rawSHA = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex")
test("P与M仅精确self pin排除相等，admin/raw变化不冒原批准", async () => {
  const s = await api(), p = manifest(), before = structuredClone(p), hash = s.trialScopeSHA256(p, trialPath), m = full(p)
  expect(hash).toMatch(/^[a-f0-9]{64}$/); expect(s.trialScopeSHA256(m, trialPath)).toBe(hash); expect(p).toEqual(before)
  const changed = { ...full(p, "f".repeat(64)), batchId: "other-batch", createdAt: 2, expiresAt: 200 }
  expect(s.trialScopeSHA256(changed, trialPath)).toBe(hash); expect(rawSHA(changed)).not.toBe(rawSHA(m))
  const extra = full(p); extra.sourcePins[".evolution/trials/00000000-0000-4000-8000-000000000002/manifest.json"] = sha
  expect(s.trialScopeSHA256(extra, trialPath)).not.toBe(hash)
  const reads = spyOn(fs, "readFileSync"), writes = spyOn(fs, "writeFileSync")
  try { s.trialScopeSHA256(m, trialPath); expect(reads).not.toHaveBeenCalled(); expect(writes).not.toHaveBeenCalled() } finally { reads.mockRestore(); writes.mockRestore() }
})
test("精确15项Scope任一变化都改变SHA，缺任一字段真拒", async () => {
  const s = await api(), p = manifest(), hash = s.trialScopeSHA256(p, trialPath), changes: Record<string, unknown> = { experimentId: "exp-2", provider: "zhipu", sourcePins: { ...p.sourcePins, "new.ts": sha }, scorer: { ...p.scorer, version: "2" }, scorerV2: { ...p.scorerV2, version: "3" }, roles: ["static", "none", "retrieved"], model: "other", baseURL: "https://other.invalid", maxRequests: 11, maxInputBytes: 10001, maxOutputTokens: 257, reservationTokens: 1001, estimatedTokens: 10001, stopConditions: { ...p.stopConditions, caseFailure: "different-data" }, cases: [{ ...p.cases[0], reps: 4 }] }
  expect(Object.keys(changes)).toHaveLength(15)
  for (const [key, value] of Object.entries(changes)) { expect(s.trialScopeSHA256({ ...p, [key]: value }, trialPath)).not.toBe(hash); const missing = { ...p }; delete missing[key]; expect(() => s.trialScopeSHA256(missing, trialPath)).toThrow(s.TrialScopeError) }
})
test("错link/缺self/预清单已有self/缺scorerV2拒且不能泛排控制或产品", async () => {
  const s = await api(), p = manifest(), m = full(p), missingPin = full(p); delete missingPin.sourcePins[trialPath]
  const wrong = [missingPin, { ...m, controlledTrial: { path: trialPath.replace(/1\/manifest/, "2/manifest"), sha256: sha } }, { ...m, controlledTrial: { path: trialPath, sha256: "b".repeat(64) } }, { ...m, controlledTrial: { path: trialPath, sha256: sha, passed: true } }, { ...p, controlledTrial: null }, { ...p, sourcePins: { ...p.sourcePins, [trialPath]: sha } }, { ...p, scorerV2: null }, { ...p, scorerV2: [] }, { ...p, sourcePins: { "x.ts": "short" } }]
  for (const value of wrong) expect(() => s.trialScopeSHA256(value, trialPath)).toThrow(s.TrialScopeError)
  for (const value of ["../secret", "/" + trialPath, trialPath.replace("/trials/", "/TRIALS/"), trialPath.replace("/manifest.json", "/./manifest.json")]) expect(() => s.trialScopeSHA256(p, value)).toThrow(s.TrialScopeError)
  for (const key of [".evolution/products/p/manifest.json", ".evolution/other/control.json"]) { const changed = full(p); changed.sourcePins[key] = "f".repeat(64); expect(s.trialScopeSHA256(changed, trialPath)).not.toBe(s.trialScopeSHA256(m, trialPath)) }
})
test("递归键序规范化但数组顺序及重复任务完整保留，不认证任务语义", async () => {
  const s = await api(), p = manifest(), reverse = (v: any): any => Array.isArray(v) ? v.map(reverse) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).reverse().map(k => [k, reverse(v[k])])) : v
  const hash = s.trialScopeSHA256(p, trialPath); expect(s.trialScopeSHA256(reverse(p), trialPath)).toBe(hash)
  const order = structuredClone(p); order.cases[0].preset.readSpecs.x["10"].reverse(); expect(s.trialScopeSHA256(order, trialPath)).not.toBe(hash)
  const duplicate = structuredClone(p); duplicate.cases.push(structuredClone(duplicate.cases[0])); expect(s.trialScopeSHA256(duplicate, trialPath)).not.toBe(hash)
  const zero = structuredClone(p); zero.cases[0].preset.readSpecs.zero = -0; const plus = structuredClone(zero); plus.cases[0].preset.readSpecs.zero = 0; expect(s.trialScopeSHA256(zero, trialPath)).toBe(s.trialScopeSHA256(plus, trialPath))
  expect(s.trialScopeSHA256({ ...p, scorerV2: {} }, trialPath)).toMatch(/^[a-f0-9]{64}$/)
})
test("非有限/循环/稀疏/非JSON/getter拒，固定错误不执行或回显canary", async () => {
  const s = await api(), invalid: any[] = [NaN, Infinity, undefined, BigInt(1), Symbol("private"), () => 1, "\ud800", new Date(), [, 1]]
  for (const value of invalid) { const p = manifest(); p.cases[0].extra = value; expect(() => s.trialScopeSHA256(p, trialPath)).toThrow(s.TrialScopeError) }
  const cycle = manifest(); cycle.cases[0].cycle = cycle; expect(() => s.trialScopeSHA256(cycle, trialPath)).toThrow(s.TrialScopeError)
  const array = manifest(); array.roles.extra = "not JSON"; expect(() => s.trialScopeSHA256(array, trialPath)).toThrow(s.TrialScopeError)
  let touched = 0; const getter = manifest(); Object.defineProperty(getter, "model", { enumerable: true, get() { touched++; throw Error("PRIVATE_CANARY") } })
  try { s.trialScopeSHA256(getter, trialPath); throw Error("must reject") } catch (error: any) { expect(error).toBeInstanceOf(s.TrialScopeError); expect(error.code).toBe("TRIAL_SCOPE"); expect(error.message).not.toContain("PRIVATE_CANARY") }; expect(touched).toBe(0)
  const proxy = new Proxy(manifest(), { get() { touched++; throw Error("PRIVATE_CANARY") } }); expect(() => s.trialScopeSHA256(proxy, trialPath)).toThrow(s.TrialScopeError); expect(touched).toBe(0)
})
