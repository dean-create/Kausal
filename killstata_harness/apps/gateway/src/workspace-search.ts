import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, type Dirent } from "node:fs"
import path from "node:path"
import type { ThreadProfile, ThreadSummary, WorkspaceInfo, WorkspaceSearchHit, WorkspaceSearchMatchKind, WorkspaceSearchResponse } from "../../../packages/contract/src"
import { SAFE_READ_OPEN_FLAGS } from "./lib/file-safety"
import { redact } from "./redact"
import { readThreadProfile } from "./thread-profiles"
import { validWorkspaceId, type WorkspacePaths } from "./workspaces"

const MAX_QUERY_CHARS = 500
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 50
const MAX_WORKSPACES = 500
const MAX_WORKSPACE_JSON_BYTES = 64 * 1024
const MAX_INDEX_BYTES = 4 * 1024 * 1024
const MAX_ROLLOUT_BYTES = 16 * 1024 * 1024
const MAX_ROLLOUT_FILES_PER_WS = 200
const MAX_SESSION_WALK_DEPTH = 5
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ROLLOUT_FILE_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

export class WorkspaceSearchError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = "WorkspaceSearchError"
  }
}

function readSafeTextFile(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) return null
    fd = openSync(filePath, SAFE_READ_OPEN_FLAGS)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size <= 0 || opened.size > maxBytes) return null
    const buf = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset)
      if (n <= 0) break
      offset += n
    }
    if (offset !== opened.size) return null
    return new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, offset))
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

function buildSnippet(text: string, needle: string): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= 160) return redact(clean, [])
  const idx = clean.toLowerCase().indexOf(needle)
  if (idx < 0) return redact(clean.slice(0, 160) + "…", [])
  const start = Math.max(0, idx - 48)
  const end = Math.min(clean.length, idx + needle.length + 96)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < clean.length ? "…" : ""
  return redact(`${prefix}${clean.slice(start, end)}${suffix}`, [])
}

function collectRolloutFiles(sessionsRoot: string): Array<{ threadId: string; fullPath: string; mtimeMs: number }> {
  const out: Array<{ threadId: string; fullPath: string; mtimeMs: number }> = []
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SESSION_WALK_DEPTH || out.length >= MAX_ROLLOUT_FILES_PER_WS) return
    let entries
    try {
      const st = lstatSync(dir)
      if (st.isSymbolicLink() || !st.isDirectory()) return
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_ROLLOUT_FILES_PER_WS) break
      if (entry.name.startsWith(".") || entry.name === "archived_sessions" || entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const match = ROLLOUT_FILE_RE.exec(entry.name)
      if (!match) continue
      try {
        const st = lstatSync(full)
        if (!st.isSymbolicLink() && st.isFile()) {
          out.push({ threadId: match[1]!.toLowerCase(), fullPath: full, mtimeMs: st.mtimeMs })
        }
      } catch {}
    }
  }
  walk(sessionsRoot, 0)
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out
}

function extractRolloutMessages(rawText: string): Array<{ kind: "user_message" | "agent_message"; text: string }> {
  const primary: Array<{ kind: "user_message" | "agent_message"; text: string }> = []
  const fallbackAssistant: Array<{ kind: "user_message" | "agent_message"; text: string }> = []
  let hasAgentMsg = false
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: any
    try { obj = JSON.parse(line) } catch { continue }
    if (!obj || typeof obj !== "object") continue
    if (obj.type === "event_msg" && obj.payload && typeof obj.payload === "object") {
      if (obj.payload.type === "user_message" && typeof obj.payload.message === "string" && obj.payload.message.trim()) {
        primary.push({ kind: "user_message", text: obj.payload.message })
      } else if (obj.payload.type === "agent_message" && typeof obj.payload.message === "string" && obj.payload.message.trim()) {
        hasAgentMsg = true
        primary.push({ kind: "agent_message", text: obj.payload.message })
      }
      continue
    }
    if (obj.type === "response_item" && obj.payload?.type === "message" && obj.payload?.role === "assistant") {
      const content = obj.payload.content
      if (Array.isArray(content)) {
        const txt = content
          .map((part: any) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
          .join("")
          .trim()
        if (txt) fallbackAssistant.push({ kind: "agent_message", text: txt })
      }
    }
  }
  return hasAgentMsg ? primary : [...primary, ...fallbackAssistant]
}

/** 零进程启动地从磁盘读取指定工作区的线程摘要（供批量 threads-summary 使用，不触发 codex app-server 启动）。 */
export function listWorkspaceThreadsFromDisk(w: WorkspacePaths): ThreadSummary[] {
  const codexHome = w.codexHome
  try {
    const chStat = lstatSync(codexHome)
    if (chStat.isSymbolicLink() || !chStat.isDirectory()) return []
  } catch {
    return []
  }
  const titleByThread = new Map<string, { title: string; updatedAt: number }>()
  const indexText = readSafeTextFile(path.join(codexHome, "session_index.jsonl"), MAX_INDEX_BYTES)
  if (indexText) {
    for (const line of indexText.split(/\r?\n/)) {
      if (!line.trim()) continue
      let row: any
      try { row = JSON.parse(line) } catch { continue }
      if (row && typeof row.id === "string" && UUID_RE.test(row.id) && typeof row.thread_name === "string") {
        const ts = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN
        titleByThread.set(row.id.toLowerCase(), {
          title: redact(row.thread_name, []),
          updatedAt: Number.isFinite(ts) ? ts : 0,
        })
      }
    }
  }
  const rolloutFiles = collectRolloutFiles(path.join(codexHome, "sessions"))
  const threads: ThreadSummary[] = []
  const seen = new Set<string>()
  for (const rf of rolloutFiles) {
    if (seen.has(rf.threadId)) continue
    seen.add(rf.threadId)
    const indexed = titleByThread.get(rf.threadId)
    const title = indexed?.title?.trim() || "新研究"
    const updatedAt = Math.max(indexed?.updatedAt ?? 0, Math.trunc(rf.mtimeMs))
    let profile: ThreadProfile | undefined
    try { profile = readThreadProfile(w, rf.threadId) } catch {}
    threads.push({ id: rf.threadId, title, updatedAt, ...(profile ? { profile } : {}) })
  }
  threads.sort((a, b) => b.updatedAt - a.updatedAt)
  return threads
}

export function searchWorkspaces(
  dataRoot: string,
  rawQuery: string,
  options: { limit?: number } = {},
): WorkspaceSearchResponse {
  if (typeof rawQuery !== "string") throw new WorkspaceSearchError(400, "search_invalid_query", "搜索关键词无效")
  if (rawQuery.length > MAX_QUERY_CHARS) throw new WorkspaceSearchError(400, "search_query_too_long", "搜索关键词过长")
  const query = rawQuery.trim()
  if (!query) throw new WorkspaceSearchError(400, "search_invalid_query", "搜索关键词不能为空")

  const limit = options.limit ?? DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new WorkspaceSearchError(400, "search_invalid_limit", "limit 必须是 1 至 100 的整数")
  }

  const needle = query.toLowerCase()
  const wsRoot = path.join(dataRoot, "workspaces")
  if (!existsSync(wsRoot)) {
    return { schema: "killstata_workspace_search", version: 1, query, total: 0, truncated: false, results: [] }
  }
  try {
    const st = lstatSync(wsRoot)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { schema: "killstata_workspace_search", version: 1, query, total: 0, truncated: false, results: [] }
    }
  } catch {
    return { schema: "killstata_workspace_search", version: 1, query, total: 0, truncated: false, results: [] }
  }

  const hits: WorkspaceSearchHit[] = []
  let wsEntries: Dirent[]
  try { wsEntries = readdirSync(wsRoot, { withFileTypes: true }) } catch { wsEntries = [] }

  let scannedWorkspaces = 0
  for (const entry of wsEntries) {
    if (scannedWorkspaces >= MAX_WORKSPACES) break
    if (!validWorkspaceId(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue
    scannedWorkspaces++

    const wsDir = path.join(wsRoot, entry.name)
    const wsJsonText = readSafeTextFile(path.join(wsDir, "workspace.json"), MAX_WORKSPACE_JSON_BYTES)
    if (!wsJsonText) continue
    let wsInfo: WorkspaceInfo
    try { wsInfo = JSON.parse(wsJsonText) as WorkspaceInfo } catch { continue }
    if (!wsInfo || typeof wsInfo.name !== "string" || wsInfo.id !== entry.name) continue

    const wsName = wsInfo.name
    const safeWsName = redact(wsName, [])
    const wsUpdatedAt = typeof wsInfo.createdAt === "number" && Number.isFinite(wsInfo.createdAt) ? wsInfo.createdAt : 0

    if (safeWsName.toLowerCase().includes(needle)) {
      hits.push({
        workspaceId: wsInfo.id,
        workspaceName: safeWsName,
        threadId: null,
        threadTitle: null,
        matchKind: "workspace_name",
        snippet: buildSnippet(safeWsName, needle),
        updatedAt: wsUpdatedAt,
      })
    }

    const codexHome = path.join(wsDir, "codex-home")
    try {
      const chStat = lstatSync(codexHome)
      if (chStat.isSymbolicLink() || !chStat.isDirectory()) continue
    } catch {
      continue
    }
    const titleByThread = new Map<string, { title: string; updatedAt: number }>()
    const indexText = readSafeTextFile(path.join(codexHome, "session_index.jsonl"), MAX_INDEX_BYTES)
    if (indexText) {
      for (const line of indexText.split(/\r?\n/)) {
        if (!line.trim()) continue
        let row: any
        try { row = JSON.parse(line) } catch { continue }
        if (row && typeof row.id === "string" && UUID_RE.test(row.id) && typeof row.thread_name === "string") {
          const ts = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN
          titleByThread.set(row.id.toLowerCase(), {
            title: redact(row.thread_name, []),
            updatedAt: Number.isFinite(ts) ? ts : wsUpdatedAt,
          })
        }
      }
    }

    const matchedTitleThreads = new Set<string>()
    for (const [tid, meta] of titleByThread) {
      if (meta.title.toLowerCase().includes(needle)) {
        matchedTitleThreads.add(tid)
        hits.push({
          workspaceId: wsInfo.id,
          workspaceName: safeWsName,
          threadId: tid,
          threadTitle: meta.title,
          matchKind: "thread_title",
          snippet: buildSnippet(meta.title, needle),
          updatedAt: meta.updatedAt,
        })
      }
    }

    const rolloutFiles = collectRolloutFiles(path.join(codexHome, "sessions"))
    for (const rf of rolloutFiles) {
      const content = readSafeTextFile(rf.fullPath, MAX_ROLLOUT_BYTES)
      if (!content) continue
      const messages = extractRolloutMessages(content)
      if (!messages.length) continue
      const fallbackRaw = messages.find((m) => m.kind === "user_message")?.text.replace(/\s+/g, " ").trim().slice(0, 80) ?? null
      const fallbackTitle = fallbackRaw ? redact(fallbackRaw, []) : null
      const meta = titleByThread.get(rf.threadId)
      const safeThreadTitle = meta?.title ?? fallbackTitle
      const updatedAt = meta?.updatedAt ?? rf.mtimeMs

      if (!matchedTitleThreads.has(rf.threadId) && safeThreadTitle && safeThreadTitle.toLowerCase().includes(needle)) {
        matchedTitleThreads.add(rf.threadId)
        hits.push({
          workspaceId: wsInfo.id,
          workspaceName: safeWsName,
          threadId: rf.threadId,
          threadTitle: safeThreadTitle,
          matchKind: "thread_title",
          snippet: buildSnippet(safeThreadTitle, needle),
          updatedAt,
        })
      }

      for (const msg of messages) {
        const safeMsgText = redact(msg.text, [])
        if (safeMsgText.toLowerCase().includes(needle)) {
          const matchKind: WorkspaceSearchMatchKind = msg.kind
          hits.push({
            workspaceId: wsInfo.id,
            workspaceName: safeWsName,
            threadId: rf.threadId,
            threadTitle: safeThreadTitle,
            matchKind,
            snippet: buildSnippet(safeMsgText, needle),
            updatedAt,
          })
          break
        }
      }
    }
  }

  hits.sort((a, b) => b.updatedAt - a.updatedAt)
  const total = hits.length
  const results = hits.slice(0, limit)
  return {
    schema: "killstata_workspace_search",
    version: 1,
    query: redact(query, []),
    total,
    truncated: total > limit,
    results,
  }
}
