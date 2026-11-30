import { beforeAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { readCompletedManagedRun } from "../src/managed-run"
import { actualCalls, policyDirectory, policyManagedFixture, type PolicyManagedFixture } from "./fixtures/policy-v2"
import type { ManagedDeliveryEvidence } from "../../../packages/contract/src"
import * as api from "../src/managed-delivery"

let f: PolicyManagedFixture, completed: PolicyManagedFixture["completed"], receipt: NonNullable<ReturnType<typeof readCompletedManagedRun>>, main: string, frozen: string, original: Buffer, pythonCalls = 0
beforeAll(async () => {
  const before = actualCalls.python
  f = await policyManagedFixture(); completed = f.completed; pythonCalls = actualCalls.python - before
  receipt = readCompletedManagedRun(f.w, completed.runId)!; main = completed.result.path; original = fs.readFileSync(path.join(f.w.outputs, main))
  frozen = policyDirectory("managed-review"); fs.mkdirSync(path.dirname(path.join(frozen, main)), { recursive: true }); fs.writeFileSync(path.join(frozen, main), original)
  expect(receipt.version).toBe(2); expect(api.assessManagedDelivery(f.w, frozen, f.threadId, [main]).checks.every(c => c.status === "matched")).toBe(true)
  console.log(JSON.stringify({ test: "managed-delivery", actualPythonCalls: pythonCalls, reusedFixture: !!process.env.KILLSTATA_POLICY_MANAGED_FIXTURE }))
}, 60_000)
const assess = (files = [main], selection?: { runId?: string; mainResult?: string }, threadId?: string) => api.assessManagedDelivery(f.w, frozen, threadId ?? f.threadId, files, selection)
const allMatched = (value: ManagedDeliveryEvidence) => value.checks.length > 0 && value.checks.every(c => c.status === "matched")
function changed(edit: (record: any) => void) { const value = JSON.parse(original.toString()); edit(value); fs.writeFileSync(path.join(frozen, main), JSON.stringify(value)); return value }

test("唯一实际私有完成run匹配完整13controls及fweights物理/统计N，核对不改旧bytes", () => {
  const value = assess(); expect(allMatched(value)).toBe(true); expect(value.runId).toBe(completed.runId); expect(value.mainResult).toBe(main)
  expect(receipt.version).toBe(2); expect(receipt.spec.controls).toHaveLength(13); expect(receipt.observations.fit.physical_count).toBe(63); expect(receipt.observations.fit.statistical_nobs).toBe(126)
  expect(JSON.parse(original.toString()).analysis_sample.count).toBeNull(); expect(fs.readFileSync(path.join(frozen, main))).toEqual(original)
  expect(pythonCalls).toBeLessThanOrEqual(2); expect(api.hasManagedEstimationResults(frozen, [main])).toBe(true)
  const renamed = "renamed-result.txt"; fs.writeFileSync(path.join(frozen, renamed), original)
  expect(api.hasManagedEstimationResults(frozen, [renamed])).toBe(true); expect(allMatched(assess([renamed]))).toBe(true)
})

test("13th control漏失、空FE、匿名cluster、同N换行和数学量改写逐项错配", () => {
  expect(allMatched(assess())).toBe(true)
  const mutations: [string, (record: any) => void][] = [
    ["result_roles", r => { const roles = JSON.parse(r.spec); roles.controls.pop(); r.spec = JSON.stringify(roles) }],
    ["result_roles", r => { r.fixed_effects = [] }], ["result_roles", r => { r.clusters.variables = [] }],
    ["physical_lineage", r => { r.analysis_sample.set_hash = "0".repeat(64) }], ["physical_lineage", r => { r.sample.index[0] = 63 }], ["coefficient_matrix", r => { r.coefficients.estimate[13] += 1 }],
  ]
  try { for (const [check, mutate] of mutations) { changed(mutate); const value = assess(); expect(allMatched(value)).toBe(false); expect(value.checks.find(c => c.name === check)?.status).toBe("mismatched") } }
  finally { fs.writeFileSync(path.join(frozen, main), original) }
})

test("错thread/current user spec/推断权重SSC处理变化不能借旧批准", () => {
  expect(allMatched(assess())).toBe(true)
  expect(allMatched(assess([main], undefined, randomUUID()))).toBe(false)
  const ledger = path.join(f.w.root, "ledger", f.threadId + ".json"), saved = fs.readFileSync(ledger), rows = JSON.parse(saved.toString())
  try {
    for (const mutate of [(d: any) => { d.id = "0".repeat(16) }, (d: any) => { d.spec.controls.pop() }, (d: any) => { d.spec.execution.model.ssc.k_adj = false }, (d: any) => { d.spec.execution.model.weights.type = "aweights" }, (d: any) => { d.spec.execution.steps[0].how = "inner" }]) {
      const changedRows = structuredClone(rows); mutate(changedRows[0]); fs.writeFileSync(ledger, JSON.stringify(changedRows)); expect(allMatched(assess())).toBe(false)
    }
    const later = structuredClone(rows[0]); later.id = "1".repeat(16); later.at += 1000; later.spec.controls.pop(); fs.writeFileSync(ledger, JSON.stringify([...rows, later]))
    const evidence = assess(); expect(evidence.checks.find(c => c.name === "private_completed_run")?.status).toBe("matched"); expect(evidence.checks.find(c => c.name === "current_user_spec")?.status).toBe("mismatched")
  } finally { fs.writeFileSync(ledger, saved) }
})

test("无private receipt的伪managed/v1、多v2候选和错SHA均unknown或拒绝", () => {
  expect(allMatched(assess())).toBe(true)
  const copy = "other.result.json"; fs.writeFileSync(path.join(frozen, copy), original)
  try {
    expect(allMatched(assess([main, copy]))).toBe(false); expect(assess([main, copy]).mainResult).toBeNull()
    expect(allMatched(assess([main, copy], { mainResult: main }))).toBe(true)
    changed(r => { r.identity.run_id = randomUUID(); r.evidence["/identity"] = { source: "managed_execution", reason: "model claims" } }); expect(allMatched(assess())).toBe(false)
    changed(r => { r.schema_version = 1 }); expect(assess().checks.some(c => c.status === "unknown")).toBe(true)
    fs.writeFileSync(path.join(frozen, main), Buffer.concat([original, Buffer.from(" ")])); expect(assess().checks.find(c => c.name === "frozen_result_bytes")?.status).toBe("mismatched")
  } finally { fs.writeFileSync(path.join(frozen, main), original) }
})

test("live输入/public result/observed后改不抹旧frozen与private事实", () => {
  const files = [path.join(f.w.inputs, "controls.csv"), path.join(f.w.outputs, main), path.join(f.w.outputs, "managed", completed.runId, "run.observed.json")]
  const before = files.map(file => fs.readFileSync(file))
  try { for (const file of files) { fs.chmodSync(file, 0o600); fs.writeFileSync(file, "later live content") }; expect(allMatched(assess())).toBe(true) }
  finally { files.forEach((file, i) => fs.writeFileSync(file, before[i]!)) }
})

test("错误路径/链接/读取期间改写和fake frozen Workspace确实拒绝", () => {
  expect(allMatched(assess())).toBe(true)
  const linked = `linked-${randomUUID()}.json`; fs.symlinkSync(path.join(frozen, main), path.join(frozen, linked))
  expect(allMatched(assess([linked]))).toBe(false); expect(allMatched(assess(["../outside.json"]))).toBe(false)
  expect(allMatched(api.assessManagedDelivery({ ...f.w, outputs: frozen }, frozen, f.threadId, [main]))).toBe(false)
  const read = fs.readSync; let changed = false
  const intercept = spyOn(fs, "readSync").mockImplementation(((fd: any, ...args: any[]) => { const n = (read as any)(fd, ...args); if (n && !changed) { changed = true; fs.writeFileSync(path.join(frozen, main), Buffer.concat([original, Buffer.from(" ")])) }; return n }) as any)
  try { expect(allMatched(assess())).toBe(false) } finally { intercept.mockRestore(); fs.writeFileSync(path.join(frozen, main), original) }
  expect(changed).toBe(true); expect(pythonCalls).toBeLessThanOrEqual(2)
})
