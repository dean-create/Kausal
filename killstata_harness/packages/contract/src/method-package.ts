/** 本地方法是数据与代码资源，不覆盖内置tools/skills，不授执行权限。 */
export type MethodScalar = string | number | boolean
export type MethodParameter = {
  type: "number" | "integer" | "string" | "boolean" | "column"
  required: boolean; default: MethodScalar | null; enum: MethodScalar[] | null
  minimum: number | null; maximum: number | null
}
export type MethodPackageDraft = {
  schema: "killstata_method_draft"; version: 1
  name: string; description: string; tags: string[]
  inputContract: { description: string; requiredColumns: string[]; uniqueKeys: string[][] }
  parameters: Record<string, MethodParameter>
  entrypoint: string
  resultAdapter: { kind: "json" | "killstata_result_v2"; path: string | null }
  dependencies: Record<string, string>
  syntheticExample: string; selfCheck: string
  validatorRef: { id: string; version: string } | null
  applicability: string; limitations: string[]
  files: { path: string; sha256: string; bytes: number }[]
}
export type MethodDraftRequest = { draftPath: string; expectedDraftSHA256: string }
export type MethodDraftCandidate = { path: string; sha256: string; bytes: number }
export type MethodDraftPreview = { draft: MethodPackageDraft; contentHash: string; files: number; bytes: number }
export type MethodPackageSaveRequest = MethodDraftRequest & { packageId: string | null; expectedRevision: number; expectedContentHash: string | null }
export type MethodPackageVersion = {
  schema: "killstata_method_package"; version: 1; packageId: string; revision: number
  contentHash: string; createdAt: number; draft: MethodPackageDraft
}
/** 资格是后端独立事实；不得从包内导入passed/enabled。 */
export type MethodPackageQualification = {
  candidate: true
  selfCheck: "not_run" | "passed" | "failed" | "stale" | "unavailable"
  independent: "unverified" | "passed" | "failed" | "stale" | "unavailable"
}
export type MethodPackageSummary = {
  packageId: string; revision: number; contentHash: string; name: string; description: string; tags: string[]
  qualification: MethodPackageQualification
}
export type MethodScaffoldRequest = {
  deliveryId: string
  includeCleaning?: boolean
  includeMultiColumnSpecs?: boolean
}
export type MethodDraftScaffoldResult = {
  schema: "killstata_method_draft_scaffold"
  version: 1
  workspaceId: string
  deliveryId: string
  draftPath: string
  sha256: string
  bytes: number
  draft: MethodPackageDraft
  grantsExecution: false
  cleaningWorkflow?: {
    steps: { kind: string; reason?: string; details?: string }[]
    merges: { left: string; right: string; on: string[]; relationship: string; how: string }[]
    sourceOperations: string[]
  }
  multiColumnSpecs?: {
    columns: { path: string; label: string | null; dependent: string | null; terms: string[]; fixedEffects: string[]; clusterBy: string[] }[]
  }
}
export type MethodPackageSelection = {
  schema: "killstata_method_selection"; version: 1; workspaceId: string; revision: number; updatedAt: number | null
  packages: { packageId: string; contentHash: string }[]
  parameterOverrides?: Record<string, MethodScalar>
  grantsExecution?: false
}
export type MethodPackageSelectionRequest = {
  expectedRevision: number
  packages: MethodPackageSelection["packages"]
  parameterOverrides?: Record<string, MethodScalar>
}
export type MethodMaterialization = {
  schema: "killstata_method_materialization"; version: 1
  workspaceId: string; packageId: string; contentHash: string; selectionRevision: number
  directory: string; manifest: string; entrypoint: string
  files: MethodPackageDraft["files"]; qualification: MethodPackageQualification
  grantsExecution: false
}
export type ResearchMethodsRequest =
  | { action: "search"; query: string; tags: string[] }
  | { action: "read" | "materialize"; packageId: string; contentHash: string; selectionRevision: number }
export type ResearchMethodsSearch = {
  kind: "method_package_data"; action: "search"; workspaceId: string; selectionRevision: number
  matches: (MethodPackageSummary & { reason: string })[]
  parameterOverrides?: Record<string, MethodScalar>
}
export type ResearchMethodsRead = {
  kind: "method_package_data"; action: "read"; workspaceId: string; selectionRevision: number
  record: MethodPackageVersion; qualification: MethodPackageQualification; readme: string | null; readmeTruncated: boolean
  grantsExecution: false
  parameterOverrides?: Record<string, MethodScalar>
}

/** 包内脚本检查记录；通过只代表绑定的脚本正常结束，不是独立核验。 */
export type MethodCheckRequest = { kind: "self_check" | "independent" }
export type MethodIndependentSuite = {
  id: "ar-f-synthetic"; version: "1"
  cases: { id: "bounded" | "two_rays" | "all_real"; status: "matched" | "mismatched" }[]
}
export type MethodCheckRecord = {
  schema: "killstata_method_check"; version: 1; checkId: string; workspaceId: string
  packageId: string; contentHash: string
  outcome: "passed" | "failed" | "cancelled" | "timed_out" | "unavailable"
  exitCode: number | null; startedAt: number; completedAt: number; checkerSHA256: string
  environment: { fingerprint: string; pythonVersion: string; dependencies: { name: string; declared: string; actual: string | null }[] } | null
} & (
  | { kind: "self_check"; reasonCode: "script_completed" | "script_failed" | MethodCheckUnavailableReason; suite?: never }
  | { kind: "independent"; reasonCode: "comparison_matched" | "comparison_mismatched" | MethodCheckUnavailableReason; suite: MethodIndependentSuite }
)
type MethodCheckUnavailableReason = "cancelled" | "timed_out" | "dependencies_unavailable" | "source_changed" | "execution_unavailable" | "cleanup_unconfirmed"
export type MethodChecksResponse = {
  schema: "killstata_method_checks_response"; version: 1
  workspaceId: string; packageId: string; contentHash: string
  qualification: MethodPackageQualification; records: MethodCheckRecord[]; independentAvailable?: boolean
}

/** 用户主动分享的资源数据；不携带启用、研究身份或核验资格。 */
export type SharedMethodBundle = {
  schema: "killstata_shared_method"; version: 1
  draft: MethodPackageDraft
  files: { path: string; content: string }[]
}
export type MethodPackageSharePreview = {
  schema: "killstata_method_share_preview"; version: 1
  workspaceId: string; packageId: string; contentHash: string
  filename: string; sha256: string; bytes: number; bundle: SharedMethodBundle
}
export type MethodPackageShareRequest = { expectedSHA256: string }
