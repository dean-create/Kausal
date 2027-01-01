import { ArrowLeft, Check, Copy, Download, ExternalLink, Maximize2, Minimize2, RotateCw, X } from "lucide-react"
import { isValidElement, useEffect, useState, type ReactNode } from "react"
import Markdown from "react-markdown"
import rehypeKatex from "rehype-katex"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import type { InputPreviewResponse, StructuredPreviewExcel, StructuredPreviewResponse } from "../../../../packages/contract/src"
import { parseArFResultText, type ArFResult } from "../../../../packages/contract/src/arci"
import { api } from "../api"
import { tidyPaths } from "../hygiene"
import { isCodeHighlightable } from "../lib/code-syntax-diff"
import { MdTable } from "../lib/markdown-table"
import { buildExcelCacheKey, clearPreviewCache, EXCEL_CACHE_TTL_MS, excelPreviewCacheSize, getExcelCache, MAX_EXCEL_CACHE, setExcelCache } from "../lib/preview-cache"
import { prepareMathMarkdown } from "../math"
import { ArFResultView } from "./ArFResultView"
import { CodeAndDiffView, type CodeCompareCandidate } from "./CodeAndDiffView"
import { handleDesktopDragMouseDown } from "./DesktopTitlebar"
import { previewKind, type PreviewKind } from "./preview-kind"
import { VirtualDataGrid } from "./VirtualDataGrid"

export { previewKind, type PreviewKind }
export const MAX_PREVIEW_BYTES = 300_000
export const NUMERIC_CELL_RE = /^\s*[+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?\*{0,3}(?:\s*\([^)]+\))?\s*$/

export { buildExcelCacheKey, clearPreviewCache, EXCEL_CACHE_TTL_MS, excelPreviewCacheSize, getExcelCache, MAX_EXCEL_CACHE, setExcelCache }

/** 解析 CSV（支持引号与转义），只取前 maxRows 行。 */
export function parseCsv(text: string, delimiter = ",", maxRows = 200): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i]!
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false } else cell += c }
    else if (c === '"') quoted = true
    else if (c === delimiter) { row.push(cell); cell = "" }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = "" }
    else cell += c
  }
  if ((cell || row.length) && rows.length < maxRows) { row.push(cell); rows.push(row) }
  return rows
}

/** 流式读取响应体，最多保留 maxBytes 字节；一旦超过立即 cancel() 停止继续下载。 */
export async function readResponseUpTo(res: Response, maxBytes = MAX_PREVIEW_BYTES): Promise<{ text: string; clipped: boolean }> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let clipped = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (total + value.byteLength > maxBytes) {
          const take = maxBytes - total
          if (take > 0) {
            chunks.push(value.subarray(0, take))
            total += take
          }
          clipped = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } finally {
      try { reader.releaseLock() } catch { /* stream already cancelled or released */ }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), clipped }
  }
  const buf = new Uint8Array(await res.arrayBuffer())
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf.slice(0, maxBytes)), clipped: buf.length > maxBytes }
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractPlainText).join("")
  if (isValidElement<{ children?: ReactNode }>(node)) return extractPlainText(node.props.children)
  return ""
}

const mdRemarkPlugins = [remarkGfm, remarkMath]
const mdRehypePlugins = [[rehypeKatex, { throwOnError: false, strict: false }]] as any

export function MarkdownPreview({ text, resources }: { text: string; resources?: Record<string, string> }) {
  const prepared = prepareMathMarkdown(text)
  return (
    <Markdown
      remarkPlugins={mdRemarkPlugins}
      rehypePlugins={mdRehypePlugins}
      components={{
        table: (props: React.ComponentPropsWithoutRef<"table"> & { node?: unknown }) => (
          <MdTable {...props} blockMarkdown={prepared} />
        ),
        td: ({ children, className, style, node: _node, ...props }) => {
          const isNum = !style?.textAlign && NUMERIC_CELL_RE.test(extractPlainText(children))
          const merged = [className, isNum ? "text-right num" : ""].filter(Boolean).join(" ")
          const mergedStyle = isNum ? { ...style, textAlign: "right" as const } : style
          return <td {...props} style={mergedStyle} className={merged || undefined}>{children}</td>
        },
        ...(resources ? {
          img: ({ src, alt }) => {
            const approved = src && Object.hasOwn(resources, src) ? resources[src] : undefined
            return typeof approved === "string" ? <img src={approved} alt={alt ?? ""} /> : <span className="text-mute">图片未包含在报告中</span>
          },
        } : {}),
      }}
    >
      {prepared}
    </Markdown>
  )
}

function formatExcelCell(val: string | number | boolean | null | undefined): string {
  if (val === null || val === undefined) return ""
  if (typeof val === "boolean") return val ? "是" : "否"
  return String(val)
}

function StructuredExcelView({
  data,
  onSelectSheet,
}: {
  data: StructuredPreviewExcel
  onSelectSheet: (sheet: string) => void
}) {
  const rowCount = data.rows.length
  const colCount = Math.min(100, Math.max(data.totalCols, ...data.rows.map((r) => r.length), 0))
  const hasMerged = (data.mergedRanges?.length ?? 0) > 0
  const spanMap = new Map<string, { rowSpan: number; colSpan: number }>()
  const covered = new Set<string>()
  if (hasMerged) {
    for (const rng of data.mergedRanges ?? []) {
      const r0 = Math.max(1, rng.startRow), r1 = Math.min(rowCount, rng.endRow)
      const c0 = Math.max(1, rng.startCol), c1 = Math.min(colCount, rng.endCol)
      if (r0 > rowCount || c0 > colCount || r1 < r0 || c1 < c0) continue
      spanMap.set(`${r0}:${c0}`, { rowSpan: r1 - r0 + 1, colSpan: c1 - c0 + 1 })
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (r !== r0 || c !== c0) covered.add(`${r}:${c}`)
    }
  }
  const useVirtualGrid = !hasMerged && rowCount > 0 && colCount > 0
  const excelHeaders = useVirtualGrid ? Array.from({ length: colCount }, (_, i) => formatExcelCell(data.rows[0]?.[i]) || `列 ${i + 1}`) : []
  const excelRows = useVirtualGrid ? data.rows.slice(1).map((r) => Array.from({ length: colCount }, (_, i) => formatExcelCell(r[i]))) : []

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      {data.sheets.length > 0 ? (
        <div role="group" aria-label="工作表切换" className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-sunk px-3 py-1.5">
          {data.sheets.map((sheetName) => {
            const active = sheetName === data.activeSheet
            return (
              <button
                key={sheetName}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectSheet(sheetName)}
                className={`shrink-0 rounded-md border px-2.5 py-1 text-xs transition-colors ${active ? "border-accent/40 bg-card font-medium text-ink shadow-card" : "border-transparent text-soft hover:bg-hover hover:text-ink"}`}
              >
                {sheetName}
              </button>
            )
          })}
          {!useVirtualGrid ? (
            <span className="ml-auto shrink-0 text-[11px] text-mute">
              {data.totalRows} 行 × {data.totalCols} 列
            </span>
          ) : null}
        </div>
      ) : null}
      {useVirtualGrid ? (
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <VirtualDataGrid
            columns={excelHeaders}
            rows={excelRows}
            totalRows={Math.max(0, data.totalRows - 1)}
            truncatedNote={
              data.truncated || data.totalCols > colCount
                ? `工作表较大（共 ${Math.max(0, data.totalRows - 1)} 行 × ${data.totalCols} 列），仅预览前 ${excelRows.length} 行 × ${colCount} 列。`
                : undefined
            }
            ariaLabel={`工作表：${data.activeSheet}`}
          />
        </div>
      ) : (
        <div className="thin-scroll flex-1 overflow-auto bg-card">
          <table className="w-full border-collapse text-[12.5px] tabular-nums text-ink">
            <tbody>
              {data.rows.map((row, rIdx) => (
                <tr key={rIdx} className={rIdx === 0 ? "bg-sunk/80 font-medium" : "hover:bg-sunk/50"}>
                  {Array.from({ length: colCount }, (_, cIdx) => {
                    const key = `${rIdx + 1}:${cIdx + 1}`
                    if (covered.has(key)) return null
                    const span = spanMap.get(key)
                    const raw = row[cIdx]
                    const cellText = formatExcelCell(raw)
                    const isNum = typeof raw === "number" || (typeof raw === "string" && !/^0\d+$/.test(raw) && NUMERIC_CELL_RE.test(raw))
                    return (
                      <td
                        key={cIdx}
                        rowSpan={span && span.rowSpan > 1 ? span.rowSpan : undefined}
                        colSpan={span && span.colSpan > 1 ? span.colSpan : undefined}
                        className={`border border-line px-2.5 py-1 whitespace-nowrap ${isNum ? "text-right num" : "text-left"} ${span ? "bg-sunk/40 font-medium" : ""}`}
                      >
                        {cellText}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {data.truncated ? <p className="px-3 py-2 text-xs text-mute">工作表较大，仅预览前 {data.rows.length} 行（最多 100 列）。</p> : null}
        </div>
      )}
    </div>
  )
}

function StructuredDocxView({ data }: { data: Extract<StructuredPreviewResponse, { format: "docx" }> }) {
  return (
    <div className="space-y-3 text-ink">
      {data.blocks.map((block, idx) => {
        if (block.type === "heading") {
          return (
            <h3 key={idx} className={`${block.level <= 1 ? "text-base" : "text-sm"} font-semibold text-ink`}>
              {block.text}
            </h3>
          )
        }
        if (block.type === "paragraph") {
          return (
            <p key={idx} className="text-[13px] leading-relaxed whitespace-pre-wrap text-soft">
              {block.text}
            </p>
          )
        }
        const headers = block.rows[0] ?? []
        const body = block.rows.slice(1)
        return (
          <div key={idx} className="thin-scroll overflow-x-auto rounded-lg border border-line bg-card p-2">
            <table className={block.threeLine ? "ks-three-line" : "w-full border-collapse text-[12.5px] tabular-nums"}>
              {headers.length > 0 ? (
                <thead>
                  <tr>
                    {headers.map((h, hIdx) => (
                      <th key={hIdx} className={`${block.threeLine ? "" : "border-b border-line-strong px-2.5 py-1.5 font-semibold text-soft"} text-left whitespace-nowrap`}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              <tbody>
                {body.map((r, rIdx) => (
                  <tr key={rIdx}>
                    {r.map((cell, cIdx) => {
                      const isNum = NUMERIC_CELL_RE.test(cell)
                      return (
                        <td
                          key={cIdx}
                          className={`${block.threeLine ? "" : "border-b border-line px-2.5 py-1"} whitespace-nowrap ${isNum ? "text-right num" : "text-left"}`}
                        >
                          {cell}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {block.truncated ? <p className="mt-1.5 text-[11px] text-mute">表格较大，仅展示部分行列。</p> : null}
          </div>
        )
      })}
      {data.truncated ? <p className="text-xs text-mute">文档较长，仅展示前部分内容，完整内容请下载查看。</p> : null}
    </div>
  )
}

export function isSafePdfInlineUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === "http:" || parsed.protocol === "https:"
    } catch {
      return false
    }
  }
  if (!/^\/(?![/\\])/.test(trimmed)) return false
  try {
    return new URL(trimmed, "http://127.0.0.1").origin === "http://127.0.0.1"
  } catch {
    return false
  }
}

function StructuredPdfView({ data }: { data: Extract<StructuredPreviewResponse, { format: "pdf" }> }) {
  const safeInlineUrl = isSafePdfInlineUrl(data.inlineUrl) ? data.inlineUrl.trim() : null
  return (
    <div className="space-y-3 text-ink">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2 text-xs">
        <div className="min-w-0 space-y-0.5">
          {data.metadata.title ? <p className="truncate font-medium text-ink">{data.metadata.title}</p> : null}
          <p className="text-mute">
            PDF 文档 · 共 {data.pageCount} 页
            {data.metadata.author ? ` · ${data.metadata.author}` : ""}
          </p>
        </div>
        {safeInlineUrl ? (
          <a
            href={safeInlineUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-sunk px-2.5 py-1 font-medium text-ink hover:bg-hover"
          >
            <ExternalLink size={12} aria-hidden />
            <span>新标签打开原文</span>
          </a>
        ) : null}
      </div>
      {data.pages.map((p) => (
        <section key={p.page} className="rounded-lg border border-line bg-card p-3">
          <h4 className="mb-1.5 text-[11px] font-medium text-mute">第 {p.page} 页</h4>
          <pre className="font-sans text-[13px] leading-relaxed whitespace-pre-wrap break-words text-soft">
            {p.text || "（此页无可提取文本，可能是纯矢量或扫描图形，请点击上方“新标签打开原文”查看）"}
          </pre>
        </section>
      ))}
      {data.truncated ? <p className="text-xs text-mute">仅展示前 {data.pages.length} 页文本摘要，完整文档请下载或新标签查看。</p> : null}
    </div>
  )
}

export function Preview({ title, url, downloadUrl, resources, imageWidth, previewScope, workspaceId, cacheVersion, expanded, onToggleExpand, onBack, onClose, compactHeader = false, detached = false, macTrafficLights = false, winControlsRight = false, compareCandidates }: {
  title: string; url: string; downloadUrl: string; resources?: Record<string, string>; imageWidth?: number
  previewScope?: "files" | "inputs" | "source"; workspaceId?: string; cacheVersion?: string | number
  expanded?: boolean; onToggleExpand?: () => void; onBack: () => void; onClose: () => void
  compactHeader?: boolean; detached?: boolean; macTrafficLights?: boolean; winControlsRight?: boolean; compareCandidates?: ReadonlyArray<CodeCompareCandidate>
}) {
  const kind = previewKind(title)
  const isStructured = kind === "structured-excel" || kind === "structured-docx" || kind === "structured-pdf"
  const isTabular = kind === "tabular"
  const isCodeFile = kind === "text" && isCodeHighlightable(title)
  const fileKey = `${url}\0${title}`
  const [sheetSelection, setSheetSelection] = useState<{ key: string; sheet: string }>()
  const selectedSheet = sheetSelection?.key === fileKey ? sheetSelection.sheet : undefined
  const [pdfTextMode, setPdfTextMode] = useState<{ key: string; enabled: boolean }>()
  const extractPdfText = pdfTextMode?.key === fileKey && pdfTextMode.enabled
  const [gridQuery, setGridQuery] = useState<{ key: string; offset: number; limit: number; colOffset: number; labels?: "raw" | "labels" }>()
  const activeGrid = gridQuery?.key === fileKey ? gridQuery : { key: fileKey, offset: 0, limit: 100, colOffset: 0, labels: undefined }
  const versionTag = cacheVersion !== undefined ? String(cacheVersion) : url
  const scope = JSON.stringify([url, kind, previewScope ?? "", workspaceId ?? "", versionTag, selectedSheet ?? "", extractPdfText ? "text" : "iframe", isTabular ? `${activeGrid.offset}:${activeGrid.limit}:${activeGrid.colOffset}:${activeGrid.labels ?? ""}` : ""])
  const [content, setContent] = useState<{ scope: string; text?: string; structured?: StructuredPreviewResponse; tabular?: InputPreviewResponse; error?: string; clipped: boolean }>()
  const [lastTabular, setLastTabular] = useState<{ fileKey: string; data: InputPreviewResponse }>()
  const shown = content?.scope === scope ? content : undefined, text = shown?.text, structured = shown?.structured, tabular = shown?.tabular, err = shown?.error, clipped = !!shown?.clipped
  const displayedTabular = tabular ?? (lastTabular?.fileKey === fileKey ? lastTabular.data : undefined)
  const [fullSize, setFullSize] = useState(false)
  const [naturalWidth, setNaturalWidth] = useState<number | undefined>(imageWidth)
  const [imgError, setImgError] = useState(false)
  const [imgAttempt, setImgAttempt] = useState(0)
  const [copied, setCopied] = useState(false)
  const safePdfUrl = isSafePdfInlineUrl(url) ? url.trim() : null

  useEffect(() => {
    setContent(undefined); setFullSize(false); setNaturalWidth(imageWidth); setImgError(false); setImgAttempt(0); setCopied(false)
    if (!kind || kind === "image") return
    // PDF 默认直接用浏览器原生 iframe 渲染，仅在用户主动点击「提取纯文本」时调用后端 Python 解析
    if (kind === "structured-pdf" && !extractPdfText && safePdfUrl) return
    const c = new AbortController()
    if (isStructured) {
      if (!workspaceId || !previewScope) {
        setContent({ scope, error: "当前文件来自已冻结交付快照，请点击右上角下载查看。", clipped: false })
        return () => c.abort()
      }
      if (kind === "structured-excel") {
        const cacheKey = buildExcelCacheKey(workspaceId, previewScope, title, selectedSheet, versionTag)
        const cached = getExcelCache(cacheKey)
        if (cached) {
          setContent({ scope, structured: cached, clipped: false })
          return () => c.abort()
        }
        api.structuredPreview(workspaceId, { path: title, scope: previewScope, sheet: selectedSheet, signal: c.signal })
          .then((res) => {
            if (res.format === "xlsx" || res.format === "xlsm" || res.format === "xls") {
              setExcelCache(cacheKey, res)
              if (res.activeSheet) {
                setExcelCache(buildExcelCacheKey(workspaceId, previewScope, title, res.activeSheet, versionTag), res)
              }
            }
            if (!c.signal.aborted) setContent({ scope, structured: res, clipped: false })
          })
          .catch((e) => { if (!c.signal.aborted && e.name !== "AbortError") setContent({ scope, error: tidyPaths(String(e?.message ?? e)), clipped: false }) })
        return () => c.abort()
      }
      api.structuredPreview(workspaceId, { path: title, scope: previewScope, sheet: selectedSheet, signal: c.signal })
        .then((res) => { if (!c.signal.aborted) setContent({ scope, structured: res, clipped: false }) })
        .catch((e) => { if (!c.signal.aborted && e.name !== "AbortError") setContent({ scope, error: tidyPaths(String(e?.message ?? e)), clipped: false }) })
      return () => c.abort()
    }
    if (isTabular) {
      if (!workspaceId || (previewScope !== "inputs" && previewScope !== "source")) {
        setContent({ scope, error: "这种格式暂不支持在此处预览，请下载后查看。", clipped: false })
        return () => c.abort()
      }
      api.previewInput(workspaceId, { path: title, scope: previewScope, offset: activeGrid.offset, limit: activeGrid.limit, colOffset: activeGrid.colOffset, colLimit: 60, labels: activeGrid.labels, signal: c.signal })
        .then((res) => { if (!c.signal.aborted) { setLastTabular({ fileKey, data: res }); setContent({ scope, tabular: res, clipped: false }) } })
        .catch((e) => { if (!c.signal.aborted && e.name !== "AbortError") setContent({ scope, error: tidyPaths(String(e?.message ?? e)), clipped: false }) })
      return () => c.abort()
    }
    fetch(url, { signal: c.signal }).then(async (r) => {
      if (!r.ok) throw new Error(`无法读取（${r.status}）`)
      const out = await readResponseUpTo(r, MAX_PREVIEW_BYTES)
      if (!c.signal.aborted) setContent({ scope, text: out.text, clipped: out.clipped })
    }).catch((e) => { if (!c.signal.aborted && e.name !== "AbortError") setContent({ scope, error: tidyPaths(String(e.message ?? e)), clipped: false }) })
    return () => c.abort()
  }, [url, kind, imageWidth, isStructured, isTabular, workspaceId, previewScope, title, fileKey, selectedSheet, extractPdfText, safePdfUrl, scope, versionTag, activeGrid.offset, activeGrid.limit, activeGrid.colOffset, activeGrid.labels])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  let arF: ArFResult | undefined
  if (!clipped && text !== undefined && /\.json$/i.test(title)) {
    try { arF = parseArFResultText(text) } catch { /* 普通、无效或未完整读取的JSON仍保留原文预览。 */ }
  }
  const rawRows = kind === "csv" && text !== undefined ? parseCsv(text, title.toLowerCase().endsWith(".tsv") ? "\t" : ",", 5002) : []
  const hasMoreCsvRows = rawRows.length > 5001
  const rows = hasMoreCsvRows ? rawRows.slice(0, 5001) : rawRows
  const resolvedImageWidth = naturalWidth ?? imageWidth
  const canToggleImageSize = kind === "image" && !imgError && typeof resolvedImageWidth === "number" && resolvedImageWidth > 0
  const canCopy = !!kind && kind !== "image" && !isStructured && !isTabular && text !== undefined && !err

  const copyContent = async () => {
    if (text === undefined) return
    try {
      await navigator.clipboard?.writeText(text)
      setCopied(true)
    } catch { /* 无剪贴板权限时静默忽略 */ }
  }

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-paper">
      <div onMouseDown={macTrafficLights || winControlsRight ? (e) => handleDesktopDragMouseDown(e) : undefined} className={`flex shrink-0 items-center gap-1 border-b border-line ${compactHeader ? "h-8 bg-sunk/45 px-2.5" : `h-11 ${macTrafficLights ? "pl-[76px]" : "pl-2"} ${winControlsRight ? "pr-[138px]" : "pr-2"}`}`}>
        {!compactHeader ? <button type="button" aria-label="返回" onClick={onBack} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink"><ArrowLeft size={16} /></button> : null}
        <span className={`min-w-0 flex-1 truncate ${compactHeader ? "font-mono text-[11.5px] text-mute" : "text-[13px] font-medium"}`} title={title}>{compactHeader && !title.includes("/") ? "" : title}</span>
        {canToggleImageSize ? (
          <button type="button" aria-label={fullSize ? "适应面板宽度" : "按原图大小查看"} onClick={() => setFullSize(value => !value)} className="shrink-0 rounded-md px-2 py-0.5 text-xs text-soft hover:bg-panel hover:text-ink">
            {fullSize ? "适应宽度" : "原图尺寸"}
          </button>
        ) : null}
        {canCopy ? (
          <button type="button" aria-label={copied ? "已复制" : "复制"} onClick={() => void copyContent()} className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs text-soft hover:bg-panel hover:text-ink">
            {copied ? <Check size={13} aria-hidden className="text-ok" /> : <Copy size={13} aria-hidden />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        ) : null}
        <a aria-label="下载" title="下载" href={downloadUrl} download className="grid size-6.5 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink"><Download size={14} /></a>
        {onToggleExpand ? (
          <button type="button" aria-label={expanded ? "退出全屏" : "全屏查看"} aria-pressed={!!expanded} title={expanded ? "还原画布宽度" : "全屏查看画布"} onClick={onToggleExpand} className="hidden size-6.5 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink lg:grid">
            {expanded ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
          </button>
        ) : null}
        {!detached ? <button type="button" aria-label="关闭面板" onClick={onClose} className="grid size-6.5 shrink-0 place-items-center rounded-md text-soft hover:bg-panel hover:text-ink"><X size={15} /></button> : null}
      </div>
      <div tabIndex={0} aria-label={`预览内容：${title}`} className={`thin-scroll min-w-0 flex-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${(kind === "csv" && text !== undefined && !err) || (kind === "structured-excel" && structured && !err) || (isTabular && displayedTabular && !err) || (isCodeFile && text !== undefined && !err && !arF) ? "flex min-h-0 flex-col overflow-hidden" : "overflow-auto p-4"}`}>
        {!kind ? <p className="text-[13px] text-mute">这种格式暂不支持预览，请下载后查看。</p>
          : kind === "image" ? (
            imgError ? (
              <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border border-line bg-card p-4 text-[13px] text-danger">
                <p>图片加载失败。</p>
                <button type="button" onClick={() => { setImgError(false); setImgAttempt(n => n + 1) }} className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover">
                  <RotateCw size={12} aria-hidden /><span>重试</span>
                </button>
              </div>
            ) : (
              <img
                key={`${url}:${imgAttempt}`}
                src={url}
                alt={title}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  if (nw > 0) setNaturalWidth(nw)
                }}
                onError={() => setImgError(true)}
                style={fullSize && resolvedImageWidth ? { width: resolvedImageWidth, maxWidth: "none", height: "auto" } : undefined}
                className={fullSize && resolvedImageWidth ? "rounded-lg border border-line bg-white" : "max-h-[70vh] w-full rounded-lg border border-line bg-white object-contain"}
              />
            )
          )
          : err ? (
            <div role="alert" className="space-y-2 text-[13px] text-danger">
              <p>{err}</p>
              {isTabular && (activeGrid.offset > 0 || activeGrid.limit > 100 || activeGrid.colOffset > 0) ? (
                <button
                  type="button"
                  onClick={() => setGridQuery({ key: fileKey, offset: 0, limit: 100, colOffset: 0, labels: undefined })}
                  className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover"
                >
                  <RotateCw size={12} aria-hidden /><span>重置分页并重试</span>
                </button>
              ) : null}
            </div>
          )
          : kind === "structured-pdf" && !extractPdfText && safePdfUrl ? (
            <div className="flex h-full flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <a
                  href={safePdfUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-sunk px-2.5 py-1 font-medium text-ink hover:bg-hover"
                >
                  <ExternalLink size={12} aria-hidden />
                  <span>新标签打开原文</span>
                </a>
                {workspaceId && previewScope ? (
                  <button
                    type="button"
                    onClick={() => setPdfTextMode({ key: fileKey, enabled: true })}
                    className="rounded-md border border-line bg-card px-2.5 py-1 font-medium text-soft hover:bg-hover hover:text-ink"
                  >
                    提取纯文本
                  </button>
                ) : null}
              </div>
              <iframe src={safePdfUrl} title={title} className="min-h-[68vh] w-full flex-1 rounded-lg border border-line bg-white" />
            </div>
          )
          : isStructured ? (
            !structured ? <p className="text-[13px] text-mute">正在解析文件…</p>
              : structured.format === "docx" ? <StructuredDocxView data={structured} />
              : structured.format === "pdf" ? <StructuredPdfView data={structured} />
              : <StructuredExcelView data={structured} onSelectSheet={(s) => setSheetSelection({ key: fileKey, sheet: s })} />
          )
          : isTabular ? (
            !displayedTabular ? <p className="p-4 text-[13px] text-mute">正在读取数据预览…</p> : (
              <VirtualDataGrid
                columns={displayedTabular.columns}
                objectRows={displayedTabular.rows}
                totalRows={displayedTabular.totalRows}
                totalCols={displayedTabular.totalCols ?? displayedTabular.columns.length}
                rowOffset={displayedTabular.offset}
                pageSize={displayedTabular.limit}
                colOffset={displayedTabular.colOffset ?? activeGrid.colOffset}
                colLimit={displayedTabular.colLimit ?? 60}
                loading={!tabular}
                variableLabels={displayedTabular.variableLabels}
                labelsMode={displayedTabular.labels}
                onPageChange={(nextOffset, nextLimit) => setGridQuery({ ...activeGrid, key: fileKey, offset: nextOffset, limit: nextLimit })}
                onColPageChange={(nextColOffset) => setGridQuery({ ...activeGrid, key: fileKey, colOffset: nextColOffset })}
                onToggleLabels={/\.(dta|z?sav)$/i.test(title) ? (nextLabels) => setGridQuery({ ...activeGrid, key: fileKey, labels: nextLabels }) : undefined}
                ariaLabel={`数据表：${title}`}
              />
            )
          )
          : text === undefined ? <p className="p-4 text-[13px] text-mute">正在读取…</p>
          : arF ? <ArFResultView result={arF} />
          : kind === "markdown" ? <div className="prose-ks"><MarkdownPreview text={text} resources={resources} /></div>
          : kind === "csv" ? (
            <VirtualDataGrid
              columns={rows[0] ?? []}
              rows={rows.slice(1)}
              totalRows={Math.max(0, rows.length - 1)}
              truncatedNote={hasMoreCsvRows ? "文件较大，仅展示前 5000 行。" : clipped ? `文件较大，只显示了前 ${MAX_PREVIEW_BYTES / 1000}KB，完整内容请下载。` : undefined}
              ariaLabel={`数据表：${title}`}
            />
          ) : isCodeFile ? (
            <CodeAndDiffView title={title} text={text} currentClipped={clipped} compareCandidates={compareCandidates} />
          ) : <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">{text}</pre>}
        {clipped && kind !== "csv" ? <p className="shrink-0 px-4 py-1.5 text-xs text-mute">文件较大，只显示了前 {MAX_PREVIEW_BYTES / 1000}KB。完整内容请下载。</p> : null}
      </div>
    </div>
  )
}
