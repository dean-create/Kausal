import { AlertTriangle, CheckCircle2, EyeOff, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { api, type InputProfile } from "../api"
import { useModalFocus } from "../focus"
import { tidyPaths } from "../hygiene"
import { refreshFiles, useStore } from "../store"

type Spec = { sheet: string; headerRows: number; nameRow: number; namesMode: "row" | "combine"; footerRows: number; textColumnIndexes: number[]; encoding?: string; useValueLabels?: boolean }
const field = "h-8 rounded-lg border border-line bg-transparent px-2 text-sm text-ink outline-none focus:border-accent"
const ENCODINGS = ["", "utf-8", "utf-8-sig", "gb18030", "gbk", "gb2312", "big5", "latin-1", "cp1252", "shift_jis", "euc-kr", "utf-16"]
const EXCEL_FORMATS = new Set(["xlsx", "xlsm", "xls", "spreadsheetml"])
const FORMAT_LABELS: Record<string, string> = {
  xlsx: "Excel 工作簿",
  xlsm: "Excel 宏工作簿",
  xls: "Excel 97-2003",
  spreadsheetml: "Excel 2003 XML",
  csv: "CSV 文本",
  tsv: "TSV 文本",
  dta: "Stata 数据",
  sav: "SPSS 数据",
  zsav: "SPSS 压缩数据",
  parquet: "Parquet 列存",
}

function initial(p: InputProfile, saved: any | null, sheetName?: string): Spec {
  const sheets = p.sheets
  const sh = sheets.find((s) => s.name === (sheetName ?? saved?.sheet)) ?? sheets.find((s) => !s.hidden) ?? sheets[0]!
  if (saved && saved.sheet === sh.name && !sheetName) return { sheet: sh.name, headerRows: saved.headerRows, nameRow: saved.nameRow ?? 1, namesMode: saved.namesMode ?? "row", footerRows: saved.footerRows ?? 0, textColumnIndexes: saved.textColumnIndexes ?? [], encoding: typeof saved.encoding === "string" ? saved.encoding : undefined, useValueLabels: typeof saved.useValueLabels === "boolean" ? saved.useValueLabels : undefined }
  const g = sh.guess
  return { sheet: sh.name, headerRows: g.headerRows, nameRow: g.nameRow, namesMode: g.namesMode, footerRows: g.footerRows, textColumnIndexes: sh.columns.filter((c) => c.leadingZero > 0).map((c) => c.index), encoding: typeof saved?.encoding === "string" ? saved.encoding : undefined, useValueLabels: typeof saved?.useValueLabels === "boolean" ? saved.useValueLabels : undefined }
}

/** 确认 Excel 的读取方式：工作表、表头占几行、用哪一行做列名、末尾几行是注释、哪些列按文本读（如代码）。 */
export function ReadConfirm({ name, onClose }: { name: string; onClose: () => void }) {
  const ws = useStore((s) => s.workspaceId)!
  const [prof, setProf] = useState<InputProfile>(); const [saved, setSaved] = useState<any>(null); const [err, setErr] = useState<string>()
  const [spec, setSpec] = useState<Spec>(); const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null); useModalFocus(box, onClose)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    const root = box.current
    if (!root) return
    const target = root.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled])')
    ;(target ?? root).focus()
  }, [])
  useEffect(() => {
    let cancelled = false
    setProf(undefined); setSaved(null); setSpec(undefined); setErr(undefined)
    api.inputProfile(ws, name)
      .then((r) => {
        if (cancelled) return
        setProf(r.profile); setSaved(r.spec)
        if (!r.profile.error) setSpec(initial(r.profile, r.spec))
      })
      .catch((e) => { if (!cancelled) setErr(tidyPaths(String(e?.message ?? e))) })
    return () => { cancelled = true }
  }, [ws, name])
  const sheet = prof?.sheets.find((s) => s.name === spec?.sheet)
  const names = useMemo(() => {
    if (!sheet || !spec) return []
    const cols = Math.max(sheet.cols, ...sheet.preview.map((r) => r.length))
    return Array.from({ length: cols }, (_, j) => {
      if (!spec.headerRows) return `col_${j + 1}`
      if (spec.namesMode === "combine") return sheet.preview.slice(0, spec.headerRows).map((r) => (r[j] ?? "").trim()).filter(Boolean).join("_") || `col_${j + 1}`
      return (sheet.preview[spec.nameRow - 1]?.[j] ?? "").trim() || `col_${j + 1}`
    })
  }, [sheet, spec])
  const set = (patch: Partial<Spec>) => setSpec((s) => ({ ...s!, ...patch }))
  const confirm = async () => {
    if (!spec) return
    setBusy(true); setErr(undefined)
    try {
      if (spec.encoding || spec.useValueLabels !== undefined) {
        await api.confirmInputRead(ws, {
          path: name,
          sheet: spec.sheet,
          headerRows: spec.headerRows,
          nameRow: spec.nameRow,
          namesMode: spec.namesMode,
          footerRows: spec.footerRows,
          textColumnIndexes: spec.textColumnIndexes,
          ...(spec.encoding ? { encoding: spec.encoding } : {}),
          ...(spec.useValueLabels !== undefined ? { useValueLabels: spec.useValueLabels } : {}),
        })
      } else {
        const { encoding: _e, useValueLabels: _u, ...excelSpec } = spec
        await api.saveReadSpec(ws, name, excelSpec)
      }
      await refreshFiles()
      if (mountedRef.current) onClose()
    } catch (e) {
      if (mountedRef.current) setErr(tidyPaths((e as Error).message))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }
  const isExcelFormat = EXCEL_FORMATS.has((prof?.format ?? "").toLowerCase())
  const formatLabel = prof?.format ? (FORMAT_LABELS[prof.format.toLowerCase()] ?? prof.format) : ""
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-3" role="dialog" aria-modal="true" aria-label={`确认数据读取方式：${name}`}>
      <button aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} tabIndex={-1} className="rise relative flex max-h-[92vh] w-full max-w-4xl min-w-0 flex-col overflow-hidden rounded-2xl border border-line bg-paper shadow-pop outline-none">
        <div className="flex items-start justify-between gap-2 border-b border-line px-5 pt-4 pb-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">确认数据读取方式</h2>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[13px] text-soft">
              <span className="font-mono text-ink break-words [overflow-wrap:anywhere]">{name}</span>
              {formatLabel ? <span className="rounded-full border border-line bg-sunk px-2 py-0.5 text-[11px] font-medium text-soft">{formatLabel}</span> : null}
            </p>
          </div>
          <button type="button" aria-label="关闭" onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink"><X size={16} aria-hidden /></button>
        </div>
        <div className="thin-scroll flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {!prof && !err ? <p className="text-sm text-mute">正在读取说明…</p> : null}
          {prof?.error ? <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">{tidyPaths(prof.error)}</p> : null}
          {prof?.warnings.length ? <ul className="space-y-1 rounded-xl border border-warn/30 bg-warn-soft px-3 py-2 text-[13px] text-warn">{prof.warnings.map((w) => <li key={w} className="flex gap-1.5"><AlertTriangle size={14} className="mt-0.5 shrink-0" />{tidyPaths(w)}</li>)}</ul> : null}
          {prof && spec && sheet ? (
            <>
              <fieldset>
                <legend className="mb-1.5 text-[13px] font-medium text-ink">工作表</legend>
                <div className="flex flex-wrap gap-1.5">
                  {prof.sheets.map((s) => (
                    <label key={s.name} className={`flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[13px] transition-colors ${s.name === spec.sheet ? "border-accent bg-accent-soft font-medium text-ink" : "border-line bg-card text-soft hover:border-line-strong hover:text-ink"}`}>
                      <input type="radio" name="sheet" className="sr-only" checked={s.name === spec.sheet} onChange={() => setSpec(initial(prof, saved, s.name))} />
                      {s.hidden ? <EyeOff size={13} aria-label="隐藏工作表" /> : null}<span>{s.name}</span><span className="num text-xs text-mute">{s.rows}×{s.cols}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              {sheet.guess.confidence === "low" ? (
                <p className="rounded-xl border border-warn/30 bg-warn-soft px-3 py-2 text-[13px] text-warn">自动判断：{sheet.guess.reason}</p>
              ) : null}
              <div className="flex flex-wrap items-end gap-x-4 gap-y-2 text-[13px]">
                <label className="flex flex-col gap-1">表头占几行<input type="number" min={0} max={10} value={spec.headerRows} className={`${field} w-20`} onChange={(e) => { const n = Math.max(0, Math.min(10, Number(e.target.value) || 0)); set({ headerRows: n, nameRow: Math.min(Math.max(1, spec.nameRow), Math.max(1, n)) }) }} /></label>
                {spec.headerRows ? (
                  <label className="flex flex-col gap-1">列名
                    <select className={field} value={spec.namesMode === "combine" ? "combine" : String(spec.nameRow)} onChange={(e) => e.target.value === "combine" ? set({ namesMode: "combine" }) : set({ namesMode: "row", nameRow: Number(e.target.value) })}>
                      {Array.from({ length: spec.headerRows }, (_, i) => <option key={i} value={i + 1}>用第 {i + 1} 行</option>)}
                      {spec.headerRows > 1 ? <option value="combine">把各行合并</option> : null}
                    </select>
                  </label>
                ) : null}
                <label className="flex flex-col gap-1">末尾注释行<input type="number" min={0} max={50} value={spec.footerRows} className={`${field} w-20`} onChange={(e) => set({ footerRows: Math.max(0, Math.min(50, Number(e.target.value) || 0)) })} /></label>
                {!isExcelFormat ? (
                  <label className="flex flex-col gap-1">编码（可选）
                    <select aria-label="编码" className={field} value={spec.encoding ?? ""} onChange={(e) => set({ encoding: e.target.value || undefined })}>
                      {ENCODINGS.map((enc) => <option key={enc || "auto"} value={enc}>{enc || "自动检测"}</option>)}
                    </select>
                  </label>
                ) : null}
                <span className="num pb-1.5 text-mute">数据共 {Math.max(0, sheet.rows - spec.headerRows - spec.footerRows)} 行{sheet.sampled ? "（只预览了前一部分）" : ""}</span>
              </div>
              <div className="thin-scroll max-h-[42vh] overflow-auto rounded-xl border border-line">
                <table className="w-full border-collapse text-[12.5px] tabular-nums">
                  <thead className="sticky top-0 z-10 bg-sunk"><tr className="bg-sunk"><th className="w-16 px-2.5 py-1.5 text-left font-normal whitespace-nowrap text-mute">行</th>{names.slice(0, 40).map((n, j) => (
                    <th key={j} className="min-w-24 border-l border-line px-2.5 py-1.5 text-left font-medium">
                      <div className="truncate" title={n}>{n}</div>
                      <label className="mt-0.5 flex items-center gap-1 font-normal text-mute"><input type="checkbox" checked={spec.textColumnIndexes.includes(j)} onChange={(e) => set({ textColumnIndexes: e.target.checked ? [...spec.textColumnIndexes, j] : spec.textColumnIndexes.filter((x) => x !== j) })} />按文本读</label>
                    </th>))}</tr></thead>
                  <tbody>{sheet.preview.map((r, i) => {
                    const header = i < spec.headerRows; const isName = header && spec.namesMode === "row" && i === spec.nameRow - 1
                    const footer = !sheet.sampled && i >= sheet.rows - spec.footerRows
                    return (
                      <tr key={i} className={header ? "bg-accent-soft/60" : footer ? "text-mute" : ""}>
                        <td className="px-2.5 py-1 whitespace-nowrap text-mute">{i + 1}{header ? <span className="ml-1 text-[11px] text-accent">{isName ? "列名" : "表头"}</span> : footer ? <span className="ml-1 text-[11px]">尾注</span> : null}</td>
                        {names.slice(0, 40).map((_, j) => <td key={j} className={`max-w-48 truncate border-l border-line px-2.5 py-1 ${isName ? "font-medium" : ""} ${footer ? "line-through" : ""}`} title={r[j] ?? ""}>{r[j] ?? ""}</td>)}
                      </tr>)
                  })}</tbody>
                </table>
              </div>
              {sheet.warnings.length ? <ul className="space-y-1 text-[13px] text-soft">{sheet.warnings.map((w) => <li key={w} className="flex gap-1.5"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" />{tidyPaths(w)}</li>)}</ul> : null}
            </>
          ) : null}
          {err ? <p role="alert" className="text-sm text-danger">{tidyPaths(err)}</p> : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">
          {saved ? <span className="mr-auto flex items-center gap-1.5 text-[13px] text-ok"><CheckCircle2 size={14} />已确认过，修改后以新设置为准</span> : null}
          <button type="button" onClick={onClose} className="rounded-xl border border-line bg-card px-3.5 py-1.5 text-sm text-soft hover:bg-hover hover:text-ink">稍后</button>
          <button type="button" disabled={!spec || busy || !!prof?.error} onClick={() => void confirm()} className="rounded-xl bg-accent px-3.5 py-1.5 text-sm font-medium text-accent-ink hover:opacity-90 disabled:opacity-50">确认读取方式</button>
        </div>
      </div>
    </div>
  )
}
