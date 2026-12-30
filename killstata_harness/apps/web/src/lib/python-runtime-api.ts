// Python 计算环境探测、缓存治理、四层状态派生与按需安装接口封装（独立于 api.ts 保持单文件简洁）。
import type {
  PythonCandidateInfo,
  PythonCandidateSource,
  PythonIncompatiblePackage,
  PythonInstallProgress,
  PythonInstallRequest,
  PythonRuntimeStatusView,
  RuntimePackageEntry,
  RuntimePackageGroup,
} from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"

export type PythonBaseInfoView = {
  path: string
  version: string | null
  source: PythonCandidateSource
  label: string
}

export type PythonIsolatedVenvView = {
  exists: boolean
  path: string
  ready: boolean
  version: string | null
  installedCoreCount: number
  requiredCoreCount: number
  missingPackages: string[]
  incompatiblePackages: PythonIncompatiblePackage[]
  installedVersions?: Record<string, string>
}

export type PythonCandidateWithVersions = PythonCandidateInfo & {
  installedVersions?: Record<string, string>
}

/** 向后兼容扩展视图：同时兼容旧版网关与 M1 四层隔离扩展字段。 */
export type PythonRuntimeStatusCompat = PythonRuntimeStatusView & {
  isolationPolicy?: "isolated_venv_first" | "custom_override"
  basePython?: PythonBaseInfoView | null
  isolatedVenv?: PythonIsolatedVenvView
  cacheSizeBytes?: number
}

export type PythonClearCacheResponse = {
  ok: true
  freedBytes: number
  cacheSizeBytes: number
}

export type IsolatedEnvBadge = { label: string; tone: "ok" | "warn" | "accent" }

export type CorePkgStatus = {
  name: string
  lockedVersion: string
  installedVersion?: string
  state: "installed" | "missing" | "incompatible"
  minRequired?: string
}

export const CORE_PACKAGE_GROUPS: readonly { id: RuntimePackageGroup; label: string }[] = [
  { id: "econometrics", label: "面板与因果推断" },
  { id: "data", label: "高性能数据底座" },
  { id: "document", label: "文档与表图引擎" },
]

export const FALLBACK_CORE_PACKAGES: readonly RuntimePackageEntry[] = [
  { name: "pyfixest", version: "", group: "econometrics" },
  { name: "linearmodels", version: "", group: "econometrics" },
  { name: "statsmodels", version: "", group: "econometrics" },
  { name: "rdrobust", version: "", group: "econometrics" },
  { name: "scipy", version: "", group: "econometrics" },
  { name: "scikit-learn", version: "", group: "econometrics" },
  { name: "statspai", version: "", group: "econometrics" },
  { name: "duckdb", version: "", group: "data" },
  { name: "pyreadstat", version: "", group: "data" },
  { name: "pyarrow", version: "", group: "data" },
  { name: "pandas", version: "", group: "data" },
  { name: "numpy", version: "", group: "data" },
  { name: "matplotlib", version: "", group: "document" },
  { name: "openpyxl", version: "", group: "document" },
  { name: "xlrd", version: "", group: "document" },
  { name: "python-docx", version: "", group: "document" },
  { name: "pypdf", version: "", group: "document" },
  { name: "pydantic", version: "", group: "document" },
  { name: "charset-normalizer", version: "", group: "document" },
  { name: "stata-code", version: "", group: "document" },
]

export function getCandidateInstalledVersions(
  candidate: PythonCandidateInfo | null | undefined,
): Record<string, string> | undefined {
  if (!candidate) return undefined
  const raw = (candidate as PythonCandidateWithVersions).installedVersions
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : undefined
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB"
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function resolveBasePython(status: PythonRuntimeStatusCompat | null): PythonBaseInfoView | null {
  if (!status) return null
  if (status.basePython !== undefined) return status.basePython
  const c = status.candidates.find((x) => x.compatible && x.source !== "kausal_venv" && x.status !== "unusable")
  return c ? { path: c.path, version: c.version, source: c.source, label: c.label } : null
}

export function resolveIsolatedVenv(status: PythonRuntimeStatusCompat | null): PythonIsolatedVenvView | null {
  if (!status) return null
  if (status.isolatedVenv) return status.isolatedVenv
  const cand = status.candidates.find((c) => c.source === "kausal_venv")
  if (cand) {
    return {
      exists: cand.status !== "unusable",
      path: cand.path,
      ready: cand.status === "ready",
      version: cand.version,
      installedCoreCount: cand.installedCoreCount,
      requiredCoreCount: cand.requiredCoreCount,
      missingPackages: cand.missingPackages,
      incompatiblePackages: cand.incompatiblePackages,
      installedVersions: getCandidateInstalledVersions(cand),
    }
  }
  const isolatedActive = status.mode === "isolated_venv"
  return {
    exists: isolatedActive,
    path: status.isolatedVenvPath,
    ready: isolatedActive && status.ready,
    version: isolatedActive ? status.activeVersion : null,
    installedCoreCount: isolatedActive && status.ready ? status.requiredCoreCount : 0,
    requiredCoreCount: status.requiredCoreCount,
    missingPackages: isolatedActive && status.ready ? [] : status.missingPackages,
    incompatiblePackages: isolatedActive ? status.incompatiblePackages : [],
  }
}

export function isCustomOverrideActive(status: PythonRuntimeStatusCompat | null): boolean {
  if (!status) return false
  return (
    status.isolationPolicy === "custom_override" ||
    status.mode === "env_override" ||
    Boolean(status.selectedPython)
  )
}

export function resolveIsolatedEnvBadge(
  status: PythonRuntimeStatusCompat | null,
  venv: PythonIsolatedVenvView | null,
): IsolatedEnvBadge {
  if (!status || !venv) return { label: "未安装", tone: "warn" }
  if (isCustomOverrideActive(status)) return { label: "自定义覆盖", tone: "accent" }
  if (venv.ready) return { label: "隔离就绪", tone: "ok" }
  if (!venv.exists) return { label: "未安装", tone: "warn" }
  const missingCount = venv.missingPackages.length + venv.incompatiblePackages.length
  return missingCount > 0 ? { label: `缺 ${missingCount} 项`, tone: "warn" } : { label: "未安装", tone: "warn" }
}

export function resolveCorePackageStates(
  packages: readonly RuntimePackageEntry[],
  status: PythonRuntimeStatusCompat | null,
  venv: PythonIsolatedVenvView | null,
): Record<RuntimePackageGroup, CorePkgStatus[]> {
  const list = packages.length > 0 ? packages : FALLBACK_CORE_PACKAGES
  const custom = isCustomOverrideActive(status)
  const activeCand = custom ? status?.candidates.find((c) => c.path === status.activePython) : undefined
  const versions = (custom ? getCandidateInstalledVersions(activeCand) : venv?.installedVersions) ?? undefined
  const missingSource = custom ? (status?.missingPackages ?? []) : (venv?.missingPackages ?? status?.missingPackages ?? [])
  const incompatSource: PythonIncompatiblePackage[] = custom
    ? (status?.incompatiblePackages ?? [])
    : (venv?.incompatiblePackages ?? status?.incompatiblePackages ?? [])
  const missingSet = new Set(missingSource.map((s) => s.toLowerCase()))
  const incompatMap = new Map(incompatSource.map((p) => [p.name.toLowerCase(), p]))
  const envExists = custom ? Boolean(status?.activePython) : Boolean(venv?.exists)
  const envReady = custom ? Boolean(status?.ready) : Boolean(venv?.ready)

  const grouped: Record<RuntimePackageGroup, CorePkgStatus[]> = {
    econometrics: [],
    data: [],
    document: [],
  }
  for (const pkg of list) {
    const low = pkg.name.toLowerCase()
    const installedVersion = versions?.[pkg.name] ?? versions?.[low]
    const incompat = incompatMap.get(low)
    let state: CorePkgStatus["state"] = "installed"
    if (incompat) state = "incompatible"
    else if (missingSet.has(low)) state = "missing"
    else if (!envReady && !installedVersion && (!envExists || versions !== undefined)) state = "missing"
    grouped[pkg.group]?.push({
      name: pkg.name,
      lockedVersion: pkg.version,
      installedVersion: incompat?.installed ?? installedVersion,
      state,
      minRequired: incompat?.minRequired,
    })
  }
  return grouped
}

async function jsonReq<T>(path: string, init?: RequestInit): Promise<T> {
  if (isDemoReadOnly()) {
    throw new Error("演示模式仅支持查看，退出后可管理计算环境。")
  }
  const r = await fetch(path, {
    ...init,
    headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined,
  })
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string } | null
    throw new Error(j?.error ?? `请求失败（${r.status}）`)
  }
  return r.json() as Promise<T>
}

export const pythonRuntimeApi = {
  status: (refresh = false, signal?: AbortSignal) =>
    jsonReq<PythonRuntimeStatusCompat>(`/api/runtime/python/status${refresh ? "?refresh=1" : ""}`, { signal }),

  probe: (signal?: AbortSignal) =>
    jsonReq<PythonRuntimeStatusCompat>("/api/runtime/python/probe", { method: "POST", body: "{}", signal }),

  select: (pythonPath: string | null) =>
    jsonReq<PythonRuntimeStatusCompat>("/api/runtime/python/select", {
      method: "POST",
      body: JSON.stringify({ pythonPath }),
    }),

  startInstall: (body: PythonInstallRequest = {}) =>
    jsonReq<PythonInstallProgress>("/api/runtime/python/install", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  cancelInstall: () =>
    jsonReq<PythonInstallProgress>("/api/runtime/python/install/cancel", {
      method: "POST",
      body: "{}",
    }),

  clearCache: () =>
    jsonReq<PythonClearCacheResponse>("/api/runtime/python/clear-cache", {
      method: "POST",
      body: "{}",
    }),

  subscribeInstall: (onProgress: (p: PythonInstallProgress) => void, onError?: () => void): (() => void) => {
    if (typeof EventSource === "undefined" || isDemoReadOnly()) return () => {}
    const es = new EventSource("/api/runtime/python/install/events")
    es.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(ev.data) as PythonInstallProgress
        if (parsed && typeof parsed.phase === "string") onProgress(parsed)
      } catch {
        // 忽略无效事件帧
      }
    }
    es.onerror = () => {
      onError?.()
    }
    return () => {
      es.close()
    }
  },
}
