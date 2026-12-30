// 侧栏项目行与研究行的系统原生 OS 右键菜单构建与分发（浏览器模式下优雅无动作）。
import type { WorkspaceInfo } from "../../../../packages/contract/src"
import { api } from "../api"
import {
  detectFallbackPlatform,
  type DesktopPlatform,
  isTauriDesktop,
  type NativeContextMenuItem,
  openProjectWindow,
  showNativeContextMenu,
} from "./desktop-bridge"

export function revealFolderLabel(platform: DesktopPlatform = detectFallbackPlatform()): string {
  if (platform === "darwin") return "在访达中打开"
  if (platform === "win32") return "在资源管理器中打开"
  return "在文件管理器中打开"
}

export function buildProjectContextMenuItems(opts: {
  workspace: Pick<WorkspaceInfo, "id" | "sourceDir">
  isPinned: boolean
  platform?: DesktopPlatform
}): NativeContextMenuItem[] {
  const items: NativeContextMenuItem[] = [
    { id: "new-research", label: "新建研究" },
    { id: "open-new-window", label: "在新窗口打开" },
    { id: "sep-1", label: "", separator: true },
  ]
  if (opts.workspace.sourceDir) {
    items.push({ id: "reveal-dir", label: revealFolderLabel(opts.platform) })
  }
  items.push(
    { id: "toggle-pin", label: opts.isPinned ? "取消置顶" : "置顶项目" },
    { id: "rename", label: "重命名项目" },
    { id: "delete", label: opts.workspace.sourceDir ? "移除文件夹" : "删除项目" },
  )
  return items
}

export function buildThreadContextMenuItems(opts: {
  isPinned: boolean
  busy: boolean
}): NativeContextMenuItem[] {
  return [
    { id: "open-new-window", label: "在新窗口打开" },
    { id: "rename", label: "重命名" },
    { id: "toggle-pin", label: opts.isPinned ? "取消置顶" : "置顶" },
    { id: "sep-1", label: "", separator: true },
    { id: "archive", label: "归档", enabled: !opts.busy },
    { id: "delete", label: "永久删除", enabled: !opts.busy },
  ]
}

export async function openProjectContextMenu(opts: {
  workspace: WorkspaceInfo
  isPinned: boolean
  platform?: DesktopPlatform
  onNewResearch: () => void
  onTogglePin: () => void
  onRename: () => void
  onDelete: () => void
  openWindow?: typeof openProjectWindow
  revealDir?: (workspaceId: string) => Promise<unknown>
}): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const items = buildProjectContextMenuItems({
    workspace: opts.workspace,
    isPinned: opts.isPinned,
    platform: opts.platform,
  })
  const picked = await showNativeContextMenu(items)
  if (!picked) return null
  switch (picked) {
    case "new-research":
      opts.onNewResearch()
      break
    case "open-new-window":
      void (opts.openWindow ?? openProjectWindow)({ workspaceId: opts.workspace.id })
      break
    case "reveal-dir":
      if (opts.workspace.sourceDir) {
        void (opts.revealDir
          ? opts.revealDir(opts.workspace.id)
          : api.revealWorkspaceDir(opts.workspace.id, { target: "source" })
        ).catch(() => {})
      }
      break
    case "toggle-pin":
      opts.onTogglePin()
      break
    case "rename":
      opts.onRename()
      break
    case "delete":
      opts.onDelete()
      break
  }
  return picked
}

export async function openThreadContextMenu(opts: {
  workspaceId?: string
  threadId: string
  isPinned: boolean
  busy: boolean
  onRename: () => void
  onTogglePin: () => void
  onArchive: () => void
  onDelete: () => void
  openWindow?: typeof openProjectWindow
}): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const items = buildThreadContextMenuItems({
    isPinned: opts.isPinned,
    busy: opts.busy,
  })
  const picked = await showNativeContextMenu(items)
  if (!picked) return null
  switch (picked) {
    case "open-new-window":
      void (opts.openWindow ?? openProjectWindow)({
        workspaceId: opts.workspaceId ?? null,
        threadId: opts.threadId,
      })
      break
    case "rename":
      opts.onRename()
      break
    case "toggle-pin":
      opts.onTogglePin()
      break
    case "archive":
      if (!opts.busy) opts.onArchive()
      break
    case "delete":
      if (!opts.busy) opts.onDelete()
      break
  }
  return picked
}

/** 非当前激活项目的缓存研究行右键菜单：支持在新窗口打开或直接切换到该研究。 */
export async function openRemoteThreadContextMenu(opts: {
  workspaceId: string
  threadId: string
  onOpenHere: () => void
  openWindow?: typeof openProjectWindow
}): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const picked = await showNativeContextMenu([
    { id: "open-new-window", label: "在新窗口打开" },
    { id: "open-here", label: "打开研究" },
  ])
  if (picked === "open-new-window") {
    void (opts.openWindow ?? openProjectWindow)({ workspaceId: opts.workspaceId, threadId: opts.threadId })
  } else if (picked === "open-here") {
    opts.onOpenHere()
  }
  return picked
}
