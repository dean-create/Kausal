import { afterEach, describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PythonRuntimeStatusView } from "../../../packages/contract/src"
import { CanvasDesktopActionsGalleryPreview, DetachCanvasButton, FileActionIcons } from "../src/components/CanvasDesktopActions"
import { CanvasDetachedGalleryPreview } from "../src/components/CanvasDetachedWindow"
import { DesktopTitlebar } from "../src/components/DesktopTitlebar"
import {
  PythonRuntimeGalleryPreview,
  PythonRuntimeSection,
  PythonSetupModal,
  PythonSetupPill,
} from "../src/components/PythonRuntimePanel"
import {
  checkDesktopUpdate,
  checkDesktopUpdateDetailed,
  getDesktopInfo,
  isImageFilePath,
  isSafeSystemOpenExt,
  isTauriDesktop,
  onDesktopEvent,
  openDetachedCanvasWindow,
  openExternalUrl,
  pickNativeDirectory,
  syncDesktopBusyState,
  takePendingOpenPaths,
} from "../src/lib/desktop-bridge"
import { maybeSendDesktopNotify, requestDesktopNotifyPermission } from "../src/lib/turn-notify"
import {
  classifyDesktopPaths,
  handleDesktopMenuAction,
  handleDesktopPathDrop,
} from "../src/lib/use-desktop-integration"

const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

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
