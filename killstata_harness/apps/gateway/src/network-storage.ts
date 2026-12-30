// 网络代理 / PyPI 镜像配置、5 类磁盘占用治理与全局脱敏诊断包导出。
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, type Stats } from "node:fs"
import path from "node:path"
import type {
  DesktopDiagnosticsBundle, NetworkConfigPatch, NetworkConfigView, ProxyMode, PypiMirrorPreset,
  StorageBreakdownView, StorageCleanResponse, StorageCleanTarget,
} from "../../../packages/contract/src"
import { dataDir, runtimeDir } from "./env"
import { atomicWriteFileSync, makeWritableBeforeRemove, safeUnlinkSync } from "./lib/file-safety"
import { clearPythonRuntimeCache, isPythonRuntimeInstalling, probePythonRuntime, PythonRuntimeError } from "./python-runtime"
import { closeSharedReadonlyPythonPool } from "./readonly-python-pool"
import { redact } from "./redact"
import { BoundedJsonError, fail, readBoundedJson, VERSION } from "./routes/context"
import { listWorkspaces } from "./workspaces"

export const TUNA_PYPI_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"
export const ALIYUN_PYPI_INDEX = "https://mirrors.aliyun.com/pypi/simple"
export const OFFICIAL_PYPI_INDEX = "https://pypi.org/simple"
export const NPMMIRROR_PYTHON_INSTALL = "https://registry.npmmirror.com/-/binary/python-build-standalone"

const NETWORK_CONFIG_FILE = "network-config.json"
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const
const PROXY_MODES = new Set<ProxyMode>(["system", "custom", "direct"])
const PYPI_MIRRORS = new Set<PypiMirrorPreset>(["auto", "tuna", "aliyun", "pypi", "custom"])
const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"])
const CLEAN_TARGETS = new Set<StorageCleanTarget>(["download_cache", "workspace_cache", "trash"])
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const
const MAX_URL_LEN = 512, MAX_NO_PROXY_LEN = 2048, MAX_CONFIG_BYTES = 32_768
const MAX_STORAGE_DEPTH = 32, MAX_STORAGE_ENTRIES = 100_000

type StoredNetworkConfig = {
  schema: "killstata_network_config"; version: 1; proxyMode: ProxyMode
  httpProxy: string | null; noProxy: string; pypiMirror: PypiMirrorPreset; customPypiIndexUrl: string | null
}

export class NetworkStorageError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = "NetworkStorageError" }
}

const DEFAULT_CONFIG: StoredNetworkConfig = {
  schema: "killstata_network_config", version: 1, proxyMode: "system",
  httpProxy: null, noProxy: LOOPBACK_NO_PROXY.join(","), pypiMirror: "auto", customPypiIndexUrl: null,
}

const noStoreJson = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } })
const normFsKey = (p: string) => process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p
const safeLstat = (p: string): Stats | null => { try { return lstatSync(p) } catch { return null } }
const safeReaddir = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }
function isInsideDir(baseReal: string, targetReal: string): boolean {
  const b = normFsKey(baseReal), t = normFsKey(targetReal)
  return t === b || t.startsWith(b + path.sep)
}

export function normalizeNoProxy(...values: Array<string | null | undefined>): string {
  const out: string[] = [...LOOPBACK_NO_PROXY]
  const seen = new Set<string>(LOOPBACK_NO_PROXY.map((x) => x.toLowerCase()))
  for (const val of values) {
    if (typeof val !== "string" || !val.trim()) continue
    for (const part of val.split(",")) {
      const item = part.trim(), key = item.toLowerCase()
      if (item && !seen.has(key)) { seen.add(key); out.push(item) }
    }
  }
  return out.join(",")
}

function validateNoProxyInput(raw: unknown): string {
  if (raw === null || raw === "") return LOOPBACK_NO_PROXY.join(",")
  if (typeof raw !== "string") throw new NetworkStorageError(400, "NO_PROXY 必须是字符串")
  if (raw.length > MAX_NO_PROXY_LEN || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new NetworkStorageError(400, "NO_PROXY 长度超限或包含非法控制字符")
  }
  return normalizeNoProxy(raw)
}

function parseValidatedUrl(raw: unknown, label: string, schemeRe: RegExp, check: (u: URL) => boolean, hint: string): string | null {
  if (raw === null) return null
  if (typeof raw !== "string") throw new NetworkStorageError(400, `${label}必须是字符串或 null`)
  const clean = raw.trim()
  if (!clean) return null
  if (clean.length > MAX_URL_LEN || /[\x00-\x1f\x7f\s]/.test(clean)) {
    throw new NetworkStorageError(400, `${label}长度不能超过 512 字符，且不能包含空白或控制字符`)
  }
  if (!schemeRe.test(clean)) throw new NetworkStorageError(400, `${label}${hint}`)
  let parsed: URL
  try { parsed = new URL(clean) } catch { throw new NetworkStorageError(400, `${label}格式无效`) }
  if (!parsed.hostname || !check(parsed)) throw new NetworkStorageError(400, `${label}${hint}`)
  return clean
}

const validateProxyUrl = (raw: unknown) => parseValidatedUrl(
  raw, "代理地址", /^(?:https?|socks5h?):\/\//i,
  (u) => ALLOWED_PROXY_PROTOCOLS.has(u.protocol),
  "仅支持 http://、https://、socks5:// 或 socks5h:// 协议",
)

const validateCustomPypiUrl = (raw: unknown) => parseValidatedUrl(
  raw, "自定义 PyPI 镜像地址", /^https?:\/\//i,
  (u) => u.protocol === "https:" || (u.protocol === "http:" && u.hostname === "127.0.0.1"),
  "仅支持 https://（本机回环测试允许 http://127.0.0.1）",
)

const SENSITIVE_QUERY_KEY_RE = /(?:token|key|pass|secret|auth)/i

export function maskUrlAuth(raw: string | null, stripQuery = false): { masked: string | null; hasAuth: boolean } {
  if (!raw) return { masked: null, hasAuth: false }
  try {
    const u = new URL(raw)
    const hasUserInfo = Boolean(u.username || u.password)
    let hasSensitiveQuery = false
    let searchOut = ""
    if (!stripQuery && u.search) {
      const parts: string[] = []
      for (const [k, v] of u.searchParams.entries()) {
        if (SENSITIVE_QUERY_KEY_RE.test(k) && v.length > 0) {
          hasSensitiveQuery = true
          parts.push(`${encodeURIComponent(k)}=***`)
        } else {
          parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        }
      }
      searchOut = parts.length ? `?${parts.join("&")}` : ""
    }
    const hasAuth = hasUserInfo || hasSensitiveQuery
    if (!hasAuth && !stripQuery) return { masked: raw, hasAuth: false }
    const pathname = u.pathname === "/" && !raw.endsWith("/") ? "" : u.pathname
    return { masked: `${u.protocol}//${hasUserInfo ? "***@" : ""}${u.host}${pathname}${stripQuery ? "" : `${searchOut}${u.hash}`}`, hasAuth }
  } catch { return { masked: null, hasAuth: false } }
}

export function effectivePypiUrlsFor(pypiMirror: PypiMirrorPreset, customPypiIndexUrl: string | null): string[] {
  if (pypiMirror === "tuna") return [TUNA_PYPI_INDEX]
  if (pypiMirror === "aliyun") return [ALIYUN_PYPI_INDEX]
  if (pypiMirror === "pypi") return [OFFICIAL_PYPI_INDEX]
  if (pypiMirror === "custom") return customPypiIndexUrl ? [customPypiIndexUrl] : [OFFICIAL_PYPI_INDEX]
  return [TUNA_PYPI_INDEX, OFFICIAL_PYPI_INDEX]
}

const networkConfigPath = () => path.join(dataDir(), NETWORK_CONFIG_FILE)

function readStoredNetworkConfig(): StoredNetworkConfig {
  const file = networkConfigPath()
  try {
    if (!existsSync(file)) return { ...DEFAULT_CONFIG }
    const st = safeLstat(file)
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) return { ...DEFAULT_CONFIG }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredNetworkConfig>
    if (!raw || typeof raw !== "object" || raw.schema !== "killstata_network_config" || raw.version !== 1) return { ...DEFAULT_CONFIG }
    const proxyMode: ProxyMode = typeof raw.proxyMode === "string" && PROXY_MODES.has(raw.proxyMode as ProxyMode) ? (raw.proxyMode as ProxyMode) : "system"
    const pypiMirror: PypiMirrorPreset = typeof raw.pypiMirror === "string" && PYPI_MIRRORS.has(raw.pypiMirror as PypiMirrorPreset) ? (raw.pypiMirror as PypiMirrorPreset) : "auto"
    let httpProxy: string | null = null
    try { httpProxy = raw.httpProxy ? validateProxyUrl(raw.httpProxy) : null } catch {}
    let customPypiIndexUrl: string | null = null
    try { customPypiIndexUrl = raw.customPypiIndexUrl ? validateCustomPypiUrl(raw.customPypiIndexUrl) : null } catch {}
    const noProxy = typeof raw.noProxy === "string" && !/[\x00-\x1f\x7f]/.test(raw.noProxy) ? normalizeNoProxy(raw.noProxy) : LOOPBACK_NO_PROXY.join(",")
    return { schema: "killstata_network_config", version: 1, proxyMode, httpProxy, noProxy, pypiMirror, customPypiIndexUrl }
  } catch { return { ...DEFAULT_CONFIG } }
}

function toNetworkConfigView(cfg: StoredNetworkConfig): NetworkConfigView {
  const { masked, hasAuth } = maskUrlAuth(cfg.httpProxy)
  const maskedCustom = maskUrlAuth(cfg.customPypiIndexUrl).masked
  return {
    schema: "killstata_network_config", version: 1, proxyMode: cfg.proxyMode,
    httpProxy: masked, hasProxyAuth: hasAuth, noProxy: normalizeNoProxy(cfg.noProxy),
    pypiMirror: cfg.pypiMirror, customPypiIndexUrl: maskedCustom,
    effectivePypiUrls: effectivePypiUrlsFor(cfg.pypiMirror, maskedCustom),
  }
}

export const getNetworkConfigView = (): NetworkConfigView => toNetworkConfigView(readStoredNetworkConfig())

function resolvePatchedUrl(raw: unknown, prev: string | null, validator: (v: unknown) => string | null): string | null {
  if (raw === null) return null
  if (typeof raw !== "string") return validator(raw)
  const incoming = raw.trim()
  if (!incoming) return null
  const prevMasked = maskUrlAuth(prev)
  if (prevMasked.hasAuth && prevMasked.masked && (incoming === prevMasked.masked || incoming.replace(/\/+$/, "") === prevMasked.masked.replace(/\/+$/, ""))) {
    return prev
  }
  const validated = validator(incoming)
  if (validated) {
    const u = new URL(validated)
    let decodedUser = u.username
    try { decodedUser = decodeURIComponent(u.username) } catch {}
    const hasPlaceholderUser = u.username === "***" || decodedUser === "***"
    const hasPlaceholderQuery = [...u.searchParams.entries()].some(([k, v]) => SENSITIVE_QUERY_KEY_RE.test(k) && v === "***")
    if (hasPlaceholderUser || hasPlaceholderQuery) {
      throw new NetworkStorageError(400, "修改地址时请重新输入完整认证信息或移除 *** 脱敏占位符")
    }
  }
  return validated
}

export function saveNetworkConfig(rawPatch: unknown): NetworkConfigView {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) throw new NetworkStorageError(400, "网络配置请求必须是 JSON 对象")
  const patch = rawPatch as Record<string, unknown> & NetworkConfigPatch
  const prev = readStoredNetworkConfig()
  let proxyMode = prev.proxyMode
  if (Object.hasOwn(patch, "proxyMode") && patch.proxyMode !== undefined) {
    if (typeof patch.proxyMode !== "string" || !PROXY_MODES.has(patch.proxyMode as ProxyMode)) throw new NetworkStorageError(400, "proxyMode 必须是 system、custom 或 direct")
    proxyMode = patch.proxyMode as ProxyMode
  }
  const httpProxy = Object.hasOwn(patch, "httpProxy") && patch.httpProxy !== undefined
    ? resolvePatchedUrl(patch.httpProxy, prev.httpProxy, validateProxyUrl) : prev.httpProxy
  const noProxy = Object.hasOwn(patch, "noProxy") && patch.noProxy !== undefined
    ? validateNoProxyInput(patch.noProxy) : normalizeNoProxy(prev.noProxy)
  let pypiMirror = prev.pypiMirror
  if (Object.hasOwn(patch, "pypiMirror") && patch.pypiMirror !== undefined) {
    if (typeof patch.pypiMirror !== "string" || !PYPI_MIRRORS.has(patch.pypiMirror as PypiMirrorPreset)) throw new NetworkStorageError(400, "pypiMirror 必须是 auto、tuna、aliyun、pypi 或 custom")
    pypiMirror = patch.pypiMirror as PypiMirrorPreset
  }
  const customPypiIndexUrl = Object.hasOwn(patch, "customPypiIndexUrl") && patch.customPypiIndexUrl !== undefined
    ? resolvePatchedUrl(patch.customPypiIndexUrl, prev.customPypiIndexUrl, validateCustomPypiUrl) : prev.customPypiIndexUrl

  if (proxyMode === "custom" && !httpProxy) throw new NetworkStorageError(400, "自定义代理模式必须填写有效的代理地址")
  if (pypiMirror === "custom" && !customPypiIndexUrl) throw new NetworkStorageError(400, "自定义 PyPI 镜像模式必须填写有效的镜像地址")

  const next: StoredNetworkConfig = { schema: "killstata_network_config", version: 1, proxyMode, httpProxy, noProxy, pypiMirror, customPypiIndexUrl }
  atomicWriteFileSync(networkConfigPath(), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 })
  return toNetworkConfigView(next)
}

export function resolveUvNetworkPlan(baseEnv: NodeJS.ProcessEnv): {
  env: NodeJS.ProcessEnv; indexUrls: string[]; pythonInstallMirror: string | null
} {
  const cfg = readStoredNetworkConfig()
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  let mergedNoProxy: string
  if (cfg.proxyMode === "direct") {
    for (const k of PROXY_ENV_KEYS) delete env[k]
    mergedNoProxy = normalizeNoProxy(cfg.noProxy)
  } else if (cfg.proxyMode === "custom" && cfg.httpProxy) {
    for (const k of PROXY_ENV_KEYS) env[k] = cfg.httpProxy
    mergedNoProxy = normalizeNoProxy(cfg.noProxy)
  } else {
    mergedNoProxy = normalizeNoProxy(baseEnv.NO_PROXY, baseEnv.no_proxy, cfg.noProxy)
  }
  env.NO_PROXY = mergedNoProxy
  env.no_proxy = mergedNoProxy
  return {
    env,
    indexUrls: effectivePypiUrlsFor(cfg.pypiMirror, cfg.customPypiIndexUrl),
    pythonInstallMirror: cfg.pypiMirror === "auto" || cfg.pypiMirror === "tuna" || cfg.pypiMirror === "aliyun" ? NPMMIRROR_PYTHON_INSTALL : null,
  }
}

function measureTreeBytes(rootDir: string, budget = { seen: 0 }): number {
  const rootSt = safeLstat(rootDir)
  if (!rootSt || rootSt.isSymbolicLink()) return 0
  if (rootSt.isFile()) return rootSt.size
  if (!rootSt.isDirectory()) return 0
  let total = 0
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0 && budget.seen < MAX_STORAGE_ENTRIES) {
    const { dir, depth } = stack.pop()!
    if (depth > MAX_STORAGE_DEPTH) continue
    for (const name of safeReaddir(dir)) {
      if (++budget.seen > MAX_STORAGE_ENTRIES) break
      const full = path.join(dir, name), st = safeLstat(full)
      if (!st || st.isSymbolicLink()) continue
      if (st.isFile()) total += st.size
      else if (st.isDirectory()) stack.push({ dir: full, depth: depth + 1 })
    }
  }
  return total
}

function cleanNonSymlinkTree(dir: string, removeSelf: boolean, depth = 0, budget = { seen: 0 }): void {
  if (depth > MAX_STORAGE_DEPTH || budget.seen >= MAX_STORAGE_ENTRIES) return
  for (const name of safeReaddir(dir)) {
    if (++budget.seen > MAX_STORAGE_ENTRIES) break
    const full = path.join(dir, name), st = safeLstat(full)
    if (!st || st.isSymbolicLink()) continue
    if (st.isDirectory()) cleanNonSymlinkTree(full, true, depth + 1, budget)
    else if (st.isFile()) try { safeUnlinkSync(full) } catch {}
  }
  if (removeSelf) try { makeWritableBeforeRemove(dir); rmdirSync(dir) } catch {}
}

export function measureStorageBreakdown(): StorageBreakdownView {
  const dtDir = dataDir(), rtDir = runtimeDir()
  const pythonVenvBytes = measureTreeBytes(path.join(rtDir, "venv")) + measureTreeBytes(path.join(rtDir, "python"))
  const downloadCacheBytes = measureTreeBytes(path.join(rtDir, "cache"))
  let workspaceCacheBytes = 0, workspacesDataBytes = 0
  const wsRoot = path.join(dtDir, "workspaces"), wsRootSt = safeLstat(wsRoot)
  if (wsRootSt && !wsRootSt.isSymbolicLink() && wsRootSt.isDirectory()) {
    const cacheBudget = { seen: 0 }, dataBudget = { seen: 0 }
    for (const wsName of safeReaddir(wsRoot)) {
      const wsDir = path.join(wsRoot, wsName), wsSt = safeLstat(wsDir)
      if (!wsSt || wsSt.isSymbolicLink()) continue
      if (wsSt.isFile()) { workspacesDataBytes += wsSt.size; continue }
      if (!wsSt.isDirectory()) continue
      for (const sub of safeReaddir(wsDir)) {
        const subFull = path.join(wsDir, sub), subSt = safeLstat(subFull)
        if (!subSt || subSt.isSymbolicLink()) continue
        if (sub === "cache" || sub === "repro") workspaceCacheBytes += measureTreeBytes(subFull, cacheBudget)
        else workspacesDataBytes += measureTreeBytes(subFull, dataBudget)
      }
    }
  }
  const trashBytes = measureTreeBytes(path.join(dtDir, "trash"))
  const reclaimableBytes = downloadCacheBytes + workspaceCacheBytes + trashBytes
  const totalBytes = pythonVenvBytes + downloadCacheBytes + workspaceCacheBytes + workspacesDataBytes + trashBytes
  return {
    schema: "killstata_storage_breakdown", version: 1, dataDir: dtDir, runtimeDir: rtDir,
    totalBytes, reclaimableBytes, pythonVenvBytes, downloadCacheBytes, workspaceCacheBytes, workspacesDataBytes, trashBytes,
    measuredAt: Date.now(),
  }
}

function cleanWorkspaceCaches(): void {
  const wsRoot = path.join(dataDir(), "workspaces"), wsRootSt = safeLstat(wsRoot)
  if (!wsRootSt) return
  if (wsRootSt.isSymbolicLink()) throw new NetworkStorageError(400, "工作区根目录为符号链接，已拒绝清理")
  if (!wsRootSt.isDirectory()) return
  const wsRootReal = realpathSync(wsRoot), budget = { seen: 0 }
  for (const wsName of safeReaddir(wsRoot)) {
    const wsDir = path.join(wsRoot, wsName), wsSt = safeLstat(wsDir)
    if (!wsSt || wsSt.isSymbolicLink() || !wsSt.isDirectory()) continue
    for (const sub of ["cache", "repro"] as const) {
      const target = path.join(wsDir, sub), subSt = safeLstat(target)
      if (!subSt || subSt.isSymbolicLink() || !subSt.isDirectory()) continue
      try { if (!isInsideDir(wsRootReal, realpathSync(target))) continue } catch { continue }
      cleanNonSymlinkTree(target, false, 0, budget)
    }
  }
}

function cleanTrashDir(): void {
  const dtDir = dataDir(), trashDir = path.join(dtDir, "trash"), st = safeLstat(trashDir)
  if (!st) return
  if (st.isSymbolicLink()) throw new NetworkStorageError(400, "回收站目录为符号链接，已拒绝清理")
  if (!st.isDirectory()) return
  try {
    if (!isInsideDir(realpathSync(dtDir), realpathSync(trashDir))) throw new NetworkStorageError(400, "回收站真实路径越界，已拒绝清理")
  } catch (e) { if (e instanceof NetworkStorageError) throw e; return }
  cleanNonSymlinkTree(trashDir, false)
}

function preflightCleanTarget(target: StorageCleanTarget): void {
  if (target === "download_cache") {
    const cacheDir = path.join(runtimeDir(), "cache")
    const st = safeLstat(cacheDir)
    if (st?.isSymbolicLink()) throw new NetworkStorageError(400, "下载缓存目录为符号链接，已拒绝清理")
    return
  }
  if (target === "workspace_cache") {
    const wsRoot = path.join(dataDir(), "workspaces")
    const st = safeLstat(wsRoot)
    if (st?.isSymbolicLink()) throw new NetworkStorageError(400, "工作区根目录为符号链接，已拒绝清理")
    return
  }
  const dtDir = dataDir(), trashDir = path.join(dtDir, "trash"), st = safeLstat(trashDir)
  if (!st) return
  if (st.isSymbolicLink()) throw new NetworkStorageError(400, "回收站目录为符号链接，已拒绝清理")
  if (!st.isDirectory()) return
  if (!isInsideDir(realpathSync(dtDir), realpathSync(trashDir))) throw new NetworkStorageError(400, "回收站真实路径越界，已拒绝清理")
}

export function cleanStorageTargets(
  rawTargets: unknown,
  opts?: { isPythonInstalling?: () => boolean; hasActiveTurns?: () => boolean },
): StorageCleanResponse {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0 || rawTargets.length > 16) {
    throw new NetworkStorageError(400, "targets 必须是非空数组，仅允许 download_cache、workspace_cache、trash")
  }
  const cleanedTargets: StorageCleanTarget[] = []
  for (const item of rawTargets) {
    if (typeof item !== "string" || !CLEAN_TARGETS.has(item as StorageCleanTarget)) {
      throw new NetworkStorageError(400, "清理目标包含非法项，仅允许 download_cache、workspace_cache、trash")
    }
    const target = item as StorageCleanTarget
    if (!cleanedTargets.includes(target)) cleanedTargets.push(target)
  }
  if (cleanedTargets.includes("download_cache") && (opts?.isPythonInstalling?.() ?? isPythonRuntimeInstalling())) {
    throw new NetworkStorageError(409, "正在准备计算环境，暂不允许清理下载缓存")
  }
  if (cleanedTargets.includes("workspace_cache") && opts?.hasActiveTurns?.()) {
    throw new NetworkStorageError(409, "当前有正在运行的研究回合或复算任务，暂不允许清理运行临时缓存")
  }
  for (const target of cleanedTargets) preflightCleanTarget(target)
  const before = measureStorageBreakdown()
  for (const target of cleanedTargets) {
    if (target === "download_cache") {
      try { clearPythonRuntimeCache() }
      catch (e) { if (e instanceof PythonRuntimeError) throw new NetworkStorageError(e.status, e.message); throw e }
    } else if (target === "workspace_cache") {
      closeSharedReadonlyPythonPool()
      cleanWorkspaceCaches()
    } else if (target === "trash") cleanTrashDir()
  }
  const after = measureStorageBreakdown()
  const freedBytes =
    (cleanedTargets.includes("download_cache") ? Math.max(0, before.downloadCacheBytes - after.downloadCacheBytes) : 0) +
    (cleanedTargets.includes("workspace_cache") ? Math.max(0, before.workspaceCacheBytes - after.workspaceCacheBytes) : 0) +
    (cleanedTargets.includes("trash") ? Math.max(0, before.trashBytes - after.trashBytes) : 0)
  return { ok: true, freedBytes, cleanedTargets, storage: after }
}

export async function buildDesktopDiagnosticsBundle(opts?: {
  activeWorkerCount?: number; activeTurnCount?: number
}): Promise<DesktopDiagnosticsBundle> {
  const py = await probePythonRuntime({ forceRefresh: false }).catch(() => null)
  const net = getNetworkConfigView()
  const safeUrl = (u: string) => redact(maskUrlAuth(u, true).masked ?? "")
  const safeNet: NetworkConfigView = {
    ...net,
    httpProxy: net.httpProxy ? safeUrl(net.httpProxy) : null,
    noProxy: redact(net.noProxy),
    customPypiIndexUrl: net.customPypiIndexUrl ? safeUrl(net.customPypiIndexUrl) : null,
    effectivePypiUrls: net.effectivePypiUrls.map(safeUrl),
  }
  const pathSecrets = [dataDir(), runtimeDir()].filter(Boolean)
  const st = measureStorageBreakdown()
  let workspaceCount = 0
  try { workspaceCount = listWorkspaces().length } catch {}
  return {
    schema: "killstata_desktop_diagnostics", version: 1,
    generatedAt: new Date().toISOString(), appVersion: VERSION,
    platform: process.platform, arch: process.arch,
    bunVersion: process.versions.bun ?? "unknown",
    uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
    python: py ? {
      ready: py.ready, mode: py.mode, isolationPolicy: py.isolationPolicy ?? null,
      activePython: py.activePython ? redact(py.activePython, pathSecrets) : null,
      activeVersion: py.activeVersion, activeSource: py.activeSource,
      isolatedVenvExists: py.isolatedVenv?.exists ?? false,
      isolatedVenvReady: py.isolatedVenv?.ready ?? false,
      isolatedVenvPath: redact(py.isolatedVenvPath, pathSecrets),
      basePythonVersion: py.basePython?.version ?? null,
      basePythonSource: py.basePython?.source ?? null,
      uvAvailable: py.uvAvailable, requiredCoreCount: py.requiredCoreCount,
      installedCoreCount: py.isolatedVenv?.installedCoreCount ?? 0,
      missingPackages: [...py.missingPackages],
      incompatiblePackages: py.incompatiblePackages.map((x) => ({ ...x })),
      installPhase: py.install.phase,
    } : null,
    network: safeNet,
    storage: {
      totalBytes: st.totalBytes, reclaimableBytes: st.reclaimableBytes,
      pythonVenvBytes: st.pythonVenvBytes, downloadCacheBytes: st.downloadCacheBytes,
      workspaceCacheBytes: st.workspaceCacheBytes, workspacesDataBytes: st.workspacesDataBytes,
      trashBytes: st.trashBytes, measuredAt: st.measuredAt,
    },
    workspaces: {
      totalCount: workspaceCount,
      activeWorkerCount: opts?.activeWorkerCount ?? 0,
      activeTurnCount: opts?.activeTurnCount ?? 0,
    },
  }
}

export type NetworkStorageRouteOpts = {
  isPythonInstalling?: () => boolean; hasActiveTurns?: () => boolean
  activeWorkerCount?: () => number; activeTurnCount?: () => number
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  const body = await readBoundedJson(req).catch((e) => {
    if (e instanceof BoundedJsonError && e.status === 413) throw e
    return null
  })
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null
}

export async function handleNetworkStorageRoutes(
  req: Request,
  url: URL,
  opts: NetworkStorageRouteOpts = {},
): Promise<Response | null> {
  const p = url.pathname, m = req.method
  if (p === "/api/runtime/network" && m === "GET") return noStoreJson(getNetworkConfigView())
  if (p === "/api/runtime/network" && m === "PUT") {
    const body = await readJsonObject(req)
    if (!body) return fail(400, "网络配置请求必须是 JSON 对象")
    try { return noStoreJson(saveNetworkConfig(body)) }
    catch (e) { return e instanceof NetworkStorageError ? fail(e.status, e.message) : fail(500, redact((e as Error).message)) }
  }
  if (p === "/api/runtime/storage" && m === "GET") return noStoreJson(measureStorageBreakdown())
  if (p === "/api/runtime/storage/clean" && m === "POST") {
    const body = await readJsonObject(req)
    if (!body) return fail(400, "清理请求必须是 JSON 对象")
    try {
      return noStoreJson(cleanStorageTargets(body.targets, {
        isPythonInstalling: opts.isPythonInstalling,
        hasActiveTurns: opts.hasActiveTurns,
      }))
    } catch (e) {
      return e instanceof NetworkStorageError ? fail(e.status, e.message) : fail(500, redact((e as Error).message))
    }
  }
  if (p === "/api/runtime/diagnostics-bundle" && m === "POST") {
    const bundle = await buildDesktopDiagnosticsBundle({
      activeWorkerCount: opts.activeWorkerCount?.() ?? 0,
      activeTurnCount: opts.activeTurnCount?.() ?? 0,
    })
    return new Response(JSON.stringify(bundle, null, 2) + "\n", {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": 'attachment; filename="kausal-desktop-diagnostics.json"',
        "cache-control": "no-store",
      },
    })
  }
  return null
}
