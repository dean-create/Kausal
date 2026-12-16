import { FileSearch, GitFork, Grid3x3, X } from "lucide-react"
import { useEffect, useId, useState } from "react"
import { isImeComposing } from "../focus"
import { tidyPaths } from "../hygiene"

export type PdfTableCell = {
  text: string
  estimate: number | null
  se?: number | null
  stars: string
}

export type PdfTableRow = {
  variable: string
  cells: PdfTableCell[]
}

export type PdfExtractedTable = {
  id?: string
  title: string
  page?: number
  columns: string[]
  rows: PdfTableRow[]
  nobs?: Array<string | number | null>
  r2?: Array<string | number | null>
  rawExcerpt?: string
}

export type PdfComparisonStatus = "green" | "yellow" | "red" | "missing"

export type PdfComparisonCell = {
  status: PdfComparisonStatus
  targetText?: string
  actualText?: string
  targetEstimate?: number | null
  actualEstimate?: number | null
  delta?: number | null
  note?: string
}

export type PdfComparisonRow = {
  variable: string
  cells: PdfComparisonCell[]
}

export type PdfNobsDiff = {
  columnIndex: number
  target: string | number | null
  actual: string | number | null
  matched: boolean | null
}

export type PdfReplicationComparison = {
  title?: string
  columns: string[]
  rows: PdfComparisonRow[]
  nobsDiffs?: PdfNobsDiff[]
  summary?: { green: number; yellow: number; red: number; missing: number }
  agentPrompt?: string
}

export type PdfReplicationPanelProps = {
  pdfFiles: string[]
  deliveries: Array<{ id: string; label: string }>
  initialPdf?: string
  initialTables?: PdfExtractedTable[]
  initialError?: string | null
  initialComparison?: PdfReplicationComparison | null
  onExtract: (relPath: string) => Promise<{ ok: true; tables: PdfExtractedTable[] } | { ok: false; code?: string; message: string }>
  onCompare: (
    targetTable: PdfExtractedTable,
    columnDeliveries: Array<{ columnIndex: number; deliveryId: string }>,
  ) => Promise<PdfReplicationComparison>
  onFillPrompt: (prompt: string) => void
  onForkDelivery?: (deliveryId: string) => void
  onClose?: () => void
}

const SCAN_PDF_MESSAGE = "检测到扫描版或无文本层 PDF，当前不支持本地文字识别，请改用可复制文字的 PDF。"

const CELL_TONE: Record<PdfComparisonStatus, { cls: string; tag: string }> = {
  green: { cls: "bg-ok-soft text-ok", tag: "一致" },
  yellow: { cls: "bg-warn-soft text-warn", tag: "口径差" },
  red: { cls: "bg-danger-soft text-danger", tag: "翻转" },
  missing: { cls: "bg-sunk text-mute", tag: "缺失" },
}

const REG_CELL_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(\*{1,3}|[†‡])?$/

/** 解析手改回归表单元格中的点估计与显著性星号。 */
export function parseRegressionCellText(raw: string): { text: string; estimate: number | null; stars: string } {
  const text = raw.trim()
  if (!text) return { text: "", estimate: null, stars: "" }
  const normalized = text.replace(/[−–—]/g, "-").replace(/,/g, "")
  const match = REG_CELL_RE.exec(normalized)
  if (!match) return { text, estimate: null, stars: "" }
  const num = Number(match[1])
  if (!Number.isFinite(num)) return { text, estimate: null, stars: "" }
  return { text, estimate: num, stars: match[2] ?? "" }
}

function cloneTable(table: PdfExtractedTable | undefined): PdfExtractedTable | null {
  if (!table) return null
  return {
    ...table,
    columns: [...table.columns],
    rows: table.rows.map((r) => ({ ...r, cells: r.cells.map((c) => ({ ...c })) })),
    nobs: table.nobs ? [...table.nobs] : undefined,
    r2: table.r2 ? [...table.r2] : undefined,
  }
}

function defaultBindings(table: PdfExtractedTable | undefined, deliveries: Array<{ id: string; label: string }>): Record<number, string> {
  return table && deliveries.length === 1 ? { 0: deliveries[0]!.id } : {}
}

function applyCellEdit(table: PdfExtractedTable, rowIndex: number, colIndex: number, raw: string): PdfExtractedTable {
  const parsed = parseRegressionCellText(raw)
  return {
    ...table,
    rows: table.rows.map((row, rIdx) => {
      if (rIdx !== rowIndex) return row
      const nextCells = table.columns.map((_, cIdx) => {
        const base = row.cells[cIdx] ?? { text: "", estimate: null, stars: "" }
        return cIdx === colIndex ? { ...base, ...parsed } : base
      })
      return { ...row, cells: nextCells }
    }),
  }
}

function formatDelta(delta: number | null | undefined): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return ""
  const sign = delta > 0 ? "+" : ""
  return `Δ ${sign}${delta.toFixed(3)}`
}

function buildFallbackPrompt(pdfPath: string, table: PdfExtractedTable | null): string {
  const target = table ? `中的「${table.title}」` : ""
  return `请复现 ${pdfPath || "目标论文 PDF"}${target}，对齐样本量、固定效应与标准误口径，并与抽取结果逐列核对。`
}

/** 论文 PDF 回归表抽取、单元格就地微调与偏差热力矩阵面板。 */
export function PdfReplicationPanel({
  pdfFiles,
  deliveries,
  initialPdf,
  initialTables = [],
  initialError = null,
  initialComparison = null,
  onExtract,
  onCompare,
  onFillPrompt,
  onForkDelivery,
  onClose,
}: PdfReplicationPanelProps) {
  const [selectedPdf, setSelectedPdf] = useState(initialPdf ?? pdfFiles[0] ?? "")
  const [tables, setTables] = useState<PdfExtractedTable[]>(initialTables)
  const [tableIdx, setTableIdx] = useState(0)
  const [editedTable, setEditedTable] = useState<PdfExtractedTable | null>(() => cloneTable(initialTables[0]))
  const [bindings, setBindings] = useState<Record<number, string>>(() => defaultBindings(initialTables[0], deliveries))
  const [editing, setEditing] = useState<{ row: number; col: number } | null>(null)
  const [draft, setDraft] = useState("")
  const [extracting, setExtracting] = useState(false)
  const [comparing, setComparing] = useState(false)
  const [error, setError] = useState<string | null>(initialError)
  const [extractedEmpty, setExtractedEmpty] = useState(false)
  const [comparison, setComparison] = useState<PdfReplicationComparison | null>(initialComparison)
  const pdfSelectId = useId()

  useEffect(() => {
    setError(initialError)
  }, [initialError])

  useEffect(() => {
    if (selectedPdf && !pdfFiles.includes(selectedPdf)) {
      setSelectedPdf(pdfFiles[0] ?? "")
      setTables([])
      setEditedTable(null)
      setComparison(null)
      setExtractedEmpty(false)
      setError(null)
    } else if (!selectedPdf && pdfFiles[0]) {
      setSelectedPdf(pdfFiles[0])
    }
  }, [pdfFiles, selectedPdf])

  const selectTable = (nextTables: PdfExtractedTable[], idx: number) => {
    setTableIdx(idx)
    setEditedTable(cloneTable(nextTables[idx]))
    setEditing(null)
    setDraft("")
    setComparison(null)
  }

  const handleExtract = async () => {
    if (!selectedPdf) return
    setExtracting(true)
    setError(null)
    setExtractedEmpty(false)
    try {
      const res = await onExtract(selectedPdf)
      if (!res.ok) {
        setTables([])
        setEditedTable(null)
        setComparison(null)
        setError(res.code === "SCAN_PDF_UNSUPPORTED" ? SCAN_PDF_MESSAGE : tidyPaths(res.message))
        return
      }
      setTables(res.tables)
      setBindings(defaultBindings(res.tables[0], deliveries))
      selectTable(res.tables, 0)
      setExtractedEmpty(res.tables.length === 0)
    } catch (err) {
      setError(tidyPaths(err instanceof Error ? err.message : String(err)))
    } finally {
      setExtracting(false)
    }
  }

  const startEdit = (row: number, col: number, currentText: string) => {
    setEditing({ row, col })
    setDraft(currentText)
  }

  const commitEdit = () => {
    if (!editing || !editedTable) return
    setEditedTable(applyCellEdit(editedTable, editing.row, editing.col, draft))
    setEditing(null)
  }

  const activeBindings = editedTable
    ? editedTable.columns
        .map((_, columnIndex) => ({ columnIndex, deliveryId: bindings[columnIndex] ?? "" }))
        .filter((item) => item.deliveryId.length > 0)
    : []

  const handleCompare = async () => {
    if (!editedTable || activeBindings.length === 0) return
    const latestTable = editing ? applyCellEdit(editedTable, editing.row, editing.col, draft) : editedTable
    if (editing) {
      setEditedTable(latestTable)
      setEditing(null)
    }
    setComparing(true)
    setError(null)
    try {
      setComparison(await onCompare(latestTable, activeBindings))
    } catch (err) {
      setError(tidyPaths(err instanceof Error ? err.message : String(err)))
    } finally {
      setComparing(false)
    }
  }

  const forkTargetId = activeBindings[0]?.deliveryId ?? deliveries[0]?.id

  return (
    <section aria-label="论文回归表复现" className="min-w-0 space-y-3 rounded-2xl border border-line bg-card p-4 shadow-card">
      <header className="flex min-w-0 items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink">论文回归表复现</h2>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭复现面板"
            className="shrink-0 rounded-lg p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </header>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor={pdfSelectId} className="sr-only">选择 PDF 文件</label>
        <select
          id={pdfSelectId}
          aria-label="选择 PDF 文件"
          value={selectedPdf}
          onChange={(e) => setSelectedPdf(e.target.value)}
          disabled={pdfFiles.length === 0 || extracting}
          className="min-w-0 flex-1 basis-44 rounded-xl border border-line bg-bg px-3 py-1.5 text-[13px] text-ink disabled:opacity-60"
        >
          {pdfFiles.length === 0 ? (
            <option value="">工作区内暂无 PDF 文件</option>
          ) : (
            pdfFiles.map((file) => (
              <option key={file} value={file}>{tidyPaths(file)}</option>
            ))
          )}
        </select>
        <button
          type="button"
          onClick={() => void handleExtract()}
          disabled={!selectedPdf || extracting}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-95 disabled:opacity-50"
        >
          <FileSearch className="size-3.5" aria-hidden="true" />
          {extracting ? "抽取中…" : "抽取回归表"}
        </button>
      </div>

      {error ? (
        <p role="alert" className="rounded-xl border border-danger/25 bg-danger-soft px-3 py-2 text-xs leading-relaxed text-danger [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}

      {extractedEmpty && !error ? (
        <p className="rounded-xl border border-line bg-sunk px-3 py-2 text-xs text-mute">未在该 PDF 中识别到标准回归表。</p>
      ) : null}

      {editedTable ? (
        <div className="min-w-0 space-y-3">
          {tables.length > 1 ? (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="已抽取表格">
              {tables.map((t, idx) => (
                <button
                  key={t.id ?? `${t.title}-${idx}`}
                  type="button"
                  onClick={() => selectTable(tables, idx)}
                  aria-pressed={idx === tableIdx}
                  className={`rounded-lg border px-2.5 py-1 text-xs ${
                    idx === tableIdx
                      ? "border-accent bg-accent-soft font-medium text-accent"
                      : "border-line bg-bg text-soft hover:bg-hover hover:text-ink"
                  }`}
                >
                  {t.title}
                </button>
              ))}
            </div>
          ) : null}

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-ink">
              {editedTable.title}
              {editedTable.page !== undefined ? <span className="num ml-1.5 text-mute">第 {editedTable.page} 页</span> : null}
            </span>
            <span className="text-[11px] text-mute">点击数值可微调</span>
          </div>

          <div className="thin-scroll overflow-x-auto">
            <table className="ks-three-line min-w-[360px]">
              <thead>
                <tr>
                  <th className="text-left align-top">变量</th>
                  {editedTable.columns.map((col, cIdx) => (
                    <th key={`${col}-${cIdx}`} className="min-w-[116px] text-right align-top">
                      <div className="font-semibold text-soft">{col}</div>
                      <select
                        aria-label={`${col} 绑定交付`}
                        value={bindings[cIdx] ?? ""}
                        onChange={(e) => setBindings((prev) => ({ ...prev, [cIdx]: e.target.value }))}
                        className="mt-1 w-full rounded-lg border border-line bg-bg px-1.5 py-0.5 text-[11px] font-normal text-ink"
                      >
                        <option value="">不对比</option>
                        {deliveries.map((d) => (
                          <option key={d.id} value={d.id}>{d.label}</option>
                        ))}
                      </select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {editedTable.rows.map((row, rIdx) => (
                  <tr key={`${row.variable}-${rIdx}`}>
                    <td className="font-mono text-ink">{row.variable}</td>
                    {editedTable.columns.map((col, cIdx) => {
                      const cell = row.cells[cIdx] ?? { text: "", estimate: null, stars: "" }
                      const isEditing = editing?.row === rIdx && editing?.col === cIdx
                      return (
                        <td key={`${rIdx}-${cIdx}`} className="num text-right font-mono">
                          {isEditing ? (
                            <input
                              type="text"
                              autoFocus
                              aria-label={`${row.variable} ${col} 数值`}
                              value={draft}
                              onChange={(e) => setDraft(e.target.value)}
                              onBlur={commitEdit}
                              onKeyDown={(e) => {
                                if (isImeComposing(e)) return
                                if (e.key === "Enter") {
                                  e.preventDefault()
                                  commitEdit()
                                } else if (e.key === "Escape") {
                                  e.preventDefault()
                                  setEditing(null)
                                }
                              }}
                              className="w-24 rounded-md border border-accent bg-bg px-1.5 py-0.5 text-right font-mono text-xs text-ink"
                            />
                          ) : (
                            <button
                              type="button"
                              aria-label={`编辑 ${row.variable} ${col}`}
                              onClick={() => startEdit(rIdx, cIdx, cell.text)}
                              className="rounded px-1.5 py-0.5 text-right text-ink hover:bg-hover"
                            >
                              {cell.text || "—"}
                            </button>
                          )}
                          {cell.se !== null && cell.se !== undefined ? (
                            <div className="pr-1.5 text-[11px] text-mute">({cell.se})</div>
                          ) : null}
                        </td>
                      )
                    })}
                  </tr>
                ))}
                {editedTable.nobs?.length ? (
                  <tr className="ks-three-line-sep">
                    <td className="font-mono text-soft">N</td>
                    {editedTable.columns.map((_, cIdx) => (
                      <td key={`nobs-${cIdx}`} className="num text-right font-mono text-soft">
                        {editedTable.nobs?.[cIdx] ?? "—"}
                      </td>
                    ))}
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleCompare()}
              disabled={activeBindings.length === 0 || comparing}
              className="inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-elevated px-3 py-1.5 text-xs font-medium text-ink hover:bg-elevated-hover disabled:opacity-50"
            >
              <Grid3x3 className="size-3.5" aria-hidden="true" />
              {comparing ? "比对中…" : "生成偏差矩阵"}
            </button>
          </div>
        </div>
      ) : null}

      {comparison ? (
        <div className="min-w-0 space-y-2 border-t border-line pt-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-soft">偏差矩阵</h3>
            {comparison.summary ? (
              <div className="num flex flex-wrap gap-1.5 text-[11px]">
                <span className="rounded-full bg-ok-soft px-2 py-0.5 text-ok">一致 {comparison.summary.green}</span>
                <span className="rounded-full bg-warn-soft px-2 py-0.5 text-warn">口径差 {comparison.summary.yellow}</span>
                <span className="rounded-full bg-danger-soft px-2 py-0.5 text-danger">翻转 {comparison.summary.red}</span>
                <span className="rounded-full bg-sunk px-2 py-0.5 text-mute">缺失 {comparison.summary.missing}</span>
              </div>
            ) : null}
          </div>
          <div className="thin-scroll overflow-x-auto">
            <table className="ks-three-line min-w-[360px]">
              <thead>
                <tr>
                  <th className="text-left">变量</th>
                  {comparison.columns.map((col, idx) => (
                    <th key={`${col}-${idx}`} className="text-right">{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {comparison.rows.map((row, rIdx) => (
                  <tr key={`${row.variable}-${rIdx}`}>
                    <td className="font-mono text-ink">{row.variable}</td>
                    {row.cells.map((cell, cIdx) => {
                      const tone = CELL_TONE[cell.status] ?? CELL_TONE.missing
                      const deltaText = formatDelta(cell.delta)
                      return (
                        <td key={`${row.variable}-${cIdx}`} className="num text-right font-mono">
                          <div className={`inline-block rounded-lg px-2 py-1 text-right ${tone.cls}`} title={cell.note}>
                            <div className="text-[11px] font-medium">
                              {tone.tag}
                              {deltaText ? ` · ${deltaText}` : ""}
                            </div>
                            {cell.actualText ? <div className="text-[11px]">{cell.actualText}</div> : null}
                          </div>
                        </td>
                      )
                    })}
                  </tr>
                ))}
                {comparison.nobsDiffs?.length ? (
                  <tr className="ks-three-line-sep">
                    <td className="font-mono text-soft">N 对照</td>
                    {comparison.columns.map((_, cIdx) => {
                      const diff = comparison.nobsDiffs?.find((item) => item.columnIndex === cIdx)
                      if (!diff) return <td key={`nd-${cIdx}`} className="num text-right font-mono text-mute">—</td>
                      return (
                        <td
                          key={`nd-${cIdx}`}
                          className={`num text-right font-mono text-xs ${diff.matched === true ? "text-ok" : diff.matched === false ? "text-danger" : "text-mute"}`}
                        >
                          {diff.target ?? "—"} / {diff.actual ?? "—"}
                        </td>
                      )
                    })}
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {editedTable || comparison ? (
        <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-3">
          {onForkDelivery && forkTargetId ? (
            <button
              type="button"
              onClick={() => onForkDelivery(forkTargetId)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-bg px-3 py-1.5 text-xs font-medium text-soft hover:bg-hover hover:text-ink"
            >
              <GitFork className="size-3.5" aria-hidden="true" />
              从此版本分叉
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => onFillPrompt(comparison?.agentPrompt?.trim() || buildFallbackPrompt(selectedPdf, editedTable))}
            className="rounded-xl bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-ink hover:opacity-95"
          >
            填入复现任务
          </button>
        </div>
      ) : null}
    </section>
  )
}
