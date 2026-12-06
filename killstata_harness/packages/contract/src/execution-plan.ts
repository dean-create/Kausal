// 同一主规格卡展示的有限可执行数据计划；参数和摘要本身不是批准凭证。
export type ExecutionScalar = string | number | boolean | { type: "integer"; value: string } | { type: "date"; value: string }
export type ExecutionPredicate =
  | { column: string; op: "eq" | "ne" | "lt" | "le" | "gt" | "ge"; value: ExecutionScalar }
  | { column: string; op: "in" | "not_in"; values: ExecutionScalar[] }
  | { column: string; op: "is_missing" | "not_missing" }
export type ExecutionStep =
  | { kind: "merge"; left: string; right: string; output: string; leftOn: string[]; rightOn: string[]; relationship: "one_to_one" | "many_to_one" | "one_to_many" | "many_to_many"; how: "inner" | "left" | "right" | "outer"; suffixes: [string, string] }
  | { kind: "filter"; input: string; output: string; predicates: ExecutionPredicate[]; match: "all" | "any"; missing: "exclude" | "include" }
  | { kind: "winsor"; input: string; output: string; columns: string[]; lower: number; upper: number; by: string[]; interpolation: "linear"; missing: "preserve" }
  | { kind: "unit"; input: string; output: string; column: string; factor: number; from: string; to: string }
  | { kind: "coerce_numeric"; input: string; output: string; columns: string[]; on_error: "null" | "raise"; strip_commas: boolean }
  | { kind: "pad_code"; input: string; output: string; columns: string[]; width: number; fillchar: string; side: "left" | "right" }
  | { kind: "deduplicate"; input: string; output: string; subset: string[]; keep: "first" | "last" | "none"; missing: "drop" | "preserve" | "group"; order_by: { column: string; ascending: boolean }[] }
  | { kind: "dropna"; input: string; output: string; subset: string[]; how: "any" | "all" }
/** 仅选择确切候选代码；实际执行仍须同一主规格确认，不认证内部样本。 */
export type ExecutionCodeRef =
  | { kind: "method_package"; packageId: string; contentHash: string; selectionRevision: number }
  | { kind: "workspace_python"; path: string; sha256: string; bytes: number }
/** 规范化全部生效参数后，与原主规格在同一卡确认；不从自由文字猜推断口径。 */
export type ExecutionPlan = {
  version: 1
  reads: { name: string; inputName: string }[]
  steps: ExecutionStep[]
  data: string
  model: FeolsExecutionModel | ArFExecutionModel
  codeRef?: ExecutionCodeRef
  acknowledgeSampleLoss?: boolean
}

export const FEOLS_ENGINE_FAMILY = "pyfixest.feols" as const
export type FeolsEngineId = typeof FEOLS_ENGINE_FAMILY | `pyfixest.feols@${number}.${number}.${number}`

const FEOLS_ENGINE_VERSION_RE = /^pyfixest\.feols@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const PACKAGE_VERSION_RE = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))*$/

export function isMinPackageVersion(value: unknown, min: readonly [number, ...number[]]): boolean {
  if (typeof value !== "string") return false
  const match = PACKAGE_VERSION_RE.exec(value)
  if (!match) return false
  const parts = value.split(".").map(Number)
  const len = Math.max(parts.length, min.length)
  for (let i = 0; i < len; i++) {
    const a = parts[i] ?? 0
    const b = min[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

export function isSupportedFeolsEngine(value: unknown): value is FeolsEngineId {
  if (value === FEOLS_ENGINE_FAMILY) return true
  if (typeof value !== "string") return false
  const match = FEOLS_ENGINE_VERSION_RE.exec(value)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major === 0 && minor >= 60 && minor <= 70 && patch >= 0
}

export type FeolsExecutionModel = {
    engine: FeolsEngineId
    intercept: boolean
    weights: { column: string; type: "aweights" | "fweights" } | null
    vcov: "iid" | "hetero" | "HC1" | "HC2" | "HC3" | "CRV1" | "CRV3"
    ssc: { k_adj: boolean; k_fixef: "none" | "full" | "nonnested"; G_adj: boolean; G_df: "min" | "conventional" }
    fixef_rm: "singleton" | "none"
    collin_tol: number
  }
export type ArFExecutionModel = {
  engine: "killstata.ar_f@1"
  intercept: true
  alpha: 0.05
  instrument: string
  missing: "error"
}

/** Gateway 绑定的确认上下文；公开摘要本身不授执行权限，固定输入仍须核私有 prepared。 */
export type ExecutionBinding = {
  preparedRunId: string
  productDigest: string
  contextDigest: string
  baseInstructionsSHA256: string
  developerInstructionsSHA256: string
  conventionsSHA256: string
}
