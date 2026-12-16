import { ChevronDown, ChevronRight, FileSpreadsheet, LoaderCircle } from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import type { DataProfileColumn, DataProfileProjection, DataProfileResponse, DataProfileValue, FileEntry, InputPreviewResponse } from "../../../../packages/contract/src"
import type { DataProfileSuspicionCode } from "../../../../packages/contract/src/data-profile"
import { api } from "../api"
import { watchDataProfile } from "../data-profile"
import { tidyPaths } from "../hygiene"
import { closeDrawer, isCurrentInputsGeneration, refreshFiles, setDraft, setPreview, useStore } from "../store"
import { ReadConfirm } from "./ReadConfirm"
import { DataDictionary } from "./DataDictionary"
import { previewKind } from "./preview-kind"

export type DataProfileViewState = { kind: "pending" } | { kind: "ready"; response: Extract<DataProfileResponse, { status: "ready" }> }
  | { kind: "failed"; message: string } | { kind: "needs_confirmation" } | { kind: "unsupported" } | { kind: "demo" }
const number = (v: number | null | undefined) => typeof v === "number" && Number.isFinite(v) ? new Intl.NumberFormat("zh-CN", Number.isSafeInteger(v) ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 6 }).format(v === 0 ? 0 : v) : "未知"
const yearOrNumber = (v: number | null | undefined) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1000 && v <= 9999 ? String(v) : number(v)
const text = (v: unknown) => typeof v === "string" ? tidyPaths(v) : "未知"
const short = (v: string, maximum = 160) => text(v).slice(0, maximum) + (v.length > maximum ? "…" : "")
const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
const value = (v: DataProfileValue) => v.value === null ? "缺失" : typeof v.value === "number" ? number(v.value) : typeof v.value === "boolean" ? v.value ? "是" : "否" : short(v.value) + (v.truncated ? "…" : "")
const precisionReasons = { integer_out_of_int64: "整数超出支持范围", float64_precision_loss: "浮点转换会丢失有效位", float64_underflow: "非零值过小，转换会变为零" }
const suspicionMessages: Record<DataProfileSuspicionCode, string> = {
  mixed_reporting_dates: "观测到多个报告月日，请核对是否混有不同报告期。",
  possible_mixed_scale: "单位文字与数值量级提示可能存在不同口径，请核对单位。",
  numeric_sentinel_codes: "观测到常见数值占位编码，请核对是否应按缺失值处理。",
  extreme_outliers: "观测到极端离群值或显著偏态分布，请核对是否为录入错误或真实极端值。",
  panel_time_gap: "时间序列或个体观测存在年份断点，请核对面板连续性。",
  constant_or_near_constant: "该列几乎无变化或全为缺失，可能无法提供有效识别变异。",
  entity_id_drift: "实体标识存在空白或大小写不一致线索，请核对匹配前是否需要规范化。",
}
const kinds: Record<DataProfileColumn["logicalType"], string> = { numeric: "数值", text: "文本", date: "日期", bool: "布尔", other: "其他" }
const action = "rounded-md border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"

function Counts({ values, cols = 2 }: { values: [string, number | string | null | undefined][]; cols?: 2 | 3 }) {
  return <dl className={`grid gap-x-3 gap-y-1 text-xs leading-relaxed ${cols === 3 ? "grid-cols-3" : "grid-cols-2"}`}>{values.map(([label, count]) => <div key={label} className="min-w-0"><dt className="text-mute">{label}</dt><dd className="num break-words text-soft">{typeof count === "string" ? text(count) : number(count)}</dd></div>)}</dl>
}
function Column({ column: c }: { column: DataProfileColumn }) {
  const diag = c.readDiagnostics, summary = c.numeric
  const denom = Number.isFinite(c.observed) && c.observed > 0 ? c.observed : 0
  const miss = Number.isFinite(c.missing) && c.missing > 0 ? c.missing : 0
  const fillPct = denom > 0 ? Math.max(0, Math.min(100, ((denom - miss) / denom) * 100)) : 0
  const hasMiss = miss > 0
  const baseStats: [string, number | string | null | undefined][] = [
    ["参与统计", c.observed],
    ["缺失", c.missing],
    ...(c.nonFinite !== 0 ? [["非有限值", c.nonFinite] as [string, number | null]] : []),
    ["不同非缺失值", c.uniqueNonMissing],
    ...(c.leadingZeroRetainedCount !== 0 ? [["保留前导零", c.leadingZeroRetainedCount] as [string, number | null]] : []),
    ["常量列", c.constant === null ? "未知" : c.constant ? "是" : "否"],
  ]
  const diagCounts = (
    [
      ["缺失标记", diag.naMarkers],
      ["文本型数字", diag.textNumbers],
      ["清理空白", diag.trimmedWhitespace],
      ["数值按文本读", diag.numericCellsAsText],
    ] as [string, number | null | undefined][]
  ).filter(([, count]) => typeof count === "number" && count > 0)
  const showReadDiag = diagCounts.length > 0 || !!diag.precisionPreservedAsText || !!diag.labels?.length || !!diag.unparsed
  return <details className="group">
    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-[12.5px] hover:bg-hover [&::-webkit-details-marker]:hidden">
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <ChevronRight size={13} aria-hidden className="shrink-0 text-mute transition-transform group-open:rotate-90" />
        <span className="min-w-0 truncate font-medium text-ink" title={text(c.name)}>{text(c.name)}</span>
        <span className="shrink-0 rounded bg-sunk px-1.5 py-px text-[10.5px] text-mute">{kinds[c.logicalType]}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <span aria-hidden className="h-1.5 w-9 overflow-hidden rounded-full bg-hover">
          <span className={`block h-full rounded-full ${hasMiss ? "bg-warn" : "bg-ok/70"}`} style={{ width: `${fillPct.toFixed(0)}%` }} />
        </span>
        <span className={`num w-14 text-right text-[11px] ${hasMiss ? "font-medium text-warn" : "text-mute"}`}>
          {hasMiss ? `缺 ${number(miss)}` : "100%"}
        </span>
      </span>
    </summary>
    <div className="space-y-2.5 border-t border-line bg-sunk/50 px-3 py-2.5">
      <Counts values={baseStats} />
      {summary ? <><Counts values={[["有效数值", summary.n], ["最小值", summary.min], ["下四分位数", summary.q25], ["中位数", summary.median], ["上四分位数", summary.q75], ["最大值", summary.max], ["均值", summary.mean], ["标准差", summary.std]]} /><p className="text-xs text-mute">分位数、均值和标准差为浮点近似值。</p></> : null}
      {c.topValues.length ? <div><p className="text-xs font-medium text-soft">常见值（最多五项）</p><ul className="mt-1 space-y-0.5 text-xs text-soft">{c.topValues.map((v, i) => <li key={i} className="break-all">{value(v)} <span className="text-mute">· {number(v.count)} 次{v.truncated ? " · 示例已截断" : ""}</span></li>)}</ul></div> : null}
      {showReadDiag ? (
        <div className="space-y-1 rounded-md bg-card p-2 text-xs text-soft">
          <p className="font-medium">读取诊断（全表）</p>
          {diag.precisionPreservedAsText ? <p className="break-words text-warn">为保留精度，本列按文本保留；{number(diag.precisionPreservedAsText.count)} 个值：{diag.precisionPreservedAsText.reasons.map(r => precisionReasons[r]).join("；")}。计算前请明确转换方式。</p> : null}
          {diagCounts.length > 0 ? <Counts values={diagCounts} /> : null}
          {diag.labels?.length ? <p className="break-all">原表标签：{diag.labels.slice(0, 3).map(v => short(v)).join("；")}{diag.labels.length > 3 ? "（仅展示前三项）" : ""}</p> : null}
          {diag.unparsed ? <div><p>保留为文本的未解析值：{number(diag.unparsed.count)}</p><ul>{diag.unparsed.examples.map((v, i) => <li key={i} className="break-all">{short(v)}</li>)}</ul>{diag.unparsed.exampleSummary.truncated || diag.unparsed.exampleSummary.omitted ? <p className="text-mute">示例截断 {number(diag.unparsed.exampleSummary.truncated)} 项，省略 {number(diag.unparsed.exampleSummary.omitted)} 项</p> : null}</div> : null}
        </div>
      ) : null}
    </div>
  </details>
}
function ReadSummary({ profile: p, onConfirm }: { profile: DataProfileProjection; onConfirm?: () => void }) {
  const spec = p.effectiveReadSpec, markers = Array.isArray(spec.naMarkers) ? spec.naMarkers.filter((v): v is string => typeof v === "string") : undefined
  const versionTitle = `文件版本 ${p.inputSHA256.slice(0, 12)} · 读法版本 ${p.readSpecHash.slice(0, 12)}`
  return <details className="group py-2.5 text-xs leading-relaxed text-soft">
    <summary title={versionTitle} className="flex cursor-pointer list-none items-center gap-1.5 font-medium [&::-webkit-details-marker]:hidden">
      <ChevronRight size={13} aria-hidden className="shrink-0 text-mute transition-transform group-open:rotate-90" />
      <span>当前读取方式</span>
    </summary>
    <div className="mt-1.5 space-y-1 pl-4">
      <p title={versionTitle}>{p.readDiagnostics.confirmedByUser ? "读取方式已由你确认" : "读取方式未由你确认，当前使用实际默认设置"}</p>
      {typeof spec.sheet === "string" ? <p className="break-all">工作表：{text(spec.sheet)}</p> : null}
      <p>表头 {typeof spec.headerRows === "number" ? number(spec.headerRows) : "未知"} 行；末尾注释 {typeof spec.footerRows === "number" ? number(spec.footerRows) : "未知"} 行</p>
      {typeof spec.encoding === "string" ? <p>文本编码：{text(spec.encoding)}</p> : null}
      {markers ? <p className="break-all">{markers.length ? <>按缺失处理的文本：{markers.slice(0, 8).map(v => v ? `“${short(v)}”` : "空文本").join("、")}{markers.length > 8 ? ` 等 ${number(markers.length)} 项` : ""}</> : "未启用文本缺失标记"}</p> : <p>文本缺失标记：未知</p>}
      <p>读取时跳过空白行：{number(p.table.droppedEmptyRows)}</p>
      {onConfirm ? <div className="pt-1"><button type="button" className={action} onClick={onConfirm}>修改读取方式</button></div> : null}
    </div>
  </details>
}

/** 纯视图供实际卡片与状态画廊共用；不发请求，不确认变量语义。 */
export function DataProfileView({ state, onRetry, onConfirm, columnNames, selectedColumn = "", onColumnChange, section = "all", fileName, onAskAi }: {
  state: DataProfileViewState; onRetry?: () => void; onConfirm?: () => void
  columnNames?: string[]; selectedColumn?: string; onColumnChange?: (column: string) => void
  section?: "all" | "summary" | "columns"; fileName?: string; onAskAi?: (prompt: string) => void
}) {
  const [expandedCols, setExpandedCols] = useState(false)
  const [colQuery, setColQuery] = useState("")
  const [onlyMissing, setOnlyMissing] = useState(false)
  const profileKey = state.kind === "ready" ? `${state.response.profile.inputSHA256}:${state.response.profile.readSpecHash}:${selectedColumn}` : ""
  useEffect(() => { setExpandedCols(false); setColQuery(""); setOnlyMissing(false) }, [profileKey])
  if (state.kind === "pending") return <p role="status" className="flex items-center gap-1.5 text-xs text-soft"><LoaderCircle size={13} className="spin shrink-0" aria-hidden />正在生成数据画像…</p>
  if (state.kind === "demo") return <p className="text-xs leading-relaxed text-mute">录制演示只供查看，请使用自己的模型入口查看本地数据画像。</p>
  if (state.kind === "unsupported") return <p className="text-xs leading-relaxed text-mute">暂不支持这种格式的数据画像；文件仍可用于研究。</p>
  if (state.kind === "needs_confirmation") return <div className="space-y-2 text-xs text-soft"><p>先确认读取方式，再生成数据画像。</p>{onConfirm ? <button className={action} onClick={onConfirm}>确认读取方式</button> : <p>请点击输入框上方的“待确认”文件。</p>}</div>
  if (state.kind === "failed") return <div className="space-y-2"><p role="alert" className="break-words text-xs text-danger">{text(state.message)}</p>{onRetry ? <button className={action} onClick={onRetry}>重试</button> : null}</div>
  const p = state.response.profile, scope = p.scope
  const allCols = p.columns ?? []
  const missingColCount = allCols.filter((c) => typeof c.missing === "number" && c.missing > 0).length
  const groupedSuspicions: { code: DataProfileSuspicionCode; columns: string[] }[] = []
  if (p.suspicions?.length) {
    const byCode = new Map<DataProfileSuspicionCode, { code: DataProfileSuspicionCode; columns: string[] }>()
    for (const s of p.suspicions) {
      let g = byCode.get(s.code)
      if (!g) {
        g = { code: s.code, columns: [] }
        byCode.set(s.code, g)
        groupedSuspicions.push(g)
      }
      const colName = text(s.column)
      if (!g.columns.includes(colName)) g.columns.push(colName)
    }
  }
  const suspicionCount = groupedSuspicions.length
  const suspicionColCount = groupedSuspicions.reduce((sum, g) => sum + g.columns.length, 0)
  const trimmedQuery = colQuery.trim().toLowerCase()
  const isFilteringCols = Boolean(trimmedQuery) || onlyMissing
  const filteredCols = isFilteringCols
    ? allCols.filter((c) => {
        if (onlyMissing && !(typeof c.missing === "number" && c.missing > 0)) return false
        if (trimmedQuery && !c.name.toLowerCase().includes(trimmedQuery)) return false
        return true
      })
    : allCols
  const visibleCols = expandedCols || selectedColumn || isFilteringCols ? filteredCols : filteredCols.slice(0, 20)
  const remainingCols = filteredCols.length - visibleCols.length
  const varLabelCount = p.variableLabels ? Object.keys(p.variableLabels).length : 0
  const showSummary = section === "all" || section === "summary"
  const showColumns = section === "all" || section === "columns"
  const fileLabel = fileName ? `「${text(fileName)}」` : "该数据文件"
  const askBtnCls = "shrink-0 rounded-md border border-warn/40 bg-card px-2 py-0.5 text-[11px] font-medium text-ink hover:bg-hover"
  const suspicionsBlock = groupedSuspicions.length ? (
    <section aria-label="待核对线索" className="space-y-1.5 rounded-lg bg-warn-soft p-2.5 text-xs leading-relaxed text-warn">
      <h4 className="font-semibold">
        {suspicionColCount > suspicionCount
          ? `待核对线索（${number(suspicionCount)} 类 · ${number(suspicionColCount)} 列）`
          : `待核对线索（${number(suspicionCount)}）`}
      </h4>
      {groupedSuspicions.map((g) => {
        const askPrompt = `请核查${fileLabel}中 ${g.columns.join("、")} 列出现的「${suspicionMessages[g.code].replace(/。$/, "")}」情况，检查具体异常样本并给出稳健处理建议。`
        return (
          <div key={g.code} className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              {g.columns.length <= 2 ? (
                <p className="break-words">{g.columns.join("、")}：{suspicionMessages[g.code]}</p>
              ) : (
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-start gap-1 break-words [&::-webkit-details-marker]:hidden">
                    <ChevronRight size={13} aria-hidden className="mt-0.5 shrink-0 transition-transform group-open:rotate-90" />
                    <span>{suspicionMessages[g.code]}（共 {g.columns.length} 列：{g.columns.slice(0, 3).join("、")} 等）</span>
                  </summary>
                  <p className="mt-1 pl-4 break-words text-warn/90">涉及列：{g.columns.join("、")}</p>
                </details>
              )}
            </div>
            {onAskAi ? (
              <button type="button" onClick={() => onAskAi(askPrompt)} className={askBtnCls}>
                让 AI 核查
              </button>
            ) : null}
          </div>
        )
      })}
    </section>
  ) : null

  return <div className="min-w-0 space-y-2.5 text-[13px]">
    {showSummary ? (
      <div className="divide-y divide-line">
        <div className="space-y-1.5 pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="num font-semibold text-ink">{number(p.table.rows)} 行 × {number(p.table.columns)} 列</span>
            <span className={`text-xs ${scope.kind === "sample" ? "font-medium text-warn" : "text-soft"}`}>{scope.kind === "full" ? `全量统计：${number(scope.observedRows)} 行` : `抽样统计：${number(scope.observedRows)} / ${number(scope.populationRows)} 行`}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]">
            <span className={missingColCount > 0 ? "num font-medium text-warn" : "text-mute"}>
              {missingColCount > 0 ? `含缺失列 ${number(missingColCount)}` : "无缺失列"}
            </span>
            <span aria-hidden className="text-mute">·</span>
            <span className={suspicionCount > 0 ? "num font-medium text-warn" : "text-mute"}>
              {suspicionCount > 0 ? (suspicionColCount > suspicionCount ? `待核对疑点 ${number(suspicionCount)} 类（${number(suspicionColCount)} 列）` : `待核对疑点 ${number(suspicionCount)}`) : "无待核对疑点"}
            </span>
          </div>
          {(p.format || p.encoding || p.duckdbBacked || p.hasValueLabels || varLabelCount > 0) ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
              {p.format ? <span className="rounded-full border border-line bg-sunk px-2 py-px text-soft">{p.format.toUpperCase()}</span> : null}
              {p.encoding ? <span className="rounded-full border border-line bg-sunk px-2 py-px font-mono text-soft">编码 {p.encoding}</span> : null}
              {p.duckdbBacked ? <span className="rounded-full border border-accent/35 bg-accent-soft px-2 py-px font-medium text-accent">DuckDB 大表</span> : null}
              {p.hasValueLabels ? <span className="rounded-full border border-ok/35 bg-ok-soft px-2 py-px font-medium text-ok">含值标签</span> : null}
              {varLabelCount > 0 ? <span className="rounded-full border border-line bg-sunk px-2 py-px text-soft">变量标签 {number(varLabelCount)} 项</span> : null}
            </div>
          ) : null}
          {scope.kind === "sample" ? <p className="rounded-lg bg-warn-soft px-2.5 py-1.5 text-xs text-warn">仅抽样统计，分布、键与时间检查不能确认全表范围。</p> : null}
          {suspicionsBlock ? <div className="pt-1">{suspicionsBlock}</div> : null}
          {p.readDiagnostics.warnings.length ? <div className="space-y-1 rounded-lg bg-warn-soft p-2.5 text-xs leading-relaxed text-warn"><p className="font-medium">读取提示（全表）</p>{p.readDiagnostics.warnings.map((v, i) => <p key={i} className="break-all">{short(v)}</p>)}{p.readDiagnostics.warningSummary.truncated || p.readDiagnostics.warningSummary.omitted ? <p>提示截断 {number(p.readDiagnostics.warningSummary.truncated)} 项，省略 {number(p.readDiagnostics.warningSummary.omitted)} 项</p> : null}</div> : null}
        </div>
        <ReadSummary profile={p} onConfirm={onConfirm} />
        {p.keyCandidates?.length ? (() => {
          const hasUniqueCompositeKey = p.keyCandidates.some((k) => k.columns.length > 1 && k.fullTableUnique === true)
          return (
            <section aria-label="候选键" className="space-y-1.5 py-2.5">
              <h4 className="text-xs font-semibold text-ink">候选键</h4>
              <div className="divide-y divide-line/70">
                {p.keyCandidates.map((key, i) => {
                  const hasKeyIssue = (typeof key.nullKeyRows === "number" && key.nullKeyRows > 0) || (typeof key.duplicateRows === "number" && key.duplicateRows > 0)
                  const isExpectedPanelEntityId = hasUniqueCompositeKey && key.columns.length === 1 && !(typeof key.nullKeyRows === "number" && key.nullKeyRows > 0)
                  const keyLabel = key.columns.map(text).join(" + ")
                  const keyAskPrompt = `请核查${fileLabel}的候选键 ${keyLabel}（键缺失行 ${number(key.nullKeyRows)}、重复行 ${number(key.duplicateRows)}），排查重复或缺失来源并给出主键处理建议。`
                  return (
                    <div key={i} className="space-y-1 py-2 text-xs text-soft first:pt-0.5 last:pb-0">
                      <div className="flex items-start justify-between gap-2">
                        <p className="min-w-0 flex-1 break-all font-medium text-ink">{keyLabel}</p>
                        {hasKeyIssue && !isExpectedPanelEntityId && onAskAi ? (
                          <button type="button" onClick={() => onAskAi(keyAskPrompt)} className={askBtnCls}>
                            让 AI 核查
                          </button>
                        ) : null}
                      </div>
                      <p>{scope.kind === "full" && key.fullTableUnique === true ? "全表值唯一，实体含义仍待确认" : scope.kind === "sample" && key.fullTableUnique !== false || key.fullTableUnique === null ? "仅抽样，未确认全表唯一" : "观察到缺失或重复，不自动去重"}</p>
                      <Counts cols={3} values={[["键缺失行", key.nullKeyRows], ["重复行", key.duplicateRows], ["不同非缺失键", key.distinctNonNullKeys]]} />
                    </div>
                  )
                })}
              </div>
            </section>
          )
        })() : null}
        {p.timeCoverage?.length ? (
          <section aria-label="时间覆盖" className="space-y-1.5 py-2.5">
            <h4 className="text-xs font-semibold text-ink">观测时间覆盖</h4>
            <div className="divide-y divide-line/70">
              {p.timeCoverage.map(t => (
                <div key={t.column} className="space-y-1 py-2 text-xs text-soft first:pt-0.5 last:pb-0">
                  <p className="break-all font-medium text-ink">{text(t.column)}</p>
                  <Counts values={[["最早观测", typeof t.min === "number" ? yearOrNumber(t.min) : t.min], ["最晚观测", typeof t.max === "number" ? yearOrNumber(t.max) : t.max], ["观测期数", t.uniquePeriods], ["未解析", t.unparsed]]} />
                  {t.encoding === "unparsed" ? <p>尚未识别时间格式，不自动转换。</p> : null}
                  {Object.keys(t.monthDayCounts).length ? <p className="break-all text-mute">观测月日：{Object.entries(t.monthDayCounts).slice(0, 8).map(([day, n]) => `${text(day)}（${number(n)}）`).join("、")}{Object.keys(t.monthDayCounts).length > 8 ? "（仅展示前八项）" : ""}</p> : null}
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    ) : null}
    {showColumns ? (
      <>
        {onColumnChange && columnNames?.length && (allCols.length > 80 || columnNames.length > 80 || !!selectedColumn) ? <label className="flex min-w-0 flex-col gap-1 text-xs text-soft">查看列<select aria-label="查看列" className="min-w-0 max-w-full rounded-md border border-line bg-card px-2 py-1.5 text-ink" value={selectedColumn} onChange={e => onColumnChange(e.target.value)}><option value="">全部列（每次最多展示20列）</option>{columnNames.map(name => <option key={name} value={name}>{text(name)}</option>)}</select></label> : null}
        {p.columns ? (
          <section aria-label="列分布" className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <h4 className="font-semibold">变量与完整度{selectedColumn ? "（所选列）" : ""}</h4>
              {isFilteringCols ? (
                <span className="text-mute">匹配 {number(filteredCols.length)} / {number(allCols.length)} 列</span>
              ) : remainingCols > 0 ? (
                <span className="text-mute">展示前 20 / {number(allCols.length)} 列</span>
              ) : allCols.length > 20 ? (
                <span className="text-mute">共 {number(allCols.length)} 列</span>
              ) : null}
            </div>
            {!selectedColumn && allCols.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="search"
                  aria-label="搜索变量名"
                  placeholder="搜索变量名…"
                  value={colQuery}
                  onChange={(e) => setColQuery(e.target.value)}
                  className="min-w-0 flex-1 rounded-md border border-line bg-card px-2 py-1 text-xs text-ink outline-none focus:border-accent"
                />
                <button
                  type="button"
                  aria-pressed={onlyMissing}
                  onClick={() => setOnlyMissing((v) => !v)}
                  className={`shrink-0 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${onlyMissing ? "border-warn/45 bg-warn-soft text-warn" : "border-line bg-card text-soft hover:bg-hover hover:text-ink"}`}
                >
                  仅看含缺失
                </button>
              </div>
            ) : null}
            {visibleCols.length ? (
              <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card">
                {visibleCols.map(c => <Column key={c.name} column={c} />)}
              </div>
            ) : (
              <p className="rounded-lg border border-line bg-card px-3 py-2 text-xs text-mute">没有匹配的变量。</p>
            )}
            {remainingCols > 0 ? (
              <button type="button" onClick={() => setExpandedCols(true)} className="w-full rounded-md border border-line bg-card px-2.5 py-1.5 text-xs font-medium text-soft hover:bg-hover hover:text-ink">
                展开其余 {remainingCols} 列
              </button>
            ) : null}
          </section>
        ) : null}
      </>
    ) : null}
    {showSummary ? <p className="px-1 text-[11px] text-mute">来源尚未独立核对；变量含义和单位仍待确认。</p> : null}
  </div>
}

const ENCODING_CHOICES = ["", "utf-8", "utf-8-sig", "gb18030", "gbk", "gb2312", "big5", "latin-1", "cp1252", "shift_jis", "euc-kr", "utf-16"]
const MAX_LOCAL_CSV_BYTES = 5 * 1024 * 1024
export const DEFAULT_PREVIEW_COL_LIMIT = 40

function mapDecoderEncoding(enc: string): string {
  const lower = enc.trim().toLowerCase()
  if (!lower || lower === "utf-8" || lower === "utf-8-sig" || lower === "utf8") return "utf-8"
  if (lower === "latin-1" || lower === "latin1" || lower === "cp1252") return "windows-1252"
  if (lower === "gb2312" || lower === "gbk" || lower === "gb18030") return "gb18030"
  return lower
}

export function decodeLocalDelimitedBytes(bytes: Uint8Array, encoding: string): { text: string; encoding: string } {
  const lower = encoding.trim().toLowerCase()
  let target = mapDecoderEncoding(encoding)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe && (!lower || lower === "utf-16" || lower === "utf-16le")) {
    target = "utf-16le"
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff && (!lower || lower === "utf-16" || lower === "utf-16be")) {
    target = "utf-16be"
  }
  const decoder = new TextDecoder(target, { fatal: true })
  return { text: decoder.decode(bytes), encoding: target }
}

function parseDelimitedText(text: string, delimiter: string): { columns: string[]; rows: Record<string, string>[] } {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const rawRows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < cleaned.length; i++) {
    const c = cleaned[i]!
    if (quoted) {
      if (c === '"') {
        if (cleaned[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else {
        cell += c
      }
    } else if (c === '"') {
      quoted = true
    } else if (c === delimiter) {
      row.push(cell); cell = ""
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && cleaned[i + 1] === "\n") i++
      row.push(cell); rawRows.push(row); row = []; cell = ""
    } else {
      cell += c
    }
  }
  if (cell || row.length) { row.push(cell); rawRows.push(row) }
  const nonEmpty = rawRows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""))
  if (!nonEmpty.length) return { columns: [], rows: [] }
  const header = nonEmpty[0]!.map((col, idx) => col.trim() || `col_${idx + 1}`)
  const dataRows = nonEmpty.slice(1).map((r) => {
    const obj: Record<string, string> = {}
    for (let i = 0; i < header.length; i++) obj[header[i]!] = r[i] ?? ""
    return obj
  })
  return { columns: header, rows: dataRows }
}

export function InputTablePreviewSection({
  workspaceId,
  file,
  profile,
  onReloadProfile,
  defaultOpen = false,
  hideToggle = false,
  embedded = false,
}: {
  workspaceId: string
  file: FileEntry
  profile?: DataProfileProjection
  onReloadProfile: () => void
  defaultOpen?: boolean
  hideToggle?: boolean
  embedded?: boolean
}) {
  const isTabular = /\.(csv|tsv|xls[xm]?|dta|z?sav|parquet|pq)$/i.test(file.path)
  const isLocalCsv = /\.(csv|tsv)$/i.test(file.path) && file.size > 0 && file.size <= MAX_LOCAL_CSV_BYTES
  const supportsEncoding = /\.(csv|tsv|txt|dta|z?sav)$/i.test(file.path)
  const supportsLabels = /\.(dta|z?sav)$/i.test(file.path) || !!profile?.hasValueLabels || file.read?.useValueLabels !== undefined
  const [open, setOpen] = useState(defaultOpen)
  const [encoding, setEncoding] = useState(() => file.read?.encoding ?? profile?.encoding ?? "")
  const [labelsMode, setLabelsMode] = useState<"raw" | "labels">(() => (file.read?.useValueLabels ? "labels" : "raw"))
  const [offset, setOffset] = useState(0)
  const [colOffset, setColOffset] = useState(0)
  const [preview, setPreviewData] = useState<InputPreviewResponse>()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string>()
  const [rawBytesState, setRawBytesState] = useState<{ key: string; bytes: Uint8Array } | null>(null)
  const [localFallback, setLocalFallback] = useState(false)
  const limit = 20
  const rawKey = `${workspaceId}\0${file.path}\0${file.modifiedAt}\0${file.size}`

  useEffect(() => {
    setEncoding(file.read?.encoding ?? profile?.encoding ?? "")
    setLabelsMode(file.read?.useValueLabels ? "labels" : "raw")
  }, [file.read?.encoding, file.read?.useValueLabels, profile?.encoding])

  useEffect(() => {
    setLocalFallback(false)
    setColOffset(0)
  }, [rawKey])

  // 小于 5MB 的 CSV/TSV 仅拉取一次原字节，在浏览器本地切换编码与分页，避免翻页反复触发后端 Python 预览
  useEffect(() => {
    if (!open || !isLocalCsv || localFallback) return
    if (rawBytesState?.key === rawKey) return
    const ctrl = new AbortController()
    setLoading(true); setErr(undefined)
    const rawUrl = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/inputs/${encodeURIComponent(file.path)}`
    fetch(rawUrl, { signal: ctrl.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const buf = new Uint8Array(await r.arrayBuffer())
        if (!ctrl.signal.aborted) {
          setRawBytesState({ key: rawKey, bytes: buf })
          setLoading(false)
        }
      })
      .catch((e) => {
        if (!ctrl.signal.aborted && e?.name !== "AbortError") {
          setLocalFallback(true)
        }
      })
    return () => ctrl.abort()
  }, [open, isLocalCsv, localFallback, rawBytesState?.key, rawKey, workspaceId, file.path])

  const parsedLocalCsv = useMemo(() => {
    if (!open || !isLocalCsv || localFallback) return null
    if (rawBytesState?.key !== rawKey) return null
    try {
      const { text: decoded, encoding: resolvedEncoding } = decodeLocalDelimitedBytes(rawBytesState.bytes, encoding)
      const delimiter = file.path.toLowerCase().endsWith(".tsv") ? "\t" : ","
      return { ok: true as const, data: parseDelimitedText(decoded, delimiter), resolvedEncoding }
    } catch {
      return { ok: false as const }
    }
  }, [open, isLocalCsv, localFallback, rawBytesState, rawKey, encoding, file.path])

  useEffect(() => {
    if (!parsedLocalCsv) return
    if (!parsedLocalCsv.ok) {
      setLocalFallback(true)
      return
    }
    const { columns, rows } = parsedLocalCsv.data
    const totalCols = columns.length
    const safeColOffset = colOffset < totalCols ? colOffset : 0
    const slicedCols = totalCols > DEFAULT_PREVIEW_COL_LIMIT
      ? columns.slice(safeColOffset, safeColOffset + DEFAULT_PREVIEW_COL_LIMIT)
      : columns
    const pageRows = rows.slice(offset, offset + limit)
    const slicedRows = totalCols > DEFAULT_PREVIEW_COL_LIMIT
      ? pageRows.map((r) => {
          const obj: Record<string, string> = {}
          for (const col of slicedCols) obj[col] = r[col] ?? ""
          return obj
        })
      : pageRows
    setPreviewData({
      schema: "killstata_input_preview",
      version: 1,
      path: file.path,
      format: file.path.toLowerCase().endsWith(".tsv") ? "tsv" : "csv",
      encoding: encoding || parsedLocalCsv.resolvedEncoding || "utf-8",
      labels: "raw",
      hasValueLabels: false,
      duckdbBacked: false,
      totalRows: rows.length,
      offset,
      limit,
      colOffset: safeColOffset,
      colLimit: DEFAULT_PREVIEW_COL_LIMIT,
      totalCols,
      columns: slicedCols,
      rows: slicedRows,
    })
    setErr(undefined)
    setLoading(false)
  }, [parsedLocalCsv, offset, limit, colOffset, encoding, file.path])

  useEffect(() => {
    if (!open) return
    if (isLocalCsv && !localFallback) return
    const ctrl = new AbortController()
    setLoading(true); setErr(undefined)
    api.previewInput(workspaceId, {
      path: file.path,
      offset,
      limit,
      colOffset,
      colLimit: DEFAULT_PREVIEW_COL_LIMIT,
      ...(encoding ? { encoding } : {}),
      ...(supportsLabels ? { labels: labelsMode } : {}),
      ...(file.read?.sheet ? { sheet: file.read.sheet } : {}),
      signal: ctrl.signal,
    }).then((res) => {
      if (!ctrl.signal.aborted) setPreviewData(res)
    }).catch((e) => {
      if (!ctrl.signal.aborted && e.name !== "AbortError") setErr(tidyPaths(String(e?.message ?? e)))
    }).finally(() => {
      if (!ctrl.signal.aborted) setLoading(false)
    })
    return () => ctrl.abort()
  }, [open, isLocalCsv, localFallback, workspaceId, file.path, offset, colOffset, encoding, labelsMode, file.read?.sheet, supportsLabels])

  if (!isTabular) return null

  const applyReadPrefs = async (nextEnc: string, nextLabels: "raw" | "labels") => {
    setSaving(true); setErr(undefined)
    try {
      await api.confirmInputRead(workspaceId, {
        path: file.path,
        ...(supportsEncoding ? { encoding: nextEnc || null } : {}),
        ...(supportsLabels ? { useValueLabels: nextLabels === "labels" } : {}),
      })
      await refreshFiles().catch(() => {})
      onReloadProfile()
    } catch (e) {
      setErr(tidyPaths(String((e as Error)?.message ?? e)))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section aria-label={`数据预览与编码：${file.path}`} className={embedded ? "min-w-0 text-xs" : "mt-3 min-w-0 border-t border-line pt-2.5 text-xs"}>
      {(!hideToggle || supportsLabels) ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {!hideToggle ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => { setOpen((v) => !v); setOffset(0); setColOffset(0) }}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink hover:bg-hover"
            >
              <ChevronRight size={12} aria-hidden className={open ? "rotate-90 transition-transform" : "transition-transform"} />
              <span>{open ? "收起数据分页预览" : "展开数据分页预览"}</span>
            </button>
          ) : null}
        {supportsLabels ? (
          <div role="group" aria-label="值标签切换" className="inline-flex rounded-md border border-line bg-sunk p-0.5 text-[11px]">
            <button
              type="button"
              aria-pressed={labelsMode === "raw"}
              disabled={saving}
              onClick={() => {
                setLabelsMode("raw")
                setOffset(0)
                void applyReadPrefs(encoding, "raw")
              }}
              className={`rounded px-2 py-0.5 ${labelsMode === "raw" ? "bg-card font-medium text-ink shadow-card" : "text-mute hover:text-ink"}`}
            >
              原始编码
            </button>
            <button
              type="button"
              aria-pressed={labelsMode === "labels"}
              disabled={saving}
              onClick={() => {
                setLabelsMode("labels")
                setOffset(0)
                void applyReadPrefs(encoding, "labels")
              }}
              className={`rounded px-2 py-0.5 ${labelsMode === "labels" ? "bg-card font-medium text-ink shadow-card" : "text-mute hover:text-ink"}`}
            >
              值标签
            </button>
          </div>
        ) : null}
        </div>
      ) : null}

      {supportsEncoding ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-soft">
            <span>字符编码</span>
            <select
              aria-label={`字符编码：${file.path}`}
              value={encoding}
              disabled={saving}
              onChange={(e) => {
                const val = e.target.value
                setEncoding(val)
                setOffset(0)
                void applyReadPrefs(val, labelsMode)
              }}
              className="rounded-md border border-line bg-card px-2 py-1 text-xs text-ink"
            >
              {ENCODING_CHOICES.map((enc) => (
                <option key={enc || "auto"} value={enc}>{enc || "自动识别"}</option>
              ))}
            </select>
          </label>
          {saving ? <span className="text-mute">正在保存读取设置…</span> : null}
        </div>
      ) : null}

      {err ? <p role="alert" className="mt-2 break-words text-danger">{err}</p> : null}

      {open ? (
        <div className="mt-2 space-y-2">
          {loading ? <p role="status" className="text-mute">正在读取数据行…</p> : null}
          {preview ? (() => {
            const totalCols = preview.totalCols ?? preview.columns.length
            const curColOffset = preview.colOffset ?? colOffset
            const curColLimit = preview.colLimit ?? DEFAULT_PREVIEW_COL_LIMIT
            const showColPager = totalCols > DEFAULT_PREVIEW_COL_LIMIT
            const colStart = totalCols === 0 ? 0 : curColOffset + 1
            const colEnd = Math.min(curColOffset + preview.columns.length, totalCols)
            return (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-mute">
                <span className="num">
                  第 {preview.totalRows === 0 ? 0 : preview.offset + 1}–{Math.min(preview.offset + preview.rows.length, preview.totalRows)} / {number(preview.totalRows)} 行
                  {preview.encoding ? ` · ${preview.encoding}` : ""}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {showColPager ? (
                    <>
                      <span className="num">
                        第 {colStart}–{colEnd} 列 / 共 {number(totalCols)} 列
                      </span>
                      <button
                        type="button"
                        disabled={loading || curColOffset <= 0}
                        onClick={() => setColOffset((c) => Math.max(0, c - curColLimit))}
                        className="rounded border border-line bg-card px-1.5 py-0.5 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-45"
                      >
                        上一批列
                      </button>
                      <button
                        type="button"
                        disabled={loading || curColOffset + preview.columns.length >= totalCols}
                        onClick={() => setColOffset((c) => c + curColLimit)}
                        className="rounded border border-line bg-card px-1.5 py-0.5 text-[11px] font-medium text-ink hover:bg-hover disabled:opacity-45"
                      >
                        下一批列
                      </button>
                    </>
                  ) : null}
                  {preview.duckdbBacked ? <span className="rounded-full border border-accent/30 bg-accent-soft px-1.5 py-px text-accent">DuckDB 分页</span> : null}
                </div>
              </div>
              <div className={`thin-scroll overflow-auto rounded-lg border border-line bg-card ${embedded ? "max-h-[55vh]" : "max-h-64"}`}>
                <table className="w-full border-collapse text-[12px] tabular-nums text-ink">
                  <thead>
                    <tr className="bg-sunk">
                      {preview.columns.map((col) => (
                        <th key={col} title={preview.variableLabels?.[col] ?? col} className="sticky top-0 z-10 border-b border-line-strong bg-sunk px-2 py-1 text-left font-medium whitespace-nowrap">
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((r, rIdx) => (
                      <tr key={rIdx} className="hover:bg-sunk/50">
                        {preview.columns.map((col) => {
                          const v = r[col]
                          const s = v === null || v === undefined ? "" : String(v)
                          return <td key={col} className="border-b border-line px-2 py-1 whitespace-nowrap">{s}</td>
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {preview.totalRows > limit ? (
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={loading || offset <= 0}
                    onClick={() => setOffset((o) => Math.max(0, o - limit))}
                    className={action}
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    disabled={loading || offset + preview.rows.length >= preview.totalRows}
                    onClick={() => setOffset((o) => o + limit)}
                    className={action}
                  >
                    下一页
                  </button>
                </div>
              ) : null}
            </>
            )
          })() : null}
        </div>
      ) : null}
    </section>
  )
}

/** Canvas数据页的一张文件卡。所有状态都绑定当前文件请求代次。 */
export function DataProfileCard({ workspaceId, file, defaultOpen }: { workspaceId: string; file: FileEntry; defaultOpen?: boolean }) {
  const generation = useStore(s => s.inputsGeneration ?? s.filesGeneration), demo = useStore(s => s.readOnlyDemo)
  const [open, setOpen] = useState(!!defaultOpen), [retry, setRetry] = useState(0), [confirming, setConfirming] = useState(false)
  const [activeTab, setActiveTab] = useState<"summary" | "columns" | "preview">("summary")
  const [selection, setSelection] = useState({ generation, column: "" }), [names, setNames] = useState<{ generation: number; names: string[] }>({ generation, names: [] })
  const [view, setView] = useState<{ generation: number; state: DataProfileViewState }>({ generation, state: { kind: "pending" } })
  const selected = selection.generation === generation ? selection.column : "", region = useId()
  const cancel = useRef<() => void>(() => {}), serial = useRef(0), job = useRef<{ generation: number; id: string } | undefined>(undefined)
  const forceRefreshRef = useRef(false)
  const supported = /\.(csv|tsv|xls[xm]?|dta|z?sav|parquet|pq)$/i.test(file.path)
  const pKind = previewKind(file.path)
  const canPreviewFile = !demo && pKind !== null
  useEffect(() => {
    if (!open || demo || !supported) return
    const request = ++serial.current
    const shouldRefresh = forceRefreshRef.current
    forceRefreshRef.current = false
    setView({ generation, state: { kind: "pending" } })
    const stop = watchDataProfile({ workspaceId, inputName: file.path, ...(job.current?.generation === generation ? { jobId: job.current.id } : {}), refresh: shouldRefresh, columns: selected ? [selected] : undefined,
      isCurrent: () => request === serial.current && isCurrentInputsGeneration(workspaceId, generation),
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
  const toggle = () => { cancel.current(); job.current = undefined; if (!open) { setActiveTab("summary"); setView({ generation, state: { kind: "pending" } }); setSelection({ generation, column: "" }); setNames({ generation, names: [] }) }; setOpen(!open) }
  const state: DataProfileViewState = demo ? { kind: "demo" } : !supported ? { kind: "unsupported" } : view.generation === generation ? view.state : { kind: "pending" }
  const inputUrl = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/inputs/${encodeURIComponent(file.path)}`
  const readyProfile = state.kind === "ready" ? state.response.profile : undefined
  const columnCount = readyProfile?.table.columns ?? (names.generation === generation ? names.names.length : 0)
  const reloadProfile = () => { cancel.current(); job.current = undefined; forceRefreshRef.current = true; setView({ generation, state: { kind: "pending" } }); setRetry(n => n + 1) }
  const confirmCb = file.read?.status === "needs_confirmation" || file.read?.status === "confirmed" ? () => setConfirming(true) : undefined
  return <article className="min-w-0 rounded-lg border border-line bg-card">
    <div className="flex min-w-0 items-center gap-1 px-2 py-1.5 text-[13px]">
      {canPreviewFile ? (
        <button
          type="button"
          title={`预览 ${file.path}`}
          onClick={() => setPreview({
            title: file.path,
            url: `${inputUrl}${pKind === "structured-pdf" ? "?inline=1" : ""}`,
            download: inputUrl,
            previewScope: "inputs",
            workspaceId,
          })}
          className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-0.5 text-left text-soft hover:bg-hover hover:text-ink"
        >
          <FileSpreadsheet size={14} aria-hidden className="shrink-0 text-mute" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-2 px-1 py-0.5 text-soft">
          <FileSpreadsheet size={14} aria-hidden className="shrink-0 text-mute" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span>
        </span>
      )}
      <button type="button" aria-label={`数据画像：${file.path}`} aria-expanded={open} aria-controls={region} onClick={toggle} className="inline-flex shrink-0 items-center gap-1.5 rounded px-1.5 py-0.5 text-xs text-soft hover:bg-hover hover:text-ink">
        <span className="num text-[11px] text-mute">{size(file.size)}</span>
        <span>{open ? "收起" : "查看画像"}</span>
        <ChevronDown size={13} aria-hidden className={open ? "rotate-180" : ""} />
      </button>
    </div>
    <div hidden={!open} id={region} role="region" aria-label={`数据画像详情：${file.path}`} className="min-w-0 border-t border-line p-2.5">
      {open && state.kind === "ready" ? (
        <>
          <div role="tablist" aria-label="数据体检视图" className="mb-2.5 grid grid-cols-3 gap-1 rounded-lg bg-sunk p-0.5 text-xs">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "summary"}
              onClick={() => setActiveTab("summary")}
              className={`rounded-md px-2 py-1 font-medium transition-colors ${activeTab === "summary" ? "bg-card text-ink shadow-card" : "text-soft hover:text-ink"}`}
            >
              体检摘要
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "columns"}
              onClick={() => setActiveTab("columns")}
              className={`num rounded-md px-2 py-1 font-medium transition-colors ${activeTab === "columns" ? "bg-card text-ink shadow-card" : "text-soft hover:text-ink"}`}
            >
              变量 ({number(columnCount)})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "preview"}
              onClick={() => setActiveTab("preview")}
              className={`rounded-md px-2 py-1 font-medium transition-colors ${activeTab === "preview" ? "bg-card text-ink shadow-card" : "text-soft hover:text-ink"}`}
            >
              表格预览
            </button>
          </div>
          {activeTab === "preview" ? (
            !demo && supported ? (
              <InputTablePreviewSection
                workspaceId={workspaceId}
                file={file}
                profile={readyProfile}
                onReloadProfile={reloadProfile}
                defaultOpen
                hideToggle
                embedded
              />
            ) : null
          ) : (
            <DataProfileView
              state={state}
              section={activeTab}
              fileName={file.path}
              onAskAi={demo ? undefined : (prompt) => { setDraft(prompt); closeDrawer() }}
              onRetry={reloadProfile}
              onConfirm={confirmCb}
              columnNames={names.generation === generation ? names.names : []}
              selectedColumn={selected}
              onColumnChange={column => { cancel.current(); setView({ generation, state: { kind: "pending" } }); setSelection({ generation, column }) }}
            />
          )}
        </>
      ) : open ? (
        <DataProfileView
          state={state}
          fileName={file.path}
          onAskAi={demo ? undefined : (prompt) => { setDraft(prompt); closeDrawer() }}
          onRetry={reloadProfile}
          onConfirm={confirmCb}
          columnNames={names.generation === generation ? names.names : []}
          selectedColumn={selected}
          onColumnChange={column => { cancel.current(); setView({ generation, state: { kind: "pending" } }); setSelection({ generation, column }) }}
        />
      ) : null}
      {!demo && supported ? (
        <div hidden={open && activeTab !== "summary"}>
          <DataDictionary workspaceId={workspaceId} inputName={file.path} active={open} profileReady={state.kind === "ready"} />
        </div>
      ) : null}
    </div>
    {confirming ? <ReadConfirm name={file.path} onClose={() => setConfirming(false)} /> : null}
  </article>
}
