// 26px 底部原生状态栏：仅桌面端与画廊预览渲染，Web / ?demo=1 严格返回 null（零像素占位）。
import { ArrowDownToLine, ArrowUpRight, Folder, FolderOpen, LoaderCircle, Sparkles } from "lucide-react"
import { useEffect, useState } from "react"
import type { PythonInstallPhase, PythonRuntimeStatusView } from "../../../../packages/contract/src"
import { api } from "../api"
import { ENVIRONMENT_SETTINGS_TAB } from "../lib/desktop-actions"
import {
  detectFallbackPlatform,
  type DesktopPlatform,
  type DesktopUpdateInfo,
  type DesktopUpdateProgress,
  isTauriDesktop,
  toggleQuickEntry,
} from "../lib/desktop-bridge"
import { closeCommandPalette, closeSettings, openSettingsTab, openThread, useStore } from "../store"
import { useDesktopUpdater } from "./DesktopTitlebar"

export type DesktopStatusBarPreviewState = {
  workspaceName?: string
  sourceDir?: string | null
  stataEnabled?: boolean
  rEnabled?: boolean
  runningCount?: number
  waitingCount?: number
  update?: DesktopUpdateInfo | null
  updateProgress?: DesktopUpdateProgress | null
}

export type DesktopStatusBarProps = {
  pythonStatus?: PythonRuntimeStatusView | null
  platform?: DesktopPlatform
  readOnlyDemo?: boolean
  /** 仅用于状态画廊与单测静态预览，跳过实时订阅与 Tauri 环境检测。 */
  previewPlatform?: DesktopPlatform
  previewState?: DesktopStatusBarPreviewState
}

const INSTALLING_PHASES = new Set<PythonInstallPhase>(["probing", "downloading_python", "creating_venv", "installing_packages", "verifying"])
const EMPTY_STRINGS: readonly string[] = []
const EMPTY_PENDING: readonly { threadId: string }[] = []
const barBtn = "inline-flex h-[20px] shrink-0 items-center gap-1 rounded px-1.5 text-[11.5px] leading-none text-soft transition-colors hover:bg-hover hover:text-ink"

function shortDirName(dirPath: string): string {
  const norm = dirPath.replaceAll("\\", "/").replace(/\/+$/, "")
  const idx = norm.lastIndexOf("/")
  return idx >= 0 && norm.slice(idx + 1) ? norm.slice(idx + 1) : norm
}

function describePythonBadge(status: PythonRuntimeStatusView | null | undefined): {
  tone: "installing" | "ready" | "warn" | "idle"
  label: string
} {
  if (!status) return { tone: "idle", label: "检测环境…" }
  if (INSTALLING_PHASES.has(status.install?.phase)) {
    const pct = Math.max(0, Math.min(100, Math.round(status.install.percent || 0)))
    return { tone: "installing", label: pct > 0 ? `准备环境 ${pct}%` : "准备环境中" }
  }
  if (status.ready) {
    const ver = /^(\d+\.\d+)/.exec(status.activeVersion?.trim() ?? "")?.[1] ?? status.activeVersion?.trim() ?? ""
    const prefix = ver ? `Python ${ver}` : "Python"
    return { tone: "ready", label: `${prefix} · ${status.mode === "isolated_venv" ? "隔离就绪" : "已就绪"}` }
  }
  return { tone: "warn", label: "环境未就绪" }
}

function DesktopStatusBarInner({ pythonStatus, platform: platformProp, previewPlatform, previewState }: DesktopStatusBarProps) {
  const isPreview = Boolean(previewPlatform)
  const workspaceId = useStore((s) => (isPreview ? undefined : s?.workspaceId))
  const workspace = useStore((s) => (isPreview ? undefined : s?.workspaces?.find((w) => w.id === s.workspaceId)))
  const threadId = useStore((s) => (isPreview ? undefined : s?.threadId))
  const turnId = useStore((s) => (isPreview ? undefined : s?.turnId))
  const runningIds = useStore((s) => (isPreview ? EMPTY_STRINGS : (s?.runningIds ?? EMPTY_STRINGS)))
  const pending = useStore((s) => (isPreview ? EMPTY_PENDING : (s?.pending ?? EMPTY_PENDING)))
  const settingsOpen = useStore((s) => (isPreview ? false : Boolean(s?.settingsOpen)))

  const [stataEnabled, setStataEnabled] = useState(Boolean(previewState?.stataEnabled))
  const [rEnabled, setREnabled] = useState(Boolean(previewState?.rEnabled))
  const { update, updateProgress, checkTip, updating, onUpdateClick } = useDesktopUpdater({
    enabled: !isPreview,
    initialUpdate: previewState?.update,
    initialProgress: previewState?.updateProgress,
  })

  const isMac = (previewPlatform ?? platformProp ?? detectFallbackPlatform()) === "darwin"

  useEffect(() => {
    if (isPreview || !isTauriDesktop() || settingsOpen) return
    const ctrl = new AbortController()
    const loadEngines = () => {
      void api.mcpServers(workspaceId, ctrl.signal).then((res) => {
        if (ctrl.signal.aborted) return
        setStataEnabled(Boolean(res.builtinStata?.enabled))
        setREnabled(Boolean(res.builtinR?.enabled))
      }).catch(() => {})
    }
    loadEngines()
    window.addEventListener("ks-mcp-changed", loadEngines)
    return () => {
      ctrl.abort()
      window.removeEventListener("ks-mcp-changed", loadEngines)
    }
  }, [isPreview, workspaceId, settingsOpen])

  const envBadge = describePythonBadge(pythonStatus)
  const activeRunningIds = turnId && threadId && !runningIds.includes(threadId) ? [...runningIds, threadId] : runningIds
  const runningCount = isPreview ? (previewState?.runningCount ?? 0) : activeRunningIds.length
  const waitingCount = isPreview ? (previewState?.waitingCount ?? 0) : pending.length
  const sourceDir = isPreview ? (previewState?.sourceDir ?? null) : (workspace?.sourceDir ?? null)
  const workspaceName = isPreview ? previewState?.workspaceName : workspace?.name
  const extEnginesLabel = [
    (isPreview ? previewState?.stataEnabled : stataEnabled) ? "Stata" : null,
    (isPreview ? previewState?.rEnabled : rEnabled) ? "R" : null,
  ].filter(Boolean).join(" · ")

  const goEnvironment = () => { if (!isPreview) openSettingsTab(ENVIRONMENT_SETTINGS_TAB) }
  const jumpThread = (target?: string) => {
    if (isPreview || !target) return
    closeSettings()
    closeCommandPalette()
    void openThread(target)
  }

  return (
    <footer
      aria-label="桌面状态栏"
      className="flex h-[26px] shrink-0 select-none items-center justify-between gap-2 overflow-hidden border-t border-line bg-sunk/90 px-2 text-[11.5px] leading-none text-soft"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        <button type="button" onClick={goEnvironment} title="查看或管理计算环境" className={`${barBtn} min-w-0 shrink`}>
          {envBadge.tone === "installing" ? (
            <LoaderCircle size={11} aria-hidden className="spin shrink-0 text-accent" />
          ) : (
            <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${envBadge.tone === "ready" ? "bg-ok" : envBadge.tone === "warn" ? "bg-warn" : "bg-mute"}`} />
          )}
          <span className="truncate">{envBadge.label}</span>
        </button>

        {sourceDir ? (
          <button
            type="button"
            title={sourceDir}
            onClick={() => { if (!isPreview && workspaceId) void api.revealWorkspaceDir(workspaceId, { target: "source" }).catch(() => {}) }}
            className={`${barBtn} hidden min-w-0 max-w-48 sm:inline-flex`}
          >
            <FolderOpen size={11} aria-hidden className="shrink-0 text-soft" />
            <span className="truncate">{shortDirName(sourceDir)}</span>
          </button>
        ) : workspaceName ? (
          <span title={workspaceName} className="hidden h-[20px] min-w-0 max-w-44 items-center gap-1 px-1.5 text-soft sm:inline-flex">
            <Folder size={11} aria-hidden className="shrink-0 text-soft" />
            <span className="truncate">{workspaceName}</span>
          </span>
        ) : null}

        {extEnginesLabel ? (
          <button type="button" onClick={goEnvironment} title="外部计量引擎设置" className={`${barBtn} hidden md:inline-flex`}>
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-ok" />
            <span>{extEnginesLabel}</span>
          </button>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {waitingCount > 0 ? (
          <button
            type="button"
            onClick={() => jumpThread(pending[0]?.threadId)}
            className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-full bg-warn-soft px-2 text-[11px] font-medium text-warn transition-opacity hover:opacity-85"
          >
            <span aria-hidden className="pulse-dot size-1.5 rounded-full bg-warn" />
            <span className="num">待决定 {waitingCount}</span>
          </button>
        ) : null}

        {runningCount > 0 ? (
          <button
            type="button"
            onClick={() => jumpThread(activeRunningIds.find((id) => id !== threadId) ?? activeRunningIds[0])}
            className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 text-[11px] font-medium text-accent transition-opacity hover:opacity-85"
          >
            <LoaderCircle size={10.5} aria-hidden className="spin shrink-0" />
            <span className="num">运行中 {runningCount}</span>
          </button>
        ) : null}

        <button
          type="button"
          aria-label="打开快速提问"
          title="快速提问"
          onClick={() => { if (!isPreview) void toggleQuickEntry() }}
          className={`${barBtn} hidden sm:inline-flex`}
        >
          <Sparkles size={11} aria-hidden className="shrink-0" />
          <span className="font-mono text-[11px]">{isMac ? "⌥Space" : "Alt+Space"}</span>
        </button>

        {checkTip && !update ? <span className="inline-flex h-[20px] items-center px-1.5 text-[11px] text-soft">{checkTip}</span> : null}

        {update ? (
          <button
            type="button"
            disabled={updating}
            onClick={onUpdateClick}
            className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent-soft px-2 text-[11px] font-medium text-accent transition-opacity hover:opacity-85 disabled:opacity-75"
          >
            {updating ? (
              <>
                <LoaderCircle size={10.5} aria-hidden className="spin" />
                <span>
                  {updateProgress?.phase === "installing"
                    ? "正在重启…"
                    : typeof updateProgress?.percent === "number" && updateProgress.percent > 0
                      ? `更新中 ${Math.round(updateProgress.percent)}%`
                      : "正在下载…"}
                </span>
              </>
            ) : update.mode === "in_app" ? (
              <>
                <ArrowDownToLine size={10.5} aria-hidden />
                <span>一键更新 v{update.latestVersion}</span>
              </>
            ) : (
              <>
                <span>v{update.latestVersion}</span>
                <ArrowUpRight size={10.5} aria-hidden />
              </>
            )}
          </button>
        ) : null}
      </div>
    </footer>
  )
}

export function DesktopStatusBar(props: DesktopStatusBarProps) {
  if (!props.previewPlatform && (props.readOnlyDemo || !isTauriDesktop())) return null
  return <DesktopStatusBarInner {...props} />
}

const GALLERY_READY_ENV: PythonRuntimeStatusView = {
  schema: "killstata_python_runtime", version: 1, platform: "darwin", arch: "arm64", ready: true, mode: "isolated_venv",
  activePython: "~/.kausal/runtime/venv/bin/python", activeVersion: "3.12.8", activeSource: "kausal_venv", activeLabel: "Kausal 隔离环境",
  selectedPython: null, isolatedVenvPath: "~/.kausal/runtime/venv/bin/python", uvAvailable: true, requiredCoreCount: 20,
  missingPackages: [], incompatiblePackages: [], candidates: [], install: { phase: "idle", percent: 0, message: "" }, probedAt: 1700000000000,
}

const GALLERY_INSTALLING_ENV: PythonRuntimeStatusView = {
  ...GALLERY_READY_ENV, ready: false, mode: "missing", activePython: null, activeVersion: null,
  install: { phase: "installing_packages", percent: 62, message: "正在安装核心计量库…" },
}

/** 仅供状态画廊静态预览 26px 底部原生状态栏（macOS 就绪态 + Windows 安装态，零网络请求）。 */
export function DesktopStatusBarGalleryPreview() {
  return (
    <div className="space-y-2">
      <div className="overflow-hidden rounded-xl border border-line">
        <DesktopStatusBar
          previewPlatform="darwin"
          pythonStatus={GALLERY_READY_ENV}
          previewState={{
            sourceDir: "/Users/researcher/trade-did",
            stataEnabled: true,
            runningCount: 1,
            waitingCount: 1,
            update: { hasUpdate: true, currentVersion: "0.2.24", latestVersion: "0.2.25", releaseUrl: "https://github.com/dean-create/Kausal/releases", mode: "in_app" },
          }}
        />
      </div>
      <div className="overflow-hidden rounded-xl border border-line">
        <DesktopStatusBar previewPlatform="win32" pythonStatus={GALLERY_INSTALLING_ENV} previewState={{ workspaceName: "绿色金融面板", rEnabled: true }} />
      </div>
    </div>
  )
}
