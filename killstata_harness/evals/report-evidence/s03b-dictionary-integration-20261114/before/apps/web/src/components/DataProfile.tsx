import { ChevronDown, FileSpreadsheet, LoaderCircle } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type { DataProfileColumn, DataProfileProjection, DataProfileResponse, DataProfileValue, FileEntry } from "../../../../packages/contract/src"
import { watchDataProfile } from "../data-profile"
import { tidyPaths } from "../hygiene"
import { isCurrentFilesGeneration, useStore } from "../store"
import { ReadConfirm } from "./ReadConfirm"

export type DataProfileViewState = { kind: "pending" } | { kind: "ready"; response: Extract<DataProfileResponse, { status: "ready" }> }
  | { kind: "failed"; message: string } | { kind: "needs_confirmation" } | { kind: "unsupported" } | { kind: "demo" }
const number = (v: number | null | undefined) => typeof v === "number" && Number.isFinite(v) ? new Intl.NumberFormat("zh-CN", Number.isSafeInteger(v) ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 6 }).format(v === 0 ? 0 : v) : "未知"
const text = (v: unknown) => typeof v === "string" ? tidyPaths(v) : "未知"
const short = (v: string, maximum = 160) => text(v).slice(0, maximum) + (v.length > maximum ? "…" : "")
const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${number(n / 1024)} KB` : `${number(n / 1048576)} MB`
const value = (v: DataProfileValue) => v.value === null ? "缺失" : typeof v.value === "number" ? number(v.value) : typeof v.value === "boolean" ? v.value ? "是" : "否" : short(v.value) + (v.truncated ? "…" : "")
const precisionReasons = { integer_out_of_int64: "整数超出支持范围", float64_precision_loss: "浮点转换会丢失有效位", float64_underflow: "非零值过小，转换会变为零" }
const kinds: Record<DataProfileColumn["logicalType"], string> = { numeric: "数值", text: "文本", date: "日期", bool: "布尔", other: "其他" }
const action = "rounded-md border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"

function Counts({ values }: { values: [string, number | string | null | undefined][] }) {
  return <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs leading-relaxed">{values.map(([label, count]) => <div key={label} className="min-w-0"><dt className="text-mute">{label}</dt><dd className="num break-words text-soft">{typeof count === "string" ? text(count) : number(count)}</dd></div>)}</dl>
}
function Column({ column: c }: { column: DataProfileColumn }) {
  const diag = c.readDiagnostics, summary = c.numeric
  return <details className="rounded-lg border border-line bg-card p-2.5">
    <summary className="cursor-pointer break-all text-[13px] font-medium">{text(c.name)} <span className="font-normal text-mute">· {kinds[c.logicalType]}</span></summary>
    <div className="mt-2 space-y-2.5">
      <Counts values={[["参与统计", c.observed], ["缺失", c.missing], ["非有限值", c.nonFinite], ["不同非缺失值", c.uniqueNonMissing], ["保留前导零", c.leadingZeroRetainedCount], ["常量列", c.constant === null ? "未知" : c.constant ? "是" : "否"]]} />
      {summary ? <><Counts values={[["有效数值", summary.n], ["最小值", summary.min], ["下四分位数", summary.q25], ["中位数", summary.median], ["上四分位数", summary.q75], ["最大值", summary.max], ["均值", summary.mean], ["标准差", summary.std]]} /><p className="text-xs text-mute">分位数、均值和标准差为浮点近似值。</p></> : null}
      {c.topValues.length ? <div><p className="text-xs font-medium text-soft">常见值（最多五项）</p><ul className="mt-1 space-y-0.5 text-xs text-soft">{c.topValues.map((v, i) => <li key={i} className="break-all">{value(v)} <span className="text-mute">· {number(v.count)} 次{v.truncated ? " · 示例已截断" : ""}</span></li>)}</ul></div> : null}
      <div className="space-y-1 rounded-md bg-sunk p-2 text-xs text-soft">
        <p className="font-medium">读取诊断（全表）</p>
        {diag.precisionPreservedAsText ? <p className="break-words text-warn">为保留精度，本列按文本保留；{number(diag.precisionPreservedAsText.count)} 个值：{diag.precisionPreservedAsText.reasons.map(r => precisionReasons[r]).join("；")}。计算前请明确转换方式。</p> : null}
        <Counts values={[["缺失标记", diag.naMarkers], ["文本型数字", diag.textNumbers], ["清理空白", diag.trimmedWhitespace], ["数值按文本读", diag.numericCellsAsText]]} />
        {diag.labels?.length ? <p className="break-all">原表标签：{diag.labels.slice(0, 3).map(v => short(v)).join("；")}{diag.labels.length > 3 ? "（仅展示前三项）" : ""}</p> : null}
        {diag.unparsed ? <div><p>保留为文本的未解析值：{number(diag.unparsed.count)}</p><ul>{diag.unparsed.examples.map((v, i) => <li key={i} className="break-all">{short(v)}</li>)}</ul>{diag.unparsed.exampleSummary.truncated || diag.unparsed.exampleSummary.omitted ? <p className="text-mute">示例截断 {number(diag.unparsed.exampleSummary.truncated)} 项，省略 {number(diag.unparsed.exampleSummary.omitted)} 项</p> : null}</div> : null}
      </div>
    </div>
  </details>
}
function ReadSummary({ profile: p }: { profile: DataProfileProjection }) {
  const spec = p.effectiveReadSpec, markers = Array.isArray(spec.naMarkers) ? spec.naMarkers.filter((v): v is string => typeof v === "string") : undefined
  return <details className="rounded-lg border border-line bg-card p-2.5 text-xs leading-relaxed text-soft">
    <summary className="cursor-pointer font-medium">当前读取方式</summary>
    <div className="mt-1.5 space-y-1">
      <p>{p.readDiagnostics.confirmedByUser ? "读取方式已由你确认" : "读取方式未由你确认，当前使用实际默认设置"}</p>
      {typeof spec.sheet === "string" ? <p className="break-all">工作表：{text(spec.sheet)}</p> : null}
      <p>表头 {typeof spec.headerRows === "number" ? number(spec.headerRows) : "未知"} 行；末尾注释 {typeof spec.footerRows === "number" ? number(spec.footerRows) : "未知"} 行</p>
      {typeof spec.encoding === "string" ? <p>文本编码：{text(spec.encoding)}</p> : null}
      {markers ? <p className="break-all">{markers.length ? <>按缺失处理的文本：{markers.slice(0, 8).map(v => v ? `“${short(v)}”` : "空文本").join("、")}{markers.length > 8 ? ` 等 ${number(markers.length)} 项` : ""}</> : "未启用文本缺失标记"}</p> : <p>文本缺失标记：未知</p>}
      <p>读取时跳过空白行：{number(p.table.droppedEmptyRows)}</p>
      <p className="break-all text-mute">文件版本 {p.inputSHA256.slice(0, 12)} · 读法版本 {p.readSpecHash.slice(0, 12)}</p>
    </div>
  </details>
}

/** 纯视图供实际卡片与状态画廊共用；不发请求，不确认变量语义。 */
export function DataProfileView({ state, onRetry, onConfirm, columnNames, selectedColumn = "", onColumnChange }: {
  state: DataProfileViewState; onRetry?: () => void; onConfirm?: () => void
  columnNames?: string[]; selectedColumn?: string; onColumnChange?: (column: string) => void
}) {
  if (state.kind === "pending") return <p role="status" className="flex items-center gap-1.5 text-xs text-soft"><LoaderCircle size={13} className="spin shrink-0" aria-hidden />正在生成数据画像…</p>
  if (state.kind === "demo") return <p className="text-xs leading-relaxed text-mute">录制演示只供查看，请使用自己的模型入口查看本地数据画像。</p>
  if (state.kind === "unsupported") return <p className="text-xs leading-relaxed text-mute">暂不支持这种格式的数据画像；文件仍可用于研究。</p>
  if (state.kind === "needs_confirmation") return <div className="space-y-2 text-xs text-soft"><p>先确认读取方式，再生成数据画像。</p>{onConfirm ? <button className={action} onClick={onConfirm}>确认读取方式</button> : <p>请点击输入框上方的“待确认”文件。</p>}</div>
  if (state.kind === "failed") return <div className="space-y-2"><p role="alert" className="break-words text-xs text-danger">{text(state.message)}</p>{onRetry ? <button className={action} onClick={onRetry}>重试</button> : null}</div>
  const p = state.response.profile, scope = p.scope
  return <div className="min-w-0 space-y-3 text-[13px]">
    <div className="space-y-1 rounded-lg border border-line bg-card p-2.5">
      <p className="num font-semibold">{number(p.table.rows)} 行 × {number(p.table.columns)} 列</p>
      <p className={`text-xs ${scope.kind === "sample" ? "text-warn" : "text-soft"}`}>{scope.kind === "full" ? `全量统计：${number(scope.observedRows)} 行` : `抽样统计：${number(scope.observedRows)} / ${number(scope.populationRows)} 行`}</p>
      <p className="text-xs leading-relaxed text-mute">来源尚未独立核对；变量含义和单位仍待确认。</p>
      {scope.kind === "sample" ? <p className="text-xs leading-relaxed text-warn">下列分布、键与时间检查仅覆盖抽样，不能确认全表唯一性或总体范围。</p> : null}
    </div>
    <ReadSummary profile={p} />
    {p.readDiagnostics.warnings.length ? <div className="space-y-1 rounded-lg bg-warn-soft p-2.5 text-xs leading-relaxed text-warn"><p className="font-medium">读取提示（全表）</p>{p.readDiagnostics.warnings.map((v, i) => <p key={i} className="break-all">{short(v)}</p>)}{p.readDiagnostics.warningSummary.truncated || p.readDiagnostics.warningSummary.omitted ? <p>提示截断 {number(p.readDiagnostics.warningSummary.truncated)} 项，省略 {number(p.readDiagnostics.warningSummary.omitted)} 项</p> : null}</div> : null}
    {onColumnChange && columnNames?.length ? <label className="flex min-w-0 flex-col gap-1 text-xs text-soft">查看列<select aria-label="查看列" className="min-w-0 max-w-full rounded-md border border-line bg-card px-2 py-1.5 text-ink" value={selectedColumn} onChange={e => onColumnChange(e.target.value)}><option value="">全部列（每次最多展示20列）</option>{columnNames.map(name => <option key={name} value={name}>{text(name)}</option>)}</select></label> : null}
    {p.columns ? <section aria-label="列分布" className="space-y-2"><h4 className="text-xs font-semibold">列分布{selectedColumn ? "（所选列）" : ""}</h4>{p.columns.slice(0, 20).map(c => <Column key={c.name} column={c} />)}{p.columns.length > 20 ? <p className="text-xs text-mute">仅展示前20列，请按列查看其余内容。</p> : null}</section> : null}
    {p.keyCandidates?.length ? <section aria-label="候选键" className="space-y-2"><h4 className="text-xs font-semibold">候选键</h4>{p.keyCandidates.map((key, i) => <div key={i} className="space-y-1 rounded-lg border border-line bg-card p-2.5 text-xs text-soft"><p className="break-all font-medium">{key.columns.map(text).join(" + ")}</p><p>{scope.kind === "full" && key.fullTableUnique === true ? "全表值唯一，实体含义仍待确认" : scope.kind === "sample" && key.fullTableUnique !== false || key.fullTableUnique === null ? "仅抽样，未确认全表唯一" : "观察到缺失或重复，不自动去重"}</p><Counts values={[["键缺失行", key.nullKeyRows], ["重复行", key.duplicateRows], ["不同非缺失键", key.distinctNonNullKeys]]} /></div>)}</section> : null}
    {p.timeCoverage?.length ? <section aria-label="时间覆盖" className="space-y-2"><h4 className="text-xs font-semibold">观测时间覆盖</h4>{p.timeCoverage.map(t => <div key={t.column} className="space-y-1 rounded-lg border border-line bg-card p-2.5 text-xs text-soft"><p className="break-all font-medium">{text(t.column)}</p><Counts values={[["最早观测", t.min], ["最晚观测", t.max], ["观测期数", t.uniquePeriods], ["未解析", t.unparsed]]} />{t.encoding === "unparsed" ? <p>尚未识别时间格式，不自动转换。</p> : null}{Object.keys(t.monthDayCounts).length ? <p className="break-all text-mute">观测月日：{Object.entries(t.monthDayCounts).slice(0, 8).map(([day, n]) => `${text(day)}（${number(n)}）`).join("、")}{Object.keys(t.monthDayCounts).length > 8 ? "（仅展示前八项）" : ""}</p> : null}</div>)}</section> : null}
    {p.suspicions?.length ? <section aria-label="待核对线索" className="space-y-1 rounded-lg bg-warn-soft p-2.5 text-xs leading-relaxed text-warn"><h4 className="font-semibold">待核对线索</h4>{p.suspicions.map((s, i) => <p key={i} className="break-all">{text(s.column)}：{s.code === "mixed_reporting_dates" ? "观测到多个报告月日，请核对是否混有不同报告期。" : "单位文字与数值量级提示可能存在不同口径，请核对单位。"}这里只提示疑点，不自动改变数据。</p>)}</section> : null}
  </div>
}

/** Canvas数据页的一张文件卡。所有状态都绑定当前文件请求代次。 */
export function DataProfileCard({ workspaceId, file }: { workspaceId: string; file: FileEntry }) {
  const generation = useStore(s => s.filesGeneration), demo = useStore(s => s.readOnlyDemo)
  const [open, setOpen] = useState(false), [retry, setRetry] = useState(0), [confirming, setConfirming] = useState(false)
  const [selection, setSelection] = useState({ generation, column: "" }), [names, setNames] = useState<{ generation: number; names: string[] }>({ generation, names: [] })
  const [view, setView] = useState<{ generation: number; state: DataProfileViewState }>({ generation, state: { kind: "pending" } })
  const selected = selection.generation === generation ? selection.column : "", region = useId()
  const cancel = useRef<() => void>(() => {}), serial = useRef(0), job = useRef<{ generation: number; id: string } | undefined>(undefined)
  const supported = /\.(csv|tsv|xls[xm]?)$/i.test(file.path)
  useEffect(() => {
    if (!open || demo || !supported) return
    const request = ++serial.current
    setView({ generation, state: { kind: "pending" } })
    const stop = watchDataProfile({ workspaceId, inputName: file.path, ...(job.current?.generation === generation ? { jobId: job.current.id } : {}), columns: selected ? [selected] : undefined,
      isCurrent: () => request === serial.current && isCurrentFilesGeneration(workspaceId, generation),
      onResponse(response) {
        job.current = { generation, id: response.jobId }
        if (response.status === "ready") {
          if (!selected) setNames({ generation, names: response.profile.columns?.map(c => c.name) ?? [] })
          setView({ generation, state: { kind: "ready", response } })
        } else if (response.status === "failed") setView({ generation, state: { kind: "failed", message: response.message } })
      },
      onError(error) { setView({ generation, state: (error as { code?: string })?.code === "inputs_unconfirmed" ? { kind: "needs_confirmation" } : { kind: "failed", message: "暂时无法获取数据画像，请重试。" } }) },
    })
    cancel.current = stop
    return stop
  }, [workspaceId, file.path, generation, open, demo, supported, selected, retry])
  const toggle = () => { cancel.current(); job.current = undefined; if (!open) { setView({ generation, state: { kind: "pending" } }); setSelection({ generation, column: "" }); setNames({ generation, names: [] }) }; setOpen(!open) }
  const state: DataProfileViewState = demo ? { kind: "demo" } : !supported ? { kind: "unsupported" } : view.generation === generation ? view.state : { kind: "pending" }
  return <article className="min-w-0 rounded-lg border border-line bg-card">
    <button aria-label={`数据画像：${file.path}`} aria-expanded={open} aria-controls={region} onClick={toggle} className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-soft hover:bg-hover">
      <FileSpreadsheet size={14} aria-hidden className="shrink-0 text-mute" /><span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span><span className="shrink-0 text-[11px] text-mute">{size(file.size)}</span><span className="shrink-0 text-xs">{open ? "收起" : "查看画像"}</span><ChevronDown size={13} aria-hidden className={`shrink-0 ${open ? "rotate-180" : ""}`} />
    </button>
    {open ? <div id={region} role="region" aria-label={`数据画像详情：${file.path}`} className="min-w-0 border-t border-line p-2.5">
      <DataProfileView state={state} onRetry={() => { cancel.current(); job.current = undefined; setView({ generation, state: { kind: "pending" } }); setRetry(n => n + 1) }}
        onConfirm={file.read?.status === "needs_confirmation" || file.read?.status === "confirmed" ? () => setConfirming(true) : undefined}
        columnNames={names.generation === generation ? names.names : []} selectedColumn={selected}
        onColumnChange={column => { cancel.current(); setView({ generation, state: { kind: "pending" } }); setSelection({ generation, column }) }} />
    </div> : null}
    {confirming ? <ReadConfirm name={file.path} onClose={() => setConfirming(false)} /> : null}
  </article>
}
