// Quick Entry 极简浮窗（?ks-quick-entry=1）：选项目 + 输入研究问题 + 回车发起 + Esc 隐藏。
import { ArrowUp, Folder, X } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { WorkspaceInfo } from "../../../../packages/contract/src"
import { api } from "../api"
import { isImeComposing } from "../focus"
import {
  getDesktopInfo,
  hideQuickEntry,
  isTauriDesktop,
  setDesktopWindowTheme,
  submitQuickEntry,
} from "../lib/desktop-bridge"
import { loadLastWorkspaceId } from "../lib/session-restore"
import { usePrefs } from "../prefs"
import { handleDesktopDragMouseDown } from "./DesktopTitlebar"
import { Logo } from "./Logo"

export type QuickEntryProps = {
  /** 仅用于状态画廊与单测静态预览（零网络请求）。 */
  staticView?: boolean
  staticWorkspaces?: readonly WorkspaceInfo[]
  initialPrompt?: string
}

export function QuickEntry({
  staticView = false,
  staticWorkspaces,
  initialPrompt = "",
}: QuickEntryProps = {}) {
  const theme = usePrefs((p) => p.theme)
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceInfo[]>(() => staticWorkspaces ?? [])
  const [selectedWsId, setSelectedWsId] = useState<string>(() => {
    if (staticWorkspaces?.length) return staticWorkspaces[0]!.id
    return loadLastWorkspaceId() ?? ""
  })
  const [prompt, setPrompt] = useState(initialPrompt)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const refreshWorkspaces = useCallback(async () => {
    if (staticView) return
    try {
      const list = await api.workspaces()
      setWorkspaces(list)
      setSelectedWsId((cur) => {
        if (cur && list.some((w) => w.id === cur)) return cur
        const last = loadLastWorkspaceId()
        if (last && list.some((w) => w.id === last)) return last
        return list[0]?.id ?? ""
      })
    } catch {
      // Gateway 尚未就绪或离线时静默保留当前选项
    }
  }, [staticView])

  useEffect(() => {
    if (staticView) return
    void getDesktopInfo()
    void refreshWorkspaces()
    inputRef.current?.focus()
  }, [staticView, refreshWorkspaces])

  useEffect(() => {
    if (staticView || !isTauriDesktop()) return
    void setDesktopWindowTheme(theme === "system" ? null : theme)
  }, [staticView, theme])

  // 浮窗重新唤起获得焦点时自动聚焦输入框并刷新项目列表；按 Esc 立即隐藏。
  useEffect(() => {
    if (staticView) return
    const onFocus = () => {
      void refreshWorkspaces()
      inputRef.current?.focus()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeComposing(e)) {
        e.preventDefault()
        void hideQuickEntry()
      }
    }
    window.addEventListener("focus", onFocus)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("focus", onFocus)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [staticView, refreshWorkspaces])

  const submit = async () => {
    const clean = prompt.trim()
    if (!clean || submitting) return
    if (staticView) return
    setSubmitting(true)
    setError(null)
    try {
      const ok = await submitQuickEntry(clean, selectedWsId || null)
      if (ok) {
        setPrompt("")
      } else {
        setError("未能发送到主窗口，请重试")
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className={
        staticView
          ? "w-full max-w-[640px] overflow-hidden rounded-2xl border border-line-strong bg-card text-ink shadow-pop"
          : "flex h-full w-full flex-col overflow-hidden rounded-2xl border border-line-strong bg-card/95 text-ink shadow-pop"
      }
    >
      <div
        onMouseDown={(e) => handleDesktopDragMouseDown(e, undefined, staticView)}
        className="flex h-9 shrink-0 select-none items-center gap-2 border-b border-line/80 px-3"
      >
        <Logo size={15} className="shrink-0" />
        <label className="flex min-w-0 items-center gap-1.5" data-no-drag="1">
          <Folder size={12.5} aria-hidden className="shrink-0 text-soft" />
          <span className="sr-only">选择项目</span>
          <select
            aria-label="目标项目"
            value={selectedWsId}
            onChange={(e) => setSelectedWsId(e.target.value)}
            className="h-6 max-w-52 truncate rounded-md border border-transparent bg-transparent pr-1 text-[12px] font-medium text-ink outline-none hover:bg-hover focus:border-accent"
          >
            {workspaces.length ? (
              workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))
            ) : (
              <option value="">自动新建项目</option>
            )}
          </select>
        </label>

        <span className="min-w-2 flex-1" />

        {error ? (
          <span role="alert" className="truncate text-[11px] text-danger">
            {error}
          </span>
        ) : (
          <span className="hidden text-[11px] text-mute sm:inline">Enter 发送 · Esc 隐藏</span>
        )}

        <button
          type="button"
          data-no-drag="1"
          aria-label="隐藏快速提问"
          title="隐藏（Esc）"
          onClick={() => { if (!staticView) void hideQuickEntry() }}
          className="grid size-6 shrink-0 place-items-center rounded-md text-soft transition-colors hover:bg-hover hover:text-ink"
        >
          <X size={13} aria-hidden />
        </button>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
        className="flex min-h-[104px] flex-1 items-center gap-2.5 px-3.5 py-2.5"
      >
        <textarea
          ref={inputRef}
          rows={2}
          autoFocus={!staticView}
          aria-label="快速研究提问"
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value)
            if (error) setError(null)
          }}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              void submit()
            } else if (e.key === "Escape") {
              e.preventDefault()
              if (!staticView) void hideQuickEntry()
            }
          }}
          placeholder="输入研究问题或实证指令，回车直接开始…"
          className="ks-composer-input h-full min-h-[56px] w-full flex-1 resize-none bg-transparent text-[14px] leading-relaxed text-ink outline-none placeholder:text-mute"
        />
        <button
          type="submit"
          aria-label="发送研究问题"
          disabled={!prompt.trim() || submitting}
          className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-35"
        >
          <ArrowUp size={16} aria-hidden />
        </button>
      </form>
    </div>
  )
}

const GALLERY_QUICK_WORKSPACES: WorkspaceInfo[] = [
  { id: "ws-did", name: "贸易冲击 DID", createdAt: 1700000000000, sourceDir: "/Users/researcher/trade-did" },
  { id: "ws-green", name: "绿色金融面板", createdAt: 1700000001000 },
]

/** 仅供状态画廊静态预览 Quick Entry 浮窗（零网络请求）。 */
export function QuickEntryGalleryPreview() {
  return (
    <QuickEntry
      staticView
      staticWorkspaces={GALLERY_QUICK_WORKSPACES}
      initialPrompt="对 did.xlsx 做交错 DID 事件研究并检查平行趋势"
    />
  )
}
