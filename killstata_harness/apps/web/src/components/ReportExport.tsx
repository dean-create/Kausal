import { Download, FileSpreadsheet } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { Delivery, ReportFileName, ReportOptions, ReportPreset, ReportRecord, ReportRequest, ReportRole } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"
import { getPrefs } from "../prefs"
import { isCurrentReportListGeneration, isCurrentReportListScope, setPreview, useReportListGenerations } from "../store"
import { canDownloadReproductionBundle, ReproductionDownload } from "./ReproductionDownload"

const FORMATS: Partial<Record<ReportFileName, string>> = { "table.docx": "Word", "table.xlsx": "Excel", "table.md": "Markdown", "table.csv": "CSV", "table.tex": "LaTeX", "table.json": "表数据", "derivation.json": "来源清单" }
const ROLES: [ReportRole, string][] = [["main", "主结果"], ["robustness", "稳健性"], ["exploratory", "探索性"]]
const JOURNAL_PRESETS: [ReportPreset, string][] = [
  ["default", "默认排版"],
  ["ej_zh", "《经济研究》"],
  ["glsj_zh", "《管理世界》"],
  ["aer", "AER"],
  ["qje", "QJE"],
  ["jpe", "JPE"],
]
const PRESET_LABELS: Record<ReportPreset, string> = Object.fromEntries(JOURNAL_PRESETS) as Record<ReportPreset, string>
const defaults = (delivery: Delivery): ReportOptions => {
  const journal = getPrefs().journal
  if (delivery.environment?.ar_f) {
    return {
      title: delivery.title,
      interpretation: delivery.summary ?? "",
      limitations: "",
      precision: journal.precision,
      uncertainty: "ci",
      stars: false,
      preset: "default",
    }
  }
  return {
    title: delivery.title,
    interpretation: delivery.summary ?? "",
    limitations: "",
    precision: journal.precision,
    uncertainty: journal.uncertainty,
    stars: journal.stars,
    preset: journal.preset,
  }
}

export function reportDraft(workspaceId: string, delivery: Delivery, candidates: ReportRequest["models"], record?: ReportRecord) {
  const saved = record?.workspaceId === workspaceId && record.deliveryId === delivery.id && record.models.every(model => candidates.some(candidate => candidate.path === model.path)) ? record : undefined
  const first = candidates.find(model => model.role === "main") ?? candidates[0]
  const options: ReportOptions = saved ? { title: saved.options.title, interpretation: saved.options.interpretation, limitations: saved.options.limitations, precision: saved.options.precision, uncertainty: saved.options.uncertainty, stars: saved.options.stars, ...(saved.options.preset ? { preset: saved.options.preset } : {}) } : defaults(delivery)
  return { options, models: saved ? saved.models.map(({ path, label, role }) => ({ path, label, role })) : first ? [{ ...first }] : [] }
}

export function ReportLinks({ workspaceId, report, delivery, summaryLabel, children }: { workspaceId: string; report: ReportRecord; delivery?: Delivery; summaryLabel?: string; children?: React.ReactNode }) {
  const arF = report.resultKind === "arci", figure = arF ? "confidence-set.svg" : "coefficients.svg", figureLabel = arF ? "AR-F 置信集" : "系数与置信区间"
  const open = (name: ReportFileName) => setPreview({ title: name, url: api.reportFileUrl(workspaceId, report.id, name, true), download: api.reportFileUrl(workspaceId, report.id, name),
    ...(name === "report.md" ? { resources: { [figure]: api.reportFileUrl(workspaceId, report.id, figure, true) } } : {}),
    ...(name === figure ? { imageWidth: 1000 } : {}) })
  const primaryTable = (["table.docx", "table.xlsx", "table.md", "table.tex", "table.csv"] as ReportFileName[]).find(p => report.files.some(f => f.path === p))
  const hasRepro = delivery?.id === report.deliveryId && canDownloadReproductionBundle(delivery)
  const hasSampleFlow = Boolean(delivery?.files?.some(f => /(?:^|\/)sample_flow\.json$/i.test(f.path)))
  return <div className="min-w-0 space-y-2 text-xs">
    <div className="flex items-stretch gap-2">
      <a href={primaryTable ? api.reportFileUrl(workspaceId, report.id, primaryTable) : api.reportBundleUrl(workspaceId, report.id)} download
        className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90">
        <Download size={13} /><span>下载论文表</span>
      </a>
      {hasRepro ? <ReproductionDownload compact workspaceId={workspaceId} delivery={delivery} reportId={delivery.ledger?.managed?.runId ? report.id : undefined} /> : (
        <a href={api.reportBundleUrl(workspaceId, report.id)} download className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover">
          <Download size={13} /><span>下载表图包</span>
        </a>
      )}
    </div>
    {report.files.some(f => f.path === figure) ? <button type="button" aria-label={`放大${figureLabel}图`} title={`放大${figureLabel}图`} onClick={() => open(figure)} className="block w-full overflow-hidden rounded-lg border border-line bg-white p-2 transition-colors hover:border-line-strong">
      <img src={api.reportFileUrl(workspaceId, report.id, figure, true)} alt={figureLabel} className="max-h-36 w-full object-contain" />
    </button> : null}
    <details className="rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5">
      <summary className="cursor-pointer font-medium text-soft hover:text-ink">{summaryLabel ?? "更多格式与报告详情"}</summary>
      <div className="mt-2 space-y-2 pb-1">
        <p className="break-words font-medium">{report.options.title}</p>
        <p className="text-mute">{report.options.precision} 位小数 · {arF ? "AR-F 置信集" : report.options.uncertainty === "se" ? "标准误" : report.options.uncertainty === "t" ? "t 值" : "置信区间"}{report.options.preset && report.options.preset !== "default" ? ` · ${PRESET_LABELS[report.options.preset] ?? report.options.preset}` : ""} · {report.models.length} 个模型</p>
        <p className="text-mute">{tidyPaths(report.notice)}</p>
        <div className="flex flex-wrap gap-1.5">
          {report.files.filter(f => FORMATS[f.path]).map(f => <a key={f.path} href={api.reportFileUrl(workspaceId, report.id, f.path)} download className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 hover:bg-hover"><Download size={12} />{FORMATS[f.path]}</a>)}
          {delivery ? <a href={api.stataDoUrl(workspaceId, delivery.id)} download title="随附参考脚本，未在 Stata 中运行" className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 hover:bg-hover"><Download size={12} />Stata (.do)</a> : null}
          {delivery && hasSampleFlow ? <>
            <a href={api.appendixA1Url(workspaceId, delivery.id, "docx", report.options.preset)} download className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 hover:bg-hover"><Download size={12} />附录表 A1（Word）</a>
            <a href={api.appendixA1Url(workspaceId, delivery.id, "tex", report.options.preset)} download className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 hover:bg-hover"><Download size={12} />A1（LaTeX）</a>
          </> : null}
          {report.files.some(f => f.path === "report.md") ? <button type="button" onClick={() => open("report.md")} className="rounded border border-line bg-card px-2 py-1 hover:bg-hover">预览报告</button> : null}
          {hasRepro ? <a href={api.reportBundleUrl(workspaceId, report.id)} download className="rounded border border-line bg-card px-2 py-1 hover:bg-hover">下载表图包</a> : null}
        </div>
        {children}
      </div>
    </details>
  </div>
}

/** 排版选择独立于估计授权；请求只引用这次交付已冻结的结果。 */
export function ReportExport({ workspaceId, delivery, onEmptyChange, summaryLabel, children }: { workspaceId: string; delivery: Delivery; onEmptyChange?: (empty: boolean) => void; summaryLabel?: string; children?: React.ReactNode }) {
  const demo = isDemoReadOnly(), arF = !!delivery.environment?.ar_f
  const unsupported = arF && (delivery.environment?.ar_f !== "killstata.ar_f@1" || !delivery.ledger?.managed?.runId)
  const lists = useReportListGenerations(workspaceId), listGeneration = lists.byThread[delivery.threadId] ?? 0
  const [candidates, setCandidates] = useState<ReportRequest["models"]>([])
  const [models, setModels] = useState<ReportRequest["models"]>([])
  const [options, setOptions] = useState<ReportOptions>(() => defaults(delivery))
  const [precisionInput, setPrecisionInput] = useState<string>(() => String(defaults(delivery).precision))
  const [reports, setReports] = useState<ReportRecord[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(true), [error, setError] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const scope = JSON.stringify([workspaceId, delivery.threadId, delivery.id, delivery.title, lists.epoch, demo, arF, unsupported, refresh])
  const generation = useRef<AbortController | null>(null)
  const listRequest = useRef<AbortController | null>(null), owner = useRef({ scope, initialized: false, alive: false })
  if (owner.current.scope !== scope) owner.current = { scope, initialized: false, alive: false }
  const session = owner.current, currentScope = () => session.alive && owner.current === session && isCurrentReportListScope(workspaceId, lists.epoch)
  const belongs = (record: ReportRecord) => record.workspaceId === workspaceId && record.deliveryId === delivery.id && record.threadId === delivery.threadId && record.resultKind === (arF ? "arci" : undefined)
  useEffect(() => {
    session.alive = true
    const initOpts = defaults(delivery)
    setCandidates([]); setModels([]); setReports([]); setSelectedId(undefined); setOptions(initOpts); setPrecisionInput(String(initOpts.precision)); setError(undefined); setBusy(false); setLoading(!demo && !unsupported && lists.epoch >= 0)
    onEmptyChange?.(false)
    return () => { session.alive = false; generation.current?.abort() }
  }, [session])
  useEffect(() => {
    const controller = new AbortController(), initialize = !session.initialized
    const valid = () => currentScope() && !controller.signal.aborted && isCurrentReportListGeneration(workspaceId, delivery.threadId, lists.epoch, listGeneration)
    listRequest.current = controller
    if (!demo && !unsupported && currentScope()) {
      setError(undefined)
      Promise.all([initialize ? api.reportModelCandidates(workspaceId, delivery.id, controller.signal) : Promise.resolve(undefined), api.reports(workspaceId, delivery.id, controller.signal)]).then(([available, previous]) => {
        if (!valid()) return
        if (!previous.every(belongs)) throw Error("已有表图归属不一致，请重新读取。")
        setReports(previous); setSelectedId(id => previous.some(record => record.id === id) ? id : previous[0]?.id)
        if (initialize) {
          const avail = available ?? []
          setCandidates(avail)
          onEmptyChange?.(avail.length === 0)
          const draft = reportDraft(workspaceId, delivery, avail, previous[0])
          setModels(draft.models); setOptions(draft.options); setPrecisionInput(String(draft.options.precision)); session.initialized = true
        }
      }).catch(e => { if (valid()) { setError(initialize ? tidyPaths(e.message ?? "无法读取论文表来源。") : "已有表图暂时无法读取，请稍后重试。"); if (initialize) onEmptyChange?.(false) } }).finally(() => { if (valid() && initialize) setLoading(false) })
    }
    return () => controller.abort()
  }, [session, listGeneration])
  const generate = async () => {
    if (demo || unsupported || !currentScope() || !session.initialized) return
    const parsedPrecision = precisionInput.trim() === "" ? Number.NaN : Number(precisionInput)
    if (!Number.isInteger(parsedPrecision) || parsedPrecision < 0 || parsedPrecision > 12) {
      setError("小数位数须为 0 到 12 之间的整数。")
      return
    }
    const controller = new AbortController(); generation.current?.abort(); generation.current = controller
    const valid = () => currentScope() && !controller.signal.aborted
    setBusy(true); setError(undefined)
    try {
      const report = await api.createReport(workspaceId, delivery.id, { ...options, precision: parsedPrecision, ...(arF ? { uncertainty: "ci", stars: false } : {}), models }, controller.signal)
      if (valid()) {
        if (!belongs(report)) throw Error("表图归属不一致，请重新读取。")
        listRequest.current?.abort(); setReports(old => [report, ...old.filter(previous => previous.id !== report.id)]); setSelectedId(report.id)
      }
    } catch (e) { if (valid()) setError(e instanceof Error ? tidyPaths(e.message) : "论文表生成失败。") }
    finally { if (valid()) setBusy(false) }
  }
  const move = (index: number, delta: number) => setModels(old => {
    const next = [...old], target = index + delta
    if (target < 0 || target >= next.length) return old
    const previous = next[index]!; next[index] = next[target]!; next[target] = previous
    return next
  })
  const updateModel = (index: number, change: Partial<ReportRequest["models"][number]>) => setModels(old => old.map((model, i) => i === index ? { ...model, ...change } : model))
  const current = session.initialized ? reports.find(r => r.id === selectedId) ?? reports[0] : undefined
  if (demo) return <p className="mt-2 text-xs text-mute">录制演示仅供查看；退出后可从交付结果生成论文表。</p>
  if (unsupported) return <p className="mt-2 text-xs text-mute">生成 AR-F 置信集报告需要已正式交付的受管主结果。</p>
  if (!loading && session.initialized && !candidates.length && !error) return null
  const customForm = session.initialized && candidates.length ? (
    <details className="rounded-lg border border-line bg-card px-2.5 py-1.5">
      <summary className="cursor-pointer font-medium text-soft hover:text-ink">自定义表图排版{reports.length > 1 ? `（${reports.length} 个版本）` : ""}</summary>
      <div className="mt-2 space-y-2">
        {reports.length > 1 ? <label className="block text-soft">已有版本<select aria-label="已有表图版本" value={current?.id ?? ""} disabled={busy} onChange={e => {
          const selected = reports.find(report => report.id === e.target.value)
          setSelectedId(e.target.value)
          const draft = reportDraft(workspaceId, delivery, candidates, selected); setModels(draft.models); setOptions(draft.options); setPrecisionInput(String(draft.options.precision))
        }} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-1 py-1">{reports.map(report => <option key={report.id} value={report.id}>{new Date(report.createdAt).toLocaleString()} · {report.options.precision} 位小数</option>)}</select></label> : null}
        <form onSubmit={e => { e.preventDefault(); void generate() }}>
          <fieldset disabled={busy || loading} className="min-w-0 space-y-2">
            <label className="block">标题<input required maxLength={500} value={options.title} onChange={e => setOptions(old => ({ ...old, title: e.target.value }))} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-2 py-1" /></label>
            {!arF ? <details><summary className="cursor-pointer text-soft">选择和排列模型（已选 {models.length}/8）</summary>
              <div className="mt-1 space-y-1">{candidates.map(candidate => <label key={candidate.path} className="flex min-w-0 items-start gap-1.5">
                <input type="checkbox" checked={models.some(m => m.path === candidate.path)} disabled={!models.some(m => m.path === candidate.path) && models.length >= 8} onChange={e => setModels(old => e.target.checked ? [...old, candidate] : old.filter(m => m.path !== candidate.path))} />
                <span className="min-w-0 break-words">{candidate.label}</span>
              </label>)}</div>
            </details> : null}
            {models.map((model, index) => <div key={model.path} className="min-w-0 space-y-1 rounded border border-line bg-card p-1.5">
              <label className="block">模型 {index + 1} 表头<input required maxLength={500} value={model.label} onChange={e => updateModel(index, { label: e.target.value })} className="mt-1 w-full min-w-0 rounded border border-line bg-sunk px-2 py-1" /></label>
              {!arF ? <div className="flex flex-wrap gap-1"><select aria-label={`模型 ${index + 1} 角色`} value={model.role} onChange={e => updateModel(index, { role: e.target.value as ReportRole })} className="min-w-0 rounded border border-line bg-sunk px-1 py-1">{ROLES.map(([role, label]) => <option key={role} value={role}>{label}</option>)}</select>
                <button type="button" disabled={!index} onClick={() => move(index, -1)} className="rounded px-2 py-1 hover:bg-hover disabled:opacity-40">上移</button><button type="button" disabled={index === models.length - 1} onClick={() => move(index, 1)} className="rounded px-2 py-1 hover:bg-hover disabled:opacity-40">下移</button></div>
              : null}
            </div>)}
            {!arF ? (
              <label className="block">期刊格式预设
                <select aria-label="期刊格式预设" value={options.preset ?? "default"} onChange={e => {
                  const preset = e.target.value as ReportPreset
                  setOptions(old => ({
                    ...old,
                    preset,
                    ...(preset === "ej_zh" || preset === "glsj_zh" ? { uncertainty: "t" as const } : preset === "aer" || preset === "qje" || preset === "jpe" ? { uncertainty: "se" as const } : {}),
                  }))
                }} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-1 py-1">
                  {JOURNAL_PRESETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
            ) : null}
            <div className="grid grid-cols-2 gap-2"><label>小数位数<input type="number" min={0} max={12} required value={precisionInput} onChange={e => {
              const raw = e.target.value
              setPrecisionInput(raw)
              if (raw.trim() !== "") {
                const n = Number(raw)
                if (Number.isInteger(n) && n >= 0 && n <= 12) setOptions(old => ({ ...old, precision: n }))
              }
            }} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-2 py-1" /></label>
              {!arF ? <label>不确定性<select aria-label="不确定性" value={options.uncertainty} onChange={e => setOptions(old => ({ ...old, uncertainty: e.target.value as "se" | "ci" | "t" }))} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-1 py-1"><option value="se">标准误</option><option value="t">t 值</option><option value="ci">置信区间</option></select></label> : null}</div>
            {!arF ? <label className="flex items-center gap-1.5"><input type="checkbox" checked={options.stars} onChange={e => setOptions(old => ({ ...old, stars: e.target.checked }))} />显示显著性星号（仅使用已有 p 值）</label> : null}
            <details><summary className="cursor-pointer text-soft">解释与局限（未经独立核验）</summary>
              <label className="mt-1 block">解释<textarea maxLength={100000} value={options.interpretation} onChange={e => setOptions(old => ({ ...old, interpretation: e.target.value }))} rows={3} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-2 py-1" /></label>
              <label className="mt-1 block">局限<textarea maxLength={100000} value={options.limitations} onChange={e => setOptions(old => ({ ...old, limitations: e.target.value }))} rows={2} className="mt-1 w-full min-w-0 rounded border border-line bg-card px-2 py-1" /></label>
            </details>
            <button disabled={!models.length || busy || loading} className="w-full rounded border border-line bg-card px-2 py-1.5 font-medium hover:bg-hover disabled:opacity-50">{busy ? "正在生成…" : arF ? "更新置信集报告" : "按此排版更新论文表"}</button>
          </fieldset>
        </form>
      </div>
    </details>
  ) : null
  return <section aria-label={arF ? "AR-F 置信集报告" : "论文表图"} className="mt-2 min-w-0 space-y-2 text-xs">
    {loading ? <p role="status" className="text-mute">{arF ? "AR-F 置信集报告" : "论文表图"}加载中…</p> : null}
    {session.alive && error ? (
      <div role="alert" className="space-y-1 rounded-lg border border-danger/40 bg-danger-soft/70 px-2.5 py-2 text-danger">
        <p className="break-words">{error}</p>
        {!candidates.length ? <button type="button" onClick={() => setRefresh(n => n + 1)} className="underline">重新读取</button> : null}
      </div>
    ) : null}
    {current ? (
      <ReportLinks workspaceId={workspaceId} report={current} delivery={delivery} summaryLabel={summaryLabel ?? (children ? "展开全部" : undefined)}>
        {customForm}
        {children}
      </ReportLinks>
    ) : (
      <>
        {session.initialized && candidates.length ? (
          <div className="flex flex-wrap items-stretch gap-2">
            <button type="button" disabled={!models.length || busy} onClick={() => void generate()} className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-50">
              <FileSpreadsheet size={13} /><span>{busy ? "正在生成…" : arF ? "生成置信集报告" : "生成论文表图"}</span>
            </button>
            {canDownloadReproductionBundle(delivery) ? <ReproductionDownload compact workspaceId={workspaceId} delivery={delivery} /> : null}
            <a href={api.stataDoUrl(workspaceId, delivery.id)} download title="随附参考脚本，未在 Stata 中运行" className="inline-flex shrink-0 items-center justify-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover">
              <Download size={13} /><span>Stata (.do)</span>
            </a>
          </div>
        ) : null}
        {session.alive && error && !candidates.length && canDownloadReproductionBundle(delivery) ? (
          <div className="flex flex-wrap items-stretch gap-2">
            <ReproductionDownload compact workspaceId={workspaceId} delivery={delivery} />
            <a href={api.stataDoUrl(workspaceId, delivery.id)} download title="随附参考脚本，未在 Stata 中运行" className="inline-flex shrink-0 items-center justify-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover">
              <Download size={13} /><span>Stata (.do)</span>
            </a>
          </div>
        ) : null}
        {customForm || children ? (
          <details className="rounded-lg border border-line bg-sunk/60 px-2.5 py-1.5">
            <summary className="cursor-pointer font-medium text-soft hover:text-ink">{summaryLabel ?? (children ? "展开全部" : "自定义表图排版")}</summary>
            <div className="mt-2 space-y-2 pb-1">{customForm}{children}</div>
          </details>
        ) : null}
      </>
    )}
  </section>
}
