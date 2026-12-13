import { afterAll, afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isolateGatewayTestEnv } from "../../../scripts/test-env-isolation"
import { startGateway } from "../src/http"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
import { bindThreadProfile, isManagedThread, MANAGED_THREAD_CONFIG, readThreadProfile, ThreadProfileError } from "../src/thread-profiles"
import { updateBuiltinRConfig } from "../src/r-mcp"
import { updateBuiltinStataConfig } from "../src/stata-mcp"

const enableBuiltinMcp = (dataDir: string) => {
  updateBuiltinStataConfig(
    { enabled: true, approvalMode: "writes" },
    { dataDir, probeFn: () => ({ available: true, backend: "console", checkedAt: 1 }) },
  )
  updateBuiltinRConfig(
    { enabled: true, approvalMode: "writes" },
    { dataDir, probeFn: () => ({ available: true, rscriptPath: "/usr/bin/Rscript", checkedAt: 1 }) },
  )
}

isolateGatewayTestEnv()
const own = path.resolve(import.meta.dir, "../../../.cache/thread-profiles-tests")
mkdirSync(own, { recursive: true })
const prevData = process.env.KILLSTATA_DATA_DIR
const prevKey = process.env.DEEPSEEK_API_KEY
const createdDirs: string[] = []
let gw: ReturnType<typeof startGateway> | undefined

afterEach(async () => {
  if (gw) { try { await gw.stopAndWait() } catch {} gw = undefined }
  delete process.env.KAUSAL_DATA_DIR
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = prevData
  if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
afterAll(() => {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setupWorkspace() {
  const dir = mkdtempSync(path.join(own, "data-"))
  createdDirs.push(dir)
  delete process.env.KAUSAL_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = dir
  return workspacePaths(createWorkspace("受管档位测试").id)
}

test("bindThreadProfile 与 readThreadProfile 往返及严格 fail-closed 校验", () => {
  const w = setupWorkspace(), tFree = randomUUID(), tManaged = randomUUID()
  expect(readThreadProfile(w, tFree)).toBe("free")
  bindThreadProfile(w, tFree, "free")
  expect(readThreadProfile(w, tFree)).toBe("free")

  bindThreadProfile(w, tManaged, "managed")
  expect(readThreadProfile(w, tManaged)).toBe("managed")
  expect(isManagedThread(w, tManaged)).toBe(true)
  expect(() => bindThreadProfile(w, tManaged, "managed")).toThrow(ThreadProfileError)

  // 错误权限 / 损坏 JSON / 不匹配 threadId / 符号链接均必须 fail-closed 拒绝，绝不回落为 free
  const file = path.join(w.codexHome, "harness-thread-profiles", `${tManaged}.json`)
  const saved = readFileSync(file)
  try {
    chmodSync(file, 0o644)
    expect(() => readThreadProfile(w, tManaged)).toThrow(ThreadProfileError)
    chmodSync(file, 0o600)
    writeFileSync(file, "{broken")
    expect(() => readThreadProfile(w, tManaged)).toThrow(ThreadProfileError)
    writeFileSync(file, JSON.stringify({ schema: "killstata_thread_profile", version: 1, threadId: randomUUID(), profile: "managed" }) + "\n")
    expect(() => readThreadProfile(w, tManaged)).toThrow(ThreadProfileError)
  } finally {
    chmodSync(file, 0o600)
    writeFileSync(file, saved)
  }
  expect(readThreadProfile(w, tManaged)).toBe("managed")

  const tLink = randomUUID(), linkPath = path.join(w.codexHome, "harness-thread-profiles", `${tLink}.json`)
  symlinkSync(file, linkPath)
  expect(() => readThreadProfile(w, tLink)).toThrow(ThreadProfileError)
})

test("Worker 对 managed 线程在 start/resume/fork 传关壳 config 并拒批命令行，free 线程保持原样", async () => {
  const w = setupWorkspace(), workerId = path.basename(w.root)
  const worker = new WorkspaceWorker(workerId, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic" })
  const calls: { method: string; params: any }[] = [], writes: any[] = []
  const rpc = {
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "thread/list") return { data: calls.filter(c => c.method === "thread/start" || c.method === "thread/fork").map(() => ({ id: managedId, preview: "managed", updatedAt: 10 })) }
      if (method === "thread/read") return { thread: { id: params.threadId, name: "受管研究", turns: [] } }
      return {}
    },
    respond(id: unknown, body: unknown) { writes.push({ id, body }) },
  }
  ;(worker as any).rpc = rpc

  const freeId = await worker.createThread()
  expect(calls[0]!.method).toBe("thread/start")
  expect(calls[0]!.params.config).toBeUndefined()

  // 未启用内置 Stata/R MCP 时，config.toml 不存在对应 transport，managed 线程不得注入孤立 enabled override（Codex 会报 invalid transport）
  const managedDefaultConfig = { ...MANAGED_THREAD_CONFIG }
  const managedId = await worker.createThread({ profile: "managed" })
  expect(calls[1]!.method).toBe("thread/start")
  expect(calls[1]!.params.config).toEqual(managedDefaultConfig)
  expect(calls[1]!.params.developerInstructions).toContain("严格受管模式规则")

  // 冷重载 resume
  ;(worker as any).loaded.delete(managedId)
  await (worker as any).load(managedId)
  const resumeCall = calls.find(c => c.method === "thread/resume" && c.params.threadId === managedId)!
  expect(resumeCall.params.config).toEqual(managedDefaultConfig)

  // 分叉继承 managed 档位
  const forkedId = await worker.fork(managedId)
  const forkCall = calls.find(c => c.method === "thread/fork" && c.params.threadId === managedId)!
  expect(forkCall.params.config).toEqual(managedDefaultConfig)
  expect(readThreadProfile(w, forkedId)).toBe("managed")

  // 启用内置 Stata/R MCP 后，managed 线程在 start/resume/fork 均强制注入 enabled: false 硬禁用
  enableBuiltinMcp(process.env.KILLSTATA_DATA_DIR!)
  const managedExpectedWithMcp = {
    ...MANAGED_THREAD_CONFIG,
    "mcp_servers.kausal_stata.enabled": false,
    "mcp_servers.kausal_r.enabled": false,
  }
  const managedMcpId = await worker.createThread({ profile: "managed" })
  expect(calls.at(-1)!.params.config).toEqual(managedExpectedWithMcp)
  ;(worker as any).loaded.delete(managedMcpId)
  await (worker as any).load(managedMcpId)
  expect(calls.find(c => c.method === "thread/resume" && c.params.threadId === managedMcpId)!.params.config).toEqual(managedExpectedWithMcp)
  await worker.fork(managedMcpId)
  expect(calls.find(c => c.method === "thread/fork" && c.params.threadId === managedMcpId)!.params.config).toEqual(managedExpectedWithMcp)

  // listThreads 带出 profile
  const list = await worker.listThreads()
  expect(list.find(t => t.id === managedId)?.profile).toBe("managed")

  // 防御性纵深：managed 线程若意外收到命令行审批请求，自动拒绝且不进 pendingInteractions
  await (worker as any).onServerRequest({ id: 91, method: "item/commandExecution/requestApproval", params: { threadId: managedId, turnId: randomUUID(), command: "echo hi" } })
  expect(worker.pendingInteractions()).toEqual([])
  expect(writes).toEqual([{ id: 91, body: { decision: "decline" } }])

  // free 线程在 ask 档位下保持人工审批流程
  const { saveDefaultApprovalPolicy } = await import("../src/approval-policy")
  saveDefaultApprovalPolicy("ask")
  await (worker as any).onServerRequest({ id: 92, method: "item/commandExecution/requestApproval", params: { threadId: freeId, turnId: randomUUID(), command: "echo hi" } })
  expect(worker.pendingInteractions()).toHaveLength(1)
})

test("HTTP POST /threads 支持 free/managed 档位校验并拒绝非法参数", async () => {
  const httpDir = mkdtempSync(path.join(own, "http-"))
  createdDirs.push(httpDir)
  delete process.env.KAUSAL_DATA_DIR
  process.env.KILLSTATA_DATA_DIR = httpDir
  process.env.DEEPSEEK_API_KEY = "sk-synthetic-not-used"
  gw = startGateway({ port: 0 })
  const base = `http://127.0.0.1:${gw.server.port}`
  const launch = await fetch(gw.launchUrl, { redirect: "manual" })
  const cookie = (launch.headers.get("set-cookie") ?? "").split(";")[0]!
  const headers = (json = true) => ({ cookie, origin: base, ...(json ? { "content-type": "application/json" } : {}) })

  const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: headers(), body: JSON.stringify({ name: "档位 HTTP" }) })
  const ws = await wsRes.json() as { id: string }

  // 触发创建 worker map entry，先验证参数校验，再替换为 fake rpc
  const badRes = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers: headers(), body: JSON.stringify({ profile: "admin" }) })
  expect(badRes.status).toBe(400)
  const badKey = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers: headers(), body: JSON.stringify({ profile: "managed", extra: 1 }) })
  expect(badKey.status).toBe(400)
  const badJson = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers: headers(), body: "{bad" })
  expect(badJson.status).toBe(400)
  const w = gw.workers.get(ws.id)!
  const fakeCalls: any[] = []
  ;(w as any).ensure = async () => {}
  ;(w as any).rpc = {
    async request(method: string, params: any) {
      fakeCalls.push({ method, params })
      if (method === "thread/start") return { thread: { id: randomUUID() } }
      return {}
    },
    close() {},
    async closeAndWait() {},
  }

  const freeRes = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers: headers(false) })
  expect(freeRes.status).toBe(201)
  const freeBody = await freeRes.json() as any
  expect(freeBody.profile).toBeUndefined()
  expect(fakeCalls.at(-1).params.config).toBeUndefined()

  const managedRes = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers: headers(), body: JSON.stringify({ profile: "managed" }) })
  expect(managedRes.status).toBe(201)
  const managedBody = await managedRes.json() as any
  expect(managedBody.profile).toBe("managed")
  expect(fakeCalls.at(-1).params.config).toEqual({ ...MANAGED_THREAD_CONFIG })

  enableBuiltinMcp(process.env.KILLSTATA_DATA_DIR!)
  const managedMcpRes = await fetch(`${base}/api/workspaces/${ws.id}/threads`, { method: "POST", headers: headers(), body: JSON.stringify({ profile: "managed" }) })
  expect(managedMcpRes.status).toBe(201)
  expect(fakeCalls.at(-1).params.config).toEqual({
    ...MANAGED_THREAD_CONFIG,
    "mcp_servers.kausal_stata.enabled": false,
    "mcp_servers.kausal_r.enabled": false,
  })
})
