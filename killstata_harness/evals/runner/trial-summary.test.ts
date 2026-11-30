import { expect, test } from "bun:test"
import * as control from "./controlled-trial"

function fixture() {
  const schedule = ["affected", "sentinel"].flatMap(caseId => Array.from({ length: caseId === "affected" ? 3 : 1 }, (_, i) => ["none", "retrieved", "static"].map(role => ({ caseId, rep: i + 1, role }))).flat())
  const trial: any = { purpose: "repeated_comparison", schedule, split: [{ caseId: "affected", use: "affected" }, { caseId: "sentinel", use: "sentinel" }], criteria: { minSavedTokens: 20 } }
  const rows = schedule.map(s => ({ case: s.caseId, rep: s.rep, role: s.role, manifestSha256: "frozen-manifest", tokens: s.role === "static" ? 200 : s.role === "retrieved" ? 150 + s.rep * 10 : 250, failure: null }))
  const strict = rows.map(row => ({ ...row, completeSuccess: true }))
  return { trial, rows, strict }
}

test("paired costs retain every planned observation and use per-case median", () => {
  expect(typeof (control as any).summarizeControlledTrial).toBe("function")
  const f = fixture(), result = (control as any).summarizeControlledTrial(f.trial, "frozen-manifest", f.rows, f.strict)
  expect(result.status).toBe("small_sample_improvement")
  expect(result.observations).toHaveLength(12)
  expect(result.cases[0]).toMatchObject({ caseId: "affected", medianSavedTokens: 30, savedRange: [20, 40] })
  expect(result.cases[0].pairs.map((p: any) => p.savedTokens)).toEqual([40, 30, 20])
})

test("candidate comparisons pair the exact baseline and candidate roles", () => {
  const { trial, rows, strict } = fixture()
  const role = (value: string) => value === "static" ? "baseline" : "candidate"
  trial.kind = "candidate_comparison"
  trial.schedule = trial.schedule.filter((row: any) => row.role !== "none").map((row: any) => ({ ...row, role: role(row.role) }))
  const pair = (list: typeof rows) => list.filter(row => row.role !== "none").map(row => ({ ...row, role: role(row.role) }))
  const result = control.summarizeControlledTrial(trial, "frozen-manifest", pair(rows), pair(strict))
  expect(result.status).toBe("small_sample_improvement")
  expect(result.cases[0]?.pairs.map(value => value.savedTokens)).toEqual([40, 30, 20])
})

test("missing, duplicate, unknown and sentinel failure never become improvement", () => {
  expect(typeof (control as any).summarizeControlledTrial).toBe("function")
  for (const mode of ["missing", "duplicate", "unknown", "failed-known-usage", "sentinel", "wrong-manifest", "screening"] as const) {
    const f = fixture()
    if (mode === "missing") f.rows.pop()
    if (mode === "duplicate") f.rows.push(f.rows[0]!)
    if (mode === "unknown") (f.rows[1] as any).tokens = null
    if (mode === "failed-known-usage") (f.rows[1] as any).failure = "runner_error"
    if (mode === "sentinel") f.strict.at(-1)!.completeSuccess = false
    if (mode === "wrong-manifest") f.strict[0]!.manifestSha256 = "different"
    if (mode === "screening") f.trial.purpose = "screening"
    const result = (control as any).summarizeControlledTrial(f.trial, "frozen-manifest", f.rows, f.strict)
    expect(result.status).toBe(mode === "screening" ? "screening_only" : "insufficient_evidence")
    if (mode === "failed-known-usage") expect(result.observations[1]).toMatchObject({ actualTokens: 160, failure: "runner_error", complete: false })
  }
})
