import { Download, LoaderCircle, Table2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { ReportPreset } from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"
import {
  exportTable1,
  listTable1,
  type Table1ExportFormat,
  type Table1ExportRequest,
  type WorkspaceTable1Item,
} from "../lib/table1-api"

export type Table1PanelProps = {
  workspaceId: string
  preset?: ReportPreset
  decimals?: number
  refreshKey?: number
  initialItems?: WorkspaceTable1Item[]
  onList?: (workspaceId: string, signal?: AbortSignal) => Promise<WorkspaceTable1Item[]>
  onExport?: (workspaceId: string, payload: Table1ExportRequest) => Promise<unknown>
}

const EXPORT_BUTTONS: ReadonlyArray<{ fmt: Table1ExportFormat; label: string }> = [
  { fmt: "docx", label: "Word" },
  { fmt: "tex", label: "LaTeX" },
  { fmt: "md", label: "Markdown" },
  { fmt: "xlsx", label: "Excel" },
]

function fmtNum(value: number | null | undefined, decimals: number): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—"
  const cleaned = Object.is(value, -0) ? 0 : value
  const text = cleaned.toFixed(decimals)
  return text.startsWith("-") && Number(text) === 0 ? (0).toFixed(decimals) : text
}

function fmtInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—"
  return Math.round(value).toLocaleString()
}

function stars(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p) || p < 0 || p > 1) return ""
  if (p < 0.01) return "***"
  if (p < 0.05) return "**"
  if (p < 0.1) return "*"
  return ""
}

export function Table1Panel({
  workspaceId,
  preset = "default",
  decimals = 3,
  refreshKey = 0,
  initialItems,
  onList,
  onExport,
}: Table1PanelProps) {
  const demo = isDemoReadOnly()
  const [items, setItems] = useState<WorkspaceTable1Item[]>(() => initialItems ?? [])
  const [selectedId, setSelectedId] = useState<string>(() => initialItems?.[0]?.id ?? "")
  const [exporting, setExporting] = useState<Table1ExportFormat | null>(null)
  const [error, setError] = useState("")

  const wsRef = useRef(workspaceId)
  const prevWsRef = useRef(workspaceId)
  wsRef.current = workspaceId
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    void refreshKey
    const wsChanged = prevWsRef.current !== workspaceId
    prevWsRef.current = workspaceId
    if (wsChanged) {
      setExporting(null)
      setError("")
    }
    if (initialItems !== undefined && !onList) {
      setItems(initialItems)
      setSelectedId((prev) => (initialItems.some((it) => it.id === prev) ? prev : (initialItems[0]?.id ?? "")))
      return
    }
    if (wsChanged) {
      setItems([])
      setSelectedId("")
    }
    if (demo) {
      setItems([])
      setSelectedId("")
      return
    }
    const targetWs = workspaceId
    const ctrl = new AbortController()
    const loader = onList ?? listTable1
    setError("")
    void (async () => {
      try {
        const next = await loader(targetWs, ctrl.signal)
        if (ctrl.signal.aborted || !mountedRef.current || wsRef.current !== targetWs) return
        setItems(next)
        setSelectedId((prev) => (next.some((it) => it.id === prev) ? prev : (next[0]?.id ?? "")))
      } catch {
        // Table 1 属于增强预览：静默失败避免阻断论文三线表主流程
      }
    })()
    return () => ctrl.abort()
  }, [workspaceId, demo, refreshKey, initialItems, onList])

  const current = useMemo(
    () => items.find((it) => it.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  )

  if (!current) return null

  const t1 = current.table1
  const isBalance = t1.kind === "balance" && Array.isArray(t1.balanceRows) && t1.balanceRows.length > 0
  const safeDecimals = Math.min(8, Math.max(0, Math.round(decimals)))
  const controlLabel = t1.controlLabel || "对照组"
  const treatedLabel = t1.treatedLabel || "处理组"

  const handleExport = async (fmt: Table1ExportFormat) => {
    if (exporting !== null) return
    const targetWs = workspaceId
    setError("")
    setExporting(fmt)
    try {
      const exporter = onExport ?? exportTable1
      await exporter(targetWs, {
        source: current.source,
        ...(current.deliveryId ? { deliveryId: current.deliveryId } : {}),
        path: current.path,
        format: fmt,
        preset,
        decimals: safeDecimals,
      })
    } catch (err: unknown) {
      if (mountedRef.current && wsRef.current === targetWs) {
        setError(err instanceof Error ? err.message : "导出失败")
      }
    } finally {
      if (mountedRef.current && wsRef.current === targetWs) {
        setExporting(null)
      }
    }
  }

  return (
    <section
      aria-label="描述统计与均衡表"
      data-testid="table1-panel"
      className="min-w-0 max-w-full space-y-2.5 rounded-xl border border-line bg-card p-3 shadow-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Table2 size={13} className="shrink-0 text-accent" aria-hidden />
          <h4 className="truncate text-xs font-semibold text-ink">{t1.title}</h4>
          <span className="num rounded bg-sunk px-1.5 py-0.5 text-[11px] text-soft">
            {isBalance
              ? `${treatedLabel} ${fmtInt(t1.nTreated)} / ${controlLabel} ${fmtInt(t1.nControl)}`
              : `N = ${fmtInt(t1.nobs)}`}
          </span>
        </div>
        {items.length > 1 ? (
          <select
            aria-label="切换描述统计表"
            value={current.id}
            onChange={(e) => {
              setSelectedId(e.target.value)
              setError("")
            }}
            className="max-w-full min-w-0 rounded border border-line bg-sunk px-2 py-0.5 text-[11px] text-ink outline-none focus:border-accent"
          >
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.deliveryTitle ? `${item.table1.title} · ${item.deliveryTitle}` : item.table1.title}
              </option>
            ))}
          </select>
        ) : null}
      </div>

      <div className="thin-scroll overflow-x-auto">
        {isBalance ? (
          <table className="ks-three-line w-full min-w-[320px] bg-card">
            <thead>
              <tr>
                <th className="whitespace-nowrap text-left">变量</th>
                <th className="whitespace-nowrap text-right">{controlLabel}</th>
                <th className="whitespace-nowrap text-right">{treatedLabel}</th>
                <th className="whitespace-nowrap text-right">均值差</th>
                <th className="whitespace-nowrap text-right">p 值</th>
                <th className="whitespace-nowrap text-right">SMD</th>
              </tr>
            </thead>
            <tbody>
              {t1.balanceRows!.map((row) => (
                <tr key={row.variable}>
                  <td className="whitespace-nowrap text-ink">{row.label}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.meanControl, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.meanTreated, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-ink">
                    {row.diff === null ? "—" : `${fmtNum(row.diff, safeDecimals)}${stars(row.pValue)}`}
                  </td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.pValue, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.smd, safeDecimals)}</td>
                </tr>
              ))}
              <tr className="ks-three-line-sep text-soft">
                <td className="whitespace-nowrap">样本量</td>
                <td className="num whitespace-nowrap text-right font-mono">{fmtInt(t1.nControl)}</td>
                <td className="num whitespace-nowrap text-right font-mono">{fmtInt(t1.nTreated)}</td>
                <td className="num whitespace-nowrap text-right font-mono">{fmtInt(t1.nobs)}</td>
                <td />
                <td />
              </tr>
              {t1.omnibusF !== null && t1.omnibusF !== undefined ? (
                <tr className="text-soft">
                  <td className="whitespace-nowrap">联合 F 检验</td>
                  <td />
                  <td />
                  <td className="num whitespace-nowrap text-right font-mono">F = {fmtNum(t1.omnibusF, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono">p = {fmtNum(t1.omnibusP, safeDecimals)}</td>
                  <td />
                </tr>
              ) : null}
            </tbody>
          </table>
        ) : (
          <table className="ks-three-line w-full min-w-[320px] bg-card">
            <thead>
              <tr>
                <th className="whitespace-nowrap text-left">变量</th>
                <th className="whitespace-nowrap text-right">N</th>
                <th className="whitespace-nowrap text-right">均值</th>
                <th className="whitespace-nowrap text-right">标准差</th>
                <th className="whitespace-nowrap text-right">最小值</th>
                <th className="whitespace-nowrap text-right">中位数</th>
                <th className="whitespace-nowrap text-right">最大值</th>
              </tr>
            </thead>
            <tbody>
              {t1.summaryRows.map((row) => (
                <tr key={row.variable}>
                  <td className="whitespace-nowrap text-ink">{row.label}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtInt(row.n)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-ink">{fmtNum(row.mean, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.sd, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.min, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.p50, safeDecimals)}</td>
                  <td className="num whitespace-nowrap text-right font-mono text-soft">{fmtNum(row.max, safeDecimals)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {t1.note ? <p className="text-[11px] leading-relaxed text-mute">{t1.note}</p> : null}
      {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {EXPORT_BUTTONS.map(({ fmt, label }) => (
          <button
            key={fmt}
            type="button"
            disabled={exporting !== null}
            onClick={() => void handleExport(fmt)}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-sunk px-2.5 text-[11px] font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45"
          >
            {exporting === fmt ? <LoaderCircle size={11} className="spin" aria-hidden /> : <Download size={11} aria-hidden />}
            <span>{exporting === fmt ? "导出中…" : label}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
