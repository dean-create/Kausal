// POSIX 常驻只读 Python Worker 池：通过 NDJSON stdio 复用预热的 pandas/numpy/pyarrow/duckdb 进程（按请求 os.fork() CoW 零状态泄漏），
// 在 Windows 或异常时自动透明回退到标准短生命周期子进程。
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { sanitizedPythonEnv } from "./codex-home"
import { paths } from "./config"

export type ReadonlyWorkerOp =
  | "tables_preview"
  | "tables_profile"
  | "structured_preview"
  | "data_profile"
  | "inspect_tool"
  | "audit_and_scan"
  | "report_export"
  | "ping"
  | "script_preflight"
  | "assess_l2"
  | "assess_l3"
  | "spec_curve"
  | "explore_exec"
  | "plot_export_pdf"
  | "live_manuscript_export"
  | "live_manuscript_refresh"
  | "stata_migrate_analyze"
  | "stata_migrate_compare"
  | "pdf_replication_extract"
  | "pdf_replication_compare"

export type TablesPreviewPoolArgs = {
  file: string
  encoding?: string
  labels?: "raw" | "labels"
  sheet?: string
  offset?: number
  limit?: number
  colOffset?: number
  colLimit?: number
  cwd?: string
  timeoutMs?: number
}

export type ReadonlyWorkerRequest = {
  op: ReadonlyWorkerOp
  args: Record<string, unknown>
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
}

export type ReadonlyWorkerError = {
  code: string
  message: string
}

export type ReadonlyWorkerResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: ReadonlyWorkerError }

type PendingCall = {
  resolve: (value: ReadonlyWorkerResponse) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ReadonlyPythonPool {
  private child: ChildProcess | null = null
  private readyPromise: Promise<boolean> | null = null
  private ready = false
  private buf = ""
  private pending = new Map<string, PendingCall>()
  private closed = false
  private lastUsedAt = Date.now()
  private idleTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly opts: {
      pythonBin?: string
      engineDir?: string
      startupTimeoutMs?: number
      idleTimeoutMs?: number
      allowOnWindows?: boolean
    } = {},
  ) {}

  isSupported(): boolean {
    if (process.env.KAUSAL_DISABLE_READONLY_POOL === "1") return false
    if (process.platform === "win32" && !this.opts.allowOnWindows) return false
    return true
  }

  private rejectAll(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(new Error(reason))
    }
  }

  private teardown(): void {
    const c = this.child
    this.child = null
    this.ready = false
    this.readyPromise = null
    this.buf = ""
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
    if (c) {
      try { c.kill() } catch {}
    }
    this.rejectAll("readonly_worker_exited")
  }

  private ensureStarted(): Promise<boolean> {
    if (this.closed || !this.isSupported()) return Promise.resolve(false)
    if (this.ready && this.child && !this.child.killed) return Promise.resolve(true)
    if (this.readyPromise) return this.readyPromise

    const startupTimeoutMs = this.opts.startupTimeoutMs ?? 8_000
    const idleTimeoutMs = this.opts.idleTimeoutMs ?? 5 * 60 * 1000
    const pythonBin = this.opts.pythonBin ?? paths.python
    const engineDir = this.opts.engineDir ?? paths.engine

    this.readyPromise = new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        if (!ok) this.teardown()
        resolve(ok)
      }

      const startupTimer = setTimeout(() => finish(false), startupTimeoutMs)
      const baseEnv = sanitizedPythonEnv()
      const srcDir = path.join(engineDir, "src")
      const pyDelim = process.platform === "win32" ? ";" : ":"
      const pythonPath = baseEnv.PYTHONPATH && !baseEnv.PYTHONPATH.split(pyDelim).includes(srcDir)
        ? `${srcDir}${pyDelim}${baseEnv.PYTHONPATH}`
        : (baseEnv.PYTHONPATH || srcDir)

      let proc: ChildProcess
      try {
        proc = spawn(pythonBin, ["-P", "-m", "killstata_econometrics_engine.readonly_worker"], {
          stdio: ["pipe", "pipe", "ignore"],
          env: { ...baseEnv, PYTHONPATH: pythonPath, PYTHONHASHSEED: baseEnv.PYTHONHASHSEED ?? "0" },
        })
      } catch {
        finish(false)
        return
      }

      this.child = proc
      this.buf = ""
      const decoder = new StringDecoder("utf8")

      const onLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return
        }
        if (!this.ready && msg.ready === true) {
          this.ready = true
          this.lastUsedAt = Date.now()
          if (idleTimeoutMs > 0) {
            this.idleTimer = setInterval(() => {
              if (this.pending.size === 0 && Date.now() - this.lastUsedAt >= idleTimeoutMs) {
                this.teardown()
              }
            }, Math.max(500, Math.min(30_000, Math.floor(idleTimeoutMs / 2))))
            if (typeof this.idleTimer.unref === "function") this.idleTimer.unref()
          }
          finish(true)
          return
        }
        if (typeof msg.id === "string") {
          const entry = this.pending.get(msg.id)
          if (!entry) return
          clearTimeout(entry.timer)
          this.pending.delete(msg.id)
          if (msg.ok === true) {
            entry.resolve({ ok: true, result: msg.result })
          } else {
            const errObj = (msg.error && typeof msg.error === "object" ? msg.error : {}) as Record<string, unknown>
            entry.resolve({
              ok: false,
              error: {
                code: typeof errObj.code === "string" ? errObj.code : "worker_error",
                message: typeof errObj.message === "string" ? errObj.message : "readonly worker failed",
              },
            })
          }
        }
      }

      proc.stdout?.on("data", (chunk: Buffer | string) => {
        this.buf += typeof chunk === "string" ? chunk : decoder.write(chunk)
        let idx: number
        while ((idx = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, idx)
          this.buf = this.buf.slice(idx + 1)
          onLine(line)
        }
      })

      proc.on("error", () => finish(false))
      proc.on("exit", () => {
        if (!settled) finish(false)
        else if (this.child === proc) this.teardown()
      })
    })

    return this.readyPromise
  }

  /** 向常驻 worker 发送一次只读调用；若池不可用、超时或进程崩溃返回 null，调用方透明回退到标准子进程。 */
  async call(req: ReadonlyWorkerRequest): Promise<ReadonlyWorkerResponse | null> {
    if (this.closed || !this.isSupported()) return null
    const ok = await this.ensureStarted()
    if (!ok || !this.child?.stdin?.writable) return null

    const id = randomUUID()
    const timeoutMs = req.timeoutMs ?? 30_000
    this.lastUsedAt = Date.now()

    return await new Promise<ReadonlyWorkerResponse | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.teardown()
        resolve(null)
      }, timeoutMs)

      this.pending.set(id, {
        resolve: (res) => {
          this.lastUsedAt = Date.now()
          resolve(res)
        },
        reject: () => resolve(null),
        timer,
      })

      const payload = JSON.stringify({
        id,
        op: req.op,
        args: req.args,
        ...(req.cwd ? { cwd: req.cwd } : {}),
        ...(req.env ? { env: req.env } : {}),
      }) + "\n"

      try {
        this.child!.stdin!.write(payload, (err) => {
          if (err) {
            clearTimeout(timer)
            this.pending.delete(id)
            this.teardown()
            resolve(null)
          }
        })
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        this.teardown()
        resolve(null)
      }
    })
  }

  /** 按强类型 op 名称发送一次只读 worker 调用。 */
  async callOp(
    op: ReadonlyWorkerOp,
    args: Record<string, unknown> = {},
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<ReadonlyWorkerResponse | null> {
    return this.call({ op, args, ...options })
  }

  /** 轻量 ping 探测并触发 Zygote 预热。 */
  async ping(timeoutMs = 5_000): Promise<boolean> {
    const res = await this.call({ op: "ping", args: {}, timeoutMs })
    return res !== null && res.ok
  }

  /** 转发宽表行列分页参数给常驻 readonly_worker 的 tables_preview。 */
  async previewTable(params: TablesPreviewPoolArgs): Promise<ReadonlyWorkerResponse | null> {
    const args: Record<string, unknown> = { file: params.file }
    if (params.encoding !== undefined) args.encoding = params.encoding
    if (params.labels !== undefined) args.labels = params.labels
    if (params.sheet !== undefined) args.sheet = params.sheet
    if (params.offset !== undefined) args.offset = params.offset
    if (params.limit !== undefined) args.limit = params.limit
    if (params.colOffset !== undefined) {
      args.col_offset = params.colOffset
      args.colOffset = params.colOffset
    }
    if (params.colLimit !== undefined) {
      args.col_limit = params.colLimit
      args.colLimit = params.colLimit
    }
    return this.call({
      op: "tables_preview",
      args,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    })
  }

  close(): void {
    this.closed = true
    this.teardown()
  }
}

let sharedPool: ReadonlyPythonPool | null = null

export function getSharedReadonlyPythonPool(): ReadonlyPythonPool {
  if (!sharedPool) sharedPool = new ReadonlyPythonPool()
  return sharedPool
}

export function closeSharedReadonlyPythonPool(): void {
  if (sharedPool) {
    sharedPool.close()
    sharedPool = null
  }
}
