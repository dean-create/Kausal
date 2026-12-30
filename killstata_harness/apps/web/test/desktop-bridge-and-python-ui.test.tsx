import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PythonRuntimeStatusView, WorkspaceInfo } from "../../../packages/contract/src"
import { api } from "../src/api"
import { App } from "../src/App"
import { CanvasDesktopActionsGalleryPreview, DetachCanvasButton, FileActionIcons } from "../src/components/CanvasDesktopActions"
import { CanvasDetachedGalleryPreview } from "../src/components/CanvasDetachedWindow"
import { DesktopStatusBar, DesktopStatusBarGalleryPreview } from "../src/components/DesktopStatusBar"
import { DesktopTitlebar } from "../src/components/DesktopTitlebar"
import { QuickEntry, QuickEntryGalleryPreview } from "../src/components/QuickEntry"
import {
  PythonRuntimeGalleryPreview,
  PythonRuntimeSection,
  PythonSetupModal,
  PythonSetupPill,
} from "../src/components/PythonRuntimePanel"
import { ENVIRONMENT_SETTINGS_TAB, readDesktopBehaviorPrefs } from "../src/lib/desktop-actions"
import {
  checkDesktopUpdate,
  checkDesktopUpdateDetailed,
  getDesktopInfo,
  hideQuickEntry,
  isImageFilePath,
  isSafeSystemOpenExt,
  isTauriDesktop,
  onDesktopEvent,
  openDetachedCanvasWindow,
  openExternalUrl,
  openProjectWindow,
  pickNativeDirectory,
  quitDesktopApp,
  setDesktopTrayBehavior,
  setQuickEntryShortcut,
  showNativeContextMenu,
  submitQuickEntry,
  syncDesktopBusyState,
  takePendingOpenPaths,
  toggleQuickEntry,
  updateDesktopTrayStatus,
} from "../src/lib/desktop-bridge"
import {
  buildProjectContextMenuItems,
  buildThreadContextMenuItems,
  openProjectContextMenu,
  openThreadContextMenu,
} from "../src/lib/native-context-menus"
import {
  LAST_THREAD_BY_WS_KEY,
  LAST_WORKSPACE_KEY,
  loadLastThreadForWorkspace,
  PANEL_OPEN_KEY,
  parseWindowLaunchTarget,
  persistDesktopPanelOpen,
  pickWorkspaceThreadTarget,
  removeLastThreadForWorkspace,
  resolveBootTarget,
  saveLastThreadForWorkspace,
  saveLastWorkspaceId,
  shouldRestoreDesktopPanel,
} from "../src/lib/session-restore"
import { maybeSendDesktopNotify, requestDesktopNotifyPermission } from "../src/lib/turn-notify"
import {
  classifyDesktopPaths,
  handleDesktopMenuAction,
  handleDesktopPathDrop,
  handleQuickEntrySubmit,
} from "../src/lib/use-desktop-integration"
import * as storeMod from "../src/store"
import { resolveInitialScreen } from "../src/Welcome"

const origWindow = (globalThis as { window?: unknown }).window
const origDocument = (globalThis as { document?: unknown }).document
const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage
const origNavigator = (globalThis as { navigator?: unknown }).navigator
const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = origWindow
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
  else (globalThis as { document?: unknown }).document = origDocument
  if (origLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
  else (globalThis as { localStorage?: unknown }).localStorage = origLocalStorage
  if (origNavigator === undefined) delete (globalThis as { navigator?: unknown }).navigator
  else (globalThis as { navigator?: unknown }).navigator = origNavigator
})

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
}

function makeStatus(overrides: Partial<PythonRuntimeStatusView> = {}): PythonRuntimeStatusView {
  return {
    schema: "killstata_python_runtime",
    version: 1,
    platform: "darwin",
    arch: "arm64",
    ready: true,
    mode: "reused_local",
    activePython: "/usr/local/bin/python3.12",
    activeVersion: "3.12.7",
    activeSource: "system",
    activeLabel: "系统 Python 3.12.7",
    selectedPython: null,
    isolatedVenvPath: "~/.kausal/runtime/venv/bin/python",
    uvAvailable: true,
    requiredCoreCount: 20,
    missingPackages: [],
    incompatiblePackages: [],
    candidates: [
      {
        path: "/usr/local/bin/python3.12",
        version: "3.12.7",
        source: "system",
        label: "系统 Python 3.12.7",
        status: "ready",
        compatible: true,
        installedCoreCount: 20,
        requiredCoreCount: 20,
        missingPackages: [],
        incompatiblePackages: [],
      },
    ],
    install: { phase: "idle", percent: 0, message: "" },
    probedAt: 1700000000000,
    ...overrides,
  }
}

describe("desktop-bridge", () => {
  test("gracefully degrades in standard browser mode and rejects unsafe URLs", async () => {
    ;(globalThis as { window?: unknown }).window = { open: () => null }
    expect(isTauriDesktop()).toBe(false)
    expect(await getDesktopInfo()).toBeNull()
    expect(await pickNativeDirectory()).toBeNull()
    expect(await checkDesktopUpdate()).toBeNull()
    // Reject non-http(s) URLs (security boundary)
    expect(await openExternalUrl("javascript:alert(1)")).toBe(false)
    expect(await openExternalUrl("file:///etc/passwd")).toBe(false)
    expect(await openExternalUrl("https://github.com/dean-create/Kausal")).toBe(true)
  })

  test("invokes Tauri IPC commands when __TAURI_INTERNALS__ is present", async () => {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = []
    ;(globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push({ cmd, args })
          if (cmd === "desktop_info") return { platform: "win32", version: "0.2.18" }
          if (cmd === "desktop_pick_directory") return "D:\\Research\\DID"
          if (cmd === "desktop_check_update") {
            return {
              hasUpdate: true,
              currentVersion: "0.2.18",
              latestVersion: "0.2.19",
              releaseUrl: "https://github.com/dean-create/Kausal/releases/tag/v0.2.19",
            }
          }
          return null
        },
      },
    }

    expect(isTauriDesktop()).toBe(true)
    expect(await getDesktopInfo()).toEqual({ platform: "win32", version: "0.2.18" })
    expect(await pickNativeDirectory("选目录")).toBe("D:\\Research\\DID")
    await syncDesktopBusyState(true, "研究进行中")
    expect(await openExternalUrl("https://github.com/dean-create/Kausal")).toBe(true)
    expect(await openExternalUrl("javascript:void(0)")).toBe(false)
    const upd = await checkDesktopUpdate()
    expect(upd?.latestVersion).toBe("0.2.19")
    expect(calls.map((c) => c.cmd)).toEqual([
      "desktop_info",
      "desktop_pick_directory",
      "desktop_set_busy",
      "desktop_open_external",
      "desktop_check_update",
    ])
  })
})

describe("DesktopTitlebar & PythonRuntimePanel", () => {
  test("DesktopTitlebar renders nothing in browser mode and platform-specific chrome in preview", () => {
    ;(globalThis as { window?: unknown }).window = {}
    expect(renderToStaticMarkup(createElement(DesktopTitlebar))).toBe("")

    const winHtml = renderToStaticMarkup(
      createElement(DesktopTitlebar, {
        previewPlatform: "win32",
        previewUpdate: {
          hasUpdate: true,
          currentVersion: "0.2.18",
          latestVersion: "0.2.19",
          releaseUrl: "https://github.com/dean-create/Kausal/releases",
        },
      }),
    )
    expect(winHtml).toContain("最小化窗口")
    expect(winHtml).toContain("最大化窗口")
    expect(winHtml).toContain("关闭窗口")
    expect(winHtml).toContain("新版本 v0.2.19")

    const macHtml = renderToStaticMarkup(createElement(DesktopTitlebar, { previewPlatform: "darwin" }))
    expect(macHtml).toContain("pl-[78px]")
    expect(macHtml).not.toContain("最小化窗口")
    // DesktopTitlebar must NOT attach data-tauri-drag-region alongside onMouseDown (avoids double-click maximize cancellation)
    expect(macHtml).not.toContain("data-tauri-drag-region")
  })

  test("PythonSetupPill hides when ready and renders action pill when missing", () => {
    expect(
      renderToStaticMarkup(createElement(PythonSetupPill, { status: makeStatus({ ready: true }), onOpen: () => {} })),
    ).toBe("")

    const missingHtml = renderToStaticMarkup(
      createElement(PythonSetupPill, {
        status: makeStatus({ ready: false, mode: "missing", activePython: null }),
        onOpen: () => {},
      }),
    )
    expect(missingHtml).toContain("准备计算环境")
  })

  test("PythonRuntimeSection and PythonSetupModal render ready & installing progress states", () => {
    const readyHtml = renderToStaticMarkup(
      createElement(PythonRuntimeSection, { initialStatus: makeStatus(), staticView: true }),
    )
    expect(readyHtml).toContain("已复用本机环境")
    expect(readyHtml).toContain("当前使用")

    const modalHtml = renderToStaticMarkup(
      createElement(PythonSetupModal, {
        status: makeStatus({
          ready: false,
          mode: "missing",
          activePython: null,
          install: {
            phase: "installing_packages",
            percent: 58,
            message: "正在安装核心计量库…",
            detail: "pyfixest 0.40",
          },
        }),
        onStart: () => {},
        onCancel: () => {},
        onClose: () => {},
      }),
    )
    expect(modalHtml).toContain("progressbar")
    expect(modalHtml).toContain("58%")
    expect(modalHtml).toContain("取消")

    const galleryHtml = renderToStaticMarkup(createElement(PythonRuntimeGalleryPreview))
    expect(galleryHtml).toContain("已复用本机环境")
    expect(galleryHtml).toContain("62%")
  })
})

describe("v0.2.20 desktop polish (drag-drop, file-actions, menu, notifications, detached canvas)", () => {
  test("isSafeSystemOpenExt & FileActionIcons allow safe formats and block scripts from default open", () => {
    expect(isSafeSystemOpenExt("table1.docx")).toBe(true)
    expect(isSafeSystemOpenExt("panel.dta")).toBe(true)
    expect(isSafeSystemOpenExt("fig1.png")).toBe(true)
    expect(isSafeSystemOpenExt("bundle.zip")).toBe(true)
    expect(isSafeSystemOpenExt("run.py")).toBe(false)
    expect(isSafeSystemOpenExt("setup.sh")).toBe(false)
    expect(isSafeSystemOpenExt("macro.xlsm")).toBe(false)
    expect(isSafeSystemOpenExt("review.html")).toBe(false)
    expect(isSafeSystemOpenExt("plot.svg")).toBe(false)
    expect(isSafeSystemOpenExt("script.do")).toBe(false)
    expect(isSafeSystemOpenExt("tool.exe")).toBe(false)
    expect(isSafeSystemOpenExt("Makefile")).toBe(false)
    expect(isImageFilePath("/tmp/chart.png")).toBe(true)
    expect(isImageFilePath("/tmp/data.dta")).toBe(false)

    const docxHtml = renderToStaticMarkup(
      createElement(FileActionIcons, { workspaceId: "ws1", scope: "outputs", path: "table1.docx", staticView: true }),
    )
    expect(docxHtml).toContain("用默认软件打开 table1.docx")
    expect(docxHtml).toContain("显示 table1.docx")

    const pyHtml = renderToStaticMarkup(
      createElement(FileActionIcons, { workspaceId: "ws1", scope: "outputs", path: "analysis.py", staticView: true }),
    )
    expect(pyHtml).not.toContain("用默认软件打开")
    expect(pyHtml).toContain("显示 analysis.py")

    ;(globalThis as { window?: unknown }).window = {}
    expect(renderToStaticMarkup(createElement(DetachCanvasButton, { onDetach: () => {} }))).toBe("")
    expect(renderToStaticMarkup(createElement(DetachCanvasButton, { onDetach: () => {}, forceShow: true }))).toContain("在独立窗口打开画布")
    expect(renderToStaticMarkup(createElement(CanvasDesktopActionsGalleryPreview))).toContain("table1.docx")
    expect(renderToStaticMarkup(createElement(CanvasDetachedGalleryPreview))).toContain("停靠回主窗口")

    const inAppHtml = renderToStaticMarkup(
      createElement(DesktopTitlebar, {
        previewPlatform: "darwin",
        previewUpdate: {
          hasUpdate: true,
          currentVersion: "0.2.19",
          latestVersion: "0.2.20",
          releaseUrl: "https://github.com/dean-create/Kausal/releases",
          mode: "in_app",
        },
      }),
    )
    expect(inAppHtml).toContain("一键更新 v0.2.20")

    const progressHtml = renderToStaticMarkup(
      createElement(DesktopTitlebar, {
        previewPlatform: "darwin",
        previewUpdate: {
          hasUpdate: true,
          currentVersion: "0.2.19",
          latestVersion: "0.2.20",
          releaseUrl: "https://github.com/dean-create/Kausal/releases",
          mode: "in_app",
        },
        previewUpdateProgress: { phase: "downloading", percent: 47 },
      }),
    )
    expect(progressHtml).toContain("更新中 47%")
  })

  test("handleDesktopPathDrop binds folders zero-copy (reusing existing workspace) and imports files directly", async () => {
    expect(
      classifyDesktopPaths([
        { path: " /Users/a/proj ", kind: "dir" },
        { path: "/Users/a/proj", kind: "dir" },
        { path: "/Users/a/did.dta", kind: "file" },
        { path: "", kind: "file" },
      ]),
    ).toEqual({ dirs: ["/Users/a/proj"], files: ["/Users/a/did.dta"] })

    const events: string[] = []
    // Existing bound folder switches workspace instead of duplicating
    await handleDesktopPathDrop([{ path: "/Users/cw/Research/DID/", kind: "dir" }], {
      readOnlyDemo: false,
      workspaces: [{ id: "ws-existing", name: "DID", createdAt: 1, sourceDir: "/Users/cw/Research/DID" }],
      pythonNeedsSetup: false,
      openWorkspace: async (id) => { events.push(`switch:${id}`) },
      openLocalFolderAsWorkspace: async (d) => { events.push(`bind:${d}`) },
      ensureZeroStateWorkspace: async () => "ws-new",
      importLocal: async () => ({ imported: [], failed: [] }),
      refreshFiles: async () => {},
      openDataTab: () => {},
    })
    expect(events).toEqual(["switch:ws-existing"])

    // Files on zero-state home auto-create workspace & import directly without binding folder
    const fileEvents: string[] = []
    const res = await handleDesktopPathDrop(
      [
        { path: "/Users/cw/Desktop/panel.dta", kind: "file" },
        { path: "/Users/cw/Desktop/paper.pdf", kind: "file" },
      ],
      {
        readOnlyDemo: false,
        workspaceId: undefined,
        workspaces: [],
        pythonNeedsSetup: false,
        openWorkspace: async () => {},
        openLocalFolderAsWorkspace: async (d) => { fileEvents.push(`unexpected-bind:${d}`) },
        ensureZeroStateWorkspace: async (name) => {
          fileEvents.push(`create:${name}`)
          return "ws-auto"
        },
        importLocal: async (id, paths) => {
          fileEvents.push(`import:${id}:${paths.length}`)
          return { imported: paths.map((p) => ({ path: p, size: 10 })), failed: [] }
        },
        refreshFiles: async () => { fileEvents.push("refresh") },
        openDataTab: () => { fileEvents.push("open-data") },
      },
    )
    expect(res.importedCount).toBe(2)
    expect(fileEvents).toEqual(["create:panel", "import:ws-auto:2", "refresh", "open-data"])

    // When Python setup is needed, files defer to onRequirePythonSetup
    let deferred: string[] = []
    await handleDesktopPathDrop([{ path: "/tmp/a.csv", kind: "file" }], {
      readOnlyDemo: false,
      workspaceId: "ws-1",
      workspaces: [],
      pythonNeedsSetup: true,
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      ensureZeroStateWorkspace: async () => "ws-1",
      importLocal: async () => { throw new Error("should not import yet") },
      refreshFiles: async () => {},
      openDataTab: () => {},
      onRequirePythonSetup: (paths) => { deferred = paths },
    })
    expect(deferred).toEqual(["/tmp/a.csv"])

    // Mixed dir + file + image drop: files go to the newly bound folder workspace, images go to attachImages, and failures report via onError
    const mixedLog: string[] = []
    const errors: string[] = []
    const mixedRes = await handleDesktopPathDrop(
      [
        { path: "/Users/cw/Research/NewProj", kind: "dir" },
        { path: "/Users/cw/Desktop/extra.csv", kind: "file" },
        { path: "/Users/cw/Desktop/screen.png", kind: "file" },
      ],
      {
        readOnlyDemo: false,
        workspaceId: "ws-old",
        workspaces: [],
        pythonNeedsSetup: false,
        openWorkspace: async () => {},
        openLocalFolderAsWorkspace: async (d) => {
          mixedLog.push(`bind:${d}`)
          return { workspace: { id: "ws-bound-new", name: "NewProj", createdAt: 2, sourceDir: d } }
        },
        ensureZeroStateWorkspace: async () => "ws-should-not-use",
        importLocal: async (id, paths) => {
          mixedLog.push(`import:${id}:${paths.join(",")}`)
          return { imported: [], failed: [{ path: paths[0]!, error: "文件格式不支持" }] }
        },
        readImageFile: async (p) => new File([new Uint8Array([1, 2, 3])], p.split("/").pop()!, { type: "image/png" }),
        attachImages: async (imgs) => { mixedLog.push(`attach:${imgs.map((f) => f.name).join(",")}`) },
        refreshFiles: async () => {},
        openDataTab: () => {},
        onError: (e) => { errors.push(e instanceof Error ? e.message : String(e)) },
      },
    )
    expect(mixedRes.attachedImagesCount).toBe(1)
    expect(mixedLog).toEqual([
      "bind:/Users/cw/Research/NewProj",
      "attach:screen.png",
      "import:ws-bound-new:/Users/cw/Desktop/extra.csv",
    ])
    expect(errors[0]).toContain("extra.csv")
  })

  test("handleDesktopMenuAction, onDesktopEvent, and native OS notification routing", async () => {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = []
    const winObj: Record<string, unknown> = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push({ cmd, args })
          if (cmd === "desktop_request_notify_permission") return "granted"
          if (cmd === "desktop_notify") return true
          if (cmd === "desktop_take_pending_open_paths") return [{ path: "/tmp/a.dta", kind: "file" }]
          if (cmd === "desktop_open_canvas_window") return true
          return null
        },
      },
    }
    ;(globalThis as { window?: unknown }).window = winObj

    // Event receiver safely ignores malformed payloads and delivers valid ones
    const received: string[] = []
    const unsub = onDesktopEvent((ev) => received.push(ev.kind))
    const dispatch = winObj.__kausalDesktopEvent as (raw: unknown) => void
    dispatch(null)
    dispatch({ bad: 1 })
    dispatch({ kind: "drag-leave" })
    unsub()
    expect(received).toEqual(["drag-leave"])

    expect(await takePendingOpenPaths()).toEqual([{ path: "/tmp/a.dta", kind: "file" }])
    expect(await openDetachedCanvasWindow({ workspaceId: "ws1", threadId: "t1", tab: "results" })).toBe(true)

    // Native notifications bypass browser Notification API, enforce enabled/archived gates, and suppress inside detached canvas window
    expect(await requestDesktopNotifyPermission()).toBe("granted")
    expect(maybeSendDesktopNotify({ enabled: false, title: "Kausal", body: "skip" })).toBe(false)
    expect(maybeSendDesktopNotify({ enabled: true, archived: true, title: "Kausal", body: "skip" })).toBe(false)
    winObj.location = { search: "?ks-canvas=1&ws=ws1" }
    expect(maybeSendDesktopNotify({ enabled: true, title: "Kausal", body: "skip-in-detached" })).toBe(false)
    winObj.location = { search: "" }
    expect(maybeSendDesktopNotify({ enabled: true, title: "Kausal", body: "研究已完成", workspaceId: "ws1", threadId: "t1" })).toBe(true)
    expect(calls.some((c) => c.cmd === "desktop_notify" && c.args?.workspaceId === "ws1")).toBe(true)

    // Structured update check distinguishes network error from up_to_date
    winObj.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => (cmd === "desktop_check_update" ? { status: "error", update: null, error: "离线" } : null),
    }
    expect(await checkDesktopUpdateDetailed()).toEqual({ status: "error", update: null, error: "离线" })

    // Menu actions route cleanly
    const menuCalls: string[] = []
    await handleDesktopMenuAction("detach-canvas", {
      readOnlyDemo: false,
      workspaces: [],
      toggleSidebar: () => menuCalls.push("sidebar"),
      detachCanvas: () => menuCalls.push("detach"),
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      pickDirectory: async () => null,
      openExternal: async (u) => { menuCalls.push(`ext:${u}`); return true },
      triggerUpdateCheck: () => menuCalls.push("update"),
      exportDiagnostics: async () => {},
    })
    await handleDesktopMenuAction("open-docs", {
      readOnlyDemo: false,
      workspaces: [],
      toggleSidebar: () => {},
      detachCanvas: () => {},
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      pickDirectory: async () => null,
      openExternal: async (u) => { menuCalls.push(`ext:${u}`); return true },
      triggerUpdateCheck: () => {},
      exportDiagnostics: async () => {},
    })
    expect(menuCalls).toEqual(["detach", "ext:https://github.com/dean-create/Kausal#readme"])
  })
})

describe("M1 native desktop chrome, status bar, Quick Entry, native context menus & session restore", () => {
  test("M1 IPC bridge degrades gracefully in browser mode and invokes exact Tauri commands + vibrancy attr", async () => {
    ;(globalThis as { window?: unknown }).window = {}
    expect(await openProjectWindow({ workspaceId: "ws1" })).toBeNull()
    await setDesktopTrayBehavior(false)
    await updateDesktopTrayStatus(2, 1)
    await quitDesktopApp()
    expect(await toggleQuickEntry()).toBe(false)
    await hideQuickEntry()
    expect(await setQuickEntryShortcut(true, "Alt+Space")).toBe(false)
    expect(await submitQuickEntry("hello", "ws1")).toBe(false)
    expect(await showNativeContextMenu([{ id: "rename", label: "重命名" }])).toBeNull()

    const attrs = new Map<string, string>()
    ;(globalThis as { document?: unknown }).document = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
      },
    }

    const calls: { cmd: string; args?: Record<string, unknown> }[] = []
    ;(globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push({ cmd, args })
          if (cmd === "desktop_info") {
            return { platform: "darwin", version: "0.2.25", vibrancy: true, windowLabel: "main" }
          }
          if (cmd === "desktop_open_project_window") return "project-1"
          if (cmd === "desktop_toggle_quick_entry") return true
          if (cmd === "desktop_set_quick_entry_shortcut") return true
          return null
        },
      },
    }

    const info = await getDesktopInfo()
    expect(info?.vibrancy).toBe(true)
    expect(info?.windowLabel).toBe("main")
    expect(attrs.get("data-vibrancy")).toBe("1")

    expect(await openProjectWindow({ workspaceId: "ws-1", threadId: "t-2" })).toBe("project-1")
    await setDesktopTrayBehavior(false)
    await updateDesktopTrayStatus(3.9, -2)
    await quitDesktopApp()
    expect(await toggleQuickEntry()).toBe(true)
    await hideQuickEntry()
    expect(await setQuickEntryShortcut(true, "Option+Space")).toBe(true)
    expect(await submitQuickEntry("   ", "ws-1")).toBe(false)
    expect(await submitQuickEntry("  检验平行趋势  ", "ws-1")).toBe(true)

    expect(calls).toEqual([
      { cmd: "desktop_info", args: undefined },
      { cmd: "desktop_open_project_window", args: { workspaceId: "ws-1", threadId: "t-2" } },
      { cmd: "desktop_set_tray_behavior", args: { closeToTray: false } },
      { cmd: "desktop_update_tray_status", args: { runningCount: 3, waitingCount: 0 } },
      { cmd: "desktop_quit_app", args: undefined },
      { cmd: "desktop_toggle_quick_entry", args: undefined },
      { cmd: "desktop_hide_quick_entry", args: undefined },
      { cmd: "desktop_set_quick_entry_shortcut", args: { enabled: true, shortcut: "Option+Space" } },
      { cmd: "desktop_submit_quick_entry", args: { prompt: "检验平行趋势", workspaceId: "ws-1" } },
    ])
  })

  test("showNativeContextMenu & native-context-menus resolve clicks, sanitize IDs, timeout cleanly, and dispatch actions", async () => {
    const winObj: Record<string, unknown> = {}
    let lastRequestId = ""
    let lastItems: unknown[] = []
    winObj.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "desktop_show_context_menu") {
          lastRequestId = String(args?.requestId ?? "")
          lastItems = Array.isArray(args?.items) ? args.items : []
          return true
        }
        if (cmd === "desktop_open_project_window") return "project-2"
        return null
      },
    }
    ;(globalThis as { window?: unknown }).window = winObj

    // Resolve matching requestId and ignore mismatched requestId; sanitize colon in item id
    const menuPromise = showNativeContextMenu([
      { id: "open:win", label: "在新窗口打开" },
      { id: "rename", label: "重命名" },
    ])
    await Promise.resolve()
    expect((lastItems[0] as { id: string }).id).toBe("open_win")
    const dispatch = winObj.__kausalDesktopEvent as (raw: unknown) => void
    dispatch({ kind: "context-menu-action", requestId: "wrong_req", itemId: "rename" })
    dispatch({ kind: "context-menu-action", requestId: lastRequestId, itemId: "open_win" })
    expect(await menuPromise).toBe("open_win")

    // Timeout safely resolves null when user cancels menu
    const cancelled = await showNativeContextMenu([{ id: "rename", label: "重命名" }], { timeoutMs: 25 })
    expect(cancelled).toBeNull()

    // Pure menu builders match platform labels and busy disable rules
    const wsWithDir: WorkspaceInfo = { id: "ws-1", name: "DID", createdAt: 1, sourceDir: "/Users/a/did" }
    const macItems = buildProjectContextMenuItems({ workspace: wsWithDir, isPinned: false, platform: "darwin" })
    expect(macItems.map((i) => i.id)).toEqual(["new-research", "open-new-window", "sep-1", "reveal-dir", "toggle-pin", "rename", "delete"])
    expect(macItems.find((i) => i.id === "reveal-dir")?.label).toBe("在访达中打开")
    expect(macItems.find((i) => i.id === "delete")?.label).toBe("移除文件夹")

    const winNoDirItems = buildProjectContextMenuItems({ workspace: { id: "ws-2", sourceDir: undefined }, isPinned: true, platform: "win32" })
    expect(winNoDirItems.some((i) => i.id === "reveal-dir")).toBe(false)
    expect(winNoDirItems.find((i) => i.id === "toggle-pin")?.label).toBe("取消置顶")
    expect(winNoDirItems.find((i) => i.id === "delete")?.label).toBe("删除项目")

    const busyThreadItems = buildThreadContextMenuItems({ isPinned: false, busy: true })
    expect(busyThreadItems.find((i) => i.id === "archive")?.enabled).toBe(false)
    expect(busyThreadItems.find((i) => i.id === "delete")?.enabled).toBe(false)

    // openProjectContextMenu & openThreadContextMenu dispatch picked item
    const actions: string[] = []
    const projP = openProjectContextMenu({
      workspace: wsWithDir,
      isPinned: false,
      platform: "win32",
      onNewResearch: () => actions.push("new"),
      onTogglePin: () => actions.push("pin"),
      onRename: () => actions.push("rename"),
      onDelete: () => actions.push("delete"),
      revealDir: async (id) => { actions.push(`reveal:${id}`) },
    })
    await Promise.resolve()
    dispatch({ kind: "context-menu-action", requestId: lastRequestId, itemId: "reveal-dir" })
    expect(await projP).toBe("reveal-dir")
    expect(actions).toEqual(["reveal:ws-1"])

    const threadP = openThreadContextMenu({
      workspaceId: "ws-1",
      threadId: "t-9",
      isPinned: false,
      busy: true,
      onRename: () => actions.push("t-rename"),
      onTogglePin: () => actions.push("t-pin"),
      onArchive: () => actions.push("t-archive-should-not-run"),
      onDelete: () => actions.push("t-delete-should-not-run"),
      openWindow: async (o) => { actions.push(`win:${o?.workspaceId}:${o?.threadId}`); return "p-1" },
    })
    await Promise.resolve()
    dispatch({ kind: "context-menu-action", requestId: lastRequestId, itemId: "open-new-window" })
    expect(await threadP).toBe("open-new-window")
    expect(actions).toEqual(["reveal:ws-1", "win:ws-1:t-9"])
  })

  test("DesktopStatusBar returns null in Web & demo mode and renders desktop states accurately", () => {
    ;(globalThis as { window?: unknown }).window = {}
    expect(renderToStaticMarkup(createElement(DesktopStatusBar, { pythonStatus: makeStatus() }))).toBe("")

    // Even inside Tauri, ?demo=1 (readOnlyDemo) renders 0 pixels
    ;(globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke: async () => null } }
    expect(renderToStaticMarkup(createElement(DesktopStatusBar, { readOnlyDemo: true, pythonStatus: makeStatus() }))).toBe("")

    const macReadyHtml = renderToStaticMarkup(
      createElement(DesktopStatusBar, {
        previewPlatform: "darwin",
        pythonStatus: makeStatus({ mode: "isolated_venv", activeVersion: "3.12.8" }),
        previewState: {
          sourceDir: "/Users/cw/Research/trade-did",
          stataEnabled: true,
          runningCount: 2,
          waitingCount: 1,
          update: {
            hasUpdate: true,
            currentVersion: "0.2.24",
            latestVersion: "0.2.25",
            releaseUrl: "https://github.com/dean-create/Kausal/releases",
            mode: "in_app",
          },
        },
      }),
    )
    expect(macReadyHtml).toContain("h-[26px]")
    expect(macReadyHtml).toContain("Python 3.12 · 隔离就绪")
    expect(macReadyHtml).toContain("trade-did")
    expect(macReadyHtml).toContain("Stata")
    expect(macReadyHtml).toContain("运行中 2")
    expect(macReadyHtml).toContain("待决定 1")
    expect(macReadyHtml).toContain("⌥Space")
    expect(macReadyHtml).toContain("一键更新 v0.2.25")

    const winInstallHtml = renderToStaticMarkup(
      createElement(DesktopStatusBar, {
        previewPlatform: "win32",
        pythonStatus: makeStatus({
          ready: false,
          mode: "missing",
          install: { phase: "installing_packages", percent: 62, message: "正在安装…" },
        }),
        previewState: { workspaceName: "绿色金融项目", rEnabled: true },
      }),
    )
    expect(winInstallHtml).toContain("准备环境 62%")
    expect(winInstallHtml).toContain("绿色金融项目")
    expect(winInstallHtml).toContain(">R<")
    expect(winInstallHtml).toContain("Alt+Space")

    const missingHtml = renderToStaticMarkup(
      createElement(DesktopStatusBar, {
        previewPlatform: "darwin",
        pythonStatus: makeStatus({ ready: false, mode: "missing" }),
      }),
    )
    expect(missingHtml).toContain("环境未就绪")

    const galleryHtml = renderToStaticMarkup(createElement(DesktopStatusBarGalleryPreview))
    expect(galleryHtml).toContain("Python 3.12 · 隔离就绪")
    expect(galleryHtml).toContain("准备环境 62%")
  })

  test("App renders single-layer full-height chrome on macOS/Windows desktop and preserves Web zero-change", () => {
    const storage = makeMemoryStorage()
    ;(globalThis as { localStorage?: unknown }).localStorage = storage
    const mockWin = (tauri: boolean) => ({
      matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
      ...(tauri ? { __TAURI_INTERNALS__: { invoke: async () => null } } : {}),
    })
    const baseState = {
      readOnlyDemo: false,
      usage: { epoch: 0, byThread: {} },
      booted: true,
      bootError: undefined,
      workspaces: [{ id: "ws-1", name: "DID 项目", createdAt: 1, sourceDir: "/Users/a/did" }],
      workspaceId: "ws-1",
      threads: [{ id: "t-1", title: "基准回归", updatedAt: 2 }],
      threadsByWorkspace: { "ws-1": [{ id: "t-1", title: "基准回归", updatedAt: 2 }] },
      threadId: "t-1",
      archived: [],
      items: [],
      pending: [],
      deliveries: [],
      files: { inputs: [], outputs: [] },
      runningIds: [],
      uploading: [],
      panelOpen: false,
      drawerOpen: false,
      settingsOpen: false,
      commandPaletteOpen: false,
      canvasTab: "delivery" as const,
      results: [],
      ledger: {},
      compare: [],
      pinnedThreads: {},
      pinnedWorkspaces: [],
      undelivered: [],
      plans: {},
      decisions: {},
      stopped: [],
      queued: {},
      composerImages: [],
      composerSkills: [],
      dataQualityGate: null,
      pendingValidators: [],
      dynamicHarness: null,
      runningMonteCarloIds: [],
      switchingModelThreadIds: [],
      turnTelemetry: {},
    }

    const storeSpy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(baseState))
    restores.push(() => storeSpy.mockRestore())

    // 1. Web mode: no macOS drag strip, no Windows controls, no DesktopStatusBar
    ;(globalThis as { window?: unknown }).window = mockWin(false)
    ;(globalThis as { navigator?: unknown }).navigator = { platform: "MacIntel", userAgent: "Mozilla/5.0" }
    const webHtml = renderToStaticMarkup(createElement(App))
    expect(webHtml).not.toContain("sidebar-macos-drag-strip")
    expect(webHtml).not.toContain("桌面状态栏")
    expect(webHtml).not.toContain("最小化窗口")

    // 2. Desktop macOS (sidebar open): single-layer full-height sidebar with 38px drag strip, no top 36px DesktopTitlebar, status bar mounted
    ;(globalThis as { window?: unknown }).window = mockWin(true)
    ;(globalThis as { navigator?: unknown }).navigator = { platform: "MacIntel", userAgent: "Macintosh" }
    const macHtml = renderToStaticMarkup(createElement(App))
    expect(macHtml).toContain("sidebar-macos-drag-strip")
    expect(macHtml).toContain("h-[38px]")
    expect(macHtml).toContain("ks-sidebar-surface")
    expect(macHtml).toContain("桌面状态栏")
    expect(macHtml).not.toContain("pl-[78px]")
    expect(macHtml).not.toContain("最小化窗口")

    // 3. Desktop macOS (sidebar collapsed): header leaves pl-[76px] for traffic lights
    storage.setItem("ks.sidebar", "0")
    const macCollapsedHtml = renderToStaticMarkup(createElement(App))
    expect(macCollapsedHtml).toContain("pl-[76px]")
    expect(macCollapsedHtml).not.toContain("sidebar-macos-drag-strip")
    storage.removeItem("ks.sidebar")

    // 4. Desktop Windows: single-layer header carries native window controls, no macOS drag strip
    ;(globalThis as { navigator?: unknown }).navigator = { platform: "Win32", userAgent: "Windows NT 10.0" }
    const winHtml = renderToStaticMarkup(createElement(App))
    expect(winHtml).not.toContain("sidebar-macos-drag-strip")
    expect(winHtml).toContain("最小化窗口")
    expect(winHtml).toContain("最大化窗口")
    expect(winHtml).toContain("关闭窗口")
    expect(winHtml).toContain("桌面状态栏")
    expect(winHtml).toContain("Alt+Space")

    // 5. Boot loading & error copy removes Web jargon in desktop mode
    storeSpy.mockImplementation((sel: any) => sel({ ...baseState, booted: false }))
    expect(renderToStaticMarkup(createElement(App))).toContain("正在初始化 Kausal 研究引擎…")
    storeSpy.mockImplementation((sel: any) => sel({ ...baseState, booted: true, bootError: "ECONNREFUSED" }))
    expect(renderToStaticMarkup(createElement(App))).toContain("本地研究引擎连接异常")
  })

  test("QuickEntry routing, preview, menu actions, quick-entry submit & desktop behavior prefs", async () => {
    expect(resolveInitialScreen("?ks-quick-entry=1", { localRuntime: true, desktop: true, welcomed: true })).toBe("quick-entry")
    expect(resolveInitialScreen("?ks-gallery=1&ks-quick-entry=1", { localRuntime: true, desktop: true, welcomed: true })).toBe("gallery")

    const quickHtml = renderToStaticMarkup(
      createElement(QuickEntry, {
        staticView: true,
        staticWorkspaces: [{ id: "ws-1", name: "贸易冲击", createdAt: 1 }],
        initialPrompt: "检验平行趋势",
      }),
    )
    expect(quickHtml).toContain("贸易冲击")
    expect(quickHtml).toContain("检验平行趋势")
    expect(quickHtml).toContain("Enter 发送 · Esc 隐藏")
    expect(renderToStaticMarkup(createElement(QuickEntryGalleryPreview))).toContain("贸易冲击 DID")

    // Menu actions: new-window & open-environment
    const tabSpy = spyOn(storeMod, "openSettingsTab").mockImplementation(() => {})
    restores.push(() => tabSpy.mockRestore())
    const openedWins: unknown[] = []
    await handleDesktopMenuAction("new-window", {
      readOnlyDemo: false,
      workspaceId: "ws-1",
      workspaces: [],
      toggleSidebar: () => {},
      detachCanvas: () => {},
      openProjectWindow: async (o) => { openedWins.push(o) },
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      pickDirectory: async () => null,
      openExternal: async () => true,
      triggerUpdateCheck: () => {},
      exportDiagnostics: async () => {},
    })
    await handleDesktopMenuAction("open-environment", {
      readOnlyDemo: false,
      workspaces: [],
      toggleSidebar: () => {},
      detachCanvas: () => {},
      openWorkspace: async () => {},
      openLocalFolderAsWorkspace: async () => {},
      pickDirectory: async () => null,
      openExternal: async () => true,
      triggerUpdateCheck: () => {},
      exportDiagnostics: async () => {},
    })
    expect(openedWins).toEqual([{ workspaceId: "ws-1" }])
    expect(tabSpy).toHaveBeenCalledWith(ENVIRONMENT_SETTINGS_TAB)

    // Quick Entry submit switches workspace when different and starts fresh thread when current thread is busy
    const log: string[] = []
    const okSwitch = await handleQuickEntrySubmit(
      { prompt: "跑基准回归", workspaceId: "ws-2" },
      {
        readOnlyDemo: false,
        workspaceId: "ws-1",
        threadId: "t-1",
        hasActiveTurn: false,
        hasItems: true,
        workspaces: [{ id: "ws-1", name: "A", createdAt: 1 }, { id: "ws-2", name: "B", createdAt: 2 }],
        openWorkspace: async (id, o) => { log.push(`open:${id}:${Boolean(o?.freshThread)}`) },
        ensureZeroStateWorkspace: async () => "ws-new",
        startNewThread: () => log.push("newThread"),
        sendPrompt: async (p) => { log.push(`send:${p}`) },
        focusWindow: async () => { log.push("focus") },
      },
    )
    expect(okSwitch).toBe(true)
    expect(log).toEqual(["focus", "open:ws-2:true", "send:跑基准回归"])

    // Cross-window newly created project (not yet in main's cached workspaces) still routes to requestedWs instead of silently sending to wrong workspace
    const logCrossWs: string[] = []
    const okCross = await handleQuickEntrySubmit(
      { prompt: "跑新项目DID", workspaceId: "ws-created-in-proj2" },
      {
        readOnlyDemo: false,
        workspaceId: "ws-1",
        threadId: "t-1",
        hasActiveTurn: false,
        hasItems: false,
        workspaces: [{ id: "ws-1", name: "A", createdAt: 1 }],
        openWorkspace: async (id, o) => { logCrossWs.push(`open:${id}:${Boolean(o?.freshThread)}`); return true },
        ensureZeroStateWorkspace: async () => "ws-new",
        startNewThread: () => logCrossWs.push("newThread"),
        sendPrompt: async (p) => { logCrossWs.push(`send:${p}`) },
      },
    )
    expect(okCross).toBe(true)
    expect(logCrossWs).toEqual(["open:ws-created-in-proj2:true", "send:跑新项目DID"])

    const logSameBusy: string[] = []
    await handleQuickEntrySubmit(
      { prompt: "补做安慰剂", workspaceId: "ws-1" },
      {
        readOnlyDemo: false,
        workspaceId: "ws-1",
        threadId: "t-1",
        hasActiveTurn: true,
        hasItems: true,
        workspaces: [{ id: "ws-1", name: "A", createdAt: 1 }],
        openWorkspace: async () => { logSameBusy.push("open") },
        ensureZeroStateWorkspace: async () => "ws-new",
        startNewThread: () => logSameBusy.push("newThread"),
        sendPrompt: async (p) => { logSameBusy.push(`send:${p}`) },
      },
    )
    expect(logSameBusy).toEqual(["newThread", "send:补做安慰剂"])

    // Rejects blank prompt or demo mode
    expect(
      await handleQuickEntrySubmit(
        { prompt: "   " },
        {
          readOnlyDemo: false,
          hasActiveTurn: false,
          hasItems: false,
          workspaces: [],
          openWorkspace: async () => {},
          ensureZeroStateWorkspace: async () => undefined,
          startNewThread: () => {},
          sendPrompt: async () => {},
        },
      ),
    ).toBe(false)

    // Desktop behavior prefs reader reads live prefs and overrides cleanly via event detail
    const storage = makeMemoryStorage()
    ;(globalThis as { localStorage?: unknown }).localStorage = storage
    const { setPrefs } = await import("../src/prefs")
    try {
      setPrefs({ closeToTray: true, quickEntryEnabled: true })
      expect(readDesktopBehaviorPrefs()).toEqual({ closeToTray: true, quickEntryEnabled: true })
      setPrefs({ closeToTray: false, quickEntryEnabled: false })
      expect(readDesktopBehaviorPrefs()).toEqual({ closeToTray: false, quickEntryEnabled: false })
      expect(readDesktopBehaviorPrefs({ closeToTray: true })).toEqual({ closeToTray: true, quickEntryEnabled: false })
    } finally {
      setPrefs({ closeToTray: true, quickEntryEnabled: true })
    }
  })

  test("session-restore parses multi-window URLs, validates IDs, restores last thread & desktop panel state", () => {
    const storage = makeMemoryStorage()
    ;(globalThis as { localStorage?: unknown }).localStorage = storage

    // URL parsing & injection rejection
    expect(parseWindowLaunchTarget("?ks-win=project&ws=ws_1&thread=t-2")).toEqual({
      ws: "ws_1",
      thread: "t-2",
      isProjectWindow: true,
      isAuxiliaryWindow: false,
    })
    expect(parseWindowLaunchTarget("?ws=../etc/passwd&thread=<script>")).toEqual({
      ws: undefined,
      thread: undefined,
      isProjectWindow: false,
      isAuxiliaryWindow: false,
    })
    expect(parseWindowLaunchTarget("?ks-canvas=1&ws=ws_1").isAuxiliaryWindow).toBe(true)

    // Per-workspace last thread persistence & invalid key rejection
    saveLastThreadForWorkspace("ws-1", "t-2")
    saveLastThreadForWorkspace("__proto__", "t-bad")
    expect(loadLastThreadForWorkspace("ws-1")).toBe("t-2")
    expect(loadLastThreadForWorkspace("__proto__")).toBeNull()

    const threads = [
      { id: "t-1", title: "研究 1", updatedAt: 2 },
      { id: "t-2", title: "研究 2", updatedAt: 1 },
    ]
    expect(pickWorkspaceThreadTarget("ws-1", threads)).toBe("t-2")
    // Explicit threadId wins over stored last thread
    expect(pickWorkspaceThreadTarget("ws-1", threads, "t-explicit")).toBe("t-explicit")
    // If stored thread was archived/deleted, safely falls back to first visible thread
    saveLastThreadForWorkspace("ws-1", "t-deleted")
    expect(pickWorkspaceThreadTarget("ws-1", threads)).toBe("t-1")
    removeLastThreadForWorkspace("ws-1")
    expect(loadLastThreadForWorkspace("ws-1")).toBeNull()
    expect(storage.getItem(LAST_THREAD_BY_WS_KEY)).toBe("{}")

    // Boot target resolution: URL > saved last workspace > first workspace
    const wss: WorkspaceInfo[] = [
      { id: "ws-1", name: "一", createdAt: 1 },
      { id: "ws-2", name: "二", createdAt: 2 },
    ]
    saveLastWorkspaceId("ws-2")
    expect(storage.getItem(LAST_WORKSPACE_KEY)).toBe("ws-2")
    expect(resolveBootTarget(wss, "")).toEqual({ workspaceId: "ws-2", fromUrl: false })
    expect(resolveBootTarget(wss, "?ks-win=project&ws=ws-1&thread=t-9")).toEqual({
      workspaceId: "ws-1",
      threadId: "t-9",
      fromUrl: true,
    })
    // Unknown URL ws falls back to saved workspace
    expect(resolveBootTarget(wss, "?ws=nonexistent")).toEqual({ workspaceId: "ws-2", fromUrl: false })

    // Desktop panel open persistence: Web mode never writes or restores; Desktop wide restores, narrow/canvas skips
    ;(globalThis as { window?: unknown }).window = { location: { search: "" }, innerWidth: 1440 }
    persistDesktopPanelOpen(true)
    expect(storage.getItem(PANEL_OPEN_KEY)).toBeNull()
    expect(shouldRestoreDesktopPanel()).toBe(false)

    ;(globalThis as { window?: unknown }).window = {
      location: { search: "" },
      innerWidth: 1440,
      __TAURI_INTERNALS__: { invoke: async () => null },
    }
    persistDesktopPanelOpen(true)
    expect(storage.getItem(PANEL_OPEN_KEY)).toBe("1")
    expect(shouldRestoreDesktopPanel({ viewportWidth: 1440 })).toBe(true)
    expect(shouldRestoreDesktopPanel({ viewportWidth: 900 })).toBe(false)
    expect(shouldRestoreDesktopPanel({ search: "?ks-canvas=1", viewportWidth: 1440 })).toBe(false)
    expect(shouldRestoreDesktopPanel({ readOnlyDemo: true, viewportWidth: 1440 })).toBe(false)
    persistDesktopPanelOpen(false)
    expect(shouldRestoreDesktopPanel({ viewportWidth: 1440 })).toBe(false)
  })

  test("store.boot() honors multi-window ?ws=&thread= URL and restores last thread + desktop panel on restart", async () => {
    const storage = makeMemoryStorage()
    ;(globalThis as { localStorage?: unknown }).localStorage = storage
    const origRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
    const origCaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame
    ;(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0)
    ;(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
    restores.push(() => {
      if (origRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
      else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = origRaf
      if (origCaf === undefined) delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame
      else (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = origCaf
    })
    const origHealth = api.health
    const origWorkspaces = api.workspaces
    const origTypography = api.typography
    const origEvents = api.events
    const origFiles = api.files
    const origThreads = api.threads
    const origArchived = api.archivedThreads
    const origReadThread = api.readThread
    const origState = api.state
    restores.push(() => {
      api.health = origHealth
      api.workspaces = origWorkspaces
      api.typography = origTypography
      api.events = origEvents
      api.files = origFiles
      api.threads = origThreads
      api.archivedThreads = origArchived
      api.readThread = origReadThread
      api.state = origState
    })

    const openedThreads: string[] = []
    api.health = async () => ({ ok: true, version: "0.2.25", model: "deepseek-chat", modelConfigured: true })
    api.workspaces = async () => [
      { id: "ws-1", name: "项目一", createdAt: 1 },
      { id: "ws-2", name: "项目二", createdAt: 2 },
    ]
    api.typography = async () => ({ configured: false, typography: { preset: "default", uncertainty: "se", precision: 3, stars: true } })
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async (wsId) =>
      wsId === "ws-2"
        ? [{ id: "t-2a", title: "最新", updatedAt: 20 }, { id: "t-2b", title: "上次停留", updatedAt: 10 }]
        : [{ id: "t-1a", title: "一", updatedAt: 10 }]
    api.archivedThreads = async () => []
    api.readThread = async (wsId, tid) => {
      openedThreads.push(`${wsId}:${tid}`)
      return { turns: [] }
    }
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })

    // 1. Multi-window URL ?ks-win=project&ws=ws-2&thread=t-2b opens exact target
    try {
      ;(globalThis as { window?: unknown }).window = {
        location: { search: "?ks-win=project&ws=ws-2&thread=t-2b" },
        innerWidth: 1440,
        __TAURI_INTERNALS__: { invoke: async () => null },
      }
      await storeMod.boot()
      expect(openedThreads).toEqual(["ws-2:t-2b"])
      expect(loadLastThreadForWorkspace("ws-2")).toBe("t-2b")

      // 2. Restart without URL restores ws-2, t-2b, and desktop panelOpen=true
      storeMod.openCanvas("data")
      expect(storage.getItem(PANEL_OPEN_KEY)).toBe("1")
      openedThreads.length = 0
      ;(globalThis as { window?: unknown }).window = {
        location: { search: "" },
        innerWidth: 1440,
        __TAURI_INTERNALS__: { invoke: async () => null },
      }
      await storeMod.boot()
      expect(openedThreads).toEqual(["ws-2:t-2b"])
      expect(shouldRestoreDesktopPanel({ viewportWidth: 1440 })).toBe(true)
    } finally {
      storeMod.closePanel()
      api.workspaces = async () => []
      await storeMod.boot()
    }
  })
})
