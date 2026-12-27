import { ExternalLink, FolderSearch, PictureInPicture2 } from "lucide-react"
import { useState } from "react"
import { api, isDemoReadOnly } from "../api"
import { isSafeSystemOpenExt, isTauriDesktop } from "../lib/desktop-bridge"
import { fail } from "../store"

const REVEAL_FILE_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
    ? "在访达中显示"
    : typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent)
      ? "在资源管理器中显示"
      : "在文件夹中显示"

export type FileActionIconsProps = {
  workspaceId?: string
  scope: "outputs" | "deliveries" | "inputs" | "source"
  path: string
  deliveryId?: string
  staticView?: boolean
}

/** 产物/交付/输入文件行悬停动作：安全研究格式支持系统默认软件打开，脚本仅允许在访达/文件夹中定位。 */
export function FileActionIcons({ workspaceId, scope, path, deliveryId, staticView }: FileActionIconsProps) {
  const [busy, setBusy] = useState<"open" | "reveal" | null>(null)
  if (!staticView && (!workspaceId || isDemoReadOnly())) return null
  const canSystemOpen = isSafeSystemOpenExt(path)

  const run = (action: "open" | "reveal") => {
    if (staticView || !workspaceId || busy) return
    setBusy(action)
    void api
      .workspaceFileAction(workspaceId, { scope, path, action, ...(deliveryId ? { deliveryId } : {}) })
      .catch((err) => fail(err))
      .finally(() => setBusy(null))
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
      {canSystemOpen ? (
        <button
          type="button"
          disabled={busy !== null}
          aria-label={`用默认软件打开 ${path}`}
          title="用默认软件打开"
          onClick={() => run("open")}
          className="grid size-6 place-items-center rounded text-mute hover:bg-card hover:text-ink disabled:opacity-40"
        >
          <ExternalLink size={12.5} aria-hidden />
        </button>
      ) : null}
      <button
        type="button"
        disabled={busy !== null}
        aria-label={`${REVEAL_FILE_LABEL} ${path}`}
        title={REVEAL_FILE_LABEL}
        onClick={() => run("reveal")}
        className="grid size-6 place-items-center rounded text-mute hover:bg-card hover:text-ink disabled:opacity-40"
      >
        <FolderSearch size={12.5} aria-hidden />
      </button>
    </span>
  )
}

/** 画布顶栏「独立窗口」按钮：仅在 Tauri 桌面客户端展示，浏览器中渲染 0 像素。 */
export function DetachCanvasButton({ onDetach, forceShow }: { onDetach: () => void; forceShow?: boolean }) {
  if (!forceShow && !isTauriDesktop()) return null
  return (
    <button
      type="button"
      aria-label="在独立窗口打开画布"
      title="在独立窗口打开画布（双屏）"
      onClick={onDetach}
      className="hidden size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink lg:grid"
    >
      <PictureInPicture2 size={14.5} aria-hidden />
    </button>
  )
}

/** 仅供状态画廊静态预览（零网络请求）。 */
export function CanvasDesktopActionsGalleryPreview() {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card px-3 py-2 text-xs">
      <div className="group flex items-center gap-2 rounded-md border border-line bg-sunk/40 px-2 py-1">
        <span className="font-mono text-[12px] text-ink">table1.docx</span>
        <FileActionIcons workspaceId="gallery" scope="outputs" path="table1.docx" staticView />
      </div>
      <div className="group flex items-center gap-2 rounded-md border border-line bg-sunk/40 px-2 py-1">
        <span className="font-mono text-[12px] text-ink">analysis.py</span>
        <FileActionIcons workspaceId="gallery" scope="outputs" path="analysis.py" staticView />
      </div>
      <DetachCanvasButton onDetach={() => {}} forceShow />
    </div>
  )
}
