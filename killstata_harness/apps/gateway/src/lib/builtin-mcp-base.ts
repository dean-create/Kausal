// 内置 Stata/R MCP 共享基座：统一配置原子读写、保留 ID 校验、受管模式禁用、同步/异步探测缓存与 Codex config.toml 渲染。
import { execFile, execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import type { McpApprovalMode, McpConnectionState, McpToolSummary, ThreadProfile } from "../../../../packages/contract/src"
import { sanitizedPythonEnv } from "../codex-home"
import { paths } from "../config"
import { McpRegistryError, type McpRuntimeStatus } from "../mcp-registry"
import type { WorkspacePaths } from "../workspaces"
import { atomicWriteFileSync } from "./file-safety"

const execFileAsync = promisify(execFile)
export const RESERVED_BUILTIN_MCP_IDS = new Set(["kausal_stata", "kausal_r"] as const)
export const BUILTIN_MCP_APPROVAL_MODES = new Set<McpApprovalMode>(["writes", "approve", "prompt"])
const PROBE_TIMEOUT_MS = 5_000
const PROBE_CACHE_TTL_MS = 300_000
const q = (s: string) => JSON.stringify(s)

export function isReservedBuiltinMcpId(id: string): boolean {
  return RESERVED_BUILTIN_MCP_IDS.has(id as "kausal_stata" | "kausal_r")
}

/** 受管模式（managed）硬禁用所有内置 Stata/R MCP 桥接。 */
export function isBuiltinMcpDisabledForProfile(profile?: ThreadProfile | string | null): boolean {
  return profile === "managed"
}

export function validateCustomBinaryPath(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") throw new McpRegistryError(400, `${label} 路径必须是字符串`)
  if (/[\r\n\0]/.test(raw)) throw new McpRegistryError(400, `${label} 路径包含非法控制字符`)
  return raw.trim() || undefined
}

export function cleanHostEnvValue(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed && !/[\r\n\0]/.test(trimmed) ? trimmed : undefined
}

export function resolveUtf8LocaleEnv(hostEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const isFullUtf8 = (v?: string): v is string => Boolean(v && /utf-?8/i.test(v) && /[._-]/.test(v))
  const isAnyUtf8 = (v?: string): v is string => Boolean(v && /utf-?8/i.test(v))
  const hostLang = cleanHostEnvValue(hostEnv.LANG)
  const hostLcAll = cleanHostEnvValue(hostEnv.LC_ALL)
  const hostLcCtype = cleanHostEnvValue(hostEnv.LC_CTYPE)
  const lang = isFullUtf8(hostLang)
    ? hostLang
    : isFullUtf8(hostLcAll)
      ? hostLcAll
      : isFullUtf8(hostLcCtype)
        ? hostLcCtype
        : "en_US.UTF-8"
  const lcCtype = isAnyUtf8(hostLcCtype) ? hostLcCtype : isAnyUtf8(hostLcAll) ? hostLcAll : lang
  return { LANG: lang, LC_CTYPE: lcCtype }
}

export type BaseProbeResult = { available: boolean; reason?: string; checkedAt: number }

type PreparedProbe<TProbe> =
  | { immediate: TProbe }
  | { checkedAt: number; pythonBin: string; args: string[]; cacheKey: string; env: NodeJS.ProcessEnv }

export type BuiltinMcpBaseOpts<TProbe extends BaseProbeResult> = {
  dataDir?: string
  pythonBin?: string
  engineDir?: string
  probeFn?: (customPath?: string) => TProbe
  now?: () => number
  forceProbe?: boolean
  profile?: ThreadProfile
}

export type BuiltinMcpSpec<TId extends string, TProbe extends BaseProbeResult, TCustomKey extends string> = {
  id: TId
  label: string
  storeFilename: string
  customPathKey: TCustomKey
  customPathEnvVar: string
  probeModule: string
  probePathFlag: string
  serverModule: string
  extraEnv?: Record<string, string> | (() => Record<string, string>)
  unavailableProbe: (reason: string, checkedAt: number) => TProbe
  normalizeProbe: (raw: unknown, checkedAt: number) => TProbe
  routingLines: readonly string[]
}

export type StoredBuiltinConfig<TCustomKey extends string> = {
  version: 1
  enabled: boolean
  approvalMode: McpApprovalMode
  updatedAt: number
} & Partial<Record<TCustomKey, string>>

export type BuiltinMcpViewBase<TId extends string, TProbe extends BaseProbeResult, TCustomKey extends string> = {
  id: TId
  enabled: boolean
  approvalMode: McpApprovalMode
  probe: TProbe
  status: McpConnectionState
  statusError?: string
  tools: McpToolSummary[]
  updatedAt: number
} & Partial<Record<TCustomKey, string>>

type ViewOpts<TProbe extends BaseProbeResult> = BuiltinMcpBaseOpts<TProbe> & {
  probeOverride?: TProbe
  hasCustomPathOverride?: boolean
  customPathOverride?: string | null
}

export function createBuiltinMcpManager<
  TId extends string,
  TProbe extends BaseProbeResult,
  TCustomKey extends string,
>(spec: BuiltinMcpSpec<TId, TProbe, TCustomKey>) {
  let probeCache: { key: string; at: number; result: TProbe } | null = null

  const storePath = (opts?: Pick<BuiltinMcpBaseOpts<TProbe>, "dataDir">): string =>
    path.join(opts?.dataDir ?? paths.data, spec.storeFilename)

  const clearProbeCache = (): void => { probeCache = null }
  const validateCustomPath = (raw: unknown): string | undefined => validateCustomBinaryPath(raw, spec.label)

  const readConfig = (opts?: Pick<BuiltinMcpBaseOpts<TProbe>, "dataDir">): StoredBuiltinConfig<TCustomKey> => {
    const file = storePath(opts)
    const fallback = { version: 1 as const, enabled: false, approvalMode: "writes" as McpApprovalMode, updatedAt: 0 } as StoredBuiltinConfig<TCustomKey>
    try {
      if (!existsSync(file)) return fallback
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback
      const approvalMode: McpApprovalMode =
        typeof raw.approvalMode === "string" && BUILTIN_MCP_APPROVAL_MODES.has(raw.approvalMode as McpApprovalMode)
          ? (raw.approvalMode as McpApprovalMode)
          : "writes"
      const rawCustom = raw[spec.customPathKey]
      const customPath = typeof rawCustom === "string" && rawCustom.trim() && !/[\r\n\0]/.test(rawCustom) ? rawCustom.trim() : undefined
      const out: Record<string, unknown> = {
        version: 1,
        enabled: raw.enabled === true,
        approvalMode,
        updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
      }
      if (customPath) out[spec.customPathKey] = customPath
      return out as StoredBuiltinConfig<TCustomKey>
    } catch {
      return fallback
    }
  }

  const isEnabled = (opts?: Pick<BuiltinMcpBaseOpts<TProbe>, "dataDir" | "profile">): boolean =>
    !isBuiltinMcpDisabledForProfile(opts?.profile) && readConfig(opts).enabled

  const prepareProbe = (customPath?: string | null, opts?: BuiltinMcpBaseOpts<TProbe>): PreparedProbe<TProbe> => {
    const validPath = validateCustomPath(customPath)
    const checkedAt = (opts?.now ?? Date.now)()
    if (opts?.probeFn) {
      try {
        return { immediate: spec.normalizeProbe(opts.probeFn(validPath), checkedAt) }
      } catch (err) {
        return { immediate: spec.unavailableProbe(err instanceof Error ? err.message : String(err), checkedAt) }
      }
    }
    const pythonBin = opts?.pythonBin ?? paths.python
    const engineDir = opts?.engineDir ?? paths.engine
    const cacheKey = `${pythonBin}\0${engineDir}\0${validPath ?? ""}`
    if (!opts?.forceProbe && probeCache && probeCache.key === cacheKey && checkedAt - probeCache.at < PROBE_CACHE_TTL_MS) {
      return { immediate: probeCache.result }
    }
    const args = ["-m", spec.probeModule, "--probe", ...(validPath ? [spec.probePathFlag, validPath] : [])]
    const srcDir = path.join(engineDir, "src")
    const baseEnv = sanitizedPythonEnv()
    const pyDelimiter = process.platform === "win32" ? ";" : ":"
    const pythonPath =
      baseEnv.PYTHONPATH && !baseEnv.PYTHONPATH.split(pyDelimiter).includes(srcDir)
        ? `${srcDir}${pyDelimiter}${baseEnv.PYTHONPATH}`
        : (baseEnv.PYTHONPATH || srcDir)
    return { checkedAt, pythonBin, args, cacheKey, env: { ...baseEnv, PYTHONPATH: pythonPath } }
  }

  const formatProbeError = (err: unknown): string => {
    const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer; killed?: boolean }
    if (e?.killed) return `探测本机 ${spec.label} 超时`
    if (typeof e?.stderr === "string" && e.stderr.trim()) return e.stderr.trim().slice(0, 240)
    return e?.message || `无法探测本机 ${spec.label}`
  }

  const probeSync = (customPath?: string | null, opts?: BuiltinMcpBaseOpts<TProbe>): TProbe => {
    const prep = prepareProbe(customPath, opts)
    if ("immediate" in prep) return prep.immediate
    let result: TProbe
    try {
      const stdout = execFileSync(prep.pythonBin, prep.args, {
        encoding: "utf8",
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: prep.env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      result = spec.normalizeProbe(JSON.parse(stdout.trim()), prep.checkedAt)
    } catch (err) {
      result = spec.unavailableProbe(formatProbeError(err), prep.checkedAt)
    }
    probeCache = { key: prep.cacheKey, at: prep.checkedAt, result }
    return result
  }

  const probeAsync = async (customPath?: string | null, opts?: BuiltinMcpBaseOpts<TProbe>): Promise<TProbe> => {
    const prep = prepareProbe(customPath, opts)
    if ("immediate" in prep) return prep.immediate
    let result: TProbe
    try {
      const { stdout } = await execFileAsync(prep.pythonBin, prep.args, {
        encoding: "utf8",
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: prep.env,
      })
      result = spec.normalizeProbe(JSON.parse(stdout.trim()), prep.checkedAt)
    } catch (err) {
      result = spec.unavailableProbe(formatProbeError(err), prep.checkedAt)
    }
    probeCache = { key: prep.cacheKey, at: prep.checkedAt, result }
    return result
  }

  const buildView = (
    cfg: StoredBuiltinConfig<TCustomKey>,
    effectiveCustomPath: string | undefined,
    probe: TProbe,
    runtime?: McpRuntimeStatus,
  ): BuiltinMcpViewBase<TId, TProbe, TCustomKey> => {
    const status: McpConnectionState = !cfg.enabled ? "disabled" : (runtime?.status ?? "idle")
    const out: Record<string, unknown> = {
      id: spec.id,
      enabled: cfg.enabled,
      approvalMode: cfg.approvalMode,
      probe,
      status,
      tools: runtime?.tools ?? [],
      updatedAt: cfg.updatedAt,
    }
    if (effectiveCustomPath) out[spec.customPathKey] = effectiveCustomPath
    if (runtime?.statusError) out.statusError = runtime.statusError
    return out as BuiltinMcpViewBase<TId, TProbe, TCustomKey>
  }

  const resolveEffectivePath = (cfg: StoredBuiltinConfig<TCustomKey>, opts?: ViewOpts<TProbe>) =>
    opts?.hasCustomPathOverride ? (opts.customPathOverride ?? undefined) : (cfg[spec.customPathKey] as string | undefined)

  const getView = (runtime?: McpRuntimeStatus, opts?: ViewOpts<TProbe>): BuiltinMcpViewBase<TId, TProbe, TCustomKey> => {
    const cfg = readConfig(opts)
    const effectiveCustomPath = resolveEffectivePath(cfg, opts)
    const probe = opts?.probeOverride ?? probeSync(effectiveCustomPath, opts)
    return buildView(cfg, effectiveCustomPath, probe, runtime)
  }

  const getViewAsync = async (runtime?: McpRuntimeStatus, opts?: ViewOpts<TProbe>): Promise<BuiltinMcpViewBase<TId, TProbe, TCustomKey>> => {
    const cfg = readConfig(opts)
    const effectiveCustomPath = resolveEffectivePath(cfg, opts)
    const probe = opts?.probeOverride ?? await probeAsync(effectiveCustomPath, opts)
    return buildView(cfg, effectiveCustomPath, probe, runtime)
  }

  const updateConfig = (
    req: { enabled?: boolean; approvalMode?: McpApprovalMode; customPath?: string | null; hasCustomPath?: boolean },
    opts?: BuiltinMcpBaseOpts<TProbe>,
  ): BuiltinMcpViewBase<TId, TProbe, TCustomKey> => {
    const existing = readConfig(opts)
    const now = opts?.now ?? Date.now
    let approvalMode: McpApprovalMode = existing.approvalMode
    if (req.approvalMode !== undefined) {
      if (typeof req.approvalMode !== "string" || !BUILTIN_MCP_APPROVAL_MODES.has(req.approvalMode)) {
        throw new McpRegistryError(400, "approvalMode 只能是 writes、approve 或 prompt")
      }
      approvalMode = req.approvalMode
    }
    if (req.enabled !== undefined && typeof req.enabled !== "boolean") {
      throw new McpRegistryError(400, "enabled 必须是布尔值")
    }
    const nextEnabled = req.enabled ?? existing.enabled
    const existingCustomPath = existing[spec.customPathKey] as string | undefined
    const nextCustomPath = req.hasCustomPath ? validateCustomPath(req.customPath) : existingCustomPath
    const pathChanged = nextCustomPath !== existingCustomPath
    const probe = probeSync(nextCustomPath, { ...opts, forceProbe: opts?.forceProbe ?? (nextEnabled || pathChanged) })
    if (nextEnabled && !probe.available) {
      throw new McpRegistryError(400, `未检测到可用的本机 ${spec.label}，无法启用`)
    }
    const nextObj: Record<string, unknown> = { version: 1, enabled: nextEnabled, approvalMode, updatedAt: now() }
    if (nextCustomPath) nextObj[spec.customPathKey] = nextCustomPath
    const next = nextObj as StoredBuiltinConfig<TCustomKey>
    atomicWriteFileSync(storePath(opts), JSON.stringify(next, null, 2), { mode: 0o600 })
    return buildView(next, nextCustomPath, probe)
  }

  const renderToml = (
    w: WorkspacePaths,
    sourceDir?: string | null,
    opts?: Pick<BuiltinMcpBaseOpts<TProbe>, "dataDir" | "pythonBin" | "engineDir" | "profile">,
  ): string => {
    if (isBuiltinMcpDisabledForProfile(opts?.profile)) return ""
    const cfg = readConfig(opts)
    if (!cfg.enabled) return ""
    const effectiveApprovalMode: McpApprovalMode = cfg.approvalMode
    const pythonBin = opts?.pythonBin ?? paths.python
    const engineDir = opts?.engineDir ?? paths.engine
    const resolvedExtra = typeof spec.extraEnv === "function" ? spec.extraEnv() : (spec.extraEnv ?? {})
    const env: Record<string, string> = {
      PYTHONPATH: path.join(engineDir, "src"),
      KAUSAL_WORKSPACE_INPUTS: w.inputs,
      KAUSAL_WORKSPACE_OUTPUTS: w.outputs,
      ...resolveUtf8LocaleEnv(),
      ...resolvedExtra,
    }
    if (sourceDir && sourceDir.trim()) env.KAUSAL_WORKSPACE_SOURCE_DIR = sourceDir.trim()
    const customPath = cfg[spec.customPathKey] as string | undefined
    if (customPath) env[spec.customPathEnvVar] = customPath
    const lines = [
      `[mcp_servers.${spec.id}]`,
      `default_tools_approval_mode = ${q(effectiveApprovalMode)}`,
      `command = ${q(pythonBin)}`,
      `args = [${q("-m")}, ${q(spec.serverModule)}]`,
      `cwd = ${q(w.outputs)}`,
      `env = { ${Object.entries(env).map(([k, v]) => `${q(k)} = ${q(v)}`).join(", ")} }`,
    ]
    return `\n${lines.join("\n")}\n`
  }

  const routingGuidance = (opts?: Pick<BuiltinMcpBaseOpts<TProbe>, "dataDir" | "profile">): string | null =>
    isEnabled(opts) ? spec.routingLines.join("\n") : null

  return {
    clearProbeCache, validateCustomPath, readConfig, isEnabled, probeSync, probeAsync,
    getView, getViewAsync, updateConfig, renderToml, routingGuidance,
  }
}
