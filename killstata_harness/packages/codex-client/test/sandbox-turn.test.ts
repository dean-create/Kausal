// S2：模型回合里的 exec_command 同样受 research 档案约束（假模型下令读取沙箱外文件）。
import { describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CodexRpc, harnessRoot } from "../src/rpc"
import { researchProfileToml } from "../src/profile"
import { startAdapter } from "../../model-adapter/src/server"

const base = path.join(harnessRoot, ".cache/sandbox-turn-test"); const home = path.join(base, "codex-home")
const inputs = path.join(base, "ws/inputs"); const outputs = path.join(base, "ws/outputs"); const secret = path.join(base, "outside/token.txt")
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })

describe("模型回合内的沙箱", () => {
  test("exec_command 读不到沙箱外文件，上游收到的工具结果不含其内容", async () => {
    rmSync(base, { recursive: true, force: true })
    for (const p of [inputs, outputs, path.dirname(secret), path.join(home, "home")]) mkdirSync(p, { recursive: true })
    writeFileSync(secret, "TOPSECRET")
    writeFileSync(path.join(home, "config.toml"), researchProfileToml({ inputs, outputs }).replace("[permissions.research]", `model = "deepseek-chat"\nmodel_provider = "adapter"\napproval_policy = "never"\n[features]\nmulti_agent = false\n[skills.bundled]\nenabled = false\n[model_providers.adapter]\nname = "a"\nbase_url = "http://127.0.0.1:18934/v1"\nenv_key = "KILLSTATA_ADAPTER_TOKEN"\n[permissions.research]`))
    const upstream: any[] = []
    const adapter = startAdapter({ upstreamBaseURL: "http://fake/v1", port: 18934, apiKey: () => "k", fetchImpl: (async (_u: string, init: any) => {
      const body = JSON.parse(init.body); upstream.push(body)
      return new Response(body.messages.some((m: any) => m.role === "tool") ? sse(d({ content: "已尝试" }), d({}, "stop"), "[DONE]")
        : sse(d({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd: `cat ${secret}`, yield_time_ms: 1500 }) } }] }), d({}, "tool_calls"), "[DONE]"))
    }) as any })
    const rpc = new CodexRpc({ KILLSTATA_ADAPTER_TOKEN: "x" }, home); await rpc.init()
    const st = await rpc.call("thread/start", { cwd: outputs, permissions: "research", approvalPolicy: "never", baseInstructions: "测试" })
    expect(st.error).toBeUndefined()
    await rpc.call("turn/start", { threadId: st.result.thread.id, input: [{ type: "text", text: "读文件" }] })
    for (let i = 0; i < 200 && !rpc.notes.some((n) => n.method === "turn/completed"); i++) await Bun.sleep(100)
    rpc.close(); adapter.stop(true)
    const tool = upstream[1]?.messages.find((m: any) => m.role === "tool")
    expect(tool).toBeDefined(); expect(JSON.stringify(upstream)).not.toContain("TOPSECRET")
    expect(tool.content).toContain("Process exited with code 1"); expect(tool.content).not.toContain("TOPSECRET")
    expect(rpc.serverRequests.length).toBe(0) // approval_policy=never：沙箱拒绝不会升级为向用户提问
  }, 60000)
})
