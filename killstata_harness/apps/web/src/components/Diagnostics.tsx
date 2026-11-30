import { useEffect, useId, useRef, useState } from "react"
import type { DiagnosticsCandidateCode, DiagnosticsCoverageMap, DiagnosticsExport, DiagnosticsView as DiagnosticsData } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { useStore } from "../store"

const CANDIDATE: Record<DiagnosticsCandidateCode, string> = { delivery_rework: "交付记录中存在返工线索", waiting_for_decision: "等待决定可能影响耗时", limit_reached: "存在限额触发记录", incomplete_records: "记录不完整可能影响判断" }
const COVERAGE = { complete: "完整", partial: "部分来源", missing: "缺少记录", invalid: "记录无效", limit: "超过读取范围" }
const SOURCES: Record<keyof DiagnosticsCoverageMap, string> = { outcomes: "过程记录", usage: "用量快照", instructions: "指令版本", answers: "回答回执", modelBinding: "模型绑定" }
const STATUS = { completed: "已完成", failed: "失败", interrupted: "已停止" }
const number = (value: number | null | undefined) => value == null ? "未知" : value.toLocaleString("zh-CN")
const duration = (value: number | null | undefined) => value == null ? "未知" : `${(value / 1000).toLocaleString("zh-CN")} 秒`
const pretty = (value: DiagnosticsExport) => JSON.stringify(value, null, 2) + "\n"
const INVALID = "诊断记录归属或格式不一致，请重新读取。", CHANGED = "诊断记录已变化，请重新读取后预览。"
const button = "rounded border border-line px-2 py-1.5 text-xs text-soft hover:bg-hover disabled:opacity-50"
type Props = { workspaceId: string; threadId: string; turnId?: string | null; variant?: "inline" | "card" }
type ViewProps = { title: string; variant?: "inline" | "card"; open?: boolean; view?: DiagnosticsData; loading?: boolean; downloading?: boolean; error?: string; preview?: boolean; onToggle?: () => void; onRead?: () => unknown; onPreview?: () => void; onDownload?: () => unknown }

/** Pure projection for the live panel and synthetic Gallery; no requests or downloads here. */
export function DiagnosticsView({ title, variant = "inline", open = false, view, loading = false, downloading = false, error, preview = false, onToggle, onRead, onPreview, onDownload }: ViewProps) {
  const panelId = useId(), busy = loading || downloading, observed = view?.observed, records = observed?.outcomeRecords, turn = observed?.turn
  const shell = variant === "card" ? "min-w-0 rounded-lg border border-line bg-card px-3 py-2 text-xs leading-relaxed" : "min-w-0 border-t border-line pt-2 text-xs leading-relaxed"
  const toggleCls = variant === "card" ? "w-full rounded py-0.5 text-left font-medium text-soft hover:text-ink" : "w-full rounded py-1.5 text-left font-medium text-accent hover:bg-hover"
  return <div className={shell}>
    <button type="button" aria-expanded={open} aria-controls={panelId} onClick={onToggle} className={toggleCls}>{title}</button>
    {open ? <section id={panelId} aria-label={title} tabIndex={0} className="thin-scroll max-h-[40vh] min-w-0 space-y-3 overflow-y-auto pt-2 pr-1">
      <div className="flex flex-wrap gap-2"><button type="button" aria-label="读取诊断" onClick={() => void onRead?.()} disabled={busy || !onRead} className={button}>{view ? "重新读取诊断" : "读取诊断"}</button>
        {view ? <button type="button" onClick={onPreview} disabled={busy || !onPreview} className={button}>预览导出内容</button> : null}</div>
      {loading ? <p role="status" className="text-mute">正在读取既有诊断记录…</p> : null}
      {error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
      {!view && !loading && !error ? <p className="text-mute">尚未读取。读取和导出不会开始研究、调用模型或执行分析。</p> : null}
      {view && observed ? <>
        {observed.observations ? <section aria-label="结构化执行观察" className="space-y-1">
          <h4 className="font-medium">可去重的执行观察</h4>
          <p className="text-mute">{COVERAGE[observed.observations.coverage]}；只统计已观察的原生事件，缺口不能解释为没有发生。</p>
          <p>唯一事件 {number(observed.observations.uniqueEvents)} · 重复行 {number(observed.observations.duplicateRows)} · 冲突 {number(observed.observations.conflicts)} · 坏行 {number(observed.observations.invalidRows)}</p>
          <p>提问 {number(observed.observations.counts.questions)} · 接收回答 {number(observed.observations.counts.answersReceived)} · 本地允许 {number(observed.observations.counts.localApprovals)} · 本地拒绝 {number(observed.observations.counts.localRefusals)}</p>
          <p>工具请求 {number(observed.observations.counts.gatewayTools)} · 工具失败 {number(observed.observations.counts.gatewayToolFailures)} · 命令 {number(observed.observations.counts.commands)} · 失败命令 {number(observed.observations.counts.failedCommands)}</p>
          <p>停止请求 {number(observed.observations.counts.cancelRequested)} · 应答 {number(observed.observations.counts.cancelAcknowledged)} · 完成 {number(observed.observations.counts.cancelCompleted)}</p>
          <p>上游观察 {number(observed.observations.counts.upstreamObserved)} · 实发尝试 {number(observed.observations.counts.upstreamAttempts)} · 报数已知 {number(observed.observations.counts.upstreamKnown)} · 报数未知 {number(observed.observations.counts.upstreamUnknown)}</p>
          {Object.hasOwn(observed.observations.counts, "trustedStateReads") ? <>
            <p>可信状态读取 {number(observed.observations.counts.trustedStateReads)} · 同范围重复读取 {number(observed.observations.counts.repeatedTrustedStateReads)} · 受限参数拒绝 {number(observed.observations.counts.apiParameterRejects)} · 输出限制 {number(observed.observations.counts.upstreamOutputLimits)}</p>
            <p className="text-mute">重复只指同内容同区间的模型读取，参数拒绝只涵盖已校验的受限工具；不推断任意Python行为。截断记录与消费是否已知分开，旧记录缺少指标仍为未知。</p>
          </> : null}
          <p>完整观察内上游报数 {number(observed.observations.reportedTokens)} tokens（非核账）· 命令耗时 {duration(observed.observations.commandDurationMs)} · 上游观察耗时 {duration(observed.observations.upstreamElapsedMs)}</p>
          <p className="text-mute">应答不代替停止完成；上游观察不等于实发，耗时不等于CPU或纯网络时间。版本来源：指令{observed.observations.versions.instructions === "recorded" ? "已记录" : observed.observations.versions.instructions === "mixed" ? "混合" : "未知"}，运行端{observed.observations.versions.runtime === "server_reported" ? "自行报告" : observed.observations.versions.runtime === "mixed" ? "混合" : "未知"}，路由{observed.observations.versions.routing === "recorded" ? "已记录" : observed.observations.versions.routing === "mixed" ? "混合" : "未知"}。</p>
        </section> : null}
        <section className="min-w-0 space-y-1"><h4 className="font-medium">观察事实</h4>
          <p className="text-mute">以下是记录行数，不是已去重的动作次数，也不代表研究结论正确。</p>
          <p>轮次结束记录 {number(records?.turn_completed)} · 熔断 {number(records?.turn_halted)} · 交付创建 {number(records?.delivery_created)} · 交付拒绝 {number(records?.delivery_refused)}</p>
          <p>这一轮状态：{turn?.status ? STATUS[turn.status] : "未知"} · 命令 {number(turn?.commands)}</p>
          <p>活动 {duration(turn?.activeMs)} · 等待决定 {duration(turn?.waitingMs)} · 上下文观察 {number(turn?.contextTokens)} tokens</p>
          {!turn ? <p className="text-mute">未选择确切轮次，对应指标保持未知，不借最近一轮回填。</p> : null}
          <p>{observed.usage.source === "provider_snapshot" ? "用量快照记录值（未核账）" : "用量来源未知（未核账）"}：累计 {number(observed.usage.cumulative.total)} tokens{view.scope.turnId !== null ? ` · 本轮 ${number(observed.usage.turn.total)} tokens` : ""}</p>
          <p className="text-mute">{observed.usage.recordedComplete === null ? "快照完整性未知" : observed.usage.recordedComplete ? "快照标记完整" : "快照标记不完整"}；未核对原请求账，已知/未知/在途请求数仍未知。缓存命中属于输入子集。</p>
          <p>回答接收 {number(observed.answers?.received)} · 本地发送 {number(observed.answers?.dispatched)} · 本地规格确认 {number(observed.answers?.confirmedSpecs)}；执行端接受状态未知。</p>
          <p className="text-mute">CPU、纯模型与纯网络拆分耗时及自动修复次数尚无记录。</p>
          <p className="text-mute">产品版本 {view.versions.productDigest?.slice(0, 12) ?? "未知"} · 指令来源 {view.versions.instructionSource === "new_thread" ? "新研究" : view.versions.instructionSource === "fork" ? "分叉" : "未知"} · 历史运行环境未知。</p>
        </section>
        <section className="space-y-1"><h4 className="font-medium">候选原因（尚未复现）</h4>
          {view.candidateCauses.length ? <ul className="list-disc space-y-1 pl-4">{view.candidateCauses.map(candidate => <li key={candidate.code}>{CANDIDATE[candidate.code]}</li>)}</ul> : <p className="text-mute">暂无候选原因。</p>}
          <p className="text-mute">暂无原因复现证据。产物重放不等于原因已复现。</p>
        </section>
        <section className="space-y-1"><h4 className="font-medium">缺覆盖与记录范围</h4>{(Object.keys(SOURCES) as (keyof DiagnosticsCoverageMap)[]).map(key => {
          const item = view.coverage[key]
          return <p key={key}>{SOURCES[key]}：{COVERAGE[item.status]} · 记录 {number(item.records)} · 坏行 {number(item.invalidRows)} · 未包含 {number(item.omitted)}</p>
        })}</section>
      </> : null}
      {preview && view ? <section aria-label="导出内容预览" className="min-w-0 space-y-2 rounded border border-line bg-card p-2">
        <h4 className="font-medium">导出内容预览</h4><p className="text-mute">仅分享下列白名单工程元数据；不会自动上传或提交问题。</p>
        <pre tabIndex={0} aria-label="白名单JSON预览" className="thin-scroll max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">{pretty(view.exportPreview)}</pre>
        <button type="button" onClick={() => void onDownload?.()} disabled={busy || !onDownload} className={button}>{downloading ? "正在核对导出…" : "确认下载 JSON"}</button>
      </section> : null}
    </section> : null}
  </div>
}

export function DiagnosticsPanel({ workspaceId, threadId, turnId = null, variant = "inline" }: Props) {
  const demo = isDemoReadOnly(), scope = JSON.stringify([workspaceId, threadId, turnId, demo])
  const [opened, setOpened] = useState<string>(), [value, setValue] = useState<{ scope: string; data: DiagnosticsData }>(), [error, setError] = useState<{ scope: string; text: string }>()
  const [busy, setBusy] = useState<{ scope: string; kind: "read" | "download" }>(), [preview, setPreview] = useState<{ scope: string; snapshotId: string }>()
  const request = useRef<AbortController | null>(null), generation = useRef(0), mounted = useRef(true)
  const shown = value?.scope === scope ? value.data : undefined, open = opened === scope, currentBusy = busy?.scope === scope ? busy.kind : undefined
  const previewed = !!shown && preview?.scope === scope && preview.snapshotId === shown.snapshotId
  const current = useRef({ scope, open, busy: false, snapshotId: "", preview: false }); current.current = { scope, open, busy: !!currentBusy, snapshotId: shown?.snapshotId ?? "", preview: previewed }
  const valid = (controller?: AbortController, serial?: number) => mounted.current && current.current.scope === scope && current.current.open && !isDemoReadOnly() && !controller?.signal.aborted && (serial === undefined || generation.current === serial)
  useEffect(() => {
    mounted.current = true; request.current?.abort(); generation.current++; setOpened(undefined); setValue(undefined); setError(undefined); setBusy(undefined); setPreview(undefined)
    return () => { mounted.current = false; generation.current++; request.current?.abort() }
  }, [scope])
  const toggle = () => {
    if (!mounted.current || current.current.scope !== scope || demo) return
    if (current.current.open) { request.current?.abort(); generation.current++; current.current.open = false; current.current.busy = false; setOpened(undefined); setBusy(undefined); setPreview(undefined) }
    else { current.current.open = true; setOpened(scope) }
  }
  const read = async () => {
    if (!valid() || current.current.busy) return
    const controller = new AbortController(), serial = ++generation.current; request.current?.abort(); request.current = controller
    current.current.busy = true; current.current.snapshotId = ""; current.current.preview = false; setBusy({ scope, kind: "read" }); setError(undefined); setValue(undefined); setPreview(undefined)
    try {
      const data = await api.diagnostics(workspaceId, threadId, turnId, controller.signal)
      if (!valid(controller, serial)) return
      if (data?.schema !== "killstata_diagnostics" || data.version !== 1 || data.scope.workspaceId !== workspaceId || data.scope.threadId !== threadId || data.scope.turnId !== turnId || !/^[a-f0-9]{64}$/.test(data.snapshotId)
        || data.exportPreview?.schema !== "killstata_diagnostics_export" || data.exportPreview.version !== 1 || data.exportPreview.selection !== (turnId === null ? "thread" : "turn") || data.reproducedEvidence.length !== 0) throw Error(INVALID)
      current.current.snapshotId = data.snapshotId; setValue({ scope, data })
    } catch (failure) { if (valid(controller, serial)) setError({ scope, text: failure instanceof Error && failure.message === INVALID ? INVALID : "诊断暂时无法读取，请手动重试。" }) }
    finally { if (valid(controller, serial)) { current.current.busy = false; setBusy(undefined) } }
  }
  const showPreview = () => { if (valid() && shown && !current.current.busy && current.current.snapshotId === shown.snapshotId) { current.current.preview = true; setPreview({ scope, snapshotId: shown.snapshotId }) } }
  const download = async () => {
    if (!valid() || current.current.busy || !shown || !current.current.preview || current.current.snapshotId !== shown.snapshotId) return
    const controller = new AbortController(), serial = ++generation.current; request.current?.abort(); request.current = controller; current.current.busy = true; setBusy({ scope, kind: "download" }); setError(undefined)
    try {
      const exported = await api.exportDiagnostics(workspaceId, threadId, { snapshotId: shown.snapshotId }, turnId, controller.signal)
      if (!valid(controller, serial) || current.current.snapshotId !== shown.snapshotId || !current.current.preview) return
      const text = pretty(exported); if (text !== pretty(shown.exportPreview)) throw Error(CHANGED)
      const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" })), link = document.createElement("a")
      link.href = url; link.download = "kausal-diagnostics.json"; link.hidden = true
      try { document.body.appendChild(link); link.click() } finally { link.remove(); URL.revokeObjectURL(url) }
    } catch (failure) {
      if (valid(controller, serial)) {
        const changed = (failure as { status?: number })?.status === 409 || failure instanceof Error && failure.message === CHANGED
        if (changed) { current.current.preview = false; current.current.snapshotId = ""; setPreview(undefined); setValue(undefined) }
        setError({ scope, text: changed ? CHANGED : "导出未完成，请手动重试。" })
      }
    } finally { if (valid(controller, serial)) { current.current.busy = false; setBusy(undefined) } }
  }
  if (demo) return null
  return <DiagnosticsView title={turnId === null ? "运行排错日志" : "本轮排错日志"} variant={variant} open={open} view={shown} loading={currentBusy === "read"} downloading={currentBusy === "download"} error={error?.scope === scope ? error.text : undefined} preview={previewed} onToggle={toggle} onRead={read} onPreview={showPreview} onDownload={download} />
}

export function Diagnostics({ variant = "inline" }: { variant?: "inline" | "card" } = {}) {
  const workspaceId = useStore(s => s.workspaceId), threadId = useStore(s => s.threadId), turnId = useStore(s => s.turnId), demo = useStore(s => s.readOnlyDemo)
  if (demo || !workspaceId || !threadId) return null
  return <DiagnosticsPanel key={JSON.stringify([workspaceId, threadId, turnId ?? null])} workspaceId={workspaceId} threadId={threadId} turnId={turnId ?? null} variant={variant} />
}
