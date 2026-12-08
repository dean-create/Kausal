import { useEffect, useRef, useState } from "react"
import { api, isDemoReadOnly, isRevisionConflictError } from "../api"
import { tr, useLang } from "../prefs"

/** 只有标题、没有内容的模板：口径由用户自己写，这里不预填任何内容。 */
export const CONVENTIONS_TEMPLATE = "## 标准误口径\n\n\n## 样本筛选\n\n\n## 变量命名\n\n\n## 其他约定\n\n"

const bytesOf = (s: string) => new TextEncoder().encode(s).length

export function ConventionsSettings() {
  const lang = useLang()
  const readOnly = isDemoReadOnly()
  const area = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState<string>()
  const [revision, setRevision] = useState<number>()
  const [conflict, setConflict] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [max, setMax] = useState(8192)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>()

  useEffect(() => {
    if (readOnly) {
      setText("")
      return
    }
    let cancelled = false
    setConflict(false)
    void api.globalConventions()
      .then((r) => {
        if (cancelled) return
        setText(r.text)
        setMax(r.maxBytes)
        setRevision(r.revision)
        if (r.corruptError) setMsg({ ok: false, text: r.corruptError })
      })
      .catch((e) => {
        if (!cancelled) setMsg({ ok: false, text: String(e instanceof Error ? e.message : e) })
      })
    return () => { cancelled = true }
  }, [readOnly, reloadSeq])

  const used = bytesOf(text ?? "")
  const over = used > max

  const save = async () => {
    if (readOnly || busy || text === undefined || over) return
    setBusy(true)
    setMsg(undefined)
    setConflict(false)
    try {
      const res = await api.saveGlobalConventions(text, revision)
      if (typeof res?.revision === "number") setRevision(res.revision)
      setMsg({ ok: true, text: tr(lang, "已保存，下一条消息起生效。", "Saved. Applies starting from your next message.") })
    } catch (e) {
      if (isRevisionConflictError(e)) setConflict(true)
      else setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="min-w-0 flex-1 space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-ink">{tr(lang, "研究约定", "Research conventions")}</h2>
        <p className="mt-1 text-xs text-mute">
          {tr(lang, "保存后，下一条消息起所有研究都会遵守。", "Saved conventions apply to all research starting from the next message.")}
        </p>
      </div>

      {readOnly ? (
        <p className="rounded-2xl border border-line bg-sunk/40 px-4 py-3 text-xs text-mute">
          {tr(lang, "演示模式仅供查看，退出后可编辑全局研究约定。", "Read-only in demo mode.")}
        </p>
      ) : text === undefined ? (
        <p className="text-sm text-mute">{msg?.text ?? tr(lang, "正在读取…", "Loading…")}</p>
      ) : (
        <div className="space-y-3 rounded-2xl border border-line bg-card/70 p-4">
          <label className="block text-[13px] font-medium text-soft" htmlFor="global-conventions">
            {tr(lang, "约定内容（Markdown）", "Conventions (Markdown)")}
          </label>
          <textarea
            id="global-conventions"
            ref={area}
            value={text}
            onChange={(e) => { setText(e.target.value); setMsg(undefined) }}
            rows={14}
            spellCheck={false}
            placeholder={tr(lang, "还没有约定。可以点“插入模板”，再自己填写。", "No conventions yet. Insert a template or write your own.")}
            className="block w-full resize-y rounded-xl border border-line bg-bg px-3 py-2 font-mono text-[13px] leading-relaxed text-ink outline-none focus:border-accent"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <button
              type="button"
              onClick={() => {
                setText((t) => (t && t.trim() ? t.replace(/\s*$/, "\n\n") : "") + CONVENTIONS_TEMPLATE)
                area.current?.focus()
              }}
              className="text-soft underline underline-offset-2 hover:text-ink"
            >
              {tr(lang, "插入模板", "Insert template")}
            </button>
            <span className={over ? "font-medium text-danger" : "text-mute"} aria-live="polite">
              {(used / 1024).toFixed(1)}KB / {(max / 1024).toFixed(0)}KB{over ? tr(lang, "，超出上限，无法保存", ", exceeds limit") : ""}
            </span>
          </div>
          {conflict ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[13px] text-warn">
              <span>{tr(lang, "内容已在其他窗口更新，请刷新后重试", "Updated in another window. Refresh and try again.")}</span>
              <button
                type="button"
                onClick={() => { setConflict(false); setMsg(undefined); setReloadSeq((n) => n + 1) }}
                className="shrink-0 rounded-lg border border-warn/40 bg-card px-2.5 py-0.5 text-xs font-medium text-ink hover:bg-hover"
              >
                {tr(lang, "刷新", "Refresh")}
              </button>
            </div>
          ) : null}
          {msg ? (
            <p role={msg.ok ? "status" : "alert"} className={`text-[13px] ${msg.ok ? "text-ok" : "text-danger"}`}>
              {msg.text}
            </p>
          ) : null}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy || over}
              className="rounded-xl bg-accent px-4 py-1.5 text-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {busy ? tr(lang, "保存中…", "Saving…") : tr(lang, "保存", "Save")}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
