import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-runtime-env-")))
const prevNoOpen = process.env.KILLSTATA_NO_OPEN
const prevDataDir = process.env.KILLSTATA_DATA_DIR
process.env.KILLSTATA_DATA_DIR = dataDir
process.env.KILLSTATA_NO_OPEN = "1"
process.env.DEEPSEEK_API_KEY = "fake-key"

const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }

afterAll(() => {
  g.stop()
  if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevDataDir
  if (prevNoOpen === undefined) delete process.env.KILLSTATA_NO_OPEN
  else process.env.KILLSTATA_NO_OPEN = prevNoOpen
  rmSync(dataDir, { recursive: true, force: true })
})

describe("GET /api/runtime/environment & POST /api/settings/reveal-storage", () => {
  test("未鉴权请求一律返回 401", async () => {
    const r1 = await fetch(`${base}/api/runtime/environment`, { headers: { origin: base } })
    expect(r1.status).toBe(401)
    const r2 = await fetch(`${base}/api/settings/reveal-storage`, { method: "POST", headers: { origin: base } })
    expect(r2.status).toBe(401)
  })

  test("非法 workspaceId 返回 400", async () => {
    const res = await fetch(`${base}/api/runtime/environment?workspaceId=../etc`, { headers })
    expect(res.status).toBe(400)
  })

  test("返回锁定核心库清单、运行平台与内置方法诊断目录", async () => {
    const res = await fetch(`${base}/api/runtime/environment`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.schema).toBe("killstata_runtime_environment")
    expect(body.version).toBe(1)
    expect(typeof body.platform).toBe("string")
    expect(typeof body.arch).toBe("string")
    expect(Array.isArray(body.corePackages)).toBe(true)
    expect(body.corePackages.length).toBeGreaterThanOrEqual(15)
    expect(body.corePackages.some((p: any) => p.name === "pyfixest" && p.group === "econometrics")).toBe(true)
    expect(body.corePackages.some((p: any) => p.name === "duckdb" && p.group === "data")).toBe(true)
    expect(Array.isArray(body.methodCatalog)).toBe(true)
    expect(body.methodCatalog.some((m: any) => m.id === "staggered_did")).toBe(true)
    expect(body.pythonRuntime?.schema).toBe("killstata_python_runtime")
    expect(body.pythonRuntime?.version).toBe(1)
    expect(["isolated_venv_first", "custom_override"]).toContain(body.pythonRuntime?.isolationPolicy)
    expect(typeof body.pythonRuntime?.cacheSizeBytes).toBe("number")
    expect(typeof body.pythonRuntime?.isolatedVenv?.exists).toBe("boolean")
  })

  test("POST /api/settings/reveal-storage 在 KILLSTATA_NO_OPEN=1 下返回 200", async () => {
    const res = await fetch(`${base}/api/settings/reveal-storage`, { method: "POST", headers })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
