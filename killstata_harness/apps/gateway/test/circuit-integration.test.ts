// D5：熔断的集成验证（真实 Gateway + 真实 Codex 沙箱 + 假模型）：死循环、反复报错、超预算、超时、内存、CPU。
// 每一条都要证明：回合被后端停下、已有产物保留、说明可读、遗留进程被清掉。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const ENV = ["KILLSTATA_TURN_TOKEN_BUDGET", "KILLSTATA_TURN_MAX_COMMANDS", "KILLSTATA_TURN_WALLCLOCK_S", "KILLSTATA_REPEAT_ERROR_LIMIT", "KILLSTATA_PROCESS_MEMORY_MB"]
const ALL_ENV = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY", "KILLSTATA_PROCESS_CPU_S", "UPSTREAM_BASE_URL", ...ENV]
const savedEnv = Object.fromEntries(ALL_ENV.map(k => [k, process.env[k]]))
for (const k of ENV) delete process.env[k]
const data = mkdtempSync(path.join(realpathSync(tmpdir()), "ks-cb-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"; process.env.KILLSTATA_PROCESS_CPU_S = "2"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null, usage?: any) => ({ choices: [{ index: 0, delta, finish_reason: f }], ...(usage ? { usage } : {}) })
const usage = (n: number) => ({ prompt_tokens: n, completion_tokens: 10, total_tokens: n + 10 })
let call_n = 0
const tool = (cmd: string, tokens = 100, yieldMs = 1500) => sse(d({ tool_calls: [{ index: 0, id: "c" + ++call_n, type: "function", function: { name: "exec_command", arguments: JSON.stringify({ cmd, yield_time_ms: yieldMs }) } }] }), d({}, "tool_calls", usage(tokens)), "[DONE]")
const say = (t: string) => sse(d({ content: t }), d({}, "stop", usage(100)), "[DONE]")
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) { bodies.push(await req.json()); const r = script.shift(); return new Response(r ?? say("脚本用完了"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const { readOutcomes } = await import("../src/outcomes")
const { workspacePaths } = await import("../src/workspaces")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}` }
const call = (method: string, p: string, body?: unknown) => fetch(base + p, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
let ws: string; let thread: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: () => boolean, ms = 90000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(80) } }
const out = () => path.join(data, "workspaces", ws, "outputs")
const alive = (marker: string) => spawnSync("pgrep", ["-f", marker]).stdout.toString().trim().split("\n").filter(Boolean).length

async function run(steps: string[], env: Record<string, string>, text = "开始", answer?: (i: any) => any) {
  for (const k of ENV) delete process.env[k]; Object.assign(process.env, env)
  script = steps; const from = events.length
  const r = await call("POST", `/api/workspaces/${ws}/threads/${thread}/turns`, { text }); expect(r.status).toBe(202)
  let answered = 0
  await waitFor(() => {
    const ia = events.slice(from).filter((e) => e.type === "interaction.requested")
    if (answer && ia.length > answered) { const e = ia[answered]!; answered++; setTimeout(() => void call("POST", `/api/workspaces/${ws}/interactions/${e.interaction.id}`, answer(e.interaction)), 6000) }
    return events.slice(from).some((e) => e.type === "turn.completed")
  })
  for (const k of ENV) delete process.env[k]
  const ev = events.slice(from)
  return { ev, halted: ev.find((e) => e.type === "turn.halted"), completed: ev.find((e) => e.type === "turn.completed"), notice: ev.find((e) => e.type === "notice" && e.level === "error") }
}

beforeAll(async () => {
  ws = (await (await call("POST", "/api/workspaces", { name: "熔断" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data:")); if (l) events.push(JSON.parse(l.slice(5))) } } } catch {} })()
  thread = (await (await call("POST", `/api/workspaces/${ws}/threads`)).json()).id
})
afterAll(() => {
  ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true })
  for (const k of ALL_ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
})

describe("熔断（后端强制）", () => {
  test("死循环：模型不停地发命令 → 超过命令条数上限被停下，已写的文件保留，说明可读", async () => {
    const r = await run([tool("echo 第一步 > keep.txt"), ...Array.from({ length: 12 }, (_, i) => tool(`echo 步骤${i}`))], { KILLSTATA_TURN_MAX_COMMANDS: "4" })
    expect(r.halted).toMatchObject({ kind: "commands" }); expect(r.halted.message).toContain("4 条"); expect(r.halted.message).toContain("保留")
    expect(r.notice.message).toBe(r.halted.message); expect(r.completed.status).toBe("interrupted")
    expect(readFileSync(path.join(out(), "keep.txt"), "utf8")).toContain("第一步")
    expect(bodies.length).toBeLessThan(10) // 脚本里有 13 步，模型请求在上限附近就被切断，没有被放任跑完
  }, 180000)

  test("反复报错：同一个错误连续出现 → 停下并请用户决定（换路径、换数字也算同一个错误）", async () => {
    const r = await run([1, 2, 3, 4, 5, 6].map((i) => tool(`python -c "import nonexistent_mod_${i}${i}"`)), { KILLSTATA_REPEAT_ERROR_LIMIT: "3", KILLSTATA_TURN_MAX_COMMANDS: "50" })
    expect(r.halted).toMatchObject({ kind: "repeat_error" }); expect(r.halted.message).toContain("连续出现了 3 次"); expect(r.halted.message).toContain("告诉模型怎么处理")
  }, 180000)

  test("超 token 预算：累计用量超过预算 → 停下，说明里有已用量与预算", async () => {
    const r = await run(Array.from({ length: 8 }, (_, i) => tool(`echo 轮${i}`, 400_000)), { KILLSTATA_TURN_TOKEN_BUDGET: "1000000", KILLSTATA_TURN_MAX_COMMANDS: "50" })
    expect(r.halted).toMatchObject({ kind: "tokens" }); expect(r.halted.message).toMatch(/已用 \d+\.\dM tokens，超过预算 1\.0M/)
  }, 180000)

  test("超时：命令跑个不停 → 墙钟超限被停下，并且遗留的死循环进程被杀掉", async () => {
    const marker = "KS_LOOP_MARK_" + Date.now()
    const r = await run([tool(`python -c "m='${marker}'; import time; exec('while True: time.sleep(0.2)')"`, 100, 30000)], { KILLSTATA_TURN_WALLCLOCK_S: "3", KILLSTATA_TURN_MAX_COMMANDS: "50" })
    expect(r.halted).toMatchObject({ kind: "wallclock" }); expect(r.halted.message).toContain("分钟")
    await waitFor(() => alive(marker) === 0, 15000) // 中断后遗留进程被清掉
  }, 180000)

  test("等你做决定的时间不计入墙钟：提问等了 6 秒（上限 3 秒）也不会被停", async () => {
    const q = sse(d({ tool_calls: [{ index: 0, id: "q" + ++call_n, type: "function", function: { name: "request_user_input", arguments: JSON.stringify({ questions: [{ id: "q", header: "决定", question: "选哪个？", options: [{ label: "甲", description: "a" }, { label: "乙", description: "b" }] }] }) } }] }), d({}, "tool_calls", usage(100)), "[DONE]")
    const r = await run([q, say("收到")], { KILLSTATA_TURN_WALLCLOCK_S: "3" }, "问我", () => ({ kind: "answers", answers: { q: ["甲"] } }))
    expect(r.halted).toBeUndefined(); expect(r.completed.status).toBe("completed")
  }, 180000)

  test("内存超限：进程吃掉大量内存 → 看门狗停下回合并杀掉该进程", async () => {
    const marker = "KS_MEM_MARK_" + Date.now()
    const r = await run([tool(`python -c "m='${marker}'; import time; x = bytearray(900*1024*1024); [x.__setitem__(i, 1) for i in range(0, len(x), 4096)]; time.sleep(120)"`, 100, 30000)], { KILLSTATA_PROCESS_MEMORY_MB: "300", KILLSTATA_TURN_MAX_COMMANDS: "50" })
    expect(r.halted).toMatchObject({ kind: "memory" }); expect(r.halted.message).toContain("MB")
    await waitFor(() => alive(marker) === 0, 15000)
  }, 180000)

  test("CPU 上限：沙箱里的 Python 死循环自己被系统终止（不靠 Gateway 的墙钟），命令返回非 0", async () => {
    const t0 = Date.now()
    const r = await run([tool(`python -c "while True: pass"`, 100, 8000), say("看到了")], { KILLSTATA_TURN_MAX_COMMANDS: "50" })
    expect(r.halted).toBeUndefined(); expect(r.completed.status).toBe("completed")
    expect(Date.now() - t0).toBeLessThan(40000)
    const toolMsg = bodies.at(-1).messages.filter((m: any) => m.role === "tool").at(-1).content as string
    expect(toolMsg).toMatch(/CPU time limit exceeded|exit code: 1[2-9]\d|Process exited with code 1[2-9]\d/i)
  }, 180000)

  test("熔断后马上开始新一轮：新回合刚启动的命令不会被上一次的清理误杀", async () => {
    const a = await run([tool("echo a1"), tool("echo a2"), tool("echo a3")], { KILLSTATA_TURN_MAX_COMMANDS: "2" }); expect(a.halted).toMatchObject({ kind: "commands" })
    const marker = "KS_NEWTURN_" + Date.now()
    // 紧接着发新消息；新回合里的命令要在清理触发（约 2.5 秒）之后仍然存活并正常结束
    const b = await run([tool(`python -c "m='${marker}'; import time; time.sleep(5); print('活下来了')"`, 100, 12000), say("完成")], {})
    expect(b.halted).toBeUndefined(); expect(b.completed.status).toBe("completed")
    expect(String(bodies.at(-1).messages.filter((m: any) => m.role === "tool").at(-1).content)).toContain("活下来了")
  }, 240000)

  test("E0：熔断与回合结束写入结果记录（种类、命令数）", async () => {
    const before = readOutcomes(workspacePaths(ws), thread).length
    const r = await run([tool("echo a"), tool("echo b"), tool("echo c"), tool("echo d")], { KILLSTATA_TURN_MAX_COMMANDS: "2" }); expect(r.halted).toMatchObject({ kind: "commands" })
    await waitFor(() => readOutcomes(workspacePaths(ws), thread).slice(before).some((x) => x.kind === "turn_completed"), 20000)
    const rows = readOutcomes(workspacePaths(ws), thread).slice(before)
    expect(rows.find((x) => x.kind === "turn_halted")).toMatchObject({ haltKind: "commands" })
    const done = rows.find((x) => x.kind === "turn_completed")!; expect(done).toMatchObject({ status: "interrupted" }); expect(done.commands).toBeGreaterThanOrEqual(2)
  }, 180000)

  test("正常研究不受影响：几条正常命令、成功收尾，不会被误停", async () => {
    const r = await run([tool("echo ok > a.txt"), tool("echo ok2 > b.txt"), say("完成")], {})
    expect(r.halted).toBeUndefined(); expect(r.completed.status).toBe("completed"); expect(existsSync(path.join(out(), "b.txt"))).toBe(true)
  }, 180000)
})
