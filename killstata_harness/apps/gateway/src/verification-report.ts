// 同一报告bytes的传输校验；数值自述、通过状态或哈希本身不授科研认证。
import type { VerificationReport } from "../../../packages/contract/src/verification"
export type VerificationReportScope = { verificationId: string; workspaceId: string; threadId: string; runId: string; resultSHA256: string; specSHA256: string; verifierSHA256: string; oracleSHA256: string }
export type RuntimeOracleId =
  | "builtin-ols-fe-v1"
  | "builtin-did-static-v1"
  | "builtin-did2s-v1"
  | "builtin-iv-2sls-v1"
  | "builtin-rdd-sharp-v1"
  | "builtin-psm-matching-v1"
  | "builtin-free-ols-v1"
export type OraclePolicy = { id: RuntimeOracleId; version: 1; sha256: string; verifierName: string; verifierVersion: 1; atol: number; rtol: number }
export const ORACLE_POLICIES: Readonly<Record<RuntimeOracleId, Readonly<OraclePolicy>>> = Object.freeze({
  "builtin-ols-fe-v1": Object.freeze({ id: "builtin-ols-fe-v1", version: 1, sha256: "c7ba5ee7a51255b5ee85951b16e810ff33c510783428743a515d5f6e50c38698", verifierName: "statsmodels_explicit_design", verifierVersion: 1, atol: 1e-10, rtol: 1e-8 }),
  "builtin-did-static-v1": Object.freeze({ id: "builtin-did-static-v1", version: 1, sha256: "a43e8f77328e765728369b722b8886b5e32ad78456425e7b3232ba13d55109b3", verifierName: "numpy_scipy_oracle", verifierVersion: 1, atol: 1e-10, rtol: 1e-8 }),
  "builtin-did2s-v1": Object.freeze({ id: "builtin-did2s-v1", version: 1, sha256: "b84c10c2addad3a06fae998f456f7fab2710d46513d07536493897dbbc5e0c49", verifierName: "numpy_scipy_oracle", verifierVersion: 1, atol: 1e-7, rtol: 1e-5 }),
  "builtin-iv-2sls-v1": Object.freeze({ id: "builtin-iv-2sls-v1", version: 1, sha256: "7a28f4b94d0dcca8c3f90908d0686ad18d70613014508623d71c34732f654af9", verifierName: "statsmodels_numpy_oracle", verifierVersion: 1, atol: 1e-7, rtol: 1e-5 }),
  "builtin-rdd-sharp-v1": Object.freeze({ id: "builtin-rdd-sharp-v1", version: 1, sha256: "5d114bb89b6dfabacc9112efa4bc5ffcbfb4d8ba479c6902814afa381997d5e1", verifierName: "statsmodels_scipy_oracle", verifierVersion: 1, atol: 1e-4, rtol: 1e-3 }),
  "builtin-psm-matching-v1": Object.freeze({ id: "builtin-psm-matching-v1", version: 1, sha256: "f843c71e65a4ca6aacb111722fa6e06570598f2c024452f92375998d54e4e4b7", verifierName: "scipy_numpy_oracle", verifierVersion: 1, atol: 1e-6, rtol: 1e-5 }),
  "builtin-free-ols-v1": Object.freeze({ id: "builtin-free-ols-v1", version: 1, sha256: "2c232c0aa3264ae712d9d9773f9f1ea29b937f00ceb49856bfee885695db0e44", verifierName: "numpy_scipy_oracle", verifierVersion: 1, atol: 1e-10, rtol: 1e-8 }),
})
export class VerificationReportError extends Error {
  constructor(readonly code: "verification_report_invalid" | "verification_report_changed" | "verification_report_limit") {
    super(({ verification_report_invalid: "独立核验报告格式或口径无效，未发布。", verification_report_changed: "独立核验报告来源或版本已变化，未发布。", verification_report_limit: "独立核验报告超过读取限制，未发布。" })[code])
  }
}
const MAX = 2 * 1024 * 1024, SHA = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const statuses = ["matched", "different", "not_comparable", "not_applicable", "unknown"]
const object = (v: any) => v !== null && typeof v === "object" && !Array.isArray(v)
function need(value: unknown, code: VerificationReportError["code"] = "verification_report_invalid"): asserts value { if (!value) throw new VerificationReportError(code) }
function fields(v: any, keys: string) { const names = keys.split(" "); need(object(v) && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k))); return v as Record<string, any> }
const finite = (v: any) => typeof v === "number" && Number.isFinite(v)
const count = (v: any) => Number.isSafeInteger(v) && v >= 0
const text = (v: any, max = 2048) => typeof v === "string" && !!v.trim() && !v.includes("\0") && Buffer.byteLength(v) <= max && Buffer.from(v).toString("utf8") === v
const nullableNumber = (v: any) => v === null || finite(v)
const scalar = (v: any) => v === null || typeof v === "boolean" || finite(v) || typeof v === "string" && text(v)
function json(raw: Buffer): any {
  let source: string, value: any
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(raw); value = JSON.parse(source) } catch { throw new VerificationReportError("verification_report_invalid") }
  const stack: (Set<string> | null)[] = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '"') {
      const start = i; for (i++; source[i] !== '"'; i++) if (source[i] === "\\") i++
      let next = i + 1; while (next < source.length && /\s/.test(source[next]!)) next++
      if (source[next] === ":") { const keys = stack.at(-1), key = JSON.parse(source.slice(start, i + 1)); need(keys && !keys.has(key)); keys.add(key) }
    } else if (c === "{" || c === "[") { stack.push(c === "{" ? new Set() : null); need(stack.length <= 64) }
    else if (c === "}" || c === "]") stack.pop()
  }
  return value
}
function state(v: Record<string, any>) {
  need(statuses.includes(v.status) && (v.applicable === null || typeof v.applicable === "boolean"))
  need(v.reason === null || text(v.reason))
  if (["matched", "different"].includes(v.status)) need(v.applicable === true)
  if (v.status === "not_applicable") need(v.applicable !== true)
  if (["not_comparable", "not_applicable", "unknown"].includes(v.status)) need(text(v.reason))
}
export function parseVerificationReport(raw: Buffer, expected: VerificationReportScope, options?: { oracleId?: RuntimeOracleId }): VerificationReport {
  const oracleId = options?.oracleId ?? "builtin-ols-fe-v1"
  const policy = Object.hasOwn(ORACLE_POLICIES, oracleId) ? ORACLE_POLICIES[oracleId] : undefined
  need(policy)
  need(Buffer.isBuffer(raw)); need(raw.length <= MAX, "verification_report_limit")
  const doc = fields(json(raw), "schema version verificationId workspaceId threadId runId resultSHA256 specSHA256 sampleProof verifier oracle items diagnostics executionOutcome")
  need(doc.schema === "killstata_verification" && doc.version === 1)
  for (const key of ["verificationId", "workspaceId", "threadId", "runId"] as const) need(UUID.test(doc[key]) && doc[key] === expected[key], "verification_report_changed")
  for (const key of ["resultSHA256", "specSHA256"] as const) need(SHA.test(doc[key]) && doc[key] === expected[key], "verification_report_changed")
  const verifier = fields(doc.verifier, "name version codeSHA256 libraries"), oracle = fields(doc.oracle, "id version sha256")
  need(verifier.name === policy.verifierName && verifier.version === policy.verifierVersion && oracle.id === policy.id && oracle.version === policy.version)
  if (options?.oracleId !== undefined) need(expected.oracleSHA256 === policy.sha256, "verification_report_changed")
  need(SHA.test(verifier.codeSHA256) && verifier.codeSHA256 === expected.verifierSHA256 && SHA.test(oracle.sha256) && oracle.sha256 === expected.oracleSHA256, "verification_report_changed")
  const libraries = fields(verifier.libraries, "statsmodels numpy pandas scipy"); need(Object.values(libraries).every(v => text(v, 128)))
  let proof: Record<string, any> | null = null
  if (doc.sampleProof !== null) {
    proof = fields(doc.sampleProof, "physicalCount statisticalNobs orderedHash setHash matrixHash")
    need(count(proof.physicalCount) && proof.physicalCount > 0 && count(proof.statisticalNobs) && proof.statisticalNobs === proof.physicalCount)
    need([proof.orderedHash, proof.setHash, proof.matrixHash].every(v => typeof v === "string" && SHA.test(v)))
  }
  need(Array.isArray(doc.items) && doc.items.length <= 16384 && Array.isArray(doc.diagnostics) && doc.diagnostics.length <= 64)
  for (const rawItem of doc.items) {
    const item = fields(rawItem, "name scope applicable status expected observed error tolerance reason")
    need(text(item.name) && ["identity", "coefficient", "inference", "rank", "invariant"].includes(item.scope)); state(item)
    need(scalar(item.expected) && scalar(item.observed))
    if (item.error !== null) { const e = fields(item.error, "absolute relative"); need(Object.values(e).every(v => v === null || finite(v) && v >= 0)) }
    if (item.tolerance !== null) { const t = fields(item.tolerance, "atol rtol"); need(t.atol === policy.atol && t.rtol === policy.rtol) }
  }
  for (const rawDiagnostic of doc.diagnostics) {
    const d = fields(rawDiagnostic, "modelId runId sampleSetHash name statistic df p applicable status reason details")
    need(text(d.modelId) && text(d.name) && d.runId === expected.runId && proof && d.sampleSetHash === proof.setHash); state(d)
    need([d.statistic, d.df, d.p].every(nullableNumber) && (d.df === null || d.df >= 0) && (d.p === null || d.p >= 0 && d.p <= 1))
    const detail = fields(d.details, "rankD rankDX numericTerms condition threshold")
    need([detail.rankD, detail.rankDX].every(v => v === null || count(v)) && count(detail.numericTerms))
    need([detail.condition, detail.threshold].every(v => v === null || finite(v) && v >= 0))
  }
  need(["completed", "failed", "timed_out", "cancelled", "resource_limit", "not_applicable"].includes(doc.executionOutcome))
  if (doc.executionOutcome === "completed") need(proof)
  return doc as VerificationReport
}
