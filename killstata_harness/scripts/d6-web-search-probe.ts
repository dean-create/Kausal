// D6 调研探针：在真实 Codex 上打开 web_search，看 Codex 发给适配层什么、适配层又发给上游什么。
// 不联网、不用真实模型：上游是本地假服务。用法：bun scripts/d6-web-search-probe.ts [disabled|cached|indexed|live]
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CodexRpc, harnessRoot } from "../packages/codex-client/src/rpc"
import { startAdapter } from "../packages/model-adapter/src/server"

const mode = process.argv[2] ?? "live"
const base = path.join(harnessRoot, ".cache/d6-probe", mode); rmSync(base, { recursive: true, force: true }); mkdirSync(path.join(base, "home"), { recursive: true })
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const chat: any[] = []; const responses: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { chat.push(await req.json()); return new Response(sse({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"), { headers: { "content-type": "text/event-stream" } }) } })
const adapter = startAdapter({ upstreamBaseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: () => "k", port: 0 })
// 代理：记录 Codex 发给适配层的 Responses 请求，再原样转给真正的适配层
const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  const body = await req.text(); try { responses.push(JSON.parse(body)) } catch {}
  return fetch(`http://127.0.0.1:${adapter.port}${new URL(req.url).pathname}`, { method: "POST", headers: { "content-type": "application/json" }, body })
} })
writeFileSync(path.join(base, "config.toml"), `model = "deepseek-flash"
model_provider = "adapter"
approval_policy = "never"
sandbox_mode = "read-only"
project_doc_max_bytes = 0
web_search = "${mode}"
[model_providers.adapter]
name = "probe"
base_url = "http://127.0.0.1:${proxy.port}/v1"
env_key = "PROBE_TOKEN"
wire_api = "responses"
[features]
multi_agent = false
multi_agent_v2 = false
memories = false
apps = false
goals = false
plugins = false
[skills.bundled]
enabled = false
`)
const rpc = new CodexRpc({ PROBE_TOKEN: "x" }, base, base); await rpc.init()
const st = await rpc.call("thread/start", { cwd: base, permissions: ":read-only", approvalPolicy: "never", baseInstructions: "测试" })
if (st.error) { console.log("thread/start 出错：", JSON.stringify(st.error).slice(0, 300)) }
else {
  await rpc.call("turn/start", { threadId: st.result.thread.id, input: [{ type: "text", text: "你好" }] })
  for (let i = 0; i < 150 && !rpc.notes.some((n) => n.method === "turn/completed"); i++) await Bun.sleep(100)
}
rpc.close(); adapter.stop(true); proxy.stop(true); upstream.stop(true)
const rt = (responses[0]?.tools ?? []).map((t: any) => (t.type === "function" || t.type === "custom" ? `${t.type}:${t.name}` : t.type))
const ct = (chat[0]?.tools ?? []).map((t: any) => `function:${t.function?.name}`)
console.log(JSON.stringify({ mode, codexToAdapter_toolTypes: rt, adapterToUpstream_toolNames: ct, webSearchInCodexRequest: rt.some((x: string) => x.startsWith("web_search")), webSearchReachesModel: JSON.stringify(chat[0] ?? {}).includes("web_search") }, null, 1))
process.exit(0)
