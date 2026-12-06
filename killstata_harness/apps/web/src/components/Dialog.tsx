import { useEffect, useRef, useState } from "react"
import { useModalFocus } from "../focus"

/** 通用确认/输入对话框：Esc 关闭，进入时聚焦，Enter 提交。 */
export function Dialog({ title, message, label, initial, confirm, danger, onSubmit, onClose }: {
  title: string; message?: string; label?: string; initial?: string; confirm: string; danger?: boolean
  onSubmit: (value: string) => void | Promise<void>; onClose: () => void
}) {
  const [value, setValue] = useState(initial ?? ""); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string>(); const input = useRef<HTMLInputElement>(null); const ok = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLFormElement>(null)
  useModalFocus(box, onClose)
  useEffect(() => { (label ? input.current : ok.current)?.focus(); input.current?.select() }, [])
  const submit = async () => {
    if (label && !value.trim()) return
    setBusy(true); setErr(undefined)
    try { await onSubmit(value); onClose() }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <button aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <form ref={box} onSubmit={(e) => { e.preventDefault(); void submit() }} className="rise relative w-full max-w-sm rounded-2xl border border-line bg-paper p-5 shadow-pop">
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        {message ? <p className="mt-2 text-sm leading-relaxed text-soft">{message}</p> : null}
        {label ? <label className="mt-3 block text-[13px] font-medium text-soft">{label}<input ref={input} value={value} onChange={(e) => { setValue(e.target.value); setErr(undefined) }} maxLength={200} className="mt-1.5 w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink outline-none focus:border-accent" /></label> : null}
        {err ? <p role="alert" className="mt-2.5 text-xs leading-relaxed text-danger">{err}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-xl border border-line bg-card px-3.5 py-1.5 text-sm text-soft hover:bg-hover hover:text-ink">取消</button>
          <button ref={ok} type="submit" disabled={busy || (!!label && !value.trim())} className={`rounded-xl px-3.5 py-1.5 text-sm font-medium text-paper disabled:opacity-50 ${danger ? "bg-danger" : "bg-accent"}`}>{confirm}</button>
        </div>
      </form>
    </div>
  )
}
