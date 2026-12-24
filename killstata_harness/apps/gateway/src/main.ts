import { startGateway } from "./http"
import { closeSync, mkdirSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import path from "node:path"
const readyValue = process.env.KAUSAL_READY_FD ?? process.env.KILLSTATA_READY_FD
if (readyValue !== undefined && (!/^[1-9]\d*$/.test(readyValue) || !Number.isSafeInteger(Number(readyValue)) || Number(readyValue) < 3)) throw new Error("Invalid Gateway ready FD")
const readyFile = process.env.KAUSAL_READY_FILE ?? process.env.KILLSTATA_READY_FILE
if (readyFile !== undefined && (!readyFile.trim() || /[\0\r\n]/.test(readyFile) || !path.isAbsolute(readyFile))) throw new Error("Invalid Gateway ready file")
const g = startGateway({ port: Number(process.env.PORT ?? 3090) })
if (readyValue !== undefined || readyFile !== undefined) {
  const readyPayload = JSON.stringify({ schema: "killstata_gateway_ready", version: 1, pid: process.pid, origin: new URL(g.launchUrl).origin, launchUrl: g.launchUrl }) + "\n"
  if (readyValue !== undefined) {
    try {
      writeSync(Number(readyValue), readyPayload)
      closeSync(Number(readyValue))
    } catch (error) { g.stop(); throw error }
  }
  if (readyFile !== undefined) {
    const tmp = `${readyFile}.${process.pid}.tmp`
    try {
      mkdirSync(path.dirname(readyFile), { recursive: true })
      writeFileSync(tmp, readyPayload, { mode: 0o600, flag: "wx" })
      renameSync(tmp, readyFile)
    } catch (error) {
      try { unlinkSync(tmp) } catch {}
      g.stop(); throw error
    }
  }
}
if (!readyFile && readyValue === undefined) console.log(`Kausal 已启动，请打开：\n${g.launchUrl}`)
if (readyFile && process.send && process.connected) {
  process.on("message", (message: unknown) => {
    if (typeof message !== "string" || !/^kausal-open:[a-f0-9-]{36}$/.test(message) || !process.connected) return
    process.send?.({ request: message, launchUrl: g.renewLaunchUrl() }, undefined, undefined, () => {})
  })
}
if (!process.env.DEEPSEEK_API_KEY) console.log("提示：未设置 DEEPSEEK_API_KEY，研究请求会被拒绝。")
let stopping = false
const shutdown = () => {
  if (stopping) return
  stopping = true
  void g.closeMethodChecks().then(() => { g.stop(); process.exit(0) }, () => { g.stop(); process.exit(1) })
}
const signals = process.platform === "win32" ? (["SIGINT", "SIGTERM", "SIGBREAK"] as const) : (["SIGINT", "SIGTERM"] as const)
for (const s of signals) process.on(s, shutdown)
if (process.env.KAUSAL_DESKTOP === "1") {
  // 桌面壳保活管道：无论桌面端正常关闭还是被强杀，OS 内核会立刻关闭 stdin 管道，Gateway 随之自动退出不留孤儿进程。
  process.stdin.resume()
  process.stdin.on("end", shutdown)
  process.stdin.on("close", shutdown)
}
