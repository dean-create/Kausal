// 外部 store：流式增量按帧合并后才通知 React，避免逐字重渲染。权威状态在 Gateway/Codex，这里只是投影。
import { useSyncExternalStore } from "react"
import type { DataQualityGateSummary, DynamicHarnessSnapshot, LedgerDecision, NoticeMeta, PendingValidator, ResearchWorkflowStage, SavedResult, SkillSummary, TurnMentionRef, TurnMode, ThreadPlan, Delivery, GatewayEvent, Health, Interaction, ThreadProfile, ThreadSummary, TurnTelemetry, WorkspaceFiles, WorkspaceInfo } from "../../../packages/contract/src"
import type { ResearchBranchRecord, ResearchBranchSource } from "../../../packages/contract/src"
import { api, isDemoReadOnly, setDemoReadOnly, type ThreadModelSwitchPayload } from "./api"
import type { DemoRecording } from "./demo-format"
import { getPrefs, setPrefs, type SettingsTab } from "./prefs"
import { collectArchivedThreadIds, filterActivePending, filterActiveThreadIds, maybeSendDesktopNotify, syncDocumentTitle, syncTitleForPending } from "./lib/turn-notify"
import { persistDesktopPanelOpen, pickWorkspaceThreadTarget, removeLastThreadForWorkspace, resolveBootTarget, saveLastThreadForWorkspace, saveLastWorkspaceId, shouldRestoreDesktopPanel } from "./lib/session-restore"
import { beginUsageRequest, emptyUsage, parseTurnLimits, parseTurnTelemetryEntry, receiveUsageEvent, receiveUsageState, type UsageProjection } from "./usage"

export type Item = { id: string; type: string; [k: string]: any }
export type State = {
  readOnlyDemo: boolean
  usage: UsageProjection
  health?: Health; workspaces: WorkspaceInfo[]; workspaceId?: string; threads: ThreadSummary[]; threadsByWorkspace: Record<string, ThreadSummary[]>; threadId?: string
  items: Item[]; turnId?: string; pending: Interaction[]; deliveries: Delivery[]; files: WorkspaceFiles
  /** 文件刷新开始即递增，供旧接口兼容。 */
  filesGeneration: number
  /** 仅在输入文件指纹（path|size|modifiedAt|read.status|read.sheet）变更或切换工作区时递增。 */
  inputsGeneration: number
  /** 仅在输出文件指纹变更或切换工作区时递增。 */
  outputsGeneration: number
  /** 只使报告列表GET过期，不代表报告已创建；epoch区分工作区A→B→A。 */
  reportLists: { epoch: number; byThread: Record<string, number> }
  /** 语义说明变化独立于原文件，不触发画像重算。 */
  dictionaryResources: Record<string, { generation: number; revision?: number; digest?: string }>
  dictionaryProposalGenerations: Record<string, number>
  archived: ThreadSummary[]; connected: boolean; settingsOpen: boolean; settingsFocusProviderId: string | null; commandPaletteOpen: boolean; projectPromptSeq: number; pendingMention?: { seq: number; path: string }; notice?: { level: "warning" | "error"; message: string; retrying?: boolean; retryable?: boolean; meta?: NoticeMeta; networkRestored?: boolean }; loadingThread: boolean; booted: boolean; bootError?: string
  /** 本工作区正在运行的线程，用于在研究列表里标出后台运行。 */
  /** 最终回答像估计结果、却没有交付的回合（交付闸门的标记）。 */
  undelivered: string[]
  plans: Record<string, ThreadPlan>
  /** 用户在提问卡片里做出的选择，原文记录；只存在本机浏览器里（Gateway 不另存一份）。 */
  decisions: Record<string, Decision[]>
  /** 用户置顶的研究 ID（按项目记录在本地浏览器）。 */
  pinnedThreads: Record<string, string[]>
  /** 用户置顶的项目 ID（记录在本地浏览器）。 */
  pinnedWorkspaces: string[]
  runningIds: string[]; uploading: string[]; draft?: string; sending: boolean
  /** panelOpen 是宽屏侧栏，drawerOpen 是窄屏抽屉：两者分开，窗口缩放时不会突然弹出抽屉。 */
  panelOpen: boolean; drawerOpen: boolean; matrixOpen: boolean; pendingRefereeDeliveryId?: string; preview?: PreviewTarget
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
  /** 输入框中通过 `/` 挂载的技能名胶囊（仅存当前会话内存）。 */
  composerSkills: string[]
  /** 技能目录变更递增序号（关闭设置页或 /learn 审批后触发 Composer 实时刷新 `/` 菜单）。 */
  skillsCatalogSeq: number
  /** 当前工作区缓存的技能目录（供 send/retryLast/editAndForkAt 解析行内 /技能 指令）。 */
  skillsCatalog: SkillSummary[]
  /** 正在压缩上下文的线程 ID 与最近一次压缩完成时间戳（用于轻量内联状态回执）。 */
  compactingThreadId?: string
  compactDoneAt?: number
  workflowStage?: ResearchWorkflowStage
  dataQualityGate: DataQualityGateSummary | null
  pendingValidators: PendingValidator[]
  dynamicHarness: DynamicHarnessSnapshot | null
  runningMonteCarloIds: string[]
  switchingModelThreadIds: string[]
  turnTelemetry: Record<string, TurnTelemetry>
  /** 首响前按 Esc 无损撤回的刚发送消息快照（一旦收到任何助手输出/工具/提问即清除）。 */
  pendingRecall?: PendingRecall
}
export type PendingRecall = {
  localItemId: string
  threadId?: string
  turnId?: string
  createdFresh: boolean
  prevProfile: ThreadProfile
  text: string
  images: ComposerImage[]
  skills: string[]
  hadPlanMode: boolean
}
export type ComposerImage = { id: string; name: string; dataUrl: string }
export type QueuedPrompt = { id: string; text: string; mode: TurnMode; images?: string[]; skills?: string[]; mentions?: TurnMentionRef[] }
export type CanvasTab = "branches" | "methods" | "verification" | "results" | "delivery" | "data" | "files" | "decisions" | "state"
export type DecisionOption = { label: string; description?: string }
export type Decision = {
  question: string
  answer: string
  at: number
  turnId?: string
  header?: string
  options?: DecisionOption[]
  isOther?: boolean
  declined?: boolean
  batchId?: string
}
const DECISIONS_KEY = "ks.decisions"
const PINNED_THREADS_KEY = "ks.pinnedThreads"
const PINNED_WORKSPACES_KEY = "ks.pinnedWorkspaces"
const loadDecisions = (): Record<string, Decision[]> => { try { return JSON.parse(localStorage.getItem(DECISIONS_KEY) ?? "{}") } catch { return {} } }
const saveDecisions = (d: Record<string, Decision[]>) => { try { localStorage.setItem(DECISIONS_KEY, JSON.stringify(d)) } catch { /* 无痕模式下不记忆 */ } }
const loadPinnedThreads = (): Record<string, string[]> => {
  try {
    const parsed = JSON.parse(localStorage.getItem(PINNED_THREADS_KEY) ?? "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string")
    }
    return out
  } catch { return {} }
}
const savePinnedThreads = (p: Record<string, string[]>) => { try { localStorage.setItem(PINNED_THREADS_KEY, JSON.stringify(p)) } catch { /* 无痕模式下不记忆 */ } }
const loadPinnedWorkspaces = (): string[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(PINNED_WORKSPACES_KEY) ?? "[]")
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []
  } catch { return [] }
}
const savePinnedWorkspaces = (ids: string[]) => { try { localStorage.setItem(PINNED_WORKSPACES_KEY, JSON.stringify(ids)) } catch { /* 无痕模式下不记忆 */ } }
export type PreviewTarget = { title: string; url: string; download: string; resources?: Record<string, string>; imageWidth?: number; previewScope?: "files" | "inputs" | "source"; workspaceId?: string }
const emptyState = (): State => ({ readOnlyDemo: false, usage: emptyUsage(), workspaces: [], threads: [], threadsByWorkspace: {}, items: [], pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration: 0, inputsGeneration: 0, outputsGeneration: 0, reportLists: { epoch: 0, byThread: {} }, dictionaryResources: {}, dictionaryProposalGenerations: {}, archived: [], connected: true, settingsOpen: false, settingsFocusProviderId: null, commandPaletteOpen: false, projectPromptSeq: 0, pendingMention: undefined, loadingThread: false, booted: false, bootError: undefined, undelivered: [], plans: {}, decisions: {}, pinnedThreads: {}, pinnedWorkspaces: [], runningIds: [], uploading: [], sending: false, panelOpen: false, drawerOpen: false, matrixOpen: false, canvasTab: "delivery", results: [], ledger: {}, compare: [], planMode: false, pendingThreadProfile: "free", stopped: [], queued: {}, composerImages: [], composerSkills: [], skillsCatalogSeq: 0, skillsCatalog: [], workflowStage: undefined, dataQualityGate: null, pendingValidators: [], dynamicHarness: null, runningMonteCarloIds: [], switchingModelThreadIds: [], turnTelemetry: {} })
let state: State = { ...emptyState(), decisions: isDemoReadOnly() ? {} : loadDecisions(), pinnedThreads: isDemoReadOnly() ? {} : loadPinnedThreads(), pinnedWorkspaces: isDemoReadOnly() ? [] : loadPinnedWorkspaces() }
const listeners = new Set<() => void>()
let frame = 0
/** 收到 resync 或重连后，增量可能不连续；本轮结束时按 Codex 的最终记录对账一次。 */
let reconcile = false
let workspaceEpoch = 0, bootRequest = 0, threadSelection = 0, threadReadSeq = 0, filesRequest = 0, inputsGen = 0, outputsGen = 0, researchNavigation = 0, modelNameRequest = 0, turnEpoch = 0, pendingTurnOps = 0, sendOpToken = 0
let sendInFlight = false
const inputsFingerprint = (inputs: WorkspaceFiles["inputs"]) =>
  inputs.map((f) => `${f.path}|${f.size}|${f.modifiedAt}|${f.read?.status ?? ""}|${f.read?.sheet ?? ""}`).sort().join("\n")
const outputsFingerprint = (outputs: WorkspaceFiles["outputs"]) =>
  outputs.map((f) => `${f.path}|${f.size}|${f.modifiedAt}`).sort().join("\n")
const completedTurns = new Set<string>()
const recalledLocalIds = new Set<string>()
const markLocalRecalled = (id: string) => {
  recalledLocalIds.add(id)
  if (recalledLocalIds.size > 32) {
    const first = recalledLocalIds.values().next().value
    if (first !== undefined) recalledLocalIds.delete(first)
  }
}
const recalledTurnIds = new Set<string>()
const markTurnRecalled = (turnId?: string) => {
  if (!turnId) return
  recalledTurnIds.add(turnId)
  if (recalledTurnIds.size > 32) {
    const first = recalledTurnIds.values().next().value
    if (first !== undefined) recalledTurnIds.delete(first)
  }
}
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
const setNow = (patch: Partial<State>) => { state = { ...state, ...patch }; if (frame) { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); else clearTimeout(frame as unknown as ReturnType<typeof setTimeout>); frame = 0 } flush() }
export const useStore = <T,>(sel: (s: State) => T) =>
  useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l) }, () => sel(state), () => sel(state))

const upsert = (item: Item) => {
  const i = state.items.findIndex((x) => x.id === item.id)
  if (i < 0) {
    const opt = item.type === "userMessage" ? state.items.findIndex((x) => x.optimistic) : -1
    if (opt >= 0) {
      const oldId = state.items[opt]!.id
      const items = state.items.slice()
      items[opt] = { ...item, steer: items[opt]!.steer }
      const nextRecall = state.pendingRecall?.localItemId === oldId
        ? { ...state.pendingRecall, localItemId: item.id, ...(item.turnId ? { turnId: item.turnId } : {}) }
        : state.pendingRecall
      return set({ items, pendingRecall: nextRecall })
    }
    return set({ items: [...state.items, item] })
  }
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
export const isCurrentInputsGeneration = (id: string, generation: number) => state.workspaceId === id && state.inputsGeneration === generation && !state.readOnlyDemo
export const isCurrentDictionaryGeneration = (id: string, name: string, files: number, dictionary: number) => isCurrentInputsGeneration(id, files) && (state.dictionaryResources[name]?.generation ?? 0) === dictionary
export const isCurrentDictionaryProposalsGeneration = (id: string, name: string, files: number, proposals: number) => isCurrentInputsGeneration(id, files) && (state.dictionaryProposalGenerations[name] ?? 0) === proposals
export const getCurrentDictionaryResource = (id: string, name: string, files: number): { generation: number; revision?: number; digest?: string } | undefined => isCurrentInputsGeneration(id, files) ? state.dictionaryResources[name] ?? { generation: 0 } : undefined
/** 连接gap中的说明事件可能丢失；只作废语义资源，不重算文件画像。 */
const invalidateDictionaries = () => {
  const names = new Set([...state.files.inputs.map(f => f.path), ...Object.keys(state.dictionaryResources), ...Object.keys(state.dictionaryProposalGenerations)])
  setNow({ dictionaryResources: Object.fromEntries([...names].map(name => [name, { generation: (state.dictionaryResources[name]?.generation ?? 0) + 1 }])), dictionaryProposalGenerations: Object.fromEntries([...names].map(name => [name, (state.dictionaryProposalGenerations[name] ?? 0) + 1])) })
}
let profilingPollTimer: ReturnType<typeof setTimeout> | undefined
const clearProfilingPoll = () => { if (profilingPollTimer) { clearTimeout(profilingPollTimer); profilingPollTimer = undefined } }
const syncProfilingPoll = (id: string, epoch: number, files: WorkspaceFiles) => {
  clearProfilingPoll()
  if (state.readOnlyDemo || !sameWorkspace(id, epoch)) return
  if (!files.inputs.some((f) => f.read?.status === "profiling")) return
  profilingPollTimer = setTimeout(() => {
    profilingPollTimer = undefined
    if (sameWorkspace(id, epoch)) void refreshFiles().catch(() => {})
  }, 1500)
}
export const refreshFiles = async () => {
  const id = state.workspaceId, epoch = workspaceEpoch
  if (!id) return
  const request = ++filesRequest
  setNow({ filesGeneration: request })
  const files = await api.files(id)
  if (sameWorkspace(id, epoch) && request === filesRequest) {
    const inputsChanged = inputsFingerprint(files.inputs) !== inputsFingerprint(state.files.inputs)
    const outputsChanged = outputsFingerprint(files.outputs) !== outputsFingerprint(state.files.outputs)
    set({
      files,
      ...(inputsChanged ? { inputsGeneration: ++inputsGen } : {}),
      ...(outputsChanged ? { outputsGeneration: ++outputsGen } : {}),
    })
    syncProfilingPoll(id, epoch, files)
  }
}
const recalledArchivedThreads = new Set<string>(), archivingThreads = new Set<string>()
const archivedIds = (extraArchived = state.archived) => collectArchivedThreadIds(extraArchived, recalledArchivedThreads, archivingThreads)
const threadArchived = (id?: string) => !!id && archivedIds().has(id)
const visiblePending = (list: Interaction[], extraArchived = state.archived) => filterActivePending(list, archivedIds(extraArchived))
const visibleRunning = (ids: string[], extraArchived = state.archived) => filterActiveThreadIds(ids, archivedIds(extraArchived))
const visibleThreadsList = (threads: ThreadSummary[]) => { const hidden = collectArchivedThreadIds([], recalledArchivedThreads, archivingThreads); return hidden.size ? threads.filter((t) => !hidden.has(t.id)) : threads }
const setWorkspaceThreads = (ws: string, threads: ThreadSummary[]) => {
  const visible = visibleThreadsList(threads)
  set({ threadsByWorkspace: { ...state.threadsByWorkspace, [ws]: visible }, ...(state.workspaceId === ws ? { threads: visible } : {}) })
}
export const refreshThreads = async () => { const id = state.workspaceId, epoch = workspaceEpoch; if (id) { const threads = await api.threads(id); if (sameWorkspace(id, epoch)) setWorkspaceThreads(id, threads) } }
type StateHealthProjection = Pick<Awaited<ReturnType<typeof api.state>>, "workflowStage" | "dataQualityGate" | "qualityGate" | "pendingValidators" | "dynamicHarness">
const workflowHealthPatch = (s: StateHealthProjection) => ({
  workflowStage: s.workflowStage,
  dataQualityGate: s.dataQualityGate ?? s.qualityGate ?? null,
  pendingValidators: s.pendingValidators ?? [],
  dynamicHarness: s.dynamicHarness ?? null,
})
const preserveRef = <T>(prev: T, next: T): T => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)
async function readState(id: string, threadId = state.threadId) {
  const epoch = workspaceEpoch, selection = threadSelection, request = beginUsageRequest(state.usage)
  set({ usage: request.state })
  const value = await api.state(id, threadId)
  if (!sameWorkspace(id, epoch) || selection !== threadSelection || state.threadId !== threadId || request.token.epoch !== state.usage.epoch) return undefined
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
  const nextPending = visiblePending(s.pending), prevPendingCount = state.pending.length
  const patch: Partial<State> = {
    pending: preserveRef(state.pending, nextPending),
    deliveries: preserveRef(state.deliveries, s.deliveries),
    undelivered: preserveRef(state.undelivered, nextUndelivered),
    plans: preserveRef(state.plans, nextPlans),
    results: s.results ? preserveRef(state.results, s.results) : state.results,
    ledger: s.ledger ? preserveRef(state.ledger, s.ledger) : state.ledger,
    workflowStage: nextHealth.workflowStage,
    dataQualityGate: preserveRef(state.dataQualityGate, nextHealth.dataQualityGate),
    pendingValidators: preserveRef(state.pendingValidators, nextHealth.pendingValidators),
    dynamicHarness: preserveRef(state.dynamicHarness, nextHealth.dynamicHarness),
  }
  if (canSyncTurn) {
    patch.runningIds = preserveRef(state.runningIds, visibleRunning(activeList.map((a) => a.threadId)))
    patch.turnId = activeTurn
    if (stuckTurnCleared && state.notice?.retrying) patch.notice = undefined
  }
  set(patch)
  syncTitleForPending("Kausal", prevPendingCount, nextPending.length)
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
export const fail = (e: unknown, opts?: { retryable?: boolean; meta?: NoticeMeta }) =>
  set({ notice: { level: "error", message: e instanceof Error ? e.message : String(e), retryable: opts?.retryable ?? opts?.meta?.retryable ?? false, ...(opts?.meta ? { meta: opts.meta } : {}) } })

const isWide = () => window.innerWidth >= 1024
const markRunning = (id: string, on: boolean) => {
  const has = state.runningIds.includes(id)
  if (on !== has) set({ runningIds: on ? [...state.runningIds, id] : state.runningIds.filter((x) => x !== id) })
}

function onEvent(e: GatewayEvent) {
  const mine = (t?: string) => !!t && t === state.threadId
  switch (e.type) {
    case "turn.started":
      if (recalledTurnIds.has(e.turnId) || threadArchived(e.threadId)) break
      turnEpoch++
      markRunning(e.threadId, true)
      if (mine(e.threadId)) set({ turnId: e.turnId, notice: undefined })
      if (visiblePending(state.pending).length === 0) syncDocumentTitle("Kausal", "idle"); break
    case "turn.completed": {
      const wasRecalled = recalledTurnIds.has(e.turnId), isArchived = threadArchived(e.threadId)
      turnEpoch++
      recordCompletedTurn(e.turnId)
      invalidateReportLists(e.threadId)
      markRunning(e.threadId, false)
      const wsAtDone = state.workspaceId, epochAtDone = workspaceEpoch
      let reconciled = false
      let reconcileDone: Promise<void> = Promise.resolve()
      if (mine(e.threadId)) {
        if (!wasRecalled && !isArchived) {
          if (typeof document !== "undefined" && document.hidden && visiblePending(state.pending).length === 0) syncDocumentTitle("Kausal", "completed")
          maybeSendDesktopNotify({ enabled: getPrefs().desktopNotify, archived: isArchived, title: "Kausal", body: e.error ? "当前研究已停止，请查看原因。" : "当前研究已完成。", tag: `turn-${e.threadId}`, workspaceId: wsAtDone, threadId: e.threadId })
        }
        // 回合正常结束时，之前“正在重试”的提示已经过时，一并清掉；已无损撤回的回合不再打“已停止”。
        if (!wasRecalled && e.status === "interrupted" && !state.stopped.includes(e.turnId)) set({ stopped: [...state.stopped, e.turnId] })
        set({
          turnId: undefined,
          pendingRecall: undefined,
          ...(e.error && !wasRecalled
            ? {
                notice: {
                  level: "error" as const,
                  message: e.error,
                  retryable: e.errorMeta ? e.errorMeta.retryable : true,
                  ...(e.errorMeta ? { meta: e.errorMeta } : {}),
                },
              }
            : state.notice?.retrying
              ? { notice: undefined }
              : {}),
        })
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
      if (e.turnId && recalledTurnIds.has(e.turnId)) break
      if (mine(e.threadId)) {
        if (e.item.type !== "userMessage" && state.pendingRecall) set({ pendingRecall: undefined })
        upsert({ ...e.item, turnId: e.turnId })
      }
      // 第一条用户消息落盘后线程才有标题，及时刷新，不用等回合结束。
      if (e.type === "item.completed" && e.item.type === "userMessage") void refreshThreads().catch(() => {})
      break
    case "item.delta":
      if (e.turnId && recalledTurnIds.has(e.turnId)) break
      if (mine(e.threadId) && (state.notice?.retrying || state.pendingRecall)) {
        set({ ...(state.notice?.retrying ? { notice: undefined } : {}), ...(state.pendingRecall ? { pendingRecall: undefined } : {}) })
      }
      if (mine(e.threadId)) appendDelta(e.itemId, e.kind === "text" ? "text" : e.kind === "reasoning" ? "liveReasoning" : e.kind === "plan" ? "planText" : "aggregatedOutput", e.delta, e.turnId); break
    case "decision.recorded": { const cur = state.ledger[e.threadId] ?? []; set({ ledger: { ...state.ledger, [e.threadId]: [...cur.filter((x) => x.id !== e.decision.id), e.decision].sort((a, b) => a.at - b.at) } }); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break }
    case "result.saved": set({ results: [...state.results.filter((r) => !(r.threadId === e.result.threadId && r.path === e.result.path)), e.result] }); break
    case "plan.updated": set({ plans: { ...state.plans, [e.threadId]: { threadId: e.threadId, turnId: e.turnId, explanation: e.explanation, plan: e.plan } } }); break
    case "delivery.missing": if (!state.undelivered.includes(e.turnId)) set({ undelivered: [...state.undelivered, e.turnId] }); break
    case "interaction.requested":
      if (threadArchived(e.interaction.threadId)) break
      set({ pending: state.pending.some((p) => p.id === e.interaction.id) ? state.pending : [...state.pending, e.interaction], ...(mine(e.interaction.threadId) && state.pendingRecall ? { pendingRecall: undefined } : {}) })
      syncDocumentTitle("Kausal", "waiting_input")
      maybeSendDesktopNotify({ enabled: getPrefs().desktopNotify, title: "Kausal", body: "有待确认事项，返回窗口即可继续。", tag: `wait-${e.interaction.id}`, workspaceId: state.workspaceId, threadId: e.interaction.threadId })
      break
    case "interaction.resolved": {
      const nextPending = visiblePending(state.pending.filter((p) => p.id !== e.interactionId))
      set({ pending: nextPending })
      if (nextPending.length === 0) syncDocumentTitle("Kausal", "idle")
      break
    }
    case "delivery.created":
      set({ deliveries: [e.delivery, ...state.deliveries] })
      void refreshFiles().catch(() => {}); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break
    case "notice":
      if (!e.threadId || mine(e.threadId)) {
        set({
          notice: {
            level: e.level,
            message: e.message,
            retrying: !!e.willRetry,
            retryable: e.meta ? (!e.willRetry && e.meta.retryable) : (e.level === "error" && !e.willRetry),
            ...(e.meta ? { meta: e.meta } : {}),
          },
        })
      }
      break
    case "dictionary.proposed": setNow({ dictionaryProposalGenerations: { ...state.dictionaryProposalGenerations, [e.inputName]: (state.dictionaryProposalGenerations[e.inputName] ?? 0) + 1 } }); break
    case "dictionary.changed": setNow({ dictionaryResources: { ...state.dictionaryResources, [e.inputName]: { generation: (state.dictionaryResources[e.inputName]?.generation ?? 0) + 1, revision: e.revision, digest: e.digest } } }); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break
    case "files.changed": void refreshFiles().catch(() => {}); if (!state.readOnlyDemo) void refreshState().catch(() => {}); break
    case "thread.usage": break // 旧录像与原通知不构成实际消费证据。
    case "thread.usage.snapshot": if (!state.readOnlyDemo) set({ usage: receiveUsageEvent(state.usage, e.snapshot) }); break
    case "resync":
      invalidateDictionaries()
      invalidateReportLists()
      set({ usage: emptyUsage(state.usage.epoch + 1) })
      reconcile = true; if (state.threadId) void openThread(state.threadId, { quiet: true }); if (state.files.inputs.some((f) => f.read?.status === "profiling")) void refreshFiles().catch(() => {}); void refreshThreads().catch(() => {}); void refreshState().catch(() => {}); break
  }
}

/** 演示只复用事件投影；没有真实工作区、连接或持久研究状态。 */
export function beginDemo(recording: DemoRecording) {
  workspaceEpoch++; bootRequest++; threadSelection++; threadReadSeq++; turnEpoch++; clearProfilingPoll(); completedTurns.clear(); stopEvents(); reconcile = false; syncDocumentTitle("Kausal", "idle"); setDemoReadOnly(true)
  setNow({ ...emptyState(), usage: emptyUsage(state.usage.epoch + 1), readOnlyDemo: true, booted: true, threadId: recording.meta.thread })
}
export function emitDemoEvent(event: GatewayEvent) { if (state.readOnlyDemo) onEvent(event) }
export function resetDemo() { if (state.readOnlyDemo) { workspaceEpoch++; bootRequest++; threadSelection++; threadReadSeq++; turnEpoch++; clearProfilingPoll(); completedTurns.clear(); stopEvents(); reconcile = false; syncDocumentTitle("Kausal", "idle"); setNow({ ...emptyState(), usage: emptyUsage(state.usage.epoch + 1) }); setDemoReadOnly(false) } }

let closeEvents = () => {}
const stopEvents = () => { const prev = closeEvents; closeEvents = () => {}; prev() }
function enterWorkspace(id: string) {
  const epoch = ++workspaceEpoch, selection = ++threadSelection
  threadReadSeq++; turnEpoch++; composerImagesEpoch++; researchNavigation++; clearProfilingPoll(); completedTurns.clear(); recalledTurnIds.clear(); recalledLocalIds.clear(); reconcile = false
  const filesGeneration = ++filesRequest, inputsGeneration = ++inputsGen, outputsGeneration = ++outputsGen
  stopEvents()
  let connectedOnce = false, hadDisconnect = false, reconciledOnOpen = false, fallbackAttempt = 0
  const FALLBACK_BACKOFF_MS = [1500, 3000, 6000, 15000, 30000] as const
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined
  const clearFallback = () => { if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = undefined }; fallbackAttempt = 0 }
  const scheduleFallback = () => {
    if (fallbackTimer) return
    const base = FALLBACK_BACKOFF_MS[Math.min(fallbackAttempt, FALLBACK_BACKOFF_MS.length - 1)]!
    fallbackAttempt++
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined
      if (!sameWorkspace(id, epoch) || state.connected) return
      void refreshState().catch(() => {}).finally(() => { if (sameWorkspace(id, epoch) && !state.connected) scheduleFallback() })
    }, Math.round(base * (0.8 + Math.random() * 0.4)))
  }
  drainingThreads.clear(); sendInFlight = false; sendOpToken++; syncDocumentTitle("Kausal", "idle")
  set({ workspaceId: id, connected: true, uploading: [], sending: false, notice: undefined, usage: emptyUsage(state.usage.epoch + 1), threadId: undefined, pendingThreadProfile: "free", items: [], turnId: undefined, pendingRecall: undefined, pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration, inputsGeneration, outputsGeneration, reportLists: { epoch, byThread: {} }, dictionaryResources: {}, dictionaryProposalGenerations: {}, threads: [], archived: [], undelivered: [], plans: {}, runningIds: [], queued: {}, composerImages: [], composerSkills: [], focusStep: undefined, pendingRefereeDeliveryId: undefined, compactingThreadId: undefined, compactDoneAt: undefined, stopped: [], matrixOpen: false, preview: undefined, results: [], ledger: {}, compare: [], workflowStage: undefined, dataQualityGate: null, pendingValidators: [], dynamicHarness: null, runningMonteCarloIds: [], switchingModelThreadIds: [], turnTelemetry: {} })
  const reconcileOnReconnect = () => {
    invalidateDictionaries(); invalidateReportLists(); set({ usage: emptyUsage(state.usage.epoch + 1) }); reconcile = true
    void refreshThreads().catch(() => {}); void refreshState({ reconcileThread: true }).catch(() => {})
  }
  const unsub = api.events(id, (event) => { if (sameWorkspace(id, epoch)) onEvent(event) }, (connected) => {
    if (!sameWorkspace(id, epoch)) return
    if (connected) {
      clearFallback(); reconciledOnOpen = false
      if ((connectedOnce || hadDisconnect) && !state.connected) { reconciledOnOpen = true; reconcileOnReconnect() }
      connectedOnce = true
    } else { hadDisconnect = true; scheduleFallback() }
    set({ connected })
  }, () => {
    if (!sameWorkspace(id, epoch)) return
    if (reconciledOnOpen) { reconciledOnOpen = false; return }
    reconcileOnReconnect()
  })
  if (!sameWorkspace(id, epoch)) { clearFallback(); unsub(); return { epoch, selection, filesGeneration } }
  closeEvents = () => { clearFallback(); unsub() }
  return { epoch, selection, filesGeneration }
}
function leaveWorkspace() {
  workspaceEpoch++; threadSelection++; threadReadSeq++; filesRequest++; inputsGen++; outputsGen++; researchNavigation++; composerImagesEpoch++; turnEpoch++
  clearProfilingPoll(); completedTurns.clear(); recalledTurnIds.clear(); recalledLocalIds.clear(); saveLastWorkspaceId(null); stopEvents(); reconcile = false; drainingThreads.clear()
  sendInFlight = false; sendOpToken++; syncDocumentTitle("Kausal", "idle")
  set({ workspaceId: undefined, connected: true, uploading: [], sending: false, threadId: undefined, pendingThreadProfile: "free", items: [], turnId: undefined, pendingRecall: undefined, pending: [], deliveries: [], files: { inputs: [], outputs: [] }, filesGeneration: filesRequest, inputsGeneration: inputsGen, outputsGeneration: outputsGen, reportLists: { epoch: workspaceEpoch, byThread: {} }, dictionaryResources: {}, dictionaryProposalGenerations: {}, threads: [], archived: [], undelivered: [], plans: {}, runningIds: [], queued: {}, composerImages: [], composerSkills: [], focusStep: undefined, pendingRefereeDeliveryId: undefined, compactingThreadId: undefined, compactDoneAt: undefined, stopped: [], preview: undefined, results: [], ledger: {}, compare: [], notice: undefined, panelOpen: false, drawerOpen: false, matrixOpen: false, usage: emptyUsage(state.usage.epoch + 1), workflowStage: undefined, dataQualityGate: null, pendingValidators: [], dynamicHarness: null, runningMonteCarloIds: [], switchingModelThreadIds: [], turnTelemetry: {} })
}
type ThreadTurns = Awaited<ReturnType<typeof api.readThread>>["turns"]
type BackendState = Awaited<ReturnType<typeof api.state>>
function threadProjection(id: string, turns: ThreadTurns, backend: BackendState, prevTelemetry?: Record<string, TurnTelemetry>) {
  // 回合内第一条之后出现的用户消息，就是运行中补充的；保留全部原始item字段。
  const items = turns.flatMap(turn => turn.items.map((item: Item, n) => ({ ...item, turnId: turn.id, ...(item.type === "userMessage" && n > 0 ? { steer: true } : {}) })))
  const nextTelemetry: Record<string, TurnTelemetry> = {}
  for (const turn of turns) {
    const valid = parseTurnTelemetryEntry(turn.telemetry)
    if (valid) nextTelemetry[turn.id] = valid
    else if (turn.telemetry === undefined && prevTelemetry?.[turn.id]) nextTelemetry[turn.id] = prevTelemetry[turn.id]!
  }
  const nextPending = visiblePending(backend.pending)
  return { stopped: [...new Set([...state.stopped, ...turns.filter(turn => turn.status === "interrupted").map(turn => turn.id)])], items,
    turnTelemetry: preserveRef(state.turnTelemetry, nextTelemetry),
    turnId: backend.active.find(active => active.threadId === id)?.turnId, pending: nextPending, runningIds: visibleRunning(backend.active.map(active => active.threadId)), loadingThread: false }
}
/** 在新研究首页取消已选项目（回到“选择项目”态，保留首页未发送草稿与附图）。 */
export function clearSelectedWorkspace() {
  const ws = state.workspaceId
  if (!ws || state.readOnlyDemo) return
  const pendingImages = !state.threadId ? [...state.composerImages] : []
  if (!state.threadId) {
    const fromKey = composerDraftKey(ws, undefined)
    const draft = getComposerDraft(fromKey)
    if (draft) {
      saveComposerDraft(composerDraftKey(undefined, undefined), draft)
      clearComposerDraft(fromKey)
    }
  }
  leaveWorkspace()
  if (pendingImages.length) setNow({ composerImages: pendingImages })
}
export async function openWorkspace(id: string, options: { threadId?: string; freshThread?: boolean } = {}): Promise<boolean> {
  const pendingImages = options.freshThread && !state.workspaceId ? [...state.composerImages] : []
  const pendingSkills = options.freshThread && !state.workspaceId ? [...state.composerSkills] : []
  if (options.freshThread && !state.workspaceId) migrateUnboundDraft(id)
  const { epoch, selection, filesGeneration } = enterWorkspace(id)
  if ((pendingImages.length || pendingSkills.length) && sameWorkspace(id, epoch)) {
    setNow({
      ...(pendingImages.length ? { composerImages: pendingImages } : {}),
      ...(pendingSkills.length ? { composerSkills: pendingSkills } : {}),
    })
  }
  saveLastWorkspaceId(id)
  try {
    const [files, threads] = await Promise.all([api.files(id), api.threads(id)])
    if (!sameWorkspace(id, epoch)) return false
    const visibleThreads = visibleThreadsList(threads)
    const target = threadSelection === selection && !options.freshThread ? pickWorkspaceThreadTarget(id, visibleThreads, options.threadId) : undefined
    if (target) {
      set({ ...(filesGeneration === filesRequest ? { files } : {}), threads: visibleThreads, threadsByWorkspace: { ...state.threadsByWorkspace, [id]: visibleThreads } }); void refreshArchived()
      if (filesGeneration === filesRequest) syncProfilingPoll(id, epoch, files)
      await openThread(target)
    } else {
      const s = await readState(id)
      if (!sameWorkspace(id, epoch)) return false
      const nextPending = s ? visiblePending(s.pending) : undefined
      set({ ...(filesGeneration === filesRequest ? { files } : {}), threads: visibleThreads, threadsByWorkspace: { ...state.threadsByWorkspace, [id]: visibleThreads }, ...(s ? { pending: nextPending!, deliveries: s.deliveries, runningIds: visibleRunning((s.active ?? []).map((a) => a.threadId)), undelivered: (s.undelivered ?? []).map((u) => u.turnId), plans: Object.fromEntries((s.plans ?? []).map((p) => [p.threadId, p])), results: s.results ?? [], ledger: s.ledger ?? {}, ...workflowHealthPatch(s) } : {}) }); void refreshArchived()
      if (nextPending) syncTitleForPending("Kausal", 0, nextPending.length)
      if (filesGeneration === filesRequest) syncProfilingPoll(id, epoch, files)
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
  if (!opts.quiet) {
    if (!state.readOnlyDemo) saveLastThreadForWorkspace(ws, id)
    turnEpoch++; composerImagesEpoch++; sendInFlight = false; sendOpToken++; setNow({ threadId: id, pendingThreadProfile: "free", loadingThread: true, sending: false, items: [], turnId: undefined, pendingRecall: undefined, composerImages: [], composerSkills: [], focusStep: undefined, pendingRefereeDeliveryId: undefined, compactDoneAt: undefined, notice: undefined, preview: undefined, compare: [], workflowStage: undefined, dataQualityGate: null, pendingValidators: [], dynamicHarness: null, turnTelemetry: {} })
  }
  try {
    const [{ turns }, st] = await Promise.all([api.readThread(ws, id), readState(ws, id)])
    if (!sameWorkspace(ws, epoch) || state.threadId !== id || selection !== threadSelection || readSeq !== threadReadSeq || !st) return
    if (opts.quiet && (turnEpoch !== tEpoch || pendingTurnOps > 0)) return
    const proj = threadProjection(id, turns, st, opts.quiet ? state.turnTelemetry : undefined)
    const prevPendingCount = state.pending.length
    set({
      ...proj,
      deliveries: preserveRef(state.deliveries, st.deliveries),
      undelivered: (st.undelivered ?? []).map((u) => u.turnId),
      plans: Object.fromEntries((st.plans ?? []).map((p) => [p.threadId, p])),
      results: st.results ?? [],
      ledger: st.ledger ?? {},
      ...workflowHealthPatch(st),
    })
    syncTitleForPending("Kausal", prevPendingCount, proj.pending.length)
  } catch (e) { if (sameWorkspace(ws, epoch) && selection === threadSelection && readSeq === threadReadSeq) { set({ loadingThread: false }); if (!opts.quiet) fail(e) } }
}
export const newThread = (profile: ThreadProfile = "free") => { threadSelection++; threadReadSeq++; turnEpoch++; composerImagesEpoch++; sendInFlight = false; sendOpToken++; setNow({ threadId: undefined, sending: false, items: [], turnId: undefined, pendingRecall: undefined, composerImages: [], composerSkills: [], focusStep: undefined, pendingRefereeDeliveryId: undefined, compactDoneAt: undefined, notice: undefined, preview: undefined, compare: [], pendingThreadProfile: profile, workflowStage: undefined, dataQualityGate: null, pendingValidators: [], dynamicHarness: null, turnTelemetry: {} }) }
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
  syncTitleForPending("Kausal", 0, projection.pending.length)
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
function migrateUnboundDraft(targetWorkspaceId: string) {
  const unboundKey = composerDraftKey(undefined, undefined)
  const pendingDraft = getComposerDraft(unboundKey)
  if (pendingDraft) {
    saveComposerDraft(composerDraftKey(targetWorkspaceId, undefined), pendingDraft)
    clearComposerDraft(unboundKey)
  }
}
export function stemProjectName(fileName: string, fallback = "新研究"): string {
  const base = fileName.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "").trim()
  return (base || fallback).slice(0, 60)
}
let autoCreateWsPromise: Promise<string | undefined> | null = null
/** 零项目冷启动时自动创建首个项目并复用单飞锁，避免并发拖入多个文件建出多个空项目；已有项目但未选中时仍走下拉提示。 */
export async function ensureZeroStateWorkspace(preferredName: string): Promise<string | undefined> {
  if (!state.booted) return undefined
  if (state.workspaceId) return state.workspaceId
  if (state.workspaces.length > 0) {
    requestProjectSelection()
    return undefined
  }
  if (!autoCreateWsPromise) {
    const cleanName = preferredName.trim().slice(0, 60) || "新研究"
    autoCreateWsPromise = createWorkspace(cleanName)
      .then(() => state.workspaceId)
      .catch((e) => { fail(e); return undefined })
      .finally(() => { autoCreateWsPromise = null })
  }
  return autoCreateWsPromise
}
export async function createWorkspace(name: string) {
  const pendingImages = !state.workspaceId ? [...state.composerImages] : []
  const pendingSkills = !state.workspaceId ? [...state.composerSkills] : []
  const w = await api.createWorkspace(name)
  migrateUnboundDraft(w.id)
  set({ workspaces: [w, ...state.workspaces], threadsByWorkspace: { ...state.threadsByWorkspace, [w.id]: [] } })
  await openWorkspace(w.id, { freshThread: true })
  if ((pendingImages.length || pendingSkills.length) && state.workspaceId === w.id) {
    setNow({
      ...(pendingImages.length ? { composerImages: pendingImages } : {}),
      ...(pendingSkills.length ? { composerSkills: pendingSkills } : {}),
    })
  }
}
async function enterLocalWorkspace(workspace: WorkspaceInfo, freshThread: boolean) {
  const pendingImages = !state.workspaceId ? [...state.composerImages] : []
  const pendingSkills = !state.workspaceId ? [...state.composerSkills] : []
  migrateUnboundDraft(workspace.id)
  if (!state.workspaces.some((w) => w.id === workspace.id)) {
    set({ workspaces: [workspace, ...state.workspaces], threadsByWorkspace: { ...state.threadsByWorkspace, [workspace.id]: [] } })
  }
  await openWorkspace(workspace.id, { freshThread })
  if ((pendingImages.length || pendingSkills.length) && state.workspaceId === workspace.id) {
    setNow({ ...(pendingImages.length ? { composerImages: pendingImages } : {}), ...(pendingSkills.length ? { composerSkills: pendingSkills } : {}) })
  }
}
export async function openLocalFolderAsWorkspace(dir: string, name?: string) {
  const res = await api.createWorkspaceFromLocalDir(dir, name)
  await enterLocalWorkspace(res.workspace, true)
  return res
}
export async function openLocalFileAsWorkspace(filePath: string, name?: string) {
  const res = await api.openLocalFileAsWorkspace(filePath, name)
  if (res?.workspace?.id) await enterLocalWorkspace(res.workspace, !res.reused)
  return res
}
export async function stageSourceFile(relPath: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch; if (!ws) return
  const res = await api.stageSourceFile(ws, relPath)
  if (sameWorkspace(ws, epoch)) await refreshFiles()
  return res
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
export function addComposerSkill(name: string) {
  const clean = name.trim()
  if (!clean || state.composerSkills.includes(clean)) return
  setNow({ composerSkills: [...state.composerSkills, clean] })
}
export function removeComposerSkill(name: string) {
  if (!state.composerSkills.includes(name)) return
  setNow({ composerSkills: state.composerSkills.filter((x) => x !== name) })
}
export function clearComposerSkills() {
  if (state.composerSkills.length) setNow({ composerSkills: [] })
}
export function bumpSkillsCatalog() {
  setNow({ skillsCatalogSeq: state.skillsCatalogSeq + 1 })
}
export function setCachedSkillsCatalog(skillsCatalog: SkillSummary[]) {
  set({ skillsCatalog })
}

const STORE_INLINE_SLASH_RE = /(?:^|[\s([{\u3000])\/([a-zA-Z0-9_-]+)(?=$|[\s)\]}，。！？、；：,.;:!?\u3000])/g
const STORE_INLINE_MENTION_RE = /(?:^|[\s([{\u3000])@(?:`([^`]+)`|([^\s@`]+))/g
const STORE_IMPORT_EXTS_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq|pdf|docx|txt|json)$/i

function extractInlineDirectivesFromText(
  text: string,
  skillsCatalog: readonly SkillSummary[],
  files: WorkspaceFiles,
  isManaged: boolean,
): { forcePlan: boolean; skills: string[]; mentions: TurnMentionRef[] } {
  const trimmed = text.trim()
  if (!trimmed) return { forcePlan: false, skills: [], mentions: [] }
  const forcePlan = !isManaged && /^\/plan(?:\s+[\s\S]+)$/i.test(trimmed)
  const enabledByLower = new Map<string, string>()
  for (const s of skillsCatalog) {
    if (s.effectiveEnabled && (!isManaged || s.managedCompatible !== false)) {
      enabledByLower.set(s.name.toLowerCase(), s.name)
    }
  }
  const skills: string[] = []
  const seenSkills = new Set<string>()
  STORE_INLINE_SLASH_RE.lastIndex = 0
  let sm: RegExpExecArray | null
  while ((sm = STORE_INLINE_SLASH_RE.exec(trimmed)) !== null) {
    const tokenLower = (sm[1] ?? "").toLowerCase()
    const resolved = tokenLower === "grill-me" || tokenLower === "learn" ? tokenLower : enabledByLower.get(tokenLower)
    if (resolved && !seenSkills.has(resolved)) {
      seenSkills.add(resolved)
      skills.push(resolved)
    }
  }
  const byKey = new Map<string, { path: string; kind: "file" | "dir"; scope: "inputs" | "source" }>()
  for (const f of files.inputs ?? []) {
    if (f.path && !byKey.has(`file:${f.path}`)) byKey.set(`file:${f.path}`, { path: f.path, kind: "file", scope: "inputs" })
  }
  for (const d of files.sourceDirs ?? []) {
    const clean = d.trim().replace(/\/+$/, "")
    if (clean && !byKey.has(`dir:${clean}`)) byKey.set(`dir:${clean}`, { path: clean, kind: "dir", scope: "source" })
  }
  for (const f of files.sourceFiles ?? []) {
    if (f.path && STORE_IMPORT_EXTS_RE.test(f.path) && !byKey.has(`file:${f.path}`)) {
      byKey.set(`file:${f.path}`, { path: f.path, kind: "file", scope: "source" })
    }
  }
  const mentions: TurnMentionRef[] = []
  const seenMentions = new Set<string>()
  if (byKey.size > 0) {
    STORE_INLINE_MENTION_RE.lastIndex = 0
    let mm: RegExpExecArray | null
    while ((mm = STORE_INLINE_MENTION_RE.exec(trimmed)) !== null) {
      const raw = (mm[1] ?? mm[2] ?? "").trim()
      if (!raw) continue
      const cleanDir = raw.replace(/\/+$/, "")
      const found = raw.endsWith("/") ? byKey.get(`dir:${cleanDir}`) : (byKey.get(`file:${raw}`) ?? byKey.get(`dir:${cleanDir}`))
      if (!found) continue
      const key = `${found.scope}:${found.kind}:${found.path}`
      if (seenMentions.has(key)) continue
      seenMentions.add(key)
      const baseName = found.path.split("/").pop() || found.path
      mentions.push({ name: baseName, path: found.path, kind: found.kind, scope: found.scope })
    }
  }
  return { forcePlan, skills, mentions }
}

function threadTitleFromPrompt(rawText: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return ""
  const stripped = trimmed.replace(/^(?:\/[a-zA-Z0-9_-]+(?:\s+|$))+/, "").trim()
  return stripped || trimmed
}
export async function compactCurrentThread() {
  const ws = state.workspaceId, tid = state.threadId, epoch = workspaceEpoch, sel = threadSelection
  if (!ws || !tid || state.readOnlyDemo || isDemoReadOnly()) return
  if (state.turnId) {
    setNow({ notice: { level: "warning", message: "当前研究正在运行，请等待本轮完成后再压缩上下文。" } })
    return
  }
  if (state.compactingThreadId === tid) return
  setNow({ compactingThreadId: tid })
  try {
    await api.compactThread(ws, tid)
    if (sameWorkspace(ws, epoch) && sel === threadSelection && state.threadId === tid) {
      await openThread(tid, { quiet: true })
    }
    if (sameWorkspace(ws, epoch) && sel === threadSelection && state.threadId === tid) {
      setNow({ ...(state.compactingThreadId === tid ? { compactingThreadId: undefined } : {}), compactDoneAt: Date.now() })
    } else if (sameWorkspace(ws, epoch) && state.compactingThreadId === tid) {
      setNow({ compactingThreadId: undefined })
    }
  } catch (e) {
    if (sameWorkspace(ws, epoch) && state.compactingThreadId === tid) setNow({ compactingThreadId: undefined })
    if (sameWorkspace(ws, epoch) && sel === threadSelection && state.threadId === tid) fail(e)
  }
}
export async function importSourceFileForMention(relPath: string) {
  const ws = state.workspaceId
  if (!ws || state.readOnlyDemo || isDemoReadOnly()) return
  const epoch = workspaceEpoch
  try {
    await api.stageSourceFile(ws, relPath)
    if (sameWorkspace(ws, epoch)) await refreshFiles()
  } catch (e) {
    if (sameWorkspace(ws, epoch)) fail(e)
  }
}
export async function send(
  text: string,
  mode: TurnMode = state.planMode ? "plan" : "default",
  images?: string[],
  opts?: { skills?: string[]; mentions?: TurnMentionRef[]; rawText?: string; pillSkills?: string[]; hadPlanMode?: boolean },
) {
  const ws = state.workspaceId; if (!ws || sendInFlight) return
  if (!state.readOnlyDemo && typeof navigator !== "undefined" && navigator.onLine === false && state.health?.provider !== "ollama") {
    const netMeta: NoticeMeta = {
      category: "network_unreachable",
      title: "当前网络已断开，无法连接云端模型",
      detail: "输入内容已保留。请检查网络连接，恢复联网后可直接发送，或切换至本地 Ollama 模型。",
      retryable: true,
    }
    const err = new Error(netMeta.title)
    fail(err, { retryable: true, meta: netMeta })
    throw err
  }
  const epoch = workspaceEpoch, sel = threadSelection, initialThreadId = state.threadId
  const mySendToken = ++sendOpToken
  sendInFlight = true
  setNow({ sending: true })
  turnEpoch++
  pendingTurnOps++
  const imgs = images?.length ? images : undefined
  const existingProfileForParse = initialThreadId ? state.threads.find((x) => x.id === initialThreadId)?.profile : state.pendingThreadProfile
  const isManagedForParse = existingProfileForParse === "managed"
  const explicitSkills = opts?.skills?.length ? [...new Set(opts.skills.map((s) => s.trim()).filter(Boolean))] : []
  const effectiveText = text.trim() || (explicitSkills.length ? explicitSkills.map((s) => `/${s}`).join(" ") : text)
  const parsedDirectives = extractInlineDirectivesFromText(effectiveText, state.skillsCatalog, state.files, isManagedForParse)
  const mergedSkills = [...new Set([...explicitSkills, ...parsedDirectives.skills])]
  const skills = mergedSkills.length ? mergedSkills : undefined
  const mergedMentionsMap = new Map<string, TurnMentionRef>()
  for (const m of [...(opts?.mentions ?? []), ...parsedDirectives.mentions]) {
    mergedMentionsMap.set(`${m.scope}:${m.kind}:${m.path}`, m)
  }
  const mentions = mergedMentionsMap.size ? [...mergedMentionsMap.values()] : undefined
  const requestedMode: TurnMode = parsedDirectives.forcePlan && !isManagedForParse ? "plan" : mode
  const content: any[] = [
    ...(skills ?? []).map((name) => ({ type: "skill", name, path: name })),
    ...(mentions ?? []).map((m) => ({ type: "mention", name: m.name, path: m.path })),
    ...(effectiveText ? [{ type: "text", text: effectiveText }] : []),
    ...(imgs ?? []).map((url) => ({ type: "image", url })),
  ]
  const local: Item = { id: "local-" + Date.now() + "-" + crypto.randomUUID().slice(0, 6), type: "userMessage", optimistic: true, content }
  const createdFresh = !initialThreadId
  const prevProfile = state.pendingThreadProfile
  const existingProfile = initialThreadId ? state.threads.find((x) => x.id === initialThreadId)?.profile : undefined
  const recallImages: ComposerImage[] = (imgs ?? []).map((dataUrl, idx) => ({ id: `recall-${Date.now()}-${idx}`, name: `image-${idx + 1}.png`, dataUrl }))
  const initialRecall: PendingRecall = {
    localItemId: local.id,
    threadId: initialThreadId,
    createdFresh,
    prevProfile,
    text: opts?.rawText !== undefined ? opts.rawText : text,
    images: recallImages,
    skills: opts?.pillSkills !== undefined ? opts.pillSkills : explicitSkills,
    hadPlanMode: Boolean(opts?.hadPlanMode),
  }
  let createdId: string | undefined
  try {
    // 先把自己的话显示出来，再等后端：新研究要先建线程（第一次还要拉起研究进程），慢的时候也不能让人干等着看不到自己发的内容。
    set({ items: [...state.items, local], notice: undefined, pendingRecall: initialRecall })
    let t = initialThreadId
    let resolvedProfile: ThreadProfile | undefined = existingProfile ?? (createdFresh ? prevProfile : undefined)
    if (!t) {
      const profile = prevProfile === "managed" ? "managed" : undefined
      const created = await api.createThread(ws, profile)
      t = created.id
      createdId = t
      resolvedProfile = created.profile ?? profile
      if (recalledLocalIds.has(local.id) || !sameWorkspace(ws, epoch) || threadSelection !== sel || state.threadId !== undefined) {
        recalledArchivedThreads.add(createdId)
        void api.archiveThread(ws, createdId).catch(() => {}).finally(() => {
          recalledArchivedThreads.delete(createdId!)
          if (sameWorkspace(ws, epoch)) void refreshThreads().catch(() => {})
        })
        return
      }
      const stubTitle = threadTitleFromPrompt(effectiveText)
      const stub: ThreadSummary = { id: t, title: stubTitle.slice(0, 60) || (imgs ? "图片分析" : "研究"), updatedAt: Date.now(), profile: resolvedProfile }
      const nextThreads = [stub, ...state.threads.filter((x) => x.id !== t)]
      if (!state.readOnlyDemo) saveLastThreadForWorkspace(ws, t)
      set({
        threadId: t,
        pendingThreadProfile: "free",
        threads: nextThreads,
        threadsByWorkspace: { ...state.threadsByWorkspace, [ws]: nextThreads },
        ...(state.pendingRecall?.localItemId === local.id ? { pendingRecall: { ...state.pendingRecall, threadId: t } } : {}),
      })
    }
    const isManagedThread = resolvedProfile === "managed"
    const effectiveMode: TurnMode = isManagedThread ? "default" : requestedMode
    const { turnId } = await api.startTurn(ws, t, effectiveText, effectiveMode, imgs, (skills || mentions) ? { skills, mentions } : undefined)
    turnEpoch++
    if (recalledLocalIds.has(local.id)) {
      markTurnRecalled(turnId)
      if (createdFresh && t) recalledArchivedThreads.add(t)
      void api.interrupt(ws, t, turnId).catch(() => {}).finally(() => {
        if (createdFresh && t) {
          void api.archiveThread(ws, t).catch(() => {}).finally(() => {
            recalledArchivedThreads.delete(t)
            if (sameWorkspace(ws, epoch)) void refreshThreads().catch(() => {})
          })
        }
      })
      return
    }
    const stillInWs = sameWorkspace(ws, epoch)
    const stillFocused = stillInWs && threadSelection === sel && state.threadId === t
    if (stillInWs) {
      if (!completedTurns.has(turnId)) markRunning(t, true)
      if (stillFocused && !completedTurns.has(turnId)) {
        const alreadyResponded = state.items.some((i) => i.turnId === turnId && i.type !== "userMessage")
          || state.pending.some((p) => p.threadId === t)
        const nextRecall = !alreadyResponded && state.pendingRecall && (state.pendingRecall.localItemId === local.id || state.pendingRecall.turnId === turnId)
          ? { ...state.pendingRecall, threadId: t, turnId }
          : undefined
        set({ turnId, pendingRecall: nextRecall })
      }
      void refreshThreads().catch(() => {})
    }
    const titleSeed = threadTitleFromPrompt(effectiveText)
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
      const patch: Partial<State> = {
        items: state.items.filter((i) => i.id !== local.id),
        ...(state.pendingRecall?.localItemId === local.id ? { pendingRecall: undefined } : {}),
      }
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
    if (sendOpToken === mySendToken) {
      sendInFlight = false
      set({ sending: false })
    }
  }
}
/** 将排队消息中的 plan/skills/mentions 保留进运行中补充文本（若尚未含对应词元），同时在回退新回合时原样透传。 */
function formatSteerTextWithDirectives(text: string, mode?: TurnMode, opts?: { skills?: string[]; mentions?: TurnMentionRef[] }): string {
  const prefixes: string[] = []
  if (mode === "plan" && !/^\/plan(?:\s|$)/i.test(text.trim())) prefixes.push("/plan")
  for (const s of opts?.skills ?? []) {
    const clean = s.trim()
    if (clean && !new RegExp(`(?:^|\\s)/${clean.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}(?:\\s|$)`, "i").test(text)) prefixes.push(`/${clean}`)
  }
  for (const m of opts?.mentions ?? []) {
    const p = m.kind === "dir" ? `${m.path.replace(/\/+$/, "")}/` : m.path
    const token = /\s/.test(p) ? `@\`${p}\`` : `@${p}`
    if (p && !text.includes(`@${p}`) && !text.includes(token)) prefixes.push(token)
  }
  return prefixes.length ? (text.trim() ? `${prefixes.join(" ")} ${text}` : prefixes.join(" ")) : text
}
/** 运行中补充一句话。回合已经结束（或回合号对不上）时，改为正常发起新回合，输入不丢失。 */
export async function steer(text: string, images?: string[], mode?: TurnMode, opts?: { skills?: string[]; mentions?: TurnMentionRef[] }) {
  const { workspaceId: ws, threadId: t, turnId } = state; if (!ws || !t || !turnId) return send(text, mode, images, opts)
  const epoch = workspaceEpoch, sel = threadSelection
  turnEpoch++
  pendingTurnOps++
  const imgs = images?.length ? images : undefined
  const steeredText = formatSteerTextWithDirectives(text, mode, opts)
  const content: any[] = [...(steeredText ? [{ type: "text", text: steeredText }] : []), ...(imgs ?? []).map((url) => ({ type: "image", url }))]
  const local: Item = { id: "local-" + Date.now() + "-" + crypto.randomUUID().slice(0, 6), type: "userMessage", optimistic: true, steer: true, content }
  set({ items: [...state.items, local], notice: undefined })
  try { await api.steer(ws, t, { text: steeredText, turnId, clientRequestId: crypto.randomUUID(), ...(imgs ? { images: imgs } : {}) }) }
  catch (e: any) {
    const stillFocused = sameWorkspace(ws, epoch) && threadSelection === sel && state.threadId === t
    if (stillFocused) set({ items: state.items.filter((i) => i.id !== local.id) })
    if (stillFocused && (e?.code === "no_active_turn" || e?.code === "turn_mismatch")) return send(text, mode, imgs, opts)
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
export async function enqueueTurn(
  text: string,
  mode: TurnMode = state.planMode ? "plan" : "default",
  images?: string[],
  opts?: { skills?: string[]; mentions?: TurnMentionRef[] },
) {
  const { workspaceId: ws, threadId: t, turnId } = state
  if (!ws) return
  const imgs = images?.length ? images : undefined
  const skills = opts?.skills?.length ? opts.skills : undefined
  const mentions = opts?.mentions?.length ? opts.mentions : undefined
  if (!t || (!turnId && !state.runningIds.includes(t))) return send(text, mode, imgs, (skills || mentions) ? { skills, mentions } : undefined)
  const item: QueuedPrompt = { id: "q-" + crypto.randomUUID().slice(0, 8), text, mode, ...(imgs ? { images: imgs } : {}), ...(skills ? { skills } : {}), ...(mentions ? { mentions } : {}) }
  setThreadQueue(t, [...(state.queued[t] ?? []), item])
}
export function removeQueued(threadId: string, id: string) {
  const cur = state.queued[threadId]
  if (!cur?.length) return
  setThreadQueue(threadId, cur.filter((x) => x.id !== id))
}
export function editQueued(threadId: string, id: string): { text: string; images?: string[]; skills?: string[]; mentions?: TurnMentionRef[] } | undefined {
  const cur = state.queued[threadId]
  const target = cur?.find((x) => x.id === id)
  if (!cur || !target) return undefined
  setThreadQueue(threadId, cur.filter((x) => x.id !== id))
  return {
    text: target.text,
    ...(target.images?.length ? { images: target.images } : {}),
    ...(target.skills?.length ? { skills: target.skills } : {}),
    ...(target.mentions?.length ? { mentions: target.mentions } : {}),
  }
}
export async function steerQueuedNow(threadId: string, id: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch
  const cur = state.queued[threadId]
  const target = cur?.find((x) => x.id === id)
  if (!ws || !cur || !target || state.threadId !== threadId) return
  if (state.pending.some((p) => p.threadId === threadId)) return
  setThreadQueue(threadId, cur.filter((x) => x.id !== id))
  const opts = (target.skills?.length || target.mentions?.length)
    ? { ...(target.skills?.length ? { skills: target.skills } : {}), ...(target.mentions?.length ? { mentions: target.mentions } : {}) }
    : undefined
  try {
    if (state.turnId) await steer(target.text, target.images, target.mode, opts)
    else await send(target.text, target.mode, target.images, opts)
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
  const opts = (first!.skills?.length || first!.mentions?.length)
    ? { ...(first!.skills?.length ? { skills: first!.skills } : {}), ...(first!.mentions?.length ? { mentions: first!.mentions } : {}) }
    : undefined
  drainingThreads.add(threadId)
  setThreadQueue(threadId, rest)
  try { await send(first!.text, first!.mode, first!.images, opts) }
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
  const opts = (first!.skills?.length || first!.mentions?.length)
    ? { ...(first!.skills?.length ? { skills: first!.skills } : {}), ...(first!.mentions?.length ? { mentions: first!.mentions } : {}) }
    : undefined
  drainingThreads.add(threadId)
  setThreadQueue(threadId, rest)
  try {
    if (state.threadId === threadId) {
      await send(first!.text, first!.mode, first!.images, opts)
      return
    }
    markRunning(threadId, true)
    try {
      await api.startTurn(ws, threadId, first!.text, first!.mode, first!.images, opts)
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
export async function stop() { const { workspaceId: w, threadId: t, turnId } = state, epoch = workspaceEpoch; if (w && t && turnId) await api.interrupt(w, t, turnId).catch((e) => { if (sameWorkspace(w, epoch)) fail(e) }) }
/** 首响前无损撤回：停止当前尚未输出任何内容的回合，清理孤立用户气泡，并将文本、图片附件、胶囊技能与方案模式恢复到输入框。 */
export function recallPendingTurn(): PendingRecall | null {
  const pr = state.pendingRecall
  if (!pr) return null
  if (pr.threadId && pr.threadId !== state.threadId) return null
  markLocalRecalled(pr.localItemId)
  sendInFlight = false; sendOpToken++
  const ws = state.workspaceId
  const activeTid = pr.threadId ?? state.threadId
  const activeTurn = pr.turnId ?? state.turnId
  markTurnRecalled(activeTurn)
  const nextItems = state.items.filter(
    (i) => i.id !== pr.localItemId && !(pr.turnId && i.turnId === pr.turnId && i.type === "userMessage"),
  )
  const resetToHome = pr.createdFresh && nextItems.length === 0
  if (pr.text) {
    saveComposerDraft(composerDraftKey(ws, resetToHome ? undefined : activeTid), pr.text)
  }
  if (resetToHome) {
    const restThreads = activeTid ? state.threads.filter((x) => x.id !== activeTid) : state.threads
    const restRunning = activeTid ? state.runningIds.filter((id) => id !== activeTid) : state.runningIds
    setNow({
      threadId: undefined,
      turnId: undefined,
      sending: false,
      items: [],
      pendingRecall: undefined,
      pendingThreadProfile: pr.prevProfile,
      threads: restThreads,
      ...(ws ? { threadsByWorkspace: { ...state.threadsByWorkspace, [ws]: restThreads } } : {}),
      runningIds: restRunning,
      composerImages: pr.images,
      composerSkills: pr.skills,
      planMode: pr.hadPlanMode,
    })
    if (ws && activeTid) {
      const epoch = workspaceEpoch
      recalledArchivedThreads.add(activeTid)
      ;(activeTurn ? api.interrupt(ws, activeTid, activeTurn).catch(() => {}) : Promise.resolve()).finally(() => {
        void api.archiveThread(ws, activeTid).catch(() => {}).finally(() => {
          recalledArchivedThreads.delete(activeTid)
          if (sameWorkspace(ws, epoch)) void refreshThreads().catch(() => {})
        })
      })
    }
  } else {
    const restRunning = activeTid ? state.runningIds.filter((id) => id !== activeTid) : state.runningIds
    setNow({
      turnId: undefined,
      runningIds: restRunning,
      sending: false,
      items: nextItems,
      pendingRecall: undefined,
      composerImages: pr.images,
      composerSkills: pr.skills,
      planMode: pr.hadPlanMode,
    })
    if (ws && activeTid && activeTurn) {
      const epoch = workspaceEpoch
      void api.interrupt(ws, activeTid, activeTurn).catch((e) => { if (sameWorkspace(ws, epoch)) fail(e) })
    }
  }
  return pr
}
/** 取消等待中的提问卡片：按所属回合向 Gateway 发起停止，清除待答状态且不写入账本；成功后在对话流打印“已取消提问”卡片。 */
export async function cancelInteraction(i: Pick<Interaction, "threadId" | "turnId"> & { id?: string }) {
  const w = state.workspaceId, turnId = i.turnId || state.turnId, epoch = workspaceEpoch
  if (!w || !i.threadId || !turnId) return
  const asked = state.pending.find((p) => (i.id ? p.id === i.id : p.threadId === i.threadId && (p.turnId === turnId || !i.turnId)) && p.kind === "question")
  try {
    await api.interrupt(w, i.threadId, turnId)
    if (asked?.kind === "question") {
      const now = Date.now()
      const rows: Decision[] = asked.questions.map((q) => ({
        batchId: asked.id,
        header: q.header,
        question: q.question,
        answer: "",
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
        isOther: q.isOther,
        declined: true,
        at: now,
        turnId: asked.turnId || turnId,
      }))
      const decisions = { ...state.decisions, [asked.threadId]: [...(state.decisions[asked.threadId] ?? []), ...rows] }
      saveDecisions(decisions)
      if (sameWorkspace(w, epoch)) set({ decisions })
    }
    if (sameWorkspace(w, epoch) && !state.connected) void refreshState().catch(() => {})
  } catch (e) {
    if (sameWorkspace(w, epoch)) { fail(e); void refreshState().catch(() => {}) }
  }
}
export async function answer(id: string, r: Parameters<typeof api.reply>[2]): Promise<{ ok: boolean; error?: string }> {
  const w = state.workspaceId, epoch = workspaceEpoch; if (!w) return { ok: false, error: "当前未打开项目" }
  const asked = state.pending.find((p) => p.id === id)
  try {
    await api.reply(w, id, r)
    if (sameWorkspace(w, epoch) && asked?.kind === "question" && asked.questions.some((q) => q.id === "approve_learn_skill")) {
      bumpSkillsCatalog()
    }
    if (asked?.kind === "question" && r.kind === "answers") {
      const now = Date.now()
      const rows: Decision[] = asked.questions.map((q) => ({
        batchId: asked.id,
        header: q.header,
        question: q.question,
        answer: (r.answers[q.id] ?? []).join("、"),
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
        isOther: q.isOther,
        declined: false,
        at: now,
        turnId: asked.turnId,
      }))
      const decisions = { ...state.decisions, [asked.threadId]: [...(state.decisions[asked.threadId] ?? []), ...rows] }; saveDecisions(decisions)
      if (sameWorkspace(w, epoch)) set({ decisions })
    }
    return { ok: true }
  } catch (e) {
    const errObj = e as { status?: unknown; code?: unknown; message?: unknown }
    const status = typeof errObj?.status === "number" ? errObj.status : undefined
    const code = typeof errObj?.code === "string" ? errObj.code : undefined
    const msg = e instanceof Error ? e.message : String(e)
    const expired = status === 404 || (status === 409 && (code === "answer_receipt_exists" || /已结束|不存在|已接收/.test(msg)))
    if (sameWorkspace(w, epoch)) {
      if (expired) {
        const nextPending = visiblePending(state.pending.filter((p) => p.id !== id))
        set({ pending: nextPending })
        if (nextPending.length === 0) syncDocumentTitle("Kausal", "idle")
        void refreshState().catch(() => {})
      }
      fail(e)
    }
    return { ok: false, error: msg }
  }
}
export async function upload(files: File[]) {
  const w = state.workspaceId; if (!w || !files.length) return
  const epoch = workspaceEpoch
  setNow({ uploading: [...state.uploading, ...files.map((f) => f.name)] })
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
    if (i >= 0) setNow({ uploading: state.uploading.filter((_, n) => n !== i) })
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
/** 触发右下角模型选择器浮层（供错误诊断卡一键切换模型）。 */
export function triggerModelPicker() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ks-open-model-picker"))
  }
}

/** 用上一条用户消息再发一次，用于失败后的重试：无工具副作用时原地回退该失败轮，避免对话里叠出两条重复提问。 */
export async function retryLast() {
  if (forkingTurn || state.turnId) return
  const last = state.items.findLast((i) => i.type === "userMessage")
  const content: any[] = Array.isArray(last?.content) ? last.content : []
  const rawText = content.map((c: any) => c?.text ?? "").join("")
  const legacySkills = [...new Set(
    content
      .filter((c: any) => c?.type === "skill" && typeof c.name === "string" && c.name.trim())
      .map((c: any) => String(c.name).trim()),
  )].filter((name) => !new RegExp(`(?:^|[\\s([{\\u3000])\\/${name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}(?=$|[\\s)\\]}，。！？、；：,.;:!?\\u3000])`, "i").test(rawText))
  const text = [...legacySkills.map((s) => `/${s}`), rawText.trim()].filter(Boolean).join(" ")
  const images = content
    .map((c: any) => (c?.type === "image" && typeof c.url === "string" ? c.url : c?.type === "input_image" ? (typeof c.image_url === "string" ? c.image_url : c.image_url?.url) : undefined))
    .filter(isSafeImageDataUrl)
  if (!text && !images.length) return
  const failedTurnId = typeof last?.turnId === "string" ? last.turnId : undefined
  const ws = state.workspaceId
  const oldThreadId = state.threadId
  const epoch = workspaceEpoch
  const sel = threadSelection
  const hasSideEffects = failedTurnId
    ? state.items.some((i) => i.turnId === failedTurnId && i.type !== "userMessage" && i.type !== "reasoning")
    : false
  if (ws && oldThreadId && failedTurnId && !hasSideEffects && !state.readOnlyDemo) {
    const allTurnIds = [...new Set(state.items.map((i) => i.turnId).filter(Boolean))]
    const isSingleFailedTurn = allTurnIds.length <= 1
    const outcome = await editAndForkInternal(failedTurnId, text, images.length ? images : undefined)
    if (outcome === "ok") {
      if (isSingleFailedTurn && state.threadId && state.threadId !== oldThreadId) {
        void api.archiveThread(ws, oldThreadId).then(() => refreshThreads()).catch(() => {})
      }
      return
    }
    if (outcome !== "fork_failed") return
    if (!sameWorkspace(ws, epoch) || threadSelection !== sel || state.threadId !== oldThreadId) return
  }
  await send(text, undefined, images).catch(() => {})
}
export const setDraft = (draft?: string) => set({ draft })
export function focusStep(id: string) { set({ focusStep: { id, seq: (state.focusStep?.seq ?? 0) + 1 } }) }
export function clearFocusStep(seq: number) { if (state.focusStep?.seq === seq) set({ focusStep: undefined }) }
export const setPlanMode = (planMode: boolean) => setNow({ planMode })
export const setPendingThreadProfile = (pendingThreadProfile: ThreadProfile) => setNow({ pendingThreadProfile })
/** 按已确认的方案执行：切回执行模式发起下一回合。 */
export async function executePlan() { set({ planMode: false }); await send("按这个方案执行。", "default").catch(() => {}) }
/**
 * 从某条用户消息处换个设定重做：分叉到这条消息之前的那一回合（首轮使用 lastTurnId: null），
 * 打开新研究并把原问题与附图放进输入框以便修改。
 */
let forkingTurn = false
export async function forkAt(turnId: string, text: string, images?: string[]) {
  if (forkingTurn) return
  const { workspaceId: ws, threadId: t } = state; if (!ws || !t) return
  const epoch = workspaceEpoch, sel = threadSelection
  const turnIds = [...new Set(state.items.map((i) => i.turnId).filter(Boolean))] as string[]
  const prev = turnIds[turnIds.indexOf(turnId) - 1]
  const safeImages = images?.filter(isSafeImageDataUrl)
  forkingTurn = true
  try {
    const res = await api.fork(ws, t, {
      lastTurnId: prev ?? null,
      ...(text ? { editPrompt: text } : {}),
      ...(safeImages?.length ? { images: safeImages } : {}),
    })
    if (!sameWorkspace(ws, epoch) || threadSelection !== sel) return
    await refreshThreads()
    if (!sameWorkspace(ws, epoch) || threadSelection !== sel) return
    await openThread(res.id)
    if (sameWorkspace(ws, epoch) && state.threadId === res.id) {
      set({ draft: res.editPrompt ?? text })
      const nextImages = res.images?.length ? res.images : safeImages
      if (nextImages?.length) restoreAttachedImages(nextImages)
    }
  } catch (e) { if (sameWorkspace(ws, epoch) && threadSelection === sel) fail(e) }
  finally { forkingTurn = false }
}
type ForkOutcome = "ok" | "aborted" | "fork_failed" | "send_failed"

async function editAndForkInternal(turnId: string, editedText: string, images?: string[]): Promise<ForkOutcome> {
  if (forkingTurn) return "aborted"
  const { workspaceId: ws, threadId: t } = state; if (!ws || !t) return "aborted"
  const safeImages = images !== undefined ? images.filter(isSafeImageDataUrl) : undefined
  if (!editedText.trim() && !(safeImages?.length)) return "aborted"
  const epoch = workspaceEpoch, sel = threadSelection
  forkingTurn = true
  let forkedId: string | undefined
  let nextImages: string[] | undefined
  let sendAttempted = false
  try {
    const res = await api.fork(ws, t, {
      beforeTurnId: turnId,
      editPrompt: editedText,
      ...(safeImages !== undefined ? { images: safeImages } : {}),
    })
    if (!sameWorkspace(ws, epoch) || threadSelection !== sel) return "aborted"
    forkedId = res.id
    await refreshThreads()
    if (!sameWorkspace(ws, epoch) || threadSelection !== sel) return "aborted"
    await openThread(res.id)
    if (!sameWorkspace(ws, epoch) || state.threadId !== res.id) return "aborted"
    const profile = state.threads.find((x) => x.id === res.id)?.profile
    const effectiveMode: TurnMode = profile === "managed" ? "default" : (state.planMode ? "plan" : "default")
    nextImages = safeImages !== undefined ? safeImages : res.images
    sendAttempted = true
    await send(editedText, effectiveMode, nextImages?.length ? nextImages : undefined)
    return "ok"
  } catch (e) {
    if (sameWorkspace(ws, epoch)) {
      if (forkedId && sendAttempted) {
        if (editedText) saveComposerDraft(forkedId, editedText)
        if (state.threadId === forkedId) {
          if (editedText) set({ draft: editedText })
          if (nextImages?.length) restoreAttachedImages(nextImages)
        }
      }
      if (!sendAttempted && threadSelection === sel) fail(e)
    }
    return sendAttempted ? "send_failed" : "fork_failed"
  }
  finally { forkingTurn = false }
}

/** 原位编辑已发提示词后分叉并立即发送（支持首轮与图片附件保留）。 */
export async function editAndForkAt(turnId: string, editedText: string, images?: string[]): Promise<boolean> {
  return (await editAndForkInternal(turnId, editedText, images)) === "ok"
}
/** 在等待确认或空闲阶段安全切换当前研究使用的模型与思考强度。 */
export async function switchThreadModel(threadId: string, patch: ThreadModelSwitchPayload) {
  if (state.readOnlyDemo || isDemoReadOnly()) return
  const ws = state.workspaceId
  if (!ws) throw new Error("当前没有打开的工作区")
  const epoch = workspaceEpoch
  if (!state.switchingModelThreadIds.includes(threadId)) {
    setNow({ switchingModelThreadIds: [...state.switchingModelThreadIds, threadId] })
  }
  try {
    const res = await api.updateThreadModel(ws, threadId, patch)
    if (sameWorkspace(ws, epoch)) await refreshHealth()
    return res
  } catch (e: any) {
    if (e?.code === "turn_in_progress" || e?.status === 409) {
      throw new Error("当前研究正在运行，请等待完成或进入等待确认后再切换模型")
    }
    throw e
  } finally {
    if (sameWorkspace(ws, epoch) && state.switchingModelThreadIds.includes(threadId)) {
      setNow({ switchingModelThreadIds: state.switchingModelThreadIds.filter((x) => x !== threadId) })
    }
  }
}
export const openCanvas = (canvasTab: CanvasTab, preview?: PreviewTarget) => { if (isWide()) persistDesktopPanelOpen(true, state.readOnlyDemo); setNow(isWide() ? { panelOpen: true, canvasTab, preview, matrixOpen: false } : { drawerOpen: true, canvasTab, preview, matrixOpen: false }) }
export const setMatrixOpen = (matrixOpen: boolean) => setNow({ matrixOpen })
export const openEvidenceMatrix = () => { if (isWide()) persistDesktopPanelOpen(true, state.readOnlyDemo); setNow(isWide() ? { panelOpen: true, matrixOpen: true, preview: undefined } : { drawerOpen: true, matrixOpen: true, preview: undefined }) }
export const openDeliveryReferee = (deliveryId: string) => { if (isWide()) persistDesktopPanelOpen(true, state.readOnlyDemo); setNow(isWide() ? { panelOpen: true, canvasTab: "delivery", matrixOpen: false, pendingRefereeDeliveryId: deliveryId, preview: undefined } : { drawerOpen: true, canvasTab: "delivery", matrixOpen: false, pendingRefereeDeliveryId: deliveryId, preview: undefined }) }
export const clearPendingRefereeDelivery = () => setNow({ pendingRefereeDeliveryId: undefined })
if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("focus", () => { if (visiblePending(state.pending).length === 0) syncDocumentTitle("Kausal", "idle") })
export const setCanvasTab = (canvasTab: CanvasTab) => setNow({ canvasTab, preview: undefined })
export const toggleCompare = (id: string) => setNow({ compare: state.compare.includes(id) ? state.compare.filter((x) => x !== id) : [...state.compare, id] })
export const compareOnly = (id: string) => { set({ compare: [id] }); openCanvas("results") }
export const showResults = (preview?: PreviewTarget) => openCanvas(preview ? "files" : "delivery", preview)
/** 每次打开都回到列表：上次的预览（可能来自另一种宽度）不应突然出现。 */
export const togglePanel = () => {
  const hasData = state.files.inputs.length > 0 || (state.files.sourceFiles?.length ?? 0) > 0
  if (isWide()) {
    const next = !state.panelOpen
    persistDesktopPanelOpen(next, state.readOnlyDemo)
    setNow({ panelOpen: next, drawerOpen: false, preview: undefined, ...(next && !state.threadId && hasData ? { canvasTab: "data" as const } : {}) })
  } else {
    const next = !state.drawerOpen
    setNow({ drawerOpen: next, preview: undefined, ...(next && !state.threadId && hasData ? { canvasTab: "data" as const } : {}) })
  }
}
export const closeDrawer = () => { if (state.drawerOpen) setNow({ drawerOpen: false }) }
export const closePanel = () => { persistDesktopPanelOpen(false, state.readOnlyDemo); setNow({ panelOpen: false, drawerOpen: false }) }
export const setPreview = (preview?: PreviewTarget) => set({ preview })
export const dismissNotice = () => set({ notice: undefined })
export async function boot() {
  const request = ++bootRequest, epoch = ++workspaceEpoch
  setNow({ booted: false, bootError: undefined, usage: emptyUsage(state.usage.epoch + 1) })
  try {
    const [health, workspaces] = await Promise.all([api.health(), api.workspaces()])
    if (!isDemoReadOnly()) {
      void api.typography().then((r) => { if (r?.configured && r.typography) setPrefs({ journal: r.typography }) }).catch(() => {})
    }
    if (request !== bootRequest || epoch !== workspaceEpoch || state.readOnlyDemo) return
    const restorePanel = shouldRestoreDesktopPanel({ readOnlyDemo: state.readOnlyDemo })
    set({ health: { ...health, turnLimits: parseTurnLimits(health.turnLimits) }, workspaces, booted: true, bootError: undefined, ...(restorePanel ? { panelOpen: true } : {}) })
    void syncModelDisplayName()
    const target = resolveBootTarget(workspaces)
    if (target.workspaceId) await openWorkspace(target.workspaceId, target.threadId ? { threadId: target.threadId } : {})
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

export function setDynamicHarness(snapshot: DynamicHarnessSnapshot | null, workspaceId?: string) {
  if (state.readOnlyDemo) return
  if (workspaceId && state.workspaceId !== workspaceId) return
  if (snapshot && state.workspaceId && snapshot.workspaceId !== state.workspaceId) return
  if (snapshot && state.threadId && snapshot.threadId && snapshot.threadId !== state.threadId) return
  setNow({ dynamicHarness: snapshot })
}

export async function triggerDeliveryMonteCarlo(deliveryId: string, reps = 50): Promise<string | undefined> {
  const ws = state.workspaceId
  if (!ws || state.readOnlyDemo || isDemoReadOnly()) return undefined
  if (state.runningMonteCarloIds.includes(deliveryId)) return undefined
  const epoch = workspaceEpoch
  setNow({ runningMonteCarloIds: [...state.runningMonteCarloIds, deliveryId] })
  try {
    const res = await api.runDeliveryMonteCarlo(ws, deliveryId, reps)
    if (!sameWorkspace(ws, epoch)) return undefined
    set({
      deliveries: state.deliveries.map((d) => (d.id === deliveryId ? res.delivery : d)),
    })
    return undefined
  } catch (e) {
    if (sameWorkspace(ws, epoch)) {
      fail(e)
      void refreshState().catch(() => {})
      return e instanceof Error ? e.message : String(e)
    }
    return undefined
  } finally {
    if (sameWorkspace(ws, epoch)) {
      set({ runningMonteCarloIds: state.runningMonteCarloIds.filter((x) => x !== deliveryId) })
    }
  }
}

let mentionSeq = 0
export const openSettings = () => setNow({ settingsOpen: true, settingsFocusProviderId: null, commandPaletteOpen: false })
export const openSettingsTab = (tab?: SettingsTab, focusProviderId?: string | null) => {
  if (tab) setPrefs({ settingsTab: tab })
  setNow({ settingsOpen: true, settingsFocusProviderId: focusProviderId ?? null, commandPaletteOpen: false })
}
export const clearSettingsFocusProvider = () => setNow({ settingsFocusProviderId: null })
export const closeSettings = () => setNow({ settingsOpen: false, settingsFocusProviderId: null, skillsCatalogSeq: state.skillsCatalogSeq + 1 })
export const openCommandPalette = () => setNow({ commandPaletteOpen: true, settingsOpen: false })
export const closeCommandPalette = () => setNow({ commandPaletteOpen: false })
export const toggleCommandPalette = () => setNow({ commandPaletteOpen: !state.commandPaletteOpen, ...(state.commandPaletteOpen ? {} : { settingsOpen: false }) })
/** 未选项目时尝试发送或上传：触发首页“选择项目”气泡并打开项目选择/创建流程。 */
export const requestProjectSelection = () => setNow({ projectPromptSeq: state.projectPromptSeq + 1 })
export const insertFileMention = (relPath: string) => {
  const clean = relPath.trim()
  if (!clean) return
  setNow({ pendingMention: { seq: ++mentionSeq, path: clean } })
}
export const consumeFileMention = (seq: number) => {
  if (state.pendingMention?.seq === seq) set({ pendingMention: undefined })
}
let allThreadsLoading = false
export async function loadAllWorkspaceThreads() {
  if (state.readOnlyDemo || isDemoReadOnly() || allThreadsLoading) return
  const missing = state.workspaces.filter((w) => !Object.hasOwn(state.threadsByWorkspace, w.id))
  if (!missing.length) return
  allThreadsLoading = true
  try {
    let filledBySummary = false
    if (typeof api.workspaceThreadsSummary === "function") {
      try {
        const summary = await api.workspaceThreadsSummary()
        if (state.readOnlyDemo) return
        if (summary && Array.isArray(summary.workspaces)) {
          const aliveWs = new Set(state.workspaces.map((w) => w.id))
          const next = { ...state.threadsByWorkspace }
          let changed = false
          for (const item of summary.workspaces) {
            if (item && typeof item.workspaceId === "string" && aliveWs.has(item.workspaceId) && Array.isArray(item.threads)) {
              next[item.workspaceId] = visibleThreadsList(item.threads)
              changed = true
            }
          }
          if (changed) set({ threadsByWorkspace: next })
          filledBySummary = true
        }
      } catch {
        // 兼容旧网关或单测 mock：回退到逐工作区拉取
      }
    }
    if (!filledBySummary) {
      const batch = missing.slice(0, 24)
      const results = await Promise.allSettled(batch.map(async (w) => [w.id, await api.threads(w.id)] as const))
      if (state.readOnlyDemo) return
      const aliveWs = new Set(state.workspaces.map((w) => w.id))
      const next = { ...state.threadsByWorkspace }
      let changed = false
      for (const r of results) {
        if (r.status === "fulfilled" && aliveWs.has(r.value[0])) {
          next[r.value[0]] = visibleThreadsList(r.value[1])
          changed = true
        }
      }
      if (changed) set({ threadsByWorkspace: next })
    }
  } finally {
    allThreadsLoading = false
  }
}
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
  removeLastThreadForWorkspace(id)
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
  const nextPinnedWs = state.pinnedWorkspaces.includes(id) ? state.pinnedWorkspaces.filter((x) => x !== id) : state.pinnedWorkspaces
  if (nextPinnedWs !== state.pinnedWorkspaces) savePinnedWorkspaces(nextPinnedWs)
  set({ workspaces: rest, threadsByWorkspace, pinnedWorkspaces: nextPinnedWs })
  if (state.workspaceId === id) {
    if (rest[0]) await openWorkspace(rest[0].id)
    else leaveWorkspace()
  }
}
export function togglePinWorkspace(id: string) {
  if (!id || state.readOnlyDemo) return
  const cur = state.pinnedWorkspaces
  const pinnedWorkspaces = cur.includes(id) ? cur.filter((x) => x !== id) : [id, ...cur]
  savePinnedWorkspaces(pinnedWorkspaces)
  setNow({ pinnedWorkspaces })
}
export async function renameThread(id: string, name: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch; if (!ws) return
  await api.renameThread(ws, id, name)
  if (sameWorkspace(ws, epoch)) await refreshThreads()
}
export function togglePinThread(id: string, wsId?: string) {
  const ws = wsId ?? state.workspaceId; if (!ws || state.readOnlyDemo) return
  const cur = state.pinnedThreads[ws] ?? []
  const nextList = cur.includes(id) ? cur.filter((x) => x !== id) : [id, ...cur]
  const pinnedThreads = { ...state.pinnedThreads, [ws]: nextList }
  savePinnedThreads(pinnedThreads)
  setNow({ pinnedThreads })
}
function removePinnedThread(ws: string, id: string) {
  const cur = state.pinnedThreads[ws]
  if (!cur?.includes(id)) return
  const pinnedThreads = { ...state.pinnedThreads, [ws]: cur.filter((x) => x !== id) }
  savePinnedThreads(pinnedThreads)
  set({ pinnedThreads })
}
function cleanupRemovedThread(ws: string, epoch: number, id: string, markArchived: boolean) {
  composerDrafts.delete(id); drainingThreads.delete(id); removePinnedThread(ws, id)
  if (!sameWorkspace(ws, epoch)) return false
  setThreadQueue(id, [])
  const prevPendingCount = state.pending.length, nextPending = state.pending.filter((p) => p.threadId !== id), nextRunning = state.runningIds.filter((x) => x !== id)
  const found = markArchived ? state.threads.find((t) => t.id === id) : undefined
  const nextArchived = markArchived && !state.archived.some((t) => t.id === id) ? [found ?? { id, title: "研究", updatedAt: Date.now() }, ...state.archived] : state.archived
  set({ pending: nextPending, runningIds: nextRunning, threads: state.threads.filter((t) => t.id !== id), ...(markArchived ? { archived: nextArchived } : {}) })
  syncTitleForPending("Kausal", prevPendingCount, nextPending.length)
  if (state.threadId === id) newThread()
  return true
}
export async function archiveThread(id: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch; if (!ws) return
  archivingThreads.add(id)
  try {
    await api.archiveThread(ws, id)
    if (cleanupRemovedThread(ws, epoch, id, true)) { await refreshThreads(); await refreshArchived() }
  } catch (e) { archivingThreads.delete(id); if (sameWorkspace(ws, epoch)) { fail(e); void refreshState().catch(() => {}) } }
  finally { archivingThreads.delete(id) }
}
export async function unarchiveThread(id: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch; if (!ws) return
  archivingThreads.delete(id)
  try { await api.unarchiveThread(ws, id); if (sameWorkspace(ws, epoch)) { await refreshThreads(); await refreshArchived() } } catch (e) { if (sameWorkspace(ws, epoch)) fail(e) }
}
/** 永久删除研究（不可恢复；若该研究仍在运行或待确认，后端返回 409 并由确认弹窗展示错误）。 */
export async function deleteThread(id: string) {
  const ws = state.workspaceId, epoch = workspaceEpoch; if (!ws) return
  archivingThreads.add(id)
  try {
    await api.deleteThread(ws, id)
    if (Object.hasOwn(state.decisions, id)) { const { [id]: _gone, ...decisions } = state.decisions; saveDecisions(decisions); set({ decisions }) }
    if (cleanupRemovedThread(ws, epoch, id, false)) { await refreshThreads(); await refreshArchived() }
  } catch (e) { archivingThreads.delete(id); if (sameWorkspace(ws, epoch)) void refreshState().catch(() => {}); throw e }
  finally { archivingThreads.delete(id) }
}
export async function refreshArchived() {
  const ws = state.workspaceId, epoch = workspaceEpoch; if (!ws) return
  const archived = await api.archivedThreads(ws).catch(() => [])
  if (!sameWorkspace(ws, epoch)) return
  const prevPendingCount = state.pending.length, nextPending = visiblePending(state.pending, archived), nextRunning = visibleRunning(state.runningIds, archived)
  set({ archived, ...(nextPending.length !== prevPendingCount ? { pending: nextPending } : {}), ...(nextRunning.length !== state.runningIds.length ? { runningIds: nextRunning } : {}) })
  syncTitleForPending("Kausal", prevPendingCount, nextPending.length)
}

/** 监听浏览器联网恢复事件：若当前停在断网诊断卡上，自动标出“网络已恢复”提示用户一键继续。 */
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("online", () => {
    if (state.notice?.meta?.category === "network_unreachable" && !state.notice.networkRestored) {
      setNow({ notice: { ...state.notice, networkRestored: true } })
    }
  })
}

/** 开发/测试钩子：仅当网址带 ?ks-replay=1 时暴露，让 e2e 把录制的真实事件按原样喂给界面（见 e2e/replay.e2e.ts）。正常使用不会出现。 */
if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("ks-replay")) {
  ;(window as any).__ksReplay = { emit: onEvent, open: (id: string) => openThread(id), state: () => state, focusStep }
}
