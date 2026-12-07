// 内置 Stata MCP 管理：本机 Stata 探测、配置持久化、Codex config.toml 渲染与轻量路由指引。
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type {
  BuiltinStataBackend,
  BuiltinStataMcpUpdateRequest,
  BuiltinStataMcpView,
  BuiltinStataProbeResult,
  McpApprovalMode,
  McpConnectionState,
} from "../../../packages/contract/src"
import { readDefaultApprovalPolicy } from "./approval-policy"
import { sanitizedPythonEnv } from "./codex-home"
import { paths } from "./config"
import { McpRegistryError, type McpRuntimeStatus } from "./mcp-registry"
import type { WorkspacePaths } from "./workspaces"

export const BUILTIN_STATA_MCP_ID = "kausal_stata" as const
const APPROVAL_MODES = new Set<McpApprovalMode>(["writes", "approve", "prompt"])
const BACKENDS = new Set<BuiltinStataBackend>(["pystata", "console", "none"])
const PROBE_TIMEOUT_MS = 5_000
const PROBE_CACHE_TTL_MS = 15_000

export type StoredBuiltinStataConfig = {
  version: 1
  enabled: boolean
  approvalMode: McpApprovalMode
  customStataPath?: string
  updatedAt: number
}

export type BuiltinStataOpts = {
  dataDir?: string
  pythonBin?: string
  engineDir?: string
  probeFn?: (customStataPath?: string) => BuiltinStataProbeResult
  now?: () => number
  forceProbe?: boolean
}

let probeCache: { key: string; at: number; result: BuiltinStataProbeResult } | null = null

export function clearStataProbeCache(): void {
  probeCache = null
}

function storePath(opts?: Pick<BuiltinStataOpts, "dataDir">): string {
  return path.join(opts?.dataDir ?? paths.data, "builtin-stata.json")
}

function writePrivateJson(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, filePath)
  try { chmodSync(filePath, 0o600) } catch {}
}

export function validateCustomStataPath(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") {
    throw new McpRegistryError(400, "Stata 路径必须是字符串")
  }
  if (/[\r\n\0]/.test(raw)) {
    throw new McpRegistryError(400, "Stata 路径包含非法控制字符")
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed
}

export function readBuiltinStataConfig(opts?: Pick<BuiltinStataOpts, "dataDir">): StoredBuiltinStataConfig {
  const file = storePath(opts)
  const fallback: StoredBuiltinStataConfig = {
    version: 1,
    enabled: false,
    approvalMode: "writes",
    updatedAt: 0,
  }
  try {
    if (!existsSync(file)) return fallback
    const raw = JSON.parse(readFileSync(file, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback
    const approvalMode: McpApprovalMode =
      typeof raw.approvalMode === "string" && APPROVAL_MODES.has(raw.approvalMode as McpApprovalMode)
        ? (raw.approvalMode as McpApprovalMode)
        : "writes"
    const customStataPath =
      typeof raw.customStataPath === "string" && raw.customStataPath.trim() && !/[\r\n\0]/.test(raw.customStataPath)
        ? raw.customStataPath.trim()
        : undefined
    return {
      version: 1,
      enabled: raw.enabled === true,
      approvalMode,
      ...(customStataPath ? { customStataPath } : {}),
      updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    }
  } catch {
    return fallback
  }
}

export function isBuiltinStataEnabled(opts?: Pick<BuiltinStataOpts, "dataDir">): boolean {
  return readBuiltinStataConfig(opts).enabled
}

function unavailableProbe(reason: string, checkedAt: number): BuiltinStataProbeResult {
  return {
    available: false,
    backend: "none",
    pystataAvailable: false,
    consoleAvailable: false,
    reason,
    checkedAt,
  }
}

function normalizeProbeResult(raw: unknown, checkedAt: number): BuiltinStataProbeResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return unavailableProbe("探测输出格式无效", checkedAt)
  }
  const obj = raw as Record<string, unknown>
  const backend: BuiltinStataBackend =
    typeof obj.backend === "string" && BACKENDS.has(obj.backend as BuiltinStataBackend)
      ? (obj.backend as BuiltinStataBackend)
      : "none"
  const available = obj.available === true
  const pystataAvailable = obj.pystataAvailable === true
  const consoleAvailable = obj.consoleAvailable === true
  const ts = typeof obj.checkedAt === "number" && Number.isFinite(obj.checkedAt) ? obj.checkedAt : checkedAt
  return {
    available,
    ...(typeof obj.stataPath === "string" && obj.stataPath.trim() ? { stataPath: obj.stataPath.trim() } : {}),
    ...(typeof obj.version === "string" && obj.version.trim() ? { version: obj.version.trim() } : {}),
    ...(typeof obj.edition === "string" && obj.edition.trim() ? { edition: obj.edition.trim() } : {}),
    backend,
    pystataAvailable,
    consoleAvailable,
    ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
    checkedAt: ts,
  }
}

export function probeLocalStata(
  customStataPath?: string | null,
  opts?: BuiltinStataOpts,
): BuiltinStataProbeResult {
  const validPath = validateCustomStataPath(customStataPath)
  const now = opts?.now ?? Date.now
  const checkedAt = now()

  if (opts?.probeFn) {
    try {
      return normalizeProbeResult(opts.probeFn(validPath), checkedAt)
    } catch (err) {
      return unavailableProbe(err instanceof Error ? err.message : String(err), checkedAt)
    }
  }

  const pythonBin = opts?.pythonBin ?? paths.python
  const engineDir = opts?.engineDir ?? paths.engine
  const cacheKey = `${pythonBin}\0${engineDir}\0${validPath ?? ""}`
  if (!opts?.forceProbe && probeCache && probeCache.key === cacheKey && checkedAt - probeCache.at < PROBE_CACHE_TTL_MS) {
    return probeCache.result
  }

  const args = ["-m", "killstata_econometrics_engine.stata_bridge", "--probe"]
  if (validPath) args.push("--stata-path", validPath)

  const srcDir = path.join(engineDir, "src")
  const baseEnv = sanitizedPythonEnv()
  const pyDelimiter = process.platform === "win32" ? ";" : ":"
  const pythonPath = baseEnv.PYTHONPATH && !baseEnv.PYTHONPATH.split(pyDelimiter).includes(srcDir)
    ? `${srcDir}${pyDelimiter}${baseEnv.PYTHONPATH}`
    : (baseEnv.PYTHONPATH || srcDir)

  let result: BuiltinStataProbeResult
  try {
    const stdout = execFileSync(pythonBin, args, {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...baseEnv, PYTHONPATH: pythonPath },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const parsed = JSON.parse(stdout.trim())
    result = normalizeProbeResult(parsed, checkedAt)
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer; killed?: boolean }
    const detail = e?.killed
      ? "探测本机 Stata 超时"
      : (typeof e?.stderr === "string" && e.stderr.trim())
        ? e.stderr.trim().slice(0, 240)
        : (e?.message || "无法探测本机 Stata")
    result = unavailableProbe(detail, checkedAt)
  }

  probeCache = { key: cacheKey, at: checkedAt, result }
  return result
}

export type BuiltinStataViewOpts = BuiltinStataOpts & {
  probeOverride?: BuiltinStataProbeResult
  customStataPathOverride?: string | null
}

export function getBuiltinStataView(
  runtime?: McpRuntimeStatus,
  opts?: BuiltinStataViewOpts,
): BuiltinStataMcpView {
  const cfg = readBuiltinStataConfig(opts)
  const effectiveCustomPath = opts && Object.hasOwn(opts, "customStataPathOverride")
    ? (opts.customStataPathOverride ?? undefined)
    : cfg.customStataPath
  const probe = opts?.probeOverride ?? probeLocalStata(effectiveCustomPath, opts)
  const status: McpConnectionState = !cfg.enabled ? "disabled" : (runtime?.status ?? "idle")
  return {
    id: BUILTIN_STATA_MCP_ID,
    enabled: cfg.enabled,
    approvalMode: cfg.approvalMode,
    ...(effectiveCustomPath ? { customStataPath: effectiveCustomPath } : {}),
    probe,
    status,
    ...(runtime?.statusError ? { statusError: runtime.statusError } : {}),
    tools: runtime?.tools ?? [],
    updatedAt: cfg.updatedAt,
  }
}

export function updateBuiltinStataConfig(
  req: BuiltinStataMcpUpdateRequest,
  opts?: BuiltinStataOpts,
): BuiltinStataMcpView {
  const existing = readBuiltinStataConfig(opts)
  const now = opts?.now ?? Date.now

  let approvalMode: McpApprovalMode = existing.approvalMode
  if (req.approvalMode !== undefined) {
    if (typeof req.approvalMode !== "string" || !APPROVAL_MODES.has(req.approvalMode)) {
      throw new McpRegistryError(400, "approvalMode 只能是 writes、approve 或 prompt")
    }
    approvalMode = req.approvalMode
  }

  if (req.enabled !== undefined && typeof req.enabled !== "boolean") {
    throw new McpRegistryError(400, "enabled 必须是布尔值")
  }
  const nextEnabled = req.enabled ?? existing.enabled

  let nextCustomPath: string | undefined = existing.customStataPath
  if (req.customStataPath !== undefined) {
    nextCustomPath = validateCustomStataPath(req.customStataPath)
  }

  const pathChanged = nextCustomPath !== existing.customStataPath
  const probe = probeLocalStata(nextCustomPath, {
    ...opts,
    forceProbe: opts?.forceProbe ?? (nextEnabled || pathChanged),
  })

  if (nextEnabled && !probe.available) {
    throw new McpRegistryError(400, "未检测到可用的本机 Stata，无法启用")
  }

  const next: StoredBuiltinStataConfig = {
    version: 1,
    enabled: nextEnabled,
    approvalMode,
    ...(nextCustomPath ? { customStataPath: nextCustomPath } : {}),
    updatedAt: now(),
  }
  writePrivateJson(storePath(opts), next)

  return {
    id: BUILTIN_STATA_MCP_ID,
    enabled: next.enabled,
    approvalMode: next.approvalMode,
    ...(next.customStataPath ? { customStataPath: next.customStataPath } : {}),
    probe,
    status: next.enabled ? "idle" : "disabled",
    tools: [],
    updatedAt: next.updatedAt,
  }
}

const q = (s: string) => JSON.stringify(s)

/** 仅在启用内置 Stata MCP 时渲染 Codex config.toml 段落，所有路径与参数统一 JSON.stringify 编码。 */
export function renderBuiltinStataMcpToml(
  w: WorkspacePaths,
  sourceDir?: string | null,
  opts?: Pick<BuiltinStataOpts, "dataDir" | "pythonBin" | "engineDir">,
): string {
  const cfg = readBuiltinStataConfig(opts)
  if (!cfg.enabled) return ""
  const effectiveApprovalMode: McpApprovalMode =
    cfg.approvalMode === "writes" && readDefaultApprovalPolicy(opts) === "workspace_auto"
      ? "approve"
      : cfg.approvalMode
  const pythonBin = opts?.pythonBin ?? paths.python
  const engineDir = opts?.engineDir ?? paths.engine
  const env: Record<string, string> = {
    PYTHONPATH: path.join(engineDir, "src"),
    KAUSAL_WORKSPACE_INPUTS: w.inputs,
    KAUSAL_WORKSPACE_OUTPUTS: w.outputs,
    STATA_CODE_COMMAND_POLICY: "enforce",
  }
  if (sourceDir && sourceDir.trim()) {
    env.KAUSAL_WORKSPACE_SOURCE_DIR = sourceDir.trim()
  }
  if (cfg.customStataPath) {
    env.KAUSAL_STATA_PATH = cfg.customStataPath
  }
  const lines = [
    `[mcp_servers.${BUILTIN_STATA_MCP_ID}]`,
    `default_tools_approval_mode = ${q(effectiveApprovalMode)}`,
    `command = ${q(pythonBin)}`,
    `args = [${q("-m")}, ${q("killstata_econometrics_engine.stata_mcp_server")}]`,
    `cwd = ${q(w.outputs)}`,
    `env = { ${Object.entries(env).map(([k, v]) => `${q(k)} = ${q(v)}`).join(", ")} }`,
  ]
  return `\n${lines.join("\n")}\n`
}

/** 未启用返回 null；启用时返回注入标准模式回合的精炼 Stata 路由规则。 */
export function builtinStataRoutingGuidance(opts?: Pick<BuiltinStataOpts, "dataDir">): string | null {
  if (!isBuiltinStataEnabled(opts)) return null
  return [
    "[内置 Stata MCP 路由规则]",
    "- 默认仍使用 Python 可重放估计与 research_deliver 完成正式估计交付，不主动改用 Stata。",
    "- 仅在用户明确要求使用 Stata、运行 .do 脚本或与 Python 交叉核对时调用 stata_* 工具。",
    "- 若 Stata 命令报错，必须按返回的 error.kind 与 suggestions 如实诊断并汇报用户，严禁静默修改变量、样本或估计口径。",
    "- 严禁覆写或删除原始输入数据（inputs/ 及项目目录原始数据文件）。",
    "- Stata 生成的图表、日志与导出结果统一保存到 outputs/stata/ 目录。",
  ].join("\n")
}
