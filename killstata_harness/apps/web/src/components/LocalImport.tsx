import { ArrowUp, ChevronRight, Folder, FileSpreadsheet, House, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { api, type LocalImportResult, type LocalListing } from "../api"
import { useModalFocus } from "../focus"
import { refreshFiles, useStore } from "../store"

// 从本机选数据目录里的文件：Gateway 就在本机，由它列目录、复制文件进当前工作区的输入目录（原文件不动，只读来源）。
// 浏览器拿不到本机目录的路径，所以是应用内的目录浏览，不是系统的文件选择窗口。版式参照 deepseek-harness 的“选择工作区目录”。
const sep = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/")
const join = (base: string, name: string) => (base.endsWith(sep(base)) ? base + name : base + sep(base) + name)
const size = (n?: number) => (n === undefined ? "" : n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`)

export function LocalImportDialog({ onClose }: { onClose: () => void }) {
  const workspaceId = useStore((s) => s.workspaceId); const workspaceName = useStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.name)
  const box = useRef<HTMLDivElement>(null); useModalFocus(box, onClose)
  const [listing, setListing] = useState<LocalListing>(); const [error, setError] = useState<string>(); const [loading, setLoading] = useState(true)
  const [typed, setTyped] = useState(""); const [picked, setPicked] = useState<string[]>([]); const [busy, setBusy] = useState(false); const [result, setResult] = useState<LocalImportResult>()
  // 本地服务版本太旧（没有这个接口）时，后端只回一个 404：说清楚怎么办，不要把 “not found” 原样丢给用户。
  const explain = (e: unknown) => ((e as { status?: number }).status === 404 && /not found/i.test((e as Error).message) ? "本地服务还不支持这个功能，请关闭后重新启动 Kausal。" : (e as Error).message)
  const go = async (dir?: string) => {
    setLoading(true); setError(undefined)
    try { const l = await api.browseLocal(dir); setListing(l); setTyped(l.path) } catch (e) { setError(explain(e)) } finally { setLoading(false) }
  }
  useEffect(() => { void go() }, [])
  const toggle = (full: string) => setPicked((p) => (p.includes(full) ? p.filter((x) => x !== full) : [...p, full]))
  const run = async () => {
    if (!workspaceId || !picked.length) return
    setBusy(true); setError(undefined)
    try {
      const r = await api.importLocal(workspaceId, picked); await refreshFiles().catch(() => {})
      if (!r.failed.length) onClose(); else { setResult(r); setPicked(r.failed.map((f) => f.path)) }
    } catch (e) { setError(explain(e)) } finally { setBusy(false) }
  }
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label="从本机导入数据">
      <button aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className="rise relative flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-line bg-paper shadow-xl">
        <div className="flex shrink-0 items-center justify-between px-5 pt-4 pb-2"><h2 className="text-base font-semibold">从本机导入数据</h2>
          <button aria-label="关闭" onClick={onClose} className="rounded-md p-1 text-soft hover:text-ink"><X size={18} /></button></div>
        <p className="px-5 text-[13px] leading-relaxed text-mute">选中的数据文件会复制到“{workspaceName ?? "当前工作区"}”的输入目录，原文件不会被改动。</p>
        <div className="mx-5 mt-3 flex shrink-0 items-center gap-1 rounded-xl bg-sunk px-1.5 py-1">
          <button aria-label="回到主目录" title="主目录" onClick={() => void go()} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><House size={15} /></button>
          <button aria-label="上一级" title="上一级" disabled={!listing?.parent} onClick={() => listing?.parent && void go(listing.parent)} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink disabled:opacity-40"><ArrowUp size={15} /></button>
          <input aria-label="当前目录（可直接输入路径，回车跳转）" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); if (typed.trim()) void go(typed.trim()) } }}
            className="num h-7 min-w-0 flex-1 rounded-md bg-transparent px-1.5 text-[13px] text-soft outline-none focus:bg-card focus:text-ink focus:ring-1 focus:ring-accent" />
        </div>
        <div className="thin-scroll mx-5 mt-2 h-72 min-h-0 flex-1 overflow-y-auto rounded-xl border border-line" aria-busy={loading}>
          {error ? <p role="alert" className="p-3 text-[13px] text-danger">{error}</p> : null}
          {!error && listing && !listing.entries.length ? <p className="p-3 text-[13px] text-mute">这个目录里没有子目录或数据文件（csv、tsv、xlsx、xls、dta、parquet、txt、json）。</p> : null}
          {listing?.entries.map((e) => {
            const full = join(listing.path, e.name)
            return e.kind === "dir" ? (
              <button key={e.name} onClick={() => void go(full)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13.5px] hover:bg-hover"><Folder size={15} className="shrink-0 text-soft" aria-hidden /><span className="min-w-0 flex-1 truncate">{e.name}</span><ChevronRight size={14} className="shrink-0 text-mute" aria-hidden /></button>
            ) : (
              <label key={e.name} className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-[13.5px] hover:bg-hover focus-within:bg-hover">
                <input type="checkbox" checked={picked.includes(full)} onChange={() => toggle(full)} aria-label={`选择 ${e.name}`} />
                <FileSpreadsheet size={15} className="shrink-0 text-soft" aria-hidden /><span className="min-w-0 flex-1 truncate">{e.name}</span><span className="num shrink-0 text-xs text-mute">{size(e.size)}</span>
              </label>
            )
          })}
          {listing?.truncated ? <p className="p-3 text-xs text-mute">这个目录里条目太多，只显示前 500 个。</p> : null}
        </div>
        {result?.failed.length ? (
          <div role="alert" className="mx-5 mt-2 rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
            {result.imported.length ? <p>已导入 {result.imported.length} 个文件；以下没有导入：</p> : <p>没有导入：</p>}
            <ul className="mt-1 space-y-0.5">{result.failed.map((f) => <li key={f.path}><span className="font-medium">{f.path.split(/[\\/]/).pop()}</span>：{f.error}</li>)}</ul>
          </div>
        ) : null}
        <div className="flex shrink-0 items-center gap-2 px-5 py-3">
          <span className="min-w-0 flex-1 text-[13px] text-mute" aria-live="polite">已选 {picked.length} 个文件</span>
          <button onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-sm text-soft hover:text-ink">{result ? "完成" : "取消"}</button>
          <button disabled={!picked.length || busy || !workspaceId} onClick={() => void run()} className="rounded-lg bg-accent px-3.5 py-1.5 text-sm font-medium text-paper disabled:opacity-50">{busy ? "导入中…" : "导入"}</button>
        </div>
      </div>
    </div>
  )
}
