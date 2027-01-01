// 极简 IDE 多标签工作台条与预览外壳（支持固定、关闭、中键/右键关闭其他与快捷键循环切换）。
import { FileCode2, FileSpreadsheet, FileText, Image as ImageIcon, LayoutGrid, Pin, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { FileEntry } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isImeComposing } from "../focus"
import { isCodeHighlightable } from "../lib/code-syntax-diff"
import {
  activateWorkbenchTab, closeOtherWorkbenchTabs, closeWorkbenchTab, cycleWorkbenchTab,
  getWorkspaceWorkbenchTabs, showWorkbenchHome, syncPreviewIntoWorkbenchTabs, togglePinWorkbenchTab,
  useWorkspaceWorkbenchTabs, workbenchTabId, type WorkbenchTab,
} from "../lib/workbench-tabs"
import { setPreview, type PreviewTarget } from "../store"
import type { CodeCompareCandidate } from "./CodeAndDiffView"
import { handleDesktopDragMouseDown } from "./DesktopTitlebar"
import { LazyBoundary, retryableLazy } from "./ErrorBoundary"
import { previewKind } from "./preview-kind"

const Preview = retryableLazy(() => import("./Preview").then((m) => ({ default: m.Preview })))

const makeStaticTab = (title: string, previewScope: NonNullable<PreviewTarget["previewScope"]>, pinned?: boolean, openedAt = 1): WorkbenchTab => {
  const folder = previewScope === "inputs" ? "inputs" : "outputs"
  const url = `/api/workspaces/demo/files/${folder}/${encodeURIComponent(title)}`
  const target: PreviewTarget = { title, url, download: url, previewScope, workspaceId: "demo" }
  return { id: workbenchTabId(target), title, target, ...(pinned ? { pinned: true } : {}), openedAt }
}

const STATIC_PREVIEW_TABS: readonly WorkbenchTab[] = Object.freeze([
  makeStaticTab("did.xlsx", "inputs", true, 1),
  makeStaticTab("analysis.py", "files", false, 2),
  makeStaticTab("table1.docx", "files", false, 3),
])
const STATIC_ACTIVE_TAB_ID = STATIC_PREVIEW_TABS[1]!.id

/** 提取展示用短文件名（完整相对路径保留在 title 悬浮提示中）。 */
export function shortTabName(relPath: string): string {
  const parts = relPath.replaceAll("\\", "/").split("/").filter(Boolean)
  return parts[parts.length - 1] ?? relPath
}

function tabFileIcon(path: string) {
  if (previewKind(path) === "image") return ImageIcon
  if (/\.(csv|tsv|xlsx?|xlsm|dta|z?sav|parquet|pq)$/i.test(path)) return FileSpreadsheet
  if (/\.(py|do|r|sql|json|toml|ya?ml)$/i.test(path)) return FileCode2
  return FileText
}

/** 同步 store.preview 到多标签状态源，并注册 Alt+]/Alt+[ 循环切标签快捷键。 */
export function useWorkbenchTabSync(workspaceId: string | undefined, preview: PreviewTarget | undefined, enabled = true): void {
  useEffect(() => {
    if (enabled) syncPreviewIntoWorkbenchTabs(workspaceId, preview)
  }, [enabled, workspaceId, preview])

  useEffect(() => {
    if (!enabled || !workspaceId || typeof window === "undefined") return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e) || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      if (typeof document !== "undefined") {
        if (document.querySelector('[data-shortcut-recorder="1"]')) return
        const el = document.activeElement as HTMLElement | null
        if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return
      }
      const isNext = e.code === "BracketRight" || e.key === "]"
      const isPrev = e.code === "BracketLeft" || e.key === "["
      if ((!isNext && !isPrev) || getWorkspaceWorkbenchTabs(workspaceId).tabs.length === 0) return
      e.preventDefault()
      cycleWorkbenchTab(workspaceId, isNext ? 1 : -1)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [enabled, workspaceId])
}

export type WorkbenchTabBarProps = { workspaceId?: string; staticPreview?: boolean; macTrafficLights?: boolean; winControlsRight?: boolean }

export function WorkbenchTabBar({ workspaceId, staticPreview, macTrafficLights, winControlsRight }: WorkbenchTabBarProps) {
  const storeState = useWorkspaceWorkbenchTabs(staticPreview ? undefined : workspaceId)
  const [menu, setMenu] = useState<{ tabId: string; x: number; y: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const tabs = staticPreview ? STATIC_PREVIEW_TABS : storeState.tabs
  const activeTabId = staticPreview ? STATIC_ACTIVE_TAB_ID : storeState.activeTabId

  useEffect(() => {
    if (!menu || typeof window === "undefined") return
    const close = () => setMenu(null)
    const onPointerDown = (e: Event) => { if (!menuRef.current?.contains(e.target as Node | null)) close() }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close() }
    window.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKey)
    window.addEventListener("blur", close)
    window.addEventListener("scroll", close, true)
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true)
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", close)
      window.removeEventListener("scroll", close, true)
    }
  }, [menu])

  if (!staticPreview && tabs.length === 0) return null

  const topChrome = Boolean(macTrafficLights || winControlsRight)
  const menuTab = menu ? tabs.find((t) => t.id === menu.tabId) : undefined
  const hasOtherClosable = menuTab ? tabs.some((t) => t.id !== menuTab.id && !t.pinned) : false
  const winW = typeof window !== "undefined" ? window.innerWidth : 1024
  const winH = typeof window !== "undefined" ? window.innerHeight : 768

  return (
    <>
      <div
        onMouseDown={topChrome ? (e) => handleDesktopDragMouseDown(e) : undefined}
        className={`flex shrink-0 items-center border-b border-line bg-sunk ${topChrome ? `h-11 ${macTrafficLights ? "pl-[76px]" : "pl-2"} ${winControlsRight ? "pr-[138px]" : "pr-2"}` : "px-2 py-1"}`}
      >
        <div role="tablist" aria-label="已打开的文件标签" className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <button
            type="button" role="tab" aria-selected={!activeTabId} title="返回工作台主视图"
            onClick={() => { if (!staticPreview && workspaceId) showWorkbenchHome(workspaceId) }}
            className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[12px] whitespace-nowrap transition-colors ${!activeTabId ? "border-line-strong bg-card font-medium text-ink shadow-card" : "border-transparent text-soft hover:bg-hover hover:text-ink"}`}
          >
            <LayoutGrid size={12} aria-hidden className="shrink-0" />
            <span>工作台</span>
          </button>
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-line" />
          {tabs.map((tab) => {
            const selected = activeTabId === tab.id
            const Icon = tabFileIcon(tab.title)
            const label = shortTabName(tab.title)
            return (
              <div key={tab.id} role="presentation" className={`group flex max-w-[196px] shrink-0 items-center rounded-md border transition-colors ${selected ? "border-line-strong bg-card text-ink shadow-card" : "border-transparent text-soft hover:bg-hover hover:text-ink"}`}>
                <button
                  type="button" role="tab" aria-selected={selected} title={tab.title}
                  onClick={() => { if (!staticPreview && workspaceId) activateWorkbenchTab(workspaceId, tab.id) }}
                  onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); if (!staticPreview && workspaceId) closeWorkbenchTab(workspaceId, tab.id) } }}
                  onContextMenu={(e) => { if (!staticPreview && workspaceId) { e.preventDefault(); setMenu({ tabId: tab.id, x: e.clientX, y: e.clientY }) } }}
                  className="flex min-w-0 items-center gap-1.5 py-1 pr-1 pl-2 text-left text-[12px] whitespace-nowrap"
                >
                  <Icon size={12} aria-hidden className={`shrink-0 ${selected ? "text-accent" : "text-mute"}`} />
                  <span className={`truncate font-mono text-[11.5px] ${selected ? "font-medium" : ""}`}>{label}</span>
                </button>
                <button
                  type="button" aria-label={tab.pinned ? `取消固定 ${label}` : `固定 ${label}`} aria-pressed={Boolean(tab.pinned)} title={tab.pinned ? "取消固定" : "固定标签"}
                  onClick={() => { if (!staticPreview && workspaceId) togglePinWorkbenchTab(workspaceId, tab.id) }}
                  className={tab.pinned ? "grid size-5 shrink-0 place-items-center rounded text-accent hover:bg-hover" : "sr-only focus:not-sr-only focus:grid focus:size-5 focus:shrink-0 focus:place-items-center focus:rounded focus:text-mute focus:hover:bg-hover focus:hover:text-ink"}
                >
                  <Pin size={11} aria-hidden />
                </button>
                <button
                  type="button" aria-label={`关闭 ${label}`} title="关闭标签"
                  onClick={() => { if (!staticPreview && workspaceId) closeWorkbenchTab(workspaceId, tab.id) }}
                  className="mr-0.5 grid size-5 shrink-0 place-items-center rounded text-mute opacity-75 transition-opacity hover:bg-hover hover:text-ink hover:opacity-100"
                >
                  <X size={11} aria-hidden />
                </button>
              </div>
            )
          })}
        </div>
      </div>
      {menu && menuTab && workspaceId && !staticPreview && typeof document !== "undefined" && document.body
        ? createPortal(
            <div
              ref={menuRef} role="menu" aria-label="标签操作"
              style={{ left: Math.max(8, Math.min(menu.x, winW - 148)), top: Math.max(8, Math.min(menu.y, winH - 116)) }}
              className="fixed z-[80] w-36 rounded-lg border border-line bg-card p-1 text-xs shadow-pop"
            >
              <button type="button" role="menuitem" onClick={() => { togglePinWorkbenchTab(workspaceId, menuTab.id); setMenu(null) }} className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-ink hover:bg-hover">
                {menuTab.pinned ? "取消固定" : "固定标签"}
              </button>
              <button type="button" role="menuitem" disabled={!hasOtherClosable} onClick={() => { closeOtherWorkbenchTabs(workspaceId, menuTab.id); setMenu(null) }} className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-ink hover:bg-hover disabled:opacity-40">
                关闭其他标签
              </button>
              <button type="button" role="menuitem" onClick={() => { closeWorkbenchTab(workspaceId, menuTab.id); setMenu(null) }} className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-danger hover:bg-danger-soft">
                关闭标签
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

export type WorkbenchPreviewShellProps = {
  workspaceId?: string; view: PreviewTarget; inputs: readonly FileEntry[]; sourceFiles: readonly FileEntry[]; outputs: readonly FileEntry[]
  filesGeneration: number; expanded?: boolean; onToggleExpand?: () => void; onClose: () => void
  detached?: boolean; macTrafficLights?: boolean; winControlsRight?: boolean; skipSync?: boolean
}

export function WorkbenchPreviewShell({ workspaceId, view, inputs, sourceFiles, outputs, filesGeneration, expanded, onToggleExpand, onClose, detached, macTrafficLights, winControlsRight, skipSync }: WorkbenchPreviewShellProps) {
  useWorkbenchTabSync(workspaceId, view, !skipSync)
  const { tabs } = useWorkspaceWorkbenchTabs(workspaceId)
  const hasTabs = tabs.length > 0
  const matchedFile = view.previewScope === "inputs" ? inputs.find((f) => f.path === view.title) : view.previewScope === "source" ? sourceFiles.find((f) => f.path === view.title) : outputs.find((f) => f.path === view.title)
  const previewVersion = matchedFile ? `${matchedFile.modifiedAt}:${matchedFile.size}` : `${filesGeneration}`
  const targetWs = view.workspaceId ?? workspaceId
  const compareCandidates = useMemo<CodeCompareCandidate[]>(() => {
    if (isDemoReadOnly() || !targetWs || !isCodeHighlightable(view.title)) return []
    const curScope = view.previewScope === "inputs" ? "inputs" : view.previewScope === "source" ? "source" : "outputs"
    const curExt = (/\.[^.]+$/.exec(view.title)?.[0] ?? "").toLowerCase()
    const isInternal = (rel: string) => {
      const segs = rel.replaceAll("\\", "/").replace(/^\/+/, "").split("/").filter(Boolean)
      if (!segs.length || segs[0] === "managed" || segs[0] === "ledger" || segs.some((s) => s.startsWith("."))) return true
      const base = segs[segs.length - 1]!.toLowerCase()
      return base === "sample_flow.json" || base === "data_checks.json" || base.endsWith(".meta.json") || /^validation_.*\.json$/.test(base)
    }
    const out: CodeCompareCandidate[] = []
    const add = (scopeTag: "outputs" | "source" | "inputs", badge: string, p: string, targetUrl: string) => {
      if (scopeTag === curScope && p === view.title) return
      if (!isCodeHighlightable(p)) return
      out.push({ id: `${scopeTag}:${p}`, label: p, badge, url: targetUrl })
    }
    for (const f of outputs) if (!isInternal(f.path)) add("outputs", "产物", f.path, api.outputUrl(targetWs, f.path, true))
    for (const f of sourceFiles) add("source", "目录", f.path, api.sourceFileUrl(targetWs, f.path, true))
    for (const f of inputs) add("inputs", "输入", f.path, `/api/workspaces/${encodeURIComponent(targetWs)}/files/inputs/${encodeURIComponent(f.path)}`)
    return out.sort((a, b) => Number(b.label.toLowerCase().endsWith(curExt)) - Number(a.label.toLowerCase().endsWith(curExt))).slice(0, 40)
  }, [targetWs, view.title, view.previewScope, outputs, sourceFiles, inputs])
  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-paper">
      <WorkbenchTabBar workspaceId={workspaceId} macTrafficLights={macTrafficLights} winControlsRight={winControlsRight} />
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <LazyBoundary label="预览" fallback={<div className="flex h-full items-center justify-center bg-sunk text-xs text-mute">正在加载预览…</div>}>
          <Preview title={view.title} url={view.url} downloadUrl={view.download} resources={view.resources} imageWidth={view.imageWidth} previewScope={view.previewScope} workspaceId={targetWs} cacheVersion={previewVersion} expanded={expanded} onToggleExpand={onToggleExpand} onBack={() => (workspaceId ? showWorkbenchHome(workspaceId) : setPreview(undefined))} onClose={onClose} compactHeader={hasTabs} detached={detached} macTrafficLights={hasTabs ? false : macTrafficLights} winControlsRight={hasTabs ? false : winControlsRight} compareCandidates={compareCandidates} />
        </LazyBoundary>
      </div>
    </div>
  )
}
