import { BadgeCheck, Check, ChevronRight, CircleCheck, CircleX, Copy, FileEdit, GitBranch, ListChecks, LoaderCircle, Package, Pencil, Play, ShieldCheck, Terminal, TriangleAlert, X } from "lucide-react"
import { memo, useEffect, useId, useRef, useState } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import type { Delivery, ReproStatus } from "../../../../packages/contract/src"
import { commandKind, groupTitle, liveActionText, reasoningPreview, type StepKind } from "../display"
import { tidyPaths, whereLabel } from "../hygiene"
import { tr, useLang, usePrefs, type Language } from "../prefs"
import { clearFocusStep, executePlan, focusStep, forkAt, isSafeImageDataUrl, openCanvas, setDraft, useStore, type Item } from "../store"

const plugins = [remarkGfm]
const NUMERIC_CELL_RE = /^[+\-\u2212]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+\-\u2212]?\d+)?%?(?:\s*\([^)]+\))?$/
function extractCellText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return ""
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractCellText).join("")
  if (typeof node === "object" && "props" in node) {
    return extractCellText((node as { props?: { children?: React.ReactNode } }).props?.children)
  }
  return ""
}
export function isNumericCell(node: React.ReactNode): boolean {
  const text = extractCellText(node).trim()
  return text.length > 0 && NUMERIC_CELL_RE.test(text)
}
function MdTd({ children, className, style, node: _node, ...rest }: React.ComponentPropsWithoutRef<"td"> & { node?: unknown }) {
  const numeric = !style?.textAlign && isNumericCell(children)
  return (
    <td
      {...rest}
      style={numeric ? { ...style, textAlign: "right" } : style}
      className={[className, numeric ? "num" : undefined].filter(Boolean).join(" ") || undefined}
    >
      {children}
    </td>
  )
}
const mdBaseComponents = { td: MdTd }
const mdReadOnlyComponents = {
  td: MdTd,
  a: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  img: ({ alt }: { alt?: string }) => <span>{alt}</span>,
}
export const Md = memo(({ text, live }: { text: string; live?: boolean }) => {
  const readOnly = useStore((s) => s.readOnlyDemo)
  return <div className={`prose-ks min-w-0${live ? " live" : ""}`}><Markdown remarkPlugins={plugins} components={readOnly ? mdReadOnlyComponents : mdBaseComponents}>{text}</Markdown></div>
})

export const REPRO: Record<ReproStatus, { label: string; cls: string }> = {
  reproduced: { label: "已复现", cls: "bg-ok-soft text-ok" },
  mismatch: { label: "复现不一致", cls: "bg-danger-soft text-danger" },
  failed: { label: "复现失败", cls: "bg-danger-soft text-danger" },
  not_comparable: { label: "无法比较", cls: "bg-warn-soft text-warn" },
  not_requested: { label: "未做复现检查", cls: "bg-hover text-soft" },
}

const REPRO_EN: Record<ReproStatus, string> = {
  reproduced: "Reproduced",
  mismatch: "Mismatch",
  failed: "Failed",
  not_comparable: "Not comparable",
  not_requested: "Not checked",
}

/** 根据复现状态与来源凭证（managed / script_reproduced / 旧交付）计算极简状态标签。 */
export function deliveryReproBadge(
  delivery: Pick<Delivery, "provenance" | "reproduction">,
  lang: Language = "zh",
): { label: string; cls: string } {
  const status: ReproStatus = delivery.reproduction?.status ?? "not_requested"
  const base = REPRO[status] ?? REPRO.not_requested
  if (status === "reproduced") {
    if (delivery.provenance === "managed") {
      return { label: tr(lang, "受管零 Shell 已复现", "Managed · Reproduced"), cls: base.cls }
    }
    if (delivery.provenance === "script_reproduced") {
      return { label: tr(lang, "脚本重放已复现", "Script · Reproduced"), cls: base.cls }
    }
    return { label: tr(lang, base.label, REPRO_EN.reproduced), cls: base.cls }
  }
  return { label: tr(lang, base.label, REPRO_EN[status] ?? REPRO_EN.not_requested), cls: base.cls }
}

/** 极简来源凭证标签组件：复用统一的文案与色板令牌。 */
export function DeliveryProvenanceBadge({
  delivery,
  className = "rounded px-1.5 py-px text-[11px] font-medium",
}: {
  delivery: Pick<Delivery, "provenance" | "reproduction">
  className?: string
}) {
  const lang = useLang()
  const r = deliveryReproBadge(delivery, lang)
  return <span className={`shrink-0 ${className} ${r.cls}`}>{r.label}</span>
}

function formatCheckedAt(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return ""
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const CROSS_CHECK_HOST_PATH_RE =
  /(?<![A-Za-z0-9_.-])(?:(?:\/Users|\/home|\/tmp|\/var|\/private)(?=\/|\\|$)[^\s"'`()<>,;]*|[A-Za-z]:[\\/][^\s"'`()<>,;]*)/g

/** 极简独立复算徽标：当且仅当 verification === "verified" 时展示，其余状态严格不渲染任何噪音。 */
export function CrossCheckBadge({
  delivery,
}: {
  delivery?: Pick<Delivery, "verification" | "verificationSummary">
}) {
  const lang = useLang()
  const detailId = useId()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const verified = delivery?.verification === "verified"
  const summary = verified ? delivery?.verificationSummary : undefined

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    const onPointer = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener("keydown", onKey)
    document.addEventListener("pointerdown", onPointer)
    return () => {
      window.removeEventListener("keydown", onKey)
      document.removeEventListener("pointerdown", onPointer)
    }
  }, [open])

  if (!verified) return null
  const scrub = (raw: string): string => tidyPaths(raw).replace(CROSS_CHECK_HOST_PATH_RE, "<path>")
  const rawNote = summary?.note?.trim()
  const sanitizedNote = rawNote ? scrub(rawNote) : ""
  const rawOracleId = summary?.oracleId?.trim()
  const sanitizedOracleId = rawOracleId ? scrub(rawOracleId) : ""
  const title = sanitizedNote || tr(lang, "纯 NumPy/SciPy 独立复算一致", "Independently verified via NumPy/SciPy")
  const checkedAtText = formatCheckedAt(summary?.checkedAt)

  return (
    <span ref={wrapRef} className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        title={title}
        aria-expanded={open}
        aria-controls={open && summary ? detailId : undefined}
        data-oracle-id={sanitizedOracleId || undefined}
        data-checked-at={summary ? String(summary.checkedAt) : undefined}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-ok/30 bg-ok-soft px-2 py-px text-[11px] font-medium whitespace-nowrap text-ok hover:opacity-90"
      >
        <ShieldCheck size={11} aria-hidden className="shrink-0" />
        <span>{tr(lang, "跨库独立复算一致", "Cross-checked")}</span>
      </button>
      {open && summary ? (
        <span
          id={detailId}
          role="tooltip"
          data-cross-check-detail=""
          className="absolute top-full left-1/2 z-30 mt-1.5 block w-60 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-lg border border-line bg-card p-2.5 text-left text-[11.5px] leading-relaxed font-normal whitespace-normal text-ink shadow-pop"
        >
          <span className="block font-medium text-ink">{tr(lang, "独立复算核对", "Cross-check detail")}</span>
          <span className="mt-1 block text-soft">
            {tr(lang, "复算器", "Oracle")}：<span className="font-mono text-ink">{sanitizedOracleId}</span>
          </span>
          {checkedAtText ? (
            <span className="block text-soft">
              {tr(lang, "复算时间", "Checked at")}：<span className="num text-ink">{checkedAtText}</span>
            </span>
          ) : null}
          {sanitizedNote ? (
            <span className="mt-1 block break-words text-soft">{sanitizedNote}</span>
          ) : null}
        </span>
      ) : null}
    </span>
  )
}

/** Codex 把命令包成 `/bin/zsh -lc "..."`，展示时还原成用户可读的原命令。 */
export function displayCommand(raw: string) {
  const m = /^\S*\/(?:ba|z)?sh -l?c (.*)$/s.exec(raw)
  if (!m) return raw
  const body = m[1]!
  if (body.startsWith('"') && body.endsWith('"')) return body.slice(1, -1).replace(/\\(["\\$`])/g, "$1")
  if (body.startsWith("'") && body.endsWith("'")) return body.slice(1, -1).replaceAll("'\\''", "'")
  return body
}
export const reasoningText = (i: Item) => {
  const fromFields = [...(i.content ?? []), ...(i.summary ?? [])]
    .map((x: any) => (typeof x === "string" ? x : x?.text ?? ""))
    .filter((s: string) => s.length > 0)
    .join("\n\n")
  if (fromFields.trim()) return fromFields
  return typeof i.liveReasoning === "string" && i.liveReasoning.trim() ? i.liveReasoning : ""
}
export const stepFailed = (i: Item) => (i.type === "commandExecution" && i.status !== "inProgress" && (i.status === "failed" || (i.exitCode ?? 0) !== 0)) || (i.type === "dynamicToolCall" && i.success === false)
const TOOL_LABEL: Record<string, { ok: string; fail: string }> = {
  research_deliver: { ok: "完成交付校验", fail: "交付未通过校验" },
  research_spec: { ok: "提交主规格卡，等你确认", fail: "主规格卡未通过" },
  research_inspect: { ok: "只读检查数据结构与合并键", fail: "数据只读检查未完成" },
  research_run: { ok: "运行固定规格估计", fail: "固定规格估计未完成" },
  research_report: { ok: "生成论文表图", fail: "生成论文表图未完成" },
  research_dictionary: { ok: "读取或更新数据字典", fail: "数据字典读取未完成" },
  research_state: { ok: "核对研究事实摘要", fail: "研究事实读取未完成" },
  research_methods: { ok: "检索本地方法包", fail: "本地方法包检索未完成" },
  research_packages: { ok: "Python 扩展包", fail: "Python 扩展包安装未完成" },
}
function toolStepText(tool: unknown, failed: boolean) {
  const entry = TOOL_LABEL[String(tool ?? "")]
  if (entry) return failed ? entry.fail : entry.ok
  return failed ? "研究步骤未完成" : "执行研究步骤"
}
/** 从失败工具步骤的结果条目中提取去敏后的可读错误信息。 */
export function toolFailureDetail(item: Item): string | undefined {
  if (item.type !== "dynamicToolCall" || item.success !== false) return undefined
  const chunks: string[] = []
  const items = Array.isArray(item.contentItems) ? item.contentItems : Array.isArray(item.result?.contentItems) ? item.result.contentItems : []
  for (const entry of items) {
    if (typeof entry === "string" && entry.trim()) chunks.push(entry)
    else if (entry && typeof entry === "object" && typeof entry.text === "string" && entry.text.trim()) chunks.push(entry.text)
  }
  if (!chunks.length) {
    if (typeof item.result === "string" && item.result.trim()) chunks.push(item.result)
    else if (item.result && typeof item.result === "object") {
      const msg = typeof item.result.error === "string" ? item.result.error : typeof item.result.message === "string" ? item.result.message : ""
      if (msg.trim()) chunks.push(msg)
    }
  }
  const raw = chunks.join("\n").trim()
  if (!raw) return undefined
  let message = raw
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.error === "string" && parsed.error.trim()) message = parsed.error
        else if (typeof parsed.message === "string" && parsed.message.trim()) message = parsed.message
      }
    } catch { /* 非完整 JSON 时保留原文，避免丢失失败上下文。 */ }
  }
  const cleaned = tidyPaths(message).trim()
  return cleaned || undefined
}
const secs = (ms?: number) => (ms ? `${(ms / 1000).toFixed(1)}s` : "")
/** 命令的动词：让过程读起来像“在做什么”，而不是一串 shell。 */
const VERB = { look: "查看", run: "运行", organize: "整理", exec: "执行" } as const
const verb = (cmd: string) => VERB[commandKind(cmd)]
/** 一个过程步骤属于哪一类（思考不算操作，返回 undefined）：过程组收起后的标题按它来写。 */
function stepKind(i: Item): StepKind | undefined {
  if (i.type === "commandExecution") return commandKind(displayCommand(String(i.command ?? "")))
  if (i.type === "fileChange") return "edit"
  if (i.type === "dynamicToolCall") return i.tool === "research_deliver" ? "deliver" : i.tool === "research_spec" ? "spec" : "tool"
  return undefined
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500) } catch { /* 剪贴板不可用时保持原状 */ } }
  return <button aria-label={done ? "已复制" : "复制回答"} title="复制 Markdown" onClick={() => void copy()} className="grid size-7 place-items-center rounded-md text-mute hover:bg-hover hover:text-ink">{done ? <Check size={14} /> : <Copy size={14} />}</button>
}

/** 可滚动的输出区必须能用键盘聚焦（否则键盘用户没法滚动查看长输出），并有名称。 */
const Pre = ({ text, label = "命令输出" }: { text: string; label?: string }) => {
  const lines = text.split("\n").length
  return <>
    <pre tabIndex={0} role="group" aria-label={label} className="thin-scroll max-h-72 overflow-auto rounded-lg border border-line bg-sunk px-3 py-2 font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap text-soft">{text}</pre>
    {lines > 15 ? <p className="mt-1 text-xs text-mute">共 {lines} 行，在框内滚动查看</p> : null}
  </>
}

/** 一行过程：图标 · 动词 · 命令 · 用时；可展开看输出。 */
const Step = memo(function Step({ item, live }: { item: Item; live: boolean }) {
  const [open, setOpen] = useState(false); const [flash, setFlash] = useState(false); const box = useRef<HTMLDivElement>(null)
  const compact = usePrefs((p) => p.steps === "compact") // 设置里选了“紧凑”：已完成的思考不露出预览
  // 结果卡点“查看这一步”：展开、滚到可见、高亮一下；处理完就清掉，之后重新挂载不会再滚。
  const focus = useStore((s) => (s.focusStep?.id === item.id ? s.focusStep.seq : 0))
  useEffect(() => {
    if (!focus) return
    setOpen(true); setFlash(true); box.current?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })
    const t = setTimeout(() => { setFlash(false); clearFocusStep(focus) }, 1800); return () => clearTimeout(t)
  }, [focus])
  let icon: React.ReactNode; let label: React.ReactNode; let body: React.ReactNode = null; let tone = "text-soft"
  switch (item.type) {
    case "reasoning": {
      const text = reasoningText(item); if (!text) return null
      const first = reasoningPreview(tidyPaths(text), live) // 只取一行预览；过长由下面的省略号截断
      icon = <span className={`block size-1.5 rounded-full bg-mute ${live ? "pulse-dot" : ""}`} />
      label = <><span className={live ? "shimmer" : "text-mute"}>{live ? "思考中" : "思考过程"}</span>{open || !first || (compact && !live) ? null : <span className="ml-2 text-mute">{first}</span>}</>
      body = <Pre text={tidyPaths(text)} label="思考过程原文" />; break
    }
    case "commandExecution": {
      const running = item.status === "inProgress"; const failed = stepFailed(item); const cmd = tidyPaths(displayCommand(String(item.command ?? ""))); const where = whereLabel(item.cwd)
      icon = running ? <LoaderCircle size={13} className="spin text-accent" /> : failed ? <CircleX size={13} className="text-danger" /> : <Terminal size={13} className="text-mute" />
      if (failed) tone = "text-danger"
      label = <><span className={running ? "shimmer font-medium" : "font-medium"}>{verb(cmd)}</span><span className="ml-2 font-mono text-[12.5px]">{cmd}</span>
        {failed ? <span className="ml-2">失败 · 退出码 {item.exitCode ?? "未知"}</span> : null}{!running && item.durationMs ? <span className="num ml-2 text-mute">{secs(item.durationMs)}</span> : null}</>
      body = <>{where ? <p className="mb-1 text-xs text-mute">在{where}运行</p> : null}{item.aggregatedOutput ? <Pre text={tidyPaths(item.aggregatedOutput)} /> : <p className="text-xs text-mute">{running ? "运行中…" : "没有输出"}</p>}</>; break
    }
    case "fileChange": {
      const files = (item.changes ?? []).map((c: any) => c.path?.split("/").pop()).filter(Boolean)
      icon = <FileEdit size={13} className="text-mute" />; label = <><span className="font-medium">修改</span><span className="ml-2 font-mono text-[12.5px]">{files.join("、") || "文件"}</span></>; break
    }
    case "dynamicToolCall": {
      const failed = item.success === false
      const detail = toolFailureDetail(item)
      icon = <Package size={13} />; tone = failed ? "text-danger" : "text-soft"
      label = toolStepText(item.tool, failed)
      if (detail) body = <Pre text={detail} label="失败原因" />
      break
    }
    default: return null
  }
  return (
    <div ref={box} data-step-id={item.id} className={`text-[13px] ${flash ? "rounded-md bg-accent-soft transition-colors" : ""}`}>
      <button disabled={!body} onClick={() => setOpen(!open)} aria-expanded={body ? open : undefined}
        className={`group flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left enabled:hover:bg-hover disabled:cursor-default ${tone}`}>
        <span className="grid size-4 shrink-0 place-items-center">{icon}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {body ? <ChevronRight size={13} className={`shrink-0 text-mute transition group-hover:opacity-100 ${open ? "rotate-90 opacity-100" : (item.type === "dynamicToolCall" || item.type === "reasoning") ? "opacity-70" : "opacity-0"}`} /> : null}
      </button>
      {open && body ? <div className="rise mt-1 mb-1.5 ml-7 min-w-0">{body}</div> : null}
    </div>
  )
})

const isStep = (i: Item) => ["reasoning", "commandExecution", "fileChange"].includes(i.type) || (i.type === "dynamicToolCall" && !(i.tool === "research_deliver" && i.success !== false))
export type Block = { kind: "steps"; id: string; turnId?: string; items: Item[] } | { kind: "item"; id: string; turnId?: string; item: Item } | { kind: "delivery"; id: string; turnId?: string; item: Item; index: number }

/** 把连续的过程步骤并成一组：进行中逐行展开，结束后收成一行。 */
export function buildBlocks(items: Item[]): Block[] {
  const out: Block[] = []; let deliveries = 0
  for (const item of planLast(items)) {
    if (isStep(item)) {
      const last = out.at(-1)
      if (last?.kind === "steps" && last.turnId === item.turnId) last.items.push(item); else out.push({ kind: "steps", id: item.id, turnId: item.turnId, items: [item] })
    } else if (item.type === "dynamicToolCall") out.push({ kind: "delivery", id: item.id, turnId: item.turnId, item, index: deliveries++ })
    else out.push({ kind: "item", id: item.id, turnId: item.turnId, item })
  }
  return out
}
/** 方案（plan 条目）在 Codex 记录里可能排在方案外那句说明之前；显示时放到同一回合的末尾，读起来是“说明 → 方案 → 按此执行”。 */
function planLast(items: Item[]): Item[] {
  if (!items.some((i) => i.type === "plan")) return items
  const out: Item[] = []; let held: Item[] = []; let turn: string | undefined
  for (const i of items) {
    if (i.turnId !== turn) { out.push(...held); held = []; turn = i.turnId }
    if (i.type === "plan") held.push(i); else out.push(i)
  }
  return [...out, ...held]
}
const visibleSteps = (items: Item[]) => items.filter((i) => i.type !== "reasoning" || reasoningText(i))
const LIVE_TAIL = 6

export const StepGroup = memo(function StepGroup({ items, live }: { items: Item[]; live: boolean }) {
  const [toggled, setToggled] = useState<boolean>()
  const [showAll, setShowAll] = useState(false)
  const stepsPref = usePrefs((p) => p.steps)
  const prevStepsPref = useRef(stepsPref)
  useEffect(() => {
    if (prevStepsPref.current !== stepsPref) {
      prevStepsPref.current = stepsPref
      setToggled(undefined)
    }
  }, [stepsPref])
  const detailed = stepsPref === "detailed" // 设置里选了“详细”：始终展开每一步明细
  const compact = stepsPref === "compact" // 设置里选了“紧凑”：已完成的思考不露出预览
  const focus = useStore((s) => (s.focusStep && items.some((i) => i.id === s.focusStep!.id) ? s.focusStep.seq : 0))
  useEffect(() => { if (focus) setToggled(true) }, [focus]) // 结果卡要看的那一步在这一组里：先把这一组展开
  const steps = visibleSteps(items); if (!steps.length) return null
  const open = toggled ?? (live || detailed)
  const failed = steps.filter(stepFailed).length
  const kinds = steps.map(stepKind).filter((k): k is StepKind => !!k)
  const count = kinds.length
  const onlyReasoning = count === 0 && steps.every((s) => s.type === "reasoning")
  const allReasoning = tidyPaths(steps.filter((s) => s.type === "reasoning").map(reasoningText).filter(Boolean).join("\n\n"))
  const preview = allReasoning ? reasoningPreview(allReasoning, live) : ""
  const showPreview = !open && !!preview && (!compact || live)
  const hidden = live && !showAll ? Math.max(0, steps.length - LIVE_TAIL) : 0
  const title = groupTitle(kinds)
  const liveLabel = liveActionText(kinds.at(-1))
  return (
    <div className="-mx-1.5">
      <button aria-expanded={open} onClick={() => setToggled(!open)} className="flex max-w-full min-w-0 items-center gap-2 overflow-hidden rounded-md px-1.5 py-1 text-left text-[13px] text-soft hover:bg-hover hover:text-ink">
        <span className="grid size-4 shrink-0 place-items-center">{live ? <LoaderCircle size={13} className="spin text-accent" /> : failed ? <TriangleAlert size={13} className="text-warn" /> : <CircleCheck size={13} className="text-ok" />}</span>
        <span className={`min-w-0 truncate ${live ? "shimmer" : ""}`}>{live ? liveLabel : title}</span>
        {live ? (steps.length && !onlyReasoning ? <span className="num shrink-0 text-mute">· 第 {steps.length} 步</span> : null) : count ? <span className="num shrink-0 text-mute">· {count} 步</span> : null}
        {failed ? <span className="shrink-0 text-warn">{failed} 步失败</span> : null}
        {showPreview ? <span className="min-w-0 flex-1 truncate text-mute">{preview}</span> : null}
        <ChevronRight size={13} className={`shrink-0 text-mute transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open ? (
        onlyReasoning ? (
          <div className="rise mt-1 mb-1.5 ml-5">
            <Pre text={allReasoning} label="思考过程原文" />
          </div>
        ) : (
          <div className="ml-3.5 border-l border-line pl-2">
            {hidden ? <button onClick={() => setShowAll(true)} className="px-1.5 py-1 text-xs text-mute hover:text-ink">… 前面还有 {hidden} 步</button> : null}
            {steps.slice(hidden).map((i, n, arr) => <Step key={i.id} item={i} live={live && n === arr.length - 1} />)}
          </div>
        )
      ) : null}
    </div>
  )
}, (a, b) => a.live === b.live && a.items.length === b.items.length && a.items.every((x, i) => x === b.items[i]))

/** 对话里的交付卡片内容：可由原生交付条目渲染，也可在刷新后按权威交付记录兜底渲染。 */
export function DeliverySummaryCard({ delivery }: { delivery: Delivery }) {
  return (
    <div className="rise flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-card px-3.5 py-3 shadow-card">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-ok-soft text-ok"><BadgeCheck size={17} /></span>
      <div className="min-w-40 flex-1">
        <p className="text-[13.5px] font-medium break-words">{delivery.title}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-soft">
          <DeliveryProvenanceBadge delivery={delivery} className="rounded px-1.5 py-px font-medium" />
          <CrossCheckBadge delivery={delivery} />
          <span>{delivery.files.length} 个文件</span>
        </p>
      </div>
      <button onClick={() => openCanvas("delivery")} className="rounded-lg border border-line px-3 py-1.5 text-[13px] font-medium hover:bg-hover">查看结果</button>
    </div>
  )
}

/** 对话里的交付卡片：说清标题和复现状态，文件在画布里看。 */
export function DeliveryCard({ item, index }: { item: Item; index: number }) {
  const delivery = useStore((s) => {
    const id = /deliveryId\\*":\\*"([^"\\]+)/.exec(JSON.stringify(item.contentItems ?? ""))?.[1]
    const mine = s.deliveries.filter((d) => d.threadId === s.threadId)
    return mine.find((d) => d.id === id) ?? [...mine].sort((a, b) => a.createdAt - b.createdAt)[index]
  })
  if (!delivery) return <p className="flex items-center gap-2 px-0.5 py-1 text-[13px] text-soft"><LoaderCircle size={13} className="spin text-accent" /><span className="shimmer">正在校验交付，并在干净目录复现</span></p>
  return <DeliverySummaryCard delivery={delivery} />
}

/** 交付闸门的标记：最终回答像估计结果，却没有经过 research_deliver，所以没有复现检查。 */
export const UndeliveredNote = () => (
  <div role="note" className="mt-2 flex items-start gap-2 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
    <TriangleAlert size={14} className="mt-0.5 shrink-0" /><span>这一轮给出了估计结果，但没有走“交付”流程，也没有经过复现检查。不要把它当作可复现的结果。</span>
  </div>
)

/** 方案模式产出的研究方案：流式出现，结束后可以“按此执行”或“修改方案”。 */
function PlanCard({ item, latest }: { item: Item; latest: boolean }) {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const running = useStore((s) => !!s.turnId)
  const text = item.text ?? item.planText ?? ""
  const live = running && latest && item.status !== "completed" && !item.text
  return (
    <section aria-label="研究方案" className="rise overflow-hidden rounded-xl border border-accent/35 bg-card shadow-card">
      <div className="flex items-center gap-2 border-b border-line bg-accent-soft/60 px-3.5 py-2 text-[13px] font-medium text-accent"><ListChecks size={14} />研究方案{live ? <span className="shimmer ml-1 font-normal">正在拟定</span> : null}</div>
      <div className="px-4 py-3"><Md text={text} live={live} /></div>
      {latest && !running && !readOnly ? (
        <div className="flex flex-wrap gap-2 border-t border-line px-3.5 py-2.5">
          <button onClick={() => void executePlan()} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-90"><Play size={13} />按此执行</button>
          <button onClick={() => setDraft("请修改方案：\n")} className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[13px] font-medium hover:bg-hover"><Pencil size={13} />修改方案</button>
        </div>
      ) : null}
    </section>
  )
}

function UserMessage({ item }: { item: Item }) {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const [forking, setForking] = useState(false)
  const content: any[] = Array.isArray(item.content) ? item.content : []
  const text = content.map((c: any) => c?.text ?? "").join("")
  const images = content
    .map((c: any) => (c?.type === "image" && typeof c.url === "string" ? c.url : c?.type === "input_image" ? (typeof c.image_url === "string" ? c.image_url : c.image_url?.url) : undefined))
    .filter(isSafeImageDataUrl)
  const running = useStore((s) => !!s.turnId)
  const canFork = !readOnly && !!item.turnId && !item.optimistic && !item.steer && !running
  const handleFork = async () => {
    if (forking) return
    setForking(true)
    try { await forkAt(item.turnId, text) }
    finally { setForking(false) }
  }
  return (
    <div className="group rise flex min-w-0 flex-col items-end">
      {item.steer ? <span className="mb-1 rounded bg-accent-soft px-1.5 py-px text-[11px] font-medium text-accent">运行中补充</span> : null}
      {images.length ? (
        <div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-2">
          {images.map((src, i) => (
            <img key={i} src={src} alt={`附图 ${i + 1}`} className="max-h-44 max-w-56 rounded-xl border border-line bg-card object-contain shadow-card" />
          ))}
        </div>
      ) : null}
      {text ? <div className="max-w-[85%] rounded-2xl rounded-br-md bg-sunk px-4 py-2.5 text-[15px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</div> : null}
      {canFork ? (
        <button type="button" disabled={forking} aria-label="从这里换个设定重做" title="分叉：保留原研究，从这一步之前开一个新研究，并把问题放进输入框" onClick={() => void handleFork()}
          className="mt-1 flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-mute opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-hover hover:text-ink disabled:opacity-50 max-lg:opacity-70">
          {forking ? <LoaderCircle size={12} className="spin" /> : <GitBranch size={12} />}
          <span className="max-sm:sr-only">{forking ? "正在分叉…" : "换个设定重做"}</span>
        </button>
      ) : null}
    </div>
  )
}

export const ItemView = memo(function ItemView({ item, latest, live }: { item: Item; latest?: boolean; live?: boolean }) {
  switch (item.type) {
    case "userMessage": return <UserMessage item={item} />
    case "agentMessage": {
      if (!item.text) return null
      return <div className="rise group min-w-0"><Md text={item.text} live={live} />{live ? null : <div className="mt-1 -ml-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-60"><CopyButton text={item.text} /></div>}</div>
    }
    case "plan": return <PlanCard item={item} latest={!!latest} />
    case "contextCompaction": return <p className="flex items-center gap-3 py-1 text-xs text-mute"><span className="h-px flex-1 bg-line" />已压缩较早的上下文<span className="h-px flex-1 bg-line" /></p>
    default: return null
  }
})

/** 用户在提问卡片里做出的决定，留在流里一行。 */
/** 被停止的回合末尾的标记。 */
export const StoppedMark = () => <p className="mt-2 flex items-center gap-2 text-xs text-mute"><span className="size-1.5 rounded-sm bg-mute" />已停止</p>
/** 用户消息已发出、模型还没出第一个字时的占位。 */
export const ThinkingLine = () => <p className="flex items-center gap-2 px-0.5 text-[13px]"><span className="pulse-dot size-1.5 rounded-full bg-accent" /><span className="shimmer">正在思考</span></p>

export const DecisionLine = ({ question, answer }: { question: string; answer: string }) => (
  <p className="flex items-start gap-2 px-0.5 text-[13px]"><Check size={14} className="mt-0.5 shrink-0 text-ok" /><span className="min-w-0 break-words"><span className="text-mute">已回答：</span><span className="text-soft">{question}</span><span className="mx-1.5 text-mute">→</span><span className="font-medium">{answer}</span></span></p>
)

export const NoticeBar = ({ level, message, action, onClose }: { level: "warning" | "error"; message: string; action?: { label: string; run: () => void }; onClose: () => void }) => (
  <div role="alert" className={`rise flex items-start gap-2 rounded-lg px-3 py-2 text-[13px] ${level === "error" ? "bg-danger-soft text-danger" : "bg-warn-soft text-warn"}`}>
    <TriangleAlert size={14} className="mt-0.5 shrink-0" /><span className="min-w-0 flex-1 break-words">{message}</span>
    {action ? <button onClick={action.run} className="shrink-0 font-medium underline underline-offset-2">{action.label}</button> : null}
    <button aria-label="关闭提示" onClick={onClose} className="shrink-0 opacity-70 hover:opacity-100"><X size={14} /></button>
  </div>
)
