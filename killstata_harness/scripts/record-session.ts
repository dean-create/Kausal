import { rejectLegacyRealEntry } from "../evals/runner/experiment"
rejectLegacyRealEntry("record-session")
// 以下保留旧录制器作历史；无审批不读取key、启动Gateway或落盘真实录像。
// 录制真实会话：真实 Gateway + 真实 Codex + 真实 DeepSeek，同时录下
//  · Gateway 发给浏览器的 SSE 事件（Web 回放用）
//  · app-server 的 JSON-RPC 收发（核对协议用）
// 只聊天或用极小的合成内容，不做研究。需要 DEEPSEEK_API_KEY（环境变量或 .env）；会花很少的钱。
// 用法：bun scripts/record-session.ts [场景名...]    输出到 apps/web/e2e/fixtures/sessions/
// 写文件前会对内容做脱敏（用户名、数据目录）并扫描密钥：命中就拒绝写入。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

if (!process.env.DEEPSEEK_API_KEY) { console.log("SKIPPED: 未设置 DEEPSEEK_API_KEY，没有录制（未验证）"); process.exit(0) }
const KEY = process.env.DEEPSEEK_API_KEY
const parent = mkdtempSync(path.join(tmpdir(), "ks-rec-")); const dataDir = path.join(parent, ".killstata-harness"); mkdirSync(dataDir)
process.env.KILLSTATA_DATA_DIR = dataDir; delete process.env.UPSTREAM_BASE_URL
const OUT = path.resolve(import.meta.dir, "../apps/web/e2e/fixtures/sessions")

type Rec = { t: number; dir?: "in" | "out"; msg?: any; ev?: any }
let t0 = Date.now(); let rpcLog: Rec[] = []; let evLog: Rec[] = []
// 旁路记录 RPC：不改生产代码，包一层
const { CodexRpc } = await import("../packages/codex-client/src/rpc")
const proto = CodexRpc.prototype as any
const onMessage = proto.onMessage; proto.onMessage = function (m: any) { rpcLog.push({ t: Date.now() - t0, dir: "in", msg: m }); return onMessage.call(this, m) }
const call = proto.call; proto.call = function (method: string, params: any, ms?: number) { rpcLog.push({ t: Date.now() - t0, dir: "out", msg: { method, params } }); return call.call(this, method, params, ms) }
const respond = proto.respond; proto.respond = function (id: any, result: any) { rpcLog.push({ t: Date.now() - t0, dir: "out", msg: { id, result } }); return respond.call(this, id, result) }

const { startGateway } = await import("../apps/gateway/src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const post = async (p: string, body: unknown = {}) => { const r = await fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) as any } }
const ws = (await post("/api/workspaces", { name: "录制" })).json.id as string
const events: any[] = []; const ctrl = new AbortController()
;(async () => { const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal }); let buf = ""; const dec = new TextDecoder()
  try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const line = b.split("\n").find((l) => l.startsWith("data: ")); if (line) { const ev = JSON.parse(line.slice(6)); events.push(ev); evLog.push({ t: Date.now() - t0, ev }) } } } } catch { /* 结束 */ } })()
const waitFor = async (pred: (e: any) => boolean, from: number, ms = 150000) => { const s = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - s > ms) throw new Error("超时"); await Bun.sleep(50) } }
for (let i = 0; i < 200 && !events.some((e) => e.type === "worker.status" && e.status === "ready"); i++) await Bun.sleep(100)

const startThread = async () => (await post(`/api/workspaces/${ws}/threads`)).json.id as string
/** 一个回合：发送，遇到提问就按 answers 回答，遇到审批就允许，直到回合结束。 */
async function turn(thread: string, text: string, o: { mode?: "plan" | "default"; answers?: string[]; stopAfterMs?: number; steer?: { afterMs: number; text: string } } = {}) {
  const from = events.length; const r = await post(`/api/workspaces/${ws}/threads/${thread}/turns`, { text, ...(o.mode ? { mode: o.mode } : {}) })
  if (r.status !== 202) throw new Error(`发送失败 ${r.status} ${JSON.stringify(r.json)}`)
  const turnId = r.json.turnId as string; const started = Date.now(); let answered = 0, steered = false, stopped = false
  for (;;) {
    const done = events.slice(from).find((e) => e.type === "turn.completed" && e.turnId === turnId); if (done) return { from, turnId, status: done.status as string }
    const ask = events.slice(from).find((e) => e.type === "interaction.requested" && !(e as any)._handled)
    if (ask) { (ask as any)._handled = true; const i = ask.interaction
      if (i.kind === "question") await post(`/api/workspaces/${ws}/interactions/${i.id}`, { kind: "answers", answers: Object.fromEntries(i.questions.map((q: any) => [q.id, [o.answers?.[answered] ?? q.options?.[0]?.label ?? "好的"]])) }), answered++
      else await post(`/api/workspaces/${ws}/interactions/${i.id}`, { kind: "decision", approve: true }) }
    if (o.steer && !steered && Date.now() - started > o.steer.afterMs) { steered = true; await post(`/api/workspaces/${ws}/threads/${thread}/steer`, { text: o.steer.text, turnId, clientRequestId: "rec-steer" }) }
    if (o.stopAfterMs && !stopped && Date.now() - started > o.stopAfterMs) { stopped = true; await post(`/api/workspaces/${ws}/threads/${thread}/interrupt`, { turnId }) }
    if (Date.now() - started > 150000) throw new Error("回合超时")
    await Bun.sleep(60)
  }
}

const scenarios: Record<string, () => Promise<{ thread: string; note: string }>> = {
  // 截图里的场景：打招呼 + 问能做什么（模型会先看一眼输入目录）
  "greeting-capabilities": async () => { const t = await startThread(); await turn(t, "你好"); await turn(t, "你可以做什么？"); return { thread: t, note: "两轮问答；第二轮模型会运行 ls 看输入目录，带思考过程" } },
  // 模型主动提问，用户作答
  "ask-user": async () => { const t = await startThread(); await turn(t, "我想给朋友推荐一本书，但你不知道他的口味。请不要猜，用提问工具问我他喜欢哪类书（给出 3 个选项），拿到答案后再推荐一本。"); return { thread: t, note: "模型用 request_user_input 提问，脚本选第一项" } },
  // 先出方案，再按此执行
  "plan-mode": async () => { const t = await startThread(); await turn(t, "我想比较两种学习方法对考试成绩的影响，先给我一个简短的分析方案，不要执行。", { mode: "plan" }); await turn(t, "按这个方案执行。", { mode: "default" }); return { thread: t, note: "先出方案模式一轮，然后按此执行；执行时可能提问" } },
  // 命令成功与失败的显示
  "command-steps": async () => { const t = await startThread(); await turn(t, "依次运行两条命令：先 echo hello-ux，再 cat 不存在的文件.txt（它会失败）。然后用一句话说明两条命令各自的结果。"); return { thread: t, note: "一条成功一条失败的命令步骤" } },
  // 运行中补充，然后停止
  "steer-and-stop": async () => { const t = await startThread(); await turn(t, "写一个 400 字的故事，主角是一只猫。", { steer: { afterMs: 1500, text: "补充：主角改成一只狗。" } }); const r = await turn(t, "再写一个 500 字的故事，主角是一只兔子。", { stopAfterMs: 2500 }); return { thread: t, note: `第一轮运行中补充；第二轮 2.5 秒后停止（状态 ${r.status}）` } },
}

// ---- 脱敏与密钥扫描 ----
const home = homedir(); const user = path.basename(home)
const scrub = (s: string) => s.replaceAll(parent, "/Users/user").replaceAll(path.dirname(path.resolve(import.meta.dir)), "/Users/user/killstata_harness").replaceAll(home, "/Users/user").replaceAll(`/${user}/`, "/user/").replaceAll(`/Users/${user}`, "/Users/user")
const PATTERNS = [/sk-[A-Za-z0-9_-]{16,}/, /Bearer [A-Za-z0-9._~+/=-]{20,}/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/]
function clean(obj: unknown): string {
  const text = scrub(JSON.stringify(obj)).replace(new RegExp(`(?<![A-Za-z0-9_])${user}(?![A-Za-z0-9_])`, "g"), "user") // 紧凑格式；ls 输出里的属主也是账号名
  if (text.includes(KEY)) throw new Error("录制内容里出现了密钥，拒绝写入")
  for (const p of PATTERNS) { const m = p.exec(text); if (m) throw new Error(`录制内容命中密钥格式 ${p}，拒绝写入`) }
  if (new RegExp(`(?<![A-Za-z0-9_])${user}(?![A-Za-z0-9_])`).test(text)) throw new Error("脱敏后仍有账号名，拒绝写入")
  return text
}

const want = process.argv.slice(2); const names = want.length ? want : Object.keys(scenarios)
mkdirSync(OUT, { recursive: true })
let failed = 0
for (const name of names) {
  const run = scenarios[name]; if (!run) { console.log("没有这个场景：" + name); failed++; continue }
  t0 = Date.now(); rpcLog = []; evLog = []; const from = events.length
  try {
    const { thread, note } = await run()
    await Bun.sleep(800) // 等收尾事件
    const codexVersion = (Bun.spawnSync([path.resolve(import.meta.dir, "../.cache/npm-codex/node_modules/.bin/codex"), "--version"]).stdout.toString().trim())
    const body = clean({ meta: { scenario: name, note, thread, model: "deepseek-flash", codexRuntime: codexVersion, recordedAt: new Date().toISOString().slice(0, 10), events: evLog.length, rpc: rpcLog.length }, events: evLog.map((x) => ({ t: x.t, ev: x.ev })), rpc: rpcLog.map((x) => ({ t: x.t, dir: x.dir, msg: x.msg })) })
    writeFileSync(path.join(OUT, `${name}.json`), body + "\n"); console.log(`✓ ${name}：${evLog.length} 条事件，${rpcLog.length} 条 RPC，${(body.length / 1024).toFixed(0)}KB`)
  } catch (e) { failed++; console.log(`✗ ${name}：${(e as Error).message}`) }
  void from
}
ctrl.abort(); g.stop(); rmSync(parent, { recursive: true, force: true }); process.exit(failed ? 1 : 0)
