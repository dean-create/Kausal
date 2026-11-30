import { RefreshCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { RESEARCH_STATE_SECTIONS, type ResearchStateRef, type ResearchStateSection, type ResearchStateSnapshot, type ResearchStateText } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"

const SECTIONS: Record<ResearchStateSection, string> = { thread: "会话", specs: "规格与决定", inputs: "输入与实际读取", results: "结果版本", deliveries: "交付与报告", answers: "原回答", versions: "指令与技能版本", pending: "未决项", usage: "用量" }
const STATUS = { current: "当前记录", historical: "历史记录", observed: "已观察", unknown: "未知" }
const TRUST = { gateway_record: "程序记录", codex_record: "会话原记录", data: "数据或文本" }

export function ResearchStateView({ snapshot, onRead }: { snapshot: ResearchStateSnapshot; onRead?: (reference: ResearchStateRef) => void }) {
  return <div className="min-w-0 space-y-3 text-xs leading-relaxed">
    <p className="text-mute">只读事实不授予执行权限，也不代表研究结论已核验。原回答、历史版本或绑定缺少来源时显示未知。</p>
    {RESEARCH_STATE_SECTIONS.map(kind => {
      const facts = snapshot.facts.filter(f => f.kind === kind), coverage = snapshot.coverage[kind], omitted = snapshot.omitted[kind]
      return <section key={kind} className="min-w-0 rounded-lg border border-line bg-card p-2.5">
        <h4 className="font-medium">{SECTIONS[kind]} <span className="font-normal text-mute">· {coverage === "available" ? "已有来源" : coverage === "partial" ? "部分来源" : "未知"}</span></h4>
        {facts.map(fact => <div key={fact.id} className="mt-2 min-w-0 space-y-1 border-t border-line pt-2">
          <p className="break-words font-medium">{fact.label} <span className="font-normal text-mute">· {STATUS[fact.status]}</span></p>
          <p className="break-words text-soft">{fact.detail}</p>
          <div className="flex flex-wrap gap-1">{fact.refs.map(id => {
            const reference = snapshot.refs.find(ref => ref.id === id)
            return reference ? <button key={id} type="button" disabled={reference.availability !== "available"} onClick={() => onRead?.(reference)} title={reference.availability === "download_only" ? "请从交付下载原冻结文件" : reference.sourceId} className="rounded border border-line px-1.5 py-0.5 text-soft hover:bg-hover disabled:opacity-50">{reference.availability === "download_only" ? "仅冻结下载" : "查看原记录"}</button> : null
          })}</div>
        </div>)}
        {!facts.length ? <p className="mt-1 text-mute">{coverage === "unknown" ? "缺少可核对来源，保持未知。" : "本次摘要没有展开记录。"}</p> : null}
        {omitted ? <p className="mt-1 text-mute">另有 {omitted} 项未展开，可按下方来源索引读取。</p> : null}
      </section>
    })}
    <details className="min-w-0 rounded-lg border border-line bg-card p-2.5"><summary className="cursor-pointer font-medium">来源索引（{snapshot.refs.length}）</summary><div className="mt-2 space-y-1">{snapshot.refs.map(reference => <button key={reference.id} type="button" disabled={reference.availability !== "available"} onClick={() => onRead?.(reference)} className="block w-full min-w-0 rounded px-1 py-1 text-left hover:bg-hover disabled:opacity-50"><span className="block break-words">{reference.sourceId}</span><span className="text-mute">{TRUST[reference.trust]} · SHA {reference.sha256.slice(0, 12)} · {reference.availability === "download_only" ? "仅支持冻结下载" : reference.availability === "unknown" ? "未知" : "可定点读取"}</span></button>)}</div></details>
    {snapshot.warnings.map((warning, index) => <p key={index} className="break-words text-mute">{warning}</p>)}
    <p className="break-all font-mono text-[10px] text-mute">截点 {snapshot.snapshotId.slice(0, 16)}</p>
  </div>
}

/** 每次打开从Core重读；客户端只保当前显示，不把它当作新的权威研究状态。 */
export function ResearchState({ workspaceId, threadId }: { workspaceId: string; threadId: string }) {
  const demo = isDemoReadOnly(), [snapshot, setSnapshot] = useState<ResearchStateSnapshot>(), [page, setPage] = useState<ResearchStateText>(), [selected, setSelected] = useState<ResearchStateRef>()
  const [loading, setLoading] = useState(true), [reading, setReading] = useState(false), [error, setError] = useState<string>(), [refresh, setRefresh] = useState(0)
  const readRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    const request = new AbortController(); readRequest.current?.abort()
    setSnapshot(undefined); setPage(undefined); setSelected(undefined); setError(undefined); setReading(false); setLoading(!demo)
    if (!demo) api.researchState(workspaceId, threadId, request.signal).then(value => {
      if (request.signal.aborted) return
      if (value.schema !== "killstata_research_state" || value.version !== 1 || value.workspaceId !== workspaceId || value.threadId !== threadId || !Array.isArray(value.facts) || !Array.isArray(value.refs)) throw Error("研究事实归属或格式不一致，请重新读取。")
      setSnapshot(value)
    }).catch(failure => { if (!request.signal.aborted) setError(failure.message ?? "研究事实暂时无法读取。") }).finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => { request.abort(); readRequest.current?.abort() }
  }, [workspaceId, threadId, demo, refresh])
  const read = async (reference: ResearchStateRef, offset = 0) => {
    if (!snapshot || reference.availability !== "available") return
    const request = new AbortController(); readRequest.current?.abort(); readRequest.current = request
    setReading(true); setError(undefined); setSelected(reference)
    try {
      const value = await api.researchStateText(workspaceId, threadId, snapshot.snapshotId, reference.id, reference.sha256, offset, 4000, request.signal)
      if (request.signal.aborted) return
      if (value.schema !== "killstata_research_state_text" || value.workspaceId !== workspaceId || value.threadId !== threadId || value.snapshotId !== snapshot.snapshotId || value.refId !== reference.id || value.sha256 !== reference.sha256) throw Error("原记录与所选截点不一致，请刷新研究事实。")
      setPage(value)
    } catch (failure) { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : "原记录读取失败。") }
    finally { if (!request.signal.aborted) setReading(false) }
  }
  if (demo) return <p className="text-xs text-mute">录制演示仅供查看；退出后可读取研究事实。</p>
  return <div className="min-w-0 space-y-3">
    <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium">研究事实</h3><button type="button" onClick={() => setRefresh(value => value + 1)} disabled={loading || reading} className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-soft hover:bg-hover disabled:opacity-50"><RefreshCw size={12} />刷新事实</button></div>
    {loading ? <p role="status" className="text-xs text-mute">正在核对原始记录…</p> : null}
    {error ? <p role="alert" className="break-words text-xs text-danger">{error}</p> : null}
    {snapshot ? <ResearchStateView snapshot={snapshot} onRead={reference => void read(reference)} /> : null}
    {selected ? <section aria-label="原记录定点读取" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs">
      <p className="break-words font-medium">{selected.sourceId}</p>
      <p className="break-all text-mute">{TRUST[selected.trust]} · SHA {selected.sha256}</p>
      {reading ? <p role="status" className="text-mute">正在读取…</p> : page && page.refId === selected.id ? <><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{page.text}</pre><p className="text-mute">第 {page.offset}–{page.nextOffset ?? page.totalChars} 字符 / 共 {page.totalChars} 字符</p><div className="flex gap-2"><button type="button" disabled={!page.offset} onClick={() => void read(selected, 0)} className="rounded border border-line px-2 py-1 disabled:opacity-50">回到开头</button>{page.nextOffset !== null ? <button type="button" onClick={() => void read(selected, page.nextOffset!)} className="rounded border border-line px-2 py-1">下一段</button> : null}</div></> : null}
    </section> : null}
  </div>
}
