// 内置 Stata MCP 管理：复用 builtin-mcp-base，提供本机 Stata 探测、配置持久化、Codex config.toml 渲染与轻量路由指引。
import { statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type {
  BuiltinStataBackend,
  BuiltinStataMcpUpdateRequest,
  BuiltinStataMcpView,
  BuiltinStataProbeResult,
  McpApprovalMode,
} from "../../../packages/contract/src"
import { cleanHostEnvValue, createBuiltinMcpManager } from "./lib/builtin-mcp-base"
import type { McpRuntimeStatus } from "./mcp-registry"
import type { WorkspacePaths } from "./workspaces"

export const BUILTIN_STATA_MCP_ID = "kausal_stata" as const
const BACKENDS = new Set<BuiltinStataBackend>(["pystata", "console", "none"])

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

export type BuiltinStataViewOpts = BuiltinStataOpts & {
  probeOverride?: BuiltinStataProbeResult
  customStataPathOverride?: string | null
}

function unavailableStataProbe(reason: string, checkedAt: number): BuiltinStataProbeResult {
  return {
    available: false,
    backend: "none",
    pystataAvailable: false,
    consoleAvailable: false,
    reason,
    checkedAt,
  }
}

function normalizeStataProbe(raw: unknown, checkedAt: number): BuiltinStataProbeResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return unavailableStataProbe("探测输出格式无效", checkedAt)
  }
  const obj = raw as Record<string, unknown>
  const backend: BuiltinStataBackend =
    typeof obj.backend === "string" && BACKENDS.has(obj.backend as BuiltinStataBackend)
      ? (obj.backend as BuiltinStataBackend)
      : "none"
  const ts = typeof obj.checkedAt === "number" && Number.isFinite(obj.checkedAt) ? obj.checkedAt : checkedAt
  return {
    available: obj.available === true,
    ...(typeof obj.stataPath === "string" && obj.stataPath.trim() ? { stataPath: obj.stataPath.trim() } : {}),
    ...(typeof obj.version === "string" && obj.version.trim() ? { version: obj.version.trim() } : {}),
    ...(typeof obj.edition === "string" && obj.edition.trim() ? { edition: obj.edition.trim() } : {}),
    backend,
    pystataAvailable: obj.pystataAvailable === true,
    consoleAvailable: obj.consoleAvailable === true,
    ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
    checkedAt: ts,
  }
}

function resolveHostStataEnv(): Record<string, string> {
  const out: Record<string, string> = { STATA_CODE_COMMAND_POLICY: "enforce" }
  const homeDir = cleanHostEnvValue(process.env.HOME) || homedir()
  const plusCandidates = homeDir
    ? [
        path.join(homeDir, "ado", "plus"),
        ...(process.platform === "darwin" ? [path.join(homeDir, "Library", "Application Support", "Stata", "ado", "plus")] : []),
      ]
    : []
  const existingPlus = plusCandidates.filter((dir, i, arr) => {
    if (arr.indexOf(dir) !== i) return false
    try { return statSync(dir).isDirectory() } catch { return false }
  })
  const hostSAdo = cleanHostEnvValue(process.env.S_ADO)
  if (hostSAdo) {
    const parts = hostSAdo.split(";").filter(Boolean)
    for (const dir of existingPlus) {
      if (!parts.includes(dir)) parts.push(dir)
    }
    out.S_ADO = parts.join(";")
  } else if (existingPlus.length > 0) {
    out.S_ADO = ["BASE", "SITE", ".", "PERSONAL", "PLUS", ...existingPlus, "OLDPLACE"].join(";")
  }
  const hostStataPath = cleanHostEnvValue(process.env.STATAPATH)
  if (hostStataPath) out.STATAPATH = hostStataPath
  return out
}

const stataMcp = createBuiltinMcpManager<typeof BUILTIN_STATA_MCP_ID, BuiltinStataProbeResult, "customStataPath">({
  id: BUILTIN_STATA_MCP_ID,
  label: "Stata",
  storeFilename: "builtin-stata.json",
  customPathKey: "customStataPath",
  customPathEnvVar: "KAUSAL_STATA_PATH",
  probeModule: "killstata_econometrics_engine.stata_bridge",
  probePathFlag: "--stata-path",
  serverModule: "killstata_econometrics_engine.stata_mcp_server",
  extraEnv: resolveHostStataEnv,
  unavailableProbe: unavailableStataProbe,
  normalizeProbe: normalizeStataProbe,
  routingLines: [
    "[内置 Stata MCP 路由规则]",
    "- 默认仍使用 Python 可重放估计与 research_deliver 完成正式估计交付，不主动改用 Stata。",
    "- 仅在用户明确要求使用 Stata、运行 .do 脚本或与 Python 交叉核对时调用 stata_* 工具。",
    "- 若 Stata 命令报错，必须按返回的 error.kind 与 suggestions 如实诊断并汇报用户，严禁静默修改变量、样本或估计口径。",
    "- 严禁覆写或删除原始输入数据（inputs/ 及项目目录原始数据文件）。",
    "- Stata 生成的图表、日志与导出结果统一保存到 outputs/stata/ 目录。",
  ],
})

export const clearStataProbeCache = (): void => stataMcp.clearProbeCache()
export const validateCustomStataPath = (raw: unknown): string | undefined => stataMcp.validateCustomPath(raw)
export const readBuiltinStataConfig = (opts?: Pick<BuiltinStataOpts, "dataDir">): StoredBuiltinStataConfig =>
  stataMcp.readConfig(opts)
export const isBuiltinStataEnabled = (opts?: Pick<BuiltinStataOpts, "dataDir">): boolean => stataMcp.isEnabled(opts)
export const probeLocalStata = (customStataPath?: string | null, opts?: BuiltinStataOpts): BuiltinStataProbeResult =>
  stataMcp.probeSync(customStataPath, opts)
export const probeLocalStataAsync = (
  customStataPath?: string | null,
  opts?: BuiltinStataOpts,
): Promise<BuiltinStataProbeResult> => stataMcp.probeAsync(customStataPath, opts)

export function getBuiltinStataView(runtime?: McpRuntimeStatus, opts?: BuiltinStataViewOpts): BuiltinStataMcpView {
  return stataMcp.getView(runtime, opts ? {
    ...opts,
    hasCustomPathOverride: Object.hasOwn(opts, "customStataPathOverride"),
    customPathOverride: opts.customStataPathOverride,
  } : undefined)
}

export function getBuiltinStataViewAsync(
  runtime?: McpRuntimeStatus,
  opts?: BuiltinStataViewOpts,
): Promise<BuiltinStataMcpView> {
  return stataMcp.getViewAsync(runtime, opts ? {
    ...opts,
    hasCustomPathOverride: Object.hasOwn(opts, "customStataPathOverride"),
    customPathOverride: opts.customStataPathOverride,
  } : undefined)
}

export function updateBuiltinStataConfig(
  req: BuiltinStataMcpUpdateRequest,
  opts?: BuiltinStataOpts,
): BuiltinStataMcpView {
  return stataMcp.updateConfig(
    {
      enabled: req.enabled,
      approvalMode: req.approvalMode,
      customPath: req.customStataPath,
      hasCustomPath: req.customStataPath !== undefined,
    },
    opts,
  )
}

/** 仅在启用内置 Stata MCP 时渲染 Codex config.toml 段落，所有路径与参数统一 JSON.stringify 编码。 */
export function renderBuiltinStataMcpToml(
  w: WorkspacePaths,
  sourceDir?: string | null,
  opts?: Pick<BuiltinStataOpts, "dataDir" | "pythonBin" | "engineDir">,
): string {
  return stataMcp.renderToml(w, sourceDir, opts)
}

/** 未启用返回 null；启用时返回注入标准模式回合的精炼 Stata 路由规则。 */
export function builtinStataRoutingGuidance(opts?: Pick<BuiltinStataOpts, "dataDir">): string | null {
  return stataMcp.routingGuidance(opts)
}
