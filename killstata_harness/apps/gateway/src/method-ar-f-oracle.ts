// 确定性合成对照只在 Gateway 计算。候选只收到固定 ABI 的矩阵。
import { createHash } from "node:crypto"
import type { ArFInterval, ArFResult } from "../../../packages/contract/src/arci"
import { arFComparisonImplementation } from "./arci-comparison"

export const AR_F_QUALIFIER = Object.freeze({ id: "ar-f-synthetic", version: "1" } as const)
export const AR_F_CASE_IDS = ["bounded", "two_rays", "all_real"] as const
const ROLES = Object.freeze({ dependent: "y", endogenous: "x", instrument: "z", control: "w" })
export const AR_F_PARAMETERS = Object.freeze({ ...ROLES, alpha: .05, intercept: true, homoskedastic: true, missing: "error" })
// Quantile F(1,13) at 0.95. The design has 16 observations and three regressors including the intercept.
const CRITICAL = 4.667192731826848, N = 16, DF = N - 3
type CaseId = typeof AR_F_CASE_IDS[number]
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")

function design(seed: string, id: CaseId) {
  if (!/^[a-f0-9]{64}$/.test(seed) || !AR_F_CASE_IDS.includes(id)) throw Error("invalid synthetic case")
  const bytes = Buffer.from(hash(`${AR_F_QUALIFIER.version}:${id}:${seed}`), "hex")
  const choose = (i: number, n: number) => bytes[i]! % n
  const a = id === "bounded" ? 3 + choose(0, 3) : 1
  const b = (id === "bounded" ? 1 : 3) + choose(1, 2)
  const c = id === "bounded" ? (choose(2, 5) - 2) / 4 : id === "two_rays" ? (2 + choose(2, 3)) * (choose(3, 2) ? 1 : -1) : 0
  const g = (id === "bounded" ? 2 : 1) + choose(4, 2)
  const beta = (choose(5, 25) - 12) / 4
  const rows: number[][] = []
  for (let i = 0; i < N; i++) {
    const w = i & 1 ? 1 : -1, z = i & 2 ? 1 : -1, u = i & 4 ? 1 : -1, v = i & 8 ? 1 : -1
    const x = a * z + b * u + (choose(6, 5) - 2) * w + choose(7, 5)
    const y = beta * x + c * z + g * v + (choose(8, 5) - 2) * w - choose(9, 5)
    const instrument = z + (2 + choose(26, 3)) * w + choose(27, 7)
    rows.push([y, x, instrument, w])
  }
  for (let i = rows.length - 1; i > 0; i--) {
    const j = choose(10 + i, i + 1)
    ;[rows[i], rows[j]] = [rows[j]!, rows[i]!]
  }
  return { a, b, c, g, beta, rows }
}
function cell(value: number): [string, string, string] {
  const buffer = Buffer.alloc(8)
  buffer.writeDoubleBE(value)
  return ["float64", "finite", buffer.toString("hex")]
}
export function arFQualificationCase(seed: string, id: CaseId) {
  const { rows } = design(seed, id)
  const frame = { schema: "killstata_candidate_frame", version: 1, rows: N, roles: ROLES,
    columns: Object.values(ROLES).map((name, i) => ({ name, dtype: "float64", values: rows.map(row => cell(row[i]!)) })) }
  const raw = Buffer.from(JSON.stringify(frame) + "\n")
  return { rows, frame, raw, sha256: hash(raw) }
}
export function arFQualificationReference(seed: string, id: CaseId): ArFResult {
  const { a, b, c, g, beta } = design(seed, id)
  // With orthogonal centered z,u,v,w, F at beta+d is DF*(c-a*d)^2/(b^2*d^2+g^2).
  const A = DF * a * a - CRITICAL * b * b, B = -2 * DF * a * c, C = DF * c * c - CRITICAL * g * g
  const D = B * B - 4 * A * C
  const interval = (lower: number | null, upper: number | null): ArFInterval => ({ lower, upper, lowerClosed: lower !== null, upperClosed: upper !== null })
  let intervals: ArFInterval[]
  if (A < 0 && D < 0) intervals = [interval(null, null)]
  else {
    if (A === 0 || D <= 0) throw Error("unexpected synthetic topology")
    const x = beta + (-B - Math.sqrt(D)) / (2 * A), y = beta + (-B + Math.sqrt(D)) / (2 * A)
    intervals = A > 0 ? [interval(x, y)] : [interval(null, y), interval(x, null)]
  }
  return { schema: "killstata_ar_f_result", version: 1, nobs: N, alpha: .05, dfn: 1, dfd: DF, confidenceSet: { intervals } }
}

/** 规则和实现随资格固定。Bun 打包后的函数变化也会令旧资格失效。 */
export function arFOracleImplementationSHA256() {
  return hash(JSON.stringify([AR_F_QUALIFIER, AR_F_CASE_IDS, AR_F_PARAMETERS, N, DF, CRITICAL, hash.toString(),
    design.toString(), cell.toString(), arFQualificationCase.toString(), arFQualificationReference.toString(), arFComparisonImplementation()]))
}
export function supportsArFQualification(ref: { id: string; version: string } | null) {
  return ref?.id === AR_F_QUALIFIER.id && ref.version === AR_F_QUALIFIER.version
}
