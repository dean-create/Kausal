import { ArrowUp, ChevronRight, FileSpreadsheet, Folder, FolderPlus, House, X } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { api, type LocalListing } from "../api"
import { isImeComposing, useModalFocus } from "../focus"
import { tidyPaths } from "../hygiene"
import { isTauriDesktop, pickNativeDirectory } from "../lib/desktop-bridge"
import { createWorkspace, openLocalFolderAsWorkspace } from "../store"

// 创建项目（单页合一形态）：顶部填写项目名称，下方可选绑定本机源文件夹作为只读工作目录。
// 绑定本地文件夹时不预先读取或复制任何文件（原文件不会被改动）。
const sep = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/")
const join = (base: string, name: string) => (base.endsWith(sep(base)) ? base + name : base + sep(base) + name)
const baseNameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""
const size = (n?: number) => (n === undefined ? "" : n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`)
const explainLocalError = (e: unknown) => ((e as { status?: number }).status === 404 && /not found/i.test((e as Error).message) ? "本地服务还不支持这个功能，请关闭后重新启动 Kausal。" : tidyPaths((e as Error).message))

export type CreateProjectTab = "blank" | "folder"

export function CreateProjectDialog({ onClose, initialTab = "blank" }: { onClose: () => void; initialTab?: CreateProjectTab }) {
  const box = useRef<HTMLDivElement>(null); useModalFocus(box, onClose)
  const nameInput = useRef<HTMLInputElement>(null)
  const autoNameRef = useRef("")
  const [name, setName] = useState("")
  const [browsing, setBrowsing] = useState(initialTab === "folder")
  const [selectedDir, setSelectedDir] = useState<string | null>(null)
  const [listing, setListing] = useState<LocalListing>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState(false)
  const desktop = isTauriDesktop()

  const syncAutoName = useCallback((dirPath: string) => {
    const folderBase = baseNameOf(dirPath)
    if (!folderBase) return
    setName((cur) => {
      if (!cur.trim() || cur.trim() === autoNameRef.current) {
        autoNameRef.current = folderBase
        return folderBase
      }
      return cur
    })
  }, [])

  const openFolderPicker = useCallback(async () => {
    if (desktop) {
      const picked = await pickNativeDirectory("选择项目源文件夹")
      if (picked) {
        setSelectedDir(picked)
        setBrowsing(false)
        setError(undefined)
        syncAutoName(picked)
      }
      return
    }
    setBrowsing(true)
  }, [desktop, syncAutoName])

  const go = useCallback(async (dir?: string) => {
    setLoading(true); setError(undefined)
    try {
      const l = await api.browseLocal(dir)
      setListing(l)
      setTyped(l.path)
      setSelectedDir(l.path)
      syncAutoName(l.path)
    } catch (e) {
      setError(explainLocalError(e))
    } finally {
      setLoading(false)
    }
  }, [syncAutoName])

  useEffect(() => {
    if (browsing && !listing && !loading && !error) void go()
  }, [browsing, listing, loading, error, go])

  useEffect(() => {
    if (initialTab === "blank") nameInput.current?.focus()
  }, [initialTab])

  const fileEntries = listing?.entries.filter((e) => e.kind === "file") ?? []
  const effectiveDir = browsing ? (error ? null : (listing?.path ?? selectedDir)) : selectedDir
  const canSubmit = !busy && !loading && !(browsing && !!error) && (!!effectiveDir || !!name.trim())

  const clearFolder = () => {
    setBrowsing(false)
    setSelectedDir(null)
    setError(undefined)
    if (autoNameRef.current && name.trim() === autoNameRef.current) {
      setName("")
      autoNameRef.current = ""
    }
  }

  const submit = async () => {
    if (!canSubmit) return
    const trimmed = name.trim()
    setBusy(true); setError(undefined)
    try {
      if (effectiveDir) {
        await openLocalFolderAsWorkspace(effectiveDir, trimmed || undefined)
      } else {
        await createWorkspace(trimmed)
      }
      onClose()
    } catch (e) {
      setError(explainLocalError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label="创建项目">
      <button type="button" aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className="rise relative flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-paper shadow-xl">
        <div className="flex shrink-0 items-center justify-between px-5 pt-4 pb-2">
          <h2 className="text-base font-semibold text-ink">创建项目</h2>
          <button type="button" aria-label="关闭" onClick={onClose} className="rounded-md p-1 text-soft hover:bg-hover hover:text-ink"><X size={17} /></button>
        </div>

        <form
          onSubmit={(e) => { e.preventDefault(); void submit() }}
          className="flex min-h-0 flex-1 flex-col px-5 pt-2 pb-4"
        >
          <div className="flex items-center overflow-hidden rounded-xl border border-line bg-card focus-within:border-line-strong">
            <span className="grid h-10 w-10 shrink-0 place-items-center border-r border-line text-soft" aria-hidden>
              <Folder size={15} />
            </span>
            <input
              id="ks-new-project-name"
              ref={nameInput}
              aria-label="项目名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="项目名称"
              className="h-10 min-w-0 flex-1 bg-transparent px-3 text-sm text-ink outline-none placeholder:text-mute"
            />
          </div>

          <div className="mt-4 flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-medium text-soft">源文件夹</span>
              {browsing || selectedDir ? (
                <button type="button" onClick={clearFolder} className="text-xs text-mute hover:text-ink">
                  移除文件夹
                </button>
              ) : null}
            </div>

            {!browsing ? (
              <div className="mt-2 flex flex-col items-center justify-center rounded-xl border border-line bg-sunk/45 px-4 py-6 text-center">
                {selectedDir ? (
                  <>
                    <p className="max-w-full truncate font-mono text-xs text-ink" title={selectedDir}>{selectedDir}</p>
                    <p className="mt-1 text-xs text-mute">已绑定项目文件夹，打开时不预先读取文件</p>
                    <button
                      type="button"
                      onClick={() => void openFolderPicker()}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1 text-xs font-medium text-ink shadow-card hover:bg-hover"
                    >
                      <FolderPlus size={13} aria-hidden />
                      <span>更换文件夹</span>
                    </button>
                  </>
                ) : (
                  <>
                    <p className="text-[13px] font-medium text-soft">在此电脑上添加文件夹</p>
                    <button
                      type="button"
                      aria-label="添加源文件夹"
                      onClick={() => void openFolderPicker()}
                      className="mt-2.5 inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-3.5 py-1.5 text-xs font-medium text-ink shadow-card hover:bg-hover"
                    >
                      <FolderPlus size={13} aria-hidden />
                      <span>添加</span>
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div className="mt-2 flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-card p-2.5">
                <p className="text-xs leading-relaxed text-mute">将所选文件夹设为项目工作目录（只读），打开时不预先读取文件，原文件不会被改动。</p>
                <div className="mt-2 flex shrink-0 items-center gap-1 rounded-lg bg-sunk px-1.5 py-1">
                  <button type="button" aria-label="回到主目录" title="主目录" onClick={() => void go()} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><House size={14} /></button>
                  <button type="button" aria-label="上一级" title="上一级" disabled={!listing?.parent} onClick={() => listing?.parent && void go(listing.parent)} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink disabled:opacity-40"><ArrowUp size={14} /></button>
                  <input
                    aria-label="当前目录（可直接输入路径，回车跳转）"
                    spellCheck={false}
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e)) {
                        e.preventDefault()
                        e.stopPropagation()
                        if (typed.trim()) void go(typed.trim())
                      }
                    }}
                    className="num h-7 min-w-0 flex-1 rounded-md bg-transparent px-1.5 text-[12.5px] text-soft outline-none focus:bg-card focus:text-ink focus:ring-1 focus:ring-accent"
                  />
                </div>
                <div className="thin-scroll mt-2 h-52 min-h-0 flex-1 overflow-y-auto rounded-lg border border-line" aria-busy={loading}>
                  {error ? <p role="alert" className="p-3 text-[13px] text-danger">{error}</p> : null}
                  {!error && listing && !listing.entries.length ? <p className="p-3 text-xs text-mute">这个目录里没有子目录或数据文件，仍可作为空白项目打开。</p> : null}
                  {!error ? listing?.entries.map((e) => {
                    const full = join(listing.path, e.name)
                    return e.kind === "dir" ? (
                      <button type="button" key={e.name} onClick={() => void go(full)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-hover"><Folder size={14} className="shrink-0 text-soft" aria-hidden /><span className="min-w-0 flex-1 truncate">{e.name}</span><ChevronRight size={13} className="shrink-0 text-mute" aria-hidden /></button>
                    ) : (
                      <div key={e.name} className="flex items-center gap-2 px-3 py-1.5 text-[13px] text-soft">
                        <FileSpreadsheet size={14} className="shrink-0 text-mute" aria-hidden /><span className="min-w-0 flex-1 truncate">{e.name}</span><span className="num shrink-0 text-xs text-mute">{size(e.size)}</span>
                      </div>
                    )
                  }) : null}
                  {!error && listing?.truncated ? <p className="p-3 text-xs text-mute">这个目录里条目太多，只显示前 500 个。</p> : null}
                </div>
                <p className="mt-1.5 text-xs text-mute" aria-live="polite">
                  {error ? "" : fileEntries.length ? `当前目录含 ${fileEntries.length} 个数据/参考文件` : "当前目录无数据文件"}
                </p>
              </div>
            )}
          </div>

          {!browsing && error ? <p role="alert" className="mt-2 text-[13px] text-danger">{error}</p> : null}

          <div className="mt-5 flex items-center justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded-full px-3.5 py-1.5 text-sm text-soft hover:bg-hover hover:text-ink">取消</button>
            <button type="submit" disabled={!canSubmit} className="rounded-full bg-ink px-4 py-1.5 text-sm font-medium text-bg transition-opacity hover:opacity-90 disabled:opacity-40">{busy ? "创建中…" : "创建项目"}</button>
          </div>
        </form>
      </div>
    </div>
  )
}

export const LocalImportDialog = CreateProjectDialog
