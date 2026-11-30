import { CircleHelp, ShieldAlert } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { Interaction } from "../../../../packages/contract/src"
import { answer, cancelInteraction, useStore } from "../store"

const btn = "rounded-lg px-3.5 py-1.5 text-[13px] font-medium disabled:opacity-50"
const primary = `${btn} bg-accent text-accent-ink hover:opacity-90`
const ghost = `${btn} border border-line text-soft hover:bg-hover hover:text-ink`
const Kbd = ({ children }: { children: React.ReactNode }) => <kbd className="num rounded border border-line bg-sunk px-1 font-mono text-[10.5px] text-mute">{children}</kbd>

const CORE_SPEC_LABELS = new Set(["被解释变量", "核心解释变量", "控制变量", "样本范围", "固定效应", "推断方式", "识别假设"])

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
    } catch {}
    return _m
  })
}

function SpecValue({ text }: { text: string }) {
  const [more, setMore] = useState(false)
  const long = text.length > 72
  return (
    <dd className="min-w-0 flex-1 break-words">
      <span className={long && !more ? "line-clamp-2" : undefined}>{text}</span>
      {long ? <button type="button" onClick={() => setMore(!more)} className="mt-0.5 text-[11px] font-medium text-accent hover:underline">{more ? "收起" : "展开"}</button> : null}
    </dd>
  )
}

function SpecCardView({ card }: { card: { title: string; rows: { label: string; value: string }[] } }) {
  const byLabel = new Map(card.rows.map((r) => [r.label, r.value]))
  const dep = formatCardValue(byLabel.get("被解释变量") ?? "")
  const exp = formatCardValue(byLabel.get("核心解释变量") ?? "")
  const ctrl = formatCardValue(byLabel.get("控制变量") ?? "（无）")
  const fe = formatCardValue(byLabel.get("固定效应") ?? "（无）")
  const coreRows = card.rows.filter((r) => CORE_SPEC_LABELS.has(r.label))
  const auditRows = card.rows.filter((r) => !CORE_SPEC_LABELS.has(r.label))
  const mergeRow = auditRows.find((r) => /^处理 \d+ · merge/.test(r.label))
  const formula = dep && exp ? `${dep} ~ ${exp}${ctrl !== "（无）" ? ` + ${ctrl}` : ""}${fe !== "（无）" ? ` | FE: ${fe}` : ""}` : ""
  return (
    <div className="mt-2 overflow-hidden rounded-lg border border-line bg-sunk text-[12.5px]">
      {formula ? (
        <div className="border-b border-line bg-card px-2.5 py-1.5">
          <p className="font-mono text-[12px] font-medium text-accent break-all">{formula}</p>
          {mergeRow ? <p className="mt-0.5 truncate text-[11.5px] text-soft" title={mergeRow.value}>{mergeRow.value.split("；").slice(0, 3).join(" · ")}</p> : null}
        </div>
      ) : null}
      <div tabIndex={0} className="thin-scroll max-h-[24vh] overflow-y-auto">
        <dl aria-label={card.title} className="grid grid-cols-1 gap-px bg-line text-[12.5px] sm:grid-cols-2">
          {coreRows.map((r) => (
            <div key={r.label} className={`flex gap-2 bg-sunk px-2.5 py-1.5 ${r.label === "识别假设" ? "sm:col-span-2" : ""}`}>
              <dt className="w-20 shrink-0 text-mute">{r.label}</dt>
              <SpecValue text={formatCardValue(r.value)} />
            </div>
          ))}
        </dl>
        {auditRows.length ? (
          <details className="border-t border-line bg-card">
            <summary className="cursor-pointer px-2.5 py-1 text-xs text-mute hover:text-ink">审计与数据明细（{auditRows.length} 项）</summary>
            <dl className="divide-y divide-line border-t border-line text-xs">
              {auditRows.map((r) => (
                <div key={r.label} className="flex gap-2.5 px-2.5 py-1">
                  <dt className="w-24 shrink-0 text-mute">{r.label}</dt>
                  <dd className="min-w-0 flex-1 break-all text-soft">{r.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : null}
      </div>
    </div>
  )
}

function Approval({ i }: { i: Exclude<Interaction, { kind: "question" }> }) {
  const [busy, setBusy] = useState(false)
  const reply = async (approve: boolean) => { setBusy(true); await answer(i.id, { kind: "decision", approve }); setBusy(false) }
  const title = i.kind === "command" ? (i.network ? "需要联网运行" : "需要在沙箱外运行") : i.kind === "fileChange" ? "需要修改文件" : "需要额外权限"
  return (
    <div className="rise rounded-xl border border-warn/40 bg-card p-3.5 shadow-pop">
      <div className="flex items-center gap-2 text-[13.5px] font-medium"><ShieldAlert size={15} className="text-warn" />{title}</div>
      {i.reason ? <p className="mt-1.5 text-[13px] text-soft">{i.reason}</p> : null}
      {i.kind === "command" ? <pre tabIndex={0} role="group" aria-label="待审批命令" className="thin-scroll mt-2 max-h-40 overflow-auto rounded-lg border border-line bg-sunk px-3 py-2 font-mono text-xs whitespace-pre-wrap">{i.command}</pre> : null}
      <div className="mt-3 flex gap-2">
        <button className={primary} disabled={busy} onClick={() => reply(true)}>允许一次</button>
        <button className={ghost} disabled={busy} onClick={() => reply(false)}>拒绝</button>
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

/** 模型的提问：选项可用数字键选择（焦点不在输入框时），Enter 提交。 */
function Questions({ i, keyboard = true }: { i: Extract<Interaction, { kind: "question" }>; keyboard?: boolean }) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const ready = i.questions.every((q) => values[q.id]?.trim())
  const submit = async () => {
    if (!ready || busy) return
    setBusy(true)
    try { await answer(i.id, { kind: "answers", answers: Object.fromEntries(i.questions.map((q) => [q.id, [values[q.id]!]])) }) }
    finally { setBusy(false) }
  }
  const cancel = async () => {
    if (busy) return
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
    if (!keyboard) return
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      const tag = typeof el?.tagName === "string" ? el.tagName.toUpperCase() : ""
      const inputType = tag === "INPUT" ? ((el as HTMLInputElement).type || "").toLowerCase() : ""
      if (isEditableKeyboardTarget(el) || tag === "BUTTON" || tag === "SUMMARY" || tag === "A" || BUTTON_INPUT_TYPES.has(inputType)) return
      if (document.querySelector("[role=dialog]")) return
      const q = i.questions.find((x) => !values[x.id]) ?? i.questions.at(-1)!
      if (/^[1-9]$/.test(e.key)) {
        const n = Number(e.key)
        if (n >= 1 && n <= q.options.length) { e.preventDefault(); setValues((v) => ({ ...v, [q.id]: q.options[n - 1]!.label })) }
      } else if (e.key === "Enter" && (box.current?.contains(el) || !el || el === document.body)) {
        // 焦点在卡片里或页面空白处（刚按数字键选好）时，Enter 直接提交；焦点在别的控件上不抢。
        e.preventDefault(); void submit()
      }
    }
    window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key)
  })
  return (
    <div ref={box} className="rise flex max-h-[62vh] flex-col rounded-xl border border-accent/40 bg-card p-3 shadow-pop">
      <div className="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {i.questions.map((q) => (
          <fieldset key={q.id} className="min-w-0">
            <legend className="text-[13.5px] leading-relaxed font-medium"><span className="mb-0.5 flex items-center gap-1.5 text-xs font-medium text-accent"><CircleHelp size={13} />{q.header || "需要你确认"}</span>{q.card?.title === "主规格卡" && /^请确认这次要估计的主规格/.test(q.question) ? "确认本次估计的主规格" : q.question}</legend>
            {q.card ? (
              q.card.title === "主规格卡" && q.card.rows.length > 7 ? <SpecCardView card={q.card} /> : (
                <dl tabIndex={0} aria-label={q.card.title} className="thin-scroll mt-2 max-h-[22vh] divide-y divide-line overflow-y-auto rounded-lg border border-line bg-sunk text-[13px]">
                  {q.card.rows.map((r) => <div key={r.label} className="flex gap-3 px-3 py-1.5"><dt className="w-24 shrink-0 text-mute">{r.label}</dt><dd className="min-w-0 flex-1 break-words">{formatCardValue(r.value)}</dd></div>)}
                </dl>
              )
            ) : null}
            <div className="mt-2 space-y-1">
              {q.options.map((o, n) => (
                <label key={o.label} className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-1.5 text-[13px] transition-colors ${values[q.id] === o.label ? "border-accent bg-accent-soft" : "border-line hover:bg-hover"}`}>
                  <input type="radio" name={q.id} className="mt-1 accent-[var(--color-accent)]" checked={values[q.id] === o.label} onChange={() => setValues({ ...values, [q.id]: o.label })} />
                  <span className="min-w-0 flex-1"><span className="font-medium">{o.label}</span>{o.description ? <span className="block text-[12px] text-soft">{o.description}</span> : null}</span>
                  {keyboard && n < 9 ? <span aria-hidden className="mt-0.5 hidden sm:block"><Kbd>{n + 1}</Kbd></span> : null}
                </label>
              ))}
              {q.isOther !== false ? (
                <input aria-label="其他回答" placeholder={q.options.length ? "其他回答" : "输入你的回答"} className="w-full rounded-lg border border-line bg-transparent px-3 py-1.5 text-[13px] outline-none placeholder:text-mute focus:border-accent"
                  value={q.options.some((o) => o.label === values[q.id]) ? "" : values[q.id] ?? ""} onChange={(e) => setValues({ ...values, [q.id]: e.target.value })}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void submit() } }} />
              ) : null}
            </div>
          </fieldset>
        ))}
      </div>
      <div className="mt-2.5 flex shrink-0 items-center justify-end gap-2 border-t border-line pt-2.5">
        <button type="button" className={ghost} disabled={busy} title="取消提问并停止本轮研究" onClick={() => void cancel()}>取消</button>
        <button type="button" className={primary} disabled={!ready || busy} onClick={() => void submit()}>提交回答</button>
      </div>
    </div>
  )
}

export function InteractionCard({ i, keyboard = true }: { i: Interaction; keyboard?: boolean }) {
  const readOnly = useStore((s) => s.readOnlyDemo)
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
