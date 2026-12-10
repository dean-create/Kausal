// 回归测试：Codex 历史读取（thread/read）必须保留 OpenAI 与 Anthropic 的思考过程（reasoning）条目。
import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const originalEnv = new Map<string, string | undefined>()
for (const k of ["KILLSTATA_DATA_DIR", "UPSTREAM_BASE_URL", "DEEPSEEK_API_KEY", "KILLSTATA_GATE"] as const) {
  originalEnv.set(k, process.env[k])
  delete process.env[k]
}

const data = mkdtempSync(path.join(tmpdir(), "ks-reasoning-persist-"))
process.env.KILLSTATA_DATA_DIR = data
process.env.DEEPSEEK_API_KEY = "fake-reasoning-key"
process.env.KILLSTATA_GATE = "off"

type UpstreamMode = "openai" | "anthropic"
const openAiScript: string[] = []
const anthropicBodies: any[] = []
const openAiBodies: any[] = []
let mode: UpstreamMode = "openai"
let anthropicReply = ""

const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string, r?: string) =>
  sse(...(r ? [d({ reasoning_content: r })] : []), d({ content: t }), d({}, "stop"), "[DONE]")
const execTool = (cmd: string, r?: string) =>
  sse(
    ...(r ? [d({ reasoning_content: r })] : []),
    d({ tool_calls: [{ index: 0, id: "call_" + Math.random().toString(36).slice(2, 8), type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd, yield_time_ms: 10000 }) } }] }),
    d({}, "tool_calls"),
    "[DONE]",
  )

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const u = new URL(req.url)
    if (u.pathname.endsWith("/models")) {
      return Response.json({
        data: [
          { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 },
          { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", context_window: 1048576, effort: { supported_levels: ["low", "high"], default_level: "high" } },
        ],
      })
    }
    const body = await req.json()
    if (u.pathname.endsWith("/messages") || mode === "anthropic") {
      anthropicBodies.push(body)
      return new Response(anthropicReply, { headers: { "content-type": "text/event-stream" } })
    }
    openAiBodies.push(body)
    return new Response(openAiScript.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } })
  },
})

process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`

const { renderConfig } = await import("../src/codex-home")
const { createProbePaths, workspacePaths } = await import("../src/workspaces")
const { startGateway } = await import("../src/http")

const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const get = async (p: string) => (await fetch(base + p, { headers })).json() as Promise<any>
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) })
const put = (p: string, body: unknown = {}) => fetch(base + p, { method: "PUT", headers, body: JSON.stringify(body) })

afterEach(() => {
  openAiScript.length = 0
  anthropicBodies.length = 0
  openAiBodies.length = 0
  mode = "openai"
})

afterAll(async () => {
  await Promise.all([...g.workers.values()].map((w) => w.stopAndWait().catch(() => {})))
  g.stop()
  upstream.stop(true)
  rmSync(data, { recursive: true, force: true })
  for (const [k, v] of originalEnv) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

async function runTurn(wsId: string, threadId: string, text: string) {
  const events: any[] = []
  const ctrl = new AbortController()
  const evRes = await fetch(`${base}/api/workspaces/${wsId}/events`, {
    headers: { origin: base, cookie: `ks_session=${g.session}` },
    signal: ctrl.signal,
  })
  const reader = (async () => {
    let buf = ""
    const dec = new TextDecoder()
    try {
      for await (const c of evRes.body as any) {
        buf += dec.decode(c, { stream: true })
        let i: number
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const blk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const line = blk.split("\n").find((x) => x.startsWith("data: "))
          if (line) events.push(JSON.parse(line.slice(6)))
        }
      }
    } catch {}
  })()

  try {
    const tRes = await post(`/api/workspaces/${wsId}/threads/${threadId}/turns`, { text })
    expect(tRes.status).toBe(202)
    const { turnId } = await tRes.json()
    const started = Date.now()
    while (!events.some((e) => e.type === "turn.completed" && e.turnId === turnId)) {
      if (Date.now() - started > 45_000) throw new Error("回合超时：" + JSON.stringify(events.map((e) => e.type)))
      await Bun.sleep(50)
    }
    await Bun.sleep(100)
    return { turnId, events }
  } finally {
    ctrl.abort()
    await reader
  }
}

test("renderConfig 在普通配置 TOML 顶层开启 show_raw_agent_reasoning，自检配置不开启", () => {
  const normal = renderConfig(workspacePaths("00000000-0000-4000-8000-000000000001"), "http://127.0.0.1:1/v1")
  const firstTable = normal.indexOf("\n[")
  expect(firstTable).toBeGreaterThan(0)
  const topLevel = normal.slice(0, firstTable)
  expect(topLevel).toMatch(/^show_raw_agent_reasoning = true$/m)
  expect(normal.slice(firstTable)).not.toContain("show_raw_agent_reasoning")

  const probe = renderConfig(createProbePaths("00000000-0000-4000-8000-000000000002"), "http://127.0.0.1:1/v1", {
    purpose: "probe",
    modelId: "probe-model",
  })
  expect(probe).not.toContain("show_raw_agent_reasoning")
})

test("OpenAI 协议单轮与多步工具调用完成后，GET /threads/:tid 仍完整保留 reasoning 文本", async () => {
  const wsId = (await (await post("/api/workspaces", { name: "reasoning-openai" })).json()).id
  const threadId = (await (await post(`/api/workspaces/${wsId}/threads`)).json()).id

  openAiScript.push(say("单轮最终回答。", "第一段推理思考\n第二行思考内容"))
  const single = await runTurn(wsId, threadId, "你好")
  expect(single.events.some((e) => e.type === "item.delta" && e.kind === "reasoning")).toBe(true)

  const read1 = await get(`/api/workspaces/${wsId}/threads/${threadId}`)
  const turn1Items = read1.turns?.[0]?.items ?? []
  const reasonings1 = turn1Items.filter((it: any) => it.type === "reasoning")
  expect(reasonings1.length).toBeGreaterThanOrEqual(1)
  expect(JSON.stringify(reasonings1)).toContain("第一段推理思考")
  expect(JSON.stringify(reasonings1)).toContain("第二行思考内容")
  expect(readFileSync(path.join(data, "workspaces", wsId, "codex-home/config.toml"), "utf8")).toMatch(/^show_raw_agent_reasoning = true$/m)

  openAiScript.push(
    execTool("echo step-ok", "先运行命令确认状态。"),
    say("两步完成。", "命令输出正常，整理回答。"),
  )
  await runTurn(wsId, threadId, "请跑一步命令再回答")
  const read2 = await get(`/api/workspaces/${wsId}/threads/${threadId}`)
  const turn2Items = read2.turns?.[1]?.items ?? []
  const reasonings2 = turn2Items.filter((it: any) => it.type === "reasoning")
  expect(reasonings2.length).toBeGreaterThanOrEqual(1)
  const raw2 = JSON.stringify(reasonings2)
  expect(raw2).toContain("先运行命令确认状态。")
  expect(raw2).toContain("命令输出正常，整理回答。")
}, 90_000)

test("Anthropic 协议思考完成后，GET /threads/:tid 仍保留 reasoning 文本", async () => {
  mode = "anthropic"
  anthropicReply = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Anthropic 推理第一行\nAnthropic 第二行" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-persist-1" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Anthropic 最终答复" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("")

  expect((await put("/api/settings", {
    provider: "deepseek",
    model: "deepseek-v4-pro",
    protocol: "anthropic-messages",
    baseURL: `http://127.0.0.1:${upstream.port}/anthropic`,
    reasoningEffort: "low",
  })).status).toBe(200)

  const wsId = (await (await post("/api/workspaces", { name: "reasoning-anthropic" })).json()).id
  const threadId = (await (await post(`/api/workspaces/${wsId}/threads`)).json()).id
  await runTurn(wsId, threadId, "你好")

  const read = await get(`/api/workspaces/${wsId}/threads/${threadId}`)
  const items = read.turns?.[0]?.items ?? []
  const reasonings = items.filter((it: any) => it.type === "reasoning")
  expect(reasonings.length).toBeGreaterThanOrEqual(1)
  expect(JSON.stringify(reasonings)).toContain("Anthropic 推理第一行")
  expect(JSON.stringify(reasonings)).toContain("Anthropic 第二行")
}, 60_000)
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
