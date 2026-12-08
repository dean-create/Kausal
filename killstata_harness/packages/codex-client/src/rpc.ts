// 最小 app-server JSON-RPC 客户端（stdio）。
import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { codexLauncherPath, codexProcessEnv, parseCodexServerVersion, resolveHarnessRoot } from "./identity"
export const harnessRoot = resolveHarnessRoot(import.meta.dir)
export const codexHome = path.join(harnessRoot, ".codex-home")
export const MAX_HISTORY = 256
export class CodexRpc {
  child: ChildProcess; notes: any[] = []; serverRequests: any[] = []
  private readonly maxHistory: number
  private buf = ""; private decoder = new StringDecoder("utf8"); private id = 0
  private waiters = new Map<number, { resolve: (m: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private closed = false
  private serverVersionValue: string | null = null
  get serverVersion(): string | null { return this.serverVersionValue ?? null }
  onNotification?: (m: any) => void
  onServerRequest?: (m: any) => void
  onExit?: (code: number | null) => void
  constructor(env: Record<string, string> = {}, home = codexHome, cwd = harnessRoot, maxHistory = MAX_HISTORY) {
    this.maxHistory = Number.isSafeInteger(maxHistory) && maxHistory > 0 ? maxHistory : MAX_HISTORY
    this.child = spawn(codexLauncherPath(harnessRoot), ["app-server", "--listen", "stdio://"], {
      env: codexProcessEnv(home, env),
      stdio: ["pipe", "pipe", "inherit"], cwd })
    this.child.on("exit", (code) => {
      this.closed = true
      this.rejectWaiters(new Error(`codex exited (${code ?? "signal"})`))
      this.onExit?.(code)
    })
    this.child.on("error", (err) => {
      this.closed = true
      this.rejectWaiters(err instanceof Error ? err : new Error(String(err)))
    })
    this.child.stdout!.on("data", (x: Buffer | string) => {
      this.buf += typeof x === "string" ? x : this.decoder.write(x)
      this.flushLines()
    })
    this.child.stdout!.on("end", () => {
      this.buf += this.decoder.end()
      this.flushLines()
    })
  }
  private flushLines() {
    let i: number
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const l = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (!l.trim()) continue
      this.onMessage(JSON.parse(l))
    }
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
    if (this.closed || this.child.exitCode !== null || this.child.signalCode !== null) {
      return Promise.reject(new Error(`codex rpc closed: ${method}`))
    }
    return new Promise<any>((resolve, reject) => {
      const n = ++this.id
      const timer = setTimeout(() => {
        this.waiters.delete(n)
        reject(new Error("timeout " + method))
      }, timeoutMs)
      this.waiters.set(n, { resolve, reject, timer })
      try {
        this.child.stdin!.write(JSON.stringify({ id: n, method, params }) + "\n")
      } catch (error) {
        this.waiters.delete(n)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
  /** 调用并在协议错误时抛出，供 Gateway 使用。 */
  async request(method: string, params: any, timeoutMs?: number) {
    const m = await this.call(method, params, timeoutMs)
    if (m.error) throw new Error(`${method}: ${m.error.message}`)
    return m.result
  }
  respond(id: number | string, result: unknown) { this.child.stdin!.write(JSON.stringify({ id, result }) + "\n") }
  async init() {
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
    if (this.closed) return
    this.child.stdin!.write(JSON.stringify({ method: "initialized" }) + "\n")
  }
  close() {
    this.closed = true
    this.rejectWaiters(new Error("codex rpc closed"))
    this.child.kill("SIGTERM")
  }
  /** 终止并等待进程真正退出；超时后强制结束。删除目录之前必须等它，否则退出中的进程会把目录重新建出来。 */
  async closeAndWait(timeoutMs = 5000) {
    this.closed = true
    this.rejectWaiters(new Error("codex rpc closed"))
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    const exited = new Promise<void>((r) => this.child.once("exit", () => r()))
    this.child.kill("SIGTERM")
    const timer = setTimeout(() => this.child.kill("SIGKILL"), timeoutMs)
    await exited; clearTimeout(timer)
  }
}
