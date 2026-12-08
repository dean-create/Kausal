// 排版派生物引用已选冻结结果；不会授予新的估计或科研认证。
import type { CredibilityDetails, CredibilityTier, Delivery, DeliveryProvenance, ResultSummary } from "./index"

export const REPORT_FILE_NAMES = ["table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "coefficients.svg", "derivation.json"] as const
export const AR_F_REPORT_FILE_NAMES = ["table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "confidence-set.svg", "derivation.json"] as const
export const REPORT_PRESETS = ["default", "ej_zh", "glsj_zh", "aer", "qje", "jpe"] as const
export type ReportPreset = typeof REPORT_PRESETS[number]
export type ReportFileName = typeof REPORT_FILE_NAMES[number] | typeof AR_F_REPORT_FILE_NAMES[number]
export type ReportRole = "main" | "robustness" | "exploratory"
export type ReportOptions = {
  title: string
  interpretation: string
  limitations: string
  precision: number
  uncertainty: "se" | "ci" | "t"
  stars: boolean
  preset?: ReportPreset
}
export type ReportRequest = ReportOptions & { models: { path: string; label: string; role: ReportRole }[] }
export type ReportRecord = {
  schema: "killstata_report"; version: 1; id: string; workspaceId: string; deliveryId: string; threadId: string; createdAt: number
  rendererFingerprint: string; options: ReportOptions
  resultKind?: "arci"
  models: { id: string; path: string; label: string; role: ReportRole; sha256: string; bytes: number }[]
  files: { path: ReportFileName; sha256: string; bytes: number }[]
  notice: string
}

export const EVIDENCE_MATRIX_SECTION_KEYS = ["baseline", "mechanism", "heterogeneity", "robustness", "placebo", "endogeneity"] as const
export type EvidenceMatrixSectionKey = typeof EVIDENCE_MATRIX_SECTION_KEYS[number]

export type EvidenceMatrixEntryInput = {
  deliveryId: string
  modelPath: string
  label: string
  role: ReportRole
}

export type EvidenceMatrixEntry = EvidenceMatrixEntryInput & {
  threadId: string
  deliveryTitle: string
  sha256: string
  bytes: number
  sourcePointer: string
  provenance?: DeliveryProvenance
  verification: Delivery["verification"]
  credibilityTier?: CredibilityTier
  credibilityLabel?: string
  credibilityDetails?: CredibilityDetails
  summary?: ResultSummary
}

export type EvidenceMatrixSection<TEntry = EvidenceMatrixEntry> = {
  key: EvidenceMatrixSectionKey
  title: string
  entries: TEntry[]
}

export type EvidenceMatrix = {
  schema: "killstata_evidence_matrix"
  version: 1
  revision?: number
  workspaceId: string
  title: string
  sections: EvidenceMatrixSection<EvidenceMatrixEntry>[]
  updatedAt: number | null
}

export type EvidenceMatrixPutRequest = {
  title: string
  sections: EvidenceMatrixSection<EvidenceMatrixEntryInput>[]
  expectedRevision?: number
}

export type EvidenceMatrixExportRequest = {
  title?: string
  interpretation?: string
  limitations?: string
  precision?: number
  uncertainty?: "se" | "ci" | "t"
  stars?: boolean
  preset?: ReportPreset
}

export type EvidenceMatrixReportRecord = {
  schema: "killstata_report"
  version: 1
  kind: "evidence_matrix"
  id: string
  workspaceId: string
  deliveryId: null
  threadId: null
  resultKind?: undefined
  createdAt: number
  rendererFingerprint: string
  options: ReportOptions
  sections: {
    key: EvidenceMatrixSectionKey
    title: string
    modelIds: string[]
  }[]
  models: {
    id: string
    deliveryId: string
    threadId: string
    sectionKey: EvidenceMatrixSectionKey
    sectionTitle: string
    path: string
    label: string
    role: ReportRole
    sha256: string
    bytes: number
    provenance?: DeliveryProvenance
    verification: Delivery["verification"]
    credibilityTier?: CredibilityTier
    credibilityLabel?: string
  }[]
  files: { path: ReportFileName; sha256: string; bytes: number }[]
  notice: string
}
