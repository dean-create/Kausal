import { ChevronLeft, ChevronRight, Search, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  computeVirtualRange,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_VIEWPORT_HEIGHT,
  filterGridColumns,
  formatGridCell,
  GRID_PAGE_SIZES,
} from "../lib/virtual-grid-math"

export const ROW_HEIGHT = DEFAULT_ROW_HEIGHT

type CommonGridProps = {
  columns: readonly string[]
  variableLabels?: Readonly<Record<string, string>>
  totalRows?: number
  totalCols?: number
  rowOffset?: number
  colOffset?: number
  colLimit?: number
  loading?: boolean
  labelsMode?: "raw" | "labels"
  onPageChange?: (nextOffset: number, nextPageSize: number) => void
  onColPageChange?: (nextColOffset: number) => void
  onToggleLabels?: (next: "raw" | "labels") => void
  sheetSelector?: ReactNode
  truncatedNote?: string
  rowHeight?: number
  className?: string
  ariaLabel?: string
}

export type VirtualDataGridMatrixProps = CommonGridProps & {
  rows: readonly (readonly unknown[])[]
  objectRows?: undefined
  pageSize?: number
}

export type VirtualDataGridObjectProps = CommonGridProps & {
  objectRows: readonly Record<string, unknown>[]
  rows?: undefined
  totalRows: number
  rowOffset: number
  pageSize: number
}

export type VirtualDataGridProps = VirtualDataGridMatrixProps | VirtualDataGridObjectProps

type IndexedColumn = { name: string; origIdx: number }

const PAGER_BTN =
  "grid size-6 place-items-center rounded border border-line bg-paper text-soft hover:bg-hover hover:text-ink disabled:opacity-45"

function buildPageSizeOptions(current: number): number[] {
  const sizes: number[] = [...GRID_PAGE_SIZES]
  if (Number.isFinite(current) && current > 0 && !sizes.includes(current)) {
    sizes.push(current)
    sizes.sort((a, b) => a - b)
  }
  return sizes
}

/** 大表虚拟滚动网格：支持内存数组与服务端分页对象双输入形态，固定行高仅渲染可视窗口行。 */
export function VirtualDataGrid(props: VirtualDataGridProps) {
  const {
    columns,
    variableLabels,
    totalRows,
    totalCols,
    rowOffset = 0,
    pageSize,
    colOffset = 0,
    colLimit,
    loading = false,
    labelsMode = "raw",
    onPageChange,
    onColPageChange,
    onToggleLabels,
    sheetSelector,
    truncatedNote,
    rowHeight = ROW_HEIGHT,
    className = "",
    ariaLabel = "数据表格",
  } = props

  const objectRows = props.objectRows
  const matrixRows = props.rows
  const isObjectMode = objectRows !== undefined
  const loadedRowCount = objectRows !== undefined ? objectRows.length : (matrixRows?.length ?? 0)

  const safeRowHeight = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : ROW_HEIGHT
  const safeRowOffset = Number.isFinite(rowOffset) && rowOffset >= 0 ? Math.floor(rowOffset) : 0
  const safePageSize = typeof pageSize === "number" && Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : GRID_PAGE_SIZES[0]
  const effectiveTotalRows = typeof totalRows === "number" && Number.isFinite(totalRows) && totalRows >= 0 ? Math.floor(totalRows) : loadedRowCount
  const effectiveTotalCols = typeof totalCols === "number" && Number.isFinite(totalCols) && totalCols >= 0 ? Math.max(columns.length, Math.floor(totalCols)) : columns.length
  const safeColOffset = Number.isFinite(colOffset) && colOffset >= 0 ? Math.floor(colOffset) : 0
  const safeColLimit = typeof colLimit === "number" && Number.isFinite(colLimit) && colLimit > 0 ? Math.floor(colLimit) : Math.max(1, columns.length)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pageKey = `${safeRowOffset}:${safePageSize}`
  const lastPageKeyRef = useRef(pageKey)
  const [scrollState, setScrollState] = useState<{ key: string; top: number }>({ key: pageKey, top: 0 })
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT)
  const [colQuery, setColQuery] = useState("")
  const scrollTop = scrollState.key === pageKey ? scrollState.top : 0

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      const h = el.clientHeight
      if (Number.isFinite(h) && h > 0) setViewportHeight(h)
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (lastPageKeyRef.current === pageKey) return
    lastPageKeyRef.current = pageKey
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [pageKey])

  const visibleCols = useMemo<IndexedColumn[]>(() => {
    const filtered = filterGridColumns(columns, colQuery)
    if (filtered === columns) return columns.map((name, origIdx) => ({ name, origIdx }))
    const wanted = new Set(filtered)
    const matched: IndexedColumn[] = []
    for (let i = 0; i < columns.length; i++) {
      const name = columns[i]!
      if (wanted.has(name)) matched.push({ name, origIdx: i })
    }
    return matched
  }, [columns, colQuery])

  const range = useMemo(
    () => computeVirtualRange(loadedRowCount, scrollTop, viewportHeight, safeRowHeight),
    [loadedRowCount, scrollTop, viewportHeight, safeRowHeight],
  )

  const showRowPager = isObjectMode || Boolean(onPageChange)
  const totalPages = Math.max(1, Math.ceil(effectiveTotalRows / safePageSize))
  const currentPage = Math.min(totalPages, Math.floor(safeRowOffset / safePageSize) + 1)
  const canPrevPage = !loading && Boolean(onPageChange) && safeRowOffset > 0
  const canNextPage = !loading && Boolean(onPageChange) && safeRowOffset + safePageSize < effectiveTotalRows && safeRowOffset + loadedRowCount < effectiveTotalRows
  const pageSizeOptions = useMemo(() => buildPageSizeOptions(safePageSize), [safePageSize])

  const showColPager = effectiveTotalCols > columns.length
  const canPrevCol = !loading && Boolean(onColPageChange) && safeColOffset > 0
  const canNextCol = !loading && Boolean(onColPageChange) && safeColOffset + columns.length < effectiveTotalCols
  const colStart = columns.length === 0 ? 0 : safeColOffset + 1
  const colEnd = Math.min(safeColOffset + columns.length, effectiveTotalCols)

  const colSpanCount = Math.max(1, visibleCols.length + 1)
  const isFilteringCols = colQuery.trim().length > 0
  const showToolbar = columns.length > 0 || Boolean(onToggleLabels) || showRowPager || showColPager

  const visibleRowIndices: number[] = []
  for (let i = range.startIndex; i < range.endIndex; i++) visibleRowIndices.push(i)

  return (
    <div className={`flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-paper text-ink ${className}`.trim()}>
      {sheetSelector ? <div className="shrink-0 border-b border-line bg-sunk">{sheetSelector}</div> : null}

      {showToolbar ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sunk px-2.5 py-1.5 text-xs">
          {columns.length > 0 ? (
            <div className="relative flex items-center">
              <Search size={12} aria-hidden className="pointer-events-none absolute left-2 text-mute" />
              <input
                type="search"
                value={colQuery}
                onChange={(e) => setColQuery(e.target.value)}
                aria-label="筛选列"
                placeholder="筛选列…"
                className="h-6 w-36 rounded-md border border-line bg-paper py-0 pl-6 pr-6 text-xs text-ink placeholder:text-mute focus:border-accent focus:outline-none sm:w-44"
              />
              {colQuery ? (
                <button
                  type="button"
                  aria-label="清空列筛选"
                  onClick={() => setColQuery("")}
                  className="absolute right-1 grid size-4 place-items-center rounded text-mute hover:bg-hover hover:text-ink"
                >
                  <X size={11} aria-hidden />
                </button>
              ) : null}
            </div>
          ) : null}

          <span className={`num text-[11px] whitespace-nowrap ${isFilteringCols ? "text-soft" : "text-mute"}`}>
            {isFilteringCols
              ? `${visibleCols.length}/${columns.length} 列`
              : `${effectiveTotalRows.toLocaleString()} 行 × ${effectiveTotalCols.toLocaleString()} 列`}
          </span>

          {loading ? <span role="status" className="text-[11px] text-mute whitespace-nowrap">加载中…</span> : null}

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {onToggleLabels ? (
              <div role="group" aria-label="值标签切换" className="inline-flex shrink-0 items-center rounded-md border border-line bg-sunk p-0.5 text-[11px]">
                <button
                  type="button"
                  aria-pressed={labelsMode !== "labels"}
                  disabled={loading}
                  onClick={() => onToggleLabels("raw")}
                  className={`rounded px-2 py-0.5 transition-colors ${labelsMode !== "labels" ? "bg-elevated font-medium text-ink shadow-card" : "text-soft hover:text-ink"}`}
                >
                  原码
                </button>
                <button
                  type="button"
                  aria-pressed={labelsMode === "labels"}
                  disabled={loading}
                  onClick={() => onToggleLabels("labels")}
                  className={`rounded px-2 py-0.5 transition-colors ${labelsMode === "labels" ? "bg-elevated font-medium text-ink shadow-card" : "text-soft hover:text-ink"}`}
                >
                  值标签
                </button>
              </div>
            ) : null}

            {showColPager ? (
              <div role="group" aria-label="列翻页" className="inline-flex shrink-0 items-center gap-1">
                <button type="button" aria-label="上一批列" disabled={!canPrevCol} onClick={() => onColPageChange?.(Math.max(0, safeColOffset - safeColLimit))} className={PAGER_BTN}>
                  <ChevronLeft size={13} aria-hidden />
                </button>
                <span className="num text-[11px] text-mute whitespace-nowrap">列 {colStart}–{colEnd}/{effectiveTotalCols}</span>
                <button type="button" aria-label="下一批列" disabled={!canNextCol} onClick={() => onColPageChange?.(safeColOffset + safeColLimit)} className={PAGER_BTN}>
                  <ChevronRight size={13} aria-hidden />
                </button>
              </div>
            ) : null}

            {showRowPager ? (
              <div role="group" aria-label="行分页" className="inline-flex shrink-0 items-center gap-1">
                <select
                  aria-label="每页行数"
                  value={safePageSize}
                  disabled={loading || !onPageChange}
                  onChange={(e) => {
                    const nextSize = Number(e.target.value)
                    if (Number.isFinite(nextSize) && nextSize > 0) onPageChange?.(0, nextSize)
                  }}
                  className="h-6 rounded border border-line bg-paper px-1.5 text-[11px] tabular-nums text-ink focus:border-accent focus:outline-none disabled:opacity-45"
                >
                  {pageSizeOptions.map((size) => (
                    <option key={size} value={size}>{size} 行/页</option>
                  ))}
                </select>
                <button type="button" aria-label="上一页" disabled={!canPrevPage} onClick={() => onPageChange?.(Math.max(0, safeRowOffset - safePageSize), safePageSize)} className={PAGER_BTN}>
                  <ChevronLeft size={13} aria-hidden />
                </button>
                <span className="num px-0.5 text-[11px] text-soft whitespace-nowrap">{currentPage} / {totalPages}</span>
                <button type="button" aria-label="下一页" disabled={!canNextPage} onClick={() => onPageChange?.(safeRowOffset + safePageSize, safePageSize)} className={PAGER_BTN}>
                  <ChevronRight size={13} aria-hidden />
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        tabIndex={0}
        role="region"
        aria-label={ariaLabel}
        onScroll={(e) => setScrollState({ key: pageKey, top: e.currentTarget.scrollTop })}
        className="thin-scroll min-h-0 min-w-0 flex-1 overflow-auto bg-paper outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <table className="w-full border-separate border-spacing-0 text-[12px] text-ink">
          <thead>
            <tr>
              <th scope="col" className="sticky top-0 left-0 z-20 w-12 border-b border-r border-line bg-sunk px-2 py-1 text-right text-[11px] font-medium tabular-nums text-mute select-none">
                #
              </th>
              {visibleCols.map((col) => {
                const label = variableLabels && Object.hasOwn(variableLabels, col.name) ? variableLabels[col.name] : undefined
                return (
                  <th
                    key={`${col.origIdx}:${col.name}`}
                    scope="col"
                    title={label ? `${col.name} — ${label}` : col.name}
                    className="sticky top-0 z-10 border-b border-r border-line bg-sunk px-2.5 py-1 text-left text-[12px] font-medium whitespace-nowrap text-ink last:border-r-0"
                  >
                    {col.name}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {columns.length > 0 && visibleCols.length === 0 ? (
              <tr><td colSpan={1} className="px-4 py-8 text-center text-xs text-mute">没有匹配的列</td></tr>
            ) : loadedRowCount === 0 ? (
              <tr><td colSpan={colSpanCount} className="px-4 py-8 text-center text-xs text-mute">{loading ? "正在加载数据…" : "暂无数据"}</td></tr>
            ) : (
              <>
                {range.topSpacer > 0 ? (
                  <tr aria-hidden="true" data-virtual-spacer="top">
                    <td colSpan={colSpanCount} style={{ height: range.topSpacer, padding: 0, border: 0 }} />
                  </tr>
                ) : null}
                {visibleRowIndices.map((rowIdx) => {
                  const displayRowNum = safeRowOffset + rowIdx + 1
                  return (
                    <tr key={displayRowNum} data-row-index={safeRowOffset + rowIdx} style={{ height: safeRowHeight }} className="hover:bg-sunk/60">
                      <td className="sticky left-0 z-[5] w-12 border-b border-r border-line bg-sunk px-2 py-0 text-right text-[11px] tabular-nums num text-mute select-none whitespace-nowrap">
                        {displayRowNum}
                      </td>
                      {visibleCols.map((col) => {
                        const rowObj = objectRows !== undefined ? objectRows[rowIdx] : undefined
                        const raw = objectRows !== undefined
                          ? rowObj && Object.hasOwn(rowObj, col.name) ? rowObj[col.name] : undefined
                          : matrixRows?.[rowIdx]?.[col.origIdx]
                        const cell = formatGridCell(raw)
                        return (
                          <td
                            key={`${col.origIdx}:${col.name}`}
                            data-null={cell.isNull ? "true" : undefined}
                            data-numeric={cell.isNumeric ? "true" : undefined}
                            title={!cell.isNull && cell.text.length > 28 ? cell.text : undefined}
                            className={`border-b border-r border-line px-2.5 py-0 align-middle whitespace-nowrap last:border-r-0 ${
                              cell.isNumeric ? "text-right tabular-nums num text-ink" : cell.isNull ? "text-mute" : "text-ink"
                            }`}
                          >
                            <span className="block max-w-[280px] truncate">{cell.text}</span>
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
                {range.bottomSpacer > 0 ? (
                  <tr aria-hidden="true" data-virtual-spacer="bottom">
                    <td colSpan={colSpanCount} style={{ height: range.bottomSpacer, padding: 0, border: 0 }} />
                  </tr>
                ) : null}
              </>
            )}
          </tbody>
        </table>
      </div>

      {truncatedNote ? <div className="shrink-0 border-t border-line bg-sunk px-3 py-1.5 text-[11px] text-mute">{truncatedNote}</div> : null}
    </div>
  )
}
