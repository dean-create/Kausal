export const DEFAULT_ROW_HEIGHT = 28
export const DEFAULT_VIEWPORT_HEIGHT = 420
export const DEFAULT_VIRTUAL_OVERSCAN = 6
export const GRID_PAGE_SIZES = [100, 250, 500] as const

export type VirtualRange = {
  startIndex: number
  endIndex: number
  topSpacer: number
  bottomSpacer: number
  totalHeight: number
}

export type FormattedGridCell = {
  text: string
  isNull: boolean
  isNumeric: boolean
}

const LEADING_ZERO_CODE_RE = /^[+-]?0\d/
const NUMERIC_GRID_RE =
  /^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?\*{0,3}(?:\s*\([^)]+\))?$/

/** O(1) 计算虚拟滚动可见行区间与上下占位高度，对非法/负数/NaN/0 行做安全夹紧。 */
export function computeVirtualRange(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = DEFAULT_VIRTUAL_OVERSCAN,
): VirtualRange {
  const safeTotal = Number.isFinite(totalRows) ? Math.max(0, Math.floor(totalRows)) : 0
  const safeRowHeight = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : DEFAULT_ROW_HEIGHT
  if (safeTotal === 0) {
    return { startIndex: 0, endIndex: 0, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 }
  }

  const safeViewport = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0
  const safeOverscan = Number.isFinite(overscan)
    ? Math.max(0, Math.floor(overscan))
    : DEFAULT_VIRTUAL_OVERSCAN
  const totalHeight = safeTotal * safeRowHeight
  const maxScroll = Math.max(0, totalHeight - safeViewport)
  const safeScroll = Number.isFinite(scrollTop)
    ? Math.min(Math.max(0, scrollTop), maxScroll)
    : scrollTop === Number.POSITIVE_INFINITY
      ? maxScroll
      : 0

  const firstVisible = Math.floor(safeScroll / safeRowHeight)
  const visibleEnd = Math.ceil((safeScroll + safeViewport) / safeRowHeight)
  const startIndex = Math.max(0, Math.min(safeTotal, firstVisible - safeOverscan))
  const endIndex = Math.max(startIndex, Math.min(safeTotal, visibleEnd + safeOverscan))

  return {
    startIndex,
    endIndex,
    topSpacer: startIndex * safeRowHeight,
    bottomSpacer: (safeTotal - endIndex) * safeRowHeight,
    totalHeight,
  }
}

/** 大小写不敏感子串过滤列名；空串或纯空白返回原数组引用避免不必要重算。 */
export function filterGridColumns(columns: readonly string[], query: string): string[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return columns as string[]
  return columns.filter((col) => col.toLowerCase().includes(needle))
}

/** 判断单元格是否为常规数值、百分比或带星号系数格式（排除前导零代码如 "0102"）。 */
export function isNumericGridCell(raw: unknown): boolean {
  if (typeof raw === "number") return Number.isFinite(raw)
  if (typeof raw === "bigint") return true
  if (typeof raw !== "string") return false
  const trimmed = raw.trim()
  if (!trimmed || LEADING_ZERO_CODE_RE.test(trimmed)) return false
  return NUMERIC_GRID_RE.test(trimmed)
}

/** 统一格式化数据单元格：null/undefined/空串/NaN 展示克制的 "—"。 */
export function formatGridCell(raw: unknown): FormattedGridCell {
  if (raw === null || raw === undefined) {
    return { text: "—", isNull: true, isNumeric: false }
  }
  if (typeof raw === "number") {
    if (Number.isNaN(raw)) return { text: "—", isNull: true, isNumeric: false }
    if (!Number.isFinite(raw)) return { text: String(raw), isNull: false, isNumeric: false }
    return { text: String(raw), isNull: false, isNumeric: true }
  }
  if (typeof raw === "bigint") {
    return { text: String(raw), isNull: false, isNumeric: true }
  }
  if (typeof raw === "string") {
    if (raw.trim() === "") return { text: "—", isNull: true, isNumeric: false }
    return { text: raw, isNull: false, isNumeric: isNumericGridCell(raw) }
  }
  if (typeof raw === "boolean") {
    return { text: raw ? "true" : "false", isNull: false, isNumeric: false }
  }
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime())
      ? { text: "—", isNull: true, isNumeric: false }
      : { text: raw.toISOString(), isNull: false, isNumeric: false }
  }
  try {
    const serialized = JSON.stringify(raw)
    if (serialized !== undefined) return { text: serialized, isNull: false, isNumeric: false }
  } catch {
    // fallback to String()
  }
  return { text: String(raw), isNull: false, isNumeric: false }
}
