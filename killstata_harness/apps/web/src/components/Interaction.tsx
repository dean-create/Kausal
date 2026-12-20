import { AlertTriangle, Check, ChevronDown, Globe, Lock, Package, ShieldAlert, ShieldCheck, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { LazyBoundary, retryableLazy } from "./ErrorBoundary"
import type { Interaction, PendingValidator } from "../../../../packages/contract/src"
import { isImeComposing } from "../focus"
import { tidyPaths } from "../hygiene"
import { getCachedWorkspaceColumns } from "../data-profile"
import { studioApi } from "../lib/studio-api"
import { answer, cancelInteraction, useStore } from "../store"
import { ThreadModelSwitcher } from "./ModelChip"
import { visiblePendingValidators } from "./WorkflowHealth"

const CausalDagDrawer = retryableLazy(() => import("./CausalDagDrawer").then((m) => ({ default: m.CausalDagDrawer })))

const btn = "rounded-xl px-3.5 py-1.5 text-[13px] font-medium transition-all duration-100 ease-out active:scale-[0.98] disabled:opacity-50 disabled:active:scale-100 motion-reduce:active:scale-100"
const primary = `${btn} bg-accent text-accent-ink hover:opacity-90`
const ghost = `${btn} border border-line bg-card text-soft hover:bg-hover hover:text-ink`
const pillBase = "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"

const CORE_SPEC_LABELS = new Set([
  "被解释变量",
  "核心解释变量",
  "控制变量",
  "样本范围",
  "固定效应",
  "推断方式",
  "识别假设",
  "目标估计量",
])
const PILL_LIST_LABELS = new Set(["被解释变量", "核心解释变量", "控制变量", "固定效应"])
const EMPTY_VALIDATORS: PendingValidator[] = []

function formatCardValue(raw: string): string {
  const s = raw.trim()
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s)
      if (Array.isArray(arr)) return arr.length ? arr.join("、") : "（无）"
    } catch { /* 原样兜底 */ }
  }
  return raw.replace(/（聚类：(\[[^\]]*\])）/g, (_m, inner) => {
    try {
      const arr = JSON.parse(inner)
      if (Array.isArray(arr)) return arr.length ? `（聚类：${arr.join("、")}）` : ""
    } catch { /* 原样兜底 */ }
    return _m
  })
}

function parseListItems(raw: string): string[] | null {
  const s = raw.trim()
  if (!s || s === "（无）" || s === "无") return []
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s)
      if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean)
    } catch { /* 原样兜底 */ }
  }
  if (s.includes("、")) {
    return s.split("、").map((x) => x.trim()).filter(Boolean)
  }
  return [s]
}

function parsePermissionDetails(raw: string): { key: string; value: string }[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.entries(parsed).flatMap(([k, v]) => {
        if (v == null || v === false) return []
        const formatted = typeof v === "boolean"
          ? "允许"
          : Array.isArray(v)
            ? v.map((x) => (typeof x === "object" && x !== null ? JSON.stringify(x) : String(x))).join(", ")
            : typeof v === "object"
              ? JSON.stringify(v)
              : String(v)
        return [{ key: k, value: tidyPaths(formatted) }]
      })
    }
  } catch { /* 非 JSON 时按文本显示 */ }
  return [{ key: "权限范围", value: tidyPaths(trimmed) }]
}

function SpecValue({ text }: { text: string }) {
  const [more, setMore] = useState(false)
  const long = text.length > 72
  return (
    <dd className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-ink">
      <span className={long && !more ? "line-clamp-2" : undefined}>{text}</span>
      {long ? (
        <button type="button" onClick={() => setMore(!more)} className="mt-0.5 block text-[11px] font-medium text-accent hover:underline">
          {more ? "收起" : "展开"}
        </button>
      ) : null}
    </dd>
  )
}

function SpecCardView({ card, onApplyDagAdjustment }: { card: { title: string; rows: { label: string; value: string }[] }; onApplyDagAdjustment?: (adjSet: string[]) => void }) {
  const gate = useStore((s) => s?.dataQualityGate ?? null)
  const wsId = useStore((s) => s?.workspaceId)
  const availableColumns = getCachedWorkspaceColumns(wsId)
  const rawValidators = useStore((s) => s?.pendingValidators ?? EMPTY_VALIDATORS)
  const validators = visiblePendingValidators(rawValidators).filter((v) => !(gate && v.kind === "data_quality_gate"))

  const byLabel = new Map(card.rows.map((r) => [r.label, r.value]))
  const dep = formatCardValue(byLabel.get("被解释变量") ?? "")
  const exp = formatCardValue(byLabel.get("核心解释变量") ?? "")
  const ctrl = formatCardValue(byLabel.get("控制变量") ?? "（无）")
  const fe = formatCardValue(byLabel.get("固定效应") ?? "（无）")
  const estimand = (byLabel.get("目标估计量") ?? "").trim()
  const coreRows = card.rows.filter((r) => CORE_SPEC_LABELS.has(r.label))
  const alertRows = card.rows.filter((r) => r.label.startsWith("⚠️ "))
  const auditRows = card.rows.filter((r) => !CORE_SPEC_LABELS.has(r.label) && !r.label.startsWith("⚠️ "))
  const mergeRow = auditRows.find((r) => /^处理 \d+ · merge/.test(r.label))
  const formula = dep && exp ? `${dep} ~ ${exp}${ctrl !== "（无）" ? ` + ${ctrl}` : ""}${fe !== "（无）" ? ` | FE: ${fe}` : ""}` : ""

  return (
    <div className="mt-2.5 overflow-hidden rounded-xl border border-line bg-sunk/60 text-[12.5px]">
      {formula || estimand ? (
        <div className="border-b border-line bg-card px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {estimand ? (
              <span className="inline-flex shrink-0 items-center rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 font-mono text-[11px] font-medium text-accent">
                {estimand}
              </span>
            ) : null}
            {formula ? <p className="min-w-0 flex-1 font-mono text-[12px] leading-relaxed font-medium break-words [overflow-wrap:anywhere] text-accent">{formula}</p> : null}
          </div>
          {mergeRow ? (
            <p className="mt-1 truncate text-[11.5px] text-soft" title={tidyPaths(mergeRow.value)}>
              {tidyPaths(mergeRow.value.split("；").slice(0, 3).join(" · "))}
            </p>
          ) : null}
        </div>
      ) : null}

      {alertRows.map((alertRow, idx) => (
        <div key={`${alertRow.label}-${idx}`} role="note" className="flex items-start gap-2 border-b border-warn/35 bg-warn-soft/80 px-3.5 py-2 text-xs leading-relaxed text-warn">
          <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            <span className="font-semibold">{alertRow.label.replace(/^⚠️\s*/, "")}：</span>
            <span>{tidyPaths(alertRow.value)}</span>
          </div>
        </div>
      ))}

      {validators.length > 0 ? (
        <div role="note" className="flex flex-wrap items-start gap-1.5 border-b border-warn/30 bg-warn-soft/45 px-3.5 py-2 text-[11.5px] text-warn">
          <AlertTriangle size={13} aria-hidden className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {validators.map((v) => (
              <p key={v.id} className="break-words [overflow-wrap:anywhere]">
                <span className="font-medium">{tidyPaths(v.label)}</span>
                {v.detail ? <span className="text-soft"> · {tidyPaths(v.detail)}</span> : null}
              </p>
            ))}
          </div>
        </div>
      ) : null}

      <div>
        <dl tabIndex={0} aria-label={card.title} className="grid grid-cols-1 gap-x-4 gap-y-2 px-3.5 py-2.5 text-[12px] sm:grid-cols-2">
          {(() => {
            const isFull = (label: string) => label === "识别假设" || label === "样本范围"
            let colPos = 0
            return coreRows.map((r, idx) => {
              let fullWidth = isFull(r.label)
              if (!fullWidth && colPos === 0) {
                const next = coreRows[idx + 1]
                if (!next || isFull(next.label)) fullWidth = true
              }
              colPos = fullWidth ? 0 : (colPos === 0 ? 1 : 0)
              const listItems = PILL_LIST_LABELS.has(r.label) ? parseListItems(r.value) : null
              const isEstimand = r.label === "目标估计量"
              return (
                <div key={r.label} className={`flex min-w-0 flex-col gap-0.5 border-b border-line/60 pb-1.5 last:border-b-0 last:pb-0 ${fullWidth ? "sm:col-span-2" : ""}`}>
                  <dt className="text-[11px] font-medium text-mute">{r.label}</dt>
                  {listItems !== null ? (
                    <dd className="flex flex-wrap gap-1">
                      {listItems.length ? (
                        listItems.map((tok, tokIdx) => (
                          <span key={`${tok}-${tokIdx}`} className="inline-flex max-w-full items-center rounded-md border border-line bg-card px-1.5 py-px font-mono text-[11px] break-words [overflow-wrap:anywhere] text-ink">
                            {tok}
                          </span>
                        ))
                      ) : (
                        <span className="text-xs text-mute">（无）</span>
                      )}
                    </dd>
                  ) : isEstimand ? (
                    <dd>
                      <span className="inline-flex items-center rounded-md border border-accent/30 bg-accent-soft px-1.5 py-px font-mono text-[11px] font-medium text-accent">
                        {r.value.trim() || "—"}
                      </span>
                    </dd>
                  ) : (
                    <SpecValue text={tidyPaths(formatCardValue(r.value))} />
                  )}
                </div>
              )
            })
          })()}
        </dl>

        {auditRows.length ? (
          <details className="border-t border-line bg-card/75">
            <summary className="cursor-pointer px-3.5 py-2 text-xs font-medium text-mute hover:text-ink">
              审计与数据明细（{auditRows.length} 项）
            </summary>
            <dl className="divide-y divide-line border-t border-line text-xs">
              {auditRows.map((r) => (
                <div key={r.label} className="flex flex-col gap-0.5 px-3.5 py-2 sm:flex-row sm:gap-3">
                  <dt className="shrink-0 text-mute sm:w-28">{r.label}</dt>
                  <dd className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-soft">{tidyPaths(r.value)}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : null}
        {wsId && dep && dep !== "（无）" && exp && exp !== "（无）" ? (() => {
          const treatment = (parseListItems(byLabel.get("核心解释变量") ?? "") ?? [])[0] ?? exp
          const outcome = (parseListItems(byLabel.get("被解释变量") ?? "") ?? [])[0] ?? dep
          const controls = (parseListItems(byLabel.get("控制变量") ?? "") ?? []).filter((v) => v !== "（无）" && v !== "无" && v !== treatment && v !== outcome)
          return treatment && outcome && treatment !== outcome ? (
            <div className="border-t border-line bg-card/60 px-3 py-2">
              <LazyBoundary label="因果图" compact fallback={null}>
                <CausalDagDrawer treatment={treatment} outcome={outcome} initialVariables={controls} availableColumns={availableColumns} initialControls={controls} defaultOpen={false} onAnalyze={(payload) => studioApi.analyzeCausalDag(wsId, payload)} onApplyToSpec={onApplyDagAdjustment} />
              </LazyBoundary>
            </div>
          ) : null
        })() : null}
      </div>
    </div>
  )
}

function PackageInstallCard({ card }: { card: { title: string; rows: { label: string; value: string }[] } }) {
  return (
    <section aria-label={card.title} className="mt-2.5 overflow-hidden rounded-xl border border-line bg-sunk/60 text-[12.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-card px-3.5 py-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
          <Package size={14} aria-hidden className="text-accent" />
          <span>{card.title}</span>
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`${pillBase} border-ok/30 bg-ok-soft text-ok`}>
            <ShieldCheck size={11} aria-hidden />仅装当前项目纯二进制包
          </span>
          <span className={`${pillBase} border-line bg-sunk text-soft`}>
            <Lock size={11} aria-hidden />研究环境禁网
          </span>
        </div>
      </div>
      <dl tabIndex={0} aria-label="安装参数明细" className="thin-scroll max-h-[22vh] space-y-2 overflow-y-auto p-3">
        {card.rows.map((r) => {
          const isPackages = r.label === "目标包"
          const specs = isPackages ? r.value.split(",").map((x) => x.trim()).filter(Boolean) : []
          return (
            <div key={r.label} className="flex flex-col gap-1 rounded-lg border border-line/80 bg-card/85 px-2.5 py-2 sm:flex-row sm:items-start sm:gap-3">
              <dt className="shrink-0 text-[11.5px] font-medium text-mute sm:w-20">{r.label}</dt>
              {isPackages ? (
                <dd className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                  {specs.map((pkg) => (
                    <span key={pkg} className="inline-flex items-center rounded-md border border-accent/30 bg-accent-soft px-2 py-0.5 font-mono text-[11.5px] font-medium break-words [overflow-wrap:anywhere] text-accent">
                      {pkg}
                    </span>
                  ))}
                </dd>
              ) : (
                <dd className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-soft">{tidyPaths(r.value)}</dd>
              )}
            </div>
          )
        })}
      </dl>
    </section>
  )
}

function SampleDropCard({ card }: { card: { title: string; rows: { label: string; value: string }[] } }) {
  return (
    <section aria-label={card.title} className="mt-2.5 overflow-hidden rounded-xl border border-warn/45 bg-warn-soft/50 text-[12.5px]">
      <div className="flex items-center gap-1.5 border-b border-warn/30 bg-warn-soft/80 px-3.5 py-2 font-medium text-warn">
        <AlertTriangle size={14} aria-hidden className="shrink-0" />
        <span>{card.title}</span>
      </div>
      <dl tabIndex={0} aria-label={card.title} className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-3">
        {card.rows.map((r) => (
          <div key={r.label} className="rounded-lg border border-warn/25 bg-card/90 px-2.5 py-2">
            <dt className="text-[11px] font-medium text-mute">{r.label}</dt>
            <dd className="num mt-0.5 text-sm font-semibold break-words [overflow-wrap:anywhere] text-ink">{tidyPaths(r.value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function Approval({ i }: { i: Exclude<Interaction, { kind: "question" }> }) {
  const [busy, setBusy] = useState(false)
  const switchingModel = useStore((s) => !!s?.switchingModelThreadIds?.includes(i.threadId))
  const reply = async (approve: boolean, scope?: "once" | "session") => {
    if (busy || switchingModel) return
    setBusy(true)
    await answer(i.id, scope ? { kind: "decision", approve, scope } : { kind: "decision", approve })
    setBusy(false)
  }
  const title = i.kind === "command" ? (i.network ? "需要联网运行" : "需要在沙箱外运行") : i.kind === "fileChange" ? "需要修改文件" : "需要额外权限"
  const permissionItems = i.kind === "permissions" ? parsePermissionDetails(i.detail) : []

  return (
    <div className="rise thin-scroll max-h-[58vh] overflow-y-auto rounded-2xl border border-warn/40 bg-card p-4 shadow-pop">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-warn-soft text-warn">
            <ShieldAlert size={15} aria-hidden />
          </span>
          <span>{title}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`${pillBase} border-line bg-sunk text-soft`}>仅允许本次执行</span>
          {i.kind === "command" ? (
            <span className={`${pillBase} ${i.network ? "border-warn/35 bg-warn-soft text-warn" : "border-line bg-sunk text-soft"}`}>
              {i.network ? <Globe size={11} aria-hidden /> : <Lock size={11} aria-hidden />}
              {i.network ? "需要联网" : "沙箱外只读核验"}
            </span>
          ) : i.kind === "fileChange" ? (
            <span className={`${pillBase} border-line bg-sunk text-soft`}>工作区写操作</span>
          ) : (
            <span className={`${pillBase} border-line bg-sunk text-soft`}>额外权限申请</span>
          )}
        </div>
      </div>

      {i.reason ? <p className="mt-2 text-[13px] leading-relaxed break-words [overflow-wrap:anywhere] text-soft">{tidyPaths(i.reason)}</p> : null}

      {i.kind === "command" ? (
        <div className="mt-2.5 space-y-1.5">
          {i.cwd ? <p className="text-[11.5px] text-mute">执行目录：<span className="font-mono text-soft">{tidyPaths(i.cwd)}</span></p> : null}
          <pre tabIndex={0} role="group" aria-label="待审批命令" className="thin-scroll max-h-40 overflow-auto rounded-xl border border-line bg-sunk px-3 py-2 font-mono text-xs leading-relaxed break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-ink">
            {tidyPaths(i.command)}
          </pre>
        </div>
      ) : null}

      {i.kind === "permissions" && permissionItems.length ? (
        <div className="mt-2.5 flex min-w-0 flex-wrap gap-1.5">
          {permissionItems.map((entry, idx) => (
            <span key={`${entry.key}-${idx}`} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-lg border border-line bg-sunk px-2.5 py-1 text-xs text-soft">
              <span className="shrink-0 font-medium text-mute">{entry.key}：</span>
              <span className="min-w-0 max-w-full font-mono break-words [overflow-wrap:anywhere] text-ink">{entry.value}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
        <button type="button" className={ghost} disabled={busy || switchingModel} onClick={() => void reply(false)}>拒绝</button>
        {i.kind === "command" && !i.network ? (
          <button type="button" className={ghost} disabled={busy || switchingModel} onClick={() => void reply(true, "session")}>本次研究不再询问</button>
        ) : null}
        <button type="button" className={primary} disabled={busy || switchingModel} onClick={() => void reply(true)}>允许一次</button>
      </div>
    </div>
  )
}

const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"])
const NON_TEXT_INPUT_TYPES = new Set(["radio", "checkbox", "button", "submit", "reset"])
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset"])
/** 判断键盘事件是否源自输入态控件（含文本类 INPUT、TEXTAREA、SELECT、contenteditable 与常见输入 ARIA role；不拦截 radio/checkbox）。 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : ""
  if (tag === "TEXTAREA" || tag === "SELECT") return true
  if (tag === "INPUT") {
    const rawType = (el as HTMLInputElement).type || (typeof el.getAttribute === "function" ? el.getAttribute("type") : null) || "text"
    return !NON_TEXT_INPUT_TYPES.has(rawType.toLowerCase())
  }
  if (el.isContentEditable) return true
  const ce = typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null
  if (ce !== null && ce !== "false") return true
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role")?.toLowerCase() : undefined
  if (role && INPUT_ROLES.has(role)) return true
  if (typeof el.closest === "function") {
    if (el.closest('[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]')) {
      return true
    }
  }
  return false
}

/** 模型的提问：顶部横向问题标签 + 极简圆形单选 + 选中自动跳下一未答题，支持数字键选择、Enter 提交与 Esc 取消。 */
function Questions({ i, keyboard = true }: { i: Extract<Interaction, { kind: "question" }>; keyboard?: boolean }) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [otherActive, setOtherActive] = useState<Record<string, boolean>>({})
  const [activeIdx, setActiveIdx] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const switchingModel = useStore((s) => !!s?.switchingModelThreadIds?.includes(i.threadId))
  const box = useRef<HTMLDivElement>(null)
  const otherInputRef = useRef<HTMLInputElement>(null)
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const totalQuestions = i.questions.length
  const safeIdx = Math.min(Math.max(0, activeIdx), Math.max(0, totalQuestions - 1))
  const activeQ = i.questions[safeIdx]
  const answeredCount = i.questions.filter((q) => values[q.id]?.trim()).length
  const ready = totalQuestions > 0 && answeredCount === totalQuestions && !switchingModel

  const clearAdvanceTimer = () => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }
  }
  useEffect(() => () => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }
  }, [])

  const findNextUnanswered = (fromIdx: number, nextValues: Record<string, string>): number => {
    for (let offset = 1; offset < totalQuestions; offset++) {
      const idx = (fromIdx + offset) % totalQuestions
      if (!nextValues[i.questions[idx]!.id]?.trim()) return idx
    }
    return -1
  }

  const selectPresetOption = (qId: string, label: string, fromIdx: number) => {
    clearAdvanceTimer()
    setSubmitError(null)
    const nextValues = { ...values, [qId]: label }
    setValues(nextValues)
    setOtherActive((prev) => (prev[qId] ? { ...prev, [qId]: false } : prev))
    if (totalQuestions > 1) {
      const nextIdx = findNextUnanswered(fromIdx, nextValues)
      if (nextIdx >= 0 && nextIdx !== fromIdx) {
        advanceTimerRef.current = setTimeout(() => {
          advanceTimerRef.current = null
          setActiveIdx(nextIdx)
        }, 140)
      }
    }
  }

  const submit = async () => {
    if (!ready || busy) return
    setSubmitError(null)
    setBusy(true)
    try {
      const res = await answer(i.id, { kind: "answers", answers: Object.fromEntries(i.questions.map((q) => [q.id, [values[q.id]!]])) })
      if (res && !res.ok) setSubmitError(res.error || "提交失败，请重试或取消本次提问。")
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : "提交失败，请重试或取消本次提问。")
    } finally { setBusy(false) }
  }
  const cancel = async () => {
    if (busy || switchingModel) return
    clearAdvanceTimer()
    setBusy(true)
    try { await cancelInteraction(i) }
    finally { setBusy(false) }
  }
  // 提问卡出现时，如果焦点停在空的输入框里（刚发完消息），数字键和 Enter 会被它吃掉；空输入框就让出焦点。正在输入的内容不打断。
  useEffect(() => {
    if (!keyboard) return
    const el = document.activeElement
    if (el instanceof HTMLTextAreaElement && !el.value.trim()) el.blur()
  }, [keyboard])
  useEffect(() => {
    if (!keyboard || !activeQ) return
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e) || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      const tag = typeof el?.tagName === "string" ? el.tagName.toUpperCase() : ""
      const inputType = tag === "INPUT" ? ((el as HTMLInputElement).type || "").toLowerCase() : ""
      if (document.querySelector("[role=dialog], [role=menu], [role=listbox]")) return
      if (collapsed) return
      if (e.key === "Escape") {
        if (isEditableKeyboardTarget(el)) return
        e.preventDefault()
        clearAdvanceTimer()
        setCollapsed(true)
        return
      }
      if (isEditableKeyboardTarget(el) || tag === "BUTTON" || tag === "SUMMARY" || tag === "A" || BUTTON_INPUT_TYPES.has(inputType)) return
      if (/^[1-9]$/.test(e.key)) {
        const n = Number(e.key)
        if (n >= 1 && n <= activeQ.options.length) {
          e.preventDefault()
          selectPresetOption(activeQ.id, activeQ.options[n - 1]!.label, safeIdx)
        }
      } else if (e.key === "Enter" && (box.current?.contains(el) || !el || el === document.body)) {
        e.preventDefault()
        if (ready) {
          clearAdvanceTimer()
          void submit()
        } else if (values[activeQ.id]?.trim()) {
          const nextIdx = findNextUnanswered(safeIdx, values)
          if (nextIdx >= 0) setActiveIdx(nextIdx)
        }
      }
    }
    window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key)
  })

  if (!activeQ) return null
  const isPackageCard = activeQ.card && (activeQ.id === "approve_packages" || activeQ.card.title === "Python 扩展包安装申请")
  const isSampleDropCard = activeQ.card && (activeQ.id === "sample_drop_confirm" || activeQ.card.title === "大比例删样确认")
  const isSpecCard = activeQ.card && activeQ.card.title === "主规格卡"
  const currentVal = values[activeQ.id] ?? ""
  const matchesPreset = activeQ.options.some((o) => o.label === currentVal)
  const isOtherSelected = activeQ.isOther !== false && (!!otherActive[activeQ.id] || (!matchesPreset && !!currentVal))

  const applyDagAdjustmentToSpec = (adjSet: string[]) => {
    if (!activeQ) return
    const note = adjSet.length ? `按因果图建议调整控制变量为：${adjSet.join("、")}` : "按因果图建议不纳入额外控制变量（空调整集）"
    clearAdvanceTimer(); setSubmitError(null); setOtherActive((prev) => ({ ...prev, [activeQ.id]: true }))
    setValues((prev) => {
      const cur = prev[activeQ.id]?.trim() ?? ""
      if (!cur || activeQ.options.some((o) => o.label === cur)) return { ...prev, [activeQ.id]: note }
      return cur.includes(note) ? prev : { ...prev, [activeQ.id]: `${cur}；${note}` }
    })
  }

  return (
    <div ref={box} className="rise flex max-h-[58vh] flex-col overflow-hidden rounded-2xl border border-line bg-card shadow-pop">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 pt-2.5 pb-0">
        {totalQuestions > 1 ? (
          <div role="tablist" aria-label="待回答问题" className="thin-scroll flex min-w-0 flex-1 items-center gap-4 overflow-x-auto">
            {i.questions.map((q, idx) => {
              const active = idx === safeIdx
              const done = !!values[q.id]?.trim()
              return (
                <button
                  key={q.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => { clearAdvanceTimer(); setActiveIdx(idx); setCollapsed(false) }}
                  className={`relative inline-flex shrink-0 items-center gap-1.5 pb-2.5 text-[13px] transition-colors ${
                    active ? "font-semibold text-ink" : done ? "text-soft hover:text-ink" : "text-mute hover:text-ink"
                  }`}
                >
                  <span>{q.header || `问题 ${idx + 1}`}</span>
                  {done && !active ? <Check size={12} aria-hidden className="text-ok" /> : null}
                  {active ? <span aria-hidden className="absolute right-0 bottom-0 left-0 h-0.5 rounded-full bg-ink" /> : null}
                </button>
              )
            })}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => { if (collapsed) setCollapsed(false) }}
            className={`min-w-0 flex-1 truncate pb-2.5 text-left text-[13px] font-medium text-soft ${collapsed ? "cursor-pointer hover:text-ink" : "cursor-default"}`}
          >
            {activeQ.header || "需要你确认"}
          </button>
        )}
        <div className="mb-2 flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={collapsed ? "展开提问" : "收起提问"}
            aria-expanded={!collapsed}
            title={collapsed ? "展开提问" : "收起提问"}
            onClick={() => setCollapsed((v) => !v)}
            className="grid size-7 place-items-center rounded-lg text-mute transition-colors hover:bg-hover hover:text-ink"
          >
            <ChevronDown size={15} aria-hidden className={`transition-transform ${collapsed ? "rotate-180" : ""}`} />
          </button>
          <button
            type="button"
            aria-label="取消"
            disabled={busy || switchingModel}
            title="取消提问并停止本轮研究"
            onClick={() => void cancel()}
            className="grid size-7 place-items-center rounded-lg text-mute transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <X size={15} aria-hidden />
          </button>
        </div>
      </div>

      {!collapsed ? (
        <>
          <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 pt-2.5 pb-1.5">
            <fieldset key={activeQ.id} className="min-w-0">
              <legend className="w-full text-[14px] leading-relaxed font-semibold break-words [overflow-wrap:anywhere] text-ink">
                {activeQ.card?.title === "主规格卡" && /^请确认这次要估计的主规格/.test(activeQ.question) ? "确认本次估计的主规格" : activeQ.question}
              </legend>

              {activeQ.card ? (
                isSpecCard ? (
                  <SpecCardView card={activeQ.card} onApplyDagAdjustment={activeQ.isOther !== false ? applyDagAdjustmentToSpec : undefined} />
                ) : isPackageCard ? (
                  <PackageInstallCard card={activeQ.card} />
                ) : isSampleDropCard ? (
                  <SampleDropCard card={activeQ.card} />
                ) : (
                  <dl tabIndex={0} aria-label={activeQ.card.title} className="thin-scroll mt-2.5 max-h-[22vh] divide-y divide-line overflow-y-auto rounded-xl border border-line bg-sunk/70 text-[13px]">
                    {activeQ.card.rows.map((r) => (
                      <div key={r.label} className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:gap-3">
                        <dt className="shrink-0 text-mute sm:w-24">{r.label}</dt>
                        <dd className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-ink">{tidyPaths(formatCardValue(r.value))}</dd>
                      </div>
                    ))}
                  </dl>
                )
              ) : null}

              <div className="mt-2 space-y-0.5">
                {(() => {
                  let shownRecommended = false
                  return activeQ.options.map((o) => {
                    const selected = currentVal === o.label && !otherActive[activeQ.id]
                    const { displayLabel, recommended } = parseOptionRecommended(o.label)
                    const showRecommended = recommended && !shownRecommended
                    if (showRecommended) shownRecommended = true
                    return (
                      <label
                        key={o.label}
                        className={`group flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2 text-[13.5px] transition-colors focus-within:ring-2 focus-within:ring-accent/35 ${
                          selected
                            ? "border-ink bg-card"
                            : "border-transparent hover:bg-hover/65"
                        }`}
                      >
                        <input
                          type="radio"
                          name={activeQ.id}
                          className="sr-only"
                          checked={selected}
                          onChange={() => selectPresetOption(activeQ.id, o.label, safeIdx)}
                        />
                        <span
                          aria-hidden
                          className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border transition-colors ${
                            selected ? "border-ink bg-card" : "border-line-strong bg-card group-hover:border-soft"
                          }`}
                        >
                          {selected ? <span className="size-2 rounded-full bg-ink" /> : null}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5 font-medium break-words [overflow-wrap:anywhere] text-ink">
                            <span>{displayLabel}</span>
                            {showRecommended ? (
                              <span className="inline-flex shrink-0 items-center rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
                                推荐
                              </span>
                            ) : null}
                          </span>
                          {o.description ? <span className="mt-0.5 block text-[12.5px] leading-snug break-words [overflow-wrap:anywhere] text-soft">{o.description}</span> : null}
                        </span>
                      </label>
                    )
                  })
                })()}
                {activeQ.isOther !== false ? (
                  <div
                    onClick={() => {
                      clearAdvanceTimer()
                      setOtherActive((prev) => ({ ...prev, [activeQ.id]: true }))
                      if (matchesPreset && !otherActive[activeQ.id]) setValues((prev) => ({ ...prev, [activeQ.id]: "" }))
                      setTimeout(() => otherInputRef.current?.focus(), 0)
                    }}
                    className={`flex cursor-text items-center gap-3 rounded-xl border px-3.5 py-2 text-[13.5px] transition-colors focus-within:border-ink ${
                      isOtherSelected ? "border-ink bg-card" : "border-transparent hover:bg-hover/65"
                    }`}
                  >
                    <span
                      aria-hidden
                      className={`grid size-4 shrink-0 place-items-center rounded-full border ${
                        isOtherSelected ? "border-ink bg-card" : "border-line-strong bg-card"
                      }`}
                    >
                      {isOtherSelected ? <span className="size-2 rounded-full bg-ink" /> : null}
                    </span>
                    <input
                      ref={otherInputRef}
                      aria-label="其他回答"
                      placeholder={activeQ.options.length ? "其他" : "输入你的回答"}
                      className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:font-medium placeholder:text-ink/75"
                      value={matchesPreset && !otherActive[activeQ.id] ? "" : currentVal}
                      onFocus={() => {
                        clearAdvanceTimer()
                        setOtherActive((prev) => ({ ...prev, [activeQ.id]: true }))
                        if (matchesPreset && !otherActive[activeQ.id]) setValues((prev) => ({ ...prev, [activeQ.id]: "" }))
                      }}
                      onChange={(e) => {
                        setSubmitError(null)
                        setOtherActive((prev) => ({ ...prev, [activeQ.id]: true }))
                        setValues((prev) => ({ ...prev, [activeQ.id]: e.target.value }))
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isImeComposing(e)) {
                          e.preventDefault()
                          if (ready) void submit()
                          else if (values[activeQ.id]?.trim()) {
                            const nextIdx = findNextUnanswered(safeIdx, values)
                            if (nextIdx >= 0) setActiveIdx(nextIdx)
                          }
                        }
                      }}
                    />
                  </div>
                ) : null}
              </div>
            </fieldset>
          </div>
          <div className="shrink-0 space-y-1.5 px-4 pt-1.5 pb-2.5">
            {submitError ? (
              <p role="alert" data-testid="question-submit-error" className="rounded-lg border border-danger/35 bg-danger-soft px-3 py-1.5 text-[12px] text-danger">
                {submitError}
              </p>
            ) : null}
            <button
              type="button"
              aria-label="提交回答"
              disabled={!ready || busy || switchingModel}
              onClick={() => { clearAdvanceTimer(); void submit() }}
              className={`flex w-full items-center justify-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-all duration-100 ease-out motion-reduce:active:scale-100 ${
                ready && !busy && !switchingModel
                  ? "border-accent bg-accent text-accent-ink hover:opacity-90 active:scale-[0.98]"
                  : "cursor-not-allowed border-line bg-sunk/70 text-mute opacity-50"
              }`}
            >
              <span>提交回答</span>
              {totalQuestions > 1 ? <span aria-hidden className="num text-[12px] opacity-75">{answeredCount}/{totalQuestions}</span> : null}
            </button>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-mute">
              {keyboard ? (
                <span className="inline-flex items-center gap-1">
                  {activeQ.options.length > 0 ? (
                    <>
                      <kbd className="font-mono text-[11px]">
                        {activeQ.options.length === 1 ? "1" : `1–${Math.min(activeQ.options.length, 9)}`}
                      </kbd>
                      <span>快选</span>
                      <span aria-hidden className="opacity-50">·</span>
                    </>
                  ) : null}
                  <kbd className="font-mono text-[11px]">Esc</kbd>
                  <span>收起</span>
                </span>
              ) : <span />}
              <ThreadModelSwitcher threadId={i.threadId} />
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}

const RECOMMENDED_SUFFIX_RE = /^(.*?)\s*(?:\(Recommended\)|（推荐）|\(推荐\))\s*$/i

export function parseOptionRecommended(label: string): { displayLabel: string; recommended: boolean } {
  const m = RECOMMENDED_SUFFIX_RE.exec(label)
  if (m && m[1]!.trim()) return { displayLabel: m[1]!.trim(), recommended: true }
  return { displayLabel: label, recommended: false }
}

export function InteractionCard({ i, keyboard = true }: { i: Interaction; keyboard?: boolean }) {
  const readOnly = useStore((s) => s?.readOnlyDemo)
  if (readOnly) return (
    <section aria-label="录制时的确认" className="rounded-xl border border-line bg-card p-3.5 text-[13px]">
      <p className="mb-1 text-xs font-medium text-accent">录制时的确认 · 预设回答</p>
      {i.kind === "question" ? i.questions.map((q) => (
        <div key={q.id} className="mb-2">
          <p>{q.question}</p>
          {q.card ? <dl className="mt-1 text-soft">{q.card.rows.map((r) => <div key={r.label}><dt className="inline">{r.label}：</dt><dd className="inline">{r.value}</dd></div>)}</dl> : null}
          <p className="mt-1 text-soft">{q.options.map((o) => o.label).join(" / ")}</p>
        </div>
      )) : <p>{i.reason ?? "录制时的权限决定"}</p>}
    </section>
  )
  return i.kind === "question" ? <Questions i={i} keyboard={keyboard} /> : <Approval i={i} />
}
