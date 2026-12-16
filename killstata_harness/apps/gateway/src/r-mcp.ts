// 内置 R MCP 管理：复用 builtin-mcp-base，提供本机 Rscript 探测、配置持久化、Codex config.toml 渲染与轻量路由指引。
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type {
  BuiltinRMcpUpdateRequest,
  BuiltinRMcpView,
  BuiltinRProbeResult,
  McpApprovalMode,
} from "../../../packages/contract/src"
import { cleanHostEnvValue, createBuiltinMcpManager } from "./lib/builtin-mcp-base"
import type { McpRuntimeStatus } from "./mcp-registry"
import type { WorkspacePaths } from "./workspaces"

export const BUILTIN_R_MCP_ID = "kausal_r" as const

export type StoredBuiltinRConfig = {
  version: 1
  enabled: boolean
  approvalMode: McpApprovalMode
  customRPath?: string
  updatedAt: number
}

export type BuiltinROpts = {
  dataDir?: string
  pythonBin?: string
  engineDir?: string
  probeFn?: (customRPath?: string) => BuiltinRProbeResult
  now?: () => number
  forceProbe?: boolean
}

export type BuiltinRViewOpts = BuiltinROpts & {
  probeOverride?: BuiltinRProbeResult
  customRPathOverride?: string | null
}

function unavailableRProbe(reason: string, checkedAt: number): BuiltinRProbeResult {
  return { available: false, reason, checkedAt }
}

function normalizeRProbe(raw: unknown, checkedAt: number): BuiltinRProbeResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return unavailableRProbe("探测输出格式无效", checkedAt)
  }
  const obj = raw as Record<string, unknown>
  const available = obj.available === true
  const ts = typeof obj.checkedAt === "number" && Number.isFinite(obj.checkedAt) ? obj.checkedAt : checkedAt
  const keyPackages = Array.isArray(obj.keyPackages)
    ? obj.keyPackages.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : undefined
  return {
    available,
    ...(typeof obj.rscriptPath === "string" && obj.rscriptPath.trim() ? { rscriptPath: obj.rscriptPath.trim() } : {}),
    ...(typeof obj.version === "string" && obj.version.trim() ? { version: obj.version.trim() } : {}),
    ...(keyPackages ? { keyPackages } : {}),
    ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
    checkedAt: ts,
  }
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory() } catch { return false }
}

function listSubdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return []
  }
}

function discoverHostRLibsUser(homeDir: string): string[] {
  if (process.platform === "win32") return []
  const found: string[] = []
  const add = (p: string) => { if (found.length < 16 && !found.includes(p) && isDir(p)) found.push(p) }
  const macBase = path.join(homeDir, "Library", "R")
  if (isDir(macBase)) {
    for (const c1 of listSubdirs(macBase)) {
      const p1 = path.join(macBase, c1)
      if (c1 === "library") { add(p1); continue }
      let nestedFound = false
      for (const c2 of listSubdirs(p1)) {
        const p2 = path.join(p1, c2)
        if (c2 === "library") { add(p2); nestedFound = true; continue }
        const lib3 = path.join(p2, "library")
        if (isDir(lib3)) { add(lib3); nestedFound = true }
        else if (/^\d+\.\d+/.test(c2)) { add(p2); nestedFound = true }
      }
      if (!nestedFound && /^\d+\.\d+/.test(c1)) add(p1)
    }
  }
  const linuxBase = path.join(homeDir, "R")
  if (isDir(linuxBase)) {
    for (const c1 of listSubdirs(linuxBase)) {
      const p1 = path.join(linuxBase, c1)
      if (c1 === "library") { add(p1); continue }
      const lib2 = path.join(p1, "library")
      if (isDir(lib2)) { add(lib2); continue }
      let nestedFound = false
      for (const c2 of listSubdirs(p1)) {
        const p2 = path.join(p1, c2)
        const lib3 = path.join(p2, "library")
        if (isDir(lib3)) { add(lib3); nestedFound = true }
        else if (c1.endsWith("-library") || /^\d+\.\d+/.test(c2)) { add(p2); nestedFound = true }
      }
      if (!nestedFound && (c1.endsWith("-library") || /^\d+\.\d+/.test(c1))) add(p1)
    }
  }
  return found
}

function resolveHostREnv(): Record<string, string> {
  const out: Record<string, string> = {}
  const explicitUser = cleanHostEnvValue(process.env.R_LIBS_USER)
  if (explicitUser) {
    out.R_LIBS_USER = explicitUser
  } else {
    const homeDir = cleanHostEnvValue(process.env.HOME) || homedir()
    const discovered = homeDir && existsSync(homeDir) ? discoverHostRLibsUser(homeDir) : []
    if (discovered.length > 0) out.R_LIBS_USER = discovered.join(path.delimiter)
  }
  const explicitLibs = cleanHostEnvValue(process.env.R_LIBS)
  if (explicitLibs) out.R_LIBS = explicitLibs
  return out
}

const rMcp = createBuiltinMcpManager<typeof BUILTIN_R_MCP_ID, BuiltinRProbeResult, "customRPath">({
  id: BUILTIN_R_MCP_ID,
  label: "R",
  storeFilename: "builtin-r.json",
  customPathKey: "customRPath",
  customPathEnvVar: "KAUSAL_R_PATH",
  probeModule: "killstata_econometrics_engine.r_bridge",
  probePathFlag: "--r-path",
  serverModule: "killstata_econometrics_engine.r_mcp_server",
  extraEnv: resolveHostREnv,
  unavailableProbe: unavailableRProbe,
  normalizeProbe: normalizeRProbe,
  routingLines: [
    "[内置 R MCP 路由规则]",
    "- 默认仍使用 Python 可重放估计与 research_deliver 完成正式估计交付，不主动改用 R。",
    "- 仅在用户明确要求使用 R、运行 .R 脚本或与 Python 交叉核对时调用 r_* 工具。",
    "- 若 R 命令报错，必须按返回的 error.kind 与 suggestions 如实诊断并汇报用户，严禁静默修改变量、样本或估计口径。",
    "- 严禁覆写或删除原始输入数据（inputs/ 及项目目录原始数据文件）。",
    "- R 生成的图表、日志与导出结果统一保存到 outputs/r/ 目录。",
  ],
})

export const clearRProbeCache = (): void => rMcp.clearProbeCache()
export const validateCustomRPath = (raw: unknown): string | undefined => rMcp.validateCustomPath(raw)
export const readBuiltinRConfig = (opts?: Pick<BuiltinROpts, "dataDir">): StoredBuiltinRConfig => rMcp.readConfig(opts)
export const isBuiltinREnabled = (opts?: Pick<BuiltinROpts, "dataDir">): boolean => rMcp.isEnabled(opts)
export const probeLocalR = (customRPath?: string | null, opts?: BuiltinROpts): BuiltinRProbeResult =>
  rMcp.probeSync(customRPath, opts)
export const probeLocalRAsync = (customRPath?: string | null, opts?: BuiltinROpts): Promise<BuiltinRProbeResult> =>
  rMcp.probeAsync(customRPath, opts)

export function getBuiltinRView(runtime?: McpRuntimeStatus, opts?: BuiltinRViewOpts): BuiltinRMcpView {
  return rMcp.getView(runtime, opts ? {
    ...opts,
    hasCustomPathOverride: Object.hasOwn(opts, "customRPathOverride"),
    customPathOverride: opts.customRPathOverride,
  } : undefined)
}

export function getBuiltinRViewAsync(runtime?: McpRuntimeStatus, opts?: BuiltinRViewOpts): Promise<BuiltinRMcpView> {
  return rMcp.getViewAsync(runtime, opts ? {
    ...opts,
    hasCustomPathOverride: Object.hasOwn(opts, "customRPathOverride"),
    customPathOverride: opts.customRPathOverride,
  } : undefined)
}

export function updateBuiltinRConfig(req: BuiltinRMcpUpdateRequest, opts?: BuiltinROpts): BuiltinRMcpView {
  return rMcp.updateConfig(
    {
      enabled: req.enabled,
      approvalMode: req.approvalMode,
      customPath: req.customRPath,
      hasCustomPath: req.customRPath !== undefined,
    },
    opts,
  )
}

/** 仅在启用内置 R MCP 时渲染 Codex config.toml 段落，所有路径与参数统一 JSON.stringify 编码。 */
export function renderBuiltinRMcpToml(
  w: WorkspacePaths,
  sourceDir?: string | null,
  opts?: Pick<BuiltinROpts, "dataDir" | "pythonBin" | "engineDir">,
): string {
  return rMcp.renderToml(w, sourceDir, opts)
}

/** 未启用返回 null；启用时返回注入标准模式回合的精炼 R 路由规则。 */
export function builtinRRoutingGuidance(opts?: Pick<BuiltinROpts, "dataDir">): string | null {
  return rMcp.routingGuidance(opts)
}
