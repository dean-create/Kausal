// 跨平台、有界、引用计数驱动的工作区文件监听管理器：仅在存在活跃 SSE 连接时监听并防抖推送 files.changed。
import { lstatSync, realpathSync, watch, type FSWatcher } from "node:fs"
import { defaultRoots, deniedWithExtra, isDeniedOrAncestor } from "./local-files"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

export type WorkspaceWatcherTarget = { filesChanged(): void }

export type WorkspaceWatcherAcquireOptions = {
  extraDenied?: string[]
}

export type WatchFactory = (
  target: string,
  options: { persistent: boolean; recursive: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => FSWatcher

export type WorkspaceWatcherManagerOptions = {
  debounceMs?: number
  platform?: NodeJS.Platform
  watchImpl?: WatchFactory
}

const DEFAULT_DEBOUNCE_MS = 250
const IGNORED_SEGMENTS = new Set([".git", "node_modules", "__pycache__", ".ds_store", ".ks-meta", "thumbs.db"])

/** 过滤编辑器临时文件、元数据和依赖缓存噪音路径段，防止体检或编辑触发无限事件风暴。 */
export function isIgnoredWatchFilename(filename: string | Buffer | null | undefined): boolean {
  if (filename === null || filename === undefined) return false
  const raw = typeof filename === "string" ? filename : filename.toString("utf8")
  if (!raw) return false
  for (const seg of raw.split(/[/\\]+/)) {
    if (!seg || seg === ".") continue
    const lower = seg.toLowerCase()
    if (IGNORED_SEGMENTS.has(lower)) return true
    if (seg.startsWith("~")) return true
    if (lower.endsWith(".tmp") || lower.endsWith(".swp") || lower.endsWith(".swx")) return true
  }
  return false
}

function resolveWatchableInternalDir(dir: string): string | null {
  try {
    const st = lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    return realpathSync(dir)
  } catch {
    return null
  }
}

function resolveWatchableSourceDir(wp: WorkspacePaths, extraDenied?: string[]): string | null {
  let bound: string | undefined
  try {
    bound = readWorkspaceSourceDir(wp)
  } catch {
    return null
  }
  if (!bound) return null
  try {
    const st = lstatSync(bound)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    const real = realpathSync(bound)
    const roots = defaultRoots()
    if (deniedWithExtra(real, roots, extraDenied)) return null
    if (isDeniedOrAncestor(real, [...roots.denied, ...(extraDenied ?? [])], { home: roots.home })) return null
    return real
  } catch {
    return null
  }
}

type WatchedWorkspaceEntry = {
  refs: number
  notifiers: Map<WorkspaceWatcherTarget, number>
  watchers: Set<FSWatcher>
  timer: ReturnType<typeof setTimeout> | undefined
  closed: boolean
}

export class WorkspaceFileWatcherManager {
  private readonly entries = new Map<string, WatchedWorkspaceEntry>()
  private readonly debounceMs: number
  private readonly platform: NodeJS.Platform
  private readonly watchImpl: WatchFactory

  constructor(options: WorkspaceWatcherManagerOptions = {}) {
    this.debounceMs = Math.max(0, Math.floor(options.debounceMs ?? DEFAULT_DEBOUNCE_MS))
    this.platform = options.platform ?? process.platform
    this.watchImpl = options.watchImpl ?? ((target, opts, listener) => watch(target, opts, listener))
  }

  acquire(
    id: string,
    wp: WorkspacePaths,
    w: WorkspaceWatcherTarget,
    opts?: WorkspaceWatcherAcquireOptions,
  ): () => void {
    let entry = this.entries.get(id)
    if (!entry || entry.closed) {
      entry = {
        refs: 0,
        notifiers: new Map(),
        watchers: new Set(),
        timer: undefined,
        closed: false,
      }
      this.entries.set(id, entry)
      this.attachWorkspaceWatchers(entry, wp, opts?.extraDenied)
    }
    entry.refs += 1
    entry.notifiers.set(w, (entry.notifiers.get(w) ?? 0) + 1)

    let released = false
    const captured = entry
    return () => {
      if (released) return
      released = true
      if (captured.closed || this.entries.get(id) !== captured) return
      captured.refs = Math.max(0, captured.refs - 1)
      const count = captured.notifiers.get(w) ?? 0
      if (count <= 1) captured.notifiers.delete(w)
      else captured.notifiers.set(w, count - 1)
      if (captured.refs <= 0) this.closeEntry(id, captured)
    }
  }

  closeWorkspace(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    this.closeEntry(id, entry)
  }

  closeAll(): void {
    for (const [id, entry] of [...this.entries.entries()]) {
      this.closeEntry(id, entry)
    }
  }

  watchedWorkspaceCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (!entry.closed && entry.watchers.size > 0) count += 1
    }
    return count
  }

  refCount(id: string): number {
    const entry = this.entries.get(id)
    return entry && !entry.closed ? entry.refs : 0
  }

  private attachWorkspaceWatchers(
    entry: WatchedWorkspaceEntry,
    wp: WorkspacePaths,
    extraDenied?: string[],
  ): void {
    const dirs = new Set<string>()
    for (const candidate of [
      resolveWatchableInternalDir(wp.outputs),
      resolveWatchableInternalDir(wp.inputs),
      resolveWatchableSourceDir(wp, extraDenied),
    ]) {
      if (candidate) dirs.add(candidate)
    }
    for (const dir of dirs) {
      const watcher = this.createWatcher(dir, (_eventType, filename) => {
        if (entry.closed || entry.refs <= 0) return
        if (isIgnoredWatchFilename(filename)) return
        this.scheduleNotify(entry)
      })
      if (!watcher) continue
      entry.watchers.add(watcher)
      watcher.on("error", () => {
        try { watcher.close() } catch {}
        entry.watchers.delete(watcher)
      })
    }
  }

  private createWatcher(
    dir: string,
    listener: (eventType: string, filename: string | Buffer | null) => void,
  ): FSWatcher | null {
    const preferRecursive = this.platform === "darwin" || this.platform === "win32"
    if (preferRecursive) {
      try {
        return this.watchImpl(dir, { persistent: false, recursive: true }, listener)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
          return null
        }
      }
    }
    try {
      return this.watchImpl(dir, { persistent: false, recursive: false }, listener)
    } catch {
      return null
    }
  }

  private scheduleNotify(entry: WatchedWorkspaceEntry): void {
    if (entry.closed || entry.refs <= 0) return
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (entry.closed || entry.refs <= 0) return
      for (const target of [...entry.notifiers.keys()]) {
        try { target.filesChanged() } catch {}
      }
    }, this.debounceMs)
    if (typeof entry.timer.unref === "function") entry.timer.unref()
  }

  private closeEntry(id: string, entry: WatchedWorkspaceEntry): void {
    if (entry.closed) return
    entry.closed = true
    entry.refs = 0
    entry.notifiers.clear()
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    for (const watcher of entry.watchers) {
      try { watcher.close() } catch {}
    }
    entry.watchers.clear()
    if (this.entries.get(id) === entry) this.entries.delete(id)
  }
}
