import { useEffect, useRef, useState } from "react"
import type { ResearchBranchCandidate, ResearchBranchHistoryEntry, ResearchBranchOrigin, ResearchBranchPreview, ResearchBranchRecord, ResearchBranchRequest, ResearchBranchSource } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { BranchComparison } from "./BranchComparison"

const STATUS = { created: "已创建", creating: "创建中", failed: "创建失败", incomplete: "创建未完成", unavailable: "分支已移走或不可用" }
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const text = (v: unknown): v is string => typeof v === "string"
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const strings = (v: unknown) => Array.isArray(v) && v.every(text)
const keyOf = (run: ResearchBranchCandidate) => `${run.runId}:${run.resultSHA256}`
const sourceOf = (workspaceId: string, threadId: string, run: ResearchBranchCandidate): ResearchBranchSource => ({ workspaceId, threadId, runId: run.runId, turnId: run.turnId, specId: run.specId, specRevision: 1, resultSHA256: run.resultSHA256 })
const sourceValid = (s: ResearchBranchSource) => !!s && uuid(s.workspaceId) && uuid(s.threadId) && uuid(s.runId) && text(s.turnId) && !!s.turnId && /^[a-f0-9]{16}$/.test(s.specId) && s.specRevision === 1 && hash(s.resultSHA256)
const sameSource = (s: ResearchBranchSource, expected: ResearchBranchSource) => sourceValid(s) && Object.entries(expected).every(([key, value]) => s[key as keyof ResearchBranchSource] === value)
function need(value: unknown): asserts value { if (!value) throw Error("分支归属或格式不一致，请重新读取。") }
function acceptPreview(value: ResearchBranchPreview, source: ResearchBranchSource) {
  const b = value?.basis
  need(b && b.schema === "killstata_branch_basis" && b.version === 1 && hash(value.basisSHA256) && sameSource(b.source, source)
    && value.card && text(value.card.title) && Array.isArray(value.card.rows) && value.card.rows.length > 0 && value.card.rows.every(row => row && text(row.label) && text(row.value))
    && Array.isArray(b.inputs) && b.inputs.every(input => input && text(input.inputName) && text(input.name) && hash(input.sha256) && count(input.bytes) && hash(input.effectiveReadSHA256))
    && b.processing && hash(b.processing.planHash) && hash(b.processing.previewDigest) && hash(b.processing.previewSHA256) && Array.isArray(b.processing.prefixHashes) && b.processing.prefixHashes.every(hash)
    && hash(b.code?.digest) && hash(b.product?.digest) && b.environment && b.environment.platform === null && b.environment.effectiveEnv === null && b.environment.cacheReusable === false && b.environment.declared && Object.values(b.environment.declared).every(text)
    && b.decision && ["recorded", "unknown"].includes(b.decision.answerEvidence))
  return value
}
function acceptRecord(value: ResearchBranchRecord, expectedSource?: ResearchBranchSource, expected?: ResearchBranchRequest) {
  need(value && value.schema === "killstata_research_branch" && value.version === 1 && uuid(value.branchId) && uuid(value.clientActionId) && count(value.createdAt)
    && sourceValid(value.source) && (!expectedSource || sameSource(value.source, expectedSource)) && hash(value.basisSHA256) && hash(value.copySHA256)
    && value.child && uuid(value.child.threadId) && value.child.threadId !== value.source.threadId && value.child.workspace && uuid(value.child.workspace.id) && value.child.workspace.id !== value.source.workspaceId
    && text(value.child.workspace.name) && count(value.child.workspace.createdAt) && typeof value.templateEquivalent === "boolean" && value.creationGrantsExecution === false
    && (!expected || value.clientActionId === expected.clientActionId && value.source.resultSHA256 === expected.expectedResultSHA256 && value.basisSHA256 === expected.expectedBasisSHA256 && value.child.workspace.name === expected.name))
  return value
}
function acceptHistory(entries: ResearchBranchHistoryEntry[], source: ResearchBranchSource) {
  need(Array.isArray(entries))
  const ids = new Set<string>()
  for (const entry of entries) {
    need(entry && uuid(entry.clientActionId) && !ids.has(entry.clientActionId) && count(entry.at) && text(entry.name) && hash(entry.expectedBasisSHA256) && entry.expectedResultSHA256 === source.resultSHA256
      && Object.hasOwn(STATUS, entry.status) && (entry.error === null || !!entry.error && text(entry.error.code) && text(entry.error.message)))
    ids.add(entry.clientActionId)
    if (entry.record) {
      acceptRecord(entry.record, source)
      need(entry.record.clientActionId === entry.clientActionId && entry.record.basisSHA256 === entry.expectedBasisSHA256 && entry.record.child.workspace.name === entry.name)
    }
    need(entry.status !== "created" || !!entry.record)
  }
  return entries
}
function nextOffset(value: unknown, offset: number) { need(value === null || count(value) && value > offset); return value as number | null }

export function BranchBasisView({ preview }: { preview: ResearchBranchPreview }) {
  const b = preview.basis, rows = b.processing.finalProof?.rows
  return <article aria-label="固定研究基线" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs leading-relaxed">
    <h4 className="font-medium">{preview.card.title}</h4>
    <p className="text-mute">以下是原研究的固定来源与设定，不是新分支的执行批准。</p>
    <dl className="min-w-0 space-y-1">{preview.card.rows.map((row, index) => <div key={index} className="min-w-0"><dt className="font-medium text-soft">{row.label}</dt><dd className="whitespace-pre-wrap break-words">{row.value}</dd></div>)}</dl>
    <div className="min-w-0 space-y-1"><h5 className="font-medium">固定输入与处理</h5>{b.inputs.map((input, index) => <p key={index} className="break-all">{input.inputName} · {input.bytes} B · SHA {input.sha256}</p>)}<p>处理步骤 {b.processing.prefixHashes.length} · 实际行数 {typeof rows === "number" ? rows : "未知"}</p></div>
    <details className="min-w-0 rounded border border-line p-2"><summary className="cursor-pointer text-soft">来源版本与已记录环境</summary><div className="mt-1 min-w-0 space-y-1 break-all font-mono text-[10px] text-mute"><p>原运行 {b.source.runId}</p><p>原结果 SHA {b.source.resultSHA256}</p><p>基线 SHA {preview.basisSHA256}</p><p>处理预览 SHA {b.processing.previewSHA256}</p><p>代码 {b.code.digest}</p><p>产品 {b.product.digest}</p>{Object.entries(b.environment.declared).map(([name, version]) => <p key={name}>{name} {version}</p>)}<p>平台与生效环境：未知</p><p>原回答出处：{b.decision.answerEvidence === "recorded" ? "已记录引用" : "未知"}</p></div></details>
  </article>
}

type Props = { workspaceId: string; threadId: string; onOpenBranch(record: ResearchBranchRecord): void | Promise<void>; onOpenSource(source: ResearchBranchSource): void | Promise<void> }
/** 展示后端固定基线与创建收据；不启动模型，也不保存研究批准。 */
export function ResearchBranches({ workspaceId, threadId, onOpenBranch, onOpenSource }: Props) {
  const demo = isDemoReadOnly(), [refresh, setRefresh] = useState(0), scope = JSON.stringify([workspaceId, threadId, demo, refresh])
  const [catalog, setCatalog] = useState<{ scope: string; runs: ResearchBranchCandidate[]; nextOffset: number | null; unavailable: number }>({ scope: "", runs: [], nextOffset: null, unavailable: 0 })
  const [chosen, setChosen] = useState(""), [name, setName] = useState("新设定"), [basis, setBasis] = useState<{ selection: string; preview: ResearchBranchPreview }>(), [origin, setOrigin] = useState<{ scope: string; value: ResearchBranchOrigin }>()
  const [history, setHistory] = useState<{ selection: string; entries: ResearchBranchHistoryEntry[]; nextOffset: number | null }>({ selection: "", entries: [], nextOffset: null }), [created, setCreated] = useState<ResearchBranchRecord>()
  const [loading, setLoading] = useState(true), [reading, setReading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [notice, setNotice] = useState<string>()
  const catalogRequest = useRef<AbortController | null>(null), basisRequest = useRef<AbortController | null>(null), historyRequest = useRef<AbortController | null>(null), originRequest = useRef<AbortController | null>(null), creation = useRef<AbortController | null>(null)
  const attempt = useRef<{ signature: string; body: ResearchBranchRequest } | null>(null), mounted = useRef(true)
  const runs = catalog.scope === scope ? catalog.runs : [], selected = runs.find(run => keyOf(run) === chosen), selection = selected ? keyOf(selected) : ""
  const current = useRef({ scope, selection, runId: selected?.runId }); current.current = { scope, selection, runId: selected?.runId }
  const valid = (request: AbortController, key?: string) => mounted.current && !request.signal.aborted && current.current.scope === scope && (key === undefined || current.current.selection === key) && !isDemoReadOnly()
  const abortSelection = () => { basisRequest.current?.abort(); historyRequest.current?.abort(); creation.current?.abort(); originRequest.current?.abort() }
  const abortAll = () => { catalogRequest.current?.abort(); abortSelection() }
  const clearSelection = () => { abortSelection(); current.current.selection = ""; current.current.runId = undefined; setChosen(""); setBasis(undefined); setCreated(undefined); setHistory({ selection: "", entries: [], nextOffset: null }); setBusy(false); setReading(false) }
  const loadRuns = async (offset = 0) => {
    if (demo) return
    const request = new AbortController(); catalogRequest.current?.abort(); catalogRequest.current = request; setLoading(true)
    try {
      const value = await api.branchRuns(workspaceId, threadId, offset, request.signal)
      if (!valid(request)) return
      need(value && Array.isArray(value.runs) && count(value.unavailable))
      const seen = new Set<string>()
      for (const run of value.runs) { need(run && uuid(run.runId) && !seen.has(run.runId) && text(run.turnId) && /^[a-f0-9]{16}$/.test(run.specId) && hash(run.resultSHA256) && text(run.dependent) && [run.explanatory, run.controls, run.fixedEffects, run.clusterBy].every(strings) && typeof run.nobs === "number" && Number.isFinite(run.nobs) && run.nobs >= 0 && typeof run.eligible === "boolean" && (run.reason === null || text(run.reason))); seen.add(run.runId) }
      const next = nextOffset(value.nextOffset, offset), replacement = value.runs.find(run => run.runId === current.current.runId)
      if (replacement && keyOf(replacement) !== current.current.selection) clearSelection()
      setCatalog(old => ({ scope, runs: [...new Map([...(offset && old.scope === scope ? old.runs : []), ...value.runs].map(run => [run.runId, run])).values()], nextOffset: next, unavailable: value.unavailable }))
    } catch (failure) { if (valid(request)) setError(failure instanceof Error ? failure.message : "父运行读取失败。") }
    finally { if (valid(request)) setLoading(false) }
  }
  const loadHistory = async (offset = 0) => {
    if (!selected || demo) return
    const request = new AbortController(); historyRequest.current?.abort(); historyRequest.current = request
    try {
      const value = await api.branchHistory(workspaceId, threadId, selected.runId, offset, request.signal)
      if (!valid(request, selection)) return
      const entries = acceptHistory(value?.entries, sourceOf(workspaceId, threadId, selected)), next = nextOffset(value.nextOffset, offset)
      setHistory(old => ({ selection, entries: [...new Map([...(offset && old.selection === selection ? old.entries : []), ...entries].map(entry => [entry.clientActionId, entry])).values()], nextOffset: next }))
    } catch (failure) { if (valid(request, selection)) setError(failure instanceof Error ? failure.message : "创建记录读取失败。") }
  }
  useEffect(() => {
    mounted.current = true; abortAll(); clearSelection(); setCatalog({ scope, runs: [], nextOffset: null, unavailable: 0 }); setOrigin(undefined); setError(undefined); setNotice(undefined); setLoading(!demo)
    if (!demo) void loadRuns()
    return () => { mounted.current = false; abortAll() }
  }, [scope])
  useEffect(() => {
    const request = new AbortController(); originRequest.current?.abort(); originRequest.current = request
    if (!demo) api.branchOrigin(workspaceId, request.signal).then(value => {
      if (!valid(request)) return
      const record = acceptRecord(value?.record); need(record.child.workspace.id === workspaceId && value.preview?.basisSHA256 === record.basisSHA256)
      setOrigin({ scope, value: { record, preview: acceptPreview(value.preview, record.source) } })
    }).catch(failure => { if (valid(request)) { setOrigin(undefined); if (failure?.status !== 404) setError(failure instanceof Error ? failure.message : "分支来源读取失败。") } })
    return () => request.abort()
  }, [scope, selection])
  useEffect(() => {
    basisRequest.current?.abort(); historyRequest.current?.abort(); creation.current?.abort(); setBasis(undefined); setCreated(undefined); setBusy(false); setReading(!!selected?.eligible); setHistory({ selection, entries: [], nextOffset: null })
    if (!selected || demo) return
    void loadHistory()
    if (!selected.eligible) return
    const request = new AbortController(); basisRequest.current = request
    api.branchBasis(workspaceId, threadId, selected.runId, selected.resultSHA256, request.signal).then(value => {
      if (valid(request, selection)) setBasis({ selection, preview: acceptPreview(value, sourceOf(workspaceId, threadId, selected)) })
    }).catch(failure => { if (valid(request, selection)) setError(failure instanceof Error ? failure.message : "基线读取失败。") })
      .finally(() => { if (valid(request, selection)) setReading(false) })
    return () => { request.abort(); historyRequest.current?.abort(); creation.current?.abort() }
  }, [scope, selection])
  const select = (value: string) => { clearSelection(); attempt.current = null; const run = runs.find(run => keyOf(run) === value); current.current.selection = run ? value : ""; current.current.runId = run?.runId; setChosen(run ? value : ""); setError(undefined); setNotice(undefined) }
  const rename = (value: string) => { if (value.trim() !== name.trim()) { creation.current?.abort(); attempt.current = null; setCreated(undefined); setBusy(false) }; setName(value) }
  const shownBasis = basis?.selection === selection ? basis.preview : undefined
  const generate = async () => {
    if (!selected?.eligible || !shownBasis || demo || busy || creation.current && !creation.current.signal.aborted) return
    if (!name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) || new TextDecoder().decode(new TextEncoder().encode(name)) !== name) { setError("分支名称须为1至80个字符，且不能含控制字符。"); return }
    const signature = JSON.stringify([workspaceId, threadId, selected.runId, selected.resultSHA256, shownBasis.basisSHA256, name.trim()])
    if (attempt.current?.signature !== signature) attempt.current = { signature, body: { clientActionId: crypto.randomUUID(), expectedResultSHA256: selected.resultSHA256, expectedBasisSHA256: shownBasis.basisSHA256, name: name.trim() } }
    const body = { ...attempt.current.body }, request = new AbortController(); creation.current = request; setBusy(true); setError(undefined); setNotice(undefined); setCreated(undefined)
    try {
      const value = await api.createResearchBranch(workspaceId, threadId, selected.runId, body, request.signal)
      if (valid(request, selection)) { setCreated(acceptRecord(value, shownBasis.basis.source, body)); setNotice("独立分支已创建，尚未开始研究计算。"); void loadHistory() }
    } catch (failure) { if (valid(request, selection)) setError(failure instanceof Error ? failure.message : "分支创建未确认，请查看创建记录后重试。") }
    finally { if (valid(request, selection)) setBusy(false); if (creation.current === request) creation.current = null }
  }
  const cancel = () => { creation.current?.abort(); setBusy(false); setNotice("已请求取消；若请求此前已完成，可在创建记录中查看。后台进程是否结束仍待确认。"); void loadHistory() }
  const navigate = async (action: () => void | Promise<void>) => { const key = selection; try { if (mounted.current && current.current.scope === scope && current.current.selection === key && !isDemoReadOnly()) await action() } catch (failure) { if (mounted.current && current.current.scope === scope && current.current.selection === key && !isDemoReadOnly()) setError(failure instanceof Error ? failure.message : "研究打开失败。") } }
  const shownCreated = selected && created && sameSource(created.source, sourceOf(workspaceId, threadId, selected)) ? created : undefined
  const shownOrigin = origin?.scope === scope ? origin.value : undefined
  if (demo) return <p className="text-xs text-mute">录制演示仅供查看；退出演示后可选择原研究创建独立分支。</p>
  return <div className="min-w-0 space-y-3 text-xs leading-relaxed">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">研究分支</h3><button type="button" aria-label="刷新分支" onClick={() => { abortAll(); setRefresh(value => value + 1) }} className="rounded px-2 py-1 text-soft hover:bg-hover">刷新分支</button></div>
    <p className="text-mute">复制选定研究的固定输入、设定和来源产物，创建独立工作区。创建不会开始估计，后续如何继续由你决定。</p>
    {shownOrigin ? <section aria-label="此分支的原研究" className="min-w-0 space-y-2"><h4 className="font-medium">此分支的原研究</h4><BranchBasisView preview={shownOrigin.preview} /><button type="button" aria-label="打开原研究" onClick={() => navigate(() => onOpenSource(shownOrigin.record.source))} className="rounded border border-line px-2 py-1 hover:bg-hover">打开原研究</button><BranchComparison key={scope} workspaceId={workspaceId} threadId={threadId} origin={shownOrigin} runs={runs} /></section> : null}
    {loading ? <p role="status" className="text-mute">正在读取父运行…</p> : null}
    {catalog.scope === scope && catalog.unavailable > 0 ? <p className="text-warn">本次有{catalog.unavailable}份运行记录暂无法核对。</p> : null}
    <section className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5">
      <label className="block min-w-0">父运行与结果版本<select aria-label="父运行与结果版本" value={selection} onChange={e => select(e.target.value)} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1"><option value="">请选择父运行及结果版本</option>{runs.map(run => <option key={keyOf(run)} value={keyOf(run)}>{run.dependent} · N {run.nobs} · {run.runId.slice(0, 8)} · SHA {run.resultSHA256.slice(0, 12)}{run.eligible ? "" : " · 不适用"}</option>)}</select></label>
      {!loading && !runs.length ? <p className="text-mute">当前研究没有可列出的已完成运行。</p> : null}
      {catalog.scope === scope && catalog.nextOffset !== null ? <button type="button" aria-label="更多父运行" disabled={loading} onClick={() => loadRuns(catalog.nextOffset!)} className="rounded border border-line px-2 py-1 disabled:opacity-50">更多父运行</button> : null}
      {selected && !selected.eligible ? <p className="break-words text-warn">{selected.reason ?? "此运行缺少分支所需的完整来源。"}</p> : null}
      {reading ? <p role="status" className="text-mute">正在固定研究基线…</p> : null}
      {shownBasis ? <BranchBasisView preview={shownBasis} /> : null}
      <label className="block min-w-0">分支名称<input aria-label="分支名称" value={name} maxLength={80} disabled={busy} onChange={e => rename(e.target.value)} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-2 py-1" /></label>
      <button type="button" aria-label="创建独立分支" disabled={!selected?.eligible || !shownBasis || reading || busy || !name.trim()} onClick={generate} className="w-full rounded border border-line px-2 py-1.5 font-medium hover:bg-hover disabled:opacity-50">{busy ? "正在创建独立分支…" : "创建独立分支"}</button>
      {busy ? <button type="button" aria-label="取消创建请求" onClick={cancel} className="rounded border border-line px-2 py-1 text-soft">取消创建请求</button> : null}
    </section>
    {notice ? <p role="status" className="break-words text-mute">{notice}</p> : null}{error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
    {shownCreated ? <section aria-label="新分支已创建" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5"><p className="break-words">{shownCreated.child.workspace.name} · 已创建</p>{!shownCreated.templateEquivalent ? <p className="text-mute">原研究模板与当前路径模板有差异；原设定作为来源保留。</p> : null}<button type="button" aria-label="打开新分支" onClick={() => navigate(() => onOpenBranch(shownCreated))} className="rounded border border-line px-2 py-1 hover:bg-hover">打开新分支</button></section> : null}
    {selected ? <section aria-label="创建记录" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5"><div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-medium">创建记录</h4><button type="button" aria-label="刷新创建记录" onClick={() => loadHistory()} className="rounded px-2 py-1 text-soft hover:bg-hover">刷新记录</button></div>{history.selection === selection && history.entries.length ? history.entries.map(entry => <article key={entry.clientActionId} className="min-w-0 rounded border border-line p-2"><p className="break-words">{entry.name} · {STATUS[entry.status]}</p><p className="break-all font-mono text-[10px] text-mute">基线 {entry.expectedBasisSHA256}</p>{entry.error ? <p className="break-words text-warn">{entry.error.message}</p> : null}{entry.record && entry.status === "created" ? <button type="button" aria-label={`打开已创建分支 ${entry.clientActionId}`} onClick={() => navigate(() => onOpenBranch(entry.record!))} className="mt-1 rounded border border-line px-2 py-1 hover:bg-hover">打开分支</button> : null}</article>) : <p className="text-mute">当前没有已读取的创建记录。</p>}{history.selection === selection && history.nextOffset !== null ? <button type="button" aria-label="更多创建记录" onClick={() => loadHistory(history.nextOffset!)} className="rounded border border-line px-2 py-1">更多创建记录</button> : null}</section> : null}
  </div>
}
