import { X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { api } from "../api"
import { useModalFocus } from "../focus"

/** 只有标题、没有内容的模板：口径由用户自己写，这里不预填任何内容。 */
export const CONVENTIONS_TEMPLATE = "## 标准误口径\n\n\n## 样本筛选\n\n\n## 变量命名\n\n\n## 其他约定\n\n"
const bytesOf = (s: string) => new TextEncoder().encode(s).length

export function ConventionsDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null); const area = useRef<HTMLTextAreaElement>(null)
  useModalFocus(box, onClose)
  const [text, setText] = useState<string>(); const [max, setMax] = useState(8192); const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<{ ok: boolean; text: string }>()
  useEffect(() => { void api.conventions(workspaceId).then((r) => { setText(r.text); setMax(r.maxBytes); setTimeout(() => area.current?.focus(), 30) }).catch((e) => setMsg({ ok: false, text: String(e.message ?? e) })) }, [workspaceId])
  const used = bytesOf(text ?? ""); const over = used > max
  const save = async () => {
    setBusy(true); setMsg(undefined)
    try { await api.saveConventions(workspaceId, text ?? ""); setMsg({ ok: true, text: "已保存。修改只对新建的研究生效，已有研究继续使用创建时的约定。" }) }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }) } finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label="研究约定">
      <button aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className="rise relative flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-line bg-paper shadow-xl">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3"><h2 className="text-base font-semibold">研究约定</h2>
          <button aria-label="关闭" onClick={onClose} className="rounded-md p-1 text-soft hover:text-ink"><X size={18} /></button></div>
        <div className="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          <p className="text-[13px] leading-relaxed text-soft">写给这个工作区里所有新研究的固定要求，比如标准误口径、样本筛选、变量命名。新建研究时会交给模型遵守；<strong className="font-medium text-ink">修改只对之后新建的研究生效</strong>，已有研究继续使用创建时的约定。模型只能读到、改不了它。</p>
          {text === undefined ? <p className="text-sm text-mute">{msg?.text ?? "正在读取…"}</p> : (
            <>
              <label className="block text-[13px] font-medium text-soft" htmlFor="conv">约定内容（Markdown）</label>
              <textarea id="conv" ref={area} value={text} onChange={(e) => { setText(e.target.value); setMsg(undefined) }} rows={14} spellCheck={false}
                className="block w-full resize-y rounded-lg border border-line bg-card px-3 py-2 font-mono text-[13px] leading-relaxed outline-none focus:border-accent" placeholder="还没有约定。可以点“插入模板”，再自己填写。" />
              <div className="flex items-center justify-between gap-2 text-xs">
                <button type="button" onClick={() => { setText((t) => (t && t.trim() ? t.replace(/\s*$/, "\n\n") : "") + CONVENTIONS_TEMPLATE); area.current?.focus() }} className="text-soft underline underline-offset-2 hover:text-ink">插入模板</button>
                <span className={over ? "font-medium text-danger" : "text-mute"} aria-live="polite">{(used / 1024).toFixed(1)}KB / {(max / 1024).toFixed(0)}KB{over ? "，超出上限，无法保存" : ""}</span>
              </div>
            </>
          )}
          {msg && text !== undefined ? <p role={msg.ok ? "status" : "alert"} className={`text-[13px] ${msg.ok ? "text-ok" : "text-danger"}`}>{msg.text}</p> : null}
        </div>
        <div className="flex shrink-0 justify-end gap-2 border-t border-line px-5 py-3">
          <button onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-sm text-soft hover:text-ink">关闭</button>
          <button onClick={() => void save()} disabled={busy || text === undefined || over} className="rounded-lg bg-accent px-3.5 py-1.5 text-sm font-medium text-paper disabled:opacity-50">{busy ? "保存中…" : "保存"}</button>
        </div>
      </div>
    </div>
  )
}
