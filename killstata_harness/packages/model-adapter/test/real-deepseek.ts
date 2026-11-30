import { rejectLegacyRealEntry } from "../../../evals/runner/experiment"
rejectLegacyRealEntry("real-deepseek")
// 以下保留旧探针实现作历史；入口现固定拒绝，无审批时不读取key、不调用模型。
// 真实连通（需要 DEEPSEEK_API_KEY；未设置则跳过，退出码 2）。运行：DEEPSEEK_API_KEY=... bun packages/model-adapter/test/real-deepseek.ts
import { spawn } from "node:child_process"
import path from "node:path"
import { startAdapter } from "../src/server"
if (!process.env.DEEPSEEK_API_KEY) { console.log("SKIPPED: 未设置 DEEPSEEK_API_KEY，真实连通未验证"); process.exit(2) }
const root = path.resolve(import.meta.dir, "../../..")
const codexHome = path.join(root, ".codex-home")
const adapter = startAdapter({ upstreamBaseURL: "https://api.deepseek.com/v1", port: 18932, apiKey: () => process.env.DEEPSEEK_API_KEY })
const child = spawn(path.join(root, ".cache/npm-codex/node_modules/.bin/codex"), ["app-server", "--listen", "stdio://"], {
  env: { PATH: process.env.PATH ?? "", HOME: path.join(codexHome, "home"), CODEX_HOME: codexHome, KILLSTATA_ADAPTER_TOKEN: "x", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
  stdio: ["pipe", "pipe", "inherit"], cwd: root })
let buf = ""; const w = new Map<number, (m: any) => void>(); const notes: any[] = []
child.stdout.on("data", (x) => { buf += x; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue; const m = JSON.parse(l); if (m.id !== undefined && w.has(m.id)) { w.get(m.id)!(m); w.delete(m.id) } else notes.push(m) } })
let id = 0
const send = (method: string, params: any) => new Promise<any>((res) => { const n = ++id; w.set(n, res); child.stdin.write(JSON.stringify({ id: n, method, params }) + "\n") })
await send("initialize", { clientInfo: { name: "real", title: "real", version: "0" }, capabilities: { experimentalApi: true } })
child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n")
const st = await send("thread/start", { cwd: root, sandbox: "read-only", approvalPolicy: "never", baseInstructions: "你是计量研究助手，用中文简短回答。" })
await send("turn/start", { threadId: st.result.thread.id, input: [{ type: "text", text: "用一句话说明什么是双向固定效应。" }] })
for (let i = 0; i < 600 && !notes.some((n) => n.method === "turn/completed"); i++) await Bun.sleep(100)
child.kill("SIGTERM"); adapter.stop(true)
const done = notes.find((n) => n.method === "turn/completed")
const msg = notes.filter((n) => n.method === "item/completed" && n.params.item.type === "agentMessage").map((n) => n.params.item.text).join("")
console.log(JSON.stringify({ status: done?.params.turn.status, error: done?.params.turn.error ?? null, answer: msg.slice(0, 200) }, null, 1))
process.exit(done?.params.turn.status === "completed" && msg ? 0 : 1)
