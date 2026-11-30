import { afterEach, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { REPORT_FILE_NAMES, type ReportRequest } from "../../../packages/contract/src"
import { listReports, readReport, readReportFile, ReportsError } from "../src/reports"
import { createResearchReport } from "../src/research-report-tool"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const own = path.resolve(import.meta.dir, "../../../.cache/report-recovery-tests")
mkdirSync(own, { recursive: true })
const prevData = process.env.KILLSTATA_DATA_DIR
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }

afterEach(() => {
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = prevData
})

function setupDeliveryFixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(own, "data-"))
  const w: WorkspacePaths = workspacePaths(createWorkspace("报告恢复测试").id)
  const deliveryId = randomUUID(), threadId = randomUUID()
  const frozenDir = path.join(w.deliveries, deliveryId, "files")
  mkdirSync(path.join(frozenDir, "models"), { recursive: true })
  const raw = Buffer.from(JSON.stringify({ schema_version: 1, label: "主模型", coefficients: { names: ["x"], estimate: [2.5] } }) + "\n")
  writeFileSync(path.join(frozenDir, "models/main.json"), raw)
  const delivery = {
    id: deliveryId,
    threadId,
    title: "测试交付",
    summary: "摘要",
    createdAt: Date.now(),
    files: [{ path: "models/main.json", role: "result", size: raw.length, sha256: sha(raw) }],
    verification: "unverified",
    reproduction: { status: "reproduced", reason: "ok", files: [{ path: "models/main.json", result: "match" }], note: "ok" },
    ledger: { estimation: true, decisions: [], mainResult: "models/main.json", checks: [] },
    inputs: [],
    environment: {},
  }
  writeFileSync(path.join(w.deliveries, deliveryId + ".json"), JSON.stringify(delivery) + "\n")
  const request: ReportRequest = {
    title: "主回归结果",
    interpretation: "主效应显著为正",
    limitations: "仅内部复现",
    precision: 3,
    uncertainty: "se",
    stars: true,
    models: [{ path: "models/main.json", label: "主规格 FE", role: "main" }],
  }
  return { w, deliveryId, threadId, frozenDir, raw, request }
}

function makeFakeExec(mode: { failNext?: boolean; timeoutNext?: boolean } = {}) {
  let calls = 0
  const exec = async (command: string[], _cwd: string, _env: Record<string, string>, _timeout: number) => {
    calls++
    if (mode.timeoutNext) {
      mode.timeoutNext = false
      return { exitCode: null, stdout: "", stderr: "timed out", timedOut: true }
    }
    if (mode.failNext) {
      mode.failNext = false
      return { exitCode: 2, stdout: "", stderr: "renderer crashed", timedOut: false }
    }
    const manifest = command[command.indexOf("--manifest") + 1]!
    const output = command[command.indexOf("--output") + 1]!
    const req = JSON.parse(readFileSync(manifest, "utf8"))
    mkdirSync(output, { recursive: true })
    const files = REPORT_FILE_NAMES.map((name) => {
      const bytes = Buffer.from(`rendered ${req.exportId}: ${name}\n`)
      writeFileSync(path.join(output, name), bytes)
      return { path: name, sha256: sha(bytes), bytes: bytes.length }
    })
    return {
      exitCode: 0,
      stdout: JSON.stringify({ schema: "killstata_report_files", version: 1, exportId: req.exportId, files }),
      stderr: "",
      timedOut: false,
    }
  }
  return { exec, calls: () => calls }
}

test("默认报告支持重复生成且不覆盖历史报告，渲染失败后可按同 deliveryId 与主结果恢复", async () => {
  const f = setupDeliveryFixture()
  const state = { failNext: true, timeoutNext: false }
  const runner = makeFakeExec(state)
  const ctx = () => ({ threadId: f.threadId, turnId: randomUUID(), mode: "default" as const, isCurrent: () => true })

  // 第一次渲染退出码非 0 -> 拒绝且 0 报告落盘
  await expect(createResearchReport(f.w, { deliveryId: f.deliveryId, report: f.request }, ctx(), runner.exec)).rejects.toBeInstanceOf(ReportsError)
  expect(listReports(f.w, f.deliveryId)).toEqual([])

  // 第二次按同一 deliveryId + 主结果重试 -> 恢复成功
  const r1 = await createResearchReport(f.w, { deliveryId: f.deliveryId, report: f.request }, ctx(), runner.exec)
  expect(r1.deliveryId).toBe(f.deliveryId)
  expect(r1.files.map((x) => x.path)).toEqual([...REPORT_FILE_NAMES])
  const r1CsvBefore = readReportFile(f.w, r1.id, "table.csv").raw

  // 超时后再次重试不破坏既有 r1，且 r2 正常落盘
  state.timeoutNext = true
  await expect(createResearchReport(f.w, { deliveryId: f.deliveryId, report: f.request }, ctx(), runner.exec)).rejects.toBeInstanceOf(ReportsError)
  expect(listReports(f.w, f.deliveryId)).toHaveLength(1)
  expect(readReportFile(f.w, r1.id, "table.csv").raw).toEqual(r1CsvBefore)

  const r2 = await createResearchReport(f.w, { deliveryId: f.deliveryId, report: f.request }, ctx(), runner.exec)
  expect(r2.id).not.toBe(r1.id)
  expect(listReports(f.w, f.deliveryId)).toHaveLength(2)
  expect(readReportFile(f.w, r1.id, "table.csv").raw).toEqual(r1CsvBefore)
})

test("冷重启新 Worker 后既往报告完整可读，可对同一受管线程恢复并再次生成报告，快照篡改拒绝", async () => {
  const f = setupDeliveryFixture()
  const runner = makeFakeExec()
  const workerId = path.basename(f.w.root)

  const wireWorker = (w: WorkspaceWorker) => {
    const replies: any[] = []
    ;(w as any).rpc = {
      async request(method: string) {
        if (method === "thread/start") return { thread: { id: f.threadId } }
        if (method === "turn/start") return { turn: { id: randomUUID() } }
        return {}
      },
      respond(id: unknown, body: unknown) { replies.push({ id, body }) },
    }
    ;(w as any).exec = runner.exec
    return replies
  }

  const w1 = new WorkspaceWorker(workerId, adapter, {
    report: (raw, context, exec) => createResearchReport(workspacePaths(workerId), raw, context, exec),
  })
  const replies1 = wireWorker(w1)
  const threadId = await w1.createThread({ profile: "managed" })
  const turn1 = await w1.startTurn(threadId, "generate report")
  await (w1 as any).onDynamicTool({
    id: "rep-1",
    params: { threadId, turnId: turn1, tool: "research_report", arguments: { deliveryId: f.deliveryId, report: f.request } },
  })
  expect(replies1.at(-1).body.success).toBe(true)
  const firstReport = JSON.parse(replies1.at(-1).body.contentItems[0].text)
  ;(w1 as any).onNotification({ method: "turn/completed", params: { threadId, turn: { id: turn1, status: "completed" } } })

  // 模拟冷重启：创建全新 WorkspaceWorker 实例
  const w2 = new WorkspaceWorker(workerId, adapter, {
    report: (raw, context, exec) => createResearchReport(workspacePaths(workerId), raw, context, exec),
  })
  const replies2 = wireWorker(w2)
  expect(readReport(f.w, firstReport.id)?.deliveryId).toBe(f.deliveryId)
  const turn2 = await w2.startTurn(threadId, "regenerate after restart")
  await (w2 as any).onDynamicTool({
    id: "rep-2",
    params: { threadId, turnId: turn2, tool: "research_report", arguments: { deliveryId: f.deliveryId, report: f.request } },
  })
  expect(replies2.at(-1).body.success).toBe(true)
  expect(listReports(f.w, f.deliveryId)).toHaveLength(2)

  // 快照篡改（Frozen JSON SHA 与交付清单不一致）必须拒绝且不再发布新报告
  const frozenMain = path.join(f.frozenDir, "models/main.json")
  chmodSync(frozenMain, 0o600)
  writeFileSync(frozenMain, '{"tampered":true}\n')
  await (w2 as any).onDynamicTool({
    id: "rep-tampered",
    params: { threadId, turnId: turn2, tool: "research_report", arguments: { deliveryId: f.deliveryId, report: f.request } },
  })
  expect(replies2.at(-1).body.success).toBe(false)
  expect(listReports(f.w, f.deliveryId)).toHaveLength(2)
})
