// 已准备发行物的进程入口；POSIX经专用FD就绪、Windows经原子临时文件就绪，退出等待自有进程组/进程树结算。
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import type { Readable } from "node:stream"
import { verifyRelease } from "../../../scripts/release-manifest"
import { makeWritableBeforeRemove } from "./archive"
import { safeTarget } from "./install"
import { stopProcessGroup } from "./process-group"
import type { ReadyRelease } from "./runtime"

export type ProcessExit = { code: number | null; signal: NodeJS.Signals | null }
export type StartOptions = {
  dataRoot: string
  port?: number
  signal?: AbortSignal
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void
  onProcess?: (group: number | null) => void
  readyMode?: "fd" | "file"
}
export type StartedRelease = { origin: string; launchUrl: string; pid: number; exited: Promise<ProcessExit>; stop(): Promise<void>; renewLaunchUrl?(): Promise<string> }
const MAX_READY_BYTES = 64 * 1024, READY_TIMEOUT_MS = 15000
const TRANSIENT_READY_FILE_CODES = new Set(["EBUSY", "EACCES", "EPERM", "ENOENT"])

export function isTransientReadyFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === "string" && TRANSIENT_READY_FILE_CODES.has(code)
}

export function inside(file: string, directory: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = platform === "darwin" || platform === "win32"
  const name = fold ? file.toLowerCase() : file
  const base = fold ? directory.toLowerCase() : directory
  const sep = platform === "win32" ? "\\" : path.sep
  const withSep = base.endsWith(sep) || base.endsWith("/") ? base : base + sep
  return name === base || name.startsWith(withSep)
}

function readyMessage(bytes: Buffer, pid: number, port: number) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) throw new Error("Invalid Gateway ready protocol: one line is required")
  const value = JSON.parse(text)
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "launchUrl,origin,pid,schema,version"
    || value.schema !== "killstata_gateway_ready" || value.version !== 1 || value.pid !== pid
    || typeof value.origin !== "string" || typeof value.launchUrl !== "string") throw new Error("Invalid Gateway ready protocol")
  const origin = new URL(value.origin), launch = new URL(value.launchUrl)
  const actualPort = Number(origin.port || "80"), token = launch.searchParams.get("token")
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || value.origin !== origin.origin
    || !Number.isSafeInteger(actualPort) || actualPort < 1 || actualPort > 65535 || (port !== 0 && actualPort !== port)
    || launch.origin !== value.origin || launch.pathname !== "/" || launch.hash || launch.username || launch.password
    || !token || !/^[A-Za-z0-9_-]+$/.test(token) || launch.search !== `?token=${token}`
    || value.launchUrl !== `${value.origin}/?token=${token}`) throw new Error("Invalid Gateway ready URL")
  return { origin: value.origin as string, launchUrl: value.launchUrl as string }
}

function renewLaunchUrl(child: ChildProcess, origin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = `kausal-open:${randomUUID()}`
    const finish = (url?: string) => {
      clearTimeout(timer)
      child.off("message", onMessage)
      child.off("disconnect", onDisconnect)
      if (url) resolve(url)
      else reject(new Error("无法从运行中的 Kausal 打开工作台。"))
    }
    const onDisconnect = () => finish()
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== "object" || !("request" in message) || message.request !== request) return
      const url = "launchUrl" in message ? message.launchUrl : undefined
      if (typeof url !== "string" || !url.startsWith(`${origin}/?token=`) || !/^[A-Za-z0-9_-]+$/.test(url.slice(origin.length + 8))) finish()
      else finish(url)
    }
    const timer = setTimeout(onDisconnect, 2000)
    if (!child.connected) { finish(); return }
    child.on("message", onMessage)
    child.once("disconnect", onDisconnect)
    try { child.send(request, (error) => { if (error) finish() }) } catch { finish() }
  })
}

function relay(stream: Readable, name: "stdout" | "stderr", callback: StartOptions["onOutput"], onError: (error: Error) => void) {
  const decoder = new StringDecoder("utf8")
  let buffer = "", dropping = false, failed = false
  const emit = (line: string) => {
    if (failed || line.startsWith("Kausal 已启动，请打开：") || line.startsWith("KillStata 已启动，请打开：") || /https?:\/\/\S*[?&]token=/.test(line)) return
    try { callback?.(line, name) }
    catch (error) { failed = true; onError(error instanceof Error ? error : new Error("Gateway output observer failed")) }
  }
  const accept = (chunk: string) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf("\n"); if (end < 0) break
      const line = buffer.slice(0, end + 1); buffer = buffer.slice(end + 1)
      if (!dropping && line.length <= MAX_READY_BYTES) emit(line)
      dropping = false
    }
    if (buffer.length > MAX_READY_BYTES) { buffer = ""; dropping = true }
  }
  stream.on("data", (chunk: Buffer) => accept(decoder.write(chunk)))
  stream.once("end", () => { accept(decoder.end()); if (!dropping && buffer) emit(buffer) })
}

export async function startPreparedRelease(ready: ReadyRelease, options: StartOptions): Promise<StartedRelease> {
  const port = options.port ?? 3090
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Gateway port")
  if (options.signal?.aborted) throw new Error("Gateway startup cancelled")
  if (ready.status !== "runtime_ready") throw new Error("Release runtime is not ready")
  const manifest = await verifyRelease(ready.release.directory, { expectedManifestSha256: ready.release.id })
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error("Release platform mismatch")
  const directory = path.resolve(ready.release.directory), data = safeTarget(options.dataRoot)
  if (inside(data, directory) || inside(data, path.resolve(ready.runtimeRoot))) throw new Error("Data root cannot occupy application or runtime assets")
  if (options.signal?.aborted) throw new Error("Gateway startup cancelled")
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const useReadyFile = options.readyMode === "file" || (options.readyMode !== "fd" && process.platform === "win32")
  const readyDir = useReadyFile ? mkdtempSync(path.join(tmpdir(), "kausal-ready-")) : undefined
  const readyFile = readyDir ? path.join(readyDir, "ready.json") : undefined
  const cleanupReadyDir = () => {
    if (!readyDir) return
    try { makeWritableBeforeRemove(readyDir); rmSync(readyDir, { recursive: true, force: true }) } catch {}
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    KAUSAL_APP_ROOT: directory,
    KILLSTATA_APP_ROOT: directory,
    KAUSAL_DATA_DIR: data,
    KILLSTATA_DATA_DIR: data,
    KAUSAL_RUNTIME_DIR: ready.runtimeRoot,
    KILLSTATA_RUNTIME_DIR: ready.runtimeRoot,
    KAUSAL_PYTHON: ready.python,
    KILLSTATA_PYTHON: ready.python,
    PORT: String(port),
  }
  if (useReadyFile && readyFile) {
    delete childEnv.KAUSAL_READY_FD
    delete childEnv.KILLSTATA_READY_FD
    childEnv.KAUSAL_READY_FILE = readyFile
    childEnv.KILLSTATA_READY_FILE = readyFile
  } else {
    delete childEnv.KAUSAL_READY_FILE
    delete childEnv.KILLSTATA_READY_FILE
    childEnv.KAUSAL_READY_FD = "3"
    childEnv.KILLSTATA_READY_FD = "3"
  }
  let child: ReturnType<typeof spawn>
  try {
    options.onProcess?.(0)
    if (options.signal?.aborted) throw new Error("Gateway startup cancelled")
    child = spawn(path.join(directory, manifest.bun.path), ["--no-env-file", path.join(directory, manifest.entrypoint)], {
      cwd: directory,
      detached: process.platform !== "win32",
      windowsHide: process.platform === "win32",
      stdio: useReadyFile ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe", "pipe"],
      ...(useReadyFile ? { serialization: "json" as const } : {}),
      env: childEnv,
    })
  } catch (error) { cleanupReadyDir(); options.onProcess?.(null); throw error }
  let closed = false, stopping: Promise<void> | undefined, failure: Error | undefined
  let notifyExit: ((exit: ProcessExit) => void) | undefined
  const childClosed = new Promise<ProcessExit>((resolve) => { notifyExit = resolve })
  child.once("close", (code, signal) => { closed = true; notifyExit!({ code, signal }) })
  const stop = () => stopping ??= (async () => { await stopProcessGroup(child.pid, childClosed); options.onProcess?.(null) })()
  const exited = childClosed.then(async (result) => { if (failure) { await stop(); throw failure }; return result })
  // 调用者可能在ready后才开始等待；先安装拒绝处理，仍保留公开Promise的失败语义。
  void exited.catch(() => {})
  return new Promise<StartedRelease>((resolve, reject) => {
    let settled = false, size = 0
    let pollTimer: ReturnType<typeof setInterval> | undefined
    const chunks: Buffer[] = []
    const cleanup = () => {
      clearTimeout(timer)
      if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined }
      options.signal?.removeEventListener("abort", abort)
      cleanupReadyDir()
    }
    const fail = (error: Error) => {
      if (failure) return
      failure = error
      if (settled) { void stop().catch(() => {}); return }
      settled = true; cleanup()
      void stop().then(() => reject(error), reject)
    }
    const abort = () => fail(new Error("Gateway startup cancelled"))
    const timer = setTimeout(() => fail(new Error("Gateway ready timed out")), READY_TIMEOUT_MS)
    child.on("error", (error) => fail(error))
    child.once("close", (code, signal) => { if (!settled) fail(new Error(`Gateway exited before ready (${code ?? signal})`)) })
    relay(child.stdout!, "stdout", options.onOutput, fail); relay(child.stderr!, "stderr", options.onOutput, fail)
    options.signal?.addEventListener("abort", abort, { once: true })
    if (options.signal?.aborted) abort()
    if (useReadyFile && readyFile) {
      const checkReadyFile = () => {
        if (settled || !existsSync(readyFile)) return
        try {
          const st = lstatSync(readyFile)
          if (st.isSymbolicLink() || !st.isFile()) { fail(new Error("Invalid Gateway ready protocol")); return }
          if (st.size > MAX_READY_BYTES) { fail(new Error("Gateway ready message is too large")); return }
          const bytes = readFileSync(readyFile)
          if (child.pid === undefined || closed) throw new Error("Gateway exited before ready")
          const message = readyMessage(bytes, child.pid, port)
          settled = true; cleanup()
          resolve({ ...message, pid: child.pid, exited, stop, renewLaunchUrl: () => renewLaunchUrl(child, message.origin) })
        } catch (error) {
          if (isTransientReadyFileError(error)) return
          fail(new Error("Invalid Gateway ready protocol"))
        }
      }
      pollTimer = setInterval(checkReadyFile, 20)
      checkReadyFile()
    } else {
      const channel = child.stdio[3] as Readable
      channel.on("data", (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (size > MAX_READY_BYTES) fail(new Error("Gateway ready message is too large"))
        else chunks.push(chunk)
      })
      channel.once("error", () => { if (!settled) fail(new Error("Gateway ready channel failed")) })
      channel.once("end", () => {
        if (settled) return
        try {
          if (child.pid === undefined || closed) throw new Error("Gateway exited before ready")
          const message = readyMessage(Buffer.concat(chunks), child.pid, port)
          settled = true; cleanup(); chunks.length = 0
          resolve({ ...message, pid: child.pid, exited, stop })
        } catch { fail(new Error("Invalid Gateway ready protocol")) }
      })
    }
    try { if (child.pid !== undefined) options.onProcess?.(child.pid) }
    catch (error) { fail(error instanceof Error ? error : new Error("Gateway process observer failed")) }
  })
}
