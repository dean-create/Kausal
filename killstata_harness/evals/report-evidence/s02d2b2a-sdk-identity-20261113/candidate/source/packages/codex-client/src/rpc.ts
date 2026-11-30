// 最小 app-server JSON-RPC 客户端（stdio）。
import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import { codexLauncherPath, parseCodexServerVersion } from "./identity"
export const harnessRoot = path.resolve(import.meta.dir, "../../..")
export const codexHome = path.join(harnessRoot, ".codex-home")
export class CodexRpc {
  child: ChildProcess; notes: any[] = []; serverRequests: any[] = []
  private buf = ""; private id = 0; private waiters = new Map<number, (m: any) => void>()
  private serverVersionValue: string | null = null
  get serverVersion(): string | null { return this.serverVersionValue }
  onNotification?: (m: any) => void
  onServerRequest?: (m: any) => void
  onExit?: (code: number | null) => void
  constructor(env: Record<string, string> = {}, home = codexHome, cwd = harnessRoot) {
    this.child = spawn(codexLauncherPath(harnessRoot), ["app-server", "--listen", "stdio://"], {
      env: { PATH: process.env.PATH ?? "", HOME: path.join(home, "home"), CODEX_HOME: home, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", ...env },
      stdio: ["pipe", "pipe", "inherit"], cwd })
    this.child.on("exit", (code) => this.onExit?.(code))
    this.child.stdout!.on("data", (x) => { this.buf += x; let i; while ((i = this.buf.indexOf("\n")) >= 0) { const l = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (!l.trim()) continue; this.onMessage(JSON.parse(l)) } })
  }
  private onMessage(m: any) {
    if (m.id !== undefined && m.method) { this.serverRequests.push(m); this.onServerRequest?.(m) }
    else if (m.id !== undefined && this.waiters.has(m.id)) { this.waiters.get(m.id)!(m); this.waiters.delete(m.id) }
    else { this.notes.push(m); this.onNotification?.(m) }
  }
  call(method: string, params: any, timeoutMs = 60000) {
    return new Promise<any>((res, rej) => { const n = ++this.id; const t = setTimeout(() => rej(new Error("timeout " + method)), timeoutMs)
      this.waiters.set(n, (m) => { clearTimeout(t); res(m) }); this.child.stdin!.write(JSON.stringify({ id: n, method, params }) + "\n") })
  }
  /** 调用并在协议错误时抛出，供 Gateway 使用。 */
  async request(method: string, params: any, timeoutMs?: number) {
    const m = await this.call(method, params, timeoutMs)
    if (m.error) throw new Error(`${method}: ${m.error.message}`)
    return m.result
  }
  respond(id: number | string, result: unknown) { this.child.stdin!.write(JSON.stringify({ id, result }) + "\n") }
  async init() { const m = await this.call("initialize", { clientInfo: { name: "killstata", title: "KillStata", version: "0.0.0" }, capabilities: { experimentalApi: true } }); this.serverVersionValue = parseCodexServerVersion(m?.result?.userAgent); this.child.stdin!.write(JSON.stringify({ method: "initialized" }) + "\n") }
  close() { this.child.kill("SIGTERM") }
  /** 终止并等待进程真正退出；超时后强制结束。删除目录之前必须等它，否则退出中的进程会把目录重新建出来。 */
  async closeAndWait(timeoutMs = 5000) {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    const exited = new Promise<void>((r) => this.child.once("exit", () => r()))
    this.child.kill("SIGTERM")
    const timer = setTimeout(() => this.child.kill("SIGKILL"), timeoutMs)
    await exited; clearTimeout(timer)
  }
}
