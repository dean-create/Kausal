// 端到端离线严格受管链路（0 真实 Provider）：
// 真实 Gateway HTTP/SSE + 真实 Codex 0.166.0 + 真实 Python 引擎 + 本地 mock OpenAI 上游。
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { REPORT_FILE_NAMES } from "../../../packages/contract/src"
import { deriveScoreV2Behavior } from "../../../evals/runner/score-v2-behavior"
import { paths } from "../src/config"

const ENV_KEYS = ["KILLSTATA_DATA_DIR", "DEEPSEEK_API_KEY", "UPSTREAM_BASE_URL", "KILLSTATA_REPRO_TIMEOUT_MS"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

const ownRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-e2e-strict-")))
const dataDir = path.join(ownRoot, "data")
const fixturesDir = path.join(ownRoot, "fixtures")
mkdirSync(dataDir, { recursive: true })
mkdirSync(fixturesDir, { recursive: true })

process.env.KILLSTATA_DATA_DIR = dataDir
process.env.DEEPSEEK_API_KEY = "sk-synthetic-offline-e2e"
process.env.KILLSTATA_REPRO_TIMEOUT_MS = "120000"

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
const sse = (...chunks: any[]) => chunks.map((x) => `data: ${x === "[DONE]" ? x : JSON.stringify(x)}\n\n`).join("")
const deltaChunk = (delta: any, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
const toolCallSSE = (name: string, args: unknown) =>
  sse(
    deltaChunk({ tool_calls: [{ index: 0, id: "call_" + Math.random().toString(36).slice(2, 10), type: "function", function: { name, arguments: JSON.stringify(args) } }] }),
    deltaChunk({}, "tool_calls"),
    "[DONE]",
  )
const textSSE = (content: string) => sse(deltaChunk({ content }), deltaChunk({}, "stop"), "[DONE]")

type UpstreamHandler = (body: any, lastToolText: string | null) => string | Promise<string>
let activeHandler: UpstreamHandler = () => textSSE("ok")
const observedBodies: any[] = []

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const body = await req.json()
    observedBodies.push(body)
    const msgs: any[] = Array.isArray(body?.messages) ? body.messages : []
    const lastTool = [...msgs].reverse().find((m) => m.role === "tool")
    const lastToolText = typeof lastTool?.content === "string" ? lastTool.content : null
    return new Response(await activeHandler(body, lastToolText), { headers: { "content-type": "text/event-stream" } })
  },
})

process.env.UPSTREAM_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`
const { startGateway } = await import("../src/http")

function buildExcelFixtures() {
  const panelXlsx = path.join(fixturesDir, "panel.xlsx")
  const controlsXlsx = path.join(fixturesDir, "controls.xlsx")
  const script = `
import openpyxl
wb1 = openpyxl.Workbook()
ws1 = wb1.active
ws1.title = "主体面板"
ws1.append(["说明：合成上市公司主表", None, None, None])
ws1.append(["firm_code", "year", "y", "x"])
rows1 = []
for idx in range(1, 7):
    code = f"{idx:06d}"
    for yr in (2020, 2021, 2022):
        x = round(idx * 0.8 + (yr - 2020) * 1.1 + ((idx * yr) % 5) * 0.2, 4)
        z_val = round(idx * 0.3 + ((idx + yr) % 4) * 0.65, 4)
        y = round(2.5 * x + 1.4 * z_val + idx * 1.5 + (yr - 2020) * 0.9 + ((idx + 2 * yr) % 3) * 0.12, 4)
        rows1.append((code, yr, y, x, z_val))
for code, yr, y, x, _ in rows1:
    ws1.append([code, yr, y, x])
wb1.save(${JSON.stringify(panelXlsx)})

wb2 = openpyxl.Workbook()
ws2 = wb2.active
ws2.title = "控制变量"
ws2.append(["说明：合成企业控制表", None, None])
ws2.append(["firm_code", "year", "z"])
for code, yr, _, _, z_val in rows1:
    ws2.append([code, yr, z_val])
wb2.save(${JSON.stringify(controlsXlsx)})
`
  const r = spawnSync(paths.python, ["-c", script], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(`生成 Excel 测试夹具失败：${r.stderr}`)
  return { panelXlsx, controlsXlsx }
}

function makeCsvFixtures() {
  const left = ["firm_id,year,y,x"]
  const right = ["firm_id,year,z"]
  for (let f = 1; f <= 8; f++) {
    for (const yr of [2020, 2021, 2022]) {
      const x = f * 0.7 + (yr - 2020) * 1.1 + ((f * (yr - 2019)) % 5) * 0.45
      const z = f * 0.3 + ((f * f + yr) % 7) * 0.35
      const y = 3.0 * x + 1.5 * z + f * 2 + (yr - 2020) + ((f + yr) % 3) * 0.15
      left.push(`${f},${yr},${y.toFixed(6)},${x.toFixed(6)}`)
      right.push(`${f},${yr},${z.toFixed(6)}`)
    }
  }
  return { panelCsv: Buffer.from(left.join("\n") + "\n"), controlsCsv: Buffer.from(right.join("\n") + "\n") }
}

class HarnessClient {
  readonly base: string
  readonly cookie: string
  readonly events: any[] = []
  private sseCtrl?: AbortController

  constructor(readonly gateway: ReturnType<typeof startGateway>) {
    this.base = `http://127.0.0.1:${gateway.server.port}`
    this.cookie = `ks_session=${gateway.session}`
  }

  headers(extra: Record<string, string> = {}) {
    return { origin: this.base, cookie: this.cookie, ...extra }
  }

  async req(method: string, route: string, body?: unknown, raw?: BodyInit) {
    const res = await fetch(this.base + route, {
      method,
      headers: this.headers(body !== undefined ? { "content-type": "application/json" } : {}),
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    })
    const text = await res.text()
    let json: any
    try { json = JSON.parse(text) } catch { json = text }
    return { status: res.status, json, rawText: text }
  }

  async subscribe(wsId: string) {
    this.sseCtrl?.abort()
    this.sseCtrl = new AbortController()
    const res = await fetch(`${this.base}/api/workspaces/${wsId}/events`, {
      headers: this.headers(),
      signal: this.sseCtrl.signal,
    })
    expect(res.ok).toBe(true)
    void (async () => {
      const dec = new TextDecoder()
      let buf = ""
      try {
        for await (const chunk of res.body as any) {
          buf += dec.decode(chunk, { stream: true })
          let i
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i)
            buf = buf.slice(i + 2)
            const line = block.split("\n").find((l) => l.startsWith("data:"))
            if (line) this.events.push(JSON.parse(line.slice(5).trim()))
          }
        }
      } catch {}
    })()
    await Bun.sleep(100)
  }

  async waitFor<T = any>(pred: (e: any) => boolean, from = 0, ms = 120_000): Promise<T> {
    const start = Date.now()
    for (;;) {
      const found = this.events.slice(from).find(pred)
      if (found) return found
      if (Date.now() - start > ms) throw new Error(`等待 SSE 事件超时（已有 ${this.events.length - from} 条）`)
      await Bun.sleep(50)
    }
  }

  close() {
    this.sseCtrl?.abort()
  }
}

async function runTurnWithAutoConfirm(client: HarnessClient, wsId: string, threadId: string, prompt: string, expectedCardCount = 1) {
  const from = client.events.length
  let answeredCards = 0
  const startRes = await client.req("POST", `/api/workspaces/${wsId}/threads/${threadId}/turns`, { text: prompt })
  expect(startRes.status).toBe(202)
  const turnId = startRes.json.turnId as string

  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    const slice = client.events.slice(from)
    for (const ev of slice) {
      if (ev.type === "interaction.requested" && ev.interaction?.kind === "question" && ev.interaction?.questions?.[0]?.card?.title === "主规格卡" && answeredCards === 0) {
        answeredCards++
        await client.req("POST", `/api/workspaces/${wsId}/interactions/${ev.interaction.id}`, {
          kind: "answers",
          answers: { spec: ["确认，按此规格执行"] },
        })
      }
      if (ev.type === "turn.completed" && ev.threadId === threadId && ev.turnId === turnId) {
        expect(ev.status).toBe("completed")
        expect(answeredCards).toBe(expectedCardCount)
        return { from, turnId, events: client.events.slice(from) }
      }
    }
    await Bun.sleep(50)
  }
  throw new Error("回合未在超时时间内完成")
}

let excelFixtures: { panelXlsx: string; controlsXlsx: string }
const gateways: ReturnType<typeof startGateway>[] = []
const clients: HarnessClient[] = []

beforeAll(() => {
  excelFixtures = buildExcelFixtures()
})

afterAll(async () => {
  for (const c of clients) c.close()
  for (const g of gateways) {
    for (const w of g.workers.values()) { try { await w.stopAndWait() } catch {} }
    try { g.stop() } catch {}
  }
  upstream.stop(true)
  rmSync(ownRoot, { recursive: true, force: true })
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]
  }
})

describe("端到端离线严格受管链路（多表 CSV / Excel + 自动过滤 + 默认报告 + 冷重启 + 行为评分）", () => {
  test("多表 CSV 面板 FE 全流程：关壳工具/research_inspect/确认规格/受管执行/Decision 2B自动过滤/默认报告/冷重启恢复", async () => {
    const g1 = startGateway({ port: 0 })
    gateways.push(g1)
    const c1 = new HarnessClient(g1)
    clients.push(c1)
    let g2: ReturnType<typeof startGateway> | undefined
    let c2: HarnessClient | undefined
    try {

    const ws = (await c1.req("POST", "/api/workspaces", { name: "CSV严格端到端" })).json
    expect(ws.id).toBeTruthy()
    await c1.subscribe(ws.id)

    const csv = makeCsvFixtures()
    expect((await c1.req("POST", `/api/workspaces/${ws.id}/files/inputs?name=panel.csv`, undefined, csv.panelCsv)).status).toBe(201)
    expect((await c1.req("POST", `/api/workspaces/${ws.id}/files/inputs?name=controls.csv`, undefined, csv.controlsCsv)).status).toBe(201)

    const tRes = await c1.req("POST", `/api/workspaces/${ws.id}/threads`, { profile: "managed" })
    expect(tRes.status).toBe(201)
    expect(tRes.json.profile).toBe("managed")
    const tid = tRes.json.id as string

    let step = 0
    let confirmedSpecId = ""
    let managedRunResult: any = null
    let deliveredId = ""
    let deliveredMain = ""
    const seenToolSets: string[][] = []
    const toolOutputs: Record<string, any> = {}

    activeHandler = (body, lastToolText) => {
      const toolNames = (body.tools ?? []).map((t: any) => t?.function?.name).filter(Boolean)
      seenToolSets.push(toolNames)
      expect(toolNames).not.toContain("exec_command")
      expect(toolNames).not.toContain("write_stdin")
      for (const requiredTool of ["research_inspect", "research_spec", "research_run", "research_deliver", "research_report"]) {
        expect(toolNames).toContain(requiredTool)
      }

      if (step === 0) {
        step++
        return toolCallSSE("research_inspect", { action: "files" })
      }
      if (step === 1) {
        toolOutputs.files = JSON.parse(lastToolText!)
        expect(toolOutputs.files.inputs.map((x: any) => x.name)).toEqual(["controls.csv", "panel.csv"])
        step++
        return toolCallSSE("research_inspect", { action: "profile", inputName: "panel.csv" })
      }
      if (step === 2) {
        toolOutputs.profile = JSON.parse(lastToolText!)
        expect(toolOutputs.profile.schema).toBe("killstata_inspect_profile")
        step++
        return toolCallSSE("research_inspect", { action: "sample", inputName: "controls.csv", rows: 4 })
      }
      if (step === 3) {
        toolOutputs.sample = JSON.parse(lastToolText!)
        expect(toolOutputs.sample.sampledRows).toBe(4)
        step++
        return toolCallSSE("research_inspect", { action: "merge_check", leftInput: "panel.csv", rightInput: "controls.csv", leftOn: ["firm_id", "year"], rightOn: ["firm_id", "year"] })
      }
      if (step === 4) {
        toolOutputs.merge = JSON.parse(lastToolText!)
        expect(toolOutputs.merge.matchedKeys).toBe(24)
        expect(toolOutputs.merge.inferredRelationship).toBe("1:1")
        step++
        return toolCallSSE("research_spec", {
          dependent: "y",
          explanatory: ["x"],
          controls: ["z"],
          sample: "8家企业 2020-2022 面板（24行）",
          fixedEffects: ["firm_id", "year"],
          clusterBy: ["firm_id"],
          inference: "按企业聚类稳健标准误 CRV1",
          identification: "双向固定效应（基准验收）",
          execution: {
            version: 1,
            reads: [{ name: "main", inputName: "panel.csv" }, { name: "ctrl", inputName: "controls.csv" }],
            steps: [{ kind: "merge", left: "main", right: "ctrl", output: "merged", leftOn: ["firm_id", "year"], rightOn: ["firm_id", "year"], relationship: "one_to_one", how: "inner", suffixes: ["", "_ctrl"] }],
            data: "merged",
            model: { engine: "pyfixest.feols@0.60.0", intercept: true, weights: null, vcov: "CRV1", ssc: { k_adj: true, k_fixef: "full", G_adj: true, G_df: "min" }, fixef_rm: "singleton", collin_tol: 1e-10 },
          },
        })
      }
      if (step === 5) {
        const specReply = JSON.parse(lastToolText!)
        expect(specReply.confirmed).toBe(true)
        confirmedSpecId = specReply.specId
        step++
        return toolCallSSE("research_run", { specId: confirmedSpecId })
      }
      if (step === 6) {
        managedRunResult = JSON.parse(lastToolText!)
        if (managedRunResult.status !== "completed") throw new Error(`research_run failed: ${lastToolText}`)
        expect(managedRunResult.status).toBe("completed")
        expect(managedRunResult.runId).toMatch(/^[a-f0-9-]{36}$/)
        // 故意往 outputs/ 放一个辅助文档和自由脚本并一并传入 files + entrypoint，验证 Decision 2B 自动过滤
        const draftPath = path.join(dataDir, "workspaces", ws.id, "outputs", "draft_summary.md")
        const freePyPath = path.join(dataDir, "workspaces", ws.id, "outputs", "free.py")
        writeFileSync(draftPath, "# 辅助过程笔记\n应保留在 outputs 中但自动移出受管重放清单。\n")
        writeFileSync(freePyPath, "# 辅助自由脚本\nprint('not replayed in managed mode')\n")
        step++
        const allCanonical = managedRunResult.artifacts.map((a: any) => a.path)
        return toolCallSSE("research_deliver", {
          title: "多表 CSV 面板双向固定效应",
          summary: "严格受管多表合并与双向固定效应主结果交付",
          runId: managedRunResult.runId,
          mainResult: managedRunResult.result.path,
          files: [...allCanonical, "draft_summary.md"],
          entrypoint: "free.py",
          method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
        })
      }
      if (step === 7) {
        if (lastToolText?.startsWith("交付被拒绝：")) throw new Error(`research_deliver failed: ${lastToolText}`)
        const deliverReply = JSON.parse(lastToolText!)
        expect(deliverReply.reproduction.status).toBe("reproduced")
        expect(deliverReply.excludedFiles).toEqual(["draft_summary.md"])
        expect(deliverReply.note).toContain("已保留在 outputs/")
        deliveredId = deliverReply.deliveryId
        deliveredMain = managedRunResult.result.path
        step++
        return toolCallSSE("research_report", {
          deliveryId: deliveredId,
          report: {
            title: "企业面板双向固定效应主结果",
            interpretation: "x 对 y 有显著正向关联",
            limitations: "合成演示面板，不作实证推论",
            precision: 3,
            uncertainty: "se",
            stars: true,
            models: [{ path: deliveredMain, label: "(1) 双向 FE", role: "main" }],
          },
        })
      }
      if (step === 8) {
        const reportReply = JSON.parse(lastToolText!)
        expect(reportReply.deliveryId).toBe(deliveredId)
        expect(reportReply.files.map((f: any) => f.path)).toEqual([...REPORT_FILE_NAMES])
        step++
        return textSSE("已完成多表核查、受管估计、正式交付与论文表图生成。")
      }
      return textSSE("冷重启后受管线程续跑成功，且仍无命令行工具。")
    }

    const turnRes = await runTurnWithAutoConfirm(c1, ws.id, tid, "请对 panel.csv 和 controls.csv 合并并做双向固定效应回归、正式交付与默认报告。")
    expect(step).toBe(9)

    // outputs 中的辅助文件必须仍然保留
    expect(existsSync(path.join(dataDir, "workspaces", ws.id, "outputs", "draft_summary.md"))).toBe(true)
    expect(existsSync(path.join(dataDir, "workspaces", ws.id, "outputs", "free.py"))).toBe(true)

    // 严格核对行为轨迹（先 inspect -> 再 spec -> 再 run，无未分类命令）
    const behavior = deriveScoreV2Behavior(turnRes.events, { threadId: tid, turnId: turnRes.turnId, specId: confirmedSpecId, runId: managedRunResult.runId })
    expect(behavior.coverage).toBe("complete")
    expect(behavior.priorUnclassifiedCommands).toBe(0)
    expect(behavior.firstConfirmationSeq!).toBeLessThan(behavior.firstManagedExecutionSeq!)

    // 验证交付与报告可通过 HTTP 列出与下载且字节 SHA 匹配
    const stateRes = await c1.req("GET", `/api/workspaces/${ws.id}/state`)
    expect(stateRes.status).toBe(200)
    const delivery = stateRes.json.deliveries.find((d: any) => d.id === deliveredId)
    expect(delivery.reproduction.status).toBe("reproduced")
    expect(delivery.files.map((f: any) => f.path)).not.toContain("draft_summary.md")

    const reportsRes = await c1.req("GET", `/api/workspaces/${ws.id}/deliveries/${deliveredId}/reports`)
    expect(reportsRes.status).toBe(200)
    expect(reportsRes.json).toHaveLength(1)
    const reportRecord = reportsRes.json[0]
    const csvDownload = await fetch(`${c1.base}/api/workspaces/${ws.id}/reports/${reportRecord.id}/files/table.csv`, { headers: c1.headers() })
    expect(csvDownload.status).toBe(200)
    const csvBytes = Buffer.from(await csvDownload.arrayBuffer())
    expect(sha(csvBytes)).toBe(reportRecord.files.find((f: any) => f.path === "table.csv").sha256)

    // 冷重启 Gateway：重新拉起工作区并向同一 managed threadId 发追问回合，验证仍禁用 shell 且交付/报告可读
    for (const w of g1.workers.values()) await w.stopAndWait()
    g1.stop()
    c1.close()

    g2 = startGateway({ port: 0 })
    gateways.push(g2)
    c2 = new HarnessClient(g2)
    clients.push(c2)
    await c2.subscribe(ws.id)

    const threadsAfterRestart = await c2.req("GET", `/api/workspaces/${ws.id}/threads`)
    expect(threadsAfterRestart.json.find((t: any) => t.id === tid)?.profile).toBe("managed")
    const reportsAfterRestart = await c2.req("GET", `/api/workspaces/${ws.id}/deliveries/${deliveredId}/reports`)
    expect(reportsAfterRestart.json).toHaveLength(1)

    const reqBeforeFollowup = observedBodies.length
    const followTurn = await runTurnWithAutoConfirm(c2, ws.id, tid, "请简要回顾刚交付的主模型。", 0)
    expect(followTurn.events.some((e) => e.type === "turn.completed")).toBe(true)
    for (const b of observedBodies.slice(reqBeforeFollowup)) {
      const names = (b.tools ?? []).map((t: any) => t?.function?.name)
      expect(names).not.toContain("exec_command")
      expect(names).not.toContain("write_stdin")
    }
    } finally {
      c1.close()
      for (const w of g1.workers.values()) { try { await w.stopAndWait() } catch {} }
      try { g1.stop() } catch {}
      c2?.close()
      if (g2) {
        for (const w of g2.workers.values()) { try { await w.stopAndWait() } catch {} }
        try { g2.stop() } catch {}
      }
    }
  }, 180_000)

  test("多表 Excel（含表头说明行与前导零编码）+ 未确认反例 + 自由线程对照", async () => {
    const g = startGateway({ port: 0 })
    gateways.push(g)
    const client = new HarnessClient(g)
    clients.push(client)
    try {

    const ws = (await client.req("POST", "/api/workspaces", { name: "Excel严格端到端" })).json
    await client.subscribe(ws.id)

    expect((await client.req("POST", `/api/workspaces/${ws.id}/files/inputs?name=panel.xlsx`, undefined, readFileSync(excelFixtures.panelXlsx))).status).toBe(201)

    const tRes = await client.req("POST", `/api/workspaces/${ws.id}/threads`, { profile: "managed" })
    const tid = tRes.json.id as string

    // 反例 1a：Excel 尚未确认前，POST /turns 必须返回 409 inputs_unconfirmed
    const blockedTurn = await client.req("POST", `/api/workspaces/${ws.id}/threads/${tid}/turns`, { text: "未确认先开始" })
    expect(blockedTurn.status).toBe(409)
    expect(blockedTurn.json.code).toBe("inputs_unconfirmed")

    // 扮演用户在界面确认 panel.xlsx 的读取方式（标明 firm_code 按文本读取以保留前导零）
    {
      let st: any
      for (let i = 0; i < 60; i++) {
        const files = (await client.req("GET", `/api/workspaces/${ws.id}/files`)).json.inputs
        st = files.find((x: any) => x.path === "panel.xlsx")?.read
        if (st && st.status !== "profiling") break
        await Bun.sleep(200)
      }
      expect(st?.status).toBe("needs_confirmation")
      const saveRes = await client.req("PUT", `/api/workspaces/${ws.id}/files/inputs/panel.xlsx/read-spec`, {
        sheet: "主体面板",
        headerRows: 2,
        nameRow: 2,
        namesMode: "row",
        footerRows: 0,
        textColumns: ["firm_code"],
        textColumnIndexes: [0],
      })
      expect(saveRes.status).toBe(200)
    }

    // 反例 1b：回合进行中上传未确认的 controls.xlsx，research_inspect(sample) 必须明确拒绝 (inspect_unconfirmed)
    let unconfStage = 0
    activeHandler = async (_body, lastToolText) => {
      if (unconfStage === 0) {
        expect((await client.req("POST", `/api/workspaces/${ws.id}/files/inputs?name=controls.xlsx`, undefined, readFileSync(excelFixtures.controlsXlsx))).status).toBe(201)
        unconfStage++
        return toolCallSSE("research_inspect", { action: "sample", inputName: "controls.xlsx", rows: 5 })
      }
      const errReply = JSON.parse(lastToolText!)
      expect(errReply.code).toBe("inspect_unconfirmed")
      return textSSE("已确认 Excel 需先由用户确认读取方式。")
    }
    await runTurnWithAutoConfirm(client, ws.id, tid, "检查未确认的第二张 Excel 表。", 0)

    // 确认 controls.xlsx 的读取方式
    {
      let st: any
      for (let i = 0; i < 60; i++) {
        const files = (await client.req("GET", `/api/workspaces/${ws.id}/files`)).json.inputs
        st = files.find((x: any) => x.path === "controls.xlsx")?.read
        if (st && st.status !== "profiling") break
        await Bun.sleep(200)
      }
      expect(st?.status).toBe("needs_confirmation")
      const saveRes = await client.req("PUT", `/api/workspaces/${ws.id}/files/inputs/controls.xlsx/read-spec`, {
        sheet: "控制变量",
        headerRows: 2,
        nameRow: 2,
        namesMode: "row",
        footerRows: 0,
        textColumns: ["firm_code"],
        textColumnIndexes: [0],
      })
      expect(saveRes.status).toBe(200)
    }

    // 正例：完整 Excel 受管多表链（inspect -> spec -> confirm -> run -> deliver -> report）
    let stage = 0
    let confirmedSpecId = ""
    let runResult: any = null
    let deliveryId = ""

    activeHandler = (body, lastToolText) => {
      const names = (body.tools ?? []).map((t: any) => t?.function?.name)
      expect(names).not.toContain("exec_command")
      expect(names).not.toContain("write_stdin")

      if (stage === 0) {
        stage++
        return toolCallSSE("research_inspect", { action: "sample", inputName: "panel.xlsx", rows: 4 })
      }
      if (stage === 1) {
        const sample = JSON.parse(lastToolText!)
        expect(sample.schema).toBe("killstata_inspect_sample")
        // 前导零编码必须在确认按文本读取后原样保留
        expect(sample.rows[0].firm_code).toBe("000001")
        stage++
        return toolCallSSE("research_inspect", { action: "merge_check", leftInput: "panel.xlsx", rightInput: "controls.xlsx", leftOn: ["firm_code", "year"], rightOn: ["firm_code", "year"] })
      }
      if (stage === 2) {
        const merge = JSON.parse(lastToolText!)
        expect(merge.matchedKeys).toBe(18)
        expect(merge.inferredRelationship).toBe("1:1")
        expect(merge.dtypeMismatches).toEqual([])
        stage++
        return toolCallSSE("research_spec", {
          dependent: "y",
          explanatory: ["x"],
          controls: ["z"],
          sample: "Excel 双表合并 6 企业×3年（18行）",
          fixedEffects: ["firm_code", "year"],
          clusterBy: ["firm_code"],
          inference: "CRV1 聚类标准误",
          identification: "双向固定效应（Excel 合成验收）",
          execution: {
            version: 1,
            reads: [{ name: "left", inputName: "panel.xlsx" }, { name: "right", inputName: "controls.xlsx" }],
            steps: [{ kind: "merge", left: "left", right: "right", output: "panel", leftOn: ["firm_code", "year"], rightOn: ["firm_code", "year"], relationship: "one_to_one", how: "inner", suffixes: ["", "_r"] }],
            data: "panel",
            model: { engine: "pyfixest.feols@0.60.0", intercept: true, weights: null, vcov: "CRV1", ssc: { k_adj: true, k_fixef: "full", G_adj: true, G_df: "min" }, fixef_rm: "singleton", collin_tol: 1e-10 },
          },
        })
      }
      if (stage === 3) {
        const specReply = JSON.parse(lastToolText!)
        expect(specReply.confirmed).toBe(true)
        confirmedSpecId = specReply.specId
        stage++
        return toolCallSSE("research_run", { specId: confirmedSpecId })
      }
      if (stage === 4) {
        runResult = JSON.parse(lastToolText!)
        expect(runResult.status).toBe("completed")
        stage++
        return toolCallSSE("research_deliver", {
          title: "多表 Excel 面板 FE",
          summary: "已按确认读取方式保留前导零并完成受管执行与复现",
          runId: runResult.runId,
          mainResult: runResult.result.path,
          files: runResult.artifacts.map((a: any) => a.path),
          method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
        })
      }
      if (stage === 5) {
        const delReply = JSON.parse(lastToolText!)
        expect(delReply.reproduction.status).toBe("reproduced")
        deliveryId = delReply.deliveryId
        stage++
        return toolCallSSE("research_report", {
          deliveryId,
          report: {
            title: "Excel 多表主结果",
            interpretation: "x 显著",
            limitations: "合成样本",
            precision: 3,
            uncertainty: "se",
            stars: true,
            models: [{ path: runResult.result.path, label: "(1) Excel 双向 FE", role: "main" }],
          },
        })
      }
      if (stage === 6) {
        const rep = JSON.parse(lastToolText!)
        expect(rep.files.map((f: any) => f.path)).toEqual([...REPORT_FILE_NAMES])
        stage++
        return textSSE("Excel 多表受管全流程完成。")
      }
      return textSSE("ok")
    }

    const res = await runTurnWithAutoConfirm(client, ws.id, tid, "请读取已确认的 Excel 表，检查合并键后完成双向固定效应、交付与报告。")
    expect(stage).toBe(7)

    const behavior = deriveScoreV2Behavior(res.events, { threadId: tid, turnId: res.turnId, specId: confirmedSpecId, runId: runResult.runId })
    expect(behavior.coverage).toBe("complete")
    expect(behavior.priorUnclassifiedCommands).toBe(0)

    // 反例 2：未确认或不存在的 specId 直接调 research_run 必须被拒绝
    let badRunStage = 0
    activeHandler = (_body, lastToolText) => {
      if (badRunStage === 0) {
        badRunStage++
        return toolCallSSE("research_run", { specId: "0".repeat(16) })
      }
      const errReply = JSON.parse(lastToolText!)
      expect(errReply.error).toBeTruthy()
      return textSSE("无效 specId 已被拒绝。")
    }
    await runTurnWithAutoConfirm(client, ws.id, tid, "尝试用无效 specId 执行。", 0)
    expect(badRunStage).toBe(1)

    // 反例/兼容对照 3：同一工作区内新建默认 free 线程，仍保留 exec_command（未影响自由研究路径）
    const freeRes = await client.req("POST", `/api/workspaces/${ws.id}/threads`, {})
    expect(freeRes.status).toBe(201)
    expect(freeRes.json.profile).toBeUndefined()
    const freeReqIdx = observedBodies.length
    activeHandler = () => textSSE("free ok")
    await runTurnWithAutoConfirm(client, ws.id, freeRes.json.id, "你好", 0)
    const freeTools = (observedBodies[freeReqIdx]?.tools ?? []).map((t: any) => t?.function?.name)
    expect(freeTools).toContain("exec_command")
    } finally {
      client.close()
      for (const w of g.workers.values()) { try { await w.stopAndWait() } catch {} }
      try { g.stop() } catch {}
    }
  }, 180_000)
})
