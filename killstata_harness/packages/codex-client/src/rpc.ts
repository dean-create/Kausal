// 最小 app-server JSON-RPC 客户端（stdio）。
import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { codexLauncherPath, codexProcessEnv, parseCodexServerVersion, resolveHarnessRoot } from "./identity"
export const harnessRoot = resolveHarnessRoot(import.meta.dir)
export const codexHome = path.join(harnessRoot, ".codex-home")
export const MAX_HISTORY = 256
export const MAX_STDOUT_BUFFER_BYTES = 32 * 1024 * 1024
export type CodexRpcOptions = {
  maxBufferBytes?: number
  spawnChild?: () => ChildProcess
}
export class CodexRpc {
  child: ChildProcess; notes: any[] = []; serverRequests: any[] = []
  private readonly maxHistory: number
  private readonly maxBufferBytes: number
  private buf = ""; private decoder = new StringDecoder("utf8"); private id = 0
  private droppingOversizedLine = false
  private waiters = new Map<number, { resolve: (m: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private closed = false
  private terminated = false
  private exitNotified = false
  private serverVersionValue: string | null = null
  get serverVersion(): string | null { return this.serverVersionValue ?? null }
  onNotification?: (m: any) => void
  onServerRequest?: (m: any) => void
  onExit?: (code: number | null) => void
  constructor(env: Record<string, string> = {}, home = codexHome, cwd = harnessRoot, maxHistory = MAX_HISTORY, options: CodexRpcOptions = {}) {
    this.maxHistory = Number.isSafeInteger(maxHistory) && maxHistory > 0 ? maxHistory : MAX_HISTORY
    this.maxBufferBytes = Number.isSafeInteger(options.maxBufferBytes) && options.maxBufferBytes! > 0 ? options.maxBufferBytes! : MAX_STDOUT_BUFFER_BYTES
    this.child = options.spawnChild
      ? options.spawnChild()
      : spawn(codexLauncherPath(harnessRoot), ["app-server", "--listen", "stdio://"], {
        env: codexProcessEnv(home, env),
        windowsHide: process.platform === "win32",
        stdio: ["pipe", "pipe", "inherit"], cwd })
    this.child.on("exit", (code) => {
      this.closed = true
      this.terminated = true
      this.rejectWaiters(new Error(`codex exited (${code ?? "signal"})`))
      this.notifyExit(code)
    })
    this.child.on("error", (err) => {
      const error = err instanceof Error ? err : new Error(String(err))
      this.terminated = true
      this.handleTransportError("child_error", error)
    })
    this.child.stdin?.on("error", (err) => {
      const error = err instanceof Error ? err : new Error(String(err))
      this.handleTransportError("stdin_error", error)
    })
    this.child.stdout?.on("data", (x: Buffer | string) => {
      this.appendStdout(typeof x === "string" ? x : this.decoder.write(x))
    })
    this.child.stdout?.on("end", () => {
      this.appendStdout(this.decoder.end())
    })
  }
  private notifyExit(code: number | null) {
    if (this.exitNotified) return
    this.exitNotified = true
    this.onExit?.(code)
  }
  private handleTransportError(kind: string, error: Error) {
    this.closed = true
    this.recordDiagnostic(kind, error.message)
    this.rejectWaiters(error)
    if (!this.terminated) {
      try { this.child.kill("SIGTERM") } catch {}
    }
    this.notifyExit(null)
  }
  private recordDiagnostic(kind: string, message: string, sample?: string) {
    this.recordBounded(this.notes, {
      method: "codex/diagnostic",
      params: { kind, message, ...(sample !== undefined ? { sample } : {}) },
    })
  }
  private appendStdout(text: string) {
    if (!text) return
    let incoming = text
    if (this.droppingOversizedLine) {
      const nl = incoming.indexOf("\n")
      if (nl < 0) return
      this.droppingOversizedLine = false
      incoming = incoming.slice(nl + 1)
      if (!incoming) return
    }
    this.buf += incoming
    this.flushLines()
    if (this.buf.length > 0 && Buffer.byteLength(this.buf, "utf8") > this.maxBufferBytes) {
      const bytes = Buffer.byteLength(this.buf, "utf8")
      this.buf = ""
      this.droppingOversizedLine = true
      this.recordDiagnostic("stdout_buffer_overflow", `stdout line exceeded ${this.maxBufferBytes} bytes (${bytes})`)
    }
  }
  private flushLines() {
    let i: number
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const l = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (!l.trim()) continue
      if (Buffer.byteLength(l, "utf8") > this.maxBufferBytes) {
        this.recordDiagnostic("stdout_line_too_large", `stdout line exceeded ${this.maxBufferBytes} bytes`)
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(l)
      } catch (err) {
        this.recordDiagnostic("malformed_json_line", err instanceof Error ? err.message : String(err), l.slice(0, 256))
        continue
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.recordDiagnostic("non_object_json_line", "stdout JSON line is not an object", l.slice(0, 256))
        continue
      }
      this.onMessage(parsed)
    }
  }
  private isStdinWritable(): boolean {
    const stdin = this.child.stdin
    return !this.closed && this.child.exitCode === null && this.child.signalCode === null && Boolean(stdin && !stdin.destroyed && stdin.writable)
  }
  private rejectWaiters(error: Error) {
    if (!this.waiters.size) return
    const pending = [...this.waiters.values()]
    this.waiters.clear()
    for (const waiter of pending) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
  private recordBounded(list: any[], item: any) {
    list.push(item)
    const limit = this.maxHistory ?? MAX_HISTORY
    if (list.length > limit) list.splice(0, list.length - limit)
  }
  private onMessage(m: any) {
    if (m.id !== undefined && m.method) { this.recordBounded(this.serverRequests, m); this.onServerRequest?.(m) }
    else if (m.id !== undefined && this.waiters.has(m.id)) {
      const waiter = this.waiters.get(m.id)!
      this.waiters.delete(m.id)
      clearTimeout(waiter.timer)
      waiter.resolve(m)
    }
    else { this.recordBounded(this.notes, m); this.onNotification?.(m) }
  }
  call(method: string, params: any, timeoutMs = 60000) {
    if (!this.isStdinWritable()) {
      return Promise.reject(new Error(`codex rpc closed: ${method}`))
    }
    return new Promise<any>((resolve, reject) => {
      const n = ++this.id
      const payload = JSON.stringify({ id: n, method, params }) + "\n"
      const timer = setTimeout(() => {
        this.waiters.delete(n)
        reject(new Error("timeout " + method))
      }, timeoutMs)
      this.waiters.set(n, { resolve, reject, timer })
      try {
        this.child.stdin!.write(payload, (err) => {
          if (err) {
            const error = err instanceof Error ? err : new Error(String(err))
            this.handleTransportError("stdin_write_error", error)
          }
        })
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        this.handleTransportError("stdin_write_error", err)
      }
    })
  }
  /** 调用并在协议错误时抛出，供 Gateway 使用。 */
  async request(method: string, params: any, timeoutMs?: number) {
    if (!this.isStdinWritable()) {
      throw new Error(`codex rpc closed: ${method}`)
    }
    const m = await this.call(method, params, timeoutMs)
    if (m.error) throw new Error(`${method}: ${m.error.message}`)
    return m.result
  }
  respond(id: number | string, result: unknown) {
    if (!this.isStdinWritable()) {
      throw new Error("codex rpc closed: respond")
    }
    const payload = JSON.stringify({ id, result }) + "\n"
    let syncErr: Error | undefined
    try {
      this.child.stdin!.write(payload, (err) => {
        if (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          syncErr = error
          this.handleTransportError("stdin_write_error", error)
        }
      })
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.handleTransportError("stdin_write_error", error)
      throw error
    }
    if (syncErr) throw syncErr
  }
  async init() {
    if (!this.isStdinWritable()) {
      throw new Error("codex rpc closed: initialize")
    }
    const rawTimeout = Number(process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS ?? process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS)
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 120_000
    const m = await this.call("initialize", { clientInfo: { name: "killstata", title: "Kausal", version: "0.0.0" }, capabilities: { experimentalApi: true } }, timeoutMs)
    if (m?.error) {
      const msg = typeof m.error === "object" && m.error !== null && typeof m.error.message === "string"
        ? m.error.message
        : JSON.stringify(m.error)
      throw new Error(`initialize: ${msg}`)
    }
    this.serverVersionValue = parseCodexServerVersion(m?.result?.userAgent)
    if (!this.isStdinWritable()) return
    try {
      this.child.stdin!.write(JSON.stringify({ method: "initialized" }) + "\n", (err) => {
        if (err) {
          this.closed = true
          this.recordDiagnostic("stdin_write_error", err.message)
        }
      })
    } catch (err) {
      this.closed = true
      this.recordDiagnostic("stdin_write_error", err instanceof Error ? err.message : String(err))
    }
  }
  close() {
    this.closed = true
    this.rejectWaiters(new Error("codex rpc closed"))
    try { this.child.kill("SIGTERM") } catch {}
  }
  /** 终止并等待进程真正退出；超时后强制结束。删除目录之前必须等它，否则退出中的进程会把目录重新建出来。 */
  async closeAndWait(timeoutMs = 5000) {
    this.closed = true
    this.rejectWaiters(new Error("codex rpc closed"))
    if (this.terminated || this.child.exitCode !== null || this.child.signalCode !== null) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await new Promise<void>((resolve) => {
      const done = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        this.child.off("exit", done)
        this.child.off("error", done)
        resolve()
      }
      this.child.once("exit", done)
      this.child.once("error", done)
      timer = setTimeout(() => {
        try { this.child.kill("SIGKILL") } catch {}
      }, timeoutMs)
      try {
        this.child.kill("SIGTERM")
      } catch {
        done()
      }
    })
  }
}
