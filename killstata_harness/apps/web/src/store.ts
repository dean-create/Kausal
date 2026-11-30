// 外部 store：流式增量按帧合并后才通知 React，避免逐字重渲染。权威状态在 Gateway/Codex，这里只是投影。
import { useSyncExternalStore } from "react"
import type { DataQualityGateSummary, LedgerDecision, PendingValidator, ResearchWorkflowStage, SavedResult, TurnMode, ThreadPlan, Delivery, GatewayEvent, Health, Interaction, ThreadProfile, ThreadSummary, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import type { ResearchBranchRecord, ResearchBranchSource } from "../../../packages/contract/src"
import { api, isDemoReadOnly, setDemoReadOnly } from "./api"
import type { DemoRecording } from "./demo-format"
import { beginUsageRequest, emptyUsage, parseTurnLimits, receiveUsageEvent, receiveUsageState, type UsageProjection } from "./usage"

export type Item = { id: string; type: string; [k: string]: any }
export type State = {
  readOnlyDemo: boolean
  usage: UsageProjection
  health?: Health; workspaces: WorkspaceInfo[]; workspaceId?: string; threads: ThreadSummary[]; threadsByWorkspace: Record<string, ThreadSummary[]>; threadId?: string
  items: Item[]; turnId?: string; pending: Interaction[]; deliveries: Delivery[]; files: WorkspaceFiles
  /** 文件刷新开始即递增，数据卡据此丢弃旧输入或旧读法的响应。 */
  filesGeneration: number
  /** 只使报告列表GET过期，不代表报告已创建；epoch区分工作区A→B→A。 */
  reportLists: { epoch: number; byThread: Record<string, number> }
  /** 语义说明变化独立于原文件，不触发画像重算。 */
  dictionaryResources: Record<string, { generation: number; revision?: number; digest?: string }>
  dictionaryProposalGenerations: Record<string, number>
  archived: ThreadSummary[]; connected: boolean; settingsOpen: boolean; notice?: { level: "warning" | "error"; message: string; retrying?: boolean; retryable?: boolean }; loadingThread: boolean; booted: boolean; bootError?: string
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
  /** 下一次新建研究时使用的档位（free 默认自由探索，managed 严格受管）。 */
  pendingThreadProfile: ThreadProfile
  /** 结果卡点“查看这一步”：让对应的命令步骤展开、滚到可见并高亮一下。seq 递增，同一步可重复触发。 */
  focusStep?: { id: string; seq: number }
  /** 被用户停止的回合（Codex 回合状态 interrupted），在流里标“已停止”。 */
  stopped: string[]
  /** 繁忙时排队待发的消息队列（按研究 ID 隔离，仅存当前会话内存）。 */
  queued: Record<string, QueuedPrompt[]>
  /** 输入框中待随消息发送的图片附件（仅存当前会话内存）。 */
  composerImages: ComposerImage[]
  workflowStage?: ResearchWorkflowStage
  dataQualityGate: DataQualityGateSummary | null
  pendingValidators: PendingValidator[]
}
export type ComposerImage = { id: string; name: string; dataUrl: string }
export type QueuedPrompt = { id: string; text: string; mode: TurnMode; images?: string[] }
export type CanvasTab = "branches" | "methods" | "verification" | "results" | "delivery" | "data" | "files" | "decisions" | "state"
export type Decision = { question: string; answer: string; at: number; turnId?: string }
const DECISIONS_KEY = "ks.decisions"
const loadDecisions = (): Record<string, Decision[]> => { try { return JSON.parse(localStorage.getItem(DECISIONS_KEY) ?? "{}") } catch { return {} } }
const saveDecisions = (d: Record<string, Decision[]>) => { try { localStorage.setItem(DECISIONS_KEY, JSON.stringify(d)) } catch { /* 无痕模式下不记忆 */ } }
export type PreviewTarget = { title: string; url: string; download: string; resources?: Record<string, string>; imageWidth?: number }
const emptyState = (): State => ({ readOnlyDemo: false, usage: emptyUsage(), workspaces: [], threads: [], threadsByWorkspace: {}, items: [], pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration: 0, reportLists: { epoch: 0, byThread: {} }, dictionaryResources: {}, dictionaryProposalGenerations: {}, archived: [], connected: true, settingsOpen: false, loadingThread: false, booted: false, bootError: undefined, undelivered: [], plans: {}, decisions: {}, runningIds: [], uploading: [], panelOpen: false, drawerOpen: false, canvasTab: "delivery", results: [], ledger: {}, compare: [], planMode: false, pendingThreadProfile: "free", stopped: [], queued: {}, composerImages: [], workflowStage: undefined, dataQualityGate: null, pendingValidators: [] })
let state: State = { ...emptyState(), decisions: isDemoReadOnly() ? {} : loadDecisions() }
const listeners = new Set<() => void>()
let frame = 0
/** 收到 resync 或重连后，增量可能不连续；本轮结束时按 Codex 的最终记录对账一次。 */
let reconcile = false
let workspaceEpoch = 0, bootRequest = 0, threadSelection = 0, threadReadSeq = 0, filesRequest = 0, researchNavigation = 0, modelNameRequest = 0, turnEpoch = 0, pendingTurnOps = 0
const completedTurns = new Set<string>()
const recordCompletedTurn = (turnId: string) => {
  completedTurns.add(turnId)
  if (completedTurns.size > 64) {
    const first = completedTurns.values().next().value
    if (first !== undefined) completedTurns.delete(first)
  }
}

/** 按工作区+文件路径+修改时间去重 ReadConfirm 自动弹出（仅内存，不持久化）。 */
const readConfirmPrompted = new Set<string>()
export const readConfirmKey = (workspaceId: string, path: string, modifiedAt: number) => `${workspaceId}:${path}:${modifiedAt}`
export const hasPromptedReadConfirm = (workspaceId: string, path: string, modifiedAt: number) =>
  readConfirmPrompted.has(readConfirmKey(workspaceId, path, modifiedAt))
export const markReadConfirmPrompted = (workspaceId: string, path: string, modifiedAt: number) => {
  readConfirmPrompted.add(readConfirmKey(workspaceId, path, modifiedAt))
}
export const clearReadConfirmPrompted = () => { readConfirmPrompted.clear() }

/** 按研究隔离的输入框内存草稿（绝不写 localStorage）。 */
const composerDrafts = new Map<string, string>()
export const composerDraftKey = (workspaceId?: string, threadId?: string) =>
  threadId ?? `__new__:${workspaceId ?? ""}`
export const getCurrentComposerDraftKey = () => composerDraftKey(state.workspaceId, state.threadId)
export function getComposerDraft(key: string): string {
  return composerDrafts.get(key) ?? ""
}
export function saveComposerDraft(key: string, text: string): void {
  if (text) composerDrafts.set(key, text)
  else composerDrafts.delete(key)
}
export function clearComposerDraft(key: string): void {
  composerDrafts.delete(key)
}
export function clearAllComposerDrafts(): void {
  composerDrafts.clear()
}
const flush = () => { frame = 0; listeners.forEach((l) => l()) }
const schedule = () => { if (!frame) frame = requestAnimationFrame(flush) }
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; schedule() }
/** 用户直接操作的界面状态（勾选、开关、切换分页）立即通知：受控表单控件若等到下一帧，会先被渲染回旧值再跳变。 */
const setNow = (patch: Partial<State>) => { state = { ...state, ...patch }; if (frame) { cancelAnimationFrame(frame); frame = 0 } flush() }
export const useStore = <T,>(sel: (s: State) => T) =>
  useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l) }, () => sel(state), () => sel(state))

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
export function captureDecisionReferenceView(workspaceId: string, threadId?: string) {
  const epoch = workspaceEpoch, selection = threadSelection
  return () => sameWorkspace(workspaceId, epoch) && !isDemoReadOnly() && state.threadId === threadId && threadSelection === selection
}
const emptyReportLists: State["reportLists"] = { epoch: -1, byThread: {} }
export const isCurrentReportListScope = (id: string, epoch: number) => sameWorkspace(id, epoch) && state.reportLists.epoch === epoch && !isDemoReadOnly()
export const isCurrentReportListGeneration = (id: string, threadId: string, epoch: number, generation: number) => isCurrentReportListScope(id, epoch) && (state.reportLists.byThread[threadId] ?? 0) === generation
export const useReportListGenerations = (id: string) => useSyncExternalStore(
  l => { listeners.add(l); return () => listeners.delete(l) },
  () => isCurrentReportListScope(id, state.reportLists.epoch) ? state.reportLists : emptyReportLists, () => emptyReportLists)
const invalidateReportLists = (threadId?: string) => {
  const names = threadId ? [threadId] : new Set([...Object.keys(state.reportLists.byThread), ...state.deliveries.map(delivery => delivery.threadId), ...(state.threadId ? [state.threadId] : [])])
  const byThread = { ...state.reportLists.byThread }
  for (const name of names) byThread[name] = (byThread[name] ?? 0) + 1
  setNow({ reportLists: { epoch: state.reportLists.epoch, byThread } })
}
export const isCurrentFilesGeneration = (id: string, generation: number) => state.workspaceId === id && state.filesGeneration === generation && !state.readOnlyDemo
export const isCurrentDictionaryGeneration = (id: string, name: string, files: number, dictionary: number) => isCurrentFilesGeneration(id, files) && (state.dictionaryResources[name]?.generation ?? 0) === dictionary
export const isCurrentDictionaryProposalsGeneration = (id: string, name: string, files: number, proposals: number) => isCurrentFilesGeneration(id, files) && (state.dictionaryProposalGenerations[name] ?? 0) === proposals
export const getCurrentDictionaryResource = (id: string, name: string, files: number): { generation: number; revision?: number; digest?: string } | undefined => isCurrentFilesGeneration(id, files) ? state.dictionaryResources[name] ?? { generation: 0 } : undefined
/** 连接gap中的说明事件可能丢失；只作废语义资源，不重算文件画像。 */
const invalidateDictionaries = () => {
  const names = new Set([...state.files.inputs.map(f => f.path), ...Object.keys(state.dictionaryResources), ...Object.keys(state.dictionaryProposalGenerations)])
  setNow({ dictionaryResources: Object.fromEntries([...names].map(name => [name, { generation: (state.dictionaryResources[name]?.generation ?? 0) + 1 }])), dictionaryProposalGenerations: Object.fromEntries([...names].map(name => [name, (state.dictionaryProposalGenerations[name] ?? 0) + 1])) })
}
export const refreshFiles = async () => {
  const id = state.workspaceId, epoch = workspaceEpoch
  if (!id) return
  const request = ++filesRequest
  setNow({ filesGeneration: request })
  const files = await api.files(id)
  if (sameWorkspace(id, epoch) && request === filesRequest) set({ files })
}
const setWorkspaceThreads = (ws: string, threads: ThreadSummary[]) =>
  set({ threadsByWorkspace: { ...state.threadsByWorkspace, [ws]: threads }, ...(state.workspaceId === ws ? { threads } : {}) })
const refreshThreads = async () => { const id = state.workspaceId, epoch = workspaceEpoch; if (id) { const threads = await api.threads(id); if (sameWorkspace(id, epoch)) setWorkspaceThreads(id, threads) } }
type StateHealthProjection = Pick<Awaited<ReturnType<typeof api.state>>, "workflowStage" | "dataQualityGate" | "qualityGate" | "pendingValidators">
const workflowHealthPatch = (s: StateHealthProjection) => ({
  workflowStage: s.workflowStage,
  dataQualityGate: s.dataQualityGate ?? s.qualityGate ?? null,
  pendingValidators: s.pendingValidators ?? [],
})
const preserveRef = <T>(prev: T, next: T): T => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)
async function readState(id: string, threadId = state.threadId) {
  const epoch = workspaceEpoch, selection = threadSelection, request = beginUsageRequest(state.usage)
  set({ usage: request.state })
  const value = await api.state(id, threadId)
  if (!sameWorkspace(id, epoch) || selection !== threadSelection || (threadId !== undefined && state.threadId !== threadId) || request.token.epoch !== state.usage.epoch) return undefined
  set({ usage: receiveUsageState(state.usage, value.usage ?? [], request.token) })
  return value
}
const refreshState = async (opts?: { reconcileThread?: boolean }) => {
  const id = state.workspaceId
  if (!id || state.readOnlyDemo) return
  const tid = state.threadId
  const hadTurn = state.turnId
  const tEpoch = turnEpoch
  const s = await readState(id, tid)
  if (!s) return
  const nextUndelivered = (s.undelivered ?? []).map((u) => u.turnId)
  const nextPlans = Object.fromEntries((s.plans ?? []).map((p) => [p.threadId, p]))
  const nextHealth = workflowHealthPatch(s)
  const activeList = s.active ?? []
  const canSyncTurn = turnEpoch === tEpoch
  const activeTurn = tid ? activeList.find((a) => a.threadId === tid)?.turnId : undefined
  const stuckTurnCleared = canSyncTurn && !!hadTurn && !activeTurn
  const patch: Partial<State> = {
    pending: preserveRef(state.pending, s.pending),
    deliveries: preserveRef(state.deliveries, s.deliveries),
    undelivered: preserveRef(state.undelivered, nextUndelivered),
    plans: preserveRef(state.plans, nextPlans),
    results: s.results ? preserveRef(state.results, s.results) : state.results,
    ledger: s.ledger ? preserveRef(state.ledger, s.ledger) : state.ledger,
    workflowStage: nextHealth.workflowStage,
    dataQualityGate: preserveRef(state.dataQualityGate, nextHealth.dataQualityGate),
    pendingValidators: preserveRef(state.pendingValidators, nextHealth.pendingValidators),
  }
  if (canSyncTurn) {
    patch.runningIds = preserveRef(state.runningIds, activeList.map((a) => a.threadId))
    patch.turnId = activeTurn
    if (stuckTurnCleared && state.notice?.retrying) patch.notice = undefined
  }
  set(patch)
  if (stuckTurnCleared) {
    reconcile = false
    if (tid) void openThread(tid, { quiet: true })
    void refreshFiles().catch(() => {})
    void refreshThreads().catch(() => {})
  } else if (canSyncTurn && opts?.reconcileThread && tid) {
    if (!activeTurn) reconcile = false
    void openThread(tid, { quiet: true })
  }
}
const fail = (e: unknown, opts?: { retryable?: boolean }) =>
  set({ notice: { level: "error", message: e instanceof Error ? e.message : String(e), retryable: opts?.retryable ?? false } })

const isWide = () => window.innerWidth >= 1024
const markRunning = (id: string, on: boolean) => {
  const has = state.runningIds.includes(id)
  if (on !== has) set({ runningIds: on ? [...state.runningIds, id] : state.runningIds.filter((x) => x !== id) })
}

function onEvent(e: GatewayEvent) {
  const mine = (t?: string) => !!t && t === state.threadId
  switch (e.type) {
    case "turn.started":
      turnEpoch++
      markRunning(e.threadId, true)
      if (mine(e.threadId)) set({ turnId: e.turnId, notice: undefined }); break
    case "turn.completed": {
      turnEpoch++
      recordCompletedTurn(e.turnId)
      invalidateReportLists(e.threadId)
      markRunning(e.threadId, false)
      const wsAtDone = state.workspaceId, epochAtDone = workspaceEpoch
      let reconciled = false
      let reconcileDone: Promise<void> = Promise.resolve()
      if (mine(e.threadId)) {
        // 回合正常结束时，之前“正在重试”的提示已经过时，一并清掉。
        if (e.status === "interrupted" && !state.stopped.includes(e.turnId)) set({ stopped: [...state.stopped, e.turnId] })
        set({ turnId: undefined, ...(e.error ? { notice: { level: "error" as const, message: e.error, retryable: true } } : state.notice?.retrying ? { notice: undefined } : {}) })
        if (reconcile) { reconcile = false; reconciled = true; reconcileDone = openThread(e.threadId, { quiet: true }).catch(() => {}) }
      }
      void refreshFiles().catch(() => {}); void refreshThreads().catch(() => {})
      if (!state.readOnlyDemo && !reconciled) void refreshState().catch(() => {})
      if (e.status === "completed" && !e.error && wsAtDone && !state.readOnlyDemo && (state.queued[e.threadId]?.length ?? 0) > 0) {
        void reconcileDone.then(() => drainQueuedAfterTurn(wsAtDone, epochAtDone, e.threadId))
      }
      break
    }
    case "item.started": case "item.completed":
      if (mine(e.threadId)) upsert({ ...e.item, turnId: e.turnId })
      // 第一条用户消息落盘后线程才有标题，及时刷新，不用等回合结束。
      if (e.type === "item.completed" && e.item.type === "userMessage") void refreshThreads().catch(() => {})
      break
    case "item.delta":
      if (mine(e.threadId) && state.notice?.retrying) set({ notice: undefined }) // 模型恢复输出，重试提示不再有效
      if (mine(e.threadId)) appendDelta(e.itemId, e.kind === "text" ? "text" : e.kind === "reasoning" ? "liveReasoning" : e.kind === "plan" ? "planText" : "aggregatedOutput", e.delta, e.turnId); break
    case "decision.recorded": { const cur = state.ledger[e.threadId] ?? []; set({ ledger: { ...state.ledger, [e.threadId]: [...cur.filter((x) => x.id !== e.decision.id), e.decision].sort((a, b) => a.at - b.at) } }); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break }
    case "result.saved": set({ results: [...state.results.filter((r) => !(r.threadId === e.result.threadId && r.path === e.result.path)), e.result] }); break
    case "plan.updated": set({ plans: { ...state.plans, [e.threadId]: { threadId: e.threadId, turnId: e.turnId, explanation: e.explanation, plan: e.plan } } }); break
    case "delivery.missing": if (!state.undelivered.includes(e.turnId)) set({ undelivered: [...state.undelivered, e.turnId] }); break
    case "interaction.requested": set({ pending: [...state.pending, e.interaction] }); break
    case "interaction.resolved": set({ pending: state.pending.filter((p) => p.id !== e.interactionId) }); break
    case "delivery.created":
      set({ deliveries: [e.delivery, ...state.deliveries] })
      void refreshFiles().catch(() => {}); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break
    case "notice": if (!e.threadId || mine(e.threadId)) set({ notice: { level: e.level, message: e.message, retrying: !!e.willRetry, retryable: e.level === "error" && !e.willRetry } }); break
    case "dictionary.proposed": setNow({ dictionaryProposalGenerations: { ...state.dictionaryProposalGenerations, [e.inputName]: (state.dictionaryProposalGenerations[e.inputName] ?? 0) + 1 } }); break
    case "dictionary.changed": setNow({ dictionaryResources: { ...state.dictionaryResources, [e.inputName]: { generation: (state.dictionaryResources[e.inputName]?.generation ?? 0) + 1, revision: e.revision, digest: e.digest } } }); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break
    case "files.changed": void refreshFiles().catch(() => {}); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break
    case "thread.usage": break // 旧录像与原通知不构成实际消费证据。
    case "thread.usage.snapshot": if (!state.readOnlyDemo) set({ usage: receiveUsageEvent(state.usage, e.snapshot) }); break
    case "resync":
      invalidateDictionaries()
      invalidateReportLists()
      set({ usage: emptyUsage(state.usage.epoch + 1) })
      reconcile = true; if (state.threadId) void openThread(state.threadId, { quiet: true }); void refreshState().catch(() => {}); break
  }
}

/** 演示只复用事件投影；没有真实工作区、连接或持久研究状态。 */
export function beginDemo(recording: DemoRecording) {
  workspaceEpoch++; bootRequest++; threadSelection++; threadReadSeq++; turnEpoch++
  completedTurns.clear()
  closeEvents(); closeEvents = () => {}; reconcile = false; setDemoReadOnly(true)
  setNow({ ...emptyState(), usage: emptyUsage(state.usage.epoch + 1), readOnlyDemo: true, booted: true, threadId: recording.meta.thread })
}
export function emitDemoEvent(event: GatewayEvent) { if (state.readOnlyDemo) onEvent(event) }
export function resetDemo() { if (state.readOnlyDemo) { workspaceEpoch++; bootRequest++; threadSelection++; threadReadSeq++; turnEpoch++; completedTurns.clear(); setNow({ ...emptyState(), usage: emptyUsage(state.usage.epoch + 1) }); setDemoReadOnly(false) } }

let closeEvents = () => {}
function enterWorkspace(id: string) {
  const epoch = ++workspaceEpoch, selection = ++threadSelection
  threadReadSeq++
  turnEpoch++
  composerImagesEpoch++
  completedTurns.clear()
  const filesGeneration = ++filesRequest
  let connectedOnce = false
  let hadDisconnect = false
  let fallbackTimer: ReturnType<typeof setInterval> | undefined
  const clearFallback = () => { if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = undefined } }
  closeEvents()
  drainingThreads.clear()
  set({ workspaceId: id, connected: true, uploading: [], notice: undefined, usage: emptyUsage(state.usage.epoch + 1), threadId: undefined, pendingThreadProfile: "free", items: [], turnId: undefined, pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration, reportLists: { epoch, byThread: {} }, dictionaryResources: {}, dictionaryProposalGenerations: {}, threads: [], undelivered: [], plans: {}, runningIds: [], queued: {}, composerImages: [], preview: undefined, results: [], ledger: {}, compare: [], workflowStage: undefined, dataQualityGate: null, pendingValidators: [] })
  const unsub = api.events(id, (event) => { if (sameWorkspace(id, epoch)) onEvent(event) }, (connected) => {
    if (!sameWorkspace(id, epoch)) return
    if (connected) {
      clearFallback()
      if ((connectedOnce || hadDisconnect) && !state.connected) {
        invalidateDictionaries()
        invalidateReportLists()
        set({ usage: emptyUsage(state.usage.epoch + 1) })
        reconcile = true
        void refreshThreads().catch(() => {})
        void refreshState({ reconcileThread: true }).catch(() => {})
      }
      connectedOnce = true
    } else {
      hadDisconnect = true
      if (!fallbackTimer) {
        fallbackTimer = setInterval(() => { if (sameWorkspace(id, epoch)) void refreshState().catch(() => {}) }, 3000)
      }
    }
    set({ connected })
  })
  closeEvents = () => { clearFallback(); unsub() }
  return { epoch, selection, filesGeneration }
}
function leaveWorkspace() {
  workspaceEpoch++; threadSelection++; threadReadSeq++; filesRequest++; researchNavigation++; composerImagesEpoch++; turnEpoch++
  completedTurns.clear()
  closeEvents(); closeEvents = () => {}; reconcile = false; drainingThreads.clear()
  set({ workspaceId: undefined, connected: true, uploading: [], threadId: undefined, pendingThreadProfile: "free", items: [], turnId: undefined, pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration: filesRequest, reportLists: { epoch: workspaceEpoch, byThread: {} }, dictionaryResources: {}, dictionaryProposalGenerations: {}, threads: [], archived: [], undelivered: [], plans: {}, runningIds: [], queued: {}, composerImages: [], preview: undefined, results: [], ledger: {}, compare: [], notice: undefined, panelOpen: false, drawerOpen: false, usage: emptyUsage(state.usage.epoch + 1), workflowStage: undefined, dataQualityGate: null, pendingValidators: [] })
}
type ThreadTurns = Awaited<ReturnType<typeof api.readThread>>["turns"]
type BackendState = Awaited<ReturnType<typeof api.state>>
function threadProjection(id: string, turns: ThreadTurns, backend: BackendState) {
  // 回合内第一条之后出现的用户消息，就是运行中补充的；保留全部原始item字段。
  const items = turns.flatMap(turn => turn.items.map((item: Item, n) => ({ ...item, turnId: turn.id, ...(item.type === "userMessage" && n > 0 ? { steer: true } : {}) })))
  return { stopped: [...new Set([...state.stopped, ...turns.filter(turn => turn.status === "interrupted").map(turn => turn.id)])], items,
    turnId: backend.active.find(active => active.threadId === id)?.turnId, pending: backend.pending, runningIds: backend.active.map(active => active.threadId), loadingThread: false }
}
export async function openWorkspace(id: string, options: { threadId?: string; freshThread?: boolean } = {}): Promise<boolean> {
  const { epoch, selection, filesGeneration } = enterWorkspace(id)
  try {
    const [files, threads, s] = await Promise.all([api.files(id), api.threads(id), readState(id)])
    if (!sameWorkspace(id, epoch)) return false
    set({ ...(filesGeneration === filesRequest ? { files } : {}), threads, threadsByWorkspace: { ...state.threadsByWorkspace, [id]: threads }, ...(s ? { pending: s.pending, deliveries: s.deliveries, runningIds: (s.active ?? []).map((a) => a.threadId), undelivered: (s.undelivered ?? []).map((u) => u.turnId), plans: Object.fromEntries((s.plans ?? []).map((p) => [p.threadId, p])), results: s.results ?? [], ledger: s.ledger ?? {}, ...workflowHealthPatch(s) } : {}) }); void refreshArchived()
    if (threadSelection === selection && !options.freshThread) {
      const target = options.threadId ?? threads[0]?.id
      if (target) await openThread(target)
    }
    return sameWorkspace(id, epoch)
  } catch (e) { if (sameWorkspace(id, epoch)) fail(e); return false }
}
export async function openThread(id: string, opts: { quiet?: boolean } = {}) {
  const ws = state.workspaceId; if (!ws) return
  const epoch = workspaceEpoch
  const readSeq = ++threadReadSeq
  const selection = opts.quiet ? threadSelection : ++threadSelection
  const tEpoch = turnEpoch
  if (!opts.quiet) { turnEpoch++; composerImagesEpoch++; setNow({ threadId: id, pendingThreadProfile: "free", loadingThread: true, items: [], turnId: undefined, composerImages: [], notice: undefined, preview: undefined, compare: [], workflowStage: undefined, dataQualityGate: null, pendingValidators: [] }) }
  try {
    const [{ turns }, st] = await Promise.all([api.readThread(ws, id), readState(ws, id)])
    if (!sameWorkspace(ws, epoch) || state.threadId !== id || selection !== threadSelection || readSeq !== threadReadSeq || !st) return
    if (opts.quiet && (turnEpoch !== tEpoch || pendingTurnOps > 0)) return
    set({ ...threadProjection(id, turns, st), ...workflowHealthPatch(st) })
  } catch (e) { if (sameWorkspace(ws, epoch) && selection === threadSelection && readSeq === threadReadSeq) { set({ loadingThread: false }); if (!opts.quiet) fail(e) } }
}
export const newThread = (profile: ThreadProfile = "free") => { threadSelection++; threadReadSeq++; turnEpoch++; composerImagesEpoch++; setNow({ threadId: undefined, items: [], turnId: undefined, composerImages: [], notice: undefined, preview: undefined, compare: [], pendingThreadProfile: profile, workflowStage: undefined, dataQualityGate: null, pendingValidators: [] }) }
type ResearchNavigationScope = { workspaceId: string; threadId: string }
const currentResearch = (from: ResearchNavigationScope) => !state.readOnlyDemo && !isDemoReadOnly() && state.workspaceId === from.workspaceId && state.threadId === from.threadId
async function openResearchTarget(from: ResearchNavigationScope, workspaceId: string, threadId: string) {
  if (!currentResearch(from)) return
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
  if (!uuid.test(workspaceId) || !uuid.test(threadId)) throw Error("研究来源标识无效。")
  const request = ++researchNavigation, epoch = workspaceEpoch, selection = threadSelection
  const workspaces = await api.workspaces()
  if (!currentResearch(from) || epoch !== workspaceEpoch || selection !== threadSelection || request !== researchNavigation) return
  if (!workspaces.some(workspace => workspace.id === workspaceId)) throw Error("目标研究已移走或暂不可用；固定分支来源仍然保留。")
  // 分支来源导航先读齐目标；任何初次读取失败均保留当前研究及其固定来源卡。
  const [files, threads, backend, history] = await Promise.all([api.files(workspaceId), api.threads(workspaceId), api.state(workspaceId, threadId), api.readThread(workspaceId, threadId)])
  if (!currentResearch(from) || epoch !== workspaceEpoch || selection !== threadSelection || request !== researchNavigation) return
  if (!Array.isArray(files.inputs) || !Array.isArray(files.outputs) || !Array.isArray(threads) || !Array.isArray(backend.active) || !Array.isArray(backend.pending)
    || !Array.isArray(backend.deliveries) || !Array.isArray(history.turns) || history.turns.some(turn => !turn || typeof turn.id !== "string" || !Array.isArray(turn.items))) throw Error("目标研究记录不完整，当前来源仍然保留。")
  const projection = threadProjection(threadId, history.turns, backend), usage = beginUsageRequest(emptyUsage(state.usage.epoch + 1))
  const usageState = receiveUsageState(usage.state, backend.usage ?? [], usage.token)
  const patch: Partial<State> = { workspaces, files, threads, threadsByWorkspace: { ...state.threadsByWorkspace, [workspaceId]: threads }, deliveries: backend.deliveries, undelivered: (backend.undelivered ?? []).map(item => item.turnId),
    plans: Object.fromEntries((backend.plans ?? []).map(plan => [plan.threadId, plan])), results: backend.results ?? [], ledger: backend.ledger ?? {}, ...workflowHealthPatch(backend),
    threadId, notice: undefined, usage: usageState, ...projection }
  enterWorkspace(workspaceId)
  set(patch)
  openCanvas("branches")
  // 订阅建立后的对账关闭预读与事件连接之间的窗口；失败仍保留已读到的完整历史。
  void openThread(threadId, { quiet: true }); void refreshArchived()
}
export async function openResearchBranch(record: ResearchBranchRecord, from: ResearchNavigationScope) {
  if (!currentResearch(from)) return
  if (record.creationGrantsExecution !== false || record.source.workspaceId !== from.workspaceId || record.source.threadId !== from.threadId || record.child.workspace.id === from.workspaceId) throw Error("分支归属无效，请重新读取创建记录。")
  await openResearchTarget(from, record.child.workspace.id, record.child.threadId)
}
export async function openResearchBranchSource(source: ResearchBranchSource, from: ResearchNavigationScope) {
  await openResearchTarget(from, source.workspaceId, source.threadId)
}
export async function createWorkspace(name: string) {
  const w = await api.createWorkspace(name)
  set({ workspaces: [w, ...state.workspaces], threadsByWorkspace: { ...state.threadsByWorkspace, [w.id]: [] } })
  await openWorkspace(w.id, { freshThread: true })
}
const IMAGE_FILE_EXT = /\.(?:png|jpe?g|webp|gif)$/i
const IMAGE_MIME = /^image\/(?:png|jpeg|jpg|webp|gif)$/i
const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i
const MAX_COMPOSER_IMAGES = 4
const MAX_COMPOSER_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_COMPOSER_IMAGES_TOTAL_CHARS = 20 * 1024 * 1024
let composerImagesEpoch = 0
export function isSafeImageDataUrl(u: unknown): u is string {
  return typeof u === "string" && SAFE_IMAGE_DATA_URL.test(u)
}
export function isImageFile(f: Pick<File, "name" | "type">): boolean {
  return IMAGE_MIME.test(f.type) || IMAGE_FILE_EXT.test(f.name)
}
function inferImageMime(f: Pick<File, "name" | "type">): string {
  const lowerType = f.type.toLowerCase()
  if (lowerType === "image/jpg") return "image/jpeg"
  if (IMAGE_MIME.test(lowerType)) return lowerType
  const ext = /\.([a-z0-9]+)$/i.exec(f.name)?.[1]?.toLowerCase()
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg"
  if (ext === "webp") return "image/webp"
  if (ext === "gif") return "image/gif"
  return "image/png"
}
const readAsDataUrl = (f: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("读取图片失败")))
  reader.onerror = () => reject(new Error("读取图片失败"))
  reader.readAsDataURL(f)
})
export async function attachImages(files: File[]) {
  if (!files.length) return
  const imgEpoch = composerImagesEpoch, wsEpoch = workspaceEpoch
  for (const f of files) {
    if (imgEpoch !== composerImagesEpoch || wsEpoch !== workspaceEpoch) return
    if (!isImageFile(f)) continue
    if (state.composerImages.length >= MAX_COMPOSER_IMAGES) { fail(new Error(`单条消息最多附带 ${MAX_COMPOSER_IMAGES} 张图片`)); break }
    if (f.size === 0) { fail(new Error(`图片「${f.name || "未命名"}」为空文件`)); continue }
    if (f.size > MAX_COMPOSER_IMAGE_BYTES) { fail(new Error(`图片「${f.name}」超过 8 MB 上限`)); continue }
    try {
      const rawUrl = await readAsDataUrl(f)
      if (imgEpoch !== composerImagesEpoch || wsEpoch !== workspaceEpoch) return
      const comma = rawUrl.indexOf(",")
      const b64 = comma >= 0 ? rawUrl.slice(comma + 1) : ""
      const dataUrl = `data:${inferImageMime(f)};base64,${b64}`
      if (!isSafeImageDataUrl(dataUrl)) { fail(new Error(`图片「${f.name || "未命名"}」格式不受支持`)); continue }
      const current = state.composerImages
      if (current.length >= MAX_COMPOSER_IMAGES) { fail(new Error(`单条消息最多附带 ${MAX_COMPOSER_IMAGES} 张图片`)); break }
      const totalChars = current.reduce((n, x) => n + x.dataUrl.length, 0) + dataUrl.length
      if (totalChars > MAX_COMPOSER_IMAGES_TOTAL_CHARS) { fail(new Error("图片附件总大小超过上限")); continue }
      setNow({ composerImages: [...current, { id: "img-" + crypto.randomUUID().slice(0, 8), name: f.name || "image.png", dataUrl }] })
    } catch (e) { if (imgEpoch === composerImagesEpoch && wsEpoch === workspaceEpoch) fail(e) }
  }
}
export function removeAttachedImage(id: string) {
  setNow({ composerImages: state.composerImages.filter((x) => x.id !== id) })
}
export function clearAttachedImages() {
  composerImagesEpoch++
  if (state.composerImages.length) setNow({ composerImages: [] })
}
export function restoreAttachedImages(urls: string[]) {
  const safe = urls.filter(isSafeImageDataUrl)
  if (!safe.length) return
  const room = Math.max(0, MAX_COMPOSER_IMAGES - state.composerImages.length)
  if (!room) return
  const added = safe.slice(0, room).map((dataUrl, i) => ({ id: "img-" + crypto.randomUUID().slice(0, 8), name: `附图 ${i + 1}`, dataUrl }))
  setNow({ composerImages: [...state.composerImages, ...added] })
}
export async function send(text: string, mode: TurnMode = state.planMode ? "plan" : "default", images?: string[]) {
  const ws = state.workspaceId; if (!ws) return
  const epoch = workspaceEpoch, sel = threadSelection, initialThreadId = state.threadId
  turnEpoch++
  pendingTurnOps++
  const imgs = images?.length ? images : undefined
  const content: any[] = [...(text ? [{ type: "text", text }] : []), ...(imgs ?? []).map((url) => ({ type: "image", url }))]
  const local: Item = { id: "local-" + Date.now() + "-" + crypto.randomUUID().slice(0, 6), type: "userMessage", optimistic: true, content }
  const createdFresh = !initialThreadId
  const prevProfile = state.pendingThreadProfile
  const existingProfile = initialThreadId ? state.threads.find((x) => x.id === initialThreadId)?.profile : undefined
  let createdId: string | undefined
  try {
    // 先把自己的话显示出来，再等后端：新研究要先建线程（第一次还要拉起研究进程），慢的时候也不能让人干等着看不到自己发的内容。
    set({ items: [...state.items, local], notice: undefined })
    let t = initialThreadId
    let resolvedProfile: ThreadProfile | undefined = existingProfile ?? (createdFresh ? prevProfile : undefined)
    if (!t) {
      const profile = prevProfile === "managed" ? "managed" : undefined
      const created = await api.createThread(ws, profile)
      t = created.id
      createdId = t
      resolvedProfile = created.profile ?? profile
      if (!sameWorkspace(ws, epoch) || threadSelection !== sel || state.threadId !== undefined) {
        void api.archiveThread(ws, createdId).catch(() => {})
        return
      }
      const stub: ThreadSummary = { id: t, title: text.slice(0, 60) || (imgs ? "图片分析" : "研究"), updatedAt: Date.now(), profile: resolvedProfile }
      const nextThreads = [stub, ...state.threads.filter((x) => x.id !== t)]
      set({ threadId: t, pendingThreadProfile: "free", threads: nextThreads, threadsByWorkspace: { ...state.threadsByWorkspace, [ws]: nextThreads } })
    }
    const isManagedThread = resolvedProfile === "managed"
    const effectiveMode: TurnMode = isManagedThread ? "default" : mode
    const { turnId } = await api.startTurn(ws, t, text, effectiveMode, imgs)
    turnEpoch++
    const stillInWs = sameWorkspace(ws, epoch)
    const stillFocused = stillInWs && threadSelection === sel && state.threadId === t
    if (stillInWs) {
      if (!completedTurns.has(turnId)) markRunning(t, true)
      if (stillFocused && !completedTurns.has(turnId)) set({ turnId })
      void refreshThreads().catch(() => {})
    }
    const titleSeed = text.trim()
    if (createdFresh && titleSeed && (titleSeed.includes("\n") || titleSeed.includes("\r") || [...titleSeed].length >= 15)) {
      void api.autoTitleThread(ws, t, [...titleSeed].slice(0, 2000).join(""))
        .then((res) => { if (res?.title && sameWorkspace(ws, epoch)) void refreshThreads().catch(() => {}) })
        .catch(() => {})
    }
  } catch (e) {
    const stillInWs = sameWorkspace(ws, epoch)
    const expectedThread = createdId ?? initialThreadId
    const stillFocused = stillInWs && threadSelection === sel && state.threadId === expectedThread
    if (stillFocused) {
      const patch: Partial<State> = { items: state.items.filter((i) => i.id !== local.id) }
      if (createdFresh && createdId && state.threadId === createdId && state.items.every((i) => i.id === local.id)) {
        patch.threadId = undefined
        patch.pendingThreadProfile = prevProfile
        const restThreads = state.threads.filter((x) => x.id !== createdId)
        patch.threads = restThreads
        patch.threadsByWorkspace = { ...state.threadsByWorkspace, [ws]: restThreads }
        void api.archiveThread(ws, createdId).then(() => { if (sameWorkspace(ws, epoch)) return refreshThreads() }).catch(() => {})
      }
      set(patch)
      fail(e)
    } else if (createdFresh && createdId) {
      if (stillInWs) {
        const restThreads = state.threads.filter((x) => x.id !== createdId)
        set({ threads: restThreads, threadsByWorkspace: { ...state.threadsByWorkspace, [ws]: restThreads } })
      }
      void api.archiveThread(ws, createdId).then(() => { if (sameWorkspace(ws, epoch)) return refreshThreads() }).catch(() => {})
    }
    throw e
  } finally {
    pendingTurnOps--
  }
}
/** 运行中补充一句话。回合已经结束（或回合号对不上）时，改为正常发起新回合，输入不丢失。 */
export async function steer(text: string, images?: string[]) {
  const { workspaceId: ws, threadId: t, turnId } = state; if (!ws || !t || !turnId) return send(text, undefined, images)
  const epoch = workspaceEpoch, sel = threadSelection
  turnEpoch++
  pendingTurnOps++
  const imgs = images?.length ? images : undefined
  const content: any[] = [...(text ? [{ type: "text", text }] : []), ...(imgs ?? []).map((url) => ({ type: "image", url }))]
  const local: Item = { id: "local-" + Date.now() + "-" + crypto.randomUUID().slice(0, 6), type: "userMessage", optimistic: true, steer: true, content }
  set({ items: [...state.items, local], notice: undefined })
  try { await api.steer(ws, t, { text, turnId, clientRequestId: crypto.randomUUID(), ...(imgs ? { images: imgs } : {}) }) }
  catch (e: any) {
    const stillFocused = sameWorkspace(ws, epoch) && threadSelection === sel && state.threadId === t
    if (stillFocused) set({ items: state.items.filter((i) => i.id !== local.id) })
    if (stillFocused && (e?.code === "no_active_turn" || e?.code === "turn_mismatch")) return send(text, undefined, imgs)
    if (stillFocused) fail(e)
    throw e
  } finally {
    pendingTurnOps--
  }
}
const drainingThreads = new Set<string>()
function setThreadQueue(threadId: string, list: QueuedPrompt[]) {
  const next = { ...state.queued }
  if (list.length) next[threadId] = list
  else delete next[threadId]
  setNow({ queued: next })
}
function prependQueued(threadId: string, item: QueuedPrompt) {
  const cur = state.queued[threadId] ?? []
  setThreadQueue(threadId, [item, ...cur.filter((x) => x.id !== item.id)])
}
/** 繁忙时将消息加入当前研究的待发队列；若此刻已空闲则直接发送。 */
export async function enqueueTurn(text: string, mode: TurnMode = state.planMode ? "plan" : "default", images?: string[]) {
  const { workspaceId: ws, threadId: t, turnId } = state
  if (!ws) return
  const imgs = images?.length ? images : undefined
  if (!t || (!turnId && !state.runningIds.includes(t))) return send(text, mode, imgs)
  const item: QueuedPrompt = { id: "q-" + crypto.randomUUID().slice(0, 8), text, mode, ...(imgs ? { images: imgs } : {}) }
  setThreadQueue(t, [...(state.queued[t] ?? []), item])
}
export function removeQueued(threadId: string, id: string) {
  const cur = state.queued[threadId]
  if (!cur?.length) return
  setThreadQueue(threadId, cur.filter((x) => x.id !== id))
}
export function editQueued(threadId: string, id: string): { text: string; images?: string[] } | undefined {
  const cur = state.queued[threadId]
  const target = cur?.find((x) => x.id === id)
  if (!cur || !target) return undefined
  setThreadQueue(threadId, cur.filter((x) => x.id !== id))
  return { text: target.text, ...(target.images?.length ? { images: target.images } : {}) }
}
export async function steerQueuedNow(threadId: string, id: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch
  const cur = state.queued[threadId]
  const target = cur?.find((x) => x.id === id)
  if (!ws || !cur || !target || state.threadId !== threadId) return
  if (state.pending.some((p) => p.threadId === threadId)) return
  setThreadQueue(threadId, cur.filter((x) => x.id !== id))
  try {
    if (state.turnId) await steer(target.text, target.images)
    else await send(target.text, target.mode, target.images)
  } catch {
    if (sameWorkspace(ws, epoch)) prependQueued(threadId, target)
  }
}
export async function sendNextQueuedNow(threadId: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch
  if (!ws || state.threadId !== threadId || state.turnId || state.runningIds.includes(threadId) || drainingThreads.has(threadId)) return
  if (state.pending.some((p) => p.threadId === threadId)) return
  const cur = state.queued[threadId]
  if (!cur?.length) return
  const [first, ...rest] = cur
  drainingThreads.add(threadId)
  setThreadQueue(threadId, rest)
  try { await send(first!.text, first!.mode, first!.images) }
  catch { if (sameWorkspace(ws, epoch)) prependQueued(threadId, first!) }
  finally { drainingThreads.delete(threadId) }
}
async function drainQueuedAfterTurn(ws: string, epoch: number, threadId: string) {
  if (!sameWorkspace(ws, epoch) || drainingThreads.has(threadId)) return
  if (state.runningIds.includes(threadId) || (state.threadId === threadId && state.turnId)) return
  if (state.pending.some((p) => p.threadId === threadId)) return
  const cur = state.queued[threadId]
  if (!cur?.length) return
  const [first, ...rest] = cur
  drainingThreads.add(threadId)
  setThreadQueue(threadId, rest)
  try {
    if (state.threadId === threadId) {
      await send(first!.text, first!.mode, first!.images)
      return
    }
    markRunning(threadId, true)
    try {
      await api.startTurn(ws, threadId, first!.text, first!.mode, first!.images)
      void refreshThreads().catch(() => {})
    } catch (e) {
      markRunning(threadId, false)
      if (sameWorkspace(ws, epoch)) { prependQueued(threadId, first!); fail(e) }
      return
    }
  } catch {
    if (sameWorkspace(ws, epoch)) prependQueued(threadId, first!)
  } finally {
    drainingThreads.delete(threadId)
  }
}
export async function stop() { const { workspaceId: w, threadId: t, turnId } = state; if (w && t && turnId) await api.interrupt(w, t, turnId).catch(fail) }
/** 取消等待中的提问卡片：按所属回合向 Gateway 发起停止，清除待答状态且不写入回答或账本。 */
export async function cancelInteraction(i: Pick<Interaction, "threadId" | "turnId">) {
  const w = state.workspaceId, turnId = i.turnId || state.turnId
  if (!w || !i.threadId || !turnId) return
  try {
    await api.interrupt(w, i.threadId, turnId)
    if (!state.connected) void refreshState().catch(() => {})
  } catch (e) {
    fail(e)
    void refreshState().catch(() => {})
  }
}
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
  const w = state.workspaceId; if (!w || !files.length) return
  const epoch = workspaceEpoch
  set({ uploading: [...state.uploading, ...files.map((f) => f.name)] })
  for (const f of files) {
    if (!sameWorkspace(w, epoch)) return
    try {
      await api.upload(w, f)
      if (sameWorkspace(w, epoch)) await refreshFiles()
    } catch (e) {
      if (sameWorkspace(w, epoch)) fail(e)
    }
    if (!sameWorkspace(w, epoch)) return
    const i = state.uploading.indexOf(f.name)
    if (i >= 0) set({ uploading: state.uploading.filter((_, n) => n !== i) })
  }
}
export async function removeInput(name: string) {
  const w = state.workspaceId; if (!w) return
  const epoch = workspaceEpoch
  try {
    await api.removeInput(w, name)
    if (sameWorkspace(w, epoch)) await refreshFiles()
  } catch (e) { if (sameWorkspace(w, epoch)) fail(e) }
}
/** 用上一条用户消息再发一次，用于回合失败后的重试。 */
export function retryLast() {
  const last = state.items.findLast((i) => i.type === "userMessage")
  const content: any[] = Array.isArray(last?.content) ? last.content : []
  const text = content.map((c: any) => c?.text ?? "").join("")
  const images = content
    .map((c: any) => (c?.type === "image" && typeof c.url === "string" ? c.url : c?.type === "input_image" ? (typeof c.image_url === "string" ? c.image_url : c.image_url?.url) : undefined))
    .filter(isSafeImageDataUrl)
  if (text || images.length) void send(text, undefined, images).catch(() => {})
}
export const setDraft = (draft?: string) => set({ draft })
export function focusStep(id: string) { set({ focusStep: { id, seq: (state.focusStep?.seq ?? 0) + 1 } }) }
export function clearFocusStep(seq: number) { if (state.focusStep?.seq === seq) set({ focusStep: undefined }) }
export const setPlanMode = (planMode: boolean) => setNow({ planMode })
export const setPendingThreadProfile = (pendingThreadProfile: ThreadProfile) => setNow({ pendingThreadProfile })
/** 按已确认的方案执行：切回执行模式发起下一回合。 */
export async function executePlan() { set({ planMode: false }); await send("按这个方案执行。", "default").catch(() => {}) }
/**
 * 从某条用户消息处换个设定重做：分叉到这条消息之前的那一回合（第一条消息则开一个全新研究），
 * 打开新研究并把原问题放进输入框以便修改。
 */
let forkingTurn = false
export async function forkAt(turnId: string, text: string) {
  if (forkingTurn) return
  const { workspaceId: ws, threadId: t } = state; if (!ws || !t) return
  const epoch = workspaceEpoch
  const turnIds = [...new Set(state.items.map((i) => i.turnId).filter(Boolean))] as string[]
  const prev = turnIds[turnIds.indexOf(turnId) - 1]
  forkingTurn = true
  try {
    if (!prev) { newThread(); set({ draft: text }); return }
    const { id } = await api.fork(ws, t, prev)
    if (!sameWorkspace(ws, epoch)) return
    await refreshThreads(); await openThread(id)
    if (sameWorkspace(ws, epoch) && state.threadId === id) set({ draft: text })
  } catch (e) { if (sameWorkspace(ws, epoch)) fail(e) }
  finally { forkingTurn = false }
}
export const openCanvas = (canvasTab: CanvasTab, preview?: PreviewTarget) => setNow(isWide() ? { panelOpen: true, canvasTab, preview } : { drawerOpen: true, canvasTab, preview })
export const setCanvasTab = (canvasTab: CanvasTab) => setNow({ canvasTab, preview: undefined })
export const toggleCompare = (id: string) => setNow({ compare: state.compare.includes(id) ? state.compare.filter((x) => x !== id) : [...state.compare, id] })
export const compareOnly = (id: string) => { set({ compare: [id] }); openCanvas("results") }
export const showResults = (preview?: PreviewTarget) => openCanvas(preview ? "files" : "delivery", preview)
/** 每次打开都回到列表：上次的预览（可能来自另一种宽度）不应突然出现。 */
export const togglePanel = () => {
  if (isWide()) {
    const next = !state.panelOpen
    setNow({ panelOpen: next, preview: undefined, ...(next && !state.threadId && state.files.inputs.length ? { canvasTab: "data" as const } : {}) })
  } else {
    const next = !state.drawerOpen
    setNow({ drawerOpen: next, preview: undefined, ...(next && !state.threadId && state.files.inputs.length ? { canvasTab: "data" as const } : {}) })
  }
}
export const closePanel = () => setNow({ panelOpen: false, drawerOpen: false })
export const setPreview = (preview?: PreviewTarget) => set({ preview })
export const dismissNotice = () => set({ notice: undefined })
export async function boot() {
  const request = ++bootRequest, epoch = ++workspaceEpoch
  setNow({ booted: false, bootError: undefined, usage: emptyUsage(state.usage.epoch + 1) })
  try {
    const [health, workspaces] = await Promise.all([api.health(), api.workspaces()])
    if (request !== bootRequest || epoch !== workspaceEpoch || state.readOnlyDemo) return
    set({ health: { ...health, turnLimits: parseTurnLimits(health.turnLimits) }, workspaces, booted: true, bootError: undefined })
    void syncModelDisplayName()
    if (workspaces[0]) await openWorkspace(workspaces[0].id); else await createWorkspace("默认项目")
  } catch (e) {
    if (request === bootRequest && epoch === workspaceEpoch && !state.readOnlyDemo) {
      const msg = e instanceof Error ? e.message : String(e)
      setNow({ booted: true, bootError: msg || "连接本地服务失败" })
    }
  }
}

async function syncModelDisplayName() {
  const h = state.health
  if (state.readOnlyDemo || !h?.modelConfigured || h.modelName) return
  const request = ++modelNameRequest, model = h.model
  try {
    const r = await api.models()
    if (request !== modelNameRequest || state.readOnlyDemo || state.health?.model !== model || state.health?.modelName) return
    const hit = r.ok ? r.models?.find((m) => m.id === model) : undefined
    if (hit?.name && hit.name !== model) set({ health: { ...state.health, modelName: hit.name } })
  } catch { /* 拉取失败保持回退原始 ID */ }
}

export const openSettings = () => set({ settingsOpen: true })
export const closeSettings = () => set({ settingsOpen: false })
export async function refreshHealth() {
  try {
    const health = await api.health()
    const clearKeyNotice = health.modelConfigured && state.notice?.message.includes("密钥")
    set({ health: { ...health, turnLimits: parseTurnLimits(health.turnLimits) }, ...(clearKeyNotice ? { notice: undefined } : {}) })
    void syncModelDisplayName()
  } catch (e) { fail(e) }
}

export async function renameWorkspace(id: string, name: string) {
  const w = await api.renameWorkspace(id, name)
  set({ workspaces: state.workspaces.map((x) => (x.id === id ? w : x)) })
}
export async function deleteWorkspace(id: string) {
  await api.deleteWorkspace(id)
  composerDrafts.delete(composerDraftKey(id))
  const wsThreads = [
    ...(state.threadsByWorkspace[id] ?? []),
    ...(state.workspaceId === id ? state.threads : []),
    ...(state.workspaceId === id ? state.archived : []),
  ]
  for (const t of wsThreads) {
    composerDrafts.delete(t.id)
    drainingThreads.delete(t.id)
  }
  if (state.workspaceId === id && state.threadId) {
    composerDrafts.delete(state.threadId)
    drainingThreads.delete(state.threadId)
  }
  const readPrefix = `${id}:`
  for (const key of [...readConfirmPrompted]) {
    if (key.startsWith(readPrefix)) readConfirmPrompted.delete(key)
  }
  const { [id]: _gone, ...threadsByWorkspace } = state.threadsByWorkspace
  const rest = state.workspaces.filter((x) => x.id !== id)
  set({ workspaces: rest, threadsByWorkspace })
  if (state.workspaceId === id) {
    if (rest[0]) await openWorkspace(rest[0].id)
    else leaveWorkspace()
  }
}
export async function renameThread(id: string, name: string) {
  const ws = state.workspaceId; if (!ws) return
  await api.renameThread(ws, id, name)
  await refreshThreads()
}
export async function archiveThread(id: string) {
  const ws = state.workspaceId; if (!ws) return
  try { await api.archiveThread(ws, id); composerDrafts.delete(id); drainingThreads.delete(id); setThreadQueue(id, []); if (state.threadId === id) newThread(); await refreshThreads(); await refreshArchived() } catch (e) { fail(e) }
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
