import type { StructuredPreviewExcel } from "../../../../packages/contract/src"

/** 内存缓存 Excel 结构化预览（按工作区+作用域+路径+工作表+版本/时间戳，附 TTL 与容量上限）。 */
const excelPreviewCache = new Map<string, { value: StructuredPreviewExcel; cachedAt: number }>()
export const MAX_EXCEL_CACHE = 32
export const EXCEL_CACHE_TTL_MS = 5 * 60 * 1000

export function clearPreviewCache() {
  excelPreviewCache.clear()
}

export function excelPreviewCacheSize() {
  return excelPreviewCache.size
}

export function buildExcelCacheKey(
  workspaceId: string,
  previewScope: string,
  title: string,
  sheet?: string,
  version?: string | number,
): string {
  return `${workspaceId}\0${previewScope}\0${title}\0${sheet ?? ""}\0${version ?? ""}`
}

export function getExcelCache(key: string, now = Date.now()): StructuredPreviewExcel | undefined {
  const entry = excelPreviewCache.get(key)
  if (!entry) return undefined
  if (now - entry.cachedAt > EXCEL_CACHE_TTL_MS) {
    excelPreviewCache.delete(key)
    return undefined
  }
  excelPreviewCache.delete(key)
  excelPreviewCache.set(key, entry)
  return entry.value
}

export function setExcelCache(key: string, value: StructuredPreviewExcel, now = Date.now()) {
  for (const [k, entry] of excelPreviewCache) {
    if (now - entry.cachedAt > EXCEL_CACHE_TTL_MS) excelPreviewCache.delete(k)
  }
  if (excelPreviewCache.has(key)) excelPreviewCache.delete(key)
  excelPreviewCache.set(key, { value, cachedAt: now })
  while (excelPreviewCache.size > MAX_EXCEL_CACHE) {
    const oldest = excelPreviewCache.keys().next().value
    if (oldest === undefined) break
    excelPreviewCache.delete(oldest)
  }
}
