export type PreviewKind = "image" | "markdown" | "csv" | "text" | "structured-excel" | "structured-docx" | "structured-pdf" | "tabular" | null

export const previewKind = (p: string): PreviewKind => {
  const e = p.toLowerCase().split(".").pop() ?? ""
  if (["png", "jpg", "jpeg", "gif", "svg", "webp"].includes(e)) return "image"
  if (["md", "markdown"].includes(e)) return "markdown"
  if (["csv", "tsv"].includes(e)) return "csv"
  if (["txt", "log", "json", "py", "r", "do", "tex", "toml", "yaml", "yml"].includes(e)) return "text"
  if (["xlsx", "xlsm", "xls"].includes(e)) return "structured-excel"
  if (e === "docx") return "structured-docx"
  if (e === "pdf") return "structured-pdf"
  if (["dta", "sav", "zsav", "parquet", "pq"].includes(e)) return "tabular"
  return null
}
