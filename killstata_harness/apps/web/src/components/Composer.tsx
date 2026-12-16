import { AlertTriangle, ArrowUp, CheckCircle2, ClipboardList, Clock, CornerDownLeft, Download, FileSpreadsheet, FileText, Folder, Image as ImageIcon, Lightbulb, LoaderCircle, MessageSquarePlus, MessagesSquare, Minimize2, Pencil, Play, Plug, Plus, SlidersHorizontal, Sparkles, Square, X, Zap } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { FileEntry, SkillSourceKind, SkillSummary, TurnMentionRef } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing, useModalFocus } from "../focus"
import { tidyPaths } from "../hygiene"
import { ComposerMenuPopover } from "../lib/composer-popover"
import { tr, usePrefs, type BusySend } from "../prefs"
import { addComposerSkill, attachImages, clearAttachedImages, clearComposerDraft, clearComposerSkills, compactCurrentThread, composerDraftKey, consumeFileMention, editQueued, enqueueTurn, ensureZeroStateWorkspace, fail, getComposerDraft, getCurrentComposerDraftKey, hasPromptedReadConfirm, importSourceFileForMention, isImageFile, markReadConfirmPrompted, newThread, openCanvas, openSettingsTab, recallPendingTurn, removeAttachedImage, removeComposerSkill, removeInput, removeQueued, requestProjectSelection, restoreAttachedImages, saveComposerDraft, send, sendNextQueuedNow, setCachedSkillsCatalog, setDraft, setPlanMode, steer, steerQueuedNow, stemProjectName, stop, upload, useStore, type QueuedPrompt } from "../store"
import { Dialog } from "./Dialog"
import { ReadConfirm } from "./ReadConfirm"
import { ContextWindowRing, ModelChip } from "./ModelChip"

export type ParsedLeadingSlash =
  | { kind: "none"; text: string }
  | { kind: "ui_action"; id: "compact" | "new" | "export" | "model" | "skills" | "mcp" }
  | { kind: "disabled_command"; id: "compact" | "new" | "export" | "model" | "skills" | "mcp"; reason: string }
  | { kind: "toggle_plan" }
  | { kind: "send"; text: string; forcePlan: boolean; extraSkills: string[] }

const INLINE_SLASH_TOKEN_RE = /(?:^|[\s([{\u3000])\/([a-zA-Z0-9_-]+)(?=$|[\s)\]}，。！？、；：,.;:!?\u3000])/g

/** 格式化斜杠命令插入文本：统一带单尾空格，与 @ 文件引用一致。 */
export function formatSlashCommand(name: string): string {
  const clean = name.trim().replace(/^\/+/, "")
  return clean ? `/${clean} ` : ""
}

/** 从完整消息文本中提取行内 /plan 与词边界 /技能 指令（不裁掉原文中的 /指令 词元）。 */
export function extractInlineSlashDirectives(
  rawText: string,
  skillsCatalog: readonly SkillSummary[],
  opts: { isManaged: boolean },
): { forcePlan: boolean; extraSkills: string[] } {
  const trimmed = rawText.trim()
  if (!trimmed) return { forcePlan: false, extraSkills: [] }
  const forcePlan = !opts.isManaged && /^\/plan(?:\s+[\s\S]+)$/i.test(trimmed)
  const enabledByLower = new Map<string, string>()
  for (const s of skillsCatalog) {
    if (s.effectiveEnabled && (!opts.isManaged || s.managedCompatible !== false)) {
      enabledByLower.set(s.name.toLowerCase(), s.name)
    }
  }
  const extraSkills: string[] = []
  const seen = new Set<string>()
  INLINE_SLASH_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_SLASH_TOKEN_RE.exec(trimmed)) !== null) {
    const tokenLower = (match[1] ?? "").toLowerCase()
    const resolved = tokenLower === "grill-me" || tokenLower === "learn"
      ? tokenLower
      : enabledByLower.get(tokenLower)
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved)
      extraSkills.push(resolved)
    }
  }
  return { forcePlan, extraSkills }
}

/** 解析用户提交的斜杠命令（纯界面指令在发送时执行，/plan 与 /技能 保留在原文本中统一发送）。 */
export function parseLeadingSlashInput(
  rawText: string,
  slashCommands: Extract<SlashItem, { kind: "command" }>[],
  skillsCatalog: SkillSummary[],
  opts: { isManaged: boolean },
): ParsedLeadingSlash {
  const trimmed = rawText.trim()
  const solo = /^\/([a-zA-Z0-9_-]+)$/.exec(trimmed)
  if (solo) {
    const tokenLower = solo[1]!.toLowerCase()
    if (tokenLower === "plan") {
      if (opts.isManaged) return { kind: "none", text: trimmed }
      return { kind: "toggle_plan" }
    }
    const cmd = slashCommands.find((c) => c.id === tokenLower)
    if (cmd && (cmd.id === "compact" || cmd.id === "new" || cmd.id === "export" || cmd.id === "model" || cmd.id === "skills" || cmd.id === "mcp")) {
      if (cmd.disabled) {
        return {
          kind: "disabled_command",
          id: cmd.id,
          reason: cmd.id === "compact" ? "当前没有可压缩的对话，或研究正在运行中。" : `当前无法执行 /${cmd.id}。`,
        }
      }
      return { kind: "ui_action", id: cmd.id }
    }
  }
  const { forcePlan, extraSkills } = extractInlineSlashDirectives(trimmed, skillsCatalog, opts)
  if (forcePlan || extraSkills.length > 0) {
    return { kind: "send", text: trimmed, forcePlan, extraSkills }
  }
  return { kind: "none", text: trimmed }
}

const chip = "flex max-w-52 shrink-0 items-center gap-1.5 rounded-md border border-line bg-sunk px-2 py-1 text-xs text-soft"
const EMPTY_QUEUED: QueuedPrompt[] = []
const EMPTY_FILES: FileEntry[] = []
const EMPTY_DIRS: string[] = []
const EMPTY_SKILLS: string[] = []

export type MentionTrigger = { start: number; end: number; query: string }
export type MentionCandidate = { path: string; source: "source" | "input"; kind: "file" | "dir"; size: number }
export type SlashTrigger = { start: number; end: number; query: string }
export type SlashItem =
  | {
      kind: "command"
      id: "plan" | "grill-me" | "learn" | "compact" | "new" | "export" | "model" | "skills" | "mcp"
      name: string
      description: string
      keywords?: string[]
      disabled?: boolean
    }
  | {
      kind: "skill"
      id: string
      name: string
      title?: string
      description: string
      source: SkillSourceKind
    }

const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`)

const BACKTICK = "\u0060"
const MENTION_TRIGGER_RE = /(?:^|[\s([{\u3000])@([^\s@\u0060]*)$/
const SLASH_TRIGGER_RE = /(?:^|[\s\u3000])\/([A-Za-z0-9_\u4e00-\u9fa5-]*)$/
const DATA_TABLE_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i
const IMPORT_EXTS_RE = /\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq|pdf|docx|txt|json|do)$/i
const INLINE_MENTION_TOKEN_RE = /(?:^|[\s([{\u3000])@(?:`([^`]+)`|([^\s@`]+))/g

const SKILL_SOURCE_LABEL: Record<SkillSourceKind, string> = {
  builtin: "内置",
  curated: "精选",
  custom: "自定义",
  github: "GitHub",
  claude: "Claude",
  codex: "Codex",
}

/** 检测光标前是否处于词边界的 /<query> 斜杠指令触发态。 */
export function parseSlashTrigger(text: string, cursor: number): SlashTrigger | null {
  const pos = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, pos)
  const match = SLASH_TRIGGER_RE.exec(before)
  if (!match) return null
  const query = match[1] ?? ""
  const start = pos - query.length - 1
  return { start, end: pos, query }
}

function slashScore(item: SlashItem, query: string): number {
  if (!query) return 1
  const q = query.toLowerCase()
  const name = item.name.toLowerCase()
  if (name === q) return 500
  if (name.startsWith(q)) return 400 - name.length
  const nameIdx = name.indexOf(q)
  if (nameIdx >= 0) return 300 - nameIdx
  const hay = [
    item.kind === "skill" ? (item.title ?? "") : "",
    item.description,
    ...(item.kind === "command" ? (item.keywords ?? []) : []),
  ]
    .join(" ")
    .toLowerCase()
  const hayIdx = hay.indexOf(q)
  if (hayIdx >= 0) return 150 - Math.min(hayIdx, 100)
  let qi = 0
  for (let i = 0; i < name.length && qi < q.length; i++) {
    if (name[i] === q[qi]) qi++
  }
  return qi === q.length ? 80 : -1
}

const HIDDEN_SLASH_SKILL_NAMES = new Set(["grill-me", "learn", "research-workflow", "data-check"])

/** 按查询词过滤并排序斜杠菜单项（常用指令在前、技能在后；隐藏内部系统技能）。 */
export function matchSlashItems(
  commands: readonly Extract<SlashItem, { kind: "command" }>[],
  skills: readonly SkillSummary[],
  query: string,
  opts?: { isManaged?: boolean },
): SlashItem[] {
  const q = query.trim().toLowerCase()
  const visibleCommands = commands.filter((c) => !(opts?.isManaged && c.id === "plan"))
  const visibleSkills: Extract<SlashItem, { kind: "skill" }>[] = skills
    .filter((s) => s.effectiveEnabled && !HIDDEN_SLASH_SKILL_NAMES.has(s.name) && !(opts?.isManaged && s.managedCompatible === false))
    .map((s) => ({
      kind: "skill",
      id: `skill:${s.name}`,
      name: s.name,
      title: s.title,
      description: s.description,
      source: s.source,
    }))
  if (!q) return [...visibleCommands, ...visibleSkills]
  const scoreList = <T extends SlashItem>(list: T[]) =>
    list
      .map((item) => ({ item, score: slashScore(item, q) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
      .map((x) => x.item)
  return [...scoreList(visibleCommands), ...scoreList(visibleSkills)]
}

/** 格式化文件引用文本：含空白时使用反引号包裹。 */
export function formatFileMention(path: string): string {
  const clean = path.trim()
  if (!clean) return ""
  return /\s/.test(clean) ? `@${BACKTICK}${clean}${BACKTICK} ` : `@${clean} `
}

/** 在给定光标位置插入文件引用，返回更新后的文本与新光标位置。 */
export function insertMentionAt(text: string, cursor: number, path: string): { nextText: string; nextCursor: number } {
  const token = formatFileMention(path)
  if (!token) return { nextText: text, nextCursor: cursor }
  const pos = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, pos)
  const after = text.slice(pos)
  const needsLeadingSpace = before.length > 0 && !/[\s([{\u3000]$/.test(before)
  const inserted = (needsLeadingSpace ? " " : "") + token
  return { nextText: before + inserted + after, nextCursor: pos + inserted.length }
}

/** 检测光标前是否处于词边界的 @<query> 引用触发态。 */
export function parseMentionTrigger(text: string, cursor: number): MentionTrigger | null {
  const pos = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, pos)
  const match = MENTION_TRIGGER_RE.exec(before)
  if (!match) return null
  const query = match[1] ?? ""
  const start = pos - query.length - 1
  return { start, end: pos, query }
}

/** 合并工作目录文件夹、受支持文件与已载入输入文件为补全候选，按路径去重（优先保留已载入标记）。 */
export function collectMentionCandidates(
  sourceFiles: readonly FileEntry[],
  inputs: readonly FileEntry[],
  sourceDirs: readonly string[] = [],
): MentionCandidate[] {
  const seen = new Set<string>()
  const out: MentionCandidate[] = []
  for (const f of inputs) {
    if (!f.path || seen.has(`file:${f.path}`)) continue
    seen.add(`file:${f.path}`)
    out.push({ path: f.path, source: "input", kind: "file", size: f.size })
  }
  for (const rawDir of sourceDirs) {
    const clean = rawDir.trim().replace(/\/+$/, "")
    if (!clean || seen.has(`dir:${clean}`)) continue
    seen.add(`dir:${clean}`)
    out.push({ path: clean, source: "source", kind: "dir", size: 0 })
  }
  for (const f of sourceFiles) {
    if (!f.path || !IMPORT_EXTS_RE.test(f.path) || seen.has(`file:${f.path}`)) continue
    seen.add(`file:${f.path}`)
    out.push({ path: f.path, source: "source", kind: "file", size: f.size })
  }
  return out
}

/** 从提交文本中提取已匹配工作区候选的结构化 @ 引用列表。 */
export function extractMentionsFromText(text: string, candidates: readonly MentionCandidate[]): TurnMentionRef[] {
  if (!text || !candidates.length) return []
  const byKey = new Map<string, MentionCandidate>()
  for (const c of candidates) {
    byKey.set(`${c.kind}:${c.path}`, c)
  }
  const seen = new Set<string>()
  const out: TurnMentionRef[] = []
  INLINE_MENTION_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_MENTION_TOKEN_RE.exec(text)) !== null) {
    const raw = (match[1] ?? match[2] ?? "").trim()
    if (!raw) continue
    const cleanDir = raw.replace(/\/+$/, "")
    const candidate = raw.endsWith("/")
      ? byKey.get(`dir:${cleanDir}`)
      : (byKey.get(`file:${raw}`) ?? byKey.get(`dir:${cleanDir}`))
    if (!candidate) continue
    const scope = candidate.source === "input" ? "inputs" : "source"
    const dedupKey = `${scope}:${candidate.kind}:${candidate.path}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const name = candidate.path.split("/").pop() || candidate.path
    out.push({ name, path: candidate.path, kind: candidate.kind, scope })
  }
  return out
}

function splitPathParts(path: string): { base: string; dir: string } {
  const clean = path.replace(/\/+$/, "")
  const idx = clean.lastIndexOf("/")
  if (idx < 0) return { base: clean, dir: "" }
  return { base: clean.slice(idx + 1), dir: clean.slice(0, idx + 1) }
}

function renderHighlightedBase(base: string, query: string) {
  const q = query.trim().split("/").pop()?.toLowerCase() ?? ""
  if (!q) return base
  const idx = base.toLowerCase().indexOf(q)
  if (idx < 0) return base
  return (
    <>
      {base.slice(0, idx)}
      <mark className="bg-transparent font-semibold text-accent">{base.slice(idx, idx + q.length)}</mark>
      {base.slice(idx + q.length)}
    </>
  )
}

function fuzzyScore(path: string, query: string): number {
  if (!query) return 1
  const lower = path.toLowerCase()
  const base = lower.split("/").pop() ?? lower
  if (base.startsWith(query)) return 400 - base.length
  if (lower.startsWith(query)) return 350 - lower.length
  const baseIdx = base.indexOf(query)
  if (baseIdx >= 0) return 300 - baseIdx - base.length * 0.1
  const idx = lower.indexOf(query)
  if (idx >= 0) return 200 - idx - lower.length * 0.1
  let qi = 0
  let consecutive = 0
  let maxConsecutive = 0
  for (let i = 0; i < lower.length && qi < query.length; i++) {
    if (lower[i] === query[qi]) {
      qi++
      consecutive++
      if (consecutive > maxConsecutive) maxConsecutive = consecutive
    } else {
      consecutive = 0
    }
  }
  if (qi < query.length) return -1
  return 50 + maxConsecutive * 10 - lower.length * 0.1
}

/** 按路径模糊匹配项目文件，最多返回 limit 条。 */
export function matchMentionCandidates(candidates: readonly MentionCandidate[], query: string, limit = 8): MentionCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return candidates.slice(0, limit)
  const scored: { item: MentionCandidate; score: number }[] = []
  for (const item of candidates) {
    const score = fuzzyScore(item.path, q)
    if (score >= 0) scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score || a.item.path.length - b.item.path.length || a.item.path.localeCompare(b.item.path))
  return scored.slice(0, limit).map((s) => s.item)
}

function FailedReadDialog({ path, error, lang, onClose }: { path: string; error?: string; lang: "zh" | "en"; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const closeBtn = useRef<HTMLButtonElement>(null)
  useModalFocus(box, onClose)
  useEffect(() => { closeBtn.current?.focus() }, [])
  const detail = tidyPaths(error?.trim() || "") || tr(lang, "文件格式不受支持或内容已损坏，请检查后重新上传。", "The file format is unsupported or corrupted. Please check and re-upload.")
  const remove = async () => {
    if (busy) return
    setBusy(true)
    try { await removeInput(path); onClose() }
    finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label={tr(lang, `无法读取：${path}`, `Cannot read: ${path}`)}>
      <button type="button" aria-label={tr(lang, "关闭对话框", "Close dialog")} tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className="rise relative w-full max-w-md rounded-2xl border border-line bg-paper p-5 shadow-xl">
        <h2 className="break-words text-base font-semibold">{tr(lang, `无法读取「${path}」`, `Cannot read "${path}"`)}</h2>
        <p role="alert" tabIndex={0} className="mt-2.5 max-h-60 overflow-y-auto rounded-lg bg-danger-soft px-3 py-2 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-danger">{detail}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button ref={closeBtn} type="button" onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-sm text-soft hover:text-ink">{tr(lang, "关闭", "Close")}</button>
          <button type="button" disabled={busy} onClick={() => void remove()} className="rounded-lg bg-danger px-3.5 py-1.5 text-sm font-medium text-paper disabled:opacity-50">{tr(lang, "移除此文件", "Remove file")}</button>
        </div>
      </div>
    </div>
  )
}

export function Composer({ autoFocus, onRequireKey }: { autoFocus?: boolean; onRequireKey?: () => void }) {
  const workspaceId = useStore((s) => s.workspaceId)
  const hasWorkspaces = useStore((s) => (s.workspaces?.length ?? 0) > 0)
  const threadId = useStore((s) => s.threadId)
  const draftKey = composerDraftKey(workspaceId, threadId)
  const [text, setText] = useState(() => getComposerDraft(draftKey)); const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState<{ ws: string; path: string }>()
  const [failedFile, setFailedFile] = useState<{ ws: string; path: string; error?: string }>()
  const running = useStore((s) => !!s.turnId); const inputs = useStore((s) => s.files.inputs); const sourceFiles = useStore((s) => s.files.sourceFiles) ?? EMPTY_FILES; const sourceDirs = useStore((s) => s.files.sourceDirs) ?? EMPTY_DIRS; const sourceCount = sourceFiles.length; const ready = useStore((s) => !!s.workspaceId)
  const pendingMention = useStore((s) => s.pendingMention)
  const queued = useStore((s) => (s.threadId ? s.queued[s.threadId] ?? EMPTY_QUEUED : EMPTY_QUEUED))
  const composerImages = useStore((s) => s.composerImages)
  const composerSkills = useStore((s) => s.composerSkills) ?? EMPTY_SKILLS
  const pendingRecall = useStore((s) => s.pendingRecall)
  const sending = useStore((s) => s.sending)
  const modelConfigured = useStore((s) => s.health?.modelConfigured)
  const currentProvider = useStore((s) => s.health?.provider)
  const uploading = useStore((s) => s.uploading); const draft = useStore((s) => s.draft); const planMode = useStore((s) => s.planMode)
  const isManaged = useStore((s) => (s.threadId ? s.threads.find((t) => t.id === s.threadId)?.profile === "managed" : s.pendingThreadProfile === "managed"))
  const waiting = useStore((s) => s.pending.some((p) => p.threadId === s.threadId))
  const busySend = usePrefs((p) => p.busySend)
  const lang = usePrefs((p) => p.language)
  const wrapRef = useRef<HTMLDivElement>(null); const area = useRef<HTMLTextAreaElement>(null); const file = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const currentKeyRef = useRef(draftKey)
  currentKeyRef.current = draftKey
  const textRef = useRef(text)
  textRef.current = text
  const lastMentionSeqRef = useRef(0)
  const [cursorPos, setCursorPos] = useState(0)
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null)
  const [activeMentionIndex, setActiveMentionIndex] = useState(0)
  const [slashDismissedAt, setSlashDismissedAt] = useState<number | null>(null)
  const [activeSlashIndex, setActiveSlashIndex] = useState(0)
  const [skillsCatalog, setSkillsCatalog] = useState<SkillSummary[]>([])
  const skillsCatalogSeq = useStore((s) => s.skillsCatalogSeq)
  const compactingHere = useStore((s) => !!s.threadId && s.compactingThreadId === s.threadId)
  const compactDoneAt = useStore((s) => s.compactDoneAt)
  const [showCompactDone, setShowCompactDone] = useState(false)
  useEffect(() => {
    if (!compactDoneAt) return
    setShowCompactDone(true)
    const timer = setTimeout(() => setShowCompactDone(false), 2500)
    return () => clearTimeout(timer)
  }, [compactDoneAt])
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    if (!workspaceId || isDemoReadOnly()) {
      setSkillsCatalog([])
      return
    }
    const ctrl = new AbortController()
    let active = true
    void api
      .skills(workspaceId, ctrl.signal)
      .then((res) => {
        if (!active || !mountedRef.current) return
        const list = Array.isArray(res?.skills) ? res.skills : []
        setSkillsCatalog(list)
        setCachedSkillsCatalog(list)
        // 若已挂载的技能刚在设置页被停用，自动从输入框胶囊移除
        const disabledSet = new Set(list.filter((s) => !s.effectiveEnabled).map((s) => s.name))
        for (const name of composerSkills) {
          if (disabledSet.has(name)) removeComposerSkill(name)
        }
      })
      .catch(() => {
        if (active && mountedRef.current) setSkillsCatalog([])
      })
    return () => {
      active = false
      ctrl.abort()
    }
  }, [workspaceId, skillsCatalogSeq])
  const prevDraftKey = useRef(draftKey)
  useEffect(() => {
    if (prevDraftKey.current !== draftKey) {
      prevDraftKey.current = draftKey
      const next = getComposerDraft(draftKey)
      setText(next)
      setCursorPos(next.length)
      setMentionDismissedAt(null)
      setSlashDismissedAt(null)
    }
  }, [draftKey])
  // Excel 必须先确认读取方式（工作表、表头）才能开始研究；后端同样会拒绝。解析完成后按 workspaceId:path:modifiedAt 自动弹出一次。
  const [confirming, setConfirming] = useState<{ ws: string; name: string }>()
  const activeConfirming = confirming && confirming.ws === workspaceId ? confirming.name : undefined
  const activeFailedFile = failedFile && failedFile.ws === workspaceId && inputs.some((f) => f.path === failedFile.path && f.read?.status === "failed") ? failedFile : undefined
  const activeRemoving = removing && removing.ws === workspaceId ? removing.path : undefined
  const profilingFiles = inputs.filter((f) => f.read?.status === "profiling")
  const failedFiles = inputs.filter((f) => f.read?.status === "failed")
  const needsConfirmFiles = inputs.filter((f) => f.read?.status === "needs_confirmation")
  const hasBlockingRead = profilingFiles.length > 0 || failedFiles.length > 0 || needsConfirmFiles.length > 0
  useEffect(() => {
    setConfirming(undefined)
    setFailedFile(undefined)
    setRemoving(undefined)
    if (file.current) file.current.value = ""
  }, [workspaceId])
  useEffect(() => {
    if (!workspaceId || activeConfirming) return
    const next = inputs.find((f) => f.read?.status === "needs_confirmation" && !hasPromptedReadConfirm(workspaceId, f.path, f.modifiedAt))
    if (next) {
      markReadConfirmPrompted(workspaceId, next.path, next.modifiedAt)
      setConfirming({ ws: workspaceId, name: next.path })
    }
  }, [workspaceId, inputs, activeConfirming])
  const syncAreaHeight = (a: HTMLTextAreaElement | null) => {
    if (!a) return
    a.style.height = "auto"
    a.style.height = Math.min(a.scrollHeight, 240) + "px"
    a.style.overflowY = a.scrollHeight > 240 ? "auto" : "hidden"
  }
  useEffect(() => { syncAreaHeight(area.current) }, [text]) // 没超过最大高度就不出滚动条（之前单行也会露出一条滚动条）
  useEffect(() => {
    const a = area.current
    if (!a || typeof ResizeObserver === "undefined") return
    let lastWidth = a.clientWidth
    const ro = new ResizeObserver(() => {
      if (a.clientWidth !== lastWidth) {
        lastWidth = a.clientWidth
        syncAreaHeight(a)
      }
    })
    ro.observe(a)
    return () => ro.disconnect()
  }, [])
  useEffect(() => { if (draft !== undefined) { setText(draft); setCursorPos(draft.length); saveComposerDraft(draftKey, draft); setDraft(undefined); setTimeout(() => { const a = area.current; if (a) { a.focus(); a.setSelectionRange(a.value.length, a.value.length) } }, 0) } }, [draft, draftKey])
  useEffect(() => {
    if (!pendingMention || pendingMention.seq === lastMentionSeqRef.current) return
    lastMentionSeqRef.current = pendingMention.seq
    const cur = textRef.current
    const a = area.current
    const caret = a && typeof a.selectionStart === "number" && document.activeElement === a ? a.selectionStart : cur.length
    const { nextText, nextCursor } = insertMentionAt(cur, caret, pendingMention.path)
    textRef.current = nextText
    setText(nextText)
    setCursorPos(nextCursor)
    setMentionDismissedAt(null)
    saveComposerDraft(currentKeyRef.current, nextText)
    consumeFileMention(pendingMention.seq)
    setTimeout(() => {
      const el = area.current
      if (el) {
        el.focus()
        el.setSelectionRange(nextCursor, nextCursor)
      }
    }, 0)
  }, [pendingMention])

  const mentionCandidates = useMemo(
    () => collectMentionCandidates(sourceFiles, inputs, sourceDirs),
    [sourceFiles, inputs, sourceDirs],
  )
  const slashCommands = useMemo<Extract<SlashItem, { kind: "command" }>[]>(
    () => [
      { kind: "command", id: "plan", name: "plan", description: tr(lang, "切换本轮先出方案模式", "Toggle plan-first mode"), keywords: ["方案", "计划"] },
      { kind: "command", id: "grill-me", name: "grill-me", description: tr(lang, "逐条追问，对齐研究方案", "Interview me to align on a plan"), keywords: ["追问", "访谈", "对齐", "方案"] },
      { kind: "command", id: "learn", name: "learn", description: tr(lang, "提炼纠偏与可复用流程为技能", "Capture reusable skills from this session"), keywords: ["学习", "沉淀", "提炼", "技能"] },
      { kind: "command", id: "compact", name: "compact", description: tr(lang, "压缩当前研究上下文", "Compact current thread context"), keywords: ["压缩", "上下文"], disabled: !threadId || running },
      { kind: "command", id: "new", name: "new", description: tr(lang, "新建空白研究", "Start a new research thread"), keywords: ["新建", "新研究"] },
      { kind: "command", id: "export", name: "export", description: tr(lang, "打开交付与导出面板", "Open delivery & export panel"), keywords: ["导出", "交付", "报告"] },
      { kind: "command", id: "model", name: "model", description: tr(lang, "打开模型与连接设置", "Open model settings"), keywords: ["模型", "设置"] },
      { kind: "command", id: "skills", name: "skills", description: tr(lang, "打开技能管理", "Open skills manager"), keywords: ["技能", "管理"] },
      { kind: "command", id: "mcp", name: "mcp", description: tr(lang, "打开 MCP 工具配置", "Open MCP configuration"), keywords: ["工具", "插件"] },
    ],
    [lang, threadId, running],
  )
  const slashTrigger = useMemo(() => parseSlashTrigger(text, cursorPos), [text, cursorPos])
  const slashMatches = useMemo(
    () => (slashTrigger && slashDismissedAt !== slashTrigger.start ? matchSlashItems(slashCommands, skillsCatalog, slashTrigger.query, { isManaged }) : []),
    [slashTrigger, slashDismissedAt, slashCommands, skillsCatalog, isManaged],
  )
  const showSlashMenu = slashMatches.length > 0
  const safeSlashIndex = showSlashMenu ? Math.min(activeSlashIndex, slashMatches.length - 1) : 0

  const mentionTrigger = useMemo(
    () => (!showSlashMenu && mentionCandidates.length > 0 ? parseMentionTrigger(text, cursorPos) : null),
    [showSlashMenu, mentionCandidates.length, text, cursorPos],
  )
  const mentionMatches = useMemo(
    () => (mentionTrigger && mentionDismissedAt !== mentionTrigger.start ? matchMentionCandidates(mentionCandidates, mentionTrigger.query, 8) : []),
    [mentionTrigger, mentionDismissedAt, mentionCandidates],
  )
  const showMentionMenu = !showSlashMenu && mentionMatches.length > 0
  const safeMentionIndex = showMentionMenu ? Math.min(activeMentionIndex, mentionMatches.length - 1) : 0

  const applySlash = (item: SlashItem) => {
    if (!slashTrigger) return
    if (item.kind === "command" && item.disabled) return
    const before = text.slice(0, slashTrigger.start)
    const after = text.slice(slashTrigger.end)
    const rawToken = formatSlashCommand(item.name)
    const inserted = after.startsWith(" ") ? rawToken.trimEnd() : rawToken
    const nextText = before + inserted + after
    const nextCursor = before.length + inserted.length
    textRef.current = nextText
    setText(nextText)
    setCursorPos(nextCursor)
    setSlashDismissedAt(null)
    setActiveSlashIndex(0)
    saveComposerDraft(draftKey, nextText)
    setTimeout(() => {
      const el = area.current
      if (el) {
        el.focus()
        el.setSelectionRange(nextCursor, nextCursor)
      }
    }, 0)
  }

  const applyMention = (candidate: MentionCandidate, mode: "insert" | "drill" = "insert") => {
    if (!mentionTrigger) return
    const isDirDrill = candidate.kind === "dir" && mode === "drill"
    const token = isDirDrill
      ? `@${candidate.path}/`
      : formatFileMention(candidate.kind === "dir" ? `${candidate.path}/` : candidate.path)
    const nextText = text.slice(0, mentionTrigger.start) + token + text.slice(mentionTrigger.end)
    const nextCursor = mentionTrigger.start + token.length
    textRef.current = nextText
    setText(nextText)
    setCursorPos(nextCursor)
    setMentionDismissedAt(null)
    setActiveMentionIndex(0)
    saveComposerDraft(draftKey, nextText)
    if (!isDirDrill && candidate.kind === "file" && candidate.source === "source" && DATA_TABLE_RE.test(candidate.path) && isManaged) {
      void importSourceFileForMention(candidate.path)
    }
    setTimeout(() => {
      const el = area.current
      if (el) {
        el.focus()
        el.setSelectionRange(nextCursor, nextCursor)
      }
    }, 0)
  }

  const hasContent = text.trim().length > 0 || composerImages.length > 0 || composerSkills.length > 0

  // 首页首次发送卸载重挂或鼠标点击发送按钮后，焦点可能落回 document.body；兜底监听窗口级 Esc 撤回。
  useEffect(() => {
    if (!pendingRecall) return
    if (pendingRecall.threadId && pendingRecall.threadId !== threadId) return
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeComposing(e)) return
      if (showSlashMenu || showMentionMenu) return
      if (textRef.current.trim() || composerImages.length > 0) return
      if (document.querySelector("[role=dialog], [role=menu], [role=listbox]")) return
      const active = document.activeElement as HTMLElement | null
      if (active && active !== area.current && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) return
      e.preventDefault()
      const recalled = recallPendingTurn()
      if (recalled) {
        textRef.current = recalled.text
        setText(recalled.text)
        saveComposerDraft(getCurrentComposerDraftKey(), recalled.text)
        requestAnimationFrame(() => area.current?.focus())
      }
    }
    window.addEventListener("keydown", onWindowKeyDown)
    return () => window.removeEventListener("keydown", onWindowKeyDown)
  }, [pendingRecall, threadId, showSlashMenu, showMentionMenu, composerImages.length])

  const handleFiles = (files: File[]) => {
    const imgs = files.filter(isImageFile)
    const dataFiles = files.filter((f) => !isImageFile(f))
    if (imgs.length) void attachImages(imgs)
    const firstData = dataFiles[0]
    if (firstData) {
      if (!ready) {
        void ensureZeroStateWorkspace(stemProjectName(firstData.name)).then((wsId) => {
          if (wsId) void upload(dataFiles)
        })
        return
      }
      void upload(dataFiles)
    }
  }

  const submit = async (overrideBusy?: BusySend) => {
    const rawT = text.trim()
    const imgs = composerImages.map((i) => i.dataUrl)
    const parsedSlash = rawT
      ? parseLeadingSlashInput(rawT, slashCommands, skillsCatalog, { isManaged })
      : { kind: "none" as const, text: "" }
    if (parsedSlash.kind === "disabled_command") {
      fail(new Error(parsedSlash.reason))
      return
    }
    if (parsedSlash.kind === "ui_action") {
      setText(""); setCursorPos(0); clearComposerDraft(draftKey)
      if (parsedSlash.id === "compact") void compactCurrentThread()
      else if (parsedSlash.id === "new") newThread()
      else if (parsedSlash.id === "export") openCanvas("delivery")
      else if (parsedSlash.id === "model") openSettingsTab("model")
      else if (parsedSlash.id === "skills") openSettingsTab("skills")
      else if (parsedSlash.id === "mcp") openSettingsTab("mcp")
      return
    }
    if (parsedSlash.kind === "toggle_plan") {
      setText(""); setCursorPos(0); clearComposerDraft(draftKey)
      if (!isManaged) setPlanMode(!planMode)
      return
    }
    const t = parsedSlash.text
    const skillsToSend = [...new Set([...composerSkills, ...(parsedSlash.kind === "send" ? parsedSlash.extraSkills : [])])]
    const usePlanThisTurn = !isManaged && (planMode || (parsedSlash.kind === "send" && parsedSlash.forcePlan))
    const hadPlanMode = planMode
    if ((!t && !imgs.length && !skillsToSend.length) || busy || sending || uploading.length || (running && waiting) || (!running && hasBlockingRead)) return
    if (!ready) { requestProjectSelection(); return }
    if (!running && modelConfigured === false) {
      if (rawT) saveComposerDraft(draftKey, rawT)
      if (onRequireKey) {
        onRequireKey()
        return
      }
      fail(new Error("当前模型尚未配置密钥，请先填写 API Key 或切换已配置模型"))
      if (currentProvider) openSettingsTab("model", currentProvider)
      else openSettingsTab("model")
      return
    }
    const mentions = extractMentionsFromText(t, mentionCandidates)
    const turnOpts = (skillsToSend.length || mentions.length)
      ? { ...(skillsToSend.length ? { skills: skillsToSend } : {}), ...(mentions.length ? { mentions } : {}) }
      : undefined
    const action = overrideBusy ?? busySend
    const submitKey = draftKey
    const prevComposerSkills = [...composerSkills]
    setBusy(true); setText(""); clearComposerDraft(submitKey); clearAttachedImages(); clearComposerSkills()
    if (hadPlanMode) setPlanMode(false)
    try {
      const mode = usePlanThisTurn ? "plan" : "default"
      if (!running) {
        await send(t, mode, imgs, {
          ...(turnOpts ?? {}),
          rawText: rawT,
          pillSkills: prevComposerSkills,
          hadPlanMode,
        })
      }
      else if (action === "queue") await enqueueTurn(t, mode, imgs, turnOpts)
      else await steer(t, imgs, mode, turnOpts)
    } catch {
      const hadDraft = !!getComposerDraft(submitKey)
      if (rawT && !hadDraft) saveComposerDraft(submitKey, rawT)
      if (hadPlanMode) setPlanMode(true)
      if (mountedRef.current && currentKeyRef.current === submitKey) {
        if (rawT) setText((cur) => (cur ? cur : rawT))
        if (imgs.length) restoreAttachedImages(imgs)
        if (prevComposerSkills.length) for (const s of prevComposerSkills) addComposerSkill(s)
      } else if (getCurrentComposerDraftKey() === submitKey) {
        if (rawT && !hadDraft) setDraft(rawT)
        if (imgs.length) restoreAttachedImages(imgs)
        if (prevComposerSkills.length) for (const s of prevComposerSkills) addComposerSkill(s)
      }
    } finally { if (mountedRef.current) { setBusy(false); area.current?.focus() } }
  }
  const placeholder = uploading.length
    ? tr(lang, "正在上传数据，完成后即可发送", "Uploading data, send will be enabled once complete")
    : !running && profilingFiles.length
      ? tr(lang, "正在解析数据…", "Parsing data…")
      : !running && failedFiles.length
        ? tr(lang, "数据解析失败，点击上方标红文件查看原因或移除", "Failed to parse data; click the highlighted file above to inspect or remove it")
        : !running && needsConfirmFiles.length
          ? tr(lang, "先确认数据读取方式：点上面标着“待确认”的文件", "Confirm how to read the Excel file tagged above first")
          : waiting
            ? tr(lang, "先处理上面等你决定的事", "Respond to the pending decision above first")
            : running
              ? busySend === "queue"
                ? tr(lang, "输入下一步问题，本轮结束后自动发送（⌘/Ctrl+Enter 立即补充）", "Queue next prompt for after this step (⌘/Ctrl+Enter to steer now)")
                : tr(lang, "补充或纠正，模型会在下一步看到（⌘/Ctrl+Enter 排队发送）", "Steer or clarify for the next step (⌘/Ctrl+Enter to queue)")
              : planMode
                ? tr(lang, "描述研究问题，模型会先给出方案等你确认", "Describe your research question to draft a plan first")
                  : inputs.length
                    ? tr(lang, "描述你想对这份数据做什么", "Describe what you want to analyze on this data")
                    : sourceCount
                      ? tr(lang, "描述研究问题，或指定工作目录中的数据文件", "Describe your research question, or name a file in the working directory")
                      : tr(lang, "描述研究问题，或先添加数据", "Describe your research question, or add data first")
  const sendLabel = running
    ? busySend === "queue"
      ? tr(lang, "排队发送", "Queue message")
      : tr(lang, "发送补充", "Send follow-up")
    : tr(lang, "发送", "Send")
  const slashCommandItems = slashMatches.filter((m): m is Extract<SlashItem, { kind: "command" }> => m.kind === "command")
  const slashSkillItems = slashMatches.filter((m): m is Extract<SlashItem, { kind: "skill" }> => m.kind === "skill")
  const renderSlashIcon = (item: SlashItem) => {
    const icon = (() => {
      if (item.kind === "skill") return <Zap size={14} aria-hidden className="text-accent" />
      switch (item.id) {
        case "plan": return <ClipboardList size={14} aria-hidden className="text-accent" />
        case "grill-me": return <MessagesSquare size={14} aria-hidden className="text-mute" />
        case "learn": return <Lightbulb size={14} aria-hidden className="text-mute" />
        case "compact": return <Minimize2 size={14} aria-hidden className="text-mute" />
        case "new": return <MessageSquarePlus size={14} aria-hidden className="text-mute" />
        case "export": return <Download size={14} aria-hidden className="text-mute" />
        case "model": return <SlidersHorizontal size={14} aria-hidden className="text-mute" />
        case "skills": return <Sparkles size={14} aria-hidden className="text-mute" />
        case "mcp": return <Plug size={14} aria-hidden className="text-mute" />
      }
    })()
    return <span className="grid size-4 shrink-0 place-items-center">{icon}</span>
  }
  const hasHeaderPills = (planMode && !isManaged) || composerSkills.length > 0
  return (
    <div ref={wrapRef} className={`relative rounded-3xl border bg-card shadow-card transition-colors focus-within:border-line-strong ${isManaged && !running ? "border-ok/40" : planMode && !running ? "border-accent/40" : "border-line"}`}>
      <ComposerMenuPopover
        anchorRef={wrapRef}
        open={showSlashMenu}
        label="斜杠指令与技能"
        maxHeight={288}
        onClose={() => { if (slashTrigger) setSlashDismissedAt(slashTrigger.start) }}
      >
          {slashCommandItems.length > 0 ? (
            <div className="mb-1">
              <div className="px-2.5 py-1 text-[10.5px] font-medium text-mute">常用指令</div>
              {slashCommandItems.map((item) => {
                const idx = slashMatches.indexOf(item)
                const active = idx === safeSlashIndex
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    disabled={item.disabled}
                    onMouseEnter={() => setActiveSlashIndex(idx)}
                    onMouseDown={(e) => { e.preventDefault(); applySlash(item) }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${active ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
                  >
                    {renderSlashIcon(item)}
                    <span className="w-24 shrink-0 font-mono text-[12px] font-medium text-ink">/{item.name}</span>
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-mute">{item.description}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
          {slashSkillItems.length > 0 ? (
            <div>
              <div className="px-2.5 py-1 text-[10.5px] font-medium text-mute">技能</div>
              {slashSkillItems.map((item) => {
                const idx = slashMatches.indexOf(item)
                const active = idx === safeSlashIndex
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setActiveSlashIndex(idx)}
                    onMouseDown={(e) => { e.preventDefault(); applySlash(item) }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${active ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
                  >
                    {renderSlashIcon(item)}
                    <span className="min-w-24 shrink-0 font-mono text-[12px] font-medium text-ink">/{item.name}</span>
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-mute">{item.description}</span>
                    <span className="shrink-0 rounded bg-sunk px-1.5 py-px text-[10.5px] text-mute">{SKILL_SOURCE_LABEL[item.source] ?? item.source}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
      </ComposerMenuPopover>
      <ComposerMenuPopover
        anchorRef={wrapRef}
        open={showMentionMenu}
        label="引用项目文件"
        maxHeight={256}
        onClose={() => { if (mentionTrigger) setMentionDismissedAt(mentionTrigger.start) }}
      >
          {mentionMatches.map((item, idx) => {
            const active = idx === safeMentionIndex
            const isDir = item.kind === "dir"
            const isTable = !isDir && DATA_TABLE_RE.test(item.path)
            const { base, dir } = splitPathParts(item.path)
            return (
              <button
                key={`${item.source}:${item.kind}:${item.path}`}
                type="button"
                role="option"
                aria-selected={active}
                onMouseEnter={() => setActiveMentionIndex(idx)}
                onMouseDown={(e) => { e.preventDefault(); applyMention(item, "insert") }}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${active ? "bg-hover text-ink" : "text-soft hover:bg-hover hover:text-ink"}`}
              >
                {isDir ? <Folder size={13} aria-hidden className="shrink-0 text-accent" /> : isTable ? <FileSpreadsheet size={13} aria-hidden className="shrink-0 text-mute" /> : <FileText size={13} aria-hidden className="shrink-0 text-mute" />}
                <span className="min-w-0 truncate font-mono text-[12px] text-ink" title={item.path}>
                  {renderHighlightedBase(base, mentionTrigger?.query ?? "")}
                  {isDir ? "/" : ""}
                </span>
                {dir ? <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-mute">{dir}</span> : <span className="flex-1" />}
                <span className={`shrink-0 rounded px-1.5 py-px text-[10.5px] ${item.source === "input" ? "bg-ok-soft text-ok" : "bg-sunk text-mute"}`}>
                  {item.source === "input" ? "已载入" : "工作目录"}
                </span>
                {!isDir ? <span className="num tabular-nums shrink-0 text-[11px] text-mute">{formatBytes(item.size)}</span> : null}
              </button>
            )
          })}
      </ComposerMenuPopover>
      {queued.length && threadId ? (
        <div role="region" aria-label={tr(lang, "待发队列", "Queued messages")} className="rounded-t-[23px] border-b border-line/80 bg-sunk/55 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2 text-[11.5px] text-mute">
            <span className="inline-flex items-center gap-1.5 font-medium text-soft">
              <Clock size={12} aria-hidden className="text-accent" />
              {tr(lang, `待发队列 · ${queued.length} 条`, `Queued · ${queued.length}`)}
            </span>
            <span>{running ? tr(lang, "本轮完成后自动依次发出", "Sends automatically when current run completes") : tr(lang, "可点击立即发送或编辑", "Send now or edit")}</span>
          </div>
          <ul className="space-y-1">
            {queued.map((item, idx) => (
              <li key={item.id} className="flex items-center gap-1.5 rounded-lg border border-line/70 bg-card/80 px-2.5 py-1 text-xs">
                <span className="num shrink-0 text-[11px] text-mute">{idx + 1}.</span>
                {item.images?.length ? <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-sunk px-1 py-px text-[10.5px] text-mute"><ImageIcon size={10} aria-hidden />{item.images.length}</span> : null}
                <span className="min-w-0 flex-1 truncate text-ink" title={item.text || tr(lang, "图片消息", "Image prompt")}>{item.text || tr(lang, "图片消息", "Image prompt")}</span>
                {running && !waiting ? (
                  <button type="button" onClick={() => void steerQueuedNow(threadId, item.id)}
                    title={tr(lang, "转为运行中补充，立即送入当前步骤", "Send immediately as an active follow-up")}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft">
                    <CornerDownLeft size={11} aria-hidden />{tr(lang, "立即补充", "Steer")}
                  </button>
                ) : !running && !waiting && idx === 0 ? (
                  <button type="button" onClick={() => void sendNextQueuedNow(threadId)}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft">
                    <Play size={11} aria-hidden />{tr(lang, "立即发送", "Send")}
                  </button>
                ) : null}
                <button type="button" aria-label={tr(lang, "编辑排队内容", "Edit queued message")} onClick={() => {
                  if (composerImages.length + (item.images?.length ?? 0) > 4) {
                    fail(new Error(tr(lang, "当前附图与待编辑消息附图合计超过 4 张，请先移除部分图片", "Combined images exceed 4; remove some images first")))
                    return
                  }
                  const popped = editQueued(threadId, item.id)
                  if (popped !== undefined) {
                    if (popped.text) {
                      const next = text.trim() ? `${text}\n${popped.text}` : popped.text
                      setText(next)
                      saveComposerDraft(draftKey, next)
                    }
                    if (popped.images?.length) restoreAttachedImages(popped.images)
                    if (popped.skills?.length) for (const s of popped.skills) addComposerSkill(s)
                    setTimeout(() => { const a = area.current; if (a) { a.focus(); a.setSelectionRange(a.value.length, a.value.length) } }, 0)
                  }
                }}
                  className="grid size-5 shrink-0 place-items-center rounded text-mute hover:bg-hover hover:text-ink">
                  <Pencil size={11} aria-hidden />
                </button>
                <button type="button" aria-label={tr(lang, "移除排队内容", "Remove queued message")} onClick={() => removeQueued(threadId, item.id)}
                  className="grid size-6 shrink-0 place-items-center rounded text-mute hover:bg-hover hover:text-ink max-lg:min-h-9 max-lg:min-w-9">
                  <X size={12} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {inputs.length || uploading.length ? (
        <div className="thin-scroll flex gap-1.5 overflow-x-auto px-3 pt-2.5">
          {inputs.map((f) => (
            <span key={f.path} title={f.path} className={chip}>
              <FileSpreadsheet size={13} className="shrink-0" />
              <button type="button" onClick={() => openCanvas("data")} title="点击查看数据画像" className="min-w-0 truncate text-left hover:text-ink">{f.path}</button>
              {f.read?.status === "profiling" ? <span className="flex shrink-0 items-center gap-1 text-mute"><LoaderCircle size={12} className="spin" />解析中</span> : null}
              {f.read?.status === "needs_confirmation" ? <button type="button" onClick={() => { if (workspaceId) setConfirming({ ws: workspaceId, name: f.path }) }} className="flex shrink-0 items-center gap-0.5 rounded bg-warn-soft px-1 font-medium text-warn"><AlertTriangle size={11} />待确认</button> : null}
              {f.read?.status === "confirmed" ? <button type="button" aria-label={`查看读取方式：${f.path}`} title={`已确认读取方式（工作表「${f.read.sheet}」），点击查看或修改`} onClick={() => { if (workspaceId) setConfirming({ ws: workspaceId, name: f.path }) }} className="shrink-0 text-ok"><CheckCircle2 size={12} /></button> : null}
              {f.read?.status === "failed" ? (
                <button
                  type="button"
                  onClick={() => { if (workspaceId) setFailedFile({ ws: workspaceId, path: f.path, error: f.read?.error }) }}
                  title={tidyPaths(f.read.error ?? "") || tr(lang, "查看无法读取原因", "Inspect read error")}
                  className="flex shrink-0 items-center gap-0.5 rounded bg-danger-soft px-1 font-medium text-danger hover:opacity-85"
                >
                  <AlertTriangle size={11} aria-hidden />{tr(lang, "无法读取", "Unreadable")}
                </button>
              ) : null}
              <button type="button" aria-label={`移除数据：${f.path}`} onClick={() => { if (workspaceId) setRemoving({ ws: workspaceId, path: f.path }) }} className="-mr-1.5 -my-1 grid size-6 shrink-0 place-items-center rounded text-mute hover:bg-hover hover:text-ink max-lg:min-h-9 max-lg:min-w-9"><X size={12} aria-hidden /></button>
            </span>
          ))}
          {uploading.map((n, i) => <span key={n + i} className={chip}><LoaderCircle size={13} className="spin shrink-0" /><span className="truncate">{n}</span></span>)}
        </div>
      ) : null}
      {composerImages.length ? (
        <div className="flex flex-wrap gap-2 px-3 pt-2.5" aria-label={tr(lang, "待发送图片", "Attached images")}>
          {composerImages.map((img) => (
            <div key={img.id} className="group relative size-14 overflow-hidden rounded-xl border border-line bg-sunk">
              <img src={img.dataUrl} alt={img.name} className="size-full object-cover" />
              <button
                type="button"
                aria-label={tr(lang, `移除图片：${img.name}`, `Remove image: ${img.name}`)}
                onClick={() => removeAttachedImage(img.id)}
                className="absolute top-0.5 right-0.5 grid size-5 place-items-center rounded-full bg-bg/85 text-ink shadow-xs hover:bg-bg"
              >
                <X size={11} aria-hidden />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {hasHeaderPills ? (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5" aria-label={tr(lang, "已挂载模式与技能", "Active mode and skills")}>
          {planMode && !isManaged ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent">
              <ClipboardList size={12} aria-hidden />
              <span>本轮先出方案</span>
              <button
                type="button"
                aria-label="取消本轮先出方案"
                onClick={() => setPlanMode(false)}
                className="-mr-0.5 rounded-full p-0.5 hover:bg-accent/15"
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          ) : null}
          {composerSkills.map((skillName) => (
            <span key={skillName} className="inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent">
              <Zap size={11} aria-hidden />
              <span className="font-mono">{skillName}</span>
              <button
                type="button"
                aria-label={`移除技能：${skillName}`}
                onClick={() => removeComposerSkill(skillName)}
                className="-mr-0.5 rounded-full p-0.5 hover:bg-accent/15"
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <textarea ref={area} rows={1} autoFocus={autoFocus} value={text} aria-label={tr(lang, "研究问题", "Research question")} placeholder={placeholder}
        onChange={(e) => {
          const v = e.target.value
          const pos = e.target.selectionStart ?? v.length
          setText(v)
          setCursorPos(pos)
          setActiveMentionIndex(0)
          setActiveSlashIndex(0)
          if (mentionDismissedAt !== null && pos <= mentionDismissedAt) setMentionDismissedAt(null)
          if (slashDismissedAt !== null && pos <= slashDismissedAt) setSlashDismissedAt(null)
          saveComposerDraft(draftKey, v)
        }}
        onClick={(e) => { setCursorPos(e.currentTarget.selectionStart ?? text.length) }}
        onKeyUp={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
            setCursorPos(e.currentTarget.selectionStart ?? text.length)
          }
        }}
        onSelect={(e) => { setCursorPos(e.currentTarget.selectionStart ?? text.length) }}
        onPaste={(e) => {
          const files = [...(e.clipboardData?.files ?? [])].filter(isImageFile)
          if (files.length) {
            if (!e.clipboardData?.getData("text/plain")) e.preventDefault()
            void attachImages(files)
          }
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (showSlashMenu) {
            if (e.key === "ArrowDown") {
              e.preventDefault()
              setActiveSlashIndex((i) => (i + 1) % slashMatches.length)
              return
            }
            if (e.key === "ArrowUp") {
              e.preventDefault()
              setActiveSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length)
              return
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
              e.preventDefault()
              const picked = slashMatches[safeSlashIndex]
              if (picked) applySlash(picked)
              return
            }
            if (e.key === "Escape") {
              e.preventDefault()
              if (slashTrigger) setSlashDismissedAt(slashTrigger.start)
              return
            }
          }
          if (showMentionMenu) {
            if (e.key === "ArrowDown") {
              e.preventDefault()
              setActiveMentionIndex((i) => (i + 1) % mentionMatches.length)
              return
            }
            if (e.key === "ArrowUp") {
              e.preventDefault()
              setActiveMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length)
              return
            }
            if (e.key === "Tab") {
              e.preventDefault()
              const picked = mentionMatches[safeMentionIndex]
              if (picked) applyMention(picked, picked.kind === "dir" ? "drill" : "insert")
              return
            }
            if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault()
              const picked = mentionMatches[safeMentionIndex]
              if (picked) applyMention(picked, "insert")
              return
            }
            if (e.key === "Escape") {
              e.preventDefault()
              if (mentionTrigger) setMentionDismissedAt(mentionTrigger.start)
              return
            }
          }
          if (
            e.key === "Escape"
            && !showSlashMenu
            && !showMentionMenu
            && !text.trim()
            && composerImages.length === 0
            && !!pendingRecall
            && (!pendingRecall.threadId || pendingRecall.threadId === threadId)
            && !document.querySelector("[role=dialog], [role=menu], [role=listbox]")
          ) {
            e.preventDefault()
            const recalled = recallPendingTurn()
            if (recalled) {
              setText(recalled.text)
              saveComposerDraft(getCurrentComposerDraftKey(), recalled.text)
              requestAnimationFrame(() => area.current?.focus())
            }
            return
          }
          if (e.key === "Backspace" && composerSkills.length > 0) {
            const start = e.currentTarget.selectionStart ?? 0
            const end = e.currentTarget.selectionEnd ?? 0
            if (start === 0 && end === 0) {
              e.preventDefault()
              removeComposerSkill(composerSkills[composerSkills.length - 1]!)
              return
            }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault()
            const alt: BusySend = busySend === "queue" ? "steer" : "queue"
            void submit(e.metaKey || e.ctrlKey ? alt : busySend)
          }
        }}
        className="ks-composer-input block w-full resize-none bg-transparent px-4 pt-3 pb-1.5 text-[15px] leading-relaxed outline-none placeholder:text-mute" />
      <div className="relative flex items-center gap-1 px-2 pb-2">
        <input ref={file} type="file" multiple hidden accept=".csv,.tsv,.xlsx,.xlsm,.xls,.dta,.sav,.zsav,.parquet,.pq,.pdf,.docx,.txt,.json,.do,.png,.jpg,.jpeg,.webp,.gif" onChange={(e) => { const picked = [...(e.target.files ?? [])]; e.currentTarget.value = ""; if (picked.length) handleFiles(picked) }} />
        <button aria-label={tr(lang, "上传数据", "Upload data")} title={tr(lang, "添加数据或图片（也可以拖进窗口或直接粘贴截图）", "Add data or images (drag & drop or paste)")} onClick={() => { if (!ready && hasWorkspaces) { requestProjectSelection(); return } file.current?.click() }} className="grid size-8 place-items-center rounded-lg text-soft hover:bg-hover hover:text-ink"><Plus size={17} /></button>
        {compactingHere ? (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-mute">
            <LoaderCircle size={12} className="spin" aria-hidden />{tr(lang, "正在压缩上下文…", "Compacting…")}
          </span>
        ) : showCompactDone ? (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-ok">
            <CheckCircle2 size={12} aria-hidden />{tr(lang, "已压缩上下文", "Context compacted")}
          </span>
        ) : null}
        <span className="ml-auto" />
        <ContextWindowRing />
        {!waiting ? <ModelChip /> : null}
        {running ? <button aria-label={tr(lang, "停止", "Stop")} title={tr(lang, "停止本轮研究", "Stop current run")} onClick={() => void stop()} className="grid size-8 place-items-center rounded-full border border-line text-ink transition-all duration-100 ease-out hover:bg-hover active:scale-[0.98] motion-reduce:active:scale-100"><Square size={11} fill="currentColor" /></button> : null}
        {!running || hasContent ? (
          <button aria-label={sendLabel} title={!ready ? tr(lang, "选择一个项目开始研究", "Select a project to start") : running ? (busySend === "queue" ? tr(lang, "加入待发队列（⌘/Ctrl+Enter 立即补充）", "Add to queue (⌘/Ctrl+Enter to steer now)") : tr(lang, "发送补充（⌘/Ctrl+Enter 排队发送）", "Send follow-up (⌘/Ctrl+Enter to queue)")) : sendLabel}
            disabled={!hasContent || busy || sending || uploading.length > 0 || (running && waiting) || (!running && hasBlockingRead)} onClick={() => void submit()}
            className="grid size-8 place-items-center rounded-full bg-ink text-bg transition-all duration-100 ease-out hover:opacity-85 active:scale-[0.98] disabled:opacity-25 disabled:active:scale-100 motion-reduce:active:scale-100">
            {running && busySend === "queue" ? <Clock size={15} /> : <ArrowUp size={17} />}
          </button>
        ) : null}
      </div>
      {activeConfirming ? <ReadConfirm name={activeConfirming} onClose={() => setConfirming(undefined)} /> : null}
      {activeFailedFile ? <FailedReadDialog path={activeFailedFile.path} error={activeFailedFile.error} lang={lang} onClose={() => setFailedFile(undefined)} /> : null}
      {activeRemoving ? <Dialog title={`移除「${activeRemoving}」？`} message="仅从当前项目的输入列表移除，电脑上的原文件不会被删除。已有研究的程序如果读取它，重跑时会失败。" confirm="移除" danger onSubmit={() => removeInput(activeRemoving)} onClose={() => setRemoving(undefined)} /> : null}
    </div>
  )
}
