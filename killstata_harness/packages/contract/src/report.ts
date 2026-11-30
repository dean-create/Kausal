// 排版派生物引用已选冻结结果；不会授予新的估计或科研认证。
export const REPORT_FILE_NAMES = ["table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "coefficients.svg", "derivation.json"] as const
export const AR_F_REPORT_FILE_NAMES = ["table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "confidence-set.svg", "derivation.json"] as const
export type ReportFileName = typeof REPORT_FILE_NAMES[number] | typeof AR_F_REPORT_FILE_NAMES[number]
export type ReportRole = "main" | "robustness" | "exploratory"
export type ReportOptions = { title: string; interpretation: string; limitations: string; precision: number; uncertainty: "se" | "ci"; stars: boolean }
export type ReportRequest = ReportOptions & { models: { path: string; label: string; role: ReportRole }[] }
export type ReportRecord = {
  schema: "killstata_report"; version: 1; id: string; workspaceId: string; deliveryId: string; threadId: string; createdAt: number
  rendererFingerprint: string; options: ReportOptions
  resultKind?: "arci"
  models: { id: string; path: string; label: string; role: ReportRole; sha256: string; bytes: number }[]
  files: { path: ReportFileName; sha256: string; bytes: number }[]
  notice: string
}
