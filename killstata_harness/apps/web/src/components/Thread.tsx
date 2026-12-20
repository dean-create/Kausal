import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDown, BarChart3, FileSpreadsheet, GitCompare, KeyRound, Settings, Sparkles } from "lucide-react"
import type { SavedResult, TurnTelemetry } from "../../../../packages/contract/src"
import { api } from "../api"
import { WEB_BASE_URL } from "../demo-format"
import { resolveInlineDeliveries } from "../lib/delivery-binding"
import { tr, useLang } from "../prefs"
import { composerDraftKey, dismissNotice, ensureZeroStateWorkspace, newThread, openCanvas, openSettingsTab, refreshFiles, refreshHealth, retryLast, setDraft, triggerModelPicker, upload, useStore, type Decision } from "../store"
import { Composer } from "./Composer"
import { AgnesFreeGuideModal } from "./FreeTrialGuide"
import { ResearchModeChip, WorkspaceChip } from "./HomeChips"
import { Logo } from "./Logo"
import { InteractionCard } from "./Interaction"
import { PlanPanel } from "./Plan"
import { ResultCard } from "./Results"
import { buildBlocks, DecisionCard, DeliveryCard, DeliverySummaryCard, groupDecisionBatches, ItemView, NoticeBar, StepGroup, StoppedMark, ThinkingLine, TurnTelemetryFooter, UndeliveredNote } from "./Items"

const EXAMPLES = [
  { title: "检查数据", titleEn: "Inspect data", Icon: FileSpreadsheet, text: "检查这份数据的面板结构、主键唯一性和缺失情况", textEn: "Inspect the panel structure, primary key uniqueness, and missingness of this dataset" },
  { title: "基准回归", titleEn: "Baseline FE", Icon: BarChart3, text: "做一个双向固定效应的基准回归，按地区或个体聚类标准误", textEn: "Run a two-way fixed effects baseline regression with unit or region clustered standard errors" },
  { title: "DID 评估", titleEn: "DID analysis", Icon: GitCompare, text: "用双重差分方法评估这项政策的效果，并做平行趋势检验", textEn: "Estimate the policy effect using difference-in-differences with a parallel trends test" },
]

export function Notice() {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const n = useStore((s) => s.notice); const running = useStore((s) => !!s.turnId); const hasUser = useStore((s) => s.items.some((i) => i.type === "userMessage"))
  if (!n) return null
  const cat = n.meta?.category
  let action: { label: string; run: () => void } | undefined
  let secondaryAction: { label: string; run: () => void } | undefined
  if (!readOnly && !n.retrying) {
    if (/请新建研究/.test(n.message) || cat === "context_overflow") {
      action = { label: "新建研究", run: () => { dismissNotice(); newThread() } }
    } else if (cat === "insufficient_balance" || cat === "model_unavailable") {
      action = { label: "切换模型", run: () => { triggerModelPicker() } }
      secondaryAction = { label: "模型设置", run: () => { openSettingsTab("model") } }
    } else if (cat === "auth_failed" || /401|密钥无效|密钥已过期/.test(n.message)) {
      action = { label: "更新密钥", run: () => { openSettingsTab("model") } }
      secondaryAction = { label: "切换模型", run: () => { triggerModelPicker() } }
    } else if (cat === "network_unreachable") {
      if (hasUser && !running) action = { label: "重试", run: () => { dismissNotice(); void retryLast() } }
      secondaryAction = { label: "切换模型", run: () => { triggerModelPicker() } }
    } else if (n.level === "error" && n.retryable && hasUser && !running) {
      action = { label: "重试", run: () => { dismissNotice(); void retryLast() } }
      if (cat === "rate_limited" || cat === "upstream_server_error" || cat === "unsupported_image" || cat === "invalid_request") {
        secondaryAction = { label: "切换模型", run: () => { triggerModelPicker() } }
      }
    }
  }
  return (
    <NoticeBar
      level={n.level}
      message={n.message}
      meta={n.meta}
      retrying={n.retrying}
      networkRestored={n.networkRestored}
      action={action}
      secondaryAction={secondaryAction}
      onClose={dismissNotice}
    />
  )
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

function Empty() {
  const lang = useLang()
  const readOnly = useStore((s) => s.readOnlyDemo)
  const health = useStore((s) => s.health)
  const workspaceId = useStore((s) => s.workspaceId)
  const inputs = useStore((s) => s.files.inputs)
  const uploading = useStore((s) => s.uploading)
  const [sampleBusy, setSampleBusy] = useState(false)
  const [sampleErr, setSampleErr] = useState<string>()
  const [sampleNeedsKey, setSampleNeedsKey] = useState(false)
  const [freeGuideOpen, setFreeGuideOpen] = useState(() => {
    if (typeof window === "undefined") return false
    const q = new URLSearchParams(window.location.search)
    if (!q.has("ks-trial")) return false
    q.delete("ks-trial")
    const nextSearch = q.toString()
    try { window.history.replaceState(null, "", `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`) } catch { /* ignore */ }
    return true
  })
  const needsKey = !readOnly && Boolean(health && !health.modelConfigured)
  const noFallbackNeedsKey = needsKey && !health?.fallbackConfiguredProvider
  const loadSample = async () => {
    if (sampleBusy) return
    setSampleBusy(true); setSampleErr(undefined)
    try {
      const wsId = workspaceId ?? await ensureZeroStateWorkspace(tr(lang, "低碳城市试点研究", "Low-carbon pilot study"))
      if (!wsId) return
      const sampleName = "低碳城市试点企业面板.csv"
      const samplePrompt = "请先体检这份低碳城市试点企业面板数据，再用交错 DID 与双向固定效应评估低碳试点政策对企业绿色专利申请数的影响，完成平行趋势检验并导出论文三线表。"
      const existing = new Set(workspaceId ? inputs.map((i) => i.path) : [])
      if (!existing.has(sampleName)) {
        let copied = false
        if (typeof api.copySampleData === "function") {
          try {
            await api.copySampleData(wsId)
            await refreshFiles()
            copied = true
          } catch {
            // 兼容旧网关或未挂载该路由的测试环境：回退到浏览器拉取并上传
          }
        }
        if (!copied) {
          const res = await fetch(`${WEB_BASE_URL}demos/low-carbon-did-v1/inputs/${encodeURIComponent(sampleName)}`)
          if (!res.ok) throw new Error(tr(lang, "示例数据加载失败", "Failed to load sample dataset"))
          const file = new File([await res.blob()], sampleName, { type: "text/csv" })
          await upload([file])
        }
      }
      openCanvas("data")
      setDraft(samplePrompt)
      if (needsKey) setSampleNeedsKey(true)
    } catch (e) { setSampleErr(e instanceof Error ? e.message : tr(lang, "示例数据加载失败", "Failed to load sample dataset")) }
    finally { setSampleBusy(false) }
  }
  const pill = "inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1.5 text-xs font-medium text-soft transition-all duration-100 ease-out hover:border-line-strong hover:bg-hover hover:text-ink active:scale-[0.98] disabled:opacity-50 disabled:active:scale-100 motion-reduce:active:scale-100"
  return (
    <div className="thin-scroll flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pt-6 pb-[10vh]">
      <div className="w-full max-w-2xl">
        <div className="mb-6 flex items-center justify-center gap-2.5"><Logo size={34} className="shrink-0" /><h2 className="text-2xl font-semibold tracking-tight">{tr(lang, "今天研究什么？", "What are we researching today?")}</h2></div>
        <div className="rounded-3xl bg-sunk/75 p-1.5 ring-1 ring-line/80">
          <div className="relative flex flex-wrap items-center gap-1.5 px-2 pt-0.5 pb-1.5"><WorkspaceChip /><ResearchModeChip /></div>
          <Composer key={composerDraftKey(workspaceId, undefined)} autoFocus onRequireKey={noFallbackNeedsKey ? () => openSettingsTab("model", health?.provider || undefined) : undefined} />
        </div>
        {noFallbackNeedsKey ? (
          <div role="status" className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 rounded-2xl border border-line bg-sunk/60 px-3.5 py-2 text-xs text-soft">
            <span>{sampleNeedsKey ? tr(lang, "示例数据已载入，可先离线查看体检 · 配置密钥后即可运行估计", "Sample loaded for local profiling · Add a key to run models") : tr(lang, "尚未配置模型密钥 · 可先拖入数据离线体检与排查重复键", "No model key yet · Drop data for free local profiling")}</span>
            <button type="button" onClick={() => setFreeGuideOpen(true)} className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 hover:underline">
              <KeyRound size={12} aria-hidden /><span>{tr(lang, "免费试用", "Free trial")}</span>
            </button>
            <button type="button" onClick={() => openSettingsTab("model")} className="inline-flex items-center gap-1 font-medium text-ink underline-offset-2 hover:underline">
              <Settings size={12} aria-hidden /><span>{tr(lang, "去配置", "Configure")}</span>
            </button>
          </div>
        ) : null}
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
      <AgnesFreeGuideModal
        open={freeGuideOpen && !readOnly && !!health && !health.modelConfigured}
        onClose={() => setFreeGuideOpen(false)}
        onGoConfigure={() => {
          setFreeGuideOpen(false)
          openSettingsTab("model", "agnes")
        }}
      />
    </div>
  )
}

type Attach = { results: SavedResult[]; decisions: Decision[] }
export const THREAD_WINDOW_SIZE = 20

export function Thread() {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const workspaceId = useStore((s) => s.workspaceId)
  const items = useStore((s) => s.items); const pending = useStore((s) => s.pending); const threadId = useStore((s) => s.threadId)
  const activeTurnId = useStore((s) => s.turnId)
  const running = !!activeTurnId; const loading = useStore((s) => s.loadingThread); const health = useStore((s) => s.health); const connected = useStore((s) => s.connected)
  const stopped = useStore((s) => s.stopped); const allResults = useStore((s) => s.results); const allDeliveries = useStore((s) => s.deliveries); const decisions = useStore((s) => (s.threadId ? s.decisions[s.threadId] : undefined))
  const usageSnapshot = useStore((s) => (s.threadId ? s.usage?.byThread?.[s.threadId] : undefined))
  const persistedTelemetry = useStore((s) => s.turnTelemetry)
  const scroller = useRef<HTMLDivElement>(null); const contentRef = useRef<HTMLDivElement>(null); const stick = useRef(true)
  /** 最近一次用户自己操作滚动区的时间（滚轮、触摸、按键、拖动滚动条）。只有用户操作才会停止跟随；排版变化（窗口缩放、内容收起）不算。 */
  const touched = useRef(0)
  const focusUntil = useRef(0)
  const dragging = useRef(false)
  const lastScrollTop = useRef(0)
  const toBottom = (el: HTMLDivElement) => { el.scrollTop = el.scrollHeight; lastScrollTop.current = el.scrollTop }
  const mark = (extraMs = 0) => { touched.current = Math.max(touched.current, Date.now() + extraMs) }
  const [away, setAway] = useState(false)
  const [visibleCount, setVisibleCount] = useState(THREAD_WINDOW_SIZE)
  const [switchingFallback, setSwitchingFallback] = useState(false)
  const [switchFallbackErr, setSwitchFallbackErr] = useState<string>()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const switchToFallback = async () => {
    const fb = health?.fallbackConfiguredProvider
    if (!fb || switchingFallback) return
    setSwitchingFallback(true)
    setSwitchFallbackErr(undefined)
    try {
      await api.saveSettings({ provider: fb.id, model: fb.defaultModel })
      await refreshHealth()
    } catch (e) {
      if (mountedRef.current) setSwitchFallbackErr(e instanceof Error ? e.message : "切换失败")
    } finally {
      if (mountedRef.current) setSwitchingFallback(false)
    }
  }
  const shown = pending.filter((p) => p.threadId === threadId)
  const waitingHere = shown.length > 0
  const firstQuestionId = shown.find((p) => p.kind === "question")?.id
  const undelivered = useStore((s) => s.undelivered)
  const blocks = useMemo(() => buildBlocks(items), [items])
  const hiddenCount = Math.max(0, blocks.length - visibleCount)
  const visibleBlocks = hiddenCount > 0 ? blocks.slice(hiddenCount) : blocks
  const empty = !threadId && !items.length
  const lastBlock = blocks.at(-1)?.id
  const threadDeliveries = useMemo(() => allDeliveries.filter((d) => d.threadId === threadId).sort((a, b) => a.createdAt - b.createdAt), [allDeliveries, threadId])
  const inlineDeliveries = useMemo(() => resolveInlineDeliveries(blocks, threadDeliveries), [blocks, threadDeliveries])
  const unrepresentedDeliveries = loading ? [] : inlineDeliveries.unrepresented
  /** 每个未交付回合只在它最后一条回答下面标一次。 */
  const flagged = useMemo(() => new Set(undelivered.map((t) => items.findLast((i) => i.type === "agentMessage" && i.turnId === t)?.id).filter(Boolean) as string[]), [items, undelivered])
  /** 每轮只在最后一条有正文的回答末尾展示耗时与 Token 脚标。 */
  const telemetryByTurn = useMemo(() => {
    const map = new Map<string, TurnTelemetry>()
    if (persistedTelemetry) {
      for (const [tid, entry] of Object.entries(persistedTelemetry)) {
        if (entry) map.set(tid, entry)
      }
    }
    for (const entry of usageSnapshot?.turns ?? []) {
      map.set(entry.turnId, entry)
    }
    return map
  }, [persistedTelemetry, usageSnapshot?.turns])
  const lastAgentByTurn = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items) {
      if (item.type === "agentMessage" && item.text && item.turnId) map.set(item.turnId, item.id)
    }
    return map
  }, [items])
  const { hasTopAgentByTurn, lastBlockIdByTurn } = useMemo(() => {
    const hasTop = new Set<string>()
    const lastByTurn = new Map<string, string>()
    for (const b of blocks) {
      if (!b.turnId) continue
      lastByTurn.set(b.turnId, b.id)
      if (b.kind === "item" && b.item.type === "agentMessage" && Boolean(b.item.text)) {
        hasTop.add(b.turnId)
      }
    }
    return { hasTopAgentByTurn: hasTop, lastBlockIdByTurn: lastByTurn }
  }, [blocks])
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
  useLayoutEffect(() => { const el = scroller.current; if (el && stick.current) toBottom(el) }, [items, shown.length, running, attach, threadDeliveries.length, unrepresentedDeliveries.length])
  useEffect(() => { stick.current = true; setAway(false); setVisibleCount(THREAD_WINDOW_SIZE); dragging.current = false; lastScrollTop.current = 0 }, [threadId])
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
  // 所以用户往上翻（滚动位置比上次更靠上、拖动滚动条或滚轮向上）时立刻停止跟随；只有主动向下滚回底部附近再恢复。
  const release = () => { if (stick.current) { stick.current = false; setAway(true) } }
  const onScroll = () => {
    const el = scroller.current!
    const prevTop = lastScrollTop.current
    lastScrollTop.current = el.scrollTop
    const scrolledUp = el.scrollTop < prevTop - 1
    const scrolledDown = el.scrollTop > prevTop + 0.5
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
    if (!stick.current) {
      if (atBottom && scrolledDown && !dragging.current && Date.now() >= focusUntil.current) {
        stick.current = true
        setAway(false)
      }
      return
    }
    if ((dragging.current || scrolledUp || Date.now() - touched.current < 1200 || Date.now() < focusUntil.current) && !atBottom) {
      release()
    } else if (!atBottom) {
      toBottom(el) // 不是用户滚的（排版变化）：继续贴底
    }
  }
  const onDockWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const sc = scroller.current
    if (!sc || e.deltaY === 0) return
    let node = e.target as HTMLElement | null
    while (node && node !== e.currentTarget) {
      if (node.scrollHeight > node.clientHeight + 1) {
        const overflowY = getComputedStyle(node).overflowY
        if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
          const canScroll = e.deltaY < 0
            ? node.scrollTop > 0
            : node.scrollTop + node.clientHeight < node.scrollHeight - 1
          if (canScroll) return
        }
      }
      node = node.parentElement
    }
    if (e.deltaY < 0) { mark(1200); release() }
    else if (e.deltaY > 0) mark()
    sc.scrollTop += e.deltaY
  }
  // 结果卡的“查看这一步”会用 scrollIntoView 滚到那一步：这是用户要的滚动，要让贴底逻辑放手；否则（尤其滚动事件异步的浏览器）会被立刻拉回底部。
  const focus = useStore((st) => st.focusStep?.seq ?? 0)
  // 长距离的平滑滚动可能持续一两秒：把“程序聚焦滚动”的保护期延长到覆盖整段滚动，期间不要重新贴底。
  useEffect(() => {
    if (focus) {
      focusUntil.current = Date.now() + 4000
      release()
      setVisibleCount(Number.MAX_SAFE_INTEGER)
    }
  }, [focus])
  return (
    <main aria-label="研究对话" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <LiveAnnouncer />
      <h1 className="sr-only">{empty ? "Kausal 研究助手" : "研究对话"}</h1>
      {!connected ? (
        <div className="bg-warn-soft px-4 py-1.5 text-center text-[13px] text-warn">与本地服务的连接已断开，正在重连</div>
      ) : !readOnly && health && !health.modelConfigured && (!empty || Boolean(health.fallbackConfiguredProvider)) ? (
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-warn-soft px-4 py-1.5 text-[13px] text-warn">
          {health.fallbackConfiguredProvider ? (
            <>
              <span>当前模型未配密钥，可切换至已配置的 {health.fallbackConfiguredProvider.name}</span>
              <button
                type="button"
                disabled={switchingFallback}
                onClick={() => void switchToFallback()}
                className="shrink-0 rounded-md border border-warn/40 bg-card px-2 py-0.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
              >
                {switchingFallback ? "切换中…" : "一键切换"}
              </button>
              <button type="button" onClick={() => openSettingsTab("model")} className="flex shrink-0 items-center gap-1 font-medium underline underline-offset-2"><Settings size={13} />去配置</button>
              {switchFallbackErr ? <span role="alert" className="text-xs text-danger">{switchFallbackErr}</span> : null}
            </>
          ) : (
            <>
              <span>尚未配置模型密钥</span>
              <button type="button" onClick={() => openSettingsTab("model")} className="flex shrink-0 items-center gap-1 font-medium underline underline-offset-2"><Settings size={13} />去配置</button>
            </>
          )}
        </div>
      ) : null}
      {empty ? <Empty /> : (
        <>
          <div className="relative min-h-0 flex-1">
            <div ref={scroller} onScroll={onScroll} onWheel={(e) => { if (e.deltaY < 0) { mark(1200); release() } else if (e.deltaY > 0) mark() }} onTouchMove={() => mark()} onPointerDown={() => { mark(); dragging.current = true }} onKeyDown={(e) => { mark(); if (["PageUp", "ArrowUp", "Home"].includes(e.key)) release() }} className="thin-scroll h-full overflow-y-auto">
              <div ref={contentRef} role="log" aria-label="对话" aria-live="off" className="mx-auto w-full max-w-3xl space-y-4 px-4 pt-6 pb-8">
                {loading ? <p className="text-sm text-mute">正在读取对话…</p> : null}
                {hiddenCount > 0 ? (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      onClick={() => {
                        mark(1200)
                        release()
                        setVisibleCount((n) => n + THREAD_WINDOW_SIZE)
                      }}
                      className="rounded-full border border-line bg-card px-3 py-1 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
                    >
                      展开更早 {hiddenCount} 条记录
                    </button>
                  </div>
                ) : null}
                {visibleBlocks.map((b) => {
                  const a = attach.get(b.id); const isLast = b.id === lastBlock
                  const itemTelemetry = b.kind === "item" && b.item.type === "agentMessage" && b.turnId && lastAgentByTurn.get(b.turnId) === b.item.id
                    ? telemetryByTurn.get(b.turnId)
                    : undefined
                  const isFinalAnswer = !b.turnId || (b.kind === "item" && lastAgentByTurn.get(b.turnId) === b.item.id)
                  return (
                    <div key={b.id}>
                      {b.kind === "steps" ? <StepGroup items={b.items} live={running && isLast} waiting={waitingHere && isLast} unrecoveredFailed={b.unrecoveredFailed} />
                        : b.kind === "delivery" ? <DeliveryCard item={b.item} index={b.index} delivery={inlineDeliveries.byBlockId.get(b.id)} resolved />
                        : <><ItemView item={b.item} latest={b.item.id === latestPlan} live={running && !waitingHere && isLast} telemetry={itemTelemetry} isFinalAnswer={isFinalAnswer} />{flagged.has(b.item.id) ? <UndeliveredNote /> : null}</>}
                      {b.turnId && stopped.includes(b.turnId) && lastBlockIdByTurn.get(b.turnId) === b.id ? <StoppedMark /> : null}
                      {a ? (
                        <div className="mt-3 space-y-2.5">
                          {groupDecisionBatches(a.decisions).map((batch, i) => <DecisionCard key={batch[0]?.batchId ?? i} decisions={batch} />)}
                          {a.results.map((r) => <ResultCard key={r.id} r={r} />)}
                        </div>
                      ) : null}
                      {b.turnId && b.id === lastBlockIdByTurn.get(b.turnId) && !hasTopAgentByTurn.has(b.turnId) && !(running && b.turnId === activeTurnId) && telemetryByTurn.get(b.turnId) ? (
                        <div className="mt-1.5 flex justify-end">
                          <TurnTelemetryFooter telemetry={telemetryByTurn.get(b.turnId)} />
                        </div>
                      ) : null}
                    </div>
                  )
                })}
                {unrepresentedDeliveries.length > 0 ? <div className="space-y-2.5">{unrepresentedDeliveries.map((d) => <DeliverySummaryCard key={d.id} delivery={d} />)}</div> : null}
                {(running || items.some((i) => i.optimistic)) && !waitingHere && (items.at(-1)?.type === "userMessage" || (blocks.at(-1)?.kind !== "steps" && !blocks.at(-1)?.id.startsWith("item:"))) ? <ThinkingLine /> : null}
                {running && !waitingHere && items.at(-1)?.type !== "userMessage" && blocks.at(-1)?.kind === "steps" && attach.has(blocks.at(-1)!.id) ? <ThinkingLine /> : null}
              </div>
            </div>
            {away ? (
              <button
                type="button"
                aria-label="回到底部"
                onClick={() => { const el = scroller.current!; stick.current = true; setAway(false); toBottom(el) }}
                className="absolute right-4 bottom-3 flex h-8 items-center justify-center gap-1 rounded-full border border-line bg-card px-2 text-soft shadow-pop hover:text-ink"
              >
                {running ? <span className="pulse-dot size-1.5 rounded-full bg-accent" aria-hidden /> : null}
                <ArrowDown size={15} />
              </button>
            ) : null}
          </div>
          <div onWheel={onDockWheel} className="mx-auto w-full max-w-3xl space-y-2 px-4 pb-4">
            {shown.length === 1 ? (
              <div className="flex flex-col">{shown.map((p) => <InteractionCard key={p.id} i={p} keyboard={p.id === firstQuestionId} />)}</div>
            ) : shown.length > 1 ? (
              <div className="thin-scroll max-h-[58vh] space-y-2 overflow-y-auto">{shown.map((p) => <InteractionCard key={p.id} i={p} keyboard={p.id === firstQuestionId} />)}</div>
            ) : null}
            <PlanPanel key={`plan:${threadId ?? "none"}`} /><Notice />{!readOnly ? <Composer key={`composer:${composerDraftKey(workspaceId, threadId)}`} /> : <p className="text-xs text-mute">预录过程只供查看，问题与确认使用录制时的预设回答。</p>}
          </div>
        </>
      )}
    </main>
  )
}
