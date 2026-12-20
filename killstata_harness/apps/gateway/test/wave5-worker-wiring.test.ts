// Wave 5 Worker 接线端到端回归测试：覆盖面板重复键 onSpec（pause/dedup）、识别警报正文对账与续跑提示注入。
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { reproEnv } from "../src/codex-home"
import { CONFIRM_LABEL, currentMainSpec, putDecision } from "../src/ledger"
import { PANEL_KEY_DEDUP_LABEL, PANEL_KEY_PAUSE_LABEL } from "../src/panel-key-precheck"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const envSnapshot = captureEnvSnapshot()
const CACHE_DIR = path.resolve(import.meta.dir, "../../../.cache")
const tempDirs: string[] = []

function makeDataRoot(tag: string): string {
  mkdirSync(CACHE_DIR, { recursive: true })
  const dir = mkdtempSync(path.join(CACHE_DIR, `wave5-wiring-${tag}-`))
  tempDirs.push(dir)
  process.env.KILLSTATA_DATA_DIR = dir
  process.env.DEEPSEEK_API_KEY = "synthetic-only"
  return dir
}

afterEach(() => restoreEnvSnapshot(envSnapshot))
afterAll(() => {
  restoreEnvSnapshot(envSnapshot)
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch {}
  }
})

function setupHarness(tag: string) {
  makeDataRoot(tag)
  const ws = createWorkspace(`wave5-${tag}`)
  const w = workspacePaths(ws.id)
  const events: any[] = []
  const replies: Array<{ id: unknown; body: any }> = []
  const rpcCalls: Array<{ method: string; params: any }> = []
  const engineSrc = path.resolve(import.meta.dir, "../../../engine/src")

  const worker = new WorkspaceWorker(
    ws.id,
    { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.179.0" },
  )
  worker.subscribe((e) => { events.push(e) })
  const fakeRpc = {
    async request(method: string, params: any) {
      rpcCalls.push({ method, params })
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "thread/resume" || method === "thread/read") return { thread: { id: params?.threadId, turns: [] } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      if (method === "command/exec") {
        const proc = spawnSync(params.command[0], params.command.slice(1), {
          cwd: params.cwd,
          env: { ...process.env, ...reproEnv(), ...(params.env ?? {}), PYTHONPATH: engineSrc },
          encoding: "utf8",
          timeout: params.timeoutMs ?? 30_000,
        })
        return { exitCode: proc.status ?? 1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" }
      }
      return {}
    },
    respond(id: unknown, body: any) { replies.push({ id, body }) },
    close() {},
    async closeAndWait() {},
  }
  ;(worker as any).rpc = fakeRpc
  return { ws, w, worker, events, replies, rpcCalls }
}

function seedDuplicatePanelCsv(inputsDir: string) {
  const rows = [
    "firm_id,year,y,treat,size",
    "F001,2020,1.1,0,10.2",
    "F001,2020,1.3,0,10.5",
    "F001,2021,2.0,1,10.8",
    "F002,2020,0.9,0,9.4",
    "F002,2021,1.2,0,9.7",
  ]
  const csv = path.join(inputsDir, "panel.csv")
  writeFileSync(csv, rows.join("\n") + "\n", "utf8")
  chmodSync(csv, 0o444)
}

describe("Wave 5 Worker 端到端接线验证", () => {
  test("标准模式 onSpec 检测到面板重复键时弹出双题主规格卡；选暂不估计拒确认，选显式去重确认并附指导", async () => {
    const { w, worker, events, replies } = setupHarness("panel-key")
    seedDuplicatePanelCsv(w.inputs)
    const threadId = randomUUID()
    const turnId = randomUUID()
    ;(worker as any).active.set(threadId, turnId)

    const specArgs = {
      dependent: "y",
      explanatory: ["treat"],
      controls: ["size"],
      fixedEffects: ["firm_id", "year"],
      clusterBy: ["firm_id"],
      estimand: "ATT",
      identification: "双向固定效应 DID",
      inference: "企业层面聚类标准误",
      sample: "panel.csv 全样本",
    }

    // Case 1: 用户选「暂不估计，先排查重复数据」-> 不落盘确认，返回 confirmed: false
    await (worker as any).onSpec({ id: "req-pause", params: { threadId, turnId, tool: "research_spec", arguments: specArgs } })
    const reqEv1 = events.find((e) => e.type === "interaction.requested")
    expect(reqEv1).toBeDefined()
    expect(reqEv1.interaction.questions).toHaveLength(2)
    expect(reqEv1.interaction.questions[0].card.rows.some((r: any) => r.label === "⚠️ 面板重复键预警")).toBe(true)
    expect(reqEv1.interaction.questions[1].id).toBe("panel_key_policy")

    worker.reply(reqEv1.interaction.id, {
      kind: "answers",
      answers: { spec: [CONFIRM_LABEL], panel_key_policy: [PANEL_KEY_PAUSE_LABEL] },
    })
    const pauseReply = JSON.parse(replies.find((r) => r.id === "req-pause")!.body.contentItems[0].text)
    expect(pauseReply.confirmed).toBe(false)
    expect(pauseReply.panelKeyPolicy).toBe("pause")
    expect(currentMainSpec(w, threadId)).toBeUndefined()

    // Case 2: 用户选「显式去重并记录样本流」-> 确认成功并向模型返回去重纪律
    events.length = 0
    await (worker as any).onSpec({ id: "req-dedup", params: { threadId, turnId, tool: "research_spec", arguments: specArgs } })
    const reqEv2 = events.find((e) => e.type === "interaction.requested")
    worker.reply(reqEv2.interaction.id, {
      kind: "answers",
      answers: { spec: [CONFIRM_LABEL], panel_key_policy: [PANEL_KEY_DEDUP_LABEL] },
    })
    const dedupReply = JSON.parse(replies.find((r) => r.id === "req-dedup")!.body.contentItems[0].text)
    expect(dedupReply.confirmed).toBe(true)
    expect(dedupReply.panelKeyPolicy).toBe("dedup")
    expect(dedupReply.note).toContain("SampleFlow")
    expect(currentMainSpec(w, threadId)).toBeDefined()
  }, 20_000)

  test("turn.completed 依据 turnDeliveries 中的高风险识别警报拦截无保留因果正文并清理映射", async () => {
    const { worker, events } = setupHarness("caveat-prose")
    const threadId = randomUUID()
    const turnId = randomUUID()
    ;(worker as any).active.set(threadId, turnId)
    ;(worker as any).lastText.set(turnId, "实证结果表明政策显著促进了企业绿色专利产出，因果效应稳健成立。")
    ;(worker as any).turnDeliveries.set(turnId, {
      id: randomUUID(),
      threadId,
      title: "DID 交付",
      summary: "主估计完成",
      createdAt: Date.now(),
      files: [],
      verification: "unverified",
      reproduction: { status: "reproduced", files: [] },
      inputs: [],
      environment: {},
      ledger: {
        estimation: true,
        checks: [],
        identificationCaveats: [{
          code: "pretrend_rejected",
          severity: "high",
          diagnostic: "pretrend",
          metric: "pretrend_wald_p",
          value: 0.004,
          threshold: "p < 0.05",
          message: "平行趋势检验未通过（p = 0.004 < 0.05），因果解读受限",
        }],
      },
    })

    ;(worker as any).onNotification({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } }, (worker as any).rpc)
    const warnNotice = events.find((e) => e.type === "notice" && e.level === "warning" && typeof e.message === "string" && e.message.includes("识别诊断未通过"))
    expect(warnNotice).toBeDefined()
    expect(warnNotice.message).toContain("可复现不等于因果成立")
    expect((worker as any).turnDeliveries.has(turnId)).toBe(false)
  })

  test("审查回归：Q1 选需要修改 + Q2 选暂不估计仍执行 pause 且不误计 specRefusals；preparingSpecs 拦截取消竞态；cleanup 清理映射", async () => {
    const { w, worker, events, replies } = setupHarness("review-fixes")
    seedDuplicatePanelCsv(w.inputs)
    const threadId = randomUUID()
    const turnId = randomUUID()
    ;(worker as any).active.set(threadId, turnId)

    const specArgs = {
      dependent: "y",
      explanatory: ["treat"],
      controls: ["size"],
      fixedEffects: ["firm_id", "year"],
      clusterBy: ["firm_id"],
      estimand: "ATT",
      identification: "双向固定效应 DID",
      inference: "企业层面聚类标准误",
      sample: "panel.csv 全样本",
    }

    // 1. Q1="需要修改" + Q2=PANEL_KEY_PAUSE_LABEL -> 返回 pause 且不累计 specRefusals
    await (worker as any).onSpec({ id: "req-modify-pause", params: { threadId, turnId, tool: "research_spec", arguments: specArgs } })
    const reqEv = events.find((e) => e.type === "interaction.requested")
    expect(reqEv).toBeDefined()
    worker.reply(reqEv.interaction.id, {
      kind: "answers",
      answers: { spec: ["需要修改"], panel_key_policy: [PANEL_KEY_PAUSE_LABEL] },
    })
    const pauseReply = JSON.parse(replies.find((r) => r.id === "req-modify-pause")!.body.contentItems[0].text)
    expect(pauseReply.confirmed).toBe(false)
    expect(pauseReply.panelKeyPolicy).toBe("pause")
    expect(pauseReply.userFeedback).toContain("排查重复数据")
    expect((worker as any).specRefusals.states.size).toBe(0)

    // 2. serverRequest/resolved 在异步 runPanelKeyPrecheck 飞行期取消请求 -> 不发幽灵 interaction.requested
    events.length = 0
    const origExec = (worker as any).exec.bind(worker)
    let releaseExec!: () => void
    let enteredPanelKey = false
    ;(worker as any).exec = async (cmd: string[], ...rest: any[]) => {
      if (Array.isArray(cmd) && cmd.includes("killstata_econometrics_engine.panel_key_check")) {
        enteredPanelKey = true
        await new Promise<void>((r) => { releaseExec = r })
      }
      return origExec(cmd, ...rest)
    }
    const inflight = (worker as any).onSpec({ id: "req-cancel-race", params: { threadId, turnId, tool: "research_spec", arguments: specArgs } })
    for (let i = 0; i < 60 && !enteredPanelKey; i++) await Bun.sleep(20)
    expect(enteredPanelKey).toBe(true)
    expect([...(worker as any).preparingSpecs].some((r: any) => r.rpcId === "req-cancel-race")).toBe(true)
    ;(worker as any).onNotification({ method: "serverRequest/resolved", params: { threadId, requestId: "req-cancel-race" } }, (worker as any).rpc)
    releaseExec()
    await inflight
    expect(events.some((e) => e.type === "interaction.requested")).toBe(false)
    expect((worker as any).preparingSpecs.size).toBe(0)

    // 3. cleanup() 清空 turnDeliveries 与 lastText 防内存泄漏
    ;(worker as any).lastText.set("t-leak", "stale")
    ;(worker as any).turnDeliveries.set("t-leak", { id: "d1" })
    ;(worker as any).cleanup()
    expect((worker as any).lastText.size).toBe(0)
    expect((worker as any).turnDeliveries.size).toBe(0)
  }, 20_000)

  test("审查回归：持久化账本存在时（压缩/重启恢复后）resumeHint 仍正常注入，首轮仍为空", async () => {
    const { w, worker, rpcCalls } = setupHarness("resume-hint-wired")
    writeFileSync(path.join(w.outputs, "analysis.py"), "print(1)\n", "utf8")
    writeFileSync(path.join(w.outputs, "main_result.json"), "{}\n", "utf8")
    const threadId = randomUUID()
    ;(worker as any).loaded.add(threadId)
    ;(worker as any).ensure = async () => {}

    // Turn 1: 全新线程（无历史账本/结果/会话缓存）-> 不注入恢复续跑提示
    await worker.startTurn(threadId, "帮我跑双向固定效应", "default")
    const firstTurn = rpcCalls.find((c) => c.method === "turn/start")
    const firstDev = firstTurn?.params?.collaborationMode?.settings?.developer_instructions ?? ""
    expect(firstDev).not.toContain("恢复续跑提示")

    // 模拟上下文压缩/重启清空内存缓存，但磁盘已有该线程主规格账本
    ;(worker as any).active.delete(threadId)
    ;(worker as any).threadConventionsHash.clear()
    putDecision(w, { id: "d1", threadId, kind: "main_spec", title: "主规格", summary: "ok", decidedBy: "user", at: Date.now() })
    rpcCalls.length = 0
    await worker.startTurn(threadId, "继续做稳健性检验", "default")
    const secondTurn = rpcCalls.find((c) => c.method === "turn/start")
    const secondDev = secondTurn?.params?.collaborationMode?.settings?.developer_instructions ?? ""
    expect(secondDev).toContain("恢复续跑提示")
    expect(secondDev).toContain("analysis.py")
  })
})
