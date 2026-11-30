// 数据目录的路径里有符号链接（macOS 的 /var→/private/var、被重定向的主目录等）时，仍能创建研究；
// 但工作区内部出现符号链接依旧被产品快照拒绝（边界不放宽）。
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { paths } from "../src/config"
import { captureProductSnapshot, readProductSnapshot } from "../src/execution-snapshot"
import { startGateway } from "../src/http"
import { readWorkspaceInstructions } from "../src/instruction-snapshots"
import { createWorkspace, workspacePaths } from "../src/workspaces"

let fixture: string, real: string, link: string, previous: string | undefined, previousModel: string | undefined
beforeEach(() => {
  previous = process.env.KILLSTATA_DATA_DIR
  previousModel = process.env.KILLSTATA_MODEL
  delete process.env.KILLSTATA_MODEL
  fixture = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-symdir-"))
  real = path.join(fixture, "original")
  link = path.join(fixture, "alias")
  mkdirSync(real)
  symlinkSync(real, link)
  process.env.KILLSTATA_DATA_DIR = path.join(link, "data")
})
afterEach(() => {
  if (previous === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = previous
  if (previousModel === undefined) delete process.env.KILLSTATA_MODEL
  else process.env.KILLSTATA_MODEL = previousModel
  rmSync(fixture, { recursive: true, force: true })
})

function call(g: ReturnType<typeof startGateway>, method: string, relative: string, body?: object) {
  const origin = `http://127.0.0.1:${g.server.port}`
  return fetch(origin + relative, { method, headers: { origin, cookie: `ks_session=${g.session}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
}
const create = async (g: ReturnType<typeof startGateway>, name: string) => {
  const r = await call(g, "POST", "/api/workspaces", { name })
  expect(r.status).toBe(201)
  return (await r.json() as { id: string }).id
}

describe("数据目录路径含符号链接", () => {
  test("可以创建研究，且工作区路径是真实路径", () => {
    const info = createWorkspace("经由符号链接的数据目录")
    expect(workspacePaths(info.id).root.startsWith(path.join(real, "data"))).toBe(true)
  })
  test("工作区内部的符号链接仍被拒绝", () => {
    const info = createWorkspace("内部链接")
    const p = workspacePaths(info.id)
    const evil = path.join(p.codexHome, "harness-product-evil")
    symlinkSync(real, evil)
    expect(() => captureProductSnapshot(path.join(evil, "x"), { baseInstructions: paths.baseInstructions, compactPrompt: paths.compactPrompt, skills: paths.skills })).toThrow(expect.objectContaining({ code: "snapshot_invalid" }))
    expect(existsSync(path.join(real, "x"))).toBe(false)
  })

  test("启动后改指向不影响原 Gateway；新 Gateway 可从新位置独立启动", async () => {
    const first = startGateway({ port: 0 })
    let second: ReturnType<typeof startGateway> | undefined
    try {
      const initial = await create(first, "旧工作区"), next = path.join(fixture, "other"), replacement = path.join(fixture, "replacement")
      mkdirSync(next)
      symlinkSync(next, replacement)
      renameSync(replacement, link)
      second = startGateway({ port: 0 })
      const added = await create(first, "仍在原目录"), isolated = await create(second, "新目录")
      expect(existsSync(path.join(real, "data", "workspaces", added, "workspace.json"))).toBe(true)
      expect(existsSync(path.join(next, "data", "workspaces", added))).toBe(false)
      expect(existsSync(path.join(next, "data", "workspaces", isolated, "workspace.json"))).toBe(true)
      const original = await call(first, "GET", "/api/workspaces")
      expect((await original.json() as { id: string }[]).map(w => w.id).sort()).toEqual([initial, added].sort())
      expect((await call(first, "PUT", "/api/settings", { model: "first-fixture" })).status).toBe(200)
      expect((await call(second, "PUT", "/api/settings", { model: "second-fixture" })).status).toBe(200)
      expect(await (await call(first, "GET", "/api/settings")).json()).toMatchObject({ model: "first-fixture" })
      expect(await (await call(second, "GET", "/api/settings")).json()).toMatchObject({ model: "second-fixture" })
    } finally { first.stop(); second?.stop() }
  })

  test("同一数据根冷启动时继续读到原快照，且快照字节保持原样", async () => {
    const first = startGateway({ port: 0 })
    let id: string
    try { id = await create(first, "已保存研究") } finally { first.stop() }
    const manifest = path.join(real, "data", "workspaces", id, "codex-home", "harness-product", "manifest.json")
    const before = readFileSync(manifest)
    const originalProduct = readProductSnapshot(path.dirname(manifest)), originalInstructions = readWorkspaceInstructions(workspacePaths(id))
    expect(originalProduct).not.toBeNull(); expect(originalInstructions).not.toBeNull()
    process.env.KILLSTATA_DATA_DIR = path.join(real, "data")
    const restarted = startGateway({ port: 0 })
    try {
      expect(await (await call(restarted, "GET", "/api/workspaces")).json()).toEqual([expect.objectContaining({ id, name: "已保存研究" })])
      expect((await call(restarted, "GET", `/api/workspaces/${id}/threads`)).status).toBe(200)
      const worker = restarted.workers.get(id)!
      expect(readProductSnapshot(path.join(worker.paths.codexHome, "harness-product"))).toEqual(originalProduct)
      expect(readWorkspaceInstructions(worker.paths)).toEqual(originalInstructions)
      expect(readFileSync(manifest)).toEqual(before)
    } finally {
      try { for (const worker of restarted.workers.values()) await worker.closeProbeAndWait() }
      finally { restarted.stop() }
    }
  })

  test("适配器读取启动根的模型设置，别名变更后仍只访问原假上游", async () => {
    const received: { model?: string; authorized: boolean }[] = []
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const body = await req.json() as { model?: string }
        received.push({ model: body.model, authorized: req.headers.get("authorization") === "Bearer synthetic-path-root-key" })
        return new Response(`data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const data = path.join(real, "data"), other = path.join(fixture, "other", "data"), replacement = path.join(fixture, "replacement")
    const fakeSettings = (model: string) => JSON.stringify({ provider: "deepseek", model, baseURL: `http://127.0.0.1:${upstream.port}/v1` })
    const saved = Object.fromEntries(["UPSTREAM_BASE_URL", "DEEPSEEK_API_KEY"].map(key => [key, process.env[key]]))
    for (const key of Object.keys(saved)) delete process.env[key]
    let g: ReturnType<typeof startGateway> | undefined
    try {
      mkdirSync(data); mkdirSync(other, { recursive: true })
      writeFileSync(path.join(data, "settings.json"), fakeSettings("original-fake-model"))
      writeFileSync(path.join(other, "settings.json"), fakeSettings("other-fake-model"))
      writeFileSync(path.join(data, "credentials.json"), JSON.stringify({ deepseek: "synthetic-path-root-key" }), { mode: 0o600 })
      g = startGateway({ port: 0 })
      const id = await create(g, "固定适配器设置"), thread = await call(g, "POST", `/api/workspaces/${id}/threads`, {})
      expect(thread.status).toBe(201)
      const tid = (await thread.json() as { id: string }).id
      symlinkSync(path.dirname(other), replacement); renameSync(replacement, link)
      expect((await call(g, "POST", `/api/workspaces/${id}/threads/${tid}/turns`, { text: "测试固定数据根" })).status).toBe(202)
      const deadline = Date.now() + 6000
      while (received.length === 0 && Date.now() < deadline) await Bun.sleep(30)
      expect(received.length).toBeGreaterThan(0)
      expect(received.every(row => row.model === "original-fake-model" && row.authorized)).toBe(true)
    } finally {
      try {
        if (g) for (const worker of g.workers.values()) await worker.closeProbeAndWait()
      } finally {
        g?.stop()
        await upstream.stop(true)
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  }, 20000)

  for (const kind of ["普通文件", "悬空链接"] as const) test(`拒绝${kind}指向的数据根`, () => {
    const invalid = path.join(real, "invalid")
    if (kind === "普通文件") writeFileSync(invalid, "原内容")
    else symlinkSync(path.join(real, "missing"), invalid)
    process.env.KILLSTATA_DATA_DIR = invalid
    let g: ReturnType<typeof startGateway> | undefined
    try { expect(() => { g = startGateway({ port: 0 }) }).toThrow("数据目录") }
    finally { g?.stop() }
  })
})
