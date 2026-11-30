// G3 硬化：credentials.json 严格校验防静默覆盖、并发原子写与 .credentials.lock、本地凭据文件优先于环境变量（对齐 deepseek-harness）。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { providers } from "../src/providers"
import * as settings from "../src/settings"

const HARNESS_ROOT = path.resolve(import.meta.dir, "../../..")
const ENV_KEYS = ["KILLSTATA_DATA_DIR", "UPSTREAM_BASE_URL", "KILLSTATA_MODEL", ...providers.flatMap((p) => p.envKeys)]
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

const SECRET_A = "sk-HARDEN-FILE-A-123456789"
const SECRET_B = "sk-HARDEN-FILE-B-987654321"
const SECRET_ENV = "sk-HARDEN-ENV-000011112222"
const CANARY_CORRUPT = "sk-CANARY-CORRUPT-VALUE-99999"

let dataRoot: string
let credFile: string
let g: ReturnType<typeof import("../src/http").startGateway>
let base = ""
let headers: Record<string, string>

const call = async (method: string, pathname: string, body?: unknown) => {
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, text, json: () => JSON.parse(text) as any }
}

const clearEnvProviders = () => {
  for (const p of providers) {
    for (const k of p.envKeys) delete process.env[k]
  }
}

beforeAll(async () => {
  for (const k of ENV_KEYS) delete process.env[k]
  dataRoot = mkdtempSync(path.join(realpathSync(HARNESS_ROOT), ".cache/cred-hardening-"))
  credFile = path.join(dataRoot, "credentials.json")
  process.env.KILLSTATA_DATA_DIR = dataRoot
  const { startGateway } = await import("../src/http")
  g = startGateway({ port: 0 })
  base = `http://127.0.0.1:${g.server.port}`
  headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
})

beforeEach(() => {
  clearEnvProviders()
  delete process.env.UPSTREAM_BASE_URL
  delete process.env.KILLSTATA_MODEL
  for (const entry of readdirSync(dataRoot)) {
    if (entry === "credentials.json" || entry.startsWith("credentials.json.") || entry === ".credentials.lock" || entry === "custom-providers.json" || entry === "settings.json") {
      rmSync(path.join(dataRoot, entry), { recursive: true, force: true })
    }
  }
})

afterEach(() => {
  mock.restore()
  clearEnvProviders()
  if (existsSync(credFile)) {
    try {
      if (lstatSync(credFile).isFile()) chmodSync(credFile, 0o600)
    } catch {}
  }
})

afterAll(() => {
  try { g?.stop() } catch {}
  rmSync(dataRoot, { recursive: true, force: true })
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe("1. 严格文件校验与防静默覆盖", () => {
  test("0644 过宽权限拒绝读取与写入，不覆盖原文件且对外接口保活报错不含密钥", async () => {
    writeFileSync(credFile, JSON.stringify({ deepseek: SECRET_A }), { mode: 0o644 })
    chmodSync(credFile, 0o644)
    const beforeBytes = readFileSync(credFile)

    expect(settings.apiKeyFor("deepseek")).toEqual({})
    const readRes = settings.readApiKeyFor("deepseek")
    expect(readRes.key).toBeUndefined()
    expect(readRes.error).toBeInstanceOf(settings.CredentialStoreError)
    expect(readRes.error?.code).toBe("insecure_permissions")
    expect(readRes.error?.message).toContain("chmod 600")
    expect(readRes.error?.message).not.toContain(SECRET_A)

    expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(settings.CredentialStoreError)
    expect(() => settings.deleteApiKey("deepseek")).toThrow(settings.CredentialStoreError)
    expect(readFileSync(credFile)).toEqual(beforeBytes)
    expect(statSync(credFile).mode & 0o777).toBe(0o644)

    const health = await call("GET", "/api/health")
    expect(health.status).toBe(200)
    expect(health.json()).toMatchObject({ ok: true, modelConfigured: false })

    const view = await call("GET", "/api/settings")
    expect(view.status).toBe(200)
    expect(view.text).not.toContain(SECRET_A)
    expect(view.json().credentialsError).toContain("chmod 600")
    expect(view.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({ configured: false, source: null, writable: true })

    const put = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_B })
    expect(put.status).toBe(409)
    expect(put.json().code).toBe("insecure_permissions")

    const del = await call("DELETE", "/api/settings/credentials?provider=deepseek")
    expect(del.status).toBe(409)
    expect(del.json().code).toBe("insecure_permissions")

    const testRes = await call("POST", "/api/settings/test", { provider: "deepseek" })
    expect(testRes.status).toBe(200)
    expect(testRes.json().ok).toBe(false)
    expect(testRes.json().error).toContain("chmod 600")

    const modelsRes = await call("GET", "/api/settings/models?provider=deepseek")
    expect(modelsRes.status).toBe(200)
    expect(modelsRes.json().ok).toBe(false)
    expect(modelsRes.json().error).toContain("chmod 600")

    const ws = (await call("POST", "/api/workspaces", { name: "坏凭据发送检验" })).json().id
    const tid = (await call("POST", `/api/workspaces/${ws}/threads`, {})).json().id
    const turnRes = await call("POST", `/api/workspaces/${ws}/threads/${tid}/turns`, { text: "测试" })
    expect(turnRes.status).toBe(409)
    expect(turnRes.json().code).toBe("insecure_permissions")

    expect(readFileSync(credFile)).toEqual(beforeBytes)

    // chmod 600 修复后恢复正常读写
    chmodSync(credFile, 0o600)
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    const repaired = await call("GET", "/api/settings")
    expect(repaired.status).toBe(200)
    expect(repaired.json().credentialsError).toBeUndefined()
    expect(repaired.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({ configured: true, source: "file", writable: true })
  })

  test("0400 仅属主只读允许安全读取并可通过原子替换更新", () => {
    writeFileSync(credFile, JSON.stringify({ deepseek: SECRET_A }), { mode: 0o400 })
    chmodSync(credFile, 0o400)
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    settings.saveApiKey("moonshot", SECRET_B)
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    expect(settings.apiKeyFor("moonshot")).toEqual({ key: SECRET_B, source: "file" })
    expect(statSync(credFile).mode & 0o777).toBe(0o600)
  })

  test("符号链接、悬空链接、硬链接、目录占位与超 64KiB 文件均被拒绝且不改原目标", () => {
    const outsideDir = mkdtempSync(path.join(realpathSync(HARNESS_ROOT), ".cache/cred-outside-"))
    try {
      const target = path.join(outsideDir, "target.json")
      writeFileSync(target, JSON.stringify({ deepseek: SECRET_A }), { mode: 0o600 })
      const targetBefore = readFileSync(target)

      // symlink
      symlinkSync(target, credFile)
      expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(expect.objectContaining({ code: "symlink" }))
      expect(readFileSync(target)).toEqual(targetBefore)
      rmSync(credFile)

      // dangling symlink
      symlinkSync(path.join(outsideDir, "missing.json"), credFile)
      expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(expect.objectContaining({ code: "symlink" }))
      expect(existsSync(path.join(outsideDir, "missing.json"))).toBe(false)
      rmSync(credFile)

      // hardlink (nlink === 2)
      linkSync(target, credFile)
      expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(expect.objectContaining({ code: "unsafe_link" }))
      expect(readFileSync(target)).toEqual(targetBefore)
      rmSync(credFile)

      // directory at credentials.json
      mkdirSync(credFile)
      expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(expect.objectContaining({ code: "invalid_type" }))
      expect(lstatSync(credFile).isDirectory()).toBe(true)
      rmSync(credFile, { recursive: true })

      // oversize > 64 KiB
      const huge = Buffer.alloc(65 * 1024, 32)
      writeFileSync(credFile, huge, { mode: 0o600 })
      expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(expect.objectContaining({ code: "too_large" }))
      expect(readFileSync(credFile)).toEqual(huge)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  test("损坏 JSON 或非字符串对象拒绝读取与覆盖，错误信息绝不含金丝雀值", async () => {
    const corruptText = `{"deepseek": "${CANARY_CORRUPT}"`
    writeFileSync(credFile, corruptText, { mode: 0o600 })
    const res = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_B })
    expect(res.status).toBe(409)
    expect(res.json().code).toBe("invalid_json")
    expect(res.text).not.toContain(CANARY_CORRUPT)
    expect(readFileSync(credFile, "utf8")).toBe(corruptText)

    const view = await call("GET", "/api/settings")
    expect(view.status).toBe(200)
    expect(view.text).not.toContain(CANARY_CORRUPT)
    expect(view.json().credentialsError).toContain("credentials.json")

    for (const badPayload of [JSON.stringify([CANARY_CORRUPT]), JSON.stringify({ deepseek: 123, note: CANARY_CORRUPT })]) {
      writeFileSync(credFile, badPayload, { mode: 0o600 })
      const badRes = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_B })
      expect(badRes.status).toBe(409)
      expect(badRes.json().code).toBe("invalid_format")
      expect(badRes.text).not.toContain(CANARY_CORRUPT)
      expect(readFileSync(credFile, "utf8")).toBe(badPayload)
    }
  })

  test("凭据文件损坏时环境变量配置的厂商仍可正常生效", async () => {
    writeFileSync(credFile, "{bad", { mode: 0o600 })
    process.env.DEEPSEEK_API_KEY = SECRET_ENV
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_ENV, source: "env" })
    const health = await call("GET", "/api/health")
    expect(health.status).toBe(200)
    expect(health.json().modelConfigured).toBe(true)

    const view = await call("GET", "/api/settings")
    expect(view.status).toBe(200)
    expect(view.json().credentialsError).toBeTruthy()
    expect(view.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({
      configured: true,
      source: "env",
      writable: true,
    })
  })

  test("删除存在损坏 credentials.json 时的自定义厂商先拒绝（409），不产生半删除状态", async () => {
    const created = await call("POST", "/api/settings/providers", {
      name: "临时中继",
      protocol: "openai-completions",
      baseURL: "https://example.com/v1",
    })
    expect(created.status).toBe(201)
    const id = created.json().customProvider.id
    writeFileSync(credFile, "{corrupt", { mode: 0o600 })

    const del = await call("DELETE", `/api/settings/providers/${id}`)
    expect(del.status).toBe(409)
    expect(del.json().code).toBe("invalid_json")
    expect(settings.resolveProviderById(id)).toBeDefined()
  })
})

describe("2. 安全原子写与并发锁保护", () => {
  test("重命名异常时清理唯一 .tmp 临时文件且保留原文件，不残留锁", () => {
    settings.saveApiKey("deepseek", SECRET_A)
    spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("simulated rename failure")
    })
    expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow("simulated rename failure")
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    expect(settings.apiKeyFor("moonshot")).toEqual({})
    const leftovers = readdirSync(dataRoot).filter((n) => n.endsWith(".tmp") || n === ".credentials.lock" || n === ".credentials.reap.lock")
    expect(leftovers).toEqual([])
  })

  test("写锁元数据与写盘 FS 异常均清理锁/临时文件，且 HTTP 500 不泄露宿主机路径", async () => {
    const hostLeakPath = "/Users/private-host-leak/secret-dir/credentials.json"
    spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error(`EACCES: permission denied, open '${hostLeakPath}'`), { code: "EACCES" })
    })
    const res = await call("PUT", "/api/settings/credentials", { provider: "deepseek", apiKey: SECRET_A })
    expect(res.status).toBe(500)
    expect(res.text).not.toContain(hostLeakPath)
    expect(res.text).not.toContain("private-host-leak")

    spyOn(fs, "writeSync").mockImplementationOnce(() => {
      throw Object.assign(new Error(`ENOSPC: no space left on device, write '${hostLeakPath}'`), { code: "ENOSPC" })
    })
    const lockFail = await call("PUT", "/api/settings/credentials", { provider: "deepseek", apiKey: SECRET_A })
    expect(lockFail.status).toBe(500)
    expect(lockFail.text).not.toContain(hostLeakPath)
    expect(lockFail.text).not.toContain("private-host-leak")

    const leftovers = readdirSync(dataRoot).filter((n) => n.endsWith(".tmp") || n === ".credentials.lock" || n === ".credentials.reap.lock")
    expect(leftovers).toEqual([])
  })

  test("同进程并行写入多个厂商密钥全部保留且无 .tmp / .credentials.lock 残留", async () => {
    const targets = ["deepseek", "moonshot", "qwen", "zhipu", "minimax", "siliconflow"]
    const responses = await Promise.all(
      targets.map((id, i) => call("PUT", "/api/settings/credentials", { provider: id, apiKey: `sk-CONCUR-${i}-123456789` })),
    )
    for (const r of responses) expect(r.status).toBe(200)
    const saved = JSON.parse(readFileSync(credFile, "utf8")) as Record<string, string>
    for (const [i, id] of targets.entries()) {
      expect(saved[id]).toBe(`sk-CONCUR-${i}-123456789`)
    }
    expect(statSync(credFile).mode & 0o777).toBe(0o600)
    const leftovers = readdirSync(dataRoot).filter((n) => n.endsWith(".tmp") || n === ".credentials.lock" || n === ".credentials.reap.lock")
    expect(leftovers).toEqual([])
  })

  test("跨进程并发执行 saveApiKey 经 .credentials.lock 串行化无丢失", async () => {
    const workers = ["deepseek", "moonshot", "qwen", "zhipu"]
    const settingsModPath = path.resolve(HARNESS_ROOT, "apps/gateway/src/settings.ts")
    const cleanChildEnv = { ...process.env, KILLSTATA_DATA_DIR: dataRoot }
    for (const k of ENV_KEYS) {
      if (k !== "KILLSTATA_DATA_DIR") delete cleanChildEnv[k]
    }
    const procs = workers.map((id, idx) =>
      Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { saveApiKey } from ${JSON.stringify(settingsModPath)}; saveApiKey(${JSON.stringify(id)}, ${JSON.stringify(`sk-PROC-${idx}-123456789`)})`,
        ],
        {
          env: cleanChildEnv,
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    )
    const codes = await Promise.all(procs.map((p) => p.exited))
    expect(codes).toEqual([0, 0, 0, 0])
    const saved = JSON.parse(readFileSync(credFile, "utf8")) as Record<string, string>
    for (const [idx, id] of workers.entries()) {
      expect(saved[id]).toBe(`sk-PROC-${idx}-123456789`)
    }
    const leftovers = readdirSync(dataRoot).filter((n) => n.endsWith(".tmp") || n === ".credentials.lock" || n === ".credentials.reap.lock")
    expect(leftovers).toEqual([])
  })

  test("死 PID 陈旧锁自动回收，而符号链接锁被安全拒绝且不被误删", () => {
    const lockPath = path.join(dataRoot, ".credentials.lock")
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now() - 20_000 }), { mode: 0o600 })
    settings.saveApiKey("deepseek", SECRET_A)
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    expect(existsSync(lockPath)).toBe(false)

    const outsideTarget = path.join(dataRoot, "should-remain-target.txt")
    writeFileSync(outsideTarget, "keep")
    symlinkSync(outsideTarget, lockPath)
    expect(() => settings.saveApiKey("moonshot", SECRET_B)).toThrow(expect.objectContaining({ code: "symlink" }))
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true)
    expect(readFileSync(outsideTarget, "utf8")).toBe("keep")
    rmSync(lockPath)
    rmSync(outsideTarget)
  })
})

describe("3. 本地凭据文件优先于环境变量且始终可写（对齐 deepseek-harness）", () => {
  test("环境变量存在时仍可写；保存密钥后本地文件优先生效，删除本地密钥后自动回退环境变量", async () => {
    process.env.DEEPSEEK_API_KEY = SECRET_ENV

    const envOnly = await call("GET", "/api/settings")
    expect(envOnly.status).toBe(200)
    expect(envOnly.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({ configured: true, source: "env", writable: true })
    expect(envOnly.json().providers.find((p: any) => p.id === "moonshot")).toMatchObject({ configured: false, source: null, writable: true })
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_ENV, source: "env" })

    // 即使环境变量已导出，设置页保存密钥仍可写入 credentials.json 并立即胜出
    const put1 = await call("PUT", "/api/settings/credentials", { provider: "deepseek", apiKey: SECRET_A })
    expect(put1.status).toBe(200)
    expect(put1.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({ configured: true, source: "file", writable: true })
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    expect(JSON.parse(readFileSync(credFile, "utf8")).deepseek).toBe(SECRET_A)

    const put2 = await call("PUT", "/api/settings/credentials", { provider: "deepseek", apiKey: SECRET_B })
    expect(put2.status).toBe(200)
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_B, source: "file" })

    // 删除本地保存的密钥后，若环境变量仍在则自动回退到环境变量
    const del = await call("DELETE", "/api/settings/credentials?provider=deepseek")
    expect(del.status).toBe(200)
    expect(del.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({ configured: true, source: "env", writable: true })
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_ENV, source: "env" })
    expect(JSON.parse(readFileSync(credFile, "utf8")).deepseek).toBeUndefined()

    // 清除环境变量后彻底变为未配置
    delete process.env.DEEPSEEK_API_KEY
    const afterClear = await call("GET", "/api/settings")
    expect(afterClear.json().providers.find((p: any) => p.id === "deepseek")).toMatchObject({
      configured: false,
      source: null,
      writable: true,
    })
    expect(settings.apiKeyFor("deepseek")).toEqual({})
  })

  test("DELETE /api/settings/credentials 对未知或缺失 provider 返回 400；凭据文件不存在时 DELETE 幂等且不新建文件", async () => {
    expect((await call("DELETE", "/api/settings/credentials")).status).toBe(400)
    expect((await call("DELETE", "/api/settings/credentials?provider=nonexistent-vendor")).status).toBe(400)
    expect(() => settings.deleteApiKey("nonexistent-vendor")).toThrow("未知厂商")

    const delMissing = await call("DELETE", "/api/settings/credentials?provider=moonshot")
    expect(delMissing.status).toBe(200)
    expect(existsSync(credFile)).toBe(false)
  })

  test("PUT /api/settings/credentials 拒绝非字符串类型参数与空 provider；过滤原型键与非法 UTF-8", async () => {
    for (const badBody of [
      { provider: "", apiKey: SECRET_A },
      { provider: 123, apiKey: SECRET_A },
      { provider: "deepseek", apiKey: 12345678 },
      { provider: "deepseek", apiKey: ["a", "b", "c", "d", "e"] },
    ]) {
      const r = await call("PUT", "/api/settings/credentials", badBody)
      expect(r.status).toBe(400)
    }
    expect(existsSync(credFile)).toBe(false)

    // 原型污染键过滤
    writeFileSync(credFile, `{"__proto__": "${SECRET_A}", "constructor": "${SECRET_B}", "deepseek": "${SECRET_A}"}`, { mode: 0o600 })
    expect(settings.apiKeyFor("deepseek")).toEqual({ key: SECRET_A, source: "file" })
    expect(({} as any).deepseek).toBeUndefined()

    // 非法 UTF-8 字节序列拒绝并保留原字节
    const badUtf8 = Buffer.from([123, 34, 255, 34, 58, 34, 120, 34, 125])
    writeFileSync(credFile, badUtf8, { mode: 0o600 })
    const utf8Res = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_B })
    expect(utf8Res.status).toBe(409)
    expect(utf8Res.json().code).toBe("invalid_json")
    expect(readFileSync(credFile)).toEqual(badUtf8)
  })

  test("未过期存活 PID 锁阻塞写入并返回 409 locked，不误删存活锁", async () => {
    const lockPath = path.join(dataRoot, ".credentials.lock")
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 })
    try {
      const r = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: SECRET_B })
      expect(r.status).toBe(409)
      expect(r.json().code).toBe("locked")
      expect(existsSync(lockPath)).toBe(true)
    } finally {
      rmSync(lockPath, { force: true })
    }
  })
})

describe("4. saveApiKey 控制字符拒绝", () => {
  test("saveApiKey 与 PUT /api/settings/credentials 拒绝 NUL 及 ASCII 控制字符且不落盘", async () => {
    settings.saveApiKey("deepseek", SECRET_A)
    const before = readFileSync(credFile)
    const badKeys = [
      "sk-1234\x00567890",
      "sk-1234\x07567890",
      "sk-1234\x08567890",
      "sk-1234\x1b567890",
      "sk-1234\x7f567890",
      "\x00sk-1234567890",
    ]
    for (const badKey of badKeys) {
      expect(() => settings.saveApiKey("moonshot", badKey)).toThrow("密钥格式不正确")
      const res = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: badKey })
      expect(res.status).toBe(400)
    }
    expect(readFileSync(credFile)).toEqual(before)
  })

  test("saveApiKey 与 PUT /api/settings/credentials 拒绝零宽字符、非 ASCII、C1 控制字符及孤立代理，保证 Headers 可发送", async () => {
    settings.saveApiKey("deepseek", SECRET_A)
    const before = readFileSync(credFile)
    const unsendableKeys = [
      "sk-1234\u200b567890",
      "sk-中文密钥12345678",
      "sk-1234\uD800567890",
      "sk-1234\x80567890",
      "sk-1234\x9f567890",
      "sk-1234\u00a0567890",
      "sk-1234😀567890",
    ]
    for (const badKey of unsendableKeys) {
      expect(() => settings.saveApiKey("moonshot", badKey)).toThrow("密钥格式不正确")
      const res = await call("PUT", "/api/settings/credentials", { provider: "moonshot", apiKey: badKey })
      expect(res.status).toBe(400)
    }
    expect(readFileSync(credFile)).toEqual(before)

    // 合法可打印 ASCII 密钥可保存且可直接用于 Fetch Headers
    settings.saveApiKey("moonshot", "  sk-ASCII_valid.key+1234/==  ")
    const saved = settings.apiKeyFor("moonshot").key!
    expect(saved).toBe("sk-ASCII_valid.key+1234/==")
    expect(() => new Headers({ authorization: `Bearer ${saved}`, "x-api-key": saved })).not.toThrow()
  })
})

describe("5. Tier 5 设置路由与持久化边界防护", () => {
  test("POST /api/settings/test 校验并裁剪 baseURL：拒绝 file://、ftp://、控制字符与孤立代理，裁剪首尾空白并允许空值回退", async () => {
    settings.saveApiKey("deepseek", SECRET_A)
    const localLeakDir = mkdtempSync(path.join(dataRoot, "file-leak-"))
    writeFileSync(path.join(localLeakDir, "models"), JSON.stringify({ data: [{ id: "SECRET-LOCAL-FILE-READ", name: "leaked" }] }))

    const hits: string[] = []
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        hits.push(u.pathname)
        if (u.pathname === "/v1/models") {
          return Response.json({ data: [{ id: "trimmed-ok", name: "Trimmed OK" }] })
        }
        return new Response(`not found: ${u.pathname}`, { status: 404 })
      },
    })
    try {
      const fileRes = await call("POST", "/api/settings/test", { provider: "deepseek", baseURL: `file://${localLeakDir}` })
      expect(fileRes.status).toBe(400)
      expect(fileRes.text).not.toContain("SECRET-LOCAL-FILE-READ")

      for (const badUrl of [
        "ftp://127.0.0.1:21/v1",
        "not-a-url",
        `http://127.0.0.1:${upstream.port}/v1\x00`,
        `http://127.0.0.1:${upstream.port}/v1\uD800`,
      ]) {
        const badRes = await call("POST", "/api/settings/test", { provider: "deepseek", baseURL: badUrl })
        expect(badRes.status).toBe(400)
      }

      const paddedRes = await call("POST", "/api/settings/test", {
        provider: "deepseek",
        baseURL: `  http://127.0.0.1:${upstream.port}/v1  `,
      })
      expect(paddedRes.status).toBe(200)
      expect(paddedRes.json()).toMatchObject({ ok: true, models: [{ id: "trimmed-ok", name: "Trimmed OK" }] })
      expect(hits).toEqual(["/v1/models"])
    } finally {
      upstream.stop(true)
      rmSync(localLeakDir, { recursive: true, force: true })
    }
  })

  test("GET /api/settings/models 防护无效已落盘或环境注入的 baseURL（不触发 file:// 读取）", async () => {
    settings.saveApiKey("deepseek", SECRET_A)
    const localLeakDir = mkdtempSync(path.join(dataRoot, "models-file-leak-"))
    writeFileSync(path.join(localLeakDir, "models"), JSON.stringify({ data: [{ id: "SECRET-LOCAL-MODELS", name: "leaked" }] }))
    const settingsFile = path.join(dataRoot, "settings.json")
    writeFileSync(settingsFile, JSON.stringify({ provider: "deepseek", model: "deepseek-flash", region: "default", baseURL: `file://${localLeakDir}` }), { mode: 0o600 })

    const seenUrls: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url
      if (url.startsWith(base)) return origFetch(input, init)
      seenUrls.push(url)
      if (url.startsWith("https://api.deepseek.com/")) {
        return Response.json({ data: [{ id: "deepseek-flash", name: "DeepSeek Flash" }] })
      }
      throw new Error(`unexpected fetch to ${url}`)
    }) as typeof fetch

    try {
      const modelsRes = await call("GET", "/api/settings/models?provider=deepseek")
      expect([200, 400]).toContain(modelsRes.status)
      expect(modelsRes.text).not.toContain("SECRET-LOCAL-MODELS")
      expect(seenUrls.every((u) => !u.startsWith("file://"))).toBe(true)

      process.env.UPSTREAM_BASE_URL = `file://${localLeakDir}`
      const envRes = await call("GET", "/api/settings/models?provider=deepseek")
      expect(envRes.status).toBe(400)
      expect(envRes.text).not.toContain("SECRET-LOCAL-MODELS")
    } finally {
      delete process.env.UPSTREAM_BASE_URL
      globalThis.fetch = origFetch
      rmSync(localLeakDir, { recursive: true, force: true })
    }
  })

  test("POST/PUT /api/settings/providers 缺少 baseURL 时返回 400 且不覆盖或抹除现有自定义厂商", async () => {
    const createMissing = await call("POST", "/api/settings/providers", {
      name: "NoUrlProv",
      protocol: "openai-completions",
    })
    expect(createMissing.status).toBe(400)
    expect((await call("GET", "/api/settings")).json().providers.some((p: any) => p.name === "NoUrlProv")).toBe(false)

    const validCreate = await call("POST", "/api/settings/providers", {
      id: "custom-keep-url",
      name: "KeepUrlProv",
      protocol: "openai-completions",
      baseURL: "https://api.example.com/v1",
    })
    expect(validCreate.status).toBe(201)

    const updateMissing = await call("PUT", "/api/settings/providers/custom-keep-url", {
      name: "KeepUrlProvUpdated",
      protocol: "openai-completions",
    })
    expect(updateMissing.status).toBe(400)

    const after = (await call("GET", "/api/settings")).json().providers.find((p: any) => p.id === "custom-keep-url")
    expect(after).toBeDefined()
    expect(after.name).toBe("KeepUrlProv")
  })

  test("损坏 settings.json 中的 model/baseURL 可安全恢复而不阻塞 GET/PUT /api/settings 与 GET /api/health，且自定义厂商拒绝 name/notes 孤立代理", async () => {
    const settingsFile = path.join(dataRoot, "settings.json")
    writeFileSync(settingsFile, JSON.stringify({ provider: "deepseek", model: "deepseek\nchat", region: "default" }), { mode: 0o600 })

    const getRes = await call("GET", "/api/settings")
    expect(getRes.status).toBe(200)
    expect(getRes.json().model).toBe("deepseek-flash")

    const healthRes = await call("GET", "/api/health")
    expect(healthRes.status).toBe(200)

    const recoverRes = await call("PUT", "/api/settings", { provider: "deepseek", model: "deepseek-chat" })
    expect(recoverRes.status).toBe(200)
    expect(recoverRes.json().model).toBe("deepseek-chat")

    writeFileSync(settingsFile, JSON.stringify({ provider: "deepseek", model: "deepseek\uD800chat", region: "default" }), { mode: 0o600 })
    expect((await call("GET", "/api/settings")).status).toBe(200)
    expect((await call("PUT", "/api/settings", { model: "deepseek-flash" })).status).toBe(200)
    expect((await call("PUT", "/api/settings", { model: "bad\nmodel" })).status).toBe(400)

    const badNameRes = await call("POST", "/api/settings/providers", {
      name: "Bad\uD800Name",
      protocol: "openai-completions",
      baseURL: "https://api.example.com/v1",
    })
    expect(badNameRes.status).toBe(400)

    const badNotesRes = await call("POST", "/api/settings/providers", {
      name: "GoodName",
      protocol: "openai-completions",
      baseURL: "https://api.example.com/v1",
      notes: "Bad\uD800Notes",
    })
    expect(badNotesRes.status).toBe(400)

    // 落盘自定义厂商含损坏 defaultModel 时读取安全回退，不崩溃
    writeFileSync(path.join(dataRoot, "custom-providers.json"), JSON.stringify([
      {
        id: "custom-corrupt-def",
        name: "CorruptDefModel",
        protocol: "openai-completions",
        baseURL: "https://api.example.com/v1",
        defaultModel: "bad\uD800model",
        reasoningDialect: "none",
        notes: "ok",
      },
    ]), { mode: 0o600 })
    const listed = (await call("GET", "/api/settings")).json().providers.find((p: any) => p.id === "custom-corrupt-def")
    expect(listed).toBeDefined()
    expect(listed.defaultModel).toBe("default-model")
  })

  test("storedSettings() 校验 region、surrogate-safe notes 截断、null settings.json 删除安全与 saveCustomProvider 回滚", async () => {
    const settingsFile = path.join(dataRoot, "settings.json")
    const customFile = path.join(dataRoot, "custom-providers.json")

    // 1) 已删除/未知 provider 搭配跨厂商 region ("cn") -> 回退 deepseek + default，PUT /api/settings 成功
    writeFileSync(settingsFile, JSON.stringify({ provider: "custom-deleted", model: "qwen-plus", region: "cn" }), { mode: 0o600 })
    const g1 = await call("GET", "/api/settings")
    expect(g1.status).toBe(200)
    expect(g1.json()).toMatchObject({ provider: "deepseek", region: "default" })
    const p1 = await call("PUT", "/api/settings", { model: "deepseek-reasoner" })
    expect(p1.status).toBe(200)
    expect(p1.json().region).toBe("default")

    writeFileSync(settingsFile, JSON.stringify({ provider: "custom-deleted", model: "qwen-plus", region: "cn" }), { mode: 0o600 })
    const p1b = await call("PUT", "/api/settings", { provider: "deepseek", model: "deepseek-reasoner" })
    expect(p1b.status).toBe(200)
    expect(p1b.json().region).toBe("default")

    // 2) deepseek 搭配含孤立代理的 region -> 回退 default，无孤立代理泄露且 PUT /api/settings 成功
    writeFileSync(settingsFile, JSON.stringify({ provider: "deepseek", model: "deepseek-chat", region: "bad\uD800region" }), { mode: 0o600 })
    const g2 = await call("GET", "/api/settings")
    expect(g2.status).toBe(200)
    expect(g2.json().region).toBe("default")
    expect((await call("PUT", "/api/settings", { model: "deepseek-reasoner" })).status).toBe(200)

    // 3) 激活自定义厂商 + stale region -> PUT /api/settings/providers/:id 改 baseURL 成功且不留分裂状态
    const cpRes = await call("POST", "/api/settings/providers", {
      id: "custom-reg-upd",
      name: "RegUpd",
      protocol: "openai-completions",
      baseURL: "https://example.com/v1",
    })
    expect(cpRes.status).toBe(201)
    writeFileSync(
      settingsFile,
      JSON.stringify({ provider: "custom-reg-upd", model: "default-model", region: "stale-region", imageInputEnabled: true }),
      { mode: 0o600 },
    )
    const cpUpd = await call("PUT", "/api/settings/providers/custom-reg-upd", {
      name: "RegUpd",
      protocol: "openai-completions",
      baseURL: "https://example.org/v2",
    })
    expect(cpUpd.status).toBe(200)
    expect(cpUpd.json()).toMatchObject({ region: "default", modelInfo: { contextWindow: null, images: null }, imageInputEnabled: true })
    const cpDisk = JSON.parse(readFileSync(customFile, "utf8")) as Array<{ id: string; baseURL: string }>
    expect(cpDisk.find((c) => c.id === "custom-reg-upd")?.baseURL).toBe("https://example.org/v2")

    // 4) saveCustomProvider 在 saveSettings 二次写盘失败时回滚 custom-providers.json
    let renameCall = 0
    const origRename = fs.renameSync
    spyOn(fs, "renameSync").mockImplementation((src, dest) => {
      renameCall++
      if (renameCall === 2) {
        throw Object.assign(new Error("simulated settings rename failure"), { code: "EIO" })
      }
      return origRename(src, dest)
    })
    const rbRes = await call("PUT", "/api/settings/providers/custom-reg-upd", {
      name: "RegUpd",
      protocol: "openai-completions",
      baseURL: "https://rollback-should-revert.example/v3",
    })
    expect(rbRes.status).toBe(500)
    mock.restore()
    const cpAfterRollback = JSON.parse(readFileSync(customFile, "utf8")) as Array<{ id: string; baseURL: string }>
    expect(cpAfterRollback.find((c) => c.id === "custom-reg-upd")?.baseURL).toBe("https://example.org/v2")

    // 5) settings.json 为字面量 null 时 DELETE /api/settings/providers/:id 不因 null.provider 崩溃
    writeFileSync(settingsFile, "null", { mode: 0o600 })
    const delNull = await call("DELETE", "/api/settings/providers/custom-reg-upd")
    expect(delNull.status).toBe(200)
    expect(JSON.parse(readFileSync(customFile, "utf8"))).toEqual([])

    // 6) custom-providers.json notes 含 299 ASCII + 1 emoji (301 UTF-16) 截断时不残留孤立高代理
    const trickyNotes = `${"a".repeat(299)}😀`
    expect(trickyNotes.length).toBe(301)
    writeFileSync(customFile, JSON.stringify([
      {
        id: "custom-surr-notes",
        name: "SurrogateNotes",
        protocol: "openai-completions",
        baseURL: "https://api.example.com/v1",
        defaultModel: "default-model",
        reasoningDialect: "none",
        notes: trickyNotes,
      },
    ]), { mode: 0o600 })
    const listedNotes = (await call("GET", "/api/settings")).json().providers.find((p: any) => p.id === "custom-surr-notes")?.notes as string
    expect(listedNotes).toBe("a".repeat(299))
    expect(() => encodeURIComponent(listedNotes)).not.toThrow()
  })
})

describe("6. Tier 5 设置窗口预设对齐与 URL 凭据拦截", () => {
  test("十进制声明模型（256000/512000/1000000）局部 PUT /api/settings 保留对应 256K/512K/1M contextWindowLimit", async () => {
    const cases = [
      { declared: 256000, preset: 262144 },
      { declared: 512000, preset: 524288 },
      { declared: 1000000, preset: 1048576 },
    ] as const
    for (const { declared, preset } of cases) {
      const init = await call("PUT", "/api/settings", {
        provider: "deepseek",
        model: `dec-${declared}`,
        contextWindowLimit: preset,
        modelInfo: { contextWindow: declared, images: null, supportedEfforts: ["low", "high"], defaultEffort: "low" },
      })
      expect(init.status).toBe(200)
      expect(init.json().contextWindowLimit).toBe(preset)

      const partial = await call("PUT", "/api/settings", { reasoningEffort: "high" })
      expect(partial.status).toBe(200)
      expect(partial.json().contextWindowLimit).toBe(preset)
      expect(partial.json().reasoningEffort).toBe("high")
      expect(settings.getSettings().contextWindowLimit).toBe(preset)
    }

    // 切到更小十进制模型（256000）时，524288 仍应向下截断到 262144（而不是 undefined）
    expect((await call("PUT", "/api/settings", {
      provider: "deepseek",
      model: "dec-512k",
      contextWindowLimit: 524288,
      modelInfo: { contextWindow: 512000, images: null },
    })).status).toBe(200)
    const down = await call("PUT", "/api/settings", {
      provider: "deepseek",
      model: "dec-256k",
      modelInfo: { contextWindow: 256000, images: null },
    })
    expect(down.status).toBe(200)
    expect(down.json().contextWindowLimit).toBe(262144)
  })

  test("cleanHttpUrl 及设置/自定义厂商接口拒绝 URL 内嵌 user:pass@ 凭据，且存量脏文件读写可安全恢复/跳过", async () => {
    const badUrls = [
      "https://user:secretpass@example.invalid/v1",
      "https://user@example.invalid/v1",
      "https://:secretpass@example.invalid/v1",
    ]
    for (const badUrl of badUrls) {
      expect(() => settings.cleanHttpUrl(badUrl, false)).toThrow(/地址/)

      const createRes = await call("POST", "/api/settings/providers", {
        name: "CredUrlProv",
        protocol: "openai-completions",
        baseURL: badUrl,
      })
      expect(createRes.status).toBe(400)

      const putSettingsRes = await call("PUT", "/api/settings", {
        provider: "deepseek",
        baseURL: badUrl,
      })
      expect(putSettingsRes.status).toBe(400)

      const testRes = await call("POST", "/api/settings/test", {
        provider: "deepseek",
        baseURL: badUrl,
      })
      expect(testRes.status).toBe(400)
    }

    // PUT /api/settings/providers/:id 同样拒绝内嵌 user:pass@ 且不破坏既有自定义厂商
    const valid = await call("POST", "/api/settings/providers", {
      id: "custom-clean-url",
      name: "CleanUrlProv",
      protocol: "openai-completions",
      baseURL: "https://example.invalid/v1",
    })
    expect(valid.status).toBe(201)
    const updBad = await call("PUT", "/api/settings/providers/custom-clean-url", {
      name: "CleanUrlProv",
      protocol: "openai-completions",
      baseURL: "https://user:secretpass@example.invalid/v1",
    })
    expect(updBad.status).toBe(400)
    expect(settings.resolveProviderById("custom-clean-url")?.regions[0]?.baseURL).toBe("https://example.invalid/v1")

    // 遗留 settings.json 与 custom-providers.json 含 user:pass@ 时安全恢复/跳过，不崩溃且不对外泄露
    writeFileSync(
      path.join(dataRoot, "settings.json"),
      JSON.stringify({ provider: "deepseek", model: "deepseek-chat", region: "default", baseURL: "https://user:legacy@example.invalid/v1" }),
      { mode: 0o600 },
    )
    writeFileSync(
      path.join(dataRoot, "custom-providers.json"),
      JSON.stringify([
        {
          id: "custom-legacy-cred",
          name: "LegacyCred",
          protocol: "openai-completions",
          baseURL: "https://user:legacy@example.invalid/v1",
          defaultModel: "default-model",
          reasoningDialect: "none",
          notes: "ok",
        },
      ]),
      { mode: 0o600 },
    )
    const view = await call("GET", "/api/settings")
    expect(view.status).toBe(200)
    expect(view.text).not.toContain("legacy")
    expect(view.json().baseURL).toBeUndefined()
    expect(view.json().providers.some((p: any) => p.id === "custom-legacy-cred")).toBe(false)
  })
})
