// G5：工作区与研究记录管理；下载/删除的路径与符号链接反例。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
const data = mkdtempSync(path.join(tmpdir(), "ks-mgmt-"))
const outside = mkdtempSync(path.join(tmpdir(), "ks-outside-"))
process.env.KILLSTATA_DATA_DIR = data; process.env.DEEPSEEK_API_KEY = "fake-key"
const sse = (...c: any[]) => c.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const d = (delta: any, f: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: f }] })
let hang = false; let release = () => {}
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  await req.json(); const enc = new TextEncoder()
  if (!hang) return new Response(sse(d({ content: "好" }), d({}, "stop"), "[DONE]"), { headers: { "content-type": "text/event-stream" } })
  const gate = new Promise<void>((r) => (release = r))
  return new Response(new ReadableStream({ async start(c) { c.enqueue(enc.encode(sse(d({ content: "开头" })))); await gate; c.enqueue(enc.encode(sse(d({ content: "结尾" }), d({}, "stop"), "[DONE]"))); c.close() } }), { headers: { "content-type": "text/event-stream" } })
} })
process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")
const g = startGateway({ port: 0 })
const base = `http://127.0.0.1:${g.server.port}`
const headers = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
const call = async (method: string, p: string, body?: unknown) => { const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); return { status: r.status, text: t, json: () => JSON.parse(t) } }
const events: any[] = []; const ctrl = new AbortController()
const waitFor = async (pred: (e: any) => boolean, from: number, ms = 40000) => { const t = Date.now(); for (;;) { const e = events.slice(from).find(pred); if (e) return e; if (Date.now() - t > ms) throw new Error("超时"); await Bun.sleep(40) } }
const listen = async (ws: string) => { const res = await fetch(`${base}/api/workspaces/${ws}/events`, { headers, signal: ctrl.signal }); (async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const l = b.split("\n").find((x) => x.startsWith("data: ")); if (l) events.push(JSON.parse(l.slice(6))) } } } catch {} })() }
afterAll(() => { ctrl.abort(); g.stop(); upstream.stop(true); rmSync(data, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) })

describe("工作区", () => {
  test("改名：控制字符被清除，空名称被拒绝", async () => {
    const ws = (await call("POST", "/api/workspaces", { name: "旧名字" })).json().id
    expect((await call("PATCH", `/api/workspaces/${ws}`, { name: "  新\u0000名\n字  " })).json().name).toBe("新名字")
    expect((await call("PATCH", `/api/workspaces/${ws}`, { name: "   " })).status).toBe(400)
    expect((await call("GET", "/api/workspaces")).json().find((w: any) => w.id === ws).name).toBe("新名字")
  })
  test("删除：有运行中的研究时拒绝；完成后移入带时间戳的 trash/，内容保留，列表与接口都不再可见", async () => {
    const ws = (await call("POST", "/api/workspaces", { name: "待删除" })).json().id; await listen(ws)
    const t = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id
    writeFileSync(path.join(data, "workspaces", ws, "outputs", "keep.txt"), "重要结果")
    hang = true; const from = events.length; await call("POST", `/api/workspaces/${ws}/threads/${t}/turns`, { text: "x" })
    await waitFor((e) => e.type === "item.delta", from)
    expect((await call("DELETE", `/api/workspaces/${ws}`)).status).toBe(409); expect(existsSync(path.join(data, "workspaces", ws))).toBe(true)
    release(); await waitFor((e) => e.type === "turn.completed", from); hang = false
    const r = await call("DELETE", `/api/workspaces/${ws}`); expect(r.status).toBe(200)
    expect(r.json().movedTo).toMatch(/^trash\/\d{8}-\d{6}-workspace-/)
    expect(existsSync(path.join(data, "workspaces", ws))).toBe(false)
    const trashed = readdirSync(path.join(data, "trash")).find((n) => n.endsWith(ws))!
    expect(readFileSync(path.join(data, "trash", trashed, "outputs", "keep.txt"), "utf8")).toBe("重要结果")
    expect((await call("GET", "/api/workspaces")).json().map((w: any) => w.id)).not.toContain(ws)
    expect((await call("GET", `/api/workspaces/${ws}/files`)).status).toBe(404)
    expect((await call("DELETE", "/api/workspaces/not-a-uuid")).status).toBe(404)
  }, 90000)

  test("删除（系统回收站模式）：移入系统回收站友好目录、剥离 workdir 软链保护原文件夹且不泄露绝对路径", async () => {
    const fakeSysTrash = mkdtempSync(path.join(tmpdir(), "ks-sys-trash-"))
    const boundDir = mkdtempSync(path.join(tmpdir(), "ks-bound-src-"))
    writeFileSync(path.join(boundDir, "origin.csv"), "id,y\n1,2\n")
    const prevEnv = process.env.KAUSAL_SYSTEM_TRASH_DIR
    process.env.KAUSAL_SYSTEM_TRASH_DIR = fakeSysTrash
    try {
      const ws = (await call("POST", "/api/workspaces", { name: "实证项目A" })).json().id
      writeFileSync(path.join(data, "workspaces", ws, "outputs", "result.txt"), "用户产物")
      mkdirSync(path.join(data, "workspaces", ws, "codex-home"), { recursive: true })
      writeFileSync(path.join(data, "workspaces", ws, "codex-home", "logs.sqlite"), "internal")
      symlinkSync(boundDir, path.join(data, "workspaces", ws, "workdir"))
      const r = await call("DELETE", `/api/workspaces/${ws}`)
      expect(r.status).toBe(200)
      expect(r.json().movedTo).toBe("system_trash")
      expect(existsSync(path.join(data, "workspaces", ws))).toBe(false)
      const entries = readdirSync(fakeSysTrash)
      expect(entries.some((n) => n.startsWith("Kausal-实证项目A-"))).toBe(true)
      const movedDir = path.join(fakeSysTrash, entries[0]!)
      expect(existsSync(path.join(movedDir, "workdir"))).toBe(false)
      expect(existsSync(path.join(movedDir, "codex-home"))).toBe(false)
      expect(readFileSync(path.join(movedDir, "outputs", "result.txt"), "utf8")).toBe("用户产物")
      expect(readFileSync(path.join(boundDir, "origin.csv"), "utf8")).toBe("id,y\n1,2\n")

      // 关联本地文件夹的项目（含 source-dir.json）移除时不往系统回收站倒垃圾，且原文件夹完好
      const wsLinked = (await call("POST", "/api/workspaces", { name: "本地文件夹项目" })).json().id
      writeFileSync(path.join(data, "workspaces", wsLinked, "source-dir.json"), JSON.stringify({ path: boundDir }))
      symlinkSync(boundDir, path.join(data, "workspaces", wsLinked, "workdir"))
      const r2 = await call("DELETE", `/api/workspaces/${wsLinked}`)
      expect(r2.status).toBe(200)
      expect(r2.json().movedTo).toStartWith("trash/")
      expect(readdirSync(fakeSysTrash).some((n) => n.includes("本地文件夹项目"))).toBe(false)
      expect(readFileSync(path.join(boundDir, "origin.csv"), "utf8")).toBe("id,y\n1,2\n")
    } finally {
      if (prevEnv === undefined) delete process.env.KAUSAL_SYSTEM_TRASH_DIR
      else process.env.KAUSAL_SYSTEM_TRASH_DIR = prevEnv
      rmSync(fakeSysTrash, { recursive: true, force: true })
      rmSync(boundDir, { recursive: true, force: true })
    }
  })
})

describe("研究记录（Codex 自带接口）", () => {
  let ws: string; let t: string
  beforeAll(async () => { ws = (await call("POST", "/api/workspaces", { name: "记录" })).json().id; await listen(ws); t = (await call("POST", `/api/workspaces/${ws}/threads`)).json().id
    const from = events.length; await call("POST", `/api/workspaces/${ws}/threads/${t}/turns`, { text: "第一个问题" }); await waitFor((e) => e.type === "turn.completed", from) })
  test("改名后列表标题变化；空名称被拒绝", async () => {
    expect((await call("PATCH", `/api/workspaces/${ws}/threads/${t}`, { name: "固定效应基准" })).status).toBe(200)
    expect((await call("GET", `/api/workspaces/${ws}/threads`)).json().find((x: any) => x.id === t).title).toBe("固定效应基准")
    expect((await call("PATCH", `/api/workspaces/${ws}/threads/${t}`, { name: " " })).status).toBe(400)
  })
  test("归档后不在默认列表、出现在归档列表；可恢复；历史仍可读取", async () => {
    expect((await call("POST", `/api/workspaces/${ws}/threads/${t}/archive`)).status).toBe(200)
    expect((await call("GET", `/api/workspaces/${ws}/threads`)).json().map((x: any) => x.id)).not.toContain(t)
    expect((await call("GET", `/api/workspaces/${ws}/threads?archived=1`)).json().map((x: any) => x.id)).toContain(t)
    expect((await call("POST", `/api/workspaces/${ws}/threads/${t}/unarchive`)).status).toBe(200)
    expect((await call("GET", `/api/workspaces/${ws}/threads`)).json().map((x: any) => x.id)).toContain(t)
    expect(JSON.stringify((await call("GET", `/api/workspaces/${ws}/threads/${t}`)).json())).toContain("第一个问题")
  })
  test("运行中的研究不能归档", async () => {
    hang = true; const from = events.length; await call("POST", `/api/workspaces/${ws}/threads/${t}/turns`, { text: "再来" }); await waitFor((e) => e.type === "item.delta", from)
    const r = await call("POST", `/api/workspaces/${ws}/threads/${t}/archive`); expect(r.status).toBe(409); expect(r.json().code).toBe("turn_in_progress")
    release(); await waitFor((e) => e.type === "turn.completed", from); hang = false
  }, 60000)
})

describe("下载与删除：路径与符号链接反例", () => {
  let ws: string; let out: string; let inp: string; let wsRoot: string
  const get = (p: string) => call("GET", `/api/workspaces/${ws}/files/outputs/${p}`)
  const del = (kind: "outputs" | "inputs", p: string) => call("DELETE", `/api/workspaces/${ws}/files/${kind}/${p}`)
  beforeAll(async () => {
    ws = (await call("POST", "/api/workspaces", { name: "文件" })).json().id; wsRoot = path.join(data, "workspaces", ws); out = path.join(wsRoot, "outputs"); inp = path.join(wsRoot, "inputs")
    writeFileSync(path.join(outside, "secret.txt"), "机密"); mkdirSync(path.join(outside, "dir")); writeFileSync(path.join(outside, "dir", "in.txt"), "机密2")
    writeFileSync(path.join(out, "ok.txt"), "正常"); writeFileSync(path.join(out, "del.txt"), "待删"); mkdirSync(path.join(out, "sub")); writeFileSync(path.join(out, "sub", "f.txt"), "子目录")
    symlinkSync(path.join(outside, "secret.txt"), path.join(out, "link.txt")); symlinkSync(path.join(outside, "dir"), path.join(out, "linkdir"))
    writeFileSync(path.join(inp, "raw.csv"), "a\n1\n"); symlinkSync(path.join(outside, "secret.txt"), path.join(inp, "inlink.csv"))
  })
  test("正例：正常文件与子目录文件可下载", async () => { expect((await get("ok.txt")).text).toBe("正常"); expect((await get("sub%2Ff.txt")).text).toBe("子目录") })
  test("反例（下载）：穿越、绝对路径、符号链接文件、符号链接目录、NUL 都被拒绝，机密不泄露", async () => {
    for (const p of ["..%2Fworkspace.json", "..%2F..%2Fworkspace.json", encodeURIComponent(path.join(outside, "secret.txt")), "link.txt", "linkdir%2Fin.txt", "ok.txt%00.png", "%2e%2e%2fworkspace.json"]) {
      const r = await get(p); expect(r.status, p).toBe(404); expect(r.text).not.toContain("机密")
    }
  })
  test("反例（删除输出）：同样的路径被拒绝，符号链接本身与其指向的外部文件都保持不变", async () => {
    for (const p of ["..%2Fworkspace.json", encodeURIComponent(path.join(outside, "secret.txt")), "link.txt", "linkdir%2Fin.txt"]) expect((await del("outputs", p)).status, p).toBe(404)
    expect(readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("机密"); expect(readFileSync(path.join(outside, "dir", "in.txt"), "utf8")).toBe("机密2"); expect(existsSync(path.join(wsRoot, "workspace.json"))).toBe(true)
    expect(existsSync(path.join(out, "link.txt"))).toBe(true)
  })
  test("正例（删除输出）：文件移入工作区 trash/（带时间戳），不真删", async () => {
    expect((await del("outputs", "del.txt")).status).toBe(200); expect(existsSync(path.join(out, "del.txt"))).toBe(false)
    const t = readdirSync(path.join(wsRoot, "trash")).find((n) => n.endsWith("-del.txt"))!; expect(t).toMatch(/^\d{8}-\d{6}-del\.txt$/); expect(readFileSync(path.join(wsRoot, "trash", t), "utf8")).toBe("待删")
  })
  test("反例（删除输入）：穿越被清洗为文件名而不存在；符号链接输入被拒绝；正常输入移入 trash/", async () => {
    expect((await del("inputs", "..%2Fworkspace.json")).status).toBe(404); expect(existsSync(path.join(wsRoot, "workspace.json"))).toBe(true)
    expect((await del("inputs", "inlink.csv")).status).toBe(404); expect(readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("机密")
    expect((await del("inputs", ".hidden")).status).toBe(400)
    expect((await del("inputs", "raw.csv")).status).toBe(200); expect(existsSync(path.join(inp, "raw.csv"))).toBe(false)
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
