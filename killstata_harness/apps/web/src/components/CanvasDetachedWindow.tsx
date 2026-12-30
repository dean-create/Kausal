import { useEffect, useRef, useState } from "react"
import { closeDesktopWindow, getDesktopInfo, setDesktopWindowTheme } from "../lib/desktop-bridge"
import { CANVAS_SYNC_CHANNEL, type CanvasSyncMessage } from "../lib/use-desktop-integration"
import { openWorkbenchTab, showWorkbenchHome } from "../lib/workbench-tabs"
import { usePrefs } from "../prefs"
import {
  boot,
  consumeFileMention,
  openThread,
  openWorkspace,
  setCanvasTab,
  setDraft,
  setMatrixOpen,
  setPreview,
  useStore,
  type CanvasTab,
} from "../store"
import { Canvas } from "./Canvas"
import { DesktopTitlebar } from "./DesktopTitlebar"

const VALID_TABS = new Set<CanvasTab>(["data", "results", "delivery", "decisions", "files", "state", "verification", "branches", "methods"])

function parseInitialParams() {
  if (typeof window === "undefined") return { ws: "", thread: "", tab: "delivery" as CanvasTab, matrix: false, owner: "" }
  const q = new URLSearchParams(window.location.search)
  const rawTab = q.get("tab") ?? "delivery"
  const tab = VALID_TABS.has(rawTab as CanvasTab) ? (rawTab as CanvasTab) : "delivery"
  return {
    ws: q.get("ws")?.trim() ?? "",
    thread: q.get("thread")?.trim() ?? "",
    tab,
    matrix: q.get("matrix") === "1",
    owner: q.get("owner")?.trim() ?? "",
  }
}

/** 独立画布副窗口宿主（?ks-canvas=1）：共享同一 Gateway 会话，与主窗口实时双屏同步。 */
export function CanvasDetachedWindow() {
  const booted = useStore((s) => s.booted)
  const bootError = useStore((s) => s.bootError)
  const workspaceId = useStore((s) => s.workspaceId)
  const threadId = useStore((s) => s.threadId)
  const canvasTab = useStore((s) => s.canvasTab)
  const matrixOpen = useStore((s) => s.matrixOpen)
  const draft = useStore((s) => s.draft)
  const pendingMention = useStore((s) => s.pendingMention)
  const focusedStep = useStore((s) => s.focusStep)
  const theme = usePrefs((p) => p.theme)
  const [syncedInit, setSyncedInit] = useState(false)
  const ownerWindowLabelRef = useRef<string | undefined>(parseInitialParams().owner || undefined)
  const channelRef = useRef<BroadcastChannel | null>(null)
  const lastStepSeqRef = useRef(0)
  const syncSeqRef = useRef(0)
  const stateRef = useRef({ workspaceId, threadId, canvasTab, matrixOpen })
  stateRef.current = { workspaceId, threadId, canvasTab, matrixOpen }

  useEffect(() => {
    void setDesktopWindowTheme(theme === "system" ? null : theme)
  }, [theme])

  useEffect(() => {
    void getDesktopInfo()
    void boot()
  }, [])

  // 启动完成后再跳转到 URL 指定的 workspace / thread / tab，避免抢跑递增 workspaceEpoch 导致 boot() 中途退出。
  useEffect(() => {
    if (!booted || syncedInit) return
    const init = parseInitialParams()
    setMatrixOpen(init.matrix)
    setCanvasTab(init.tab)
    const done = () => setSyncedInit(true)
    if (init.ws && init.ws !== stateRef.current.workspaceId) {
      void openWorkspace(init.ws, init.thread ? { threadId: init.thread } : {}).finally(done)
    } else if (init.thread && init.thread !== stateRef.current.threadId) {
      void openThread(init.thread).finally(done)
    } else {
      done()
    }
  }, [booted, syncedInit])

  // 严格在 booted && syncedInit 就绪后才连接 BroadcastChannel 与请求主窗口状态，彻底消除冷启动死锁。
  useEffect(() => {
    if (!booted || !syncedInit || typeof BroadcastChannel === "undefined") return
    let disposed = false
    const ch = new BroadcastChannel(CANVAS_SYNC_CHANNEL)
    channelRef.current = ch
    ch.onmessage = (ev: MessageEvent<CanvasSyncMessage>) => {
      const msg = ev.data
      if (!msg || typeof msg !== "object" || msg.type !== "sync-state") return
      if (ownerWindowLabelRef.current && msg.ownerWindowLabel && msg.ownerWindowLabel !== ownerWindowLabelRef.current) return
      const seq = ++syncSeqRef.current
      const targetWs = msg.workspaceId || stateRef.current.workspaceId
      const applyPreview = () => {
        if (disposed || syncSeqRef.current !== seq) return
        if (msg.preview) {
          if (targetWs) openWorkbenchTab(targetWs, msg.preview)
          else setPreview(msg.preview)
        } else if (msg.preview === null) {
          if (targetWs) showWorkbenchHome(targetWs)
          else setPreview(undefined)
        }
      }
      const switchingWs = Boolean(msg.workspaceId && msg.workspaceId !== stateRef.current.workspaceId)
      const switchingThread = !switchingWs && Boolean(msg.threadId && msg.threadId !== stateRef.current.threadId)
      if (switchingWs && msg.workspaceId) {
        void openWorkspace(msg.workspaceId, msg.threadId ? { threadId: msg.threadId } : {}).then(() => applyPreview(), () => {})
      } else if (switchingThread && msg.threadId) {
        void openThread(msg.threadId).then(() => applyPreview(), () => {})
      }
      if (VALID_TABS.has(msg.canvasTab) && msg.canvasTab !== stateRef.current.canvasTab) {
        setCanvasTab(msg.canvasTab)
      }
      if (Boolean(msg.matrixOpen) !== stateRef.current.matrixOpen) {
        setMatrixOpen(Boolean(msg.matrixOpen))
      }
      if (!switchingWs && !switchingThread) {
        applyPreview()
      }
    }
    try {
      ch.postMessage({ type: "request-state", ownerWindowLabel: ownerWindowLabelRef.current } satisfies CanvasSyncMessage)
    } catch {
      // ignore
    }
    return () => {
      disposed = true
      channelRef.current = null
      try { ch.close() } catch { /* ignore */ }
    }
  }, [booted, syncedInit])

  // 本窗口切换页签时同步回主窗口状态。
  useEffect(() => {
    if (!syncedInit || !channelRef.current) return
    try {
      channelRef.current.postMessage({ type: "tab-change", ownerWindowLabel: ownerWindowLabelRef.current, canvasTab, matrixOpen } satisfies CanvasSyncMessage)
    } catch {
      // ignore
    }
  }, [syncedInit, canvasTab, matrixOpen])

  // 将副窗口内触发的「填入提示词 / 模拟审稿 / 迁徙 / 核查」跨窗回写到主窗口输入框。
  useEffect(() => {
    if (!syncedInit || !draft?.trim() || !channelRef.current) return
    try {
      channelRef.current.postMessage({ type: "fill-draft", ownerWindowLabel: ownerWindowLabelRef.current, prompt: draft } satisfies CanvasSyncMessage)
      setDraft("")
    } catch {
      // ignore
    }
  }, [syncedInit, draft])

  // 将副窗口源文件「@ 引用」跨窗回写到主窗口输入框。
  useEffect(() => {
    if (!syncedInit || !pendingMention || !channelRef.current) return
    try {
      channelRef.current.postMessage({ type: "insert-mention", ownerWindowLabel: ownerWindowLabelRef.current, path: pendingMention.path } satisfies CanvasSyncMessage)
      consumeFileMention(pendingMention.seq)
    } catch {
      // ignore
    }
  }, [syncedInit, pendingMention])

  // 将副窗口结果卡「查看这一步」跨窗回跳到主窗口对话步骤。
  useEffect(() => {
    if (!syncedInit || !focusedStep || focusedStep.seq === lastStepSeqRef.current || !channelRef.current) return
    lastStepSeqRef.current = focusedStep.seq
    try {
      channelRef.current.postMessage({ type: "focus-step", ownerWindowLabel: ownerWindowLabelRef.current, id: focusedStep.id } satisfies CanvasSyncMessage)
    } catch {
      // ignore
    }
  }, [syncedInit, focusedStep])

  const handleDockBack = () => {
    try {
      channelRef.current?.postMessage({
        type: "dock-back",
        ownerWindowLabel: ownerWindowLabelRef.current,
        canvasTab: stateRef.current.canvasTab,
        matrixOpen: stateRef.current.matrixOpen,
      } satisfies CanvasSyncMessage)
    } catch {
      // ignore
    }
    void closeDesktopWindow()
  }

  return (
    <div className="flex h-full flex-col bg-sunk">
      <DesktopTitlebar title="Kausal · 研究画布" onDockBack={handleDockBack} />
      {!booted ? (
        <div className="grid flex-1 place-items-center text-xs text-mute">正在连接画布…</div>
      ) : bootError ? (
        <div className="grid flex-1 place-items-center p-4 text-xs text-danger">{bootError}</div>
      ) : (
        <div className="min-h-0 flex-1">
          <Canvas onClose={handleDockBack} detached />
        </div>
      )}
    </div>
  )
}

/** 仅供状态画廊静态预览拆窗标题栏形态（零网络请求）。 */
export function CanvasDetachedGalleryPreview() {
  return (
    <div className="overflow-hidden rounded-xl border border-line">
      <DesktopTitlebar title="Kausal · 研究画布" previewPlatform="darwin" onDockBack={() => {}} />
    </div>
  )
}
