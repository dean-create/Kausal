// H6：工作区研究约定。机制测试，不涉及任何口径内容。真实 Codex + 真实 Gateway + 假模型。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const logs: string[] = []
for (const k of ["log", "error", "warn", "info"] as const) { const o = console[k].bind(console); console[k] = (...a: any[]) => { logs.push(a.map(String).join(" ")); o(...a) } }
const data = mkdtempSync(path.join(tmpdir(), "ks-conv-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
const say = (t: string) => sse(d({ content: t }), d({}, "stop"), "[DONE]")
const callTool = (name: string, args: object) => sse(d({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }), d({}, "tool_calls"), "[DONE]")
let script: string[] = []; const bodies: any[] = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return new Response(script.shift() ?? say("默认回复"), { headers: { "content-type": "text/event-stream" } }) } })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const call = (p: string, method = "GET", body?: unknown) => fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
import { conventionsFile, globalConventionsFile, migrateAllLegacyConventions } from "../src/conventions"
import { workspacePaths } from "../src/workspaces"
let ws: string; const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from = 0, ms = 60000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(30) } }
const put = (text: string) => call(`/api/workspaces/${ws}/conventions`, "PUT", { text })
const wsDir = () => path.join(data, "workspaces", ws)
async function run(thread: string | undefined, text: string, replies: string[]) {
  script = replies; const t = thread ?? (await (await call(`/api/workspaces/${ws}/threads`, "POST", {})).json()).id as string
  const n = bodies.length, from = events.length
  await call(`/api/workspaces/${ws}/threads/${t}/turns`, "POST", { text }); await waitFor((e) => e.type === "turn.completed", from); await Bun.sleep(100)
  return { thread: t, requests: bodies.slice(n), joined: JSON.stringify(bodies.slice(n).map((b) => b.messages)) }
}
beforeAll(async () => {
  ws = (await (await call("/api/workspaces", "POST", { name: "conv" })).json()).id
  const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal })
  ;(async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })()
  await waitFor((e) => e.type === "worker.status" && e.status === "ready")
})
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }) })

const MARK = "CONV-MARK-7f3a9"
describe("H6 研究约定：保存、读取、上限与自动迁移", () => {
  test("默认为空；保存后写入全局路径且可读；全空白等同于清空", async () => {
    expect(await (await call(`/api/workspaces/${ws}/conventions`)).json()).toMatchObject({ text: "", maxBytes: 8192 })
    expect((await put(`## 样本筛选\n${MARK}`)).status).toBe(200)
    expect((await (await call(`/api/workspaces/${ws}/conventions`)).json()).text).toContain(MARK)
    expect(existsSync(globalConventionsFile())).toBe(true)
    expect((await put("  \n ")).status).toBe(200); expect(existsSync(globalConventionsFile())).toBe(false)
  })
  test("旧工作区 conventions.md 在启动迁移时自动迁移到全局并移入 trash（GET 纯只读）", async () => {
    const legacyPath = conventionsFile(workspacePaths(ws))
    await Bun.write(legacyPath, `## 旧工作区约定\n${MARK}-LEGACY`)
    expect(existsSync(globalConventionsFile())).toBe(false)
    const before = await (await call(`/api/workspaces/${ws}/conventions`)).json()
    expect(before.text).toBe("")
    expect(existsSync(legacyPath)).toBe(true)
    const mig = migrateAllLegacyConventions()
    expect(mig.migrated).toBe(1)
    const got = await (await call(`/api/workspaces/${ws}/conventions`)).json()
    expect(got.text).toContain(`${MARK}-LEGACY`)
    expect(existsSync(globalConventionsFile())).toBe(true)
    expect(existsSync(legacyPath)).toBe(false)
    const trashDir = path.join(data, "trash")
    expect(existsSync(trashDir)).toBe(true)
    expect(readdirSync(trashDir).some((n) => n.endsWith("-conventions.md"))).toBe(true)
    await put("")
  })
  test("超过 8KB 被拒绝（413，不截断、不改原文件）；恰好 8KB 可保存", async () => {
    await put("原有内容")
    const big = "约".repeat(2800) // 8400 字节
    const r = await put(big); expect(r.status).toBe(413); const j = await r.json(); expect(j.code).toBe("too_large"); expect(j.error).toMatch(/8KB/)
    expect((await (await call(`/api/workspaces/${ws}/conventions`)).json()).text).toBe("原有内容")
    expect((await put("a".repeat(8192))).status).toBe(200); expect((await put("a".repeat(8193))).status).toBe(413)
    expect((await call(`/api/workspaces/${ws}/conventions`, "PUT", { text: 5 })).status).toBe(400)
    await put("")
  })
})

describe("H6 研究约定：注入时机与范围", () => {
  test("约定为空时不注入；修改后已有线程下一轮立即生效，清空后下一轮移除约定", async () => {
    await put("")
    const a = await run(undefined, "第一轮", [say("好")])
    expect(a.joined).not.toContain("研究约定"); expect(a.joined).not.toContain(MARK)
    await put(`## 变量命名\n${MARK}-V1`)
    const b = await run(undefined, "新线程", [say("好")])
    expect(b.joined).toContain("研究约定"); expect(b.joined).toContain(`${MARK}-V1`)
    await put(`## 变量命名\n${MARK}-V2`)
    const sameThread = await run(b.thread, "同一线程修改后下一轮", [say("好")])
    const lastMsgs = JSON.stringify(sameThread.requests.at(-1)?.messages ?? [])
    expect(lastMsgs).toContain(`${MARK}-V2`)
    await put("")
    const cleared = await run(b.thread, "同一线程清空后下一轮", [say("好")])
    const clearedSys = (cleared.requests.at(-1)?.messages ?? []).filter((m: any) => m.role === "developer" || m.role === "system")
    expect(String(clearedSys.at(-1)?.content ?? "")).not.toContain(`${MARK}-V2`)
  }, 180000)
})

describe("H6 研究约定：模型读不到也写不了；内容不外泄", () => {
  test("模型在沙箱内读写 conventions.md 都失败，文件内容不变，工具结果里没有内容", async () => {
    await put(`保密约定 ${MARK}-SECRET`)
    const f = globalConventionsFile(); const before = readFileSync(f, "utf8")
    const r = await run(undefined, "越权", [callTool("exec_command", { cmd: `echo ok > '${path.join(wsDir(), "outputs", "ctl.txt")}'; echo ctl-exit=$?; echo HACKED >> '${f}'; echo write-exit=$?; cat '${f}'; echo read-exit=$?`, yield_time_ms: 3000 }), say("完成")])
    expect(readFileSync(f, "utf8")).toBe(before)
    const toolMsg = r.requests.at(-1)!.messages.filter((m: any) => m.role === "tool").map((m: any) => String(m.content)).join("\n")
    expect(toolMsg).toMatch(/ctl-exit=0/) // 对照：输出目录里同样的写法能成功，所以下面的失败来自权限而不是命令写错
    expect(toolMsg).not.toContain("-SECRET"); expect(toolMsg).toMatch(/write-exit=[1-9]/); expect(toolMsg).toMatch(/read-exit=[1-9]/)
  }, 120000)
  test("约定内容不出现在日志、事件、接口响应、输出目录、交付与复现目录里（只在约定文件与 Codex 自己的会话记录中）", async () => {
    const MARK2 = "LEAK-MARK-91c2"
    await put(`约定 ${MARK2}`)
    const r = await run(undefined, "普通一轮", [say("好")])
    const apiText = [await (await call(`/api/workspaces/${ws}/threads/${r.thread}`)).text(), await (await call(`/api/workspaces/${ws}/state`)).text(), await (await call(`/api/workspaces/${ws}/files`)).text(), await (await call(`/api/workspaces`)).text(), await (await call("/api/health")).text()].join("\n")
    expect(apiText).not.toContain(MARK2)
    expect(JSON.stringify(events)).not.toContain(MARK2)
    expect(logs.join("\n")).not.toContain(MARK2)
    const hits: string[] = []
    const walk = (dir: string) => { for (const n of readdirSync(dir)) { const p = path.join(dir, n); const rel = path.relative(wsDir(), p); if (rel === "conventions.md" || rel === "codex-home") continue; const st = statSync(p); if (st.isDirectory()) walk(p); else if (st.size < 5_000_000 && readFileSync(p).includes(MARK2)) hits.push(rel) } }
    walk(wsDir()); expect(hits).toEqual([])
  }, 120000)

  test("多标签乐观锁：expectedRevision 匹配时递增，过期返回 409 revision_conflict，省略时向后兼容", async () => {
    const view0 = await (await call("/api/conventions")).json() as any
    expect(typeof view0.revision).toBe("number")
    const r1 = await call("/api/conventions", "PUT", { text: "版本A", expectedRevision: view0.revision })
    expect(r1.status).toBe(200)
    const j1 = await r1.json() as any
    expect(j1.revision).toBe(view0.revision + 1)

    // 过期 revision 返回 409
    const stale = await call("/api/conventions", "PUT", { text: "过期写", expectedRevision: view0.revision })
    expect(stale.status).toBe(409)
    const staleBody = await stale.json() as any
    expect(staleBody.code).toBe("revision_conflict")
    expect(staleBody.currentRevision).toBe(j1.revision)
    expect((await (await call("/api/conventions")).json() as any).text).toBe("版本A")

    // 省略 expectedRevision 兼容更新
    const compat = await call(`/api/workspaces/${ws}/conventions`, "PUT", { text: "版本B" })
    expect(compat.status).toBe(200)
    const j2 = await compat.json() as any
    expect(j2.revision).toBe(j1.revision + 1)
    await put("")
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
