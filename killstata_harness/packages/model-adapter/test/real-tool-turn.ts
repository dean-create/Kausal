import { rejectLegacyRealEntry } from "../../../evals/runner/experiment"
rejectLegacyRealEntry("real-tool-turn")
// 以下保留旧探针实现作历史；入口现固定拒绝，无审批时不读取key、不调用模型。
// 真实模型的思考+工具调用往返（只验证链路，不涉及研究业务）。需要 DEEPSEEK_API_KEY，否则退出码 2。
import { CodexRpc } from "../../codex-client/src/rpc"
import { startAdapter } from "../src/server"
if (!process.env.DEEPSEEK_API_KEY) { console.log("SKIPPED: 未设置 DEEPSEEK_API_KEY"); process.exit(2) }
const bodies: any[] = []; const statuses: number[] = []
const adapter = startAdapter({ upstreamBaseURL: "https://api.deepseek.com/v1", port: 18932, apiKey: () => process.env.DEEPSEEK_API_KEY,
  fetchImpl: (async (u: string, init: any) => { bodies.push(JSON.parse(init.body)); const r = await fetch(u, init); statuses.push(r.status); return r }) as any })
const rpc = new CodexRpc({ KILLSTATA_ADAPTER_TOKEN: "x" }); await rpc.init()
const st = await rpc.call("thread/start", { sandbox: "read-only", approvalPolicy: "never", baseInstructions: "你是助手。需要信息时调用工具，不要猜测。" })
await rpc.call("turn/start", { threadId: st.result.thread.id, input: [{ type: "text", text: "运行 pwd 命令，然后告诉我当前目录。" }] })
for (let i = 0; i < 1200 && !rpc.notes.some((n) => n.method === "turn/completed"); i++) await Bun.sleep(100)
rpc.close(); adapter.stop(true)
const done = rpc.notes.find((n) => n.method === "turn/completed")
const msgs = bodies.flatMap((b) => b.messages)
const usedTool = msgs.some((m: any) => m.role === "tool")
const replayed = msgs.some((m: any) => m.role === "assistant" && m.tool_calls && typeof m.reasoning_content === "string" && m.reasoning_content.length > 0)
const text = rpc.notes.filter((n) => n.method === "item/completed" && n.params.item.type === "agentMessage").map((n) => n.params.item.text).join("")
console.log(JSON.stringify({ status: done?.params.turn.status, error: done?.params.turn.error ?? null, model: bodies[0]?.model, requests: bodies.length, statuses, usedTool, reasoningReplayed: replayed, answer: text.slice(0, 160) }, null, 1))
process.exit(done?.params.turn.status === "completed" && usedTool ? 0 : 1)
