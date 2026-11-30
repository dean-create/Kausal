import { RefreshCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { VERIFICATION_CHECKS, type VerificationCandidate, type VerificationCheck, type VerificationRecord, type VerificationStatus, type VerificationSummary, type VerificationValue } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"

const STATUS: Record<VerificationStatus, string> = { matched: "匹配", different: "差异", not_comparable: "不可比", not_applicable: "不适用", unknown: "未知" }
const CHECKS: Record<VerificationCheck, string> = { row_permutation: "固定行重排", entity_relabel: "分组标签一一改名", irrelevant_column: "增加非模型列", ols_scale: "OLS 解释变量乘 2" }
const OUTCOME = { completed: "执行已完成", failed: "执行失败", timed_out: "执行超时", cancelled: "已记录取消请求", resource_limit: "超出计算上限", not_applicable: "不适用" }
const REASONS: Record<string, string> = {
  cluster_ssc_not_equivalent: "聚类小样本修正口径不同", distribution_or_df_not_equivalent: "统计分布或自由度口径不同", fixed_effect_or_ssc_not_equivalent: "固定效应或小样本修正口径不同", inference_metadata_unknown: "原推断信息不完整，无法确认可比性",
  rank_deficient: "目标解释变量存在精确线性依赖或被固定效应吸收", ill_conditioned: "目标空间条件数过大，比较保持未知", original_dropped_terms: "原运行曾丢弃变量项", unsupported_model_or_reference_version: "原模型或库版本尚不支持独立复算", fixed_matrix_resource_limit: "超过固定设计矩阵计算上限",
  no_disjoint_group_labels: "没有可单独改名的分组标签", scale_requires_direct_ols_regressor: "缩放检查仅适用于直接数值 OLS 解释变量", scale_not_finite_or_degenerate: "缩放后数值溢出或退化", variant_design_not_stable: "变换后的设计矩阵不稳定",
  reference_execution_failed: "参考复算未能完成", variant_reference_execution_failed: "本项变换的参考复算失败", previous_variant_failed: "前一项参考复算失败，本项未执行", reference_test_statistics_unavailable: "参考统计量不可用", statistic_unavailable: "统计量不可用", reference_implementation_only: "本项仅比较参考实现变换前后的结果",
}
const reason = (value: string | null) => value ? Object.hasOwn(REASONS, value) ? REASONS[value] : value : "—"
const checkLabel = (value: string) => Object.hasOwn(CHECKS, value) ? CHECKS[value as VerificationCheck] : value
const display = (value: VerificationValue | undefined) => value === null || value === undefined ? "未知" : typeof value === "boolean" ? value ? "是" : "否" : String(value)
const keyOf = (run: VerificationCandidate) => `${run.runId}:${run.resultSHA256}`
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value)
const scalar = (value: unknown) => value === null || typeof value === "string" || typeof value === "boolean" || number(value)
const nullableNumber = (value: unknown) => value === null || number(value)
const checksValid = (value: VerificationCheck[]) => Array.isArray(value) && value.every(c => VERIFICATION_CHECKS.includes(c)) && new Set(value).size === value.length
const sameChecks = (left: VerificationCheck[], right: VerificationCheck[]) => checksValid(left) && left.length === right.length && left.every(c => right.includes(c))
const statusValid = (value: VerificationStatus) => Object.hasOwn(STATUS, value)

function acceptRecord(value: VerificationRecord, workspaceId: string, threadId: string, run: VerificationCandidate, expected?: { id?: string; checks: VerificationCheck[] }) {
  const report = value?.report, proof = report?.sampleProof
  if (!report || report.schema !== "killstata_verification" || report.version !== 1 || report.workspaceId !== workspaceId || report.threadId !== threadId || report.runId !== run.runId || report.resultSHA256 !== run.resultSHA256 || typeof report.verificationId !== "string" || !report.verificationId || expected?.id && report.verificationId !== expected.id
    || !hash(value.reportSHA256) || !number(value.createdAt) || !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || !hash(report.specSHA256) || !checksValid(value.checks) || expected && !sameChecks(value.checks, expected.checks)
    || !Object.hasOwn(OUTCOME, report.executionOutcome) || report.verifier?.name !== "statsmodels_explicit_design" || report.verifier.version !== 1 || !hash(report.verifier.codeSHA256) || !report.verifier.libraries || ["statsmodels", "numpy", "pandas", "scipy"].some(name => typeof report.verifier.libraries[name as keyof typeof report.verifier.libraries] !== "string")
    || proof !== null && (!proof || !number(proof.physicalCount) || !number(proof.statisticalNobs) || !hash(proof.orderedHash) || !hash(proof.setHash) || !hash(proof.matrixHash))
    || !Array.isArray(report.items) || report.items.some(item => !item || typeof item.name !== "string" || !statusValid(item.status) || !scalar(item.expected) || !scalar(item.observed) || item.reason !== null && typeof item.reason !== "string" || item.error !== null && (!item.error || !nullableNumber(item.error.absolute) || !nullableNumber(item.error.relative)))
    || !Array.isArray(report.diagnostics) || report.diagnostics.some(d => !d || typeof d.name !== "string" || d.runId !== run.runId || !statusValid(d.status) || !nullableNumber(d.statistic) || !nullableNumber(d.df) || !nullableNumber(d.p) || d.reason !== null && typeof d.reason !== "string" || !d.details || !nullableNumber(d.details.rankD) || !nullableNumber(d.details.rankDX) || !number(d.details.numericTerms) || !nullableNumber(d.details.condition) || !nullableNumber(d.details.threshold))) throw Error("复算报告归属或格式不一致，请重新读取。")
  return value
}

export function VerificationReportView({ record }: { record: VerificationRecord }) {
  const report = record.report, proof = report.sampleProof
  return <article aria-label="独立复算报告" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs leading-relaxed">
    <h4 className="font-medium">独立复算报告 · {OUTCOME[report.executionOutcome]}</h4>
    <p className="text-mute">逐项比较不代表研究识别成立，也不会改变原结果的验证状态。</p>
    <p className="break-all">原运行 {report.runId}</p><p className="break-all font-mono text-[10px] text-mute">结果 SHA {report.resultSHA256}</p>
    <p>{proof ? `统计 N ${proof.statisticalNobs} · 实际行数 ${proof.physicalCount}` : "样本来源未知"}</p>
    <p className="break-words text-mute">参考库 statsmodels {report.verifier.libraries.statsmodels} · NumPy {report.verifier.libraries.numpy} · pandas {report.verifier.libraries.pandas} · SciPy {report.verifier.libraries.scipy}</p>
    <p className="text-mute">可选检查：{record.checks.length ? record.checks.map(c => CHECKS[c]).join("、") : "未选择"}</p>
    <div role="region" aria-label="逐项比较，可横向滚动" tabIndex={0} className="max-w-full overflow-x-auto rounded border border-line">
      <table className="w-full min-w-[560px] border-collapse text-left"><thead className="bg-sunk"><tr>{["比较项", "状态", "参考值", "原值 / 观察值", "绝对误差", "相对误差", "原因"].map(label => <th key={label} scope="col" className="px-2 py-1.5 font-medium">{label}</th>)}</tr></thead>
        <tbody>{report.items.map((item, index) => <tr key={index} className="border-t border-line align-top"><th scope="row" className="max-w-48 break-words px-2 py-1.5 font-normal">{checkLabel(item.name)}</th><td className={`px-2 py-1.5 whitespace-nowrap ${item.status === "matched" ? "text-ok" : item.status === "different" ? "text-warn" : "text-mute"}`}>{STATUS[item.status]}</td><td className="max-w-40 break-words px-2 py-1.5 num">{display(item.expected)}</td><td className="max-w-40 break-words px-2 py-1.5 num">{display(item.observed)}</td><td className="px-2 py-1.5 num">{item.error ? display(item.error.absolute) : "—"}</td><td className="px-2 py-1.5 num">{item.error ? display(item.error.relative) : "—"}</td><td className="min-w-48 max-w-56 break-words px-2 py-1.5 text-mute">{reason(item.reason)}</td></tr>)}</tbody>
      </table>
    </div>
    <section aria-label="秩诊断" className="min-w-0 space-y-1"><h5 className="font-medium">秩诊断</h5>{report.diagnostics.length ? report.diagnostics.map((d, index) => <div key={index} className="min-w-0 rounded border border-line p-2"><p className="break-words">{d.name === "fe_rank" ? "扣除固定效应后的目标空间秩" : d.name} · {STATUS[d.status]}</p><p className="break-words text-soft">统计量 {display(d.statistic)} · 自由度 {d.name === "fe_rank" && d.df === null ? "不适用" : display(d.df)} · p {d.name === "fe_rank" && d.p === null ? "不适用" : display(d.p)}</p><p className="break-words text-soft">固定效应秩 {display(d.details.rankD)} · 合并秩 {display(d.details.rankDX)} · 数值项 {d.details.numericTerms} · 条件数 {display(d.details.condition)}</p><p className="break-words text-mute">{reason(d.reason)}</p></div>) : <p className="text-mute">没有可用诊断，保持未知。</p>}</section>
  </article>
}

/** 页面只保存当前选择；候选与历史均从后端固定来源读取。 */
export function Verification({ workspaceId, threadId }: { workspaceId: string; threadId: string }) {
  const demo = isDemoReadOnly(), scope = JSON.stringify([workspaceId, threadId, demo])
  const [catalog, setCatalog] = useState<{ scope: string; runs: VerificationCandidate[]; nextOffset: number | null }>({ scope: "", runs: [], nextOffset: null })
  const [chosen, setChosen] = useState(""), [checks, setChecks] = useState<VerificationCheck[]>([]), [history, setHistory] = useState<VerificationSummary[]>([]), [record, setRecord] = useState<VerificationRecord>()
  const [loading, setLoading] = useState(true), [reading, setReading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [notice, setNotice] = useState<string>(), [refresh, setRefresh] = useState(0), [historyRefresh, setHistoryRefresh] = useState(0)
  const catalogRequest = useRef<AbortController | null>(null), historyRequest = useRef<AbortController | null>(null), detailRequest = useRef<AbortController | null>(null), creation = useRef<AbortController | null>(null)
  const runs = catalog.scope === scope ? catalog.runs : [], selected = runs.find(run => keyOf(run) === chosen), selection = selected ? keyOf(selected) : ""
  const current = useRef({ scope, selection }); current.current = { scope, selection }
  const valid = (request: AbortController, key?: string) => !request.signal.aborted && current.current.scope === scope && (key === undefined || current.current.selection === key) && !isDemoReadOnly()
  const abortSelection = () => { historyRequest.current?.abort(); detailRequest.current?.abort(); creation.current?.abort() }
  const loadRuns = async (offset = 0) => {
    if (demo) return
    const request = new AbortController(); catalogRequest.current?.abort(); catalogRequest.current = request; setLoading(true); setError(undefined)
    try {
      const value = await api.verificationRuns(workspaceId, threadId, offset, request.signal)
      if (!valid(request)) return
      if (!value || !Array.isArray(value.runs) || value.nextOffset !== null && (!Number.isSafeInteger(value.nextOffset) || value.nextOffset <= offset) || value.runs.some(run => !run || typeof run.runId !== "string" || !run.runId || !hash(run.resultSHA256) || typeof run.dependent !== "string" || ![run.explanatory, run.fixedEffects, run.clusterBy].every(list => Array.isArray(list) && list.every(x => typeof x === "string")) || !number(run.nobs) || typeof run.eligible !== "boolean" || run.reason !== null && typeof run.reason !== "string")) throw Error("原运行列表格式不一致，请刷新后重试。")
      setCatalog(old => ({ scope, runs: [...new Map([...(offset && old.scope === scope ? old.runs : []), ...value.runs].map(run => [run.runId, run])).values()], nextOffset: value.nextOffset }))
    } catch (failure) { if (valid(request)) setError(failure instanceof Error ? failure.message : "原运行读取失败。") }
    finally { if (valid(request)) setLoading(false) }
  }
  useEffect(() => {
    abortSelection(); setChosen(""); setHistory([]); setRecord(undefined); setChecks([]); setNotice(undefined); setBusy(false); setReading(false); setLoading(!demo)
    setCatalog({ scope, runs: [], nextOffset: null }); void loadRuns()
    return () => { catalogRequest.current?.abort(); abortSelection() }
  }, [workspaceId, threadId, demo, refresh])
  useEffect(() => {
    const request = new AbortController(); historyRequest.current?.abort(); historyRequest.current = request; setHistory([])
    if (!selected || demo) return () => request.abort()
    api.verifications(workspaceId, threadId, selected.runId, request.signal).then(value => {
      if (!valid(request, selection)) return
      if (!Array.isArray(value) || value.some(entry => !entry || entry.runId !== selected.runId || entry.resultSHA256 !== selected.resultSHA256 || typeof entry.verificationId !== "string" || !entry.verificationId || !number(entry.createdAt) || !checksValid(entry.checks) || !Object.hasOwn(OUTCOME, entry.executionOutcome) || !entry.counts || Object.keys(STATUS).some(status => !Number.isSafeInteger(entry.counts[status as VerificationStatus]) || entry.counts[status as VerificationStatus] < 0))) throw Error("历史复算归属或格式不一致，请重新读取。")
      setHistory(value)
    }).catch(failure => { if (valid(request, selection)) setError(failure instanceof Error ? failure.message : "历史复算读取失败。") })
    return () => request.abort()
  }, [workspaceId, threadId, demo, selection, historyRefresh])
  useEffect(() => { detailRequest.current?.abort(); creation.current?.abort(); setRecord(undefined); setBusy(false); setReading(false) }, [workspaceId, threadId, demo, selection])
  const select = (value: string) => { abortSelection(); current.current.selection = value; setChosen(value); setRecord(undefined); setHistory([]); setError(undefined); setNotice(undefined); setBusy(false); setReading(false) }
  const read = async (entry: VerificationSummary) => {
    if (!selected || demo) return
    const request = new AbortController(); detailRequest.current?.abort(); detailRequest.current = request; setReading(true); setError(undefined); setRecord(undefined)
    try {
      const value = await api.verification(workspaceId, threadId, selected.runId, entry.verificationId, request.signal)
      if (valid(request, selection)) setRecord(acceptRecord(value, workspaceId, threadId, selected, { id: entry.verificationId, checks: entry.checks }))
    } catch (failure) { if (valid(request, selection)) setError(failure instanceof Error ? failure.message : "复算报告读取失败。") }
    finally { if (valid(request, selection)) setReading(false) }
  }
  const generate = async () => {
    if (!selected?.eligible || demo || busy || creation.current && !creation.current.signal.aborted) return
    const request = new AbortController(); creation.current = request; detailRequest.current?.abort(); setReading(false); setBusy(true); setError(undefined); setNotice(undefined); setRecord(undefined)
    const requested = [...checks]
    try {
      const value = await api.createVerification(workspaceId, threadId, selected.runId, { expectedResultSHA256: selected.resultSHA256, checks: requested }, request.signal)
      if (valid(request, selection)) { setRecord(acceptRecord(value, workspaceId, threadId, selected, { checks: requested })); setHistoryRefresh(value => value + 1) }
    } catch (failure) { if (valid(request, selection)) setError(failure instanceof Error ? failure.message : "独立复算失败。") }
    finally { if (valid(request, selection)) setBusy(false); if (creation.current === request) creation.current = null }
  }
  const cancel = () => { creation.current?.abort(); setBusy(false); setNotice("已请求取消；后台进程是否退出仍待确认，可稍后刷新历史。") }
  const shown = record?.report.workspaceId === workspaceId && record.report.threadId === threadId && record.report.runId === selected?.runId && record.report.resultSHA256 === selected.resultSHA256 ? record : undefined
  if (demo) return <p className="text-xs text-mute">录制演示仅供查看；退出后可选择原运行进行独立复算。</p>
  return <div className="min-w-0 space-y-3 text-xs leading-relaxed">
    <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium">独立复算</h3><button type="button" onClick={() => setRefresh(value => value + 1)} disabled={loading || busy || reading} className="inline-flex items-center gap-1 rounded px-2 py-1 text-soft hover:bg-hover disabled:opacity-50"><RefreshCw size={12} />刷新原运行</button></div>
    <p className="text-mute">将增加本机固定计算，不调用模型；仅在你点击“开始独立复算”后运行。参考复算与秩诊断固定包含，逐项一致也不代表研究识别成立。</p>
    {loading ? <p role="status" className="text-mute">正在读取原运行…</p> : null}
    <section className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5">
      <label className="block min-w-0">原运行与结果版本<select aria-label="原运行与结果版本" value={selection} onChange={e => select(e.target.value)} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1"><option value="">请选择原运行及结果 SHA</option>{runs.map(run => <option key={keyOf(run)} value={keyOf(run)}>{run.dependent} · {run.runId} · SHA {run.resultSHA256.slice(0, 12)}{run.eligible ? "" : " · 不适用"}</option>)}</select></label>
      {!loading && !runs.length ? <p className="text-mute">当前研究没有后端可核对的已完成运行。</p> : null}
      {catalog.scope === scope && catalog.nextOffset !== null ? <button aria-label="更多原运行" type="button" disabled={loading} onClick={() => void loadRuns(catalog.nextOffset!)} className="rounded border border-line px-2 py-1 disabled:opacity-50">更多原运行</button> : null}
      {selected ? <><p className="break-all text-soft">原运行 {selected.runId} · N {selected.nobs}</p><p className="break-all font-mono text-[10px] text-mute">结果 SHA {selected.resultSHA256}</p><p className="break-words text-soft">因变量 {selected.dependent} · 解释变量 {selected.explanatory.join("、") || "无"} · 固定效应 {selected.fixedEffects.join("、") || "无"} · 聚类 {selected.clusterBy.join("、") || "无"}</p>{!selected.eligible ? <p className="break-words text-warn">{selected.reason ?? "此原运行尚不适用独立复算。"}</p> : null}</> : null}
      <fieldset disabled={!selected?.eligible || busy} className="min-w-0 space-y-1"><legend className="mb-1 font-medium">可选不变量检查</legend>{VERIFICATION_CHECKS.map(check => <label key={check} className="flex min-w-0 items-start gap-1.5"><input type="checkbox" aria-label={check} checked={checks.includes(check)} onChange={e => setChecks(old => e.target.checked ? [...old, check] : old.filter(value => value !== check))} /><span className="min-w-0 break-words">{CHECKS[check]}</span></label>)}</fieldset>
      <button type="button" aria-label="开始独立复算" disabled={!selected?.eligible || busy || reading} onClick={() => void generate()} className="w-full rounded border border-line px-2 py-1.5 font-medium hover:bg-hover disabled:opacity-50">{busy ? "正在独立复算…" : "开始独立复算"}</button>
      {busy ? <button type="button" aria-label="取消复算请求" onClick={cancel} className="rounded border border-line px-2 py-1 text-soft">取消复算请求</button> : null}
    </section>
    {notice ? <p role="status" className="text-mute">{notice}</p> : null}
    {error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
    {selected ? <section aria-label="历史独立复算" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5"><div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-medium">历史独立复算</h4><button type="button" disabled={busy || reading} onClick={() => { setError(undefined); setHistoryRefresh(value => value + 1) }} className="rounded px-2 py-1 text-soft hover:bg-hover disabled:opacity-50">刷新历史</button></div>{history.length ? history.map(entry => <button type="button" key={entry.verificationId} aria-label={`读取复算报告 ${entry.verificationId}`} disabled={busy || reading} onClick={() => void read(entry)} className="block w-full min-w-0 space-y-0.5 rounded border border-line p-2 text-left hover:bg-hover disabled:opacity-50"><span className="block break-words">{new Date(entry.createdAt).toLocaleString()} · {OUTCOME[entry.executionOutcome]}</span><span className="block break-words text-mute">{Object.entries(STATUS).map(([status, label]) => `${label} ${entry.counts[status as VerificationStatus]}`).join(" · ")}</span></button>) : <p className="text-mute">当前没有已读取的历史报告。</p>}</section> : null}
    {reading ? <p role="status" className="text-mute">正在读取复算报告…</p> : null}
    {shown ? <VerificationReportView record={shown} /> : null}
  </div>
}
