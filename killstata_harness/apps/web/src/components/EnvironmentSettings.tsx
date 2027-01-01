import { ChevronDown, ChevronRight, Cpu, Download, FolderOpen, Layers, Package, RefreshCw, RotateCcw, Terminal, Trash2, Wrench } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { BuiltinRMcpView, BuiltinStataMcpView, McpApprovalMode, RuntimeEnvironmentView } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { isTauriDesktop, pickNativeFile } from "../lib/desktop-bridge"
import {
  CORE_PACKAGE_GROUPS,
  formatBytes,
  isCustomOverrideActive,
  pythonRuntimeApi,
  resolveBasePython,
  resolveCorePackageStates,
  resolveIsolatedEnvBadge,
  resolveIsolatedVenv,
  type PythonRuntimeStatusCompat,
} from "../lib/python-runtime-api"
import { tr, useLang } from "../prefs"
import { useStore } from "../store"
import { extractBuiltinR, extractBuiltinStata, McpBuiltinCards } from "./McpBuiltinCards"
import { NetworkMirrorCard } from "./NetworkMirrorCard"
import { InstallProgressBar, isInstallingPhase, SOURCE_LABELS } from "./PythonRuntimePanel"
import { formatPlatformBadge } from "./RuntimeMethodsSettings"

export { formatBytes, isCustomOverrideActive, resolveBasePython, resolveCorePackageStates, resolveIsolatedEnvBadge, resolveIsolatedVenv }

export type EnvironmentSettingsProps = {
  initialEnv?: RuntimeEnvironmentView | null
  initialRuntime?: PythonRuntimeStatusCompat | null
  initialBuiltinStata?: BuiltinStataMcpView | null
  initialBuiltinR?: BuiltinRMcpView | null
  staticView?: boolean
}

function emitWindowEvent(name: string, detail?: unknown): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(detail === undefined ? new CustomEvent(name) : new CustomEvent(name, { detail }))
  }
}

export function EnvironmentSettings({
  initialEnv = null,
  initialRuntime = null,
  initialBuiltinStata = null,
  initialBuiltinR = null,
  staticView = false,
}: EnvironmentSettingsProps = {}) {
  const lang = useLang()
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnly = useStore((s) => s.readOnlyDemo) || isDemoReadOnly()

  const [env, setEnv] = useState<RuntimeEnvironmentView | null>(initialEnv)
  const [runtime, setRuntime] = useState<PythonRuntimeStatusCompat | null>(
    initialRuntime ?? (initialEnv?.pythonRuntime as PythonRuntimeStatusCompat | undefined) ?? null,
  )
  const [loading, setLoading] = useState(!staticView && !initialEnv && !initialRuntime)
  const [probing, setProbing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cacheBusy, setCacheBusy] = useState(false)
  const [cacheNotice, setCacheNotice] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [customPath, setCustomPath] = useState("")
  const [selectingPath, setSelectingPath] = useState<string | null>(null)

  const [builtinStata, setBuiltinStata] = useState<BuiltinStataMcpView | null>(initialBuiltinStata)
  const [builtinR, setBuiltinR] = useState<BuiltinRMcpView | null>(initialBuiltinR)
  const [engineBusyKey, setEngineBusyKey] = useState<string | null>(null)
  const [stataExpanded, setStataExpanded] = useState(false)
  const [stataPathOpen, setStataPathOpen] = useState(false)
  const [stataPathDraft, setStataPathDraft] = useState(initialBuiltinStata?.customStataPath ?? "")
  const [stataFeedback, setStataFeedback] = useState("")
  const [rExpanded, setRExpanded] = useState(false)
  const [rPathOpen, setRPathOpen] = useState(false)
  const [rPathDraft, setRPathDraft] = useState(initialBuiltinR?.customRPath ?? "")
  const [rFeedback, setRFeedback] = useState("")

  const loadAll = useCallback(async (forceProbe = false, signal?: AbortSignal) => {
    if (staticView || readOnly) return
    if (forceProbe) setProbing(true)
    else setLoading(true)
    setError(null)
    try {
      const [envRes, mcpRes] = await Promise.all([
        api.runtimeEnvironment(workspaceId, signal).catch(() => null),
        api.mcpServers(workspaceId, signal).catch(() => null),
      ])
      if (signal?.aborted) return
      if (envRes) setEnv(envRes)
      if (mcpRes) {
        setBuiltinStata(mcpRes.builtinStata ?? null)
        setStataPathDraft(mcpRes.builtinStata?.customStataPath ?? "")
        setBuiltinR(mcpRes.builtinR ?? null)
        setRPathDraft(mcpRes.builtinR?.customRPath ?? "")
      }
      const nextRuntime = forceProbe
        ? await pythonRuntimeApi.probe(signal)
        : (envRes?.pythonRuntime as PythonRuntimeStatusCompat | undefined) ?? await pythonRuntimeApi.status(false, signal)
      if (!signal?.aborted) setRuntime(nextRuntime)
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : "检测计算环境失败")
    } finally {
      if (!signal?.aborted) { setLoading(false); setProbing(false) }
    }
  }, [workspaceId, readOnly, staticView])

  useEffect(() => {
    if (staticView || readOnly) return
    const controller = new AbortController()
    void loadAll(false, controller.signal)
    return () => controller.abort()
  }, [staticView, readOnly, loadAll])

  const installing = isInstallingPhase(runtime?.install?.phase)

  const rescanPython = useCallback(async () => {
    if (staticView || readOnly) return
    setProbing(true); setError(null)
    try {
      const [nextRuntime, envRes] = await Promise.all([
        pythonRuntimeApi.probe(),
        api.runtimeEnvironment(workspaceId).catch(() => null),
      ])
      setRuntime(nextRuntime)
      if (envRes) setEnv(envRes)
      emitWindowEvent("ks-python-runtime-changed", nextRuntime)
    } catch (e) {
      setError(e instanceof Error ? e.message : "检测计算环境失败")
    } finally {
      setProbing(false)
    }
  }, [workspaceId, readOnly, staticView])

  useEffect(() => {
    if (staticView || readOnly || !installing) return
    return pythonRuntimeApi.subscribeInstall((progress) => {
      setRuntime((cur) => (cur ? { ...cur, install: progress } : cur))
      if (progress.phase === "ready" || progress.phase === "error" || progress.phase === "cancelled") {
        void rescanPython().then(() => {
          emitWindowEvent("ks-python-runtime-changed")
        })
      }
    })
  }, [staticView, readOnly, installing, rescanPython])

  const basePython = useMemo(() => resolveBasePython(runtime), [runtime])
  const isolatedVenv = useMemo(() => resolveIsolatedVenv(runtime), [runtime])
  const badge = useMemo(() => resolveIsolatedEnvBadge(runtime, isolatedVenv), [runtime, isolatedVenv])
  const customOverride = useMemo(() => isCustomOverrideActive(runtime), [runtime])
  const groupedCore = useMemo(
    () => resolveCorePackageStates(env?.corePackages ?? [], runtime, isolatedVenv),
    [env?.corePackages, runtime, isolatedVenv],
  )

  const handleSelectPython = async (pythonPath: string | null) => {
    if (staticView || readOnly) return
    setSelectingPath(pythonPath ?? "__isolated__")
    setError(null)
    try {
      const next = await pythonRuntimeApi.select(pythonPath)
      setRuntime(next); setCustomPath("")
      emitWindowEvent("ks-python-runtime-changed", next)
      void api.runtimeEnvironment(workspaceId).then(setEnv).catch(() => {})
    } catch (e) {
      setError(e instanceof Error ? e.message : "切换解释器失败")
    } finally {
      setSelectingPath(null)
    }
  }

  const handleStartInstall = async (forceReinstall = false) => {
    if (staticView || readOnly || !runtime) return
    setError(null); setCacheNotice(null)
    try {
      const progress = await pythonRuntimeApi.startInstall(forceReinstall ? { forceReinstall: true } : {})
      const nextRuntime = { ...runtime, install: progress }
      setRuntime(nextRuntime)
      emitWindowEvent("ks-python-runtime-changed", nextRuntime)
    } catch (e) {
      setError(e instanceof Error ? e.message : "启动环境准备失败")
    }
  }

  const handleCancelInstall = async () => {
    if (staticView || readOnly) return
    try {
      const progress = await pythonRuntimeApi.cancelInstall()
      const nextRuntime = runtime ? { ...runtime, install: progress } : null
      setRuntime((cur) => (cur ? { ...cur, install: progress } : cur))
      if (nextRuntime) emitWindowEvent("ks-python-runtime-changed", nextRuntime)
    } catch { /* 忽略取消竞态 */ }
  }

  const handleClearCache = async () => {
    if (staticView || readOnly || cacheBusy || installing) return
    setCacheBusy(true); setError(null); setCacheNotice(null)
    try {
      const res = await pythonRuntimeApi.clearCache()
      setRuntime((cur) => (cur ? { ...cur, cacheSizeBytes: res.cacheSizeBytes } : cur))
      setCacheNotice(
        res.freedBytes > 0
          ? `已释放 ${(res.freedBytes / (1024 * 1024)).toFixed(1)} MB 下载缓存`
          : "当前无可清理的下载缓存",
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : "清理缓存失败")
    } finally {
      setCacheBusy(false)
    }
  }

  const probeBuiltin = async (kind: "stata" | "r", customPathOverride?: string | null) => {
    const cur = kind === "stata" ? builtinStata : builtinR
    if (staticView || readOnly || engineBusyKey || !cur) return
    const curCustom = kind === "stata" ? (cur as BuiltinStataMcpView).customStataPath : (cur as BuiltinRMcpView).customRPath
    const manualPath = customPathOverride !== undefined
    const targetPath = manualPath ? (customPathOverride?.trim() || null) : (curCustom?.trim() || null)
    const setFeedback = kind === "stata" ? setStataFeedback : setRFeedback
    setEngineBusyKey(`${kind}:probe`); setFeedback("")
    try {
      if (kind === "stata") {
        const res = await api.probeBuiltinStata(manualPath || targetPath !== null ? { customStataPath: targetPath } : {}, workspaceId)
        const next = extractBuiltinStata(res, builtinStata)
        if (next) {
          const merged: BuiltinStataMcpView = { ...next, probe: res.probe, ...(manualPath ? { customStataPath: targetPath ?? undefined } : {}) }
          setBuiltinStata(merged)
          setStataPathDraft(manualPath ? (targetPath ?? "") : (merged.customStataPath ?? ""))
        }
        if (manualPath && targetPath && !res.probe.available) setStataFeedback(tr(lang, "该目录未检测到可用的 Stata", "No usable Stata found at this path"))
      } else {
        const res = await api.probeBuiltinR(manualPath || targetPath !== null ? { customRPath: targetPath } : {}, workspaceId)
        const next = extractBuiltinR(res, builtinR)
        if (next) {
          const merged: BuiltinRMcpView = { ...next, probe: res.probe, ...(manualPath ? { customRPath: targetPath ?? undefined } : {}) }
          setBuiltinR(merged)
          setRPathDraft(manualPath ? (targetPath ?? "") : (merged.customRPath ?? ""))
        }
        if (manualPath && targetPath && !res.probe.available) setRFeedback(tr(lang, "该目录未检测到可用的 R", "No usable R found at this path"))
      }
      emitWindowEvent("ks-mcp-changed")
    } catch (e: unknown) {
      setFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setEngineBusyKey(null)
    }
  }

  const updateBuiltin = async (kind: "stata" | "r", key: string, patch: { enabled?: boolean; approvalMode?: McpApprovalMode; customPath?: string | null }) => {
    const cur = kind === "stata" ? builtinStata : builtinR
    if (staticView || readOnly || engineBusyKey || !cur) return
    const setFeedback = kind === "stata" ? setStataFeedback : setRFeedback
    setEngineBusyKey(key); setFeedback("")
    try {
      if (kind === "stata") {
        const body = { ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}), ...(patch.customPath !== undefined ? { customStataPath: patch.customPath } : {}) }
        const res = await api.updateBuiltinStata(body, workspaceId)
        const fallback: BuiltinStataMcpView = { ...builtinStata!, ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}), ...(patch.customPath !== undefined ? { customStataPath: patch.customPath ?? undefined } : {}) }
        const next = extractBuiltinStata(res, fallback)
        if (next) setBuiltinStata(next)
      } else {
        const body = { ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}), ...(patch.customPath !== undefined ? { customRPath: patch.customPath } : {}) }
        const res = await api.updateBuiltinR(body, workspaceId)
        const fallback: BuiltinRMcpView = { ...builtinR!, ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}), ...(patch.customPath !== undefined ? { customRPath: patch.customPath ?? undefined } : {}) }
        const next = extractBuiltinR(res, fallback)
        if (next) setBuiltinR(next)
      }
      emitWindowEvent("ks-mcp-changed")
    } catch (e: unknown) {
      setFeedback(e instanceof Error ? e.message : String(e))
    } finally {
      setEngineBusyKey(null)
    }
  }

  const clearEnginePath = async (kind: "stata" | "r") => {
    if (kind === "stata") { setStataPathDraft(""); if (!builtinStata?.customStataPath) { setStataFeedback(""); return } }
    else { setRPathDraft(""); if (!builtinR?.customRPath) { setRFeedback(""); return } }
    await updateBuiltin(kind, `${kind}:clear-path`, { customPath: null })
  }

  const toggleEngine = (kind: "stata" | "r") => {
    const cur = kind === "stata" ? builtinStata : builtinR
    if (!cur) return
    const next = !cur.enabled
    if (next && !cur.probe.available) return
    const custom = kind === "stata" ? builtinStata?.customStataPath : builtinR?.customRPath
    void updateBuiltin(kind, `${kind}:toggle`, { enabled: next, ...(custom ? { customPath: custom } : {}) })
  }

  const setEngineApproval = (kind: "stata" | "r", approvalMode: McpApprovalMode) => {
    const custom = kind === "stata" ? builtinStata?.customStataPath : builtinR?.customRPath
    void updateBuiltin(kind, `${kind}:approval`, { approvalMode, ...(custom ? { customPath: custom } : {}) })
  }

  if (readOnly && !staticView) {
    return (
      <div className="space-y-4">
        <h2 className="text-lg font-semibold text-ink">{tr(lang, "环境", "Environment")}</h2>
        <p className="rounded-2xl border border-line bg-sunk/40 px-4 py-3 text-xs text-mute">
          演示模式仅供查看，退出后可管理计算环境与外部引擎。
        </p>
      </div>
    )
  }

  const pendingInit = loading && !runtime
  const badgeToneCls = pendingInit
    ? "border-line bg-sunk text-soft"
    : badge.tone === "ok"
      ? "border-ok/30 bg-ok-soft text-ok"
      : badge.tone === "accent"
        ? "border-accent/30 bg-accent-soft text-accent"
        : "border-warn/30 bg-warn-soft text-warn"
  const platformLabel = runtime ? formatPlatformBadge(runtime.platform, runtime.arch) : env ? formatPlatformBadge(env.platform, env.arch) : ""
  const showProgress = Boolean(runtime && (installing || runtime.install.phase === "error"))
  const localCandidates = (runtime?.candidates ?? []).filter((c) => c.source !== "kausal_venv")
  const cacheBytes = typeof runtime?.cacheSizeBytes === "number" ? runtime.cacheSizeBytes : undefined
  const desktop = isTauriDesktop()

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-ink">{tr(lang, "环境", "Environment")}</h2>
        {platformLabel ? <span className="num rounded-full border border-line bg-sunk px-2.5 py-0.5 text-[11.5px] font-medium text-soft">{platformLabel}</span> : null}
      </div>

      {error ? <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3.5 py-2 text-xs text-danger">{error}</p> : null}

      {/* 第 1 层 · 基础 Python 运行时 */}
      <section aria-label="基础 Python 运行时" className="space-y-3 rounded-2xl border border-line bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu size={15} aria-hidden className="text-soft" />
            <h3 className="text-[14px] font-semibold text-ink">基础 Python 运行时</h3>
          </div>
          <button
            type="button"
            disabled={loading || probing || installing}
            onClick={() => void rescanPython()}
            className="inline-flex h-7.5 items-center gap-1.5 rounded-lg border border-line bg-sunk/80 px-2.5 text-xs text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
          >
            <RefreshCw size={12} aria-hidden className={probing ? "animate-spin" : ""} />
            <span>{probing ? "扫描中…" : "重新扫描"}</span>
          </button>
        </div>

        {loading && !runtime ? (
          <p className="text-xs text-mute">正在扫描本机 Python 环境…</p>
        ) : basePython ? (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span aria-hidden className="inline-block size-2 rounded-full bg-ok" />
              <span className="font-medium text-ink">Python {basePython.version ?? "?"}</span>
              <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[11px] text-soft">{SOURCE_LABELS[basePython.source]}</span>
            </div>
            <p className="truncate font-mono text-[11.5px] text-mute" title={basePython.path}>{basePython.path}</p>
          </div>
        ) : (
          <div className="flex items-start gap-2 text-xs text-soft">
            <span aria-hidden className="mt-1 inline-block size-2 shrink-0 rounded-full bg-warn" />
            <span>未检测到本机 Python 3.12+，准备环境时将自动获取独立 Python（不改系统 PATH）</span>
          </div>
        )}

        <div className="border-t border-line/70 pt-2.5">
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-soft transition-colors hover:text-ink"
          >
            {advancedOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <span>高级：使用自定义完整环境</span>
          </button>

          {advancedOpen ? (
            <div className="mt-2.5 space-y-2.5 rounded-xl border border-line bg-sunk/35 p-3">
              <div className="flex flex-wrap items-center gap-2">
                {desktop ? (
                  <button
                    type="button"
                    disabled={installing || selectingPath !== null}
                    onClick={async () => { const picked = await pickNativeFile("选择 Python 解释器"); if (picked) await handleSelectPython(picked) }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-45"
                  >
                    <FolderOpen size={13} aria-hidden /><span>选择解释器</span>
                  </button>
                ) : (
                  <form onSubmit={(e) => { e.preventDefault(); if (customPath.trim()) void handleSelectPython(customPath.trim()) }} className="flex min-w-0 flex-1 items-center gap-1.5">
                    <input
                      aria-label="Python 可执行文件路径"
                      value={customPath}
                      onChange={(e) => setCustomPath(e.target.value)}
                      placeholder="输入本机 python / python.exe 绝对路径"
                      className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-card px-2.5 font-mono text-xs text-ink outline-none focus:border-accent"
                    />
                    <button type="submit" disabled={!customPath.trim() || installing || selectingPath !== null} className="h-8 shrink-0 rounded-lg bg-ink px-3 text-xs font-medium text-bg hover:opacity-90 disabled:opacity-40">
                      应用
                    </button>
                  </form>
                )}
                {runtime?.selectedPython ? (
                  <button type="button" disabled={installing || selectingPath !== null} onClick={() => void handleSelectPython(null)} className="inline-flex h-8 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-xs text-soft hover:bg-hover hover:text-ink disabled:opacity-45">
                    <RotateCcw size={12} aria-hidden /><span>恢复隔离环境</span>
                  </button>
                ) : null}
              </div>

              {localCandidates.length > 0 ? (
                <div className="divide-y divide-line/70 overflow-hidden rounded-lg border border-line bg-card/70">
                  {localCandidates.slice(0, 5).map((c) => {
                    const active = runtime?.activePython === c.path
                    return (
                      <div key={c.path} className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-ink">Python {c.version ?? "?"}</span>
                            <span className="rounded bg-sunk px-1.5 py-0.2 text-[10.5px] text-soft">{SOURCE_LABELS[c.source]}</span>
                          </div>
                          <p className="truncate font-mono text-[11px] text-mute" title={c.path}>{c.path}</p>
                        </div>
                        {active ? (
                          <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">当前使用</span>
                        ) : c.compatible ? (
                          <button type="button" disabled={installing || selectingPath !== null} onClick={() => void handleSelectPython(c.path)} className="shrink-0 rounded-lg border border-line bg-card px-2 py-0.5 text-[11.5px] text-soft hover:bg-hover hover:text-ink disabled:opacity-45">
                            {selectingPath === c.path ? "切换中…" : "使用"}
                          </button>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      {/* 第 2 层 · Kausal 专属隔离计量环境（核心 20 库） */}
      <section aria-label="Kausal 专属隔离计量环境" className="space-y-3 rounded-2xl border border-line bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Layers size={15} aria-hidden className="shrink-0 text-soft" />
            <h3 className="text-[14px] font-semibold text-ink">Kausal 专属隔离计量环境</h3>
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeToneCls}`}>{pendingInit ? "检测中…" : badge.label}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {!pendingInit && !isolatedVenv?.ready && !installing ? (
              <button type="button" disabled={loading || !runtime} onClick={() => void handleStartInstall(false)} className="inline-flex h-7.5 items-center gap-1 rounded-lg bg-accent px-2.5 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45">
                <Download size={12} aria-hidden /><span>一键准备隔离环境</span>
              </button>
            ) : null}
            {isolatedVenv?.exists && !installing ? (
              <button type="button" onClick={() => void handleStartInstall(true)} className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-line bg-sunk/80 px-2.5 text-xs text-soft hover:bg-hover hover:text-ink">
                <Wrench size={12} aria-hidden /><span>修复重建</span>
              </button>
            ) : null}
            {customOverride && runtime?.selectedPython && !installing ? (
              <button type="button" disabled={selectingPath !== null} onClick={() => void handleSelectPython(null)} className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-line bg-sunk/80 px-2.5 text-xs text-soft hover:bg-hover hover:text-ink disabled:opacity-45">
                <RotateCcw size={12} aria-hidden /><span>恢复隔离环境</span>
              </button>
            ) : null}
            <button type="button" disabled={cacheBusy || installing || !runtime} onClick={() => void handleClearCache()} className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-line bg-sunk/80 px-2.5 text-xs text-soft hover:bg-hover hover:text-ink disabled:opacity-45">
              <Trash2 size={12} aria-hidden />
              <span>{cacheBusy ? "清理中…" : cacheBytes !== undefined && cacheBytes > 0 ? `清理下载缓存（${formatBytes(cacheBytes)}）` : "清理下载缓存"}</span>
            </button>
          </div>
        </div>

        {(isolatedVenv?.path || runtime?.isolatedVenvPath) ? (
          <p className="truncate font-mono text-[11.5px] text-mute" title={isolatedVenv?.path ?? runtime?.isolatedVenvPath}>
            {isolatedVenv?.path ?? runtime?.isolatedVenvPath}
          </p>
        ) : null}

        {cacheNotice ? <p role="status" className="text-xs text-soft">{cacheNotice}</p> : null}
        {showProgress && runtime ? <InstallProgressBar progress={runtime.install} onCancel={installing ? () => void handleCancelInstall() : undefined} /> : null}

        {pendingInit ? (
          <p className="rounded-xl border border-line bg-sunk/35 px-3 py-2.5 text-xs text-mute">正在读取隔离环境与核心库状态…</p>
        ) : (
          <div className="space-y-2.5 rounded-xl border border-line bg-sunk/35 p-3">
            {CORE_PACKAGE_GROUPS.map((group) => {
              const items = groupedCore[group.id]
              if (!items.length) return null
              return (
                <div key={group.id} className="space-y-1.5">
                  <p className="text-xs font-medium text-soft">{group.label}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {items.map((pkg) => {
                      const ver = pkg.installedVersion || pkg.lockedVersion
                      const statusLabel = pkg.state === "installed" ? "已安装" : pkg.state === "incompatible" ? `版本过低，需 ${pkg.minRequired}+` : "缺失"
                      return (
                        <span
                          key={pkg.name}
                          title={`${pkg.name}${ver ? ` v${ver}` : ""} · ${statusLabel}`}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 font-mono text-[11.5px] ${pkg.state === "installed" ? "border-line bg-card text-ink" : "border-warn/35 bg-warn-soft/50 text-warn"}`}
                        >
                          <span aria-hidden className={`inline-block size-1.5 rounded-full ${pkg.state === "installed" ? "bg-ok" : "bg-warn"}`} />
                          <span>{pkg.name}</span>
                          {pkg.state === "missing" ? <span className="font-sans text-[10.5px]">缺失</span> : ver ? <span className={pkg.state === "installed" ? "text-mute" : ""}>v{ver}</span> : null}
                        </span>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 第 3 层 · 当前项目扩展包 */}
      <section aria-label="当前项目扩展包" className="space-y-2.5 rounded-2xl border border-line bg-card p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Package size={15} aria-hidden className="text-soft" />
            <h3 className="text-[14px] font-semibold text-ink">当前项目扩展包</h3>
          </div>
          {env?.workspacePydeps.length ? <span className="num text-xs text-mute">{env.workspacePydeps.length} 项</span> : null}
        </div>
        {!workspaceId && !env?.workspaceId ? (
          <p className="text-xs text-mute">当前未打开项目</p>
        ) : env?.workspacePydeps.length ? (
          <div className="flex flex-wrap gap-1.5">
            {env.workspacePydeps.map((dep) => (
              <span key={dep.name} className="inline-flex items-center gap-1 rounded-lg border border-line bg-sunk px-2 py-0.5 font-mono text-[11.5px] text-ink">
                <span>{dep.name}</span><span className="text-mute">v{dep.version}</span>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-mute">未安装额外扩展包</p>
        )}
      </section>

      {/* 第 4 层 · 外部实证引擎（Stata / R） */}
      <section aria-label="外部实证引擎" className="space-y-2.5">
        <div className="flex items-center gap-2 px-0.5">
          <Terminal size={15} aria-hidden className="text-soft" />
          <h3 className="text-[14px] font-semibold text-ink">外部实证引擎（Stata / R）</h3>
        </div>
        {builtinStata || builtinR ? (
          <div className="space-y-2.5">
            {McpBuiltinCards({
              lang, readOnly, busyKey: engineBusyKey,
              builtinStata, stataExpanded, onToggleStataExpand: () => setStataExpanded((v) => !v),
              stataPathOpen, onToggleStataPathOpen: () => setStataPathOpen((v) => { const next = !v; if (next) setStataPathDraft(builtinStata?.customStataPath ?? ""); return next }),
              stataPathDraft, onStataPathDraftChange: setStataPathDraft, stataFeedback,
              onProbeStata: (override) => void probeBuiltin("stata", override),
              onClearStataPath: () => void clearEnginePath("stata"),
              onToggleStataEnabled: () => toggleEngine("stata"),
              onStataApprovalChange: (mode) => setEngineApproval("stata", mode),
              builtinR, rExpanded, onToggleRExpand: () => setRExpanded((v) => !v),
              rPathOpen, onToggleRPathOpen: () => setRPathOpen((v) => { const next = !v; if (next) setRPathDraft(builtinR?.customRPath ?? ""); return next }),
              rPathDraft, onRPathDraftChange: setRPathDraft, rFeedback,
              onProbeR: (override) => void probeBuiltin("r", override),
              onClearRPath: () => void clearEnginePath("r"),
              onToggleREnabled: () => toggleEngine("r"),
              onRApprovalChange: (mode) => setEngineApproval("r", mode),
            })}
          </div>
        ) : (
          <p className="rounded-2xl border border-line bg-card px-4 py-3 text-xs text-mute">
            {loading ? "正在检测 Stata / R 引擎…" : "暂未读取到外部实证引擎状态"}
          </p>
        )}
      </section>

      <NetworkMirrorCard staticView={staticView} />
    </div>
  )
}
