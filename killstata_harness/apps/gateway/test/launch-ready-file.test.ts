import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { pythonBin, runtimeDir } from "../src/env"

const root = path.resolve(import.meta.dir, "../../..")
const CACHE_BASE = path.join(root, ".cache")
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTempDir(prefix: string) {
  mkdirSync(CACHE_BASE, { recursive: true })
  const d = mkdtempSync(path.join(CACHE_BASE, prefix))
  tempDirs.push(d)
  return d
}

function spawnGatewayWithReadyFile(envExtra: Record<string, string | undefined>, port = 0) {
  const data = makeTempDir("ready-file-data-")
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    PORT: String(port),
    KAUSAL_DATA_DIR: data,
    KAUSAL_RUNTIME_DIR: runtimeDir(),
    KAUSAL_PYTHON: pythonBin(),
  }
  for (const [k, v] of Object.entries(envExtra)) {
    if (v !== undefined) env[k] = v
  }
  const child = spawn(process.execPath, ["--no-env-file", path.join(root, "apps/gateway/src/main.ts")], {
    cwd: data,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = "", stderr = ""
  child.stdout!.on("data", (b) => (stdout += b.toString()))
  child.stderr!.on("data", (b) => (stderr += b.toString()))
  const closed = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)))
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
    }, 3000)
    await closed
    clearTimeout(timer)
  }
  return { child, closed, stop, data, output: () => ({ stdout, stderr }) }
}

async function waitForFile(filePath: string, child: ReturnType<typeof spawn>, timeoutMs = 5000) {
  const start = Date.now()
  while (!existsSync(filePath)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Gateway exited before writing ready file (code=${child.exitCode})`)
    }
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for ready file")
    await Bun.sleep(20)
  }
}

describe("Gateway READY_FILE 原子握手", () => {
  test("KAUSAL_READY_FILE 成功写入合法 JSON、无残留 .tmp 且回环认证有效", async () => {
    const dir = makeTempDir("ready-file-ok-")
    const readyFile = path.join(dir, "nested", "ready.json")
    const proc = spawnGatewayWithReadyFile({ KAUSAL_READY_FILE: readyFile })
    try {
      await waitForFile(readyFile, proc.child)
      const files = readdirSync(path.dirname(readyFile))
      expect(files).toEqual(["ready.json"])
      const ready = JSON.parse(readFileSync(readyFile, "utf8").trim())
      expect(ready.schema).toBe("killstata_gateway_ready")
      expect(ready.version).toBe(1)
      expect(ready.pid).toBe(proc.child.pid)
      expect(ready.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(new URL(ready.launchUrl).origin).toBe(ready.origin)
      expect((await fetch(ready.origin + "/api/health")).status).toBe(401)
      expect((await fetch(ready.launchUrl, { redirect: "manual" })).status).toBe(302)
      expect((await fetch(ready.launchUrl, { redirect: "manual" })).status).toBe(401)
    } finally {
      await proc.stop()
    }
  }, 15000)

  test("KILLSTATA_READY_FILE 作为回退生效，且 KAUSAL_READY_FILE 优先级更高", async () => {
    const dir = makeTempDir("ready-file-fallback-")
    const legacyFile = path.join(dir, "legacy.json")
    const p1 = spawnGatewayWithReadyFile({ KILLSTATA_READY_FILE: legacyFile })
    try {
      await waitForFile(legacyFile, p1.child)
      expect(JSON.parse(readFileSync(legacyFile, "utf8").trim()).pid).toBe(p1.child.pid)
    } finally {
      await p1.stop()
    }

    const primaryFile = path.join(dir, "primary.json")
    const ignoredLegacy = path.join(dir, "ignored.json")
    const p2 = spawnGatewayWithReadyFile({ KAUSAL_READY_FILE: primaryFile, KILLSTATA_READY_FILE: ignoredLegacy })
    try {
      await waitForFile(primaryFile, p2.child)
      expect(existsSync(ignoredLegacy)).toBe(false)
    } finally {
      await p2.stop()
    }
  }, 15000)

  test("非法 READY_FILE（相对路径、空串、含换行）在绑定端口前明确拒绝", async () => {
    for (const bad of ["", "   ", "relative/ready.json", "/tmp/bad\nready.json"]) {
      const proc = spawnGatewayWithReadyFile({ KAUSAL_READY_FILE: bad })
      try {
        const code = await proc.closed
        expect(code).not.toBe(0)
        expect(proc.output().stderr).toMatch(/Invalid Gateway ready file/i)
        expect(proc.output().stdout).not.toContain("http://")
      } finally {
        await proc.stop()
      }
    }
  }, 15000)

  test("端口被占用时不写 READY_FILE、不留 .tmp、不影响原监听者", async () => {
    const occupied = createServer((_req, res) => res.end("original-listener"))
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve))
    const port = (occupied.address() as { port: number }).port
    const dir = makeTempDir("ready-file-occ-")
    const readyFile = path.join(dir, "ready.json")
    const proc = spawnGatewayWithReadyFile({ KAUSAL_READY_FILE: readyFile }, port)
    try {
      const code = await proc.closed
      expect(code).not.toBe(0)
      expect(readdirSync(dir)).toEqual([])
      expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("original-listener")
    } finally {
      await proc.stop()
      occupied.closeAllConnections()
      await new Promise<void>((resolve) => occupied.close(() => resolve()))
    }
  }, 15000)
})
