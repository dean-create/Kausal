import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
async function api() { const file = path.resolve(import.meta.dir, "../src/verification-report.ts"); expect(existsSync(file), "strict verification report reader is missing").toBe(true); return import(file) }
function fixture() {
  const expected = { verificationId: randomUUID(), workspaceId: randomUUID(), threadId: randomUUID(), runId: randomUUID(), resultSHA256: "a".repeat(64), specSHA256: "b".repeat(64), verifierSHA256: "c".repeat(64), oracleSHA256: "d".repeat(64) }
  const { verifierSHA256, oracleSHA256, ...scope } = expected
  const report: any = { schema: "killstata_verification", version: 1, ...scope,
    sampleProof: { physicalCount: 48, statisticalNobs: 48, orderedHash: "e".repeat(64), setHash: "f".repeat(64), matrixHash: "1".repeat(64) },
    verifier: { name: "statsmodels_explicit_design", version: 1, codeSHA256: verifierSHA256, libraries: { statsmodels: "0.15.0", numpy: "2.4.0", pandas: "3.0.0", scipy: "1.17.0" } },
    oracle: { id: "builtin-ols-fe-v1", version: 1, sha256: oracleSHA256 },
    items: [{ name: 'coefficient:"x"', scope: "coefficient", applicable: true, status: "matched", expected: 2.5, observed: 2.5, error: { absolute: 0, relative: 0 }, tolerance: { atol: 1e-10, rtol: 1e-8 }, reason: null }],
    diagnostics: [{ modelId: expected.runId, runId: expected.runId, sampleSetHash: "f".repeat(64), name: "fe_rank", statistic: 1, df: null, p: null, applicable: true, status: "matched", reason: null, details: { rankD: 13, rankDX: 14, numericTerms: 1, condition: 1, threshold: 1e-12 } }], executionOutcome: "completed" }
  return { expected, report }
}
const raw = (value: unknown) => Buffer.from(JSON.stringify(value))
test("verification reader preserves original report bytes and accepts explicit unknown/noncomparable without inventing scientific pass", async () => {
  const { parseVerificationReport } = await api(), f = fixture(), bytes = raw(f.report)
  expect(parseVerificationReport(bytes, f.expected)).toEqual(f.report); expect(bytes).toEqual(raw(f.report))
  f.report.items[0] = { ...f.report.items[0], status: "not_comparable", tolerance: null, reason: "FE SSC口径不同" }
  expect(parseVerificationReport(raw(f.report), f.expected).items[0].status).toBe("not_comparable")
})
test("verification reader refuses wrong scope/code/oracle and extra pass or caller tolerance", async () => {
  const { parseVerificationReport } = await api(), f = fixture()
  for (const change of [{ threadId: randomUUID() }, { resultSHA256: "f".repeat(64) }, { verifier: { ...f.report.verifier, codeSHA256: "f".repeat(64) } }, { oracle: { ...f.report.oracle, sha256: "f".repeat(64) } }]) expect(() => parseVerificationReport(raw({ ...f.report, ...change }), f.expected)).toThrow()
  for (const report of [{ ...f.report, scientificallyPassed: true }, { ...f.report, items: [{ ...f.report.items[0], tolerance: { atol: 1e9, rtol: 1 } }] }, { ...f.report, items: [{ ...f.report.items[0], applicable: false }] }, { ...f.report, diagnostics: [{ ...f.report.diagnostics[0], sampleSetHash: "0".repeat(64) }] }]) expect(() => parseVerificationReport(raw(report), f.expected)).toThrow()
})
test("verification reader rejects duplicate keys, malformed encoding, nonfinite values and oversized bytes", async () => {
  const { parseVerificationReport } = await api(), f = fixture(), valid = JSON.stringify(f.report)
  for (const bytes of [Buffer.from(valid.replace('"version":1', '"version":1,"version":1')), Buffer.from(valid.replace('"expected":2.5','"expected":1e999')), Buffer.from([255]), Buffer.alloc(2*1024*1024+1), Buffer.from("{")]) expect(() => parseVerificationReport(bytes, f.expected)).toThrow()
})
test("verification reader validates closed ORACLE_POLICIES and rejects cross-oracle substitution or caller tolerance", async () => {
  const { ORACLE_POLICIES, parseVerificationReport } = await api()
  for (const [oracleId, policy] of Object.entries(ORACLE_POLICIES) as [any, any][]) {
    const f = fixture()
    f.expected.oracleSHA256 = policy.sha256
    f.report.verifier.name = policy.verifierName
    f.report.verifier.version = policy.verifierVersion
    f.report.oracle = { id: policy.id, version: policy.version, sha256: policy.sha256 }
    f.report.items[0].tolerance = { atol: policy.atol, rtol: policy.rtol }
    expect(parseVerificationReport(raw(f.report), f.expected, { oracleId })).toEqual(f.report)
    expect(() => parseVerificationReport(raw({ ...f.report, oracle: { ...f.report.oracle, sha256: "0".repeat(64) } }), f.expected, { oracleId })).toThrow()
    expect(() => parseVerificationReport(raw({ ...f.report, items: [{ ...f.report.items[0], tolerance: { atol: 1e9, rtol: 1 } }] }), f.expected, { oracleId })).toThrow()
  }
  const f = fixture()
  f.expected.oracleSHA256 = ORACLE_POLICIES["builtin-did2s-v1"].sha256
  expect(() => parseVerificationReport(raw(f.report), f.expected, { oracleId: "builtin-did2s-v1" })).toThrow()
  expect(() => parseVerificationReport(raw(f.report), f.expected, { oracleId: "unknown-oracle" as any })).toThrow()
})
