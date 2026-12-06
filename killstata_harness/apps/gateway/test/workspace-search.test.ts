import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const dataRoot = mkdtempSync(path.join(root, ".cache/ws-search-test-"))
const origDataDir = process.env.KILLSTATA_DATA_DIR
process.env.KILLSTATA_DATA_DIR = dataRoot

const { startGateway } = await import("../src/http")
const { searchWorkspaces } = await import("../src/workspace-search")
const { createWorkspace } = await import("../src/workspaces")

const gw = startGateway({ port: 0 })
const base = `http://127.0.0.1:${gw.server.port}`
const headers = { origin: base, cookie: `ks_session=${gw.session}`, "content-type": "application/json" }

afterAll(() => {
  gw.stop()
  rmSync(dataRoot, { recursive: true, force: true })
  if (origDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = origDataDir
})

describe("跨项目关键词搜索 GET /api/workspaces/search", () => {
  test("校验非法参数、拒绝超长/空查询、非 GET 返回 405", async () => {
    expect((await fetch(`${base}/api/workspaces/search?q=abc`, { method: "POST", headers })).status).toBe(405)
    for (const qs of ["", "?q=", "?q=%20%20", `?q=${"a".repeat(501)}`, "?q=ok&limit=0", "?q=ok&limit=101", "?q=ok&extra=1"]) {
      const res = await fetch(`${base}/api/workspaces/search${qs}`, { headers })
      expect(res.status).toBe(400)
    }
  })

  test("跨工作区检索项目名、线程标题、用户/助手消息；跳过系统/开发者包装与符号链接；绝不泄露凭据或内部文件", async () => {
    const ws1 = createWorkspace("数字经济历史项目")
    const ws2 = createWorkspace("绿色金融当前项目")
    const ws1Root = path.join(dataRoot, "workspaces", ws1.id)
    const ws1Codex = path.join(ws1Root, "codex-home")
    const sessionsDir = path.join(ws1Codex, "sessions", "2026", "12", "01")
    mkdirSync(sessionsDir, { recursive: true })

    const tid1 = "11111111-1111-4111-8111-111111111111"
    const tid2 = "22222222-2222-4222-8222-222222222222"
    writeFileSync(
      path.join(ws1Codex, "session_index.jsonl"),
      [
        JSON.stringify({ id: tid1, thread_name: "数字鸿沟异质性专题", updated_at: "2026-12-01T10:00:00Z" }),
        JSON.stringify({ id: tid2, thread_name: "空分叉线程（分叉）", updated_at: "2026-12-01T11:00:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    )
    writeFileSync(
      path.join(sessionsDir, `rollout-2026-12-01-${tid1}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { base_instructions: "SECRET_BASE_INSTRUCTIONS_MARKER" } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "DEV_WRAPPER_MARKER" }] } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "请分析数字鸿沟对企业生产率的影响机制" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "异质性回归表明数字鸿沟系数显著为负。" } }),
      ].join("\n") + "\n",
      "utf8",
    )

    // 写入敏感凭据与内部文件，并放置符号链接诱饵
    writeFileSync(path.join(dataRoot, "credentials.json"), JSON.stringify({ deepseek: "sk-never-leak-cred-987654321" }), { mode: 0o600 })
    writeFileSync(path.join(ws1Root, ".ks-managed-secret.json"), JSON.stringify({ secret: "INTERNAL_KS_MANAGED_SECRET" }), "utf8")
    const outsideSecret = path.join(dataRoot, "outside-secret.jsonl")
    writeFileSync(outsideSecret, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "数字鸿沟 SYMLINK_SECRET" } }) + "\n")
    symlinkSync(outsideSecret, path.join(sessionsDir, "rollout-2026-12-01-33333333-3333-4333-8333-333333333333.jsonl"))

    const res = await fetch(`${base}/api/workspaces/search?q=${encodeURIComponent("数字鸿沟")}`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.schema).toBe("killstata_workspace_search")
    expect(body.results.some((r: any) => r.workspaceId === ws1.id && r.threadId === tid1 && r.matchKind === "thread_title")).toBe(true)
    expect(body.results.some((r: any) => r.workspaceId === ws1.id && r.threadId === tid1 && r.matchKind === "user_message")).toBe(true)
    expect(JSON.stringify(body)).not.toContain("SYMLINK_SECRET")

    // Turn-1 空分叉线程也可通过标题检索
    const forkHit = searchWorkspaces(dataRoot, "空分叉线程")
    expect(forkHit.results.some((r) => r.workspaceId === ws1.id && r.threadId === tid2)).toBe(true)

    // 项目名匹配（绿色金融当前项目）
    const wsHit = searchWorkspaces(dataRoot, "绿色金融")
    expect(wsHit.results.some((r) => r.workspaceId === ws2.id && r.matchKind === "workspace_name")).toBe(true)

    // 不会索引 developer/session_meta，也不会泄露凭据/内部文件；字面匹配正则字符不崩溃
    for (const q of ["SECRET_BASE_INSTRUCTIONS_MARKER", "DEV_WRAPPER_MARKER", "sk-never-leak-cred-987654321", "INTERNAL_KS_MANAGED_SECRET", ".*+?^${}()|[]\\"]) {
      const r = await fetch(`${base}/api/workspaces/search?q=${encodeURIComponent(q)}`, { headers })
      expect(r.status).toBe(200)
      const json = await r.json()
      expect(json.results).toEqual([])
    }
  })

  test("工作区名称含 sk- 密钥时在所有命中类型下均脱敏，且无法通过搜索密钥原文反推项目名", async () => {
    const wsSecret = createWorkspace("实验项目 sk-wsname-secret-1234567890abcdef")
    const wsSecretCodex = path.join(dataRoot, "workspaces", wsSecret.id, "codex-home")
    const sessionsDir = path.join(wsSecretCodex, "sessions", "2026", "12", "01")
    mkdirSync(sessionsDir, { recursive: true })
    const tid = "44444444-4444-4444-8444-444444444444"
    writeFileSync(
      path.join(wsSecretCodex, "session_index.jsonl"),
      JSON.stringify({ id: tid, thread_name: "回归基线", updated_at: "2026-12-01T12:00:00Z" }) + "\n",
      "utf8",
    )
    writeFileSync(
      path.join(sessionsDir, `rollout-2026-12-01-${tid}.jsonl`),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "回归基线正文" } }) + "\n",
      "utf8",
    )

    for (const q of ["实验项目", "回归基线"]) {
      const res = await fetch(`${base}/api/workspaces/search?q=${encodeURIComponent(q)}`, { headers })
      expect(res.status).toBe(200)
      const body = await res.json()
      const wsHits = body.results.filter((r: any) => r.workspaceId === wsSecret.id)
      expect(wsHits.length).toBeGreaterThan(0)
      for (const hit of wsHits) {
        expect(hit.workspaceName).toBe("实验项目 [已脱敏]")
      }
      expect(JSON.stringify(body)).not.toContain("sk-wsname-secret-1234567890abcdef")
    }

    const secretProbe = await fetch(`${base}/api/workspaces/search?q=${encodeURIComponent("sk-wsname-secret-1234567890abcdef")}`, { headers })
    expect(secretProbe.status).toBe(200)
    expect((await secretProbe.json()).results).toEqual([])
  })
})
