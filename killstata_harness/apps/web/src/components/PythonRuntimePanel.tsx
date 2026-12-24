import { CheckCircle2, Download, FolderOpen, LoaderCircle, RefreshCw, TriangleAlert, X } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  PythonCandidateInfo,
  PythonInstallPhase,
  PythonInstallProgress,
  PythonRuntimeStatusView,
} from "../../../../packages/contract/src"
import { useModalFocus } from "../focus"
import { isTauriDesktop, pickNativeFile } from "../lib/desktop-bridge"
import { pythonRuntimeApi } from "../lib/python-runtime-api"

const PHASE_LABELS: Record<PythonInstallPhase, string> = {
  idle: "等待开始",
  probing: "检查本机环境",
  downloading_python: "获取独立 Python 3.12",
  creating_venv: "创建隔离环境",
  installing_packages: "安装核心计量库",
  verifying: "验证计算引擎",
  ready: "环境已就绪",
  error: "准备未完成",
  cancelled: "已取消",
}

const MODE_LABELS: Record<PythonRuntimeStatusView["mode"], string> = {
  reused_local: "已复用本机环境",
  isolated_venv: "Kausal 隔离环境",
  env_override: "环境变量覆盖",
  missing: "尚未就绪",
}

const SOURCE_LABELS: Record<PythonCandidateInfo["source"], string> = {
  env_override: "环境变量",
  selected: "已选解释器",
  kausal_venv: "Kausal 隔离环境",
  conda: "Conda",
  pyenv: "pyenv",
  system: "系统 Python",
}

function isInstallingPhase(phase?: PythonInstallPhase): boolean {
  return (
    phase === "probing" ||
    phase === "downloading_python" ||
    phase === "creating_venv" ||
    phase === "installing_packages" ||
    phase === "verifying"
  )
}

function formatCandidateStatus(c: PythonCandidateInfo): string {
  if (c.status === "ready") return "已就绪"
  if (c.status === "missing_packages") {
    const missing = c.missingPackages.length + c.incompatiblePackages.length
    return `缺 ${missing} 项核心库`
  }
  if (c.status === "incompatible_version") return "需 3.12+"
  return "不可用"
}

export function InstallProgressBar({
  progress,
  onCancel,
}: {
  progress: PythonInstallProgress
  onCancel?: () => void
}) {
  const active = isInstallingPhase(progress.phase)
  const pct = Math.max(0, Math.min(100, Math.round(progress.percent)))
  return (
    <div className="space-y-2 rounded-xl border border-line bg-sunk/55 p-3">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-ink">
          {active ? <LoaderCircle size={13} aria-hidden className="spin shrink-0 text-accent" /> : null}
          {progress.phase === "ready" ? <CheckCircle2 size={13} aria-hidden className="shrink-0 text-ok" /> : null}
          {progress.phase === "error" ? <TriangleAlert size={13} aria-hidden className="shrink-0 text-danger" /> : null}
          <span className="truncate">{progress.message || PHASE_LABELS[progress.phase]}</span>
        </span>
        <span className="num shrink-0 text-mute">{pct}%</span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="计算环境准备进度"
        className="h-1.5 w-full overflow-hidden rounded-full bg-line"
      >
        <div
          style={{ width: `${pct}%` }}
          className={`h-full rounded-full transition-all duration-300 ${
            progress.phase === "error"
              ? "bg-danger"
              : progress.phase === "ready"
                ? "bg-ok"
                : "bg-accent"
          }`}
        />
      </div>
      {progress.detail ? (
        <p className="truncate font-mono text-[11px] text-mute" title={progress.detail}>{progress.detail}</p>
      ) : null}
      {progress.error ? (
        <p role="alert" className="text-xs text-danger">{progress.error}</p>
      ) : null}
      {active && onCancel ? (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-line bg-card px-2.5 py-1 text-xs text-soft hover:bg-hover hover:text-ink"
          >
            取消
          </button>
        </div>
      ) : null}
    </div>
  )
}

/** 嵌入「设置 → 方法与环境 → 可复现计算环境」中的解释器选择与按需安装区块。 */
export function PythonRuntimeSection({
  initialStatus,
  onChanged,
  staticView = false,
}: {
  initialStatus?: PythonRuntimeStatusView | null
  onChanged?: () => void
  staticView?: boolean
}) {
  const [status, setStatus] = useState<PythonRuntimeStatusView | null>(initialStatus ?? null)
  const [loading, setLoading] = useState(!staticView && !initialStatus)
  const [error, setError] = useState<string | null>(null)
  const [customPath, setCustomPath] = useState("")
  const [showManualInput, setShowManualInput] = useState(false)
  const [busyPath, setBusyPath] = useState<string | null>(null)

  const refresh = useCallback(async (forceProbe = false) => {
    if (staticView) return
    setLoading(true)
    setError(null)
    try {
      const next = forceProbe ? await pythonRuntimeApi.probe() : await pythonRuntimeApi.status(false)
      setStatus(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : "检测 Python 环境失败")
    } finally {
      setLoading(false)
    }
  }, [staticView])

  useEffect(() => {
    if (staticView) return
    void refresh(false)
  }, [staticView, refresh])

  const installing = isInstallingPhase(status?.install?.phase)

  useEffect(() => {
    if (staticView || !installing) return
    return pythonRuntimeApi.subscribeInstall((progress) => {
      setStatus((cur) => (cur ? { ...cur, install: progress } : cur))
      if (progress.phase === "ready" || progress.phase === "error" || progress.phase === "cancelled") {
        void refresh(true).then(() => {
          onChanged?.()
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("ks-python-runtime-changed"))
          }
        })
      }
    })
  }, [staticView, installing, refresh, onChanged])

  const selectPath = async (pythonPath: string | null) => {
    if (staticView) return
    setBusyPath(pythonPath ?? "__auto__")
    setError(null)
    try {
      const next = await pythonRuntimeApi.select(pythonPath)
      setStatus(next)
      setShowManualInput(false)
      setCustomPath("")
      onChanged?.()
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("ks-python-runtime-changed", { detail: next }))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "切换解释器失败")
    } finally {
      setBusyPath(null)
    }
  }

  const pickInterpreter = async () => {
    if (isTauriDesktop()) {
      const picked = await pickNativeFile("选择 Python 解释器")
      if (picked) await selectPath(picked)
      return
    }
    setShowManualInput((v) => !v)
  }

  const startInstall = async () => {
    if (staticView) return
    setError(null)
    try {
      const progress = await pythonRuntimeApi.startInstall()
      setStatus((cur) => (cur ? { ...cur, install: progress } : cur))
    } catch (e) {
      setError(e instanceof Error ? e.message : "启动环境准备失败")
    }
  }

  const cancelInstall = async () => {
    if (staticView) return
    try {
      const progress = await pythonRuntimeApi.cancelInstall()
      setStatus((cur) => (cur ? { ...cur, install: progress } : cur))
    } catch {
      // 忽略取消竞态
    }
  }

  if (loading && !status) {
    return <p className="text-xs text-mute">正在扫描本机 Python 环境…</p>
  }
  if (!status) {
    return error ? <p role="alert" className="text-xs text-danger">{error}</p> : null
  }

  const showProgress =
    installing || status.install.phase === "error" || (status.install.phase === "ready" && status.install.finishedAt)

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-card/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs font-semibold text-ink">Python 运行时</span>
          <span
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              status.ready
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-warn/30 bg-warn-soft text-warn"
            }`}
          >
            {MODE_LABELS[status.mode]}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!status.ready && !installing ? (
            <button
              type="button"
              onClick={() => void startInstall()}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-2.5 text-xs font-medium text-accent-ink hover:opacity-90"
            >
              <Download size={12} aria-hidden />
              <span>准备隔离环境</span>
            </button>
          ) : null}
          <button
            type="button"
            disabled={loading || installing}
            onClick={() => void pickInterpreter()}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2 text-xs text-soft hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <FolderOpen size={12} aria-hidden />
            <span>选择解释器</span>
          </button>
          {status.selectedPython ? (
            <button
              type="button"
              disabled={busyPath !== null || installing}
              onClick={() => void selectPath(null)}
              className="inline-flex h-7 items-center rounded-lg border border-line bg-card px-2 text-xs text-soft hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              恢复自动
            </button>
          ) : null}
          <button
            type="button"
            disabled={loading || installing}
            onClick={() => void refresh(true)}
            aria-label="重新扫描 Python 环境"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2 text-xs text-soft hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <RefreshCw size={11} aria-hidden className={loading ? "animate-spin" : ""} />
            <span>扫描</span>
          </button>
        </div>
      </div>

      {status.activePython ? (
        <p className="truncate font-mono text-[11.5px] text-soft" title={status.activePython}>
          {status.activePython}
        </p>
      ) : null}

      {showManualInput ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (customPath.trim()) void selectPath(customPath.trim())
          }}
          className="flex items-center gap-1.5"
        >
          <input
            aria-label="Python 可执行文件路径"
            value={customPath}
            onChange={(e) => setCustomPath(e.target.value)}
            placeholder="输入本机 python / python.exe 绝对路径"
            className="h-7.5 min-w-0 flex-1 rounded-lg border border-line bg-card px-2.5 font-mono text-xs text-ink outline-none focus:border-accent"
          />
          <button
            type="submit"
            disabled={!customPath.trim() || busyPath !== null}
            className="h-7.5 rounded-lg bg-ink px-3 text-xs font-medium text-bg hover:opacity-90 disabled:opacity-40"
          >
            应用
          </button>
        </form>
      ) : null}

      {showProgress ? (
        <InstallProgressBar progress={status.install} onCancel={installing ? () => void cancelInstall() : undefined} />
      ) : null}

      {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

      {status.candidates.length > 0 ? (
        <div className="divide-y divide-line/70 overflow-hidden rounded-lg border border-line bg-sunk/25">
          {status.candidates.slice(0, 6).map((c) => {
            const isActive = status.activePython === c.path
            return (
              <div key={c.path} className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-ink">Python {c.version ?? "?"}</span>
                    <span className="rounded bg-sunk px-1.5 py-0.2 text-[10.5px] text-soft">
                      {SOURCE_LABELS[c.source]}
                    </span>
                    <span className={c.status === "ready" ? "text-ok" : "text-mute"}>
                      {formatCandidateStatus(c)}
                    </span>
                  </div>
                  <p className="truncate font-mono text-[11px] text-mute" title={c.path}>{c.path}</p>
                </div>
                {isActive ? (
                  <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                    当前使用
                  </span>
                ) : c.status === "ready" || c.status === "missing_packages" ? (
                  <button
                    type="button"
                    disabled={busyPath !== null || installing}
                    onClick={() => void selectPath(c.path)}
                    className="shrink-0 rounded-lg border border-line bg-card px-2 py-0.5 text-[11.5px] text-soft hover:bg-hover hover:text-ink disabled:opacity-50"
                  >
                    {busyPath === c.path ? "切换中…" : "使用"}
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

/** 顶栏极简环境胶囊：仅在 Python 未就绪且用户未收起时出现；环境就绪时渲染 0 像素。 */
export function PythonSetupPill({
  status,
  onOpen,
}: {
  status: PythonRuntimeStatusView | null
  onOpen: () => void
}) {
  if (!status || status.ready) return null
  const installing = isInstallingPhase(status.install.phase)
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-warn/35 bg-warn-soft px-2.5 text-xs font-medium text-warn transition-opacity hover:opacity-90"
    >
      {installing ? (
        <LoaderCircle size={12} aria-hidden className="spin" />
      ) : (
        <Download size={12} aria-hidden />
      )}
      <span>{installing ? `准备环境中 ${Math.round(status.install.percent)}%` : "准备计算环境"}</span>
    </button>
  )
}

/** 按需计算环境准备弹窗：用户点击顶栏胶囊或首次拖入数据时弹出，不阻塞浏览。 */
export function PythonSetupModal({
  status,
  onStart,
  onCancel,
  onClose,
  onContinueWithoutSetup,
}: {
  status: PythonRuntimeStatusView
  onStart: () => void
  onCancel: () => void
  onClose: () => void
  onContinueWithoutSetup?: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useModalFocus(box, onClose)
  const installing = isInstallingPhase(status.install.phase)
  const done = status.ready || status.install.phase === "ready"
  const base = status.candidates.find((c) => c.compatible && c.status !== "unusable") ?? null

  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label="准备计算环境">
      <button type="button" aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={box} className="rise relative w-full max-w-md rounded-2xl border border-line bg-paper p-5 shadow-xl">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-ink">准备计算环境</h2>
          <button type="button" aria-label="关闭" onClick={onClose} className="rounded-md p-1 text-soft hover:bg-hover hover:text-ink">
            <X size={16} />
          </button>
        </div>

        <p className="mt-2 text-[13px] leading-relaxed text-soft">
          {done
            ? "计量计算环境已就绪，现在可以开始分析数据。"
            : base
              ? `检测到本机 Python ${base.version}，将创建独立隔离环境并安装 20 项计量依赖，不改动系统环境。`
              : "本机未检测到 Python 3.12+，将自动获取独立 Python 并创建隔离环境。"}
        </p>

        {installing || status.install.phase === "error" || status.install.phase === "ready" ? (
          <div className="mt-3.5">
            <InstallProgressBar progress={status.install} onCancel={installing ? onCancel : undefined} />
          </div>
        ) : null}

        <div className="mt-5 flex items-center justify-end gap-2">
          {!installing && onContinueWithoutSetup && !done ? (
            <button
              type="button"
              onClick={onContinueWithoutSetup}
              className="rounded-full px-3 py-1.5 text-xs text-soft hover:bg-hover hover:text-ink"
            >
              暂不准备，继续上传
            </button>
          ) : null}
          {!installing && !done ? (
            <button
              type="button"
              onClick={onStart}
              className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90"
            >
              <Download size={13} aria-hidden />
              <span>{status.install.phase === "error" ? "重试" : "开始准备"}</span>
            </button>
          ) : null}
          {done ? (
            <button
              type="button"
              onClick={onClose}
              className="rounded-full bg-ink px-4 py-1.5 text-xs font-medium text-bg hover:opacity-90"
            >
              完成
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

const GALLERY_READY_STATUS: PythonRuntimeStatusView = {
  schema: "killstata_python_runtime",
  version: 1,
  platform: "darwin",
  arch: "arm64",
  ready: true,
  mode: "reused_local",
  activePython: "/opt/homebrew/bin/python3.12",
  activeVersion: "3.12.8",
  activeSource: "system",
  activeLabel: "系统 Python 3.12.8",
  selectedPython: null,
  isolatedVenvPath: "~/.kausal/runtime/venv/bin/python",
  uvAvailable: true,
  requiredCoreCount: 20,
  missingPackages: [],
  incompatiblePackages: [],
  candidates: [
    {
      path: "/opt/homebrew/bin/python3.12",
      version: "3.12.8",
      source: "system",
      label: "系统 Python 3.12.8",
      status: "ready",
      compatible: true,
      installedCoreCount: 20,
      requiredCoreCount: 20,
      missingPackages: [],
      incompatiblePackages: [],
    },
    {
      path: "~/miniconda3/envs/econ/bin/python",
      version: "3.12.4",
      source: "conda",
      label: "Conda · econ",
      status: "missing_packages",
      compatible: true,
      installedCoreCount: 16,
      requiredCoreCount: 20,
      missingPackages: ["pyfixest", "rdrobust", "statspai", "pyreadstat"],
      incompatiblePackages: [],
    },
  ],
  install: { phase: "idle", percent: 0, message: "" },
  probedAt: 1700000000000,
}

const GALLERY_INSTALLING_STATUS: PythonRuntimeStatusView = {
  ...GALLERY_READY_STATUS,
  ready: false,
  mode: "missing",
  activePython: null,
  activeVersion: null,
  activeSource: null,
  activeLabel: null,
  missingPackages: ["pyfixest", "rdrobust", "statspai", "pyreadstat"],
  install: {
    phase: "installing_packages",
    percent: 62,
    message: "正在安装核心计量库（清华镜像）…",
    detail: "Installed 14 packages in 2.1s",
  },
}

/** 仅供状态画廊渲染：就绪态 + 安装进度态（静态零请求）。 */
export function PythonRuntimeGalleryPreview() {
  return (
    <div className="space-y-3">
      <PythonRuntimeSection initialStatus={GALLERY_READY_STATUS} staticView />
      <PythonRuntimeSection initialStatus={GALLERY_INSTALLING_STATUS} staticView />
      <div className="flex items-center gap-2">
        <PythonSetupPill status={GALLERY_INSTALLING_STATUS} onOpen={() => {}} />
      </div>
    </div>
  )
}
