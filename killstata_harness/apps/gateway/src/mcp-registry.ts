// MCP 服务器注册表：管理全局 MCP 服务器配置持久化、密钥脱敏、JSON 导入及 Codex config.toml 渲染。
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type {
  McpApprovalMode,
  McpConnectionState,
  McpImportJsonRequest,
  McpServerUpsertRequest,
  McpServerView,
  McpToolSummary,
  McpTransportKind,
} from "../../../packages/contract/src"
import { paths } from "./config"
import { atomicWriteFileSync } from "./lib/file-safety"

export class McpRegistryError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly currentRevision?: number,
  ) {
    super(message)
  }
}

export const MCP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const RESERVED_MCP_IDS = new Set(["adapter", "codex_apps", "kausal_stata", "kausal_r"])
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"])
export const SECRET_MASK = "••••••••"
const APPROVAL_MODES = new Set<McpApprovalMode>(["writes", "approve", "prompt"])

export type StoredMcpServer = {
  id: string
  name: string
  transport: McpTransportKind
  enabled: boolean
  approvalMode: McpApprovalMode
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  bearerToken?: string
  headers?: Record<string, string>
  updatedAt: number
}

export type McpRuntimeStatus = {
  status: McpConnectionState
  statusError?: string
  tools?: McpToolSummary[]
}

type StoredMcpFile = {
  version: 1
  revision: number
  servers: Record<string, StoredMcpServer>
}

export type McpRegistryOpts = { dataDir?: string }

function storePath(opts?: McpRegistryOpts): string {
  return path.join(opts?.dataDir ?? paths.data, "mcp-servers.json")
}

function writePrivateJson(filePath: string, data: unknown) {
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 })
}

export function assertMcpExpectedRevision(expectedRevision: unknown, currentRevision: number): void {
  if (expectedRevision === undefined) return
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new McpRegistryError(400, "expectedRevision 必须是非负整数")
  }
  if (expectedRevision !== currentRevision) {
    throw new McpRegistryError(409, "内容已被其他窗口更新，请刷新后再保存", "revision_conflict", currentRevision)
  }
}

export function readMcpStore(opts?: McpRegistryOpts): StoredMcpFile {
  const file = storePath(opts)
  try {
    if (!existsSync(file)) return { version: 1, revision: 0, servers: {} }
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const revision = typeof raw?.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
      ? raw.revision
      : 0
    const servers: Record<string, StoredMcpServer> = {}
    if (raw?.servers && typeof raw.servers === "object" && !Array.isArray(raw.servers)) {
      for (const [id, entry] of Object.entries(raw.servers)) {
        if (!MCP_ID_RE.test(id) || RESERVED_MCP_IDS.has(id) || FORBIDDEN_RECORD_KEYS.has(id)) continue
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
        const s = entry as StoredMcpServer
        if (s.transport !== "stdio" && s.transport !== "http") continue
        servers[id] = { ...s, id }
      }
    }
    return { version: 1, revision, servers }
  } catch {
    return { version: 1, revision: 0, servers: {} }
  }
}

function saveMcpStore(store: StoredMcpFile, opts?: McpRegistryOpts) {
  writePrivateJson(storePath(opts), store)
}

export function listConfiguredMcpIds(opts?: McpRegistryOpts): string[] {
  return Object.keys(readMcpStore(opts).servers).sort()
}

function validateId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : ""
  if (!MCP_ID_RE.test(id) || FORBIDDEN_RECORD_KEYS.has(id)) throw new McpRegistryError(400, "MCP 服务器 ID 只能包含字母、数字、下划线和连字符（1-64 字符）")
  if (RESERVED_MCP_IDS.has(id)) throw new McpRegistryError(400, `MCP 服务器 ID 不能使用保留名称：${id}`)
  return id
}

function validateStringRecord(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new McpRegistryError(400, `${label} 必须是键值对对象`)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim()
    if (!key || /[\r\n\0]/.test(key) || FORBIDDEN_RECORD_KEYS.has(key)) throw new McpRegistryError(400, `${label} 包含非法键名`)
    if (typeof v !== "string" || v.includes("\0")) throw new McpRegistryError(400, `${label}.${key} 必须是字符串`)
    out[key] = v
  }
  return out
}

function mergeMaskedRecord(
  incoming: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
  keepExisting: boolean,
): Record<string, string> | undefined {
  if (incoming === undefined) return keepExisting ? existing : undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(incoming)) {
    if (v === SECRET_MASK && keepExisting && existing && Object.hasOwn(existing, k)) {
      out[k] = existing[k]!
    } else if (v !== SECRET_MASK) {
      out[k] = v
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** 脱敏向前端展示的 MCP HTTP URL：剥离 userinfo、查询参数与片段，保留可编辑的 origin + pathname。 */
export function redactMcpUrlForView(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
      return parsed.toString()
    }
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return rawUrl
  }
}

export function toMcpServerView(server: StoredMcpServer, runtime?: McpRuntimeStatus): McpServerView {
  const envKeys = server.env ? Object.keys(server.env).sort() : undefined
  const envMasked = server.env ? Object.fromEntries(envKeys!.map((k) => [k, SECRET_MASK])) : undefined
  const headerKeys = server.headers ? Object.keys(server.headers).sort() : undefined
  const headersMasked = server.headers ? Object.fromEntries(headerKeys!.map((k) => [k, SECRET_MASK])) : undefined
  const status: McpConnectionState = !server.enabled ? "disabled" : (runtime?.status ?? "idle")
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    approvalMode: server.approvalMode,
    ...(server.command !== undefined ? { command: server.command } : {}),
    ...(server.args !== undefined ? { args: server.args } : {}),
    ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
    ...(envKeys?.length ? { envKeys, envMasked } : {}),
    ...(server.url !== undefined ? { url: redactMcpUrlForView(server.url) } : {}),
    ...(server.transport === "http" ? { hasBearerToken: Boolean(server.bearerToken) } : {}),
    ...(headerKeys?.length ? { headerKeys, headersMasked } : {}),
    status,
    ...(runtime?.statusError ? { statusError: runtime.statusError } : {}),
    tools: runtime?.tools ?? [],
    updatedAt: server.updatedAt,
  }
}

export function listMcpServers(
  runtimeStatuses: Record<string, McpRuntimeStatus> = {},
  opts?: McpRegistryOpts,
): McpServerView[] {
  const store = readMcpStore(opts)
  return Object.values(store.servers)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((s) => toMcpServerView(s, runtimeStatuses[s.id]))
}

function buildStoredMcpServer(
  req: McpServerUpsertRequest,
  existing: StoredMcpServer | undefined,
): StoredMcpServer {
  const rawId = req.id?.trim() || req.name?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
  const id = validateId(rawId)
  const keepExisting = req.keepExistingSecrets !== false
  const name = String(req.name ?? id).trim() || id
  if (req.transport !== "stdio" && req.transport !== "http") {
    throw new McpRegistryError(400, "transport 只能是 stdio 或 http")
  }
  const approvalMode: McpApprovalMode = req.approvalMode ?? existing?.approvalMode ?? "writes"
  if (!APPROVAL_MODES.has(approvalMode)) {
    throw new McpRegistryError(400, "approvalMode 只能是 writes、approve 或 prompt")
  }
  const enabled = req.enabled ?? existing?.enabled ?? true

  if (req.transport === "stdio") {
    const command = String(req.command ?? "").trim()
    if (!command || /[\r\n\0]/.test(command)) throw new McpRegistryError(400, "stdio 模式必须提供合法 command")
    let args: string[] | undefined
    if (req.args !== undefined) {
      if (!Array.isArray(req.args) || req.args.some((a) => typeof a !== "string" || a.includes("\0"))) {
        throw new McpRegistryError(400, "args 必须是字符串数组")
      }
      args = req.args
    }
    const cwd = req.cwd?.trim() || undefined
    if (cwd && /[\r\n\0]/.test(cwd)) throw new McpRegistryError(400, "cwd 路径无效")
    const incomingEnv = validateStringRecord(req.env, "env")
    const env = mergeMaskedRecord(incomingEnv, existing?.env, keepExisting)
    return {
      id,
      name,
      transport: "stdio",
      enabled: Boolean(enabled),
      approvalMode,
      command,
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      updatedAt: Date.now(),
    }
  }

  const urlStr = String(req.url ?? "").trim()
  let parsedUrl: URL
  try { parsedUrl = new URL(urlStr) } catch { throw new McpRegistryError(400, "http 模式必须提供合法 URL") }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new McpRegistryError(400, "MCP URL 仅支持 http:// 或 https://")
  }
  const normalizedIncomingUrl = parsedUrl.toString()
  const preservedUrl = keepExisting
    && existing?.transport === "http"
    && existing.url
    && !parsedUrl.username
    && !parsedUrl.password
    && !parsedUrl.search
    && !parsedUrl.hash
    && normalizedIncomingUrl === redactMcpUrlForView(existing.url)
    ? existing.url
    : normalizedIncomingUrl
  let bearerToken: string | undefined
  if (req.clearBearerToken) {
    bearerToken = undefined
  } else if (req.bearerToken === undefined) {
    bearerToken = keepExisting ? existing?.bearerToken : undefined
  } else if (req.bearerToken === SECRET_MASK) {
    bearerToken = keepExisting ? existing?.bearerToken : undefined
  } else {
    bearerToken = req.bearerToken.trim() || undefined
  }
  const incomingHeaders = validateStringRecord(req.headers, "headers")
  const headers = mergeMaskedRecord(incomingHeaders, existing?.headers, keepExisting)
  return {
    id,
    name,
    transport: "http",
    enabled: Boolean(enabled),
    approvalMode,
    url: preservedUrl,
    ...(bearerToken ? { bearerToken } : {}),
    ...(headers ? { headers } : {}),
    updatedAt: Date.now(),
  }
}

export function upsertMcpServer(
  req: McpServerUpsertRequest,
  opts?: McpRegistryOpts,
): McpServerView {
  const store = readMcpStore(opts)
  assertMcpExpectedRevision(req.expectedRevision, store.revision)
  const rawId = req.id?.trim() || req.name?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
  const id = validateId(rawId)
  const next = buildStoredMcpServer({ ...req, id }, Object.hasOwn(store.servers, id) ? store.servers[id] : undefined)
  store.servers[next.id] = next
  store.revision += 1
  saveMcpStore(store, opts)
  return toMcpServerView(next)
}

export function deleteMcpServer(
  id: string,
  opts?: McpRegistryOpts & { expectedRevision?: number },
): void {
  const validId = validateId(id)
  const store = readMcpStore(opts)
  assertMcpExpectedRevision(opts?.expectedRevision, store.revision)
  if (!store.servers[validId]) throw new McpRegistryError(404, `找不到 MCP 服务器：${validId}`)
  delete store.servers[validId]
  store.revision += 1
  saveMcpStore(store, opts)
}

export function importMcpJson(req: McpImportJsonRequest, opts?: McpRegistryOpts): McpServerView[] {
  if (typeof req.jsonText !== "string" || !req.jsonText.trim()) {
    throw new McpRegistryError(400, "JSON 内容不能为空")
  }
  let parsed: unknown
  try { parsed = JSON.parse(req.jsonText) } catch { throw new McpRegistryError(400, "JSON 格式无效") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpRegistryError(400, "JSON 根节点必须是对象")
  }
  const obj = parsed as Record<string, unknown>
  const entries = (obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers))
    ? (obj.mcpServers as Record<string, unknown>)
    : obj
  const ids = Object.keys(entries)
  if (!ids.length) throw new McpRegistryError(400, "未在 JSON 中找到任何 MCP 服务器定义")

  const store = readMcpStore(opts)
  assertMcpExpectedRevision(req.expectedRevision, store.revision)

  const staged: StoredMcpServer[] = []
  for (const [id, rawCfg] of Object.entries(entries)) {
    if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) {
      throw new McpRegistryError(400, `服务器 ${id} 配置无效`)
    }
    const cfg = rawCfg as Record<string, unknown>
    const isHttp = typeof cfg.url === "string" && cfg.url.trim().length > 0
    const transport: McpTransportKind = cfg.transport === "http" || isHttp ? "http" : "stdio"
    const existing = Object.hasOwn(store.servers, id) ? store.servers[id] : undefined
    const next = buildStoredMcpServer({
      id,
      name: typeof cfg.name === "string" && cfg.name.trim() ? cfg.name : id,
      transport,
      enabled: cfg.disabled === true ? false : (typeof cfg.enabled === "boolean" ? cfg.enabled : true),
      approvalMode: (typeof cfg.approvalMode === "string" && APPROVAL_MODES.has(cfg.approvalMode as McpApprovalMode))
        ? (cfg.approvalMode as McpApprovalMode)
        : (req.approvalMode ?? "writes"),
      ...(transport === "stdio"
        ? {
            command: typeof cfg.command === "string" ? cfg.command : "",
            args: Array.isArray(cfg.args) ? cfg.args.map(String) : undefined,
            cwd: typeof cfg.cwd === "string" ? cfg.cwd : undefined,
            env: cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
              ? Object.fromEntries(Object.entries(cfg.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
              : undefined,
          }
        : {
            url: typeof cfg.url === "string" ? cfg.url : "",
            bearerToken: typeof cfg.bearerToken === "string" ? cfg.bearerToken : undefined,
            headers: cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
              ? Object.fromEntries(Object.entries(cfg.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
              : undefined,
          }),
    }, existing)
    staged.push(next)
  }

  for (const server of staged) {
    store.servers[server.id] = server
  }
  store.revision += 1
  saveMcpStore(store, opts)
  return staged.map((s) => toMcpServerView(s))
}

const q = (s: string) => JSON.stringify(s)

/** 渲染已启用的 MCP 服务器为 Codex config.toml 片段（严禁修改 permissions.research.network）。 */
export function renderMcpServersToml(opts?: McpRegistryOpts): string {
  const store = readMcpStore(opts)
  const enabled = Object.values(store.servers)
    .filter((s) => s.enabled)
    .sort((a, b) => a.id.localeCompare(b.id))
  if (!enabled.length) return ""
  const blocks: string[] = []
  for (const s of enabled) {
    const lines: string[] = [`[mcp_servers.${s.id}]`, `default_tools_approval_mode = ${q(s.approvalMode)}`]
    if (s.transport === "stdio") {
      lines.push(`command = ${q(s.command ?? "")}`)
      if (s.args?.length) lines.push(`args = [${s.args.map(q).join(", ")}]`)
      if (s.cwd) lines.push(`cwd = ${q(s.cwd)}`)
      if (s.env && Object.keys(s.env).length) {
        lines.push(`env = { ${Object.entries(s.env).map(([k, v]) => `${q(k)} = ${q(v)}`).join(", ")} }`)
      }
    } else {
      lines.push(`url = ${q(s.url ?? "")}`)
      const hdrs: Record<string, string> = { ...(s.headers ?? {}) }
      if (s.bearerToken && !Object.keys(hdrs).some((k) => k.toLowerCase() === "authorization")) {
        hdrs.Authorization = `Bearer ${s.bearerToken}`
      }
      if (Object.keys(hdrs).length) {
        lines.push(`http_headers = { ${Object.entries(hdrs).map(([k, v]) => `${q(k)} = ${q(v)}`).join(", ")} }`)
      }
    }
    blocks.push(lines.join("\n"))
  }
  return `\n${blocks.join("\n\n")}\n`
}
