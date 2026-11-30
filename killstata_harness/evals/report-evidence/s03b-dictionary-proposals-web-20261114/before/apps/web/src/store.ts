// 外部 store：流式增量按帧合并后才通知 React，避免逐字重渲染。权威状态在 Gateway/Codex，这里只是投影。
import { useSyncExternalStore } from "react"
import type { LedgerDecision, SavedResult, TurnMode, ThreadPlan, Delivery, GatewayEvent, Health, Interaction, ThreadSummary, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import { api, isDemoReadOnly, setDemoReadOnly } from "./api"
import type { DemoRecording } from "./demo-format"
import { beginUsageRequest, emptyUsage, parseTurnLimits, receiveUsageEvent, receiveUsageState, type UsageProjection } from "./usage"

export type Item = { id: string; type: string; [k: string]: any }
export type State = {
  readOnlyDemo: boolean
  usage: UsageProjection
  health?: Health; workspaces: WorkspaceInfo[]; workspaceId?: string; threads: ThreadSummary[]; threadId?: string
  items: Item[]; turnId?: string; pending: Interaction[]; deliveries: Delivery[]; files: WorkspaceFiles
  /** 文件刷新开始即递增，数据卡据此丢弃旧输入或旧读法的响应。 */
  filesGeneration: number
  /** 语义说明变化独立于原文件，不触发画像重算。 */
  dictionaryResources: Record<string, { generation: number; revision?: number; digest?: string }>
  archived: ThreadSummary[]; connected: boolean; settingsOpen: boolean; notice?: { level: "warning" | "error"; message: string; retrying?: boolean }; loadingThread: boolean; booted: boolean
  /** 本工作区正在运行的线程，用于在研究列表里标出后台运行。 */
  /** 最终回答像估计结果、却没有交付的回合（交付闸门的标记）。 */
  undelivered: string[]
  plans: Record<string, ThreadPlan>
  /** 用户在提问卡片里做出的选择，原文记录；只存在本机浏览器里（Gateway 不另存一份）。 */
  decisions: Record<string, Decision[]>
  runningIds: string[]; uploading: string[]; draft?: string
  /** panelOpen 是宽屏侧栏，drawerOpen 是窄屏抽屉：两者分开，窗口缩放时不会突然弹出抽屉。 */
  panelOpen: boolean; drawerOpen: boolean; preview?: PreviewTarget
  /** 画布当前分页。 */
  canvasTab: CanvasTab
  /** save_result 写出的模型结果（全工作区，按线程过滤显示）。 */
  results: SavedResult[]
  /** 后端研究决定账本（按线程）。谁做的决定由 Gateway 判定。 */
  ledger: Record<string, LedgerDecision[]>
  /** 画布“模型结果”页里勾选比较的结果 ID。 */
  compare: string[]
  /** 输入框的“先出方案”开关。 */
  planMode: boolean
  /** 结果卡点“查看这一步”：让对应的命令步骤展开、滚到可见并高亮一下。seq 递增，同一步可重复触发。 */
  focusStep?: { id: string; seq: number }
  /** 被用户停止的回合（Codex 回合状态 interrupted），在流里标“已停止”。 */
  stopped: string[]
}
export type CanvasTab = "results" | "delivery" | "data" | "files" | "decisions"
export type Decision = { question: string; answer: string; at: number; turnId?: string }
const DECISIONS_KEY = "ks.decisions"
const loadDecisions = (): Record<string, Decision[]> => { try { return JSON.parse(localStorage.getItem(DECISIONS_KEY) ?? "{}") } catch { return {} } }
const saveDecisions = (d: Record<string, Decision[]>) => { try { localStorage.setItem(DECISIONS_KEY, JSON.stringify(d)) } catch { /* 无痕模式下不记忆 */ } }
export type PreviewTarget = { title: string; url: string; download: string }
const emptyState = (): State => ({ readOnlyDemo: false, usage: emptyUsage(), workspaces: [], threads: [], items: [], pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration: 0, dictionaryResources: {}, archived: [], connected: true, settingsOpen: false, loadingThread: false, booted: false, undelivered: [], plans: {}, decisions: {}, runningIds: [], uploading: [], panelOpen: false, drawerOpen: false, canvasTab: "delivery", results: [], ledger: {}, compare: [], planMode: false, stopped: [] })
let state: State = { ...emptyState(), decisions: isDemoReadOnly() ? {} : loadDecisions() }
const listeners = new Set<() => void>()
let frame = 0
/** 收到 resync 或重连后，增量可能不连续；本轮结束时按 Codex 的最终记录对账一次。 */
let reconcile = false
let workspaceEpoch = 0, bootRequest = 0, threadRequest = 0, filesRequest = 0
const flush = () => { frame = 0; listeners.forEach((l) => l()) }
const schedule = () => { if (!frame) frame = requestAnimationFrame(flush) }
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; schedule() }
/** 用户直接操作的界面状态（勾选、开关、切换分页）立即通知：受控表单控件若等到下一帧，会先被渲染回旧值再跳变。 */
const setNow = (patch: Partial<State>) => { state = { ...state, ...patch }; if (frame) { cancelAnimationFrame(frame); frame = 0 } flush() }
export const useStore = <T,>(sel: (s: State) => T) =>
  useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l) }, () => sel(state))

const upsert = (item: Item) => {
  const i = state.items.findIndex((x) => x.id === item.id)
  if (i < 0) { const opt = item.type === "userMessage" ? state.items.findIndex((x) => x.optimistic) : -1
    if (opt >= 0) { const items = state.items.slice(); items[opt] = { ...item, steer: items[opt]!.steer }; return set({ items }) }
    return set({ items: [...state.items, item] }) }
  const items = state.items.slice(); items[i] = { ...items[i], ...item }; set({ items })
}
const appendDelta = (id: string, field: string, delta: string, turnId?: string) => {
  const i = state.items.findIndex((x) => x.id === id)
  if (i < 0) return set({ items: [...state.items, { id, turnId, type: field === "text" ? "agentMessage" : field === "planText" ? "plan" : "reasoning", [field]: delta }] })
  const items = state.items.slice(); const cur = items[i]!; items[i] = { ...cur, [field]: (cur[field] ?? "") + delta }; set({ items })
}

const sameWorkspace = (id: string, epoch: number) => state.workspaceId === id && workspaceEpoch === epoch && !state.readOnlyDemo
export const isCurrentFilesGeneration = (id: string, generation: number) => state.workspaceId === id && state.filesGeneration === generation && !state.readOnlyDemo
export const isCurrentDictionaryGeneration = (id: string, name: string, files: number, dictionary: number) => isCurrentFilesGeneration(id, files) && (state.dictionaryResources[name]?.generation ?? 0) === dictionary
export const getCurrentDictionaryResource = (id: string, name: string, files: number): { generation: number; revision?: number; digest?: string } | undefined => isCurrentFilesGeneration(id, files) ? state.dictionaryResources[name] ?? { generation: 0 } : undefined
/** 连接gap中的说明事件可能丢失；只作废语义资源，不重算文件画像。 */
const invalidateDictionaries = () => {
  const names = new Set([...state.files.inputs.map(f => f.path), ...Object.keys(state.dictionaryResources)])
  setNow({ dictionaryResources: Object.fromEntries([...names].map(name => [name, { generation: (state.dictionaryResources[name]?.generation ?? 0) + 1 }])) })
}
export const refreshFiles = async () => {
  const id = state.workspaceId, epoch = workspaceEpoch
  if (!id) return
  const request = ++filesRequest
  setNow({ filesGeneration: request })
  const files = await api.files(id)
  if (sameWorkspace(id, epoch) && request === filesRequest) set({ files })
}
const refreshThreads = async () => { const id = state.workspaceId, epoch = workspaceEpoch; if (id) { const threads = await api.threads(id); if (sameWorkspace(id, epoch)) set({ threads }) } }
async function readState(id: string) {
  const epoch = workspaceEpoch, request = beginUsageRequest(state.usage)
  set({ usage: request.state })
  const value = await api.state(id)
  if (!sameWorkspace(id, epoch) || request.token.epoch !== state.usage.epoch) return undefined
  set({ usage: receiveUsageState(state.usage, value.usage ?? [], request.token) })
  return value
}
const refreshState = async () => { const id = state.workspaceId; if (id) { const s = await readState(id); if (s) set({ pending: s.pending, deliveries: s.deliveries, undelivered: (s.undelivered ?? []).map((u) => u.turnId), plans: Object.fromEntries((s.plans ?? []).map((p) => [p.threadId, p])), results: s.results ?? state.results, ledger: s.ledger ?? state.ledger }) } }
const fail = (e: unknown) => set({ notice: { level: "error", message: e instanceof Error ? e.message : String(e) } })

const isWide = () => window.innerWidth >= 1024
const markRunning = (id: string, on: boolean) => {
  const has = state.runningIds.includes(id)
  if (on !== has) set({ runningIds: on ? [...state.runningIds, id] : state.runningIds.filter((x) => x !== id) })
}

function onEvent(e: GatewayEvent) {
  const mine = (t?: string) => !!t && t === state.threadId
  switch (e.type) {
    case "turn.started":
      markRunning(e.threadId, true)
      if (mine(e.threadId)) set({ turnId: e.turnId, notice: undefined }); break
    case "turn.completed":
      markRunning(e.threadId, false)
      if (mine(e.threadId)) {
        // 回合正常结束时，之前“正在重试”的提示已经过时，一并清掉。
        if (e.status === "interrupted" && !state.stopped.includes(e.turnId)) set({ stopped: [...state.stopped, e.turnId] })
        set({ turnId: undefined, ...(e.error ? { notice: { level: "error" as const, message: e.error } } : state.notice?.retrying ? { notice: undefined } : {}) })
        if (reconcile) { reconcile = false; void openThread(e.threadId, { quiet: true }).catch(() => {}) }
      }
      void refreshFiles().catch(() => {}); void refreshThreads().catch(() => {}); break
    case "item.started": case "item.completed":
      if (mine(e.threadId)) upsert({ ...e.item, turnId: e.turnId })
      // 第一条用户消息落盘后线程才有标题，及时刷新，不用等回合结束。
      if (e.type === "item.completed" && e.item.type === "userMessage") void refreshThreads().catch(() => {})
      break
    case "item.delta":
      if (mine(e.threadId) && state.notice?.retrying) set({ notice: undefined }) // 模型恢复输出，重试提示不再有效
      if (mine(e.threadId)) appendDelta(e.itemId, e.kind === "text" ? "text" : e.kind === "reasoning" ? "liveReasoning" : e.kind === "plan" ? "planText" : "aggregatedOutput", e.delta, e.turnId); break
    case "decision.recorded": { const cur = state.ledger[e.threadId] ?? []; set({ ledger: { ...state.ledger, [e.threadId]: [...cur.filter((x) => x.id !== e.decision.id), e.decision].sort((a, b) => a.at - b.at) } }); break }
    case "result.saved": set({ results: [...state.results.filter((r) => !(r.threadId === e.result.threadId && r.path === e.result.path)), e.result] }); break
    case "plan.updated": set({ plans: { ...state.plans, [e.threadId]: { threadId: e.threadId, turnId: e.turnId, explanation: e.explanation, plan: e.plan } } }); break
    case "delivery.missing": if (!state.undelivered.includes(e.turnId)) set({ undelivered: [...state.undelivered, e.turnId] }); break
    case "interaction.requested": set({ pending: [...state.pending, e.interaction] }); break
    case "interaction.resolved": set({ pending: state.pending.filter((p) => p.id !== e.interactionId) }); break
    case "delivery.created":
      set({ deliveries: [e.delivery, ...state.deliveries] })
      if (mine(e.delivery.threadId) && isWide()) set({ panelOpen: true, preview: undefined, canvasTab: "delivery" })
      void refreshFiles().catch(() => {}); break
    case "notice": if (!e.threadId || mine(e.threadId)) set({ notice: { level: e.level, message: e.message, retrying: !!e.willRetry } }); break
    case "dictionary.changed": setNow({ dictionaryResources: { ...state.dictionaryResources, [e.inputName]: { generation: (state.dictionaryResources[e.inputName]?.generation ?? 0) + 1, revision: e.revision, digest: e.digest } } }); break
    case "files.changed": void refreshFiles().catch(() => {}); break
    case "thread.usage": break // 旧录像与原通知不构成实际消费证据。
    case "thread.usage.snapshot": if (!state.readOnlyDemo) set({ usage: receiveUsageEvent(state.usage, e.snapshot) }); break
    case "resync":
      invalidateDictionaries()
      set({ usage: emptyUsage(state.usage.epoch + 1) })
      reconcile = true; if (state.threadId) void openThread(state.threadId, { quiet: true }); void refreshState().catch(() => {}); break
  }
}

/** 演示只复用事件投影；没有真实工作区、连接或持久研究状态。 */
export function beginDemo(recording: DemoRecording) {
  workspaceEpoch++; bootRequest++; threadRequest++
  closeEvents(); closeEvents = () => {}; reconcile = false; setDemoReadOnly(true)
  setNow({ ...emptyState(), usage: emptyUsage(state.usage.epoch + 1), readOnlyDemo: true, booted: true, threadId: recording.meta.thread })
}
export function emitDemoEvent(event: GatewayEvent) { if (state.readOnlyDemo) onEvent(event) }
export function resetDemo() { if (state.readOnlyDemo) { workspaceEpoch++; bootRequest++; threadRequest++; setNow({ ...emptyState(), usage: emptyUsage(state.usage.epoch + 1) }); setDemoReadOnly(false) } }

let closeEvents = () => {}
export async function openWorkspace(id: string) {
  const epoch = ++workspaceEpoch; threadRequest++
  const filesGeneration = ++filesRequest
  let connectedOnce = false
  closeEvents()
  set({ workspaceId: id, usage: emptyUsage(state.usage.epoch + 1), threadId: undefined, items: [], turnId: undefined, pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration, dictionaryResources: {}, threads: [], undelivered: [], plans: {}, runningIds: [], preview: undefined, results: [], ledger: {}, compare: [] })
  closeEvents = api.events(id, (event) => { if (sameWorkspace(id, epoch)) onEvent(event) }, (connected) => { if (!sameWorkspace(id, epoch)) return; if (connected && connectedOnce && !state.connected) { invalidateDictionaries(); set({ usage: emptyUsage(state.usage.epoch + 1) }); reconcile = true; void refreshState().catch(() => {}) } if (connected) connectedOnce = true; set({ connected }) })
  try {
    const [files, threads, s] = await Promise.all([api.files(id), api.threads(id), readState(id)])
    if (!sameWorkspace(id, epoch)) return
    set({ ...(filesGeneration === filesRequest ? { files } : {}), threads, ...(s ? { pending: s.pending, deliveries: s.deliveries, undelivered: (s.undelivered ?? []).map((u) => u.turnId), plans: Object.fromEntries((s.plans ?? []).map((p) => [p.threadId, p])), results: s.results ?? [], ledger: s.ledger ?? {} } : {}) }); void refreshArchived()
    if (threads[0]) await openThread(threads[0].id)
  } catch (e) { if (sameWorkspace(id, epoch)) fail(e) }
}
export async function openThread(id: string, opts: { quiet?: boolean } = {}) {
  const ws = state.workspaceId; if (!ws) return
  const epoch = workspaceEpoch, request = ++threadRequest
  if (!opts.quiet) set({ threadId: id, loadingThread: true, items: [], turnId: undefined, notice: undefined, preview: undefined, compare: [] })
  try {
    const [{ turns }, st] = await Promise.all([api.readThread(ws, id), readState(ws)])
    if (!sameWorkspace(ws, epoch) || state.threadId !== id || request !== threadRequest || !st) return
    // 运行状态以 Gateway 的活动回合为准，刷新或切换线程后仍能显示“运行中/停止”。
    const active = st.active.find((a) => a.threadId === id)
    // 回合内第一条之后出现的用户消息，就是运行中补充的（Codex 记录里没有单独的标记）。
    const flat = turns.flatMap((t) => t.items.map((it: Item, n: number) => ({ ...it, turnId: t.id, ...(it.type === "userMessage" && n > 0 ? { steer: true } : {}) })))
    set({ stopped: [...new Set([...state.stopped, ...turns.filter((t) => t.status === "interrupted").map((t) => t.id)])], items: flat, turnId: active?.turnId, pending: st.pending, runningIds: st.active.map((a) => a.threadId), loadingThread: false })
  } catch (e) { if (sameWorkspace(ws, epoch) && request === threadRequest) { set({ loadingThread: false }); if (!opts.quiet) fail(e) } }
}
export const newThread = () => { threadRequest++; set({ threadId: undefined, items: [], turnId: undefined, notice: undefined, preview: undefined, compare: [] }) }
export async function createWorkspace(name: string) { try { const w = await api.createWorkspace(name); set({ workspaces: [w, ...state.workspaces] }); await openWorkspace(w.id) } catch (e) { fail(e) } }
export async function send(text: string, mode: TurnMode = state.planMode ? "plan" : "default") {
  const ws = state.workspaceId; if (!ws) return
  const local: Item = { id: "local-" + Date.now(), type: "userMessage", optimistic: true, content: [{ type: "text", text }] }
  try {
    // 先把自己的话显示出来，再等后端：新研究要先建线程（第一次还要拉起研究进程），慢的时候也不能让人干等着看不到自己发的内容。
    set({ items: [...state.items, local], notice: undefined })
    let t = state.threadId
    if (!t) { t = (await api.createThread(ws)).id; set({ threadId: t }) }
    const { turnId } = await api.startTurn(ws, t, text, mode)
    set({ turnId })
    void refreshThreads().catch(() => {})
  } catch (e) { set({ items: state.items.filter((i) => i.id !== local.id) }); fail(e); throw e }
}
/** 运行中补充一句话。回合已经结束（或回合号对不上）时，改为正常发起新回合，输入不丢失。 */
export async function steer(text: string) {
  const { workspaceId: ws, threadId: t, turnId } = state; if (!ws || !t || !turnId) return send(text)
  const local: Item = { id: "local-" + Date.now(), type: "userMessage", optimistic: true, steer: true, content: [{ type: "text", text }] }
  set({ items: [...state.items, local], notice: undefined })
  try { await api.steer(ws, t, { text, turnId, clientRequestId: crypto.randomUUID() }) }
  catch (e: any) {
    set({ items: state.items.filter((i) => i.id !== local.id) })
    if (e?.code === "no_active_turn" || e?.code === "turn_mismatch") return send(text)
    fail(e); throw e
  }
}
export async function stop() { const { workspaceId: w, threadId: t, turnId } = state; if (w && t && turnId) await api.interrupt(w, t, turnId).catch(fail) }
export async function answer(id: string, r: Parameters<typeof api.reply>[2]) {
  const w = state.workspaceId; if (!w) return
  const asked = state.pending.find((p) => p.id === id)
  try {
    await api.reply(w, id, r)
    if (asked?.kind === "question" && r.kind === "answers") {
      const now = Date.now(); const rows = asked.questions.map((q) => ({ question: q.question, answer: (r.answers[q.id] ?? []).join("、"), at: now, turnId: asked.turnId }))
      const decisions = { ...state.decisions, [asked.threadId]: [...(state.decisions[asked.threadId] ?? []), ...rows] }; saveDecisions(decisions); set({ decisions })
    }
  } catch (e) { fail(e); void refreshState().catch(() => {}) }
}
export async function upload(files: File[]) {
  const w = state.workspaceId; if (!w) return
  set({ uploading: [...state.uploading, ...files.map((f) => f.name)] })
  for (const f of files) {
    try { await api.upload(w, f); await refreshFiles() } catch (e) { fail(e) }
    const i = state.uploading.indexOf(f.name)
    if (i >= 0) set({ uploading: state.uploading.filter((_, n) => n !== i) })
  }
}
export async function removeInput(name: string) {
  const w = state.workspaceId; if (!w) return
  try { await api.removeInput(w, name); await refreshFiles() } catch (e) { fail(e) }
}
/** 用上一条用户消息再发一次，用于回合失败后的重试。 */
export function retryLast() {
  const last = state.items.findLast((i) => i.type === "userMessage")
  const text = (last?.content ?? []).map((c: any) => c.text ?? "").join("")
  if (text) void send(text).catch(() => {})
}
export const setDraft = (draft?: string) => set({ draft })
export function focusStep(id: string) { set({ focusStep: { id, seq: (state.focusStep?.seq ?? 0) + 1 } }) }
export function clearFocusStep(seq: number) { if (state.focusStep?.seq === seq) set({ focusStep: undefined }) }
export const setPlanMode = (planMode: boolean) => setNow({ planMode })
/** 按已确认的方案执行：切回执行模式发起下一回合。 */
export async function executePlan() { set({ planMode: false }); await send("按这个方案执行。", "default").catch(() => {}) }
/**
 * 从某条用户消息处换个设定重做：分叉到这条消息之前的那一回合（第一条消息则开一个全新研究），
 * 打开新研究并把原问题放进输入框以便修改。
 */
export async function forkAt(turnId: string, text: string) {
  const { workspaceId: ws, threadId: t } = state; if (!ws || !t) return
  const turnIds = [...new Set(state.items.map((i) => i.turnId).filter(Boolean))] as string[]
  const prev = turnIds[turnIds.indexOf(turnId) - 1]
  try {
    if (!prev) { newThread(); set({ draft: text }); return }
    const { id } = await api.fork(ws, t, prev)
    await refreshThreads(); await openThread(id); set({ draft: text })
  } catch (e) { fail(e) }
}
export const openCanvas = (canvasTab: CanvasTab, preview?: PreviewTarget) => set(isWide() ? { panelOpen: true, canvasTab, preview } : { drawerOpen: true, canvasTab, preview })
export const setCanvasTab = (canvasTab: CanvasTab) => setNow({ canvasTab, preview: undefined })
export const toggleCompare = (id: string) => setNow({ compare: state.compare.includes(id) ? state.compare.filter((x) => x !== id) : [...state.compare, id] })
export const compareOnly = (id: string) => { set({ compare: [id] }); openCanvas("results") }
export const showResults = (preview?: PreviewTarget) => openCanvas(preview ? "files" : "delivery", preview)
/** 每次打开都回到列表：上次的预览（可能来自另一种宽度）不应突然出现。 */
export const togglePanel = () => set(isWide() ? { panelOpen: !state.panelOpen, preview: undefined } : { drawerOpen: !state.drawerOpen, preview: undefined })
export const closePanel = () => set({ panelOpen: false, drawerOpen: false })
export const setPreview = (preview?: PreviewTarget) => set({ preview })
export const dismissNotice = () => set({ notice: undefined })
export async function boot() {
  const request = ++bootRequest, epoch = ++workspaceEpoch
  set({ usage: emptyUsage(state.usage.epoch + 1) })
  try {
    const [health, workspaces] = await Promise.all([api.health(), api.workspaces()])
    if (request !== bootRequest || epoch !== workspaceEpoch || state.readOnlyDemo) return
    set({ health: { ...health, turnLimits: parseTurnLimits(health.turnLimits) }, workspaces, booted: true })
    if (workspaces[0]) await openWorkspace(workspaces[0].id); else await createWorkspace("我的研究")
  } catch (e) { if (request === bootRequest && epoch === workspaceEpoch) { set({ booted: true }); fail(e) } }
}

export const openSettings = () => set({ settingsOpen: true })
export const closeSettings = () => set({ settingsOpen: false })
export async function refreshHealth() { try { const health = await api.health(); set({ health: { ...health, turnLimits: parseTurnLimits(health.turnLimits) } }) } catch (e) { fail(e) } }

export async function renameWorkspace(id: string, name: string) {
  try { const w = await api.renameWorkspace(id, name); set({ workspaces: state.workspaces.map((x) => (x.id === id ? w : x)) }) } catch (e) { fail(e) }
}
export async function deleteWorkspace(id: string) {
  try {
    await api.deleteWorkspace(id)
    const rest = state.workspaces.filter((x) => x.id !== id); set({ workspaces: rest })
    if (state.workspaceId === id) { if (rest[0]) await openWorkspace(rest[0].id); else await createWorkspace("我的研究") }
  } catch (e) { fail(e) }
}
export async function renameThread(id: string, name: string) {
  const ws = state.workspaceId; if (!ws) return
  try { await api.renameThread(ws, id, name); await refreshThreads() } catch (e) { fail(e) }
}
export async function archiveThread(id: string) {
  const ws = state.workspaceId; if (!ws) return
  try { await api.archiveThread(ws, id); if (state.threadId === id) newThread(); await refreshThreads(); await refreshArchived() } catch (e) { fail(e) }
}
export async function unarchiveThread(id: string) {
  const ws = state.workspaceId; if (!ws) return
  try { await api.unarchiveThread(ws, id); await refreshThreads(); await refreshArchived() } catch (e) { fail(e) }
}
export async function refreshArchived() { const ws = state.workspaceId, epoch = workspaceEpoch; if (ws) { const archived = await api.archivedThreads(ws).catch(() => []); if (sameWorkspace(ws, epoch)) set({ archived }) } }

/** 开发/测试钩子：仅当网址带 ?ks-replay=1 时暴露，让 e2e 把录制的真实事件按原样喂给界面（见 e2e/replay.e2e.ts）。正常使用不会出现。 */
if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("ks-replay")) {
  ;(window as any).__ksReplay = { emit: onEvent, open: (id: string) => openThread(id), state: () => state, focusStep }
}
