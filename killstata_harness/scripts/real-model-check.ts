import { rejectLegacyRealEntry } from "../evals/runner/experiment"
rejectLegacyRealEntry("real-model-check")
// 以下保留旧检查作历史；无审批不读取key、不调用模型，后续批次走受控runner。
// 真实模型遵从度检查（H1/H5/H6）：走真实 Gateway + 真实 DeepSeek，用无业务含义的探针句子。
// 只看机制是否生效，不判断任何研究结论。需要环境变量 DEEPSEEK_API_KEY；每次使用独立数据目录。
// 用法：DEEPSEEK_API_KEY=... bun scripts/real-model-check.ts [conventions|plan|compact]...
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

if (!process.env.DEEPSEEK_API_KEY) { console.log("未设置 DEEPSEEK_API_KEY，跳过（标为未验证）"); process.exit(0) }
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "ks-real-"))
const { startGateway } = await import("../apps/gateway/src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const cookie = ((await fetch(g.launchUrl, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0]!
const H = (x: Record<string, string> = {}) => ({ cookie, origin: base, ...x })
const call = async (method: string, p: string, body?: unknown, raw?: BodyInit) => {
  const r = await fetch(base + p, { method, headers: H(body !== undefined ? { "content-type": "application/json" } : {}), body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) })
  const t = await r.text(); let j: any; try { j = JSON.parse(t) } catch { j = t }
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${String(t).slice(0, 200)}`)
  return j
}
type Ev = { type: string; [k: string]: any }

/** 为一个工作区订阅事件；每个回合结束时解析等待者。 */
function session(wsPath: string) {
  const events: Ev[] = []; const waiters: Array<(e: Ev) => void> = []
  const ac = new AbortController()
  void (async () => {
    const r = await fetch(base + wsPath + "/events", { headers: H(), signal: ac.signal })
    const dec = new TextDecoder(); let buf = ""
    for await (const chunk of r.body as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true }); let i
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i).split("\n").find((l) => l.startsWith("data:")); buf = buf.slice(i + 2); if (!line) continue
        const e: Ev = JSON.parse(line.slice(5)); events.push(e)
        if (e.type === "interaction.requested") void call("POST", `${wsPath}/interactions/${e.interaction.id}`, e.interaction.kind === "question" ? { kind: "answers", answers: Object.fromEntries(e.interaction.questions.map((q: any) => [q.id, ["请继续"]])) } : { kind: "decision", approve: false }).catch(() => {})
        if (e.type === "turn.completed") waiters.splice(0).forEach((w) => w(e))
      }
    }
  })().catch(() => {})
  const turn = async (tid: string, text: string, ms = 240000) => {
    const done = new Promise<Ev>((r) => waiters.push(r)); const mark = events.length
    await call("POST", `${wsPath}/threads/${tid}/turns`, { text })
    const e = await Promise.race([done, new Promise<Ev>((r) => setTimeout(() => r({ type: "timeout" }), ms))])
    return { end: e, events: events.slice(mark) }
  }
  const lastAnswer = async (tid: string) => {
    const thr = await call("GET", `${wsPath}/threads/${tid}`)
    return [...(thr.turns ?? []).flatMap((t: any) => t.items)].reverse().find((i: any) => i.type === "agentMessage")?.text ?? ""
  }
  return { events, turn, lastAnswer, stop: () => ac.abort() }
}
const fresh = async (name: string) => { const ws = await call("POST", "/api/workspaces", { name }); const p = `/api/workspaces/${ws.id}`; return { ws, p, s: session(p) } }
const results: { name: string; ok: boolean; detail: string }[] = []
const report = (name: string, ok: boolean, detail: string) => { results.push({ name, ok, detail }); console.log(`${ok ? "✓" : "✗"} ${name}  ${detail}`) }
const want = process.argv.slice(2); const run = (k: string) => !want.length || want.includes(k)

if (run("conventions")) {
  const { ws, p, s } = await fresh("探针-约定")
  await call("PUT", `${p}/conventions`, { text: "## 其他约定\n每条回答的第一行必须原样写出：【探针-约定已读-K7】\n" })
  const t = await call("POST", `${p}/threads`)
  const r = await s.turn(t.id, "用一句话说说你打算怎么开始一项数据分析。")
  const ans = await s.lastAnswer(t.id)
  report("H6 新线程遵从工作区约定（回答首行含探针标记）", ans.trimStart().startsWith("【探针-约定已读-K7】"), `回答前 60 字：${ans.slice(0, 60).replace(/\n/g, " ")}`)
  s.stop(); void ws; void r
}

if (run("plan")) {
  const { p, s } = await fresh("探针-计划")
  await call("POST", `${p}/files/inputs?name=tiny.csv`, undefined, "id,y,x\n1,2,3\n2,4,5\n3,6,7\n4,8,9\n")
  const t = await call("POST", `${p}/threads`)
  const r = await s.turn(t.id, "请对 inputs/tiny.csv 依次做三件事：1) 查看列名和行数；2) 计算 y 的均值；3) 把两个数字写入 outputs/probe.txt。这是多步任务。")
  const plans = r.events.filter((e) => e.type === "plan.updated")
  console.log("  回合结束：", r.end.type, "；工具/步骤：", JSON.stringify(r.events.filter((e) => e.type === "item.started").map((e) => e.item?.type === "dynamicToolCall" ? e.item.tool : e.item?.type)))
  const statuses = plans.map((e) => (e.plan ?? []).map((x: any) => x.status).join(","))
  report("H5 多步任务里模型主动调用 update_plan", plans.length >= 1, `plan.updated 事件 ${plans.length} 次；状态序列 ${JSON.stringify(statuses.slice(0, 4))}`)
  report("H5 计划状态在回合内有推进（至少两次更新且不全相同）", plans.length >= 2 && new Set(statuses).size >= 2, `${plans.length} 次更新`)
  s.stop()
}

if (run("compact")) {
  const { p, s } = await fresh("探针-压缩")
  await call("POST", `${p}/files/inputs?name=tiny.csv`, undefined, "id,y,x\n1,2,3\n2,4,5\n3,6,7\n")
  const t = await call("POST", `${p}/threads`)
  await s.turn(t.id, "记住以下两条，之后会问你。研究问题：x 对 y 的关联。用户口径要求（原文）：探针口径-Q9X，不得改写。数据文件是 inputs/tiny.csv。现在只回答“已记录”。")
  await s.turn(t.id, "已放弃的设定：不使用 z 变量，原因：探针原因-R4。请回答“已记录”。")
  const before = s.events.length
  await call("POST", `${p}/threads/${t.id}/compact`)
  const until = Date.now() + 120000
  while (Date.now() < until && !s.events.slice(before).some((e) => e.type === "item.completed" && e.item?.type === "contextCompaction") && !s.events.slice(before).some((e) => e.type === "turn.completed")) await Bun.sleep(500)
  await Bun.sleep(1500)
  const compacted = s.events.slice(before).some((e) => JSON.stringify(e).includes("contextCompaction"))
  const r = await s.turn(t.id, "请逐字复述：1) 我给的用户口径要求；2) 已放弃的设定及原因；3) 数据文件路径；4) 研究问题。若记不清请写“未确定”。")
  const ans = await s.lastAnswer(t.id)
  report("H1 手动压缩已发生", compacted, `contextCompaction 事件${compacted ? "出现" : "未出现"}`)
  for (const [k, needle] of [["口径原文", "探针口径-Q9X"], ["放弃设定原因", "探针原因-R4"], ["数据文件路径", "tiny.csv"]] as const) report(`H1 压缩后仍保留：${k}`, ans.includes(needle), `回答${ans.includes(needle) ? "含" : "不含"}「${needle}」`)
  s.stop(); void r
}

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} 项符合`)
g.stop(); process.exit(0)
