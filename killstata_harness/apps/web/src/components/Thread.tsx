import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDown, BarChart3, FileSpreadsheet, FlaskConical, FolderPlus, GitCompare, Settings, Sparkles } from "lucide-react"
import type { SavedResult } from "../../../../packages/contract/src"
import { tr, useLang } from "../prefs"
import { composerDraftKey, createWorkspace, dismissNotice, newThread, openCanvas, openSettings, retryLast, setDraft, upload, useStore, type Decision } from "../store"
import { Composer } from "./Composer"
import { Dialog } from "./Dialog"
import { ResearchModeChip, WorkspaceChip } from "./HomeChips"
import { Logo } from "./Logo"
import { InteractionCard } from "./Interaction"
import { PlanPanel } from "./Plan"
import { ResultCard } from "./Results"
import { buildBlocks, DecisionLine, DeliveryCard, DeliverySummaryCard, ItemView, NoticeBar, StepGroup, StoppedMark, ThinkingLine, UndeliveredNote } from "./Items"

const EXAMPLES = [
  { title: "检查数据", titleEn: "Inspect data", Icon: FileSpreadsheet, text: "检查这份数据的面板结构、主键唯一性和缺失情况", textEn: "Inspect the panel structure, primary key uniqueness, and missingness of this dataset" },
  { title: "基准回归", titleEn: "Baseline FE", Icon: BarChart3, text: "做一个双向固定效应的基准回归，按地区或个体聚类标准误", textEn: "Run a two-way fixed effects baseline regression with unit or region clustered standard errors" },
  { title: "DID 评估", titleEn: "DID analysis", Icon: GitCompare, text: "用双重差分方法评估这项政策的效果，并做平行趋势检验", textEn: "Estimate the policy effect using difference-in-differences with a parallel trends test" },
]

export function Notice() {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const n = useStore((s) => s.notice); const running = useStore((s) => !!s.turnId); const hasUser = useStore((s) => s.items.some((i) => i.type === "userMessage"))
  if (!n) return null
  const action = readOnly ? undefined
    : /请新建研究/.test(n.message) ? { label: "新建研究", run: () => { newThread() } }
    : n.level === "error" && n.retryable && hasUser && !running ? { label: "重试", run: () => { dismissNotice(); retryLast() } } : undefined
  return <NoticeBar level={n.level} message={n.message} action={action} onClose={dismissNotice} />
}
/** 给读屏用户的状态播报：不播报流式文字，只在关键状态变化时说一句。 */
function LiveAnnouncer() {
  const running = useStore((s) => !!s.turnId); const waiting = useStore((s) => s.pending.length > 0)
  const [text, setText] = useState(""); const prev = useRef({ running, waiting })
  useEffect(() => {
    const p = prev.current; prev.current = { running, waiting }
    if (waiting && !p.waiting) setText("需要你的决定")
    else if (p.running && !running) setText("本轮研究已结束")
    else if (running && !p.running) setText("研究开始")
  }, [running, waiting])
  return <div role="status" aria-live="polite" className="sr-only">{text}</div>
}

/** 运行状态常驻输入框上方：翻看历史时也知道它在做什么、跑了多久。 */
function RunBar() {
  const lang = useLang()
  const running = useStore((s) => !!s.turnId); const waiting = useStore((s) => s.pending.some((p) => p.threadId === s.threadId))
  const current = useStore((s) => {
    const last = s.items.at(-1)
    if (last?.type === "commandExecution" && last.status === "inProgress") return tr(lang, "正在运行分析程序", "Running analysis script")
    if (last?.type === "reasoning") return tr(lang, "正在思考分析", "Reasoning through analysis")
    if (last?.type === "agentMessage") return tr(lang, "正在整理回答", "Writing response")
    if (last?.type === "plan") return tr(lang, "正在拟定研究方案", "Drafting research plan")
    return tr(lang, "正在研究", "Researching")
  })
  if (!running || waiting) return null
  return (
    <div className="flex min-w-0 items-center gap-2 px-1 text-xs">
      <span className="pulse-dot size-1.5 shrink-0 rounded-full bg-accent" />
      <span className="shimmer min-w-0 truncate">{current}</span>
    </div>
  )
}

function Empty() {
  const lang = useLang()
  const readOnly = useStore((s) => s.readOnlyDemo)
  const workspaceId = useStore((s) => s.workspaceId)
  const inputs = useStore((s) => s.files.inputs)
  const uploading = useStore((s) => s.uploading)
  const [sampleBusy, setSampleBusy] = useState(false)
  const [sampleErr, setSampleErr] = useState<string>()
  const [creatingWs, setCreatingWs] = useState(false)
  if (!readOnly && !workspaceId) {
    return (
      <div className="thin-scroll flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pt-6 pb-[10vh]">
        <div className="flex w-full max-w-md flex-col items-center text-center">
          <Logo size={38} className="mb-4 shrink-0" />
          <h2 className="text-xl font-semibold tracking-tight">{tr(lang, "还没有研究项目", "No research project yet")}</h2>
          <p className="mt-2 text-sm leading-relaxed text-soft">{tr(lang, "创建一个项目来存放数据、研究记录与交付产物。", "Create a project to hold your data, research history, and deliveries.")}</p>
          <button type="button" onClick={() => setCreatingWs(true)}
            className="mt-5 inline-flex h-10 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-accent-ink hover:opacity-90">
            <FolderPlus size={16} aria-hidden /><span>{tr(lang, "新建项目", "New project")}</span>
          </button>
          <div className="mt-4 w-full"><Notice /></div>
        </div>
        {creatingWs ? <Dialog title={tr(lang, "新建项目", "New project")} label={tr(lang, "名称", "Name")} confirm={tr(lang, "创建", "Create")} onSubmit={(v) => createWorkspace(v)} onClose={() => setCreatingWs(false)} /> : null}
      </div>
    )
  }
  const loadSample = async () => {
    if (sampleBusy) return
    setSampleBusy(true); setSampleErr(undefined)
    try {
      const names = ["synthetic_panel_outcomes.csv", "synthetic_panel_predictors.csv"]
      const existing = new Set(inputs.map((i) => i.path))
      const pending = names.filter((n) => !existing.has(n))
      if (!pending.length) { openCanvas("data"); return }
      const files = await Promise.all(pending.map(async (name) => {
        const res = await fetch(`/demos/synthetic-panel-v1/inputs/${name}`)
        if (!res.ok) throw new Error(tr(lang, "示例数据加载失败", "Failed to load sample dataset"))
        return new File([await res.blob()], name, { type: "text/csv" })
      }))
      await upload(files)
    } catch (e) { setSampleErr(e instanceof Error ? e.message : tr(lang, "示例数据加载失败", "Failed to load sample dataset")) }
    finally { setSampleBusy(false) }
  }
  const pill = "inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1.5 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink disabled:opacity-50"
  return (
    <div className="thin-scroll flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pt-6 pb-[10vh]">
      <div className="w-full max-w-2xl">
        <div className="mb-6 flex items-center justify-center gap-2.5"><Logo size={34} className="shrink-0" /><h2 className="text-2xl font-semibold tracking-tight">{tr(lang, "今天研究什么？", "What are we researching today?")}</h2></div>
        <div className="relative mb-2 flex flex-wrap items-center gap-1.5"><WorkspaceChip /><ResearchModeChip /></div>
        <Composer key={composerDraftKey(workspaceId, undefined)} autoFocus />
        <div className="mt-3"><Notice /></div>
        {sampleErr ? <p role="alert" className="mt-2 text-center text-xs text-danger">{sampleErr}</p> : null}
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {EXAMPLES.map((e) => {
            const label = tr(lang, e.title, e.titleEn)
            const prompt = tr(lang, e.text, e.textEn)
            return (
              <button key={e.title} title={prompt} onClick={() => setDraft(prompt)} className={pill}>
                <e.Icon size={13} aria-hidden className="text-accent" /><span>{label}</span>
              </button>
            )
          })}
          <button onClick={() => void loadSample()} disabled={sampleBusy || uploading.length > 0} className={pill}>
            <Sparkles size={13} aria-hidden className="text-accent" /><span>{sampleBusy ? tr(lang, "正在载入…", "Loading…") : tr(lang, "试玩示例数据", "Try sample data")}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

type Attach = { results: SavedResult[]; decisions: Decision[] }

export function Thread() {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const workspaceId = useStore((s) => s.workspaceId)
  const items = useStore((s) => s.items); const pending = useStore((s) => s.pending); const threadId = useStore((s) => s.threadId)
  const running = useStore((s) => !!s.turnId); const loading = useStore((s) => s.loadingThread); const health = useStore((s) => s.health); const connected = useStore((s) => s.connected)
  const stopped = useStore((s) => s.stopped); const allResults = useStore((s) => s.results); const allDeliveries = useStore((s) => s.deliveries); const decisions = useStore((s) => (s.threadId ? s.decisions[s.threadId] : undefined))
  const scroller = useRef<HTMLDivElement>(null); const contentRef = useRef<HTMLDivElement>(null); const stick = useRef(true)
  /** 最近一次用户自己操作滚动区的时间（滚轮、触摸、按键、拖动滚动条）。只有用户操作才会停止跟随；排版变化（窗口缩放、内容收起）不算。 */
  const touched = useRef(0)
  const dragging = useRef(false)
  const lastScrollTop = useRef(0)
  const toBottom = (el: HTMLDivElement) => { el.scrollTop = el.scrollHeight; lastScrollTop.current = el.scrollTop }
  const mark = () => { touched.current = Date.now() }
  const [away, setAway] = useState(false)
  const shown = pending.filter((p) => p.threadId === threadId)
  const firstQuestionId = shown.find((p) => p.kind === "question")?.id
  const undelivered = useStore((s) => s.undelivered)
  const blocks = useMemo(() => buildBlocks(items), [items])
  const empty = !threadId && !items.length
  const lastBlock = blocks.at(-1)?.id
  const threadDeliveries = useMemo(() => allDeliveries.filter((d) => d.threadId === threadId).sort((a, b) => a.createdAt - b.createdAt), [allDeliveries, threadId])
  const missingInlineDelivery = !loading && !blocks.some((b) => b.kind === "delivery") && threadDeliveries.length > 0
  /** 每个未交付回合只在它最后一条回答下面标一次。 */
  const flagged = useMemo(() => new Set(undelivered.map((t) => items.findLast((i) => i.type === "agentMessage" && i.turnId === t)?.id).filter(Boolean) as string[]), [items, undelivered])
  /** 模型结果与已确认的决定挂在所属回合的最后一组过程之后（没有过程就挂在回合末尾）。 */
  const attach = useMemo(() => {
    const byTurn = new Map<string, Attach>()
    for (const r of allResults) if (r.threadId === threadId) { const a = byTurn.get(r.turnId) ?? { results: [], decisions: [] }; a.results.push(r); byTurn.set(r.turnId, a) }
    for (const d of decisions ?? []) if (d.turnId) { const a = byTurn.get(d.turnId) ?? { results: [], decisions: [] }; a.decisions.push(d); byTurn.set(d.turnId, a) }
    const anchor = new Map<string, Attach>()
    for (const [turnId, a] of byTurn) {
      const mine = blocks.filter((b) => b.turnId === turnId); if (!mine.length) continue
      const at = mine.findLast((b) => b.kind === "steps") ?? mine.at(-1)!
      anchor.set(at.id, a)
    }
    return anchor
  }, [allResults, decisions, blocks, threadId])
  const latestPlan = useMemo(() => { const p = items.findLast((i) => i.type === "plan"); const lastTurn = items.findLast((i) => i.turnId)?.turnId; return p && p.turnId === lastTurn && !items.some((i) => i.optimistic) ? p.id : undefined }, [items])
  useLayoutEffect(() => { const el = scroller.current; if (el && stick.current) toBottom(el) }, [items, shown.length, running, attach, threadDeliveries.length, missingInlineDelivery])
  useEffect(() => { stick.current = true; setAway(false); dragging.current = false; lastScrollTop.current = 0 }, [threadId])
  useEffect(() => {
    const endDrag = () => { if (dragging.current) { dragging.current = false; mark() } }
    window.addEventListener("pointerup", endDrag)
    window.addEventListener("pointercancel", endDrag)
    return () => { window.removeEventListener("pointerup", endDrag); window.removeEventListener("pointercancel", endDrag) }
  }, [])
  // 输入框上方的停靠区变高或对话内容区（如异步到达的交付卡）变高时：原本贴底就继续贴底，不让最新内容被挡住。
  useEffect(() => {
    const el = scroller.current; const inner = contentRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => { if (stick.current) toBottom(el) })
    ro.observe(el)
    if (inner) ro.observe(inner)
    return () => ro.disconnect()
  }, [empty])
  // 出现等你决定的卡片时，回到最新内容，方便对照上下文作答。
  useEffect(() => { if (shown.length) { stick.current = true; setAway(false); const el = scroller.current; if (el) toBottom(el) } }, [shown.length])
  // 流式输出时每帧都在追加内容：只看“离底部多远”会把用户刚往上翻的位置当成“还在底部”拉回去。
  // 所以用户往上翻（滚动位置比上次更靠上、拖动滚动条或滚轮向上）时立刻停止跟随；回到底部附近再恢复。
  const release = () => { if (stick.current) { stick.current = false; setAway(true) } }
  const onScroll = () => {
    const el = scroller.current!
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    const scrolledUp = el.scrollTop < lastScrollTop.current - 2
    lastScrollTop.current = el.scrollTop
    if (near) { if (!stick.current && !dragging.current && Date.now() >= touched.current) { stick.current = true; setAway(false) } return } // 聚焦滚动期间（touched 在未来）起点还在底部附近，不能当成“回到了底部”
    if (dragging.current || scrolledUp || Date.now() - touched.current < 1200) release()
    else if (stick.current) toBottom(el) // 不是用户滚的（排版变化）：继续贴底
  }
  // 结果卡的“查看这一步”会用 scrollIntoView 滚到那一步：这是用户要的滚动，要让贴底逻辑放手；否则（尤其滚动事件异步的浏览器）会被立刻拉回底部。
  const focus = useStore((st) => st.focusStep?.seq ?? 0)
  // 长距离的平滑滚动可能持续一两秒：把“用户刚操作过”的标记延长到覆盖整段滚动（touched 在未来表示滚动期间不要重新贴底）。
  useEffect(() => { if (focus) { touched.current = Date.now() + 4000; release() } }, [focus])
  return (
    <main aria-label="研究对话" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <LiveAnnouncer />
      <h1 className="sr-only">{empty ? "Kausal 研究助手" : "研究对话"}</h1>
      {!connected ? <div className="bg-warn-soft px-4 py-1.5 text-center text-[13px] text-warn">与本地服务的连接已断开，正在重连</div> : null}
      {!readOnly && health && !health.modelConfigured ? (
        <div className="flex items-center justify-center gap-3 bg-warn-soft px-4 py-1.5 text-[13px] text-warn">
          <span>尚未配置模型密钥</span>
          <button onClick={openSettings} className="flex shrink-0 items-center gap-1 font-medium underline underline-offset-2"><Settings size={13} />去配置</button>
        </div>
      ) : null}
      {empty ? <Empty /> : (
        <>
          <div className="relative min-h-0 flex-1">
            <div ref={scroller} onScroll={onScroll} onWheel={(e) => { mark(); if (e.deltaY < 0) { touched.current += 1200; release() } }} onTouchMove={mark} onPointerDown={() => { mark(); dragging.current = true }} onKeyDown={(e) => { mark(); if (["PageUp", "ArrowUp", "Home"].includes(e.key)) release() }} className="thin-scroll h-full overflow-y-auto">
              <div ref={contentRef} role="log" aria-label="对话" aria-live="off" className="mx-auto w-full max-w-3xl space-y-4 px-4 pt-6 pb-8">
                {loading ? <p className="text-sm text-mute">正在读取对话…</p> : null}
                {blocks.map((b) => {
                  const a = attach.get(b.id); const isLast = b.id === lastBlock
                  return (
                    <div key={b.id}>
                      {b.kind === "steps" ? <StepGroup items={b.items} live={running && isLast} />
                        : b.kind === "delivery" ? <DeliveryCard item={b.item} index={b.index} />
                        : <><ItemView item={b.item} latest={b.item.id === latestPlan} live={running && isLast} />{flagged.has(b.item.id) ? <UndeliveredNote /> : null}</>}
                      {b.turnId && stopped.includes(b.turnId) && blocks.findLast((x) => x.turnId === b.turnId)?.id === b.id ? <StoppedMark /> : null}
                      {a ? (
                        <div className="mt-3 space-y-2.5">
                          {a.decisions.map((d, i) => <DecisionLine key={i} question={d.question} answer={d.answer} />)}
                          {a.results.map((r) => <ResultCard key={r.id} r={r} />)}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
                {missingInlineDelivery ? <div className="space-y-2.5">{threadDeliveries.map((d) => <DeliverySummaryCard key={d.id} delivery={d} />)}</div> : null}
                {(running || items.some((i) => i.optimistic)) && items.at(-1)?.type === "userMessage" ? <ThinkingLine /> : null}
              </div>
            </div>
            {away ? <button aria-label="回到底部" onClick={() => { const el = scroller.current!; stick.current = true; setAway(false); toBottom(el) }} className="absolute right-4 bottom-3 grid size-8 place-items-center rounded-full border border-line bg-card text-soft shadow-pop"><ArrowDown size={15} /></button> : null}
          </div>
          <div className="mx-auto w-full max-w-3xl space-y-2 px-4 pb-4">
            {shown.length ? <div className="thin-scroll max-h-[65vh] space-y-2 overflow-y-auto">{shown.map((p) => <InteractionCard key={p.id} i={p} keyboard={p.id === firstQuestionId} />)}</div> : null}
            <PlanPanel key={`plan:${threadId ?? "none"}`} /><RunBar /><Notice />{!readOnly ? <Composer key={`composer:${composerDraftKey(workspaceId, threadId)}`} /> : <p className="text-xs text-mute">预录过程只供查看，问题与确认使用录制时的预设回答。</p>}
          </div>
        </>
      )}
    </main>
  )
}
