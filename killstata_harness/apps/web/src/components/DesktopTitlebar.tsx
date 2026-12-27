import { ArrowDownToLine, ArrowUpRight, Copy, LoaderCircle, Minus, PanelRightClose, Square, X } from "lucide-react"
import { useEffect, useState } from "react"
import {
  checkDesktopUpdate,
  checkDesktopUpdateDetailed,
  closeDesktopWindow,
  type DesktopPlatform,
  type DesktopUpdateInfo,
  type DesktopUpdateProgress,
  getDesktopInfo,
  installDesktopUpdate,
  isDesktopWindowMaximized,
  isTauriDesktop,
  minimizeDesktopWindow,
  onDesktopEvent,
  openExternalUrl,
  startDesktopWindowDragging,
  toggleMaximizeDesktopWindow,
} from "../lib/desktop-bridge"
import { Logo } from "./Logo"

type DesktopTitlebarProps = {
  /** 窗口标题（默认 Kausal，独立画布窗可传「Kausal · 研究画布」）。 */
  title?: string
  /** 独立画布副窗口的「停靠回主窗口」回调。 */
  onDockBack?: () => void
  /** 仅用于状态画廊静态预览，线上自动根据宿主判断。 */
  previewPlatform?: DesktopPlatform
  previewUpdate?: DesktopUpdateInfo | null
  previewUpdateProgress?: DesktopUpdateProgress | null
}

/**
 * 桌面端一体化标题栏：
 * - 浏览器 / 演示模式下返回 null（零像素占位，不改变原有 Web 体验）
 * - macOS：左侧为原生红黄绿按钮预留安全间距，整条支持拖动
 * - Windows / Linux：右侧提供原生风格最小化 / 最大化 / 关闭按钮
 */
export function DesktopTitlebar({
  title = "Kausal",
  onDockBack,
  previewPlatform,
  previewUpdate,
  previewUpdateProgress,
}: DesktopTitlebarProps = {}) {
  const isPreview = Boolean(previewPlatform)
  const [desktop, setDesktop] = useState(() => isPreview || isTauriDesktop())
  const [platform, setPlatform] = useState<DesktopPlatform>(previewPlatform ?? "darwin")
  const [maximized, setMaximized] = useState(false)
  const [update, setUpdate] = useState<DesktopUpdateInfo | null>(previewUpdate ?? null)
  const [updateProgress, setUpdateProgress] = useState<DesktopUpdateProgress | null>(previewUpdateProgress ?? null)
  const [checkTip, setCheckTip] = useState<string | null>(null)

  useEffect(() => {
    if (isPreview) return
    if (!isTauriDesktop()) {
      setDesktop(false)
      return
    }
    setDesktop(true)
    let cancelled = false
    let tipTimer: ReturnType<typeof setTimeout> | undefined
    void getDesktopInfo().then((info) => {
      if (!cancelled && info) setPlatform(info.platform)
    })
    void isDesktopWindowMaximized().then((max) => {
      if (!cancelled) setMaximized(max)
    })
    const updateTimer = setTimeout(() => {
      if (onDockBack) return
      void checkDesktopUpdate().then((info) => {
        if (!cancelled && info) setUpdate(info)
      })
    }, 3000)

    const onManualCheck = () => {
      void checkDesktopUpdateDetailed().then((res) => {
        if (cancelled) return
        if (res.status === "update" && res.update) {
          setUpdate(res.update)
          setCheckTip(null)
        } else {
          setCheckTip(res.status === "error" ? (res.error ?? "暂时无法检查更新") : "已是最新版本")
          clearTimeout(tipTimer)
          tipTimer = setTimeout(() => { if (!cancelled) setCheckTip(null) }, 3500)
        }
      })
    }

    const unsubDesktop = onDesktopEvent((ev) => {
      if (cancelled || ev.kind !== "update-progress") return
      setUpdateProgress(ev.progress)
    })

    const onResize = () => {
      void isDesktopWindowMaximized().then((max) => {
        if (!cancelled) setMaximized(max)
      })
    }
    window.addEventListener("resize", onResize)
    window.addEventListener("ks-desktop-check-update", onManualCheck)
    return () => {
      cancelled = true
      clearTimeout(updateTimer)
      clearTimeout(tipTimer)
      unsubDesktop()
      window.removeEventListener("resize", onResize)
      window.removeEventListener("ks-desktop-check-update", onManualCheck)
    }
  }, [isPreview, onDockBack])

  if (!desktop) return null

  const isMac = platform === "darwin"

  const onDragMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isPreview || e.button !== 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest("button,a,input,select,textarea,[data-no-drag='1']")) return
    if (e.detail === 2) {
      void toggleMaximizeDesktopWindow().then(setMaximized)
      return
    }
    void startDesktopWindowDragging()
  }

  const onUpdateClick = () => {
    if (!update || isPreview) return
    if (update.mode === "in_app") {
      if (updateProgress?.phase === "downloading" || updateProgress?.phase === "installing") return
      setUpdateProgress({ phase: "downloading", percent: 0, message: "正在下载更新…" })
      void installDesktopUpdate().then((res) => {
        if (!res.ok) {
          setUpdateProgress(null)
          if (update.releaseUrl) void openExternalUrl(update.releaseUrl)
        }
      })
      return
    }
    void openExternalUrl(update.releaseUrl)
  }

  const updating = updateProgress?.phase === "downloading" || updateProgress?.phase === "installing"

  return (
    <div
      onMouseDown={onDragMouseDown}
      className={`flex h-9 shrink-0 select-none items-center border-b border-line bg-sunk/95 text-xs text-soft ${isMac ? "pl-[78px] pr-3" : "pl-3 pr-0"}`}
    >
      <div className="pointer-events-none flex min-w-0 items-center gap-1.5">
        {!isMac ? <Logo size={15} className="shrink-0" /> : null}
        <span className="truncate text-[12px] font-medium tracking-[0.01em] text-soft">{title}</span>
      </div>

      <div className="min-w-2 flex-1" />

      {onDockBack ? (
        <button
          type="button"
          data-no-drag="1"
          onClick={onDockBack}
          className="mr-2 inline-flex h-6 items-center gap-1 rounded-full border border-line bg-card px-2.5 text-[11px] font-medium text-soft transition-colors hover:bg-hover hover:text-ink"
        >
          <PanelRightClose size={11.5} aria-hidden />
          <span>停靠回主窗口</span>
        </button>
      ) : null}

      {checkTip && !update ? (
        <span className="mr-2 inline-flex h-6 items-center rounded-full border border-line bg-card px-2.5 text-[11px] text-mute">
          {checkTip}
        </span>
      ) : null}

      {update ? (
        <button
          type="button"
          data-no-drag="1"
          disabled={updating}
          onClick={onUpdateClick}
          className="mr-2 inline-flex h-6 items-center gap-1 rounded-full border border-accent/30 bg-accent-soft px-2.5 text-[11px] font-medium text-accent transition-opacity hover:opacity-85 disabled:opacity-75"
        >
          {updating ? (
            <>
              <LoaderCircle size={11} aria-hidden className="spin" />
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
              <ArrowDownToLine size={11} aria-hidden />
              <span>一键更新 v{update.latestVersion}</span>
            </>
          ) : (
            <>
              <span>新版本 v{update.latestVersion}</span>
              <ArrowUpRight size={11} aria-hidden />
            </>
          )}
        </button>
      ) : null}

      {!isMac ? (
        <div data-no-drag="1" className="flex h-full shrink-0 items-stretch">
          <button
            type="button"
            aria-label="最小化窗口"
            title="最小化"
            onClick={() => { if (!isPreview) void minimizeDesktopWindow() }}
            className="grid h-full w-11 place-items-center text-soft transition-colors hover:bg-hover hover:text-ink"
          >
            <Minus size={13} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={maximized ? "还原窗口" : "最大化窗口"}
            title={maximized ? "还原" : "最大化"}
            onClick={() => {
              if (isPreview) setMaximized((v) => !v)
              else void toggleMaximizeDesktopWindow().then(setMaximized)
            }}
            className="grid h-full w-11 place-items-center text-soft transition-colors hover:bg-hover hover:text-ink"
          >
            {maximized ? <Copy size={11} aria-hidden /> : <Square size={11} aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="关闭窗口"
            title="关闭"
            onClick={() => { if (!isPreview) void closeDesktopWindow() }}
            className="grid h-full w-11 place-items-center text-soft transition-colors hover:bg-danger hover:text-white"
          >
            <X size={13} aria-hidden />
          </button>
        </div>
      ) : null}
    </div>
  )
}
