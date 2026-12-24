// POSIX 常驻只读 Python Worker 池：有界多槽位（默认 maxSlots=3，惰性拉起 + 空闲回收），
// 单槽超时或异常仅销毁当前槽位而不影响兄弟工作区；Windows 或异常时自动透明回退到标准短生命周期子进程。
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { sanitizedPythonEnv } from "./codex-home"
import { paths } from "./config"

export const DEFAULT_READONLY_POOL_MAX_SLOTS = 3
export const DEFAULT_READONLY_POOL_MAX_BUFFER_BYTES = 32 * 1024 * 1024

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
  | "live_manuscript_slots"
  | "table1_export"
  | "sample_flow_appendix_export"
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
  id: string
  resolve: (value: ReadonlyWorkerResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

type WorkerSlot = {
  child: ChildProcess | null
  readyPromise: Promise<boolean> | null
  ready: boolean
  busy: boolean
  dead: boolean
  buf: string
  pending: PendingCall | null
  lastUsedAt: number
}

type SlotWaiter = {
  resolve: (slot: WorkerSlot | null) => void
  timer: ReturnType<typeof setTimeout>
}

export class ReadonlyPythonPool {
  private readonly maxSlots: number
  private readonly maxBufferBytes: number
  private readonly slots: WorkerSlot[] = []
  private readonly waiters: SlotWaiter[] = []
  private closed = false
  private idleTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly opts: {
      pythonBin?: string
      engineDir?: string
      startupTimeoutMs?: number
      idleTimeoutMs?: number
      allowOnWindows?: boolean
      maxSlots?: number
      maxBufferBytes?: number
      spawnWorker?: () => ChildProcess
    } = {},
  ) {
    this.maxSlots = Number.isSafeInteger(opts.maxSlots) && opts.maxSlots! > 0
      ? opts.maxSlots!
      : DEFAULT_READONLY_POOL_MAX_SLOTS
    this.maxBufferBytes = Number.isSafeInteger(opts.maxBufferBytes) && opts.maxBufferBytes! > 0
      ? opts.maxBufferBytes!
      : DEFAULT_READONLY_POOL_MAX_BUFFER_BYTES
  }

  isSupported(): boolean {
    if (process.env.KAUSAL_DISABLE_READONLY_POOL === "1") return false
    if (process.platform === "win32" && !this.opts.allowOnWindows) return false
    return true
  }

  get slotCount(): number {
    return this.slots.length
  }

  private ensureIdleTimer(): void {
    const idleTimeoutMs = this.opts.idleTimeoutMs ?? 5 * 60 * 1000
    if (idleTimeoutMs <= 0 || this.idleTimer || this.closed) return
    const intervalMs = Math.max(50, Math.min(30_000, Math.floor(idleTimeoutMs / 2)))
    this.idleTimer = setInterval(() => {
      const now = Date.now()
      for (const slot of [...this.slots]) {
        if (!slot.busy && !slot.pending && now - slot.lastUsedAt >= idleTimeoutMs) {
          this.teardownSlot(slot)
        }
      }
      this.maybeClearIdleTimer()
    }, intervalMs)
    if (typeof this.idleTimer.unref === "function") this.idleTimer.unref()
  }

  private maybeClearIdleTimer(): void {
    if (this.slots.length === 0 && this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
  }

  private createSlot(): WorkerSlot {
    const slot: WorkerSlot = {
      child: null,
      readyPromise: null,
      ready: false,
      busy: true,
      dead: false,
      buf: "",
      pending: null,
      lastUsedAt: Date.now(),
    }
    this.slots.push(slot)
    this.ensureIdleTimer()
    return slot
  }

  private takeFreeSlot(): WorkerSlot | null {
    const readyIdle = this.slots.find((s) => !s.busy && !s.dead && s.ready && s.child && !s.child.killed)
    if (readyIdle) {
      readyIdle.busy = true
      return readyIdle
    }
    const anyIdle = this.slots.find((s) => !s.busy && !s.dead)
    if (anyIdle) {
      anyIdle.busy = true
      return anyIdle
    }
    if (this.slots.length < this.maxSlots) {
      return this.createSlot()
    }
    return null
  }

  private acquireSlot(timeoutMs: number): Promise<WorkerSlot | null> {
    if (this.closed) return Promise.resolve(null)
    const immediate = this.takeFreeSlot()
    if (immediate) return Promise.resolve(immediate)

    return new Promise<WorkerSlot | null>((resolve) => {
      const waiter: SlotWaiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter)
          if (idx >= 0) this.waiters.splice(idx, 1)
          resolve(null)
        }, Math.max(1, timeoutMs)),
      }
      this.waiters.push(waiter)
    })
  }

  private dispatchWaiters(): void {
    while (this.waiters.length > 0 && !this.closed) {
      const slot = this.takeFreeSlot()
      if (!slot) break
      const waiter = this.waiters.shift()!
      clearTimeout(waiter.timer)
      waiter.resolve(slot)
    }
  }

  private releaseSlot(slot: WorkerSlot): void {
    if (slot.dead) {
      const idx = this.slots.indexOf(slot)
      if (idx >= 0) this.slots.splice(idx, 1)
    } else {
      slot.busy = false
      slot.lastUsedAt = Date.now()
    }
    this.maybeClearIdleTimer()
    this.dispatchWaiters()
  }

  private teardownSlot(slot: WorkerSlot): void {
    const idx = this.slots.indexOf(slot)
    if (idx >= 0) this.slots.splice(idx, 1)
    slot.dead = true
    slot.ready = false
    slot.readyPromise = null
    slot.buf = ""
    const pending = slot.pending
    slot.pending = null
    if (pending) {
      clearTimeout(pending.timer)
      pending.resolve(null)
    }
    const c = slot.child
    slot.child = null
    if (c) {
      try { c.kill() } catch {}
    }
    this.maybeClearIdleTimer()
    this.dispatchWaiters()
  }

  private spawnSlotProcess(): ChildProcess {
    if (this.opts.spawnWorker) return this.opts.spawnWorker()
    const pythonBin = this.opts.pythonBin ?? paths.python
    const engineDir = this.opts.engineDir ?? paths.engine
    const baseEnv = sanitizedPythonEnv()
    const srcDir = path.join(engineDir, "src")
    const pyDelim = process.platform === "win32" ? ";" : ":"
    const pythonPath = baseEnv.PYTHONPATH && !baseEnv.PYTHONPATH.split(pyDelim).includes(srcDir)
      ? `${srcDir}${pyDelim}${baseEnv.PYTHONPATH}`
      : (baseEnv.PYTHONPATH || srcDir)
    return spawn(pythonBin, ["-P", "-m", "killstata_econometrics_engine.readonly_worker"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: process.platform === "win32",
      env: { ...baseEnv, PYTHONPATH: pythonPath, PYTHONHASHSEED: baseEnv.PYTHONHASHSEED ?? "0" },
    })
  }

  private ensureSlotStarted(slot: WorkerSlot): Promise<boolean> {
    if (this.closed || slot.dead || !this.isSupported()) return Promise.resolve(false)
    if (slot.ready && slot.child && !slot.child.killed) return Promise.resolve(true)
    if (slot.readyPromise) return slot.readyPromise

    const startupTimeoutMs = this.opts.startupTimeoutMs ?? 8_000

    slot.readyPromise = new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        if (!ok) this.teardownSlot(slot)
        resolve(ok)
      }

      const startupTimer = setTimeout(() => finish(false), startupTimeoutMs)

      let proc: ChildProcess
      try {
        proc = this.spawnSlotProcess()
      } catch {
        finish(false)
        return
      }

      slot.child = proc
      slot.buf = ""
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
        if (!slot.ready && msg.ready === true) {
          slot.ready = true
          slot.lastUsedAt = Date.now()
          finish(true)
          return
        }
        if (typeof msg.id === "string" && slot.pending && slot.pending.id === msg.id) {
          const entry = slot.pending
          slot.pending = null
          clearTimeout(entry.timer)
          slot.lastUsedAt = Date.now()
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

      proc.stdin?.on("error", () => {
        if (!settled) finish(false)
        else if (slot.child === proc) this.teardownSlot(slot)
      })

      proc.stdout?.on("data", (chunk: Buffer | string) => {
        if (slot.dead) return
        slot.buf += typeof chunk === "string" ? chunk : decoder.write(chunk)
        let idx: number
        while ((idx = slot.buf.indexOf("\n")) >= 0) {
          const line = slot.buf.slice(0, idx)
          slot.buf = slot.buf.slice(idx + 1)
          if (Buffer.byteLength(line, "utf8") > this.maxBufferBytes) {
            if (!settled) finish(false)
            else this.teardownSlot(slot)
            return
          }
          onLine(line)
          if (slot.dead) return
        }
        if (slot.buf.length > 0 && Buffer.byteLength(slot.buf, "utf8") > this.maxBufferBytes) {
          if (!settled) finish(false)
          else this.teardownSlot(slot)
        }
      })

      proc.on("error", () => finish(false))
      proc.on("exit", () => {
        if (!settled) finish(false)
        else if (slot.child === proc) this.teardownSlot(slot)
      })
    })

    return slot.readyPromise
  }

  /** 向有界只读 worker 槽位池发送一次调用；若池不可用、超时或单槽崩溃返回 null，调用方透明回退到标准子进程。 */
  async call(req: ReadonlyWorkerRequest): Promise<ReadonlyWorkerResponse | null> {
    if (this.closed || !this.isSupported()) return null
    const timeoutMs = req.timeoutMs ?? 30_000
    const deadline = Date.now() + timeoutMs
    const slot = await this.acquireSlot(timeoutMs)
    if (!slot) return null

    try {
      if (this.closed || slot.dead) return null
      const ok = await this.ensureSlotStarted(slot)
      const remainingMs = deadline - Date.now()
      if (!ok || this.closed || slot.dead || remainingMs <= 0 || !slot.child?.stdin || slot.child.stdin.destroyed || !slot.child.stdin.writable) {
        if (!slot.dead) this.teardownSlot(slot)
        return null
      }

      const id = randomUUID()
      slot.lastUsedAt = Date.now()

      return await new Promise<ReadonlyWorkerResponse | null>((resolve) => {
        let done = false
        const settle = (value: ReadonlyWorkerResponse | null) => {
          if (done) return
          done = true
          resolve(value)
        }

        const timer = setTimeout(() => {
          if (slot.pending?.id === id) slot.pending = null
          this.teardownSlot(slot)
          settle(null)
        }, Math.max(1, remainingMs))

        slot.pending = {
          id,
          resolve: (res) => {
            clearTimeout(timer)
            settle(res)
          },
          timer,
        }

        const payload = JSON.stringify({
          id,
          op: req.op,
          args: req.args,
          ...(req.cwd ? { cwd: req.cwd } : {}),
          ...(req.env ? { env: req.env } : {}),
        }) + "\n"

        try {
          slot.child!.stdin!.write(payload, (err) => {
            if (err) {
              clearTimeout(timer)
              if (slot.pending?.id === id) slot.pending = null
              this.teardownSlot(slot)
              settle(null)
            }
          })
        } catch {
          clearTimeout(timer)
          if (slot.pending?.id === id) slot.pending = null
          this.teardownSlot(slot)
          settle(null)
        }
      })
    } finally {
      this.releaseSlot(slot)
    }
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
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    for (const slot of [...this.slots]) {
      this.teardownSlot(slot)
    }
  }

  stop(): void {
    this.close()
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
