// 主规格卡等待用户确认期间的后台只读预热协调器：按 workspaceId 去重、支持取消、触发 Zygote ping 与可选 Parquet 影子投影生成。
// 严格只读且静默吞掉所有异常，绝不阻塞主请求路径或产生副作用。
import { lstatSync } from "node:fs"
import path from "node:path"
import { getSharedReadonlyPythonPool, type ReadonlyPythonPool } from "./readonly-python-pool"

const TABULAR_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"])
const DEFAULT_MAX_FILES = 4
const DEFAULT_TIMEOUT_MS = 15_000

export type PrefetchPoolLike = Pick<ReadonlyPythonPool, "call">

export type SpeculativePrefetcherOptions = {
  pool?: PrefetchPoolLike
  tableCacheDir?: string | ((workspaceId: string) => string | undefined)
  maxFilesPerWorkspace?: number
  timeoutMs?: number
}

type ActivePrefetch = {
  controller: AbortController
  promise: Promise<void>
}

function selectSafeTabularPaths(inputPaths: readonly string[], limit: number): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of inputPaths) {
    if (result.length >= limit) break
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) continue
    const ext = path.extname(raw).toLowerCase()
    if (!TABULAR_EXTS.has(ext)) continue
    const resolved = path.resolve(raw)
    if (seen.has(resolved)) continue
    try {
      const st = lstatSync(resolved)
      if (st.isSymbolicLink() || !st.isFile()) continue
    } catch {
      continue
    }
    seen.add(resolved)
    result.push(resolved)
  }
  return result
}

export class SpeculativePrefetcher {
  private readonly active = new Map<string, ActivePrefetch>()
  private readonly maxFiles: number
  private readonly timeoutMs: number

  constructor(private readonly options: SpeculativePrefetcherOptions = {}) {
    this.maxFiles = Math.max(0, options.maxFilesPerWorkspace ?? DEFAULT_MAX_FILES)
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  }

  private resolveShadowDir(workspaceId: string): string | undefined {
    try {
      const configured =
        typeof this.options.tableCacheDir === "function"
          ? this.options.tableCacheDir(workspaceId)
          : (this.options.tableCacheDir ?? process.env.KAUSAL_TABLE_CACHE_DIR)
      if (typeof configured === "string" && configured.trim() && !configured.includes("\0")) {
        return path.resolve(configured)
      }
    } catch {}
    return undefined
  }

  /** 为指定 workspaceId 调度一次后台只读预热；若该 workspaceId 已有在途预热则直接去重跳过。 */
  schedule(workspaceId: string, inputPaths: readonly string[] = [], options?: { tableCacheDir?: string }): boolean {
    try {
      const id = typeof workspaceId === "string" ? workspaceId.trim() : ""
      if (!id || this.active.has(id)) return false

      const controller = new AbortController()
      const files = Array.isArray(inputPaths) ? selectSafeTabularPaths(inputPaths, this.maxFiles) : []
      const explicitShadowDir = typeof options?.tableCacheDir === "string" && options.tableCacheDir.trim() && !options.tableCacheDir.includes("\0")
        ? path.resolve(options.tableCacheDir)
        : undefined

      const entry: ActivePrefetch = {
        controller,
        promise: Promise.resolve().then(() => this.run(id, files, controller.signal, explicitShadowDir)),
      }
      entry.promise = entry.promise
        .catch(() => {})
        .finally(() => {
          if (this.active.get(id) === entry) {
            this.active.delete(id)
          }
        })
      this.active.set(id, entry)
      return true
    } catch {
      return false
    }
  }

  /** 取消指定 workspaceId 的在途或待启动只读预热任务。 */
  cancel(workspaceId: string): boolean {
    try {
      const id = typeof workspaceId === "string" ? workspaceId.trim() : ""
      const entry = this.active.get(id)
      if (!entry) return false
      entry.controller.abort()
      this.active.delete(id)
      return true
    } catch {
      return false
    }
  }

  cancelAll(): void {
    for (const [id, entry] of this.active) {
      try { entry.controller.abort() } catch {}
      this.active.delete(id)
    }
  }

  isScheduled(workspaceId: string): boolean {
    return this.active.has(workspaceId.trim())
  }

  /** 等待指定 workspaceId 当前预热收尾（永不 reject）。 */
  async waitFor(workspaceId: string): Promise<void> {
    const entry = this.active.get(workspaceId.trim())
    if (!entry) return
    try {
      await entry.promise
    } catch {}
  }

  private async run(workspaceId: string, files: readonly string[], signal: AbortSignal, explicitShadowDir?: string): Promise<void> {
    if (signal.aborted) return
    let pool: PrefetchPoolLike
    try {
      pool = this.options.pool ?? getSharedReadonlyPythonPool()
    } catch {
      return
    }

    try {
      await pool.call({ op: "ping", args: {}, timeoutMs: Math.min(this.timeoutMs, 8_000) })
    } catch {
      return
    }

    const shadowDir = explicitShadowDir ?? this.resolveShadowDir(workspaceId)
    for (const file of files) {
      if (signal.aborted) return
      try {
        if (shadowDir) {
          await pool.call({
            op: "data_profile",
            args: { file, cache: true, max_rows: 20_000 },
            env: { KAUSAL_TABLE_CACHE_DIR: shadowDir },
            timeoutMs: this.timeoutMs,
          })
        } else {
          await pool.call({
            op: "tables_preview",
            args: { file, offset: 0, limit: 1 },
            timeoutMs: this.timeoutMs,
          })
        }
      } catch {
        // 静默忽略单文件预热失败，继续或自然结束。
      }
    }
  }
}
