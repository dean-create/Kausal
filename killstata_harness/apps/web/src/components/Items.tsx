import { BadgeCheck, Check, ChevronRight, CircleCheck, CircleX, Copy, FileEdit, FileText, GitBranch, ListChecks, LoaderCircle, Package, Pencil, Play, Plug, ShieldCheck, Terminal, TriangleAlert, X, Zap } from "lucide-react"
import { isValidElement, memo, useEffect, useId, useRef, useState } from "react"
import Markdown from "react-markdown"
import "katex/dist/katex.min.css"
import rehypeKatex from "rehype-katex"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import type { Delivery, NoticeMeta, ReproStatus, TurnTelemetry } from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"
import { commandKind, groupTitle, liveActionText, reasoningPreview, type StepKind } from "../display"
import { isImeComposing } from "../focus"
import { tidyPaths, whereLabel } from "../hygiene"
import { resolveDeliveryForCard } from "../lib/delivery-binding"
import { prepareMathMarkdown } from "../math"
import { splitMarkdownBlocks } from "../lib/markdown-blocks"
import { MdTable } from "../lib/markdown-table"
import { parseKsProgress } from "../lib/turn-notify"
import { tr, useLang, usePrefs, type Language } from "../prefs"
import { clearFocusStep, editAndForkAt, executePlan, forkAt, isSafeImageDataUrl, openCanvas, openDeliveryReferee, openEvidenceMatrix, setDraft, setPlanMode, triggerDeliveryMonteCarlo, useStore, type Decision, type Item } from "../store"

/** 归一化 Windows `\r\n` 与孤立 `\r` 换行，保留文本语义且无 `\r` 时零分配。 */
export function normalizeLineEndings(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text
}
const remarkPlugins = [remarkGfm, remarkMath]
const rehypePlugins = [[rehypeKatex, { throwOnError: false, strict: false }]] as any
const NUMERIC_CELL_RE = /^[+\-\u2212]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+\-\u2212]?\d+)?%?\*{0,3}(?:\s*\([^)]+\))?$/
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
function CodeBlock({ children, readOnly, node: _node, ...rest }: React.ComponentPropsWithoutRef<"pre"> & { readOnly?: boolean; node?: unknown }) {
  const [copied, setCopied] = useState(false)
  let lang = ""
  if (isValidElement<{ className?: string }>(children)) {
    const cls = children.props.className ?? ""
    const m = /language-([A-Za-z0-9_+-]+)/.exec(cls)
    if (m?.[1]) lang = m[1]
  }
  const codeText = normalizeLineEndings(extractCellText(children)).replace(/\n$/, "")
  const copyCode = async () => {
    try {
      await navigator.clipboard?.writeText(codeText)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* 剪贴板不可用时静默忽略 */ }
  }
  return (
    <div className="ks-code-block">
      <div className="flex items-center justify-between border-b border-line/80 bg-card/60 px-3 py-1 text-[11px] text-mute">
        <span className="font-mono tracking-wide uppercase">{lang || "code"}</span>
        {!readOnly ? (
          <button
            type="button"
            aria-label={copied ? "已复制代码" : "复制代码"}
            onClick={() => void copyCode()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-mute hover:bg-hover hover:text-ink"
          >
            {copied ? <Check size={11} aria-hidden className="text-ok" /> : <Copy size={11} aria-hidden />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        ) : null}
      </div>
      <pre {...rest} tabIndex={0} role="group" aria-label={lang ? `${lang} 代码` : "代码"} className="thin-scroll overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">{children}</pre>
    </div>
  )
}
const mdBaseComponents = {
  td: MdTd,
  pre: (props: React.ComponentPropsWithoutRef<"pre"> & { node?: unknown }) => <CodeBlock {...props} />,
}
const mdReadOnlyComponents = {
  td: MdTd,
  pre: (props: React.ComponentPropsWithoutRef<"pre"> & { node?: unknown }) => <CodeBlock {...props} readOnly />,
  a: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  img: ({ alt }: { alt?: string }) => <span>{alt}</span>,
}
export const MdBlock = memo(function MdBlock({ text, readOnly }: { text: string; readOnly: boolean }) {
  const safeMathText = prepareMathMarkdown(text)
  const components = {
    ...(readOnly ? mdReadOnlyComponents : mdBaseComponents),
    table: (props: React.ComponentPropsWithoutRef<"table"> & { node?: unknown }) => (
      <MdTable {...props} readOnly={readOnly} blockMarkdown={safeMathText} />
    ),
  }
  return (
    <Markdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
      {safeMathText}
    </Markdown>
  )
})
export const Md = memo(({ text, live }: { text: string; live?: boolean }) => {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const blocks = splitMarkdownBlocks(normalizeLineEndings(text))
  return (
    <div className={`prose-ks min-w-0${live ? " live" : ""}`}>
      {blocks.map((block, i) => (
        <MdBlock key={i} text={block} readOnly={readOnly} />
      ))}
    </div>
  )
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
      return { label: tr(lang, "受管已复现", "Managed · Reproduced"), cls: base.cls }
    }
    if (delivery.provenance === "script_reproduced") {
      return { label: tr(lang, "干净重放已复现", "Clean replay · Reproduced"), cls: base.cls }
    }
    return { label: tr(lang, base.label, REPRO_EN.reproduced), cls: base.cls }
  }
  return { label: tr(lang, base.label, REPRO_EN[status] ?? REPRO_EN.not_requested), cls: base.cls }
}

/** 极简来源凭证标签组件：复用统一的文案与色板令牌。 */
export function DeliveryProvenanceBadge({
  delivery,
  className = "rounded-full border border-current/20 px-2 py-px text-[11px] font-medium",
}: {
  delivery: Pick<Delivery, "provenance" | "reproduction">
  className?: string
}) {
  const lang = useLang()
  const r = deliveryReproBadge(delivery, lang)
  return <span className={`shrink-0 ${className} ${r.cls}`}>{r.label}</span>
}

/** 可信度极简短标签：彩色圆点 + 4~8 字自然中文状态 + 悬停完整说明，不露出 L1/L2/L3 内部代号。 */
export function CredibilityBadge({
  delivery,
  hideWhenCrossChecked,
}: {
  delivery?: Pick<Delivery, "credibilityTier" | "credibilityLabel" | "credibilityDetails" | "verification" | "statspai">
  hideWhenCrossChecked?: boolean
}) {
  if (!delivery) return null
  if (hideWhenCrossChecked && delivery.verification === "verified" && delivery.credibilityTier === "L1") return null
  const tier = delivery.credibilityTier
  const label = delivery.credibilityLabel?.trim() ? tidyPaths(delivery.credibilityLabel.trim()) : ""
  if (!tier) {
    if (!label) return null
    return (
      <span className="inline-flex max-w-full flex-wrap items-center rounded-full border border-warn/40 bg-warn-soft px-2 py-px text-[11px] font-medium break-words [overflow-wrap:anywhere] text-warn">
        {label}
      </span>
    )
  }
  const unverifiedThirdParty = delivery?.statspai?.maxTier === 3 || (!delivery?.statspai && label.includes("Stata/R"))
  const l3Text = unverifiedThirdParty
    ? "该方法暂无与 Stata/R 的对数记录，建议核对后再写进论文"
    : label || "自定义估计代码已通过冒烟检验，建议运行蒙特卡洛核验"
  const permPassed = delivery.credibilityDetails?.rowPermutationPassed === true
  const badge =
    tier === "L1"
      ? { dot: "bg-ok", short: "跨库复算一致", text: "另一套独立程序在你的数据上重算，结果一致", pill: "border-transparent bg-transparent px-1 text-soft" }
      : tier === "L2"
        ? {
            dot: "bg-ok",
            short: permPassed ? "重放与乱序核验通过" : "成熟库重放一致",
            text: label || (permPassed ? "成熟计量库计算，重放与行顺序打乱不变性核验通过" : "成熟计量库计算，重新运行结果一致"),
            pill: "border-transparent bg-transparent px-1 text-mute",
          }
        : {
            dot: "bg-warn",
            short: unverifiedThirdParty ? "建议核对结果" : "建议核对算法",
            text: l3Text,
            pill: "border-warn/35 bg-warn-soft text-warn",
          }
  return (
    <span
      role="status"
      aria-label={badge.text}
      title={badge.text}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-px text-[11px] font-medium ${badge.pill}`}
    >
      <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${badge.dot}`} />
      <span>{badge.short}</span>
    </span>
  )
}

/** R3 L3 按需完整蒙特卡洛检验触发控件。 */
export function L3MonteCarloControl({
  delivery,
  staticView,
}: {
  delivery: Delivery
  staticView?: boolean
}) {
  const running = useStore((s) => !!s?.runningMonteCarloIds?.includes(delivery.id))
  const [mcErr, setMcErr] = useState<{ id: string; msg: string }>()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const demo = isDemoReadOnly()
  if (staticView || demo || delivery.credibilityTier !== "L3") return null
  if (delivery.ledger?.method?.implementation !== "handwritten") return null
  const canRun =
    delivery.provenance === "script_reproduced" &&
    !!delivery.entrypoint
  const mcStatus = delivery.credibilityDetails?.mcStatus ?? "not_run"
  const mcReps = delivery.credibilityDetails?.mcReps
  const mcSummary = delivery.credibilityDetails?.mcSummary ? tidyPaths(delivery.credibilityDetails.mcSummary) : ""
  const activeErr = mcErr?.id === delivery.id ? mcErr.msg : undefined
  const runMc = async () => {
    const targetId = delivery.id
    setMcErr(undefined)
    const err = await triggerDeliveryMonteCarlo(targetId, 50)
    if (mountedRef.current && err) setMcErr({ id: targetId, msg: tidyPaths(err) })
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warn/30 bg-warn-soft/50 px-2.5 py-1.5 text-xs">
      <button
        type="button"
        disabled={running || !canRun}
        onClick={() => void runMc()}
        className="inline-flex items-center gap-1.5 rounded-md border border-warn/45 bg-card px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
      >
        {running ? <LoaderCircle size={12} className="spin text-warn" aria-hidden /> : <Play size={11} aria-hidden />}
        <span>{running ? "正在运行蒙特卡洛检验…" : mcStatus === "passed" || mcStatus === "failed" ? "重新运行蒙特卡洛检验" : "运行完整蒙特卡洛检验"}</span>
      </button>
      {mcStatus === "passed" || mcStatus === "failed" ? (
        <span className={`text-[11.5px] ${mcStatus === "passed" ? "text-ok" : "text-danger"}`}>
          {mcStatus === "passed" ? "蒙特卡洛已通过" : "蒙特卡洛未通过"}
          {mcReps ? `（${mcReps} 次）` : ""}
          {mcSummary ? ` · ${mcSummary}` : ""}
        </span>
      ) : null}
      {activeErr ? <p role="alert" className="w-full break-words [overflow-wrap:anywhere] text-[11.5px] text-danger">{activeErr}</p> : null}
    </div>
  )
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
      if (!isImeComposing(e) && e.key === "Escape") setOpen(false)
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
  const clean = normalizeLineEndings(raw)
  const m = /^\S*\/(?:ba|z)?sh -l?c (.*)$/s.exec(clean)
  if (!m) return clean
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
  if (fromFields.trim()) return normalizeLineEndings(fromFields)
  return typeof i.liveReasoning === "string" && i.liveReasoning.trim() ? normalizeLineEndings(i.liveReasoning) : ""
}
export const stepFailed = (i: Item) =>
  (i.type === "commandExecution" && i.status !== "inProgress" && (i.status === "failed" || (i.exitCode ?? 0) !== 0)) ||
  (i.type === "dynamicToolCall" && i.success === false) ||
  (i.type === "mcpToolCall" && (i.status === "failed" || Boolean(i.error)))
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
  research_learn: { ok: "提炼可复用技能草案", fail: "技能草案提炼未完成" },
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
  const cleaned = normalizeLineEndings(tidyPaths(message)).trim()
  return cleaned || undefined
}
const MAX_TOOL_DETAIL_CHARS = 8000
function truncateToolDetail(text: string): string {
  const normalized = normalizeLineEndings(text)
  if (normalized.length <= MAX_TOOL_DETAIL_CHARS) return normalized
  return `${normalized.slice(0, MAX_TOOL_DETAIL_CHARS)}\n…（内容较长，已截断）`
}
function formatToolPayload(val: unknown): string | undefined {
  if (val == null) return undefined
  if (typeof val === "string") {
    const trimmed = val.trim()
    if (!trimmed) return undefined
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return truncateToolDetail(tidyPaths(JSON.stringify(JSON.parse(trimmed), null, 2)).trim())
      } catch { /* 非完整 JSON 按原样展示 */ }
    }
    return truncateToolDetail(tidyPaths(trimmed))
  }
  try {
    const serialized = JSON.stringify(val, null, 2)
    if (!serialized || serialized === "{}" || serialized === "[]") return undefined
    return truncateToolDetail(tidyPaths(serialized).trim())
  } catch {
    const s = tidyPaths(String(val)).trim()
    return s ? truncateToolDetail(s) : undefined
  }
}
/** 提取内置动态工具（dynamicToolCall）的轻量动作标签、参数与返回/失败详情（均经 tidyPaths 脱敏）。 */
export function toolCallDetails(item: Item): { actionTag?: string; argsText?: string; resultText?: string; errorText?: string } {
  if (item.type !== "dynamicToolCall") return {}
  let parsedArgs: Record<string, unknown> | undefined
  if (item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)) {
    parsedArgs = item.arguments as Record<string, unknown>
  } else if (typeof item.arguments === "string" && item.arguments.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(item.arguments)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedArgs = parsed as Record<string, unknown>
    } catch { /* 忽略非 JSON 参数 */ }
  }
  let actionTag: string | undefined
  if (parsedArgs) {
    for (const key of ["action", "format", "specId"]) {
      const v = parsedArgs[key]
      if (typeof v === "string" && v.trim() && v.trim().length <= 32) {
        actionTag = v.trim()
        break
      }
    }
  }
  const argsText = item.arguments !== undefined ? formatToolPayload(item.arguments) : undefined
  if (item.success === false) {
    return { actionTag, argsText, errorText: toolFailureDetail(item) }
  }
  const chunks: string[] = []
  const contentItems = Array.isArray(item.contentItems) ? item.contentItems : Array.isArray(item.result?.contentItems) ? item.result.contentItems : []
  for (const entry of contentItems) {
    if (typeof entry === "string" && entry.trim()) chunks.push(entry)
    else if (entry && typeof entry === "object" && typeof entry.text === "string" && entry.text.trim()) chunks.push(entry.text)
  }
  const resultText = chunks.length
    ? formatToolPayload(chunks.join("\n"))
    : item.result !== undefined
      ? formatToolPayload(item.result)
      : undefined
  return { actionTag, argsText, resultText }
}
const secs = (ms?: number) => (ms ? `${(ms / 1000).toFixed(1)}s` : "")
/** 命令的动词：让过程读起来像“在做什么”，而不是一串 shell。 */
const VERB = { look: "查看", run: "运行", organize: "整理", exec: "执行" } as const
const verb = (cmd: string) => VERB[commandKind(cmd)]
function formatMcpPayload(val: unknown): string {
  if (val == null) return ""
  if (typeof val === "string") return normalizeLineEndings(tidyPaths(val)).trim()
  try {
    return normalizeLineEndings(tidyPaths(JSON.stringify(val, null, 2))).trim()
  } catch {
    return normalizeLineEndings(tidyPaths(String(val))).trim()
  }
}
/** 一个过程步骤属于哪一类（思考不算操作，返回 undefined）：过程组收起后的标题按它来写。 */
function stepKind(i: Item): StepKind | undefined {
  if (i.type === "commandExecution") return commandKind(displayCommand(String(i.command ?? "")))
  if (i.type === "fileChange") return "edit"
  if (i.type === "dynamicToolCall") return i.tool === "research_deliver" ? "deliver" : i.tool === "research_spec" ? "spec" : "tool"
  if (i.type === "mcpToolCall") return "tool"
  return undefined
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500) } catch { /* 剪贴板不可用时保持原状 */ } }
  return (
    <button
      type="button"
      aria-label={done ? "已复制 Markdown" : "复制 Markdown"}
      title="复制 Markdown"
      onClick={() => void copy()}
      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-mute hover:bg-hover hover:text-ink"
    >
      {done ? <Check size={12} aria-hidden className="text-ok" /> : <Copy size={12} aria-hidden />}
      <span>{done ? "已复制" : "复制 Markdown"}</span>
    </button>
  )
}

function CopyWordButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try {
      const { copyMarkdownAsWord } = await import("../omml")
      await copyMarkdownAsWord(text)
      setDone(true)
      setTimeout(() => setDone(false), 1500)
    } catch { /* 剪贴板不可用时保持原状 */ }
  }
  return (
    <button
      type="button"
      aria-label={done ? "已复制为 Word" : "复制为 Word"}
      title="按 Word 三线表与原生公式格式复制"
      onClick={() => void copy()}
      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-mute hover:bg-hover hover:text-ink"
    >
      {done ? <Check size={12} aria-hidden className="text-ok" /> : <FileText size={12} aria-hidden />}
      <span>{done ? "已复制" : "复制为 Word"}</span>
    </button>
  )
}

/** 可滚动的输出区必须能用键盘聚焦（否则键盘用户没法滚动查看长输出），并有名称。 */
export const Pre = ({ text, label = "命令输出" }: { text: string; label?: string }) => {
  const normalized = normalizeLineEndings(text)
  const lines = normalized.split("\n").length
  return <>
    <pre tabIndex={0} role="group" aria-label={label} className="thin-scroll max-h-72 overflow-auto rounded-lg border border-line bg-sunk px-3 py-2 font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap text-soft">{normalized}</pre>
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
      const { actionTag, argsText, resultText, errorText } = toolCallDetails(item)
      icon = <Package size={13} />; tone = failed ? "text-danger" : "text-soft"
      label = (
        <>
          <span>{toolStepText(item.tool, failed)}</span>
          {actionTag ? <span className="ml-1.5 font-mono text-[12px] text-mute">· {actionTag}</span> : null}
          {item.durationMs ? <span className="num ml-2 text-mute">{secs(item.durationMs)}</span> : null}
        </>
      )
      if (argsText || errorText || resultText) {
        body = (
          <div className="space-y-1.5">
            {argsText ? <Pre text={argsText} label="工具参数" /> : null}
            {errorText ? <Pre text={errorText} label="失败原因" /> : null}
            {resultText ? <Pre text={resultText} label="工具返回" /> : null}
          </div>
        )
      }
      break
    }
    case "mcpToolCall": {
      const running = item.status === "inProgress"
      const failed = stepFailed(item)
      const serverName = String(item.server ?? "").trim() || "mcp"
      const toolName = String(item.tool ?? "").trim() || "tool"
      icon = running ? <LoaderCircle size={13} className="spin text-accent" /> : failed ? <CircleX size={13} className="text-danger" /> : <Plug size={13} className="text-mute" />
      if (failed) tone = "text-danger"
      label = (
        <>
          <span className={running ? "shimmer font-medium" : "font-medium"}>调用外部工具 · {serverName}/{toolName}</span>
          {!running && item.durationMs ? <span className="num ml-2 text-mute">{secs(item.durationMs)}</span> : null}
        </>
      )
      const argsText = item.arguments !== undefined ? formatMcpPayload(item.arguments) : ""
      const errSource = item.error != null && typeof item.error === "object" && typeof item.error.message === "string" ? item.error.message : item.error
      const errText = errSource != null ? formatMcpPayload(errSource) : ""
      const resText = !errText && item.result !== undefined ? formatMcpPayload(item.result) : ""
      if (argsText || errText || resText) {
        body = (
          <div className="space-y-1.5">
            {argsText ? <Pre text={argsText} label="工具参数" /> : null}
            {errText ? <Pre text={errText} label="错误信息" /> : null}
            {resText ? <Pre text={resText} label="工具返回" /> : null}
          </div>
        )
      }
      break
    }
    case "agentMessage": {
      const text = normalizeLineEndings(String(item.text ?? "")).trim(); if (!text) return null
      const first = text.split("\n").find((l) => l.trim())?.trim() ?? text
      icon = <span className="block size-1.5 rounded-full bg-mute" />
      label = <span className="text-mute">{first}</span>
      if (text.includes("\n") || text.length > 80) body = <Pre text={text} label="过程说明" />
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
        {body ? <ChevronRight size={13} className={`shrink-0 text-mute transition group-hover:opacity-100 ${open ? "rotate-90 opacity-100" : (item.type === "dynamicToolCall" || item.type === "mcpToolCall" || item.type === "reasoning") ? "opacity-70" : "opacity-0"}`} /> : null}
      </button>
      {open && body ? <div className="rise mt-1 mb-1.5 ml-7 min-w-0">{body}</div> : null}
    </div>
  )
})

const isStep = (i: Item) => ["reasoning", "commandExecution", "fileChange", "mcpToolCall"].includes(i.type) || (i.type === "dynamicToolCall" && !(i.tool === "research_deliver" && i.success !== false))
const isRecoveryItem = (i: Item) =>
  (i.type === "commandExecution" && i.status !== "inProgress" && !stepFailed(i)) ||
  (i.type === "fileChange" && !stepFailed(i)) ||
  (i.type === "dynamicToolCall" && i.tool === "research_deliver" && i.success !== false)
export type Block = { kind: "steps"; id: string; turnId?: string; items: Item[]; unrecoveredFailed?: number } | { kind: "item"; id: string; turnId?: string; item: Item } | { kind: "delivery"; id: string; turnId?: string; item: Item; index: number }

/** 把连续的过程步骤（含同回合内后续仍有最终回答时的中间过渡话术）并成一组：进行中逐行展开，结束后收成一行。 */
export function buildBlocks(items: Item[]): Block[] {
  const ordered = planLast(items)
  const lastRecoveryByTurn = new Map<string, number>()
  const lastAgentIdxByTurn = new Map<string, number>()
  for (let idx = 0; idx < ordered.length; idx++) {
    const item = ordered[idx]!
    if (!item.turnId) continue
    if (isRecoveryItem(item)) lastRecoveryByTurn.set(item.turnId, idx)
    if (item.type === "agentMessage" && Boolean(item.text?.trim())) {
      lastAgentIdxByTurn.set(item.turnId, idx)
    }
  }
  const out: Block[] = []; let deliveries = 0
  for (let idx = 0; idx < ordered.length; idx++) {
    const item = ordered[idx]!
    const isIntermediateAgent = item.type === "agentMessage" && !!item.turnId && (lastAgentIdxByTurn.get(item.turnId) ?? -1) > idx
    if (isStep(item) || isIntermediateAgent) {
      const recovered = !!item.turnId && (lastRecoveryByTurn.get(item.turnId) ?? -1) > idx
      const unrecoveredInc = stepFailed(item) && !recovered ? 1 : 0
      const last = out.at(-1)
      if (last?.kind === "steps" && last.turnId === item.turnId) {
        last.items.push(item)
        last.unrecoveredFailed = (last.unrecoveredFailed ?? 0) + unrecoveredInc
      } else {
        out.push({ kind: "steps", id: item.id, turnId: item.turnId, items: [item], unrecoveredFailed: unrecoveredInc })
      }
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

/** 判断思考文本是否主要由英文构成（用于中文界面隐藏英文思考草稿与英文预览，避免夹杂少量引号中文时漏网）。 */
export function isMostlyEnglishReasoning(text: string): boolean {
  if (!text) return false
  let cjkCount = 0
  let latinCount = 0
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    if (code >= 0x4e00 && code <= 0x9fff) cjkCount++
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) latinCount++
  }
  return latinCount >= 20 && cjkCount / (cjkCount + latinCount) < 0.15
}

const LIVE_TOOL_STAGE: Record<string, string> = {
  research_inspect: "正在体检数据",
  research_dictionary: "正在更新变量字典",
  research_spec: "正在拟定主规格",
  research_run: "正在运行计量估计脚本",
  research_deliver: "正在无网干净环境重放核验",
  research_report: "正在生成论文三线表与图表",
  research_packages: "正在检查扩展依赖",
}

/** 根据最新运行步骤的工具名或命令内容映射为克制的单行实时阶段文案。 */
export function liveStepActionText(item?: Item, fallbackKind?: StepKind): string {
  if (item?.type === "dynamicToolCall") {
    const stage = LIVE_TOOL_STAGE[String(item.tool ?? "")]
    if (stage) return stage
  }
  if (item?.type === "commandExecution") {
    const cmd = displayCommand(String(item.command ?? ""))
    const k = commandKind(cmd)
    if (k === "run") return "正在运行计量估计脚本"
    return liveActionText(k)
  }
  return liveActionText(fallbackKind)
}

export type FollowUpAction =
  | { kind: "draft"; label: string; prompt: string }
  | { kind: "matrix"; label: string }

/** 基于已交付结果的方法与标题生成 2 个分析续做胶囊 + 1 个「打开论文三线表」胶囊。 */
export function suggestFollowUpActions(delivery: Delivery): FollowUpAction[] {
  const methodField = (delivery as Delivery & { method?: string }).method ?? ""
  const ledgerMethod = `${delivery.ledger?.method?.kind ?? ""} ${delivery.ledger?.method?.label ?? ""}`
  const hint = `${methodField} ${ledgerMethod} ${delivery.title ?? ""} ${delivery.summary ?? ""}`.toLowerCase()
  let analyses: Extract<FollowUpAction, { kind: "draft" }>[]
  if (/(?:\bdid\b|双重差分|交错|事件研究|event[_\s-]?study|twfe|staggered|试点)/i.test(hint)) {
    analyses = [
      {
        kind: "draft",
        label: "平行趋势与事件研究",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充平行趋势检验与动态事件研究图，并汇报处理前各期联合显著性检验。",
      },
      {
        kind: "draft",
        label: "安慰剂与稳健性检验",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充安慰剂检验、更换聚类层级以及剔除极端值后的稳健性回归。",
      },
    ]
  } else if (/(?:\biv\b|\b2sls\b|工具变量|liml|anderson[\s-]?rubin)/i.test(hint)) {
    analyses = [
      {
        kind: "draft",
        label: "弱工具与排他性检验",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充一阶段 F 统计量、Anderson-Rubin 稳健置信区间与过度识别检验。",
      },
      {
        kind: "draft",
        label: "稳健性与替代估计",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充 LIML 估计、更换聚类层级及剔除极端样本后的稳健性检验。",
      },
    ]
  } else if (/(?:\brdd?\b|断点回归|bandwidth|带宽)/i.test(hint)) {
    analyses = [
      {
        kind: "draft",
        label: "带宽敏感性与密度检验",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充不同带宽敏感性分析与断点处密度连续性检验。",
      },
      {
        kind: "draft",
        label: "协变量平滑与安慰剂断点",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充前定协变量平滑性检验与虚假断点安慰剂检验。",
      },
    ]
  } else if (/(?:\bpsm\b|\bscm\b|匹配|倾向得分|合成控制|synthetic control)/i.test(hint)) {
    analyses = [
      {
        kind: "draft",
        label: "平衡性与共同支撑检验",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充协变量平衡性检验表与共同支撑分布图。",
      },
      {
        kind: "draft",
        label: "替代匹配稳健性",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充核匹配或半径匹配等替代匹配方式的稳健性对照。",
      },
    ]
  } else {
    analyses = [
      {
        kind: "draft",
        label: "稳健性检验",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请补充更换固定效应维度、调整聚类标准误层级与缩尾处理后的稳健性检验。",
      },
      {
        kind: "draft",
        label: "异质性分组分析",
        prompt: "在保留当前主结果（便于后续拼表）的前提下，请按核心分组维度开展异质性回归分析，并汇报组间系数差异检验。",
      },
    ]
  }
  return [...analyses, { kind: "matrix", label: "打开论文三线表" }]
}

export const StepGroup = memo(function StepGroup({ items, live, waiting = false, unrecoveredFailed }: { items: Item[]; live: boolean; waiting?: boolean; unrecoveredFailed?: number }) {
  const [toggled, setToggled] = useState<boolean>()
  const [showAll, setShowAll] = useState(false)
  const stepsPref = usePrefs((p) => p.steps)
  const lang = useLang()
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
  useEffect(() => { if (focus) { setToggled(true); setShowAll(true) } }, [focus]) // 结果卡要看的那一步在这一组里：先展开组并展开折叠的前序步骤
  const steps = visibleSteps(items)
  const kinds = steps.map(stepKind).filter((k): k is StepKind => !!k)
  const count = kinds.length
  const onlyReasoning = count === 0 && steps.every((s) => s.type === "reasoning")
  const effectiveLive = steps.length > 0 && live && !(onlyReasoning && waiting)
  const liveElapsedSec = useLiveElapsedSec(effectiveLive)
  if (!steps.length) return null
  const failed = steps.filter(stepFailed).length
  const shownFailed = unrecoveredFailed ?? failed
  const allReasoning = tidyPaths(steps.filter((s) => s.type === "reasoning").map(reasoningText).filter(Boolean).join("\n\n"))
  const mostlyEnglishDraft = lang !== "en" && onlyReasoning && Boolean(allReasoning) && isMostlyEnglishReasoning(allReasoning)
  const open = toggled ?? ((effectiveLive && !mostlyEnglishDraft) || detailed)
  const preview = allReasoning ? reasoningPreview(allReasoning, effectiveLive) : ""
  const showPreview = !open && !!preview && (effectiveLive || (onlyReasoning && !compact)) && (lang === "en" || (!isMostlyEnglishReasoning(preview) && /[\u4e00-\u9fff]/.test(preview)))
  const hidden = effectiveLive && !showAll ? Math.max(0, steps.length - LIVE_TAIL) : 0
  const title = groupTitle(kinds)
  const latestStep = steps.findLast((s) => s.type !== "reasoning")
  const rawProgress = effectiveLive && latestStep ? (typeof latestStep.output === "string" ? latestStep.output : typeof latestStep.aggregatedOutput === "string" ? latestStep.aggregatedOutput : "") : ""
  const ksProg = rawProgress ? parseKsProgress(rawProgress) : null
  const liveLabel = ksProg
    ? `${ksProg.label} · ${ksProg.current} / ${ksProg.total}${ksProg.etaSeconds != null ? `（约 ${Math.ceil(ksProg.etaSeconds)} 秒）` : ""}`
    : liveStepActionText(latestStep, kinds.at(-1))
  return (
    <div className="-mx-1.5">
      <button aria-expanded={open} onClick={() => setToggled(!open)} className="flex max-w-full min-w-0 items-center gap-2 overflow-hidden rounded-md px-1.5 py-1 text-left text-[13px] text-soft hover:bg-hover hover:text-ink">
        <span className="grid size-4 shrink-0 place-items-center">{effectiveLive ? <LoaderCircle size={13} className="spin text-accent" /> : shownFailed ? <TriangleAlert size={13} className="text-warn" /> : <CircleCheck size={13} className="text-ok" />}</span>
        <span className={`min-w-0 truncate ${effectiveLive ? "shimmer" : ""}`}>{effectiveLive ? liveLabel : title}</span>
        {effectiveLive ? (steps.length && !onlyReasoning ? <span className="num shrink-0 text-mute">· 第 {steps.length} 步</span> : null) : count ? <span className="num shrink-0 text-mute">· {count} 步</span> : null}
        {effectiveLive && liveElapsedSec >= 3 ? <span className="num shrink-0 text-xs text-mute">· {liveElapsedSec}s</span> : null}
        {shownFailed ? <span className="shrink-0 text-warn">{shownFailed} 步失败</span> : null}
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
            {steps.slice(hidden).map((i, n, arr) => <Step key={i.id} item={i} live={effectiveLive && n === arr.length - 1} />)}
          </div>
        )
      ) : null}
    </div>
  )
}, (a, b) => a.live === b.live && a.waiting === b.waiting && a.unrecoveredFailed === b.unrecoveredFailed && a.items.length === b.items.length && a.items.every((x, i) => x === b.items[i]))

/** 对话里的交付卡片内容：可由原生交付条目渲染，也可在刷新后按权威交付记录兜底渲染。 */
export function DeliverySummaryCard({ delivery }: { delivery: Delivery }) {
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const running = useStore((s) => !!s.turnId)
  const followUps = !readOnlyDemo && !running ? suggestFollowUpActions(delivery) : []
  const caveats = delivery.ledger?.identificationCaveats ?? []
  return (
    <div className="rise rounded-xl border border-line bg-card px-3.5 py-3 shadow-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-ok-soft text-ok"><BadgeCheck size={17} /></span>
        <div className="min-w-40 flex-1">
          <p className="text-[13.5px] font-medium break-words">{delivery.title}</p>
          <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-soft">
            <DeliveryProvenanceBadge delivery={delivery} />
            <CrossCheckBadge delivery={delivery} />
            <CredibilityBadge delivery={delivery} hideWhenCrossChecked />
            <span>{delivery.files.length} 个文件</span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!readOnlyDemo ? (
            <button type="button" onClick={() => openDeliveryReferee(delivery.id)} className="rounded-lg border border-line px-2.5 py-1.5 text-[12.5px] font-medium text-soft hover:bg-hover hover:text-ink">模拟审稿</button>
          ) : null}
          <button onClick={() => openCanvas("delivery")} className="rounded-lg border border-line px-3 py-1.5 text-[13px] font-medium hover:bg-hover">查看结果</button>
        </div>
      </div>
      <L3MonteCarloControl delivery={delivery} />
      {caveats.length > 0 ? (
        <div role="alert" className="mt-2.5 flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-soft px-2.5 py-2 text-[12px] leading-relaxed text-warn">
          <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5 break-words">
            <p className="font-medium">可复现 ≠ 因果成立：检测到 {caveats.length} 项识别警报</p>
            {caveats.map((c, idx) => <p key={`${c.code}-${idx}`} className="text-[11.5px]">{tidyPaths(c.message)}</p>)}
          </div>
        </div>
      ) : null}
      {followUps.length ? (
        <div aria-label="后续动作" className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-2">
          <span className="text-[11px] font-medium text-mute">后续动作</span>
          {followUps.map((act) => (
            <button
              key={act.label}
              type="button"
              onClick={() => (act.kind === "matrix" ? openEvidenceMatrix() : setDraft(act.prompt))}
              className={`rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                act.kind === "matrix"
                  ? "border-accent/35 bg-accent-soft text-accent hover:opacity-90"
                  : "border-line bg-sunk/60 text-soft hover:border-line-strong hover:bg-hover hover:text-ink"
              }`}
            >
              {act.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 对话里的交付卡片：按稳定 deliveryId 精确绑定，绝不在进行中时按索引错位顶替旧卡。 */
export function DeliveryCard({ item, delivery: resolvedDelivery, resolved }: { item: Item; index?: number; delivery?: Delivery; resolved?: boolean }) {
  const fromStore = useStore((s) => {
    if (resolved) return undefined
    const mine = s.deliveries.filter((d) => d.threadId === s.threadId)
    return resolveDeliveryForCard(item, mine)
  })
  const delivery = resolved ? resolvedDelivery : fromStore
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
    <section aria-label="研究方案" className="rise overflow-hidden rounded-2xl border border-accent/35 bg-card shadow-card">
      <div className="flex items-center justify-between gap-2 border-b border-line bg-accent-soft px-4 py-2.5 text-[13px] font-semibold text-accent">
        <span className="flex items-center gap-2"><ListChecks size={15} aria-hidden />研究方案</span>
        <span className="rounded-full border border-accent/25 bg-card px-2 py-0.5 text-[11px] font-medium">
          {live ? <span className="shimmer">正在拟定</span> : latest ? "待确认" : "已归档"}
        </span>
      </div>
      <div className="px-5 py-4"><Md text={text} live={live} /></div>
      {latest && !running && !readOnly ? (
        <div className="flex flex-wrap gap-2 border-t border-line bg-sunk px-4 py-3">
          <button type="button" onClick={() => void executePlan()} className="flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-90"><Play size={13} aria-hidden />按此执行</button>
          <button type="button" onClick={() => { setPlanMode(true); setDraft("请修改方案：\n") }} className="flex items-center gap-1.5 rounded-xl border border-line bg-card px-3.5 py-1.5 text-[13px] font-medium text-soft hover:bg-hover hover:text-ink"><Pencil size={13} aria-hidden />修改方案</button>
        </div>
      ) : null}
    </section>
  )
}

export function formatTelemetryDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatTelemetryTokens(t?: TurnTelemetry | null): string | null {
  if (!t || t.source === "unknown") return null
  const total = t.totalTokens ?? (t.inputTokens !== null && t.outputTokens !== null ? t.inputTokens + t.outputTokens : null)
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return null
  return `${total.toLocaleString("en-US")}${t.partial ? "+" : ""} tokens`
}

export function TurnTelemetryFooter({ telemetry }: { telemetry?: TurnTelemetry | null }) {
  if (!telemetry) return null
  const duration = formatTelemetryDuration(telemetry.elapsedMs ?? telemetry.activeMs)
  const tokens = formatTelemetryTokens(telemetry)
  if (!duration && !tokens) return null
  const detailParts: string[] = []
  if (telemetry.inputTokens !== null) detailParts.push(`输入 ${telemetry.inputTokens.toLocaleString("en-US")}`)
  if (telemetry.outputTokens !== null) detailParts.push(`输出 ${telemetry.outputTokens.toLocaleString("en-US")}`)
  if (telemetry.cachedInputTokens !== null && telemetry.cachedInputTokens > 0) detailParts.push(`缓存 ${telemetry.cachedInputTokens.toLocaleString("en-US")}`)
  if (typeof telemetry.reasoningTokens === "number" && telemetry.reasoningTokens > 0) detailParts.push(`推理 ${telemetry.reasoningTokens.toLocaleString("en-US")}`)
  if (telemetry.partial) detailParts.push("含已结算请求，已停止请求未计入")
  const summary = [duration, tokens].filter(Boolean).join(" · ")
  return (
    <span
      data-testid="turn-telemetry-footer"
      title={detailParts.length ? detailParts.join(" · ") : undefined}
      className="num ml-auto inline-flex items-center gap-1.5 text-[11px] text-mute transition-colors group-hover:text-soft"
    >
      {summary}
    </span>
  )
}

const USER_INLINE_TOKEN_RE = /(^|[\s([{\u3000])(@(?:`[^`]+`|[^\s@`]+)|\/[a-zA-Z0-9_-]+(?=$|[\s)\]}，。！？、；：,.;:!?\u3000]))/g

function hasInlineSlashToken(text: string, skillName: string): boolean {
  const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?:^|[\\s([{\\u3000])\\/${escaped}(?=$|[\\s)\\]}，。！？、；：,.;:!?\\u3000])`, "i").test(text)
}

function renderUserMessageText(text: string): React.ReactNode {
  const parts: React.ReactNode[] = []
  let lastIndex = 0
  USER_INLINE_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = USER_INLINE_TOKEN_RE.exec(text)) !== null) {
    const prefix = match[1] ?? ""
    const token = match[2] ?? ""
    const tokenStart = match.index + prefix.length
    if (tokenStart > lastIndex) parts.push(text.slice(lastIndex, tokenStart))
    const label = token.startsWith("@`") && token.endsWith("`") ? `@${token.slice(2, -1)}` : token
    parts.push(
      <span
        key={key++}
        className="inline-flex items-center rounded bg-accent-soft px-1.5 py-px font-mono text-[13px] font-medium text-accent"
      >
        {label}
      </span>,
    )
    lastIndex = tokenStart + token.length
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex))
  return parts.length ? parts : text
}

function UserMessage({ item }: { item: Item }) {
  const readOnly = useStore((s) => s.readOnlyDemo)
  const [forking, setForking] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editText, setEditText] = useState("")
  const [editImages, setEditImages] = useState<string[]>([])
  const editArea = useRef<HTMLTextAreaElement>(null)
  const content: any[] = Array.isArray(item.content) ? item.content : []
  const text = normalizeLineEndings(content.map((c: any) => c?.text ?? "").join(""))
  const skills = [...new Set(
    content
      .filter((c: any) => c?.type === "skill" && typeof c.name === "string" && c.name.trim())
      .map((c: any) => String(c.name).trim()),
  )]
  const detachedSkills = skills.filter((name) => !hasInlineSlashToken(text, name))
  const editableText = detachedSkills.length ? [...detachedSkills.map((s) => `/${s}`), text].filter(Boolean).join(" ") : text
  const images = content
    .map((c: any) => (c?.type === "image" && typeof c.url === "string" ? c.url : c?.type === "input_image" ? (typeof c.image_url === "string" ? c.image_url : c.image_url?.url) : undefined))
    .filter(isSafeImageDataUrl)
  const running = useStore((s) => !!s.turnId)
  const canFork = !readOnly && !!item.turnId && !item.optimistic && !item.steer && !running
  const handleFork = async () => {
    if (forking) return
    setForking(true)
    try { await forkAt(item.turnId, editableText, images) }
    finally { setForking(false) }
  }
  const startEdit = () => {
    setEditText(editableText)
    setEditImages(images)
    setEditing(true)
    setTimeout(() => {
      const el = editArea.current
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length) }
    }, 0)
  }
  const submitEdit = async () => {
    if (forking || running || (!editText.trim() && !editImages.length)) return
    setForking(true)
    try {
      const ok = await editAndForkAt(item.turnId, editText.trim(), editImages)
      if (ok) setEditing(false)
    } finally {
      setForking(false)
    }
  }
  return (
    <div className="group rise flex min-w-0 flex-col items-end">
      {item.steer ? <span className="mb-1 rounded bg-accent-soft px-1.5 py-px text-[11px] font-medium text-accent">运行中补充</span> : null}
      {editing ? (
        <div className="w-full max-w-[90%] rounded-2xl border border-accent/45 bg-card p-3 shadow-card">
          {editImages.length ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {editImages.map((src, i) => (
                <div key={i} className="relative size-14 overflow-hidden rounded-lg border border-line bg-sunk">
                  <img src={src} alt={`保留附图 ${i + 1}`} className="size-full object-cover" />
                  <button
                    type="button"
                    aria-label={`移除附图 ${i + 1}`}
                    onClick={() => setEditImages((cur) => cur.filter((_, idx) => idx !== i))}
                    className="absolute top-0.5 right-0.5 grid size-5 place-items-center rounded-full bg-bg/90 text-ink shadow-xs hover:bg-bg"
                  >
                    <X size={11} aria-hidden />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <textarea
            ref={editArea}
            aria-label="编辑消息内容"
            rows={3}
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === "Escape") { e.preventDefault(); setEditing(false); return }
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submitEdit() }
            }}
            className="thin-scroll w-full resize-y rounded-xl border border-line bg-sunk px-3 py-2 text-[14px] leading-relaxed text-ink outline-none focus:border-accent"
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            <button type="button" disabled={forking} onClick={() => setEditing(false)} className="rounded-lg border border-line bg-card px-3 py-1 text-xs font-medium text-soft hover:bg-hover hover:text-ink disabled:opacity-50">
              取消
            </button>
            <button type="button" disabled={forking || running || (!editText.trim() && !editImages.length)} onClick={() => void submitEdit()} className="rounded-lg bg-accent px-3 py-1 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-50">
              {forking ? "发送中…" : "保存并发送"}
            </button>
          </div>
        </div>
      ) : (
        <>
          {detachedSkills.length ? (
            <div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5" aria-label="已选技能">
              {detachedSkills.map((name) => (
                <span key={name} className="inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent">
                  <Zap size={11} aria-hidden />
                  <span className="font-mono">{name}</span>
                </span>
              ))}
            </div>
          ) : null}
          {images.length ? (
            <div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-2">
              {images.map((src, i) => (
                <img key={i} src={src} alt={`附图 ${i + 1}`} className="max-h-44 max-w-56 rounded-xl border border-line bg-card object-contain shadow-card" />
              ))}
            </div>
          ) : null}
          {text ? <div className="max-w-[85%] rounded-2xl rounded-br-md bg-sunk px-4 py-2.5 text-[15px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">{renderUserMessageText(text)}</div> : null}
          {canFork ? (
            <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100">
              <button type="button" disabled={forking} aria-label="编辑消息" title="编辑并分叉重发" onClick={startEdit}
                className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-mute hover:bg-hover hover:text-ink disabled:opacity-50">
                <Pencil size={12} aria-hidden />
                <span>编辑</span>
              </button>
              <button type="button" disabled={forking} aria-label="从这里换个设定重做" title="分叉：保留原研究，从这一步之前开一个新研究，并把问题放进输入框" onClick={() => void handleFork()}
                className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-mute hover:bg-hover hover:text-ink disabled:opacity-50">
                {forking ? <LoaderCircle size={12} className="spin" /> : <GitBranch size={12} />}
                <span className="max-sm:sr-only">{forking ? "正在分叉…" : "换个设定重做"}</span>
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

export const ItemView = memo(function ItemView({ item, latest, live, telemetry, isFinalAnswer = true }: { item: Item; latest?: boolean; live?: boolean; telemetry?: TurnTelemetry | null; isFinalAnswer?: boolean }) {
  switch (item.type) {
    case "userMessage": return <UserMessage item={item} />
    case "agentMessage": {
      if (!item.text) return null
      return (
        <div className="rise group min-w-0">
          <Md text={item.text} live={live} />
          {live || !isFinalAnswer ? null : (
            <div className="mt-1.5 -ml-1 flex flex-wrap items-center gap-1.5">
              <CopyButton text={item.text} />
              <CopyWordButton text={item.text} />
              <TurnTelemetryFooter telemetry={telemetry} />
            </div>
          )}
        </div>
      )
    }
    case "plan": return <PlanCard item={item} latest={!!latest} />
    case "contextCompaction": return <p className="flex items-center gap-3 py-1 text-xs text-mute"><span className="h-px flex-1 bg-line" />已压缩较早的上下文<span className="h-px flex-1 bg-line" /></p>
    default: return null
  }
})

/** 用户在提问卡片里做出的决定，留在流里一行。 */
/** 被停止的回合末尾的标记。 */
export const StoppedMark = () => <p className="mt-2 flex items-center gap-2 text-xs text-mute"><span className="size-1.5 rounded-sm bg-mute" />已停止</p>
function useLiveElapsedSec(active: boolean): number {
  const timingStartedAt = useStore((s) => {
    if (!active || !s?.threadId) return null
    const t = s.usage?.byThread?.[s.threadId]?.timing
    if (!t || t.startedAt === null) return null
    if (s.turnId && t.turnId !== s.turnId) return null
    return t.startedAt
  })
  const mountAtRef = useRef<number>(Date.now())
  const [now, setNow] = useState<number>(() => Date.now())
  useEffect(() => {
    if (!active) return
    mountAtRef.current = Date.now()
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  if (!active) return 0
  const startMs = typeof timingStartedAt === "number" && timingStartedAt > 0 ? timingStartedAt : mountAtRef.current
  return Math.max(0, Math.floor((now - startMs) / 1000))
}

/** 用户消息已发出、模型还没出第一个字时的占位；超过 3 秒后静默显示已等待秒数。 */
export function ThinkingLine() {
  const elapsedSec = useLiveElapsedSec(true)
  return (
    <p className="flex items-center gap-2 px-0.5 text-[13px]">
      <span className="pulse-dot size-1.5 rounded-full bg-accent" />
      <span className="shimmer">正在思考</span>
      {elapsedSec >= 3 ? <span className="num text-xs text-mute">· {elapsedSec}s</span> : null}
    </p>
  )
}

/** 按同一提问批次合并对话流内的问答记录（兼容无 batchId 的旧本地记录）。 */
export function groupDecisionBatches(decisions: Decision[]): Decision[][] {
  const out: Decision[][] = []
  for (const d of decisions) {
    const prev = out.at(-1)
    if (d.batchId && prev?.[0]?.batchId === d.batchId) prev.push(d)
    else out.push([d])
  }
  return out
}

/** 作答或取消后在对话窗口打印的只读问答卡片（完整展示选项列表与选中态）。 */
export const DecisionCard = ({ decisions }: { decisions: Decision[] }) => {
  if (!decisions.length) return null
  const allDeclined = decisions.every((d) => d.declined)
  const caption = allDeclined
    ? (decisions.length > 1 ? `已取消提问 · ${decisions.length} 个问题` : "已取消提问")
    : `已确认 · ${decisions.length > 1 ? `${decisions.length} 个问题` : (decisions[0]?.header || "研究选择")}`
  return (
    <section aria-label={allDeclined ? "已取消的提问" : "已确认的选择"} className="space-y-1.5">
      <p className="px-0.5 text-[11.5px] text-mute">{caption}</p>
      <div className="divide-y divide-line/70 rounded-2xl border border-line bg-card">
        {decisions.map((d, idx) => {
          const opts = d.options ?? []
          const hasCustom = !d.declined && !!d.answer && (!opts.length || !opts.some((o) => o.label === d.answer))
          return (
            <div key={`${d.batchId ?? idx}-${idx}`} className="space-y-2.5 p-4">
              <p className="text-[13.5px] leading-relaxed font-semibold break-words [overflow-wrap:anywhere] text-ink">
                {tidyPaths(d.question)}
              </p>
              <ul className="space-y-1.5">
                {(() => {
                  let shownRec = false
                  return opts.map((o) => {
                    const selected = !d.declined && d.answer === o.label
                    const recMatch = /^(.*?)\s*(?:\(Recommended\)|（推荐）|\(推荐\))\s*$/i.exec(o.label)
                    const rec = Boolean(recMatch && recMatch[1]!.trim())
                    const showRec = rec && !shownRec
                    if (showRec) shownRec = true
                    const shownLabel = rec ? recMatch![1]!.trim() : o.label
                    return (
                      <li
                        key={o.label}
                        className={`flex items-start gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] ${
                          selected ? "border border-line-strong/80 bg-sunk/55" : ""
                        }`}
                      >
                        <span
                          aria-hidden
                          className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border ${
                            selected ? "border-ink bg-card" : "border-line-strong bg-card"
                          }`}
                        >
                          {selected ? <span className="size-2 rounded-full bg-ink" /> : null}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className={`flex flex-wrap items-center gap-1.5 break-words [overflow-wrap:anywhere] ${selected ? "font-semibold text-ink" : "font-medium text-ink/85"}`}>
                            <span>{tidyPaths(shownLabel)}</span>
                            {showRec ? (
                              <span className="inline-flex shrink-0 items-center rounded-md bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
                                推荐
                              </span>
                            ) : null}
                          </span>
                          {o.description ? (
                            <span className="mt-0.5 block text-[12px] leading-snug break-words [overflow-wrap:anywhere] text-soft">
                              {tidyPaths(o.description)}
                            </span>
                          ) : null}
                        </span>
                      </li>
                    )
                  })
                })()}
                {hasCustom ? (
                  <li className="flex items-start gap-2.5 rounded-xl border border-line-strong/80 bg-sunk/55 px-2.5 py-1.5 text-[13px]">
                    <span aria-hidden className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-ink bg-card">
                      <span className="size-2 rounded-full bg-ink" />
                    </span>
                    <span className="min-w-0 flex-1 font-semibold break-words [overflow-wrap:anywhere] text-ink">
                      {opts.length ? `其他：${tidyPaths(d.answer)}` : tidyPaths(d.answer)}
                    </span>
                  </li>
                ) : null}
              </ul>
            </div>
          )
        })}
      </div>
    </section>
  )
}

export const DecisionLine = ({ question, answer }: { question: string; answer: string }) => (
  <DecisionCard decisions={[{ question, answer, at: 0 }]} />
)

export type NoticeAction = { label: string; run: () => void }

export const NoticeBar = ({
  level,
  message,
  meta,
  retrying,
  networkRestored,
  action,
  secondaryAction,
  onClose,
}: {
  level: "warning" | "error"
  message: string
  meta?: NoticeMeta
  retrying?: boolean
  networkRestored?: boolean
  action?: NoticeAction
  secondaryAction?: NoticeAction
  onClose: () => void
}) => {
  const structured = !!meta && !retrying && (meta.detail || meta.category !== "general")
  const tone = level === "error" ? "bg-danger-soft text-danger border-danger/20" : "bg-warn-soft text-warn border-warn/25"
  const primaryBtnCls = "shrink-0 rounded-lg border border-current/25 bg-card/85 px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:bg-card"
  const secondaryBtnCls = "shrink-0 rounded-lg px-2 py-1 text-xs font-medium underline underline-offset-2 opacity-90 hover:opacity-100"
  if (!structured) {
    return (
      <div role="alert" className={`rise flex items-center gap-2 rounded-xl border px-3 py-2 text-[13px] ${tone}`}>
        <TriangleAlert size={14} className="shrink-0" aria-hidden /><span className="min-w-0 flex-1 break-words">{tidyPaths(message)}</span>
        {action ? <button type="button" onClick={action.run} className={primaryBtnCls}>{action.label}</button> : null}
        {secondaryAction ? <button type="button" onClick={secondaryAction.run} className={secondaryBtnCls}>{secondaryAction.label}</button> : null}
        <button type="button" aria-label="关闭提示" onClick={onClose} className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"><X size={14} /></button>
      </div>
    )
  }
  return (
    <div role="alert" className={`rise rounded-xl border px-3.5 py-2.5 text-[13px] ${tone}`}>
      <div className="flex items-start gap-2">
        <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium break-words">{tidyPaths(meta.title)}</span>
            {networkRestored ? (
              <span className="rounded-full border border-ok/35 bg-ok-soft px-2 py-px text-[11px] font-medium text-ok">网络已恢复</span>
            ) : null}
          </div>
          {meta.detail ? <p className="mt-0.5 text-xs leading-relaxed break-words opacity-90">{tidyPaths(meta.detail)}</p> : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {action ? (
            <button type="button" onClick={action.run} className={primaryBtnCls}>
              {action.label}
            </button>
          ) : null}
          {secondaryAction ? (
            <button type="button" onClick={secondaryAction.run} className={secondaryBtnCls}>
              {secondaryAction.label}
            </button>
          ) : null}
          <button type="button" aria-label="关闭提示" onClick={onClose} className="rounded p-0.5 opacity-70 hover:opacity-100"><X size={14} /></button>
        </div>
      </div>
    </div>
  )
}
