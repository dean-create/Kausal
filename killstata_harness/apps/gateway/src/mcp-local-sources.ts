// 本机主流客户端 MCP 只读探测与导入（零自动扫描、零自动启用、拒绝符号链接与 >1 MiB、严禁回传明文凭据）。
import { closeSync, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type {
  McpApprovalMode,
  McpImportLocalRequest,
  McpImportLocalSkippedReason,
  McpImportLocalSummary,
  McpLocalServerPreview,
  McpLocalSourceId,
  McpLocalSourcesResponse,
  McpLocalSourceSummary,
  McpTransportKind,
} from "../../../packages/contract/src"
import { SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import {
  assertMcpExpectedRevision,
  importMcpJson,
  MCP_ID_RE,
  McpRegistryError,
  readMcpStore,
  RESERVED_MCP_IDS,
  type McpRegistryOpts,
} from "./mcp-registry"

export const MAX_LOCAL_MCP_FILE_BYTES = 1024 * 1024 // 1 MiB 硬上限
export const LOCAL_MCP_SOURCE_IDS: readonly McpLocalSourceId[] = [
  "claude_desktop",
  "claude_code",
  "codex",
  "antigravity",
] as const

const SOURCE_LABELS: Readonly<Record<McpLocalSourceId, string>> = {
  claude_desktop: "Claude Desktop",
  claude_code: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
}

const VALID_SOURCE_IDS = new Set<string>(LOCAL_MCP_SOURCE_IDS)
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
const APPROVAL_MODES = new Set<McpApprovalMode>(["writes", "approve", "prompt"])

export type LocalMcpSourcesOptions = McpRegistryOpts & {
  homeDir?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** 单测或显式覆写各类客户端配置文件路径。 */
  overrides?: Partial<Record<McpLocalSourceId, string | string[]>>
}

type SourceFileSpec = {
  baseDir: string | null
  filePath: string
  format: "json" | "toml"
}

type ParsedLocalMcpServer = {
  id: string
  name: string
  transport: McpTransportKind
  summary: string
  reserved: boolean
  hasSecretEnvOrHeaders: boolean
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  bearerToken?: string
  headers?: Record<string, string>
}

type SafeReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "not_found" | "symlink_rejected" | "file_too_large" | "unreadable" }

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

function resolveHomeDir(opts?: LocalMcpSourcesOptions): { home: string; isolated: boolean } {
  const env = opts?.env ?? process.env
  if (opts?.homeDir) return { home: path.resolve(opts.homeDir), isolated: true }
  const envHome = env.KAUSAL_MCP_LOCAL_HOME?.trim()
  if (envHome) return { home: path.resolve(envHome), isolated: true }
  return { home: homedir(), isolated: false }
}

/** 解析 4 类本机客户端的标准配置文件路径（不触碰磁盘）。 */
export function resolveLocalMcpSourceFiles(
  sourceId: McpLocalSourceId,
  opts?: LocalMcpSourcesOptions,
): SourceFileSpec[] {
  const format: "json" | "toml" = sourceId === "codex" ? "toml" : "json"
  const override = opts?.overrides?.[sourceId]
  if (override !== undefined) {
    const list = Array.isArray(override) ? override : [override]
    return list.filter(Boolean).map((p) => ({ baseDir: null, filePath: path.resolve(p), format }))
  }
  const { home, isolated } = resolveHomeDir(opts)
  const platform = opts?.platform ?? process.platform
  const env = opts?.env ?? process.env

  switch (sourceId) {
    case "claude_desktop": {
      if (platform === "darwin") {
        return [{
          baseDir: home,
          filePath: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
          format,
        }]
      }
      if (platform === "win32") {
        const appData = isolated
          ? (opts?.env?.APPDATA?.trim() || path.join(home, "AppData", "Roaming"))
          : (env.APPDATA?.trim() || path.join(home, "AppData", "Roaming"))
        const resolvedAppData = path.resolve(appData)
        const rel = path.relative(home, resolvedAppData)
        const insideHome = !rel.startsWith("..") && !path.isAbsolute(rel)
        return [{
          baseDir: insideHome ? home : resolvedAppData,
          filePath: path.join(resolvedAppData, "Claude", "claude_desktop_config.json"),
          format,
        }]
      }
      const xdg = isolated
        ? (opts?.env?.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"))
        : (env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"))
      const resolvedXdg = path.resolve(xdg)
      const rel = path.relative(home, resolvedXdg)
      const insideHome = !rel.startsWith("..") && !path.isAbsolute(rel)
      return [{
        baseDir: insideHome ? home : resolvedXdg,
        filePath: path.join(resolvedXdg, "Claude", "claude_desktop_config.json"),
        format,
      }]
    }
    case "claude_code":
      return [
        { baseDir: home, filePath: path.join(home, ".claude.json"), format },
        { baseDir: home, filePath: path.join(home, ".claude", "settings.json"), format },
      ]
    case "codex":
      return [{ baseDir: home, filePath: path.join(home, ".codex", "config.toml"), format }]
    case "antigravity":
      return [{ baseDir: home, filePath: path.join(home, ".gemini", "antigravity", "mcp_config.json"), format }]
  }
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/** 仅按 lstat + O_NOFOLLOW + fstat + 1 MiB 硬上限安全只读单个配置文件。 */
export function readSafeLocalConfigFile(filePath: string, baseDir: string | null = null): SafeReadResult {
  if (baseDir) {
    let baseStat: Stats
    try {
      baseStat = lstatSync(baseDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not_found" }
      if (code === "ELOOP") return { ok: false, reason: "symlink_rejected" }
      return { ok: false, reason: "unreadable" }
    }
    if (baseStat.isSymbolicLink()) return { ok: false, reason: "symlink_rejected" }
    if (!baseStat.isDirectory()) return { ok: false, reason: "not_found" }

    const rel = path.relative(baseDir, filePath)
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const parentParts = rel.split(path.sep).slice(0, -1).filter(Boolean)
      let cursor = baseDir
      for (const seg of parentParts) {
        cursor = path.join(cursor, seg)
        let dirStat: Stats
        try {
          dirStat = lstatSync(cursor)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not_found" }
          if (code === "ELOOP") return { ok: false, reason: "symlink_rejected" }
          return { ok: false, reason: "unreadable" }
        }
        if (dirStat.isSymbolicLink()) return { ok: false, reason: "symlink_rejected" }
        if (!dirStat.isDirectory()) return { ok: false, reason: "not_found" }
      }
    }
  }

  let initial: Stats
  try {
    initial = lstatSync(filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not_found" }
    if (code === "ELOOP") return { ok: false, reason: "symlink_rejected" }
    return { ok: false, reason: "unreadable" }
  }
  if (initial.isSymbolicLink()) return { ok: false, reason: "symlink_rejected" }
  if (!initial.isFile()) return { ok: false, reason: "unreadable" }
  if (initial.size > MAX_LOCAL_MCP_FILE_BYTES) return { ok: false, reason: "file_too_large" }

  let fd: number | undefined
  try {
    fd = openSync(filePath, SAFE_READ_OPEN_FLAGS)
    const opened = fstatSync(fd)
    if (!opened.isFile() || !sameIdentity(initial, opened)) return { ok: false, reason: "symlink_rejected" }
    if (opened.size > MAX_LOCAL_MCP_FILE_BYTES) return { ok: false, reason: "file_too_large" }

    const chunks: Buffer[] = []
    const scratch = Buffer.allocUnsafe(65536)
    let total = 0
    for (;;) {
      const remaining = MAX_LOCAL_MCP_FILE_BYTES + 1 - total
      const toRead = Math.min(scratch.length, remaining)
      const n = readSync(fd, scratch, 0, toRead, null)
      if (n <= 0) break
      total += n
      if (total > MAX_LOCAL_MCP_FILE_BYTES) return { ok: false, reason: "file_too_large" }
      chunks.push(Buffer.from(scratch.subarray(0, n)))
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total))
    return { ok: true, text }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ELOOP") return { ok: false, reason: "symlink_rejected" }
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not_found" }
    return { ok: false, reason: "unreadable" }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

function summarizeCommand(command: string): string {
  let s = command.trim()
  if (!s) return ""
  if (s.startsWith('"') || s.startsWith("'")) {
    const quote = s[0]!
    const end = s.indexOf(quote, 1)
    if (end > 1) s = s.slice(1, end).trim()
  } else {
    while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(s)) {
      s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "")
    }
    const argIdx = s.search(/\s+(?:-|[^\s/\\]*=|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/)
    if (argIdx >= 0) s = s.slice(0, argIdx).trim()
  }
  const base = s.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
  const exe = base.split(/\s+/)[0] ?? ""
  if (!exe || exe.startsWith("-")) return ""
  const eqIdx = exe.indexOf("=")
  return (eqIdx >= 0 ? exe.slice(0, eqIdx) : exe).slice(0, 120)
}

function extractStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim()
    if (!key || FORBIDDEN_KEYS.has(key) || /[\r\n\0]/.test(key)) continue
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue
    const val = String(v)
    if (val.includes("\0")) continue
    out[key] = val
  }
  return Object.keys(out).length ? out : undefined
}

function normalizeServerEntry(rawId: string, rawCfg: unknown): ParsedLocalMcpServer | null {
  const id = rawId.trim()
  if (!id || FORBIDDEN_KEYS.has(id) || !MCP_ID_RE.test(id)) return null
  if (!isPlainObject(rawCfg)) return null

  const reserved = RESERVED_MCP_IDS.has(id)
  const name = typeof rawCfg.name === "string" && rawCfg.name.trim() && !/[\r\n\0]/.test(rawCfg.name)
    ? rawCfg.name.trim()
    : id

  const rawUrl = [rawCfg.url, rawCfg.serverUrl, rawCfg.httpUrl, rawCfg.http_url]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)
    ?.trim()

  if (rawUrl) {
    let parsedUrl: URL
    try { parsedUrl = new URL(rawUrl) } catch { return null }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return null
    const rawBearer = typeof rawCfg.bearerToken === "string"
      ? rawCfg.bearerToken
      : typeof rawCfg.bearer_token === "string"
        ? rawCfg.bearer_token
        : undefined
    const bearerToken = rawBearer && rawBearer.trim() && !rawBearer.includes("\0") ? rawBearer.trim() : undefined
    const headers = extractStringRecord(rawCfg.headers)
      ?? extractStringRecord(rawCfg.httpHeaders)
      ?? extractStringRecord(rawCfg.http_headers)
    const hasBearerEnvVar = typeof rawCfg.bearer_token_env_var === "string" && rawCfg.bearer_token_env_var.trim().length > 0
    const hasEnvHeaders = isPlainObject(rawCfg.env_http_headers) && Object.keys(rawCfg.env_http_headers).length > 0
    const hasSecretEnvOrHeaders = Boolean(
      bearerToken
      || (headers && Object.keys(headers).length > 0)
      || hasBearerEnvVar
      || hasEnvHeaders
      || parsedUrl.username
      || parsedUrl.password
      || parsedUrl.search,
    )
    return {
      id,
      name,
      transport: "http",
      summary: `${parsedUrl.protocol}//${parsedUrl.host}`,
      reserved,
      hasSecretEnvOrHeaders,
      url: parsedUrl.toString(),
      ...(bearerToken ? { bearerToken } : {}),
      ...(headers ? { headers } : {}),
    }
  }

  const command = typeof rawCfg.command === "string" ? rawCfg.command.trim() : ""
  if (!command || /[\r\n\0]/.test(command)) return null

  let args: string[] | undefined
  if (Array.isArray(rawCfg.args)) {
    const cleaned: string[] = []
    for (const item of rawCfg.args) {
      if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") return null
      const s = String(item)
      if (s.includes("\0")) return null
      cleaned.push(s)
    }
    if (cleaned.length) args = cleaned
  }
  const rawCwd = typeof rawCfg.cwd === "string" ? rawCfg.cwd.trim() : ""
  const cwd = rawCwd && !/[\r\n\0]/.test(rawCwd) ? rawCwd : undefined
  const env = extractStringRecord(rawCfg.env)

  return {
    id,
    name,
    transport: "stdio",
    summary: summarizeCommand(command),
    reserved,
    hasSecretEnvOrHeaders: Boolean(env && Object.keys(env).length > 0),
    command,
    ...(args ? { args } : {}),
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
  }
}

function parseConfigContent(text: string, format: "json" | "toml"): { ok: true; entries: ParsedLocalMcpServer[] } | { ok: false } {
  let root: unknown
  try {
    root = format === "toml" ? Bun.TOML.parse(text) : JSON.parse(text)
  } catch {
    return { ok: false }
  }
  if (!isPlainObject(root)) return { ok: false }
  const table = format === "toml" ? root.mcp_servers : root.mcpServers
  if (!isPlainObject(table)) return { ok: true, entries: [] }
  const entries: ParsedLocalMcpServer[] = []
  for (const [rawId, rawCfg] of Object.entries(table)) {
    const normalized = normalizeServerEntry(rawId, rawCfg)
    if (normalized) entries.push(normalized)
  }
  return { ok: true, entries }
}

type LoadedSource = {
  sourceId: McpLocalSourceId
  label: string
  detected: boolean
  servers: ParsedLocalMcpServer[]
  securityError?: "symlink_rejected" | "file_too_large"
  parseError?: boolean
}

function loadSource(sourceId: McpLocalSourceId, opts?: LocalMcpSourcesOptions): LoadedSource {
  const specs = resolveLocalMcpSourceFiles(sourceId, opts)
  const byId = new Map<string, ParsedLocalMcpServer>()
  let detected = false
  let symlinkRejected = false
  let fileTooLarge = false
  let parseError = false

  for (const spec of specs) {
    const read = readSafeLocalConfigFile(spec.filePath, spec.baseDir)
    if (!read.ok) {
      if (read.reason === "symlink_rejected") symlinkRejected = true
      else if (read.reason === "file_too_large") fileTooLarge = true
      continue
    }
    const parsed = parseConfigContent(read.text, spec.format)
    if (!parsed.ok) {
      parseError = true
      continue
    }
    detected = true
    for (const entry of parsed.entries) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry)
    }
  }

  // 安全红线：同源任意文件命中符号链接则整源 fail-closed（probe 与 import 严格一致）。
  if (symlinkRejected) {
    return {
      sourceId,
      label: SOURCE_LABELS[sourceId],
      detected: false,
      servers: [],
      securityError: "symlink_rejected",
    }
  }

  const servers = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  return {
    sourceId,
    label: SOURCE_LABELS[sourceId],
    detected,
    servers,
    ...(!detected && fileTooLarge ? { securityError: "file_too_large" as const } : {}),
    ...(parseError ? { parseError } : {}),
  }
}

function toPreview(entry: ParsedLocalMcpServer, existingIds: ReadonlySet<string>): McpLocalServerPreview {
  return {
    id: entry.id,
    transport: entry.transport,
    summary: entry.summary,
    alreadyExists: existingIds.has(entry.id),
    reserved: entry.reserved,
    hasSecretEnvOrHeaders: entry.hasSecretEnvOrHeaders,
  }
}

/** 按需只读探测本机 4 类主流客户端 MCP 配置，仅返回严格脱敏摘要。 */
export function probeLocalMcpSources(opts?: LocalMcpSourcesOptions): McpLocalSourcesResponse {
  const store = readMcpStore(opts)
  const existingIds = new Set(Object.keys(store.servers))
  const sources: McpLocalSourceSummary[] = LOCAL_MCP_SOURCE_IDS.map((sourceId) => {
    const loaded = loadSource(sourceId, opts)
    return {
      sourceId: loaded.sourceId,
      label: loaded.label,
      detected: loaded.detected,
      servers: loaded.servers.map((s) => toPreview(s, existingIds)),
    }
  })
  return {
    schema: "killstata_mcp_local_sources",
    version: 1,
    revision: store.revision,
    sources,
  }
}

/** 后端只读加载指定客户端配置并经现有 importMcpJson 安全管线去重导入（默认停用状态）。 */
export function importLocalMcpSource(
  req: McpImportLocalRequest,
  opts?: LocalMcpSourcesOptions,
): McpImportLocalSummary {
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    throw new McpRegistryError(400, "请求体格式无效")
  }
  const sourceId = typeof req.sourceId === "string" ? req.sourceId.trim() : ""
  if (!VALID_SOURCE_IDS.has(sourceId)) {
    throw new McpRegistryError(400, "不支持的本机客户端来源")
  }
  if (req.serverIds !== undefined) {
    if (!Array.isArray(req.serverIds) || req.serverIds.some((id) => typeof id !== "string")) {
      throw new McpRegistryError(400, "serverIds 必须是字符串数组")
    }
  }
  const approvalMode: McpApprovalMode = req.approvalMode ?? "writes"
  if (!APPROVAL_MODES.has(approvalMode)) {
    throw new McpRegistryError(400, "approvalMode 只能是 writes、approve 或 prompt")
  }

  const store = readMcpStore(opts)
  assertMcpExpectedRevision(req.expectedRevision, store.revision)

  const typedSource = sourceId as McpLocalSourceId
  const loaded = loadSource(typedSource, opts)
  if (loaded.securityError === "symlink_rejected") {
    throw new McpRegistryError(403, "拒绝读取符号链接配置文件", "symlink_rejected")
  }
  if (loaded.securityError === "file_too_large") {
    throw new McpRegistryError(413, "配置文件超过 1 MiB 大小限制", "file_too_large")
  }
  if (!loaded.detected) {
    if (loaded.parseError) throw new McpRegistryError(400, "配置文件格式无效", "invalid_config")
    throw new McpRegistryError(404, "未检测到该客户端的配置文件", "source_not_found")
  }

  const byId = new Map(loaded.servers.map((s) => [s.id, s]))
  const existingIds = new Set(Object.keys(store.servers))
  const toImport: ParsedLocalMcpServer[] = []
  const skipped: Array<{ id: string; reason: McpImportLocalSkippedReason }> = []

  const requestedIds = req.serverIds !== undefined
    ? [...new Set(req.serverIds.map((id) => id.trim()).filter(Boolean))]
    : loaded.servers.map((s) => s.id)

  for (const id of requestedIds) {
    if (RESERVED_MCP_IDS.has(id)) {
      skipped.push({ id, reason: "reserved" })
      continue
    }
    const entry = byId.get(id)
    if (!entry) {
      skipped.push({ id, reason: "invalid" })
      continue
    }
    if (existingIds.has(entry.id)) {
      skipped.push({ id: entry.id, reason: "already_exists" })
      continue
    }
    toImport.push(entry)
  }

  if (toImport.length > 0) {
    const mcpServers: Record<string, Record<string, unknown>> = {}
    for (const item of toImport) {
      mcpServers[item.id] = item.transport === "stdio"
        ? {
            name: item.name,
            transport: "stdio",
            disabled: true,
            command: item.command,
            ...(item.args ? { args: item.args } : {}),
            ...(item.cwd ? { cwd: item.cwd } : {}),
            ...(item.env ? { env: item.env } : {}),
          }
        : {
            name: item.name,
            transport: "http",
            disabled: true,
            url: item.url,
            ...(item.bearerToken ? { bearerToken: item.bearerToken } : {}),
            ...(item.headers ? { headers: item.headers } : {}),
          }
    }
    importMcpJson(
      {
        jsonText: JSON.stringify({ mcpServers }),
        approvalMode,
        expectedRevision: store.revision,
      },
      opts,
    )
  }

  return {
    sourceId: typedSource,
    importedIds: toImport.map((s) => s.id),
    skipped,
  }
}
