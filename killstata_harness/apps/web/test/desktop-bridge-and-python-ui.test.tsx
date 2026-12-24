import { afterEach, describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PythonRuntimeStatusView } from "../../../packages/contract/src"
import { DesktopTitlebar } from "../src/components/DesktopTitlebar"
import {
  PythonRuntimeGalleryPreview,
  PythonRuntimeSection,
  PythonSetupModal,
  PythonSetupPill,
} from "../src/components/PythonRuntimePanel"
import {
  checkDesktopUpdate,
  getDesktopInfo,
  isTauriDesktop,
  openExternalUrl,
  pickNativeDirectory,
  syncDesktopBusyState,
} from "../src/lib/desktop-bridge"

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
