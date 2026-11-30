import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createWorkspace } from "../src/workspaces"
import { WorkspaceWorker } from "../src/worker"
import { CONFIRM_LABEL, readLedger } from "../src/ledger"
import { prepareDataChangePreview, DataChangePreviewError } from "../src/data-changes"
import { ManagedApprovalError } from "../src/managed-approval"
import { ManagedInputsError } from "../src/managed-inputs"

const oldData = process.env.KILLSTATA_DATA_DIR
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }
afterEach(() => {
  if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = oldData
})

const BASE_SPEC = {
  dependent: "y",
  explanatory: ["x"],
  controls: ["z"],
  sample: "合成样本",
  fixedEffects: ["id"],
  clusterBy: ["id"],
  inference: "按 id 聚类稳健标准误",
  identification: "仅作关联演示",
}

const VALID_EXECUTION = {
  reads: [{ name: "a", inputName: "data.csv" }],
  steps: [],
  data: "a",
  model: { vcov: "CRV1" },
}

function setupWorker(options: { prepareCalls?: { count: number }; runCalls?: { count: number }; dropSnapshots?: boolean } = {}) {
  const cache = path.resolve(import.meta.dir, "../../../.cache")
  mkdirSync(cache, { recursive: true })
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(cache, "gating-"))
  const ws = createWorkspace("能力门控测试")
  const previewCalls = options.prepareCalls ?? { count: 0 }
  const managedRunCalls = options.runCalls ?? { count: 0 }
  const worker = new WorkspaceWorker(ws.id, adapter, {
    dataChanges: {
      async prepare() {
        previewCalls.count++
        throw new Error("should not reach preview prepare")
      },
      current() {
        throw new Error("should not reach preview current")
      },
    },
    managedRun: async () => {
      managedRunCalls.count++
      return {}
    },
    report: async () => ({ id: randomUUID(), deliveryId: randomUUID(), files: [], bundleUrl: "/bundle", notice: "ok" }),
  })
  if (options.dropSnapshots) {
    rmSync(path.join(worker.paths.codexHome, "harness-product"), { recursive: true, force: true })
    rmSync(path.join(worker.paths.codexHome, "harness-context.json"), { force: true })
  }
  const calls: { method: string; params: any }[] = []
  const replies: { id: unknown; body: any }[] = []
  const rpc = {
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      return {}
    },
    respond(id: unknown, body: any) {
      replies.push({ id, body })
    },
  }
  ;(worker as any).rpc = rpc
  return { worker, calls, replies, previewCalls, managedRunCalls }
}

const replyBody = (replies: { body: any }[]) => JSON.parse(replies.at(-1)!.body.contentItems[0].text)

test("覆盖1：free 线程不暴露 research_run 与 research_spec.execution；managed 线程完整暴露", async () => {
  const f = setupWorker()
  await f.worker.createThread()
  const freeTools = f.calls[0]!.params.dynamicTools
  expect(freeTools.some((t: any) => t.name === "research_run")).toBe(false)
  const freeSpec = freeTools.find((t: any) => t.name === "research_spec")
  expect(freeSpec).toBeDefined()
  expect("execution" in freeSpec.inputSchema.properties).toBe(false)
  expect(freeSpec.description).not.toContain("execution")

  await f.worker.createThread({ profile: "managed" })
  const managedTools = f.calls[1]!.params.dynamicTools
  expect(managedTools.some((t: any) => t.name === "research_run")).toBe(true)
  const managedSpec = managedTools.find((t: any) => t.name === "research_spec")
  expect("execution" in managedSpec.inputSchema.properties).toBe(true)
})

test("覆盖2：恢复的 free 线程调用带 execution（合法或畸形）或 research_run 均明确拒之，改用 7 字段主规格卡可正常确认", async () => {
  const f = setupWorker()
  const threadId = await f.worker.createThread()
  const turnId = await f.worker.startTurn(threadId, "回归分析")

  // 1) 传入合法或畸形 execution 均返回明确引导（不触碰预览服务，不提示修 execution）
  for (const exec of [VALID_EXECUTION, { bad: true }, null]) {
    await (f.worker as any).onDynamicTool({
      id: "spec-with-exec",
      method: "item/tool/call",
      params: { tool: "research_spec", threadId, turnId, arguments: { ...BASE_SPEC, execution: exec } },
    })
    expect(f.replies.at(-1)!.body.success).toBe(false)
    const msg = replyBody(f.replies).error as string
    expect(msg).toContain("普通探索研究")
    expect(msg).toContain("自由 Python")
    expect(msg).not.toContain("固定预览无法稳定读写")
  }
  expect(f.previewCalls.count).toBe(0)

  // 2) 调用 research_run 也直接拒并引导自由 Python
  await (f.worker as any).onDynamicTool({
    id: "run-in-free",
    method: "item/tool/call",
    params: { tool: "research_run", threadId, turnId, arguments: { specId: "a".repeat(16) } },
  })
  expect(f.replies.at(-1)!.body.success).toBe(false)
  expect(replyBody(f.replies).error).toContain("普通探索研究")
  expect(f.managedRunCalls.count).toBe(0)

  // 3) 同一 free 线程提交无 execution 的 7 字段主规格卡：正常弹窗并确认入账
  await (f.worker as any).onDynamicTool({
    id: "spec-free-7",
    method: "item/tool/call",
    params: { tool: "research_spec", threadId, turnId, arguments: BASE_SPEC },
  })
  expect(f.worker.pendingInteractions()).toHaveLength(1)
  f.worker.reply(f.worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
  expect(f.replies.at(-1)!.body.success).toBe(true)
  expect(replyBody(f.replies).confirmed).toBe(true)
  expect(readLedger(f.worker.paths, threadId)).toHaveLength(1)
})

test("覆盖3：缺快照旧工作区即使 profile=managed 也不暴露受管工具，运行时拦截且不补签", async () => {
  const f = setupWorker({ dropSnapshots: true })
  const threadId = await f.worker.createThread({ profile: "managed" })
  const tools = f.calls[0]!.params.dynamicTools
  expect(tools.some((t: any) => t.name === "research_run")).toBe(false)
  expect("execution" in tools.find((t: any) => t.name === "research_spec").inputSchema.properties).toBe(false)

  const turnId = await f.worker.startTurn(threadId, "尝试受管预览")
  await (f.worker as any).onDynamicTool({
    id: "legacy-managed-spec",
    method: "item/tool/call",
    params: { tool: "research_spec", threadId, turnId, arguments: { ...BASE_SPEC, execution: VALID_EXECUTION } },
  })
  expect(f.replies.at(-1)!.body.success).toBe(false)
  const specErr = replyBody(f.replies).error as string
  expect(specErr).toContain("产品指令快照")
  expect(specErr).not.toContain("固定预览无法稳定读写")

  await (f.worker as any).onDynamicTool({
    id: "legacy-managed-run",
    method: "item/tool/call",
    params: { tool: "research_run", threadId, turnId, arguments: { specId: "b".repeat(16) } },
  })
  expect(f.replies.at(-1)!.body.success).toBe(false)
  expect(replyBody(f.replies).error).toContain("产品指令快照")
  expect(f.previewCalls.count).toBe(0)
  expect(f.managedRunCalls.count).toBe(0)
})

test("覆盖4：prepareDataChangePreview 透传 ManagedApprovalError 与 ManagedInputsError，不再掩盖为 preview_io", async () => {
  const fLegacy = setupWorker({ dropSnapshots: true })
  const legacyThread = await fLegacy.worker.createThread({ profile: "managed" })
  writeFileSync(path.join(fLegacy.worker.paths.inputs, "data.csv"), "x,y\n1,2\n")
  const specWithExec = { ...BASE_SPEC, execution: VALID_EXECUTION } as any
  const neverExec = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })

  let err1: unknown
  try {
    await prepareDataChangePreview(fLegacy.worker.paths, specWithExec, { threadId: legacyThread, turnId: "t1", mode: "default", isCurrent: () => true }, neverExec)
  } catch (e) {
    err1 = e
  }
  expect(err1).toBeInstanceOf(ManagedApprovalError)
  expect(err1).not.toBeInstanceOf(DataChangePreviewError)
  expect((err1 as Error).message).not.toContain("固定预览无法稳定读写")

  const fInputs = setupWorker()
  const managedThread = await fInputs.worker.createThread({ profile: "managed" })
  writeFileSync(path.join(fInputs.worker.paths.inputs, "book.xlsx"), "synthetic-xlsx")
  const xlsxSpec = { ...BASE_SPEC, execution: { ...VALID_EXECUTION, reads: [{ name: "a", inputName: "book.xlsx" }] } } as any

  let err2: unknown
  try {
    await prepareDataChangePreview(fInputs.worker.paths, xlsxSpec, { threadId: managedThread, turnId: "t2", mode: "default", isCurrent: () => true }, neverExec)
  } catch (e) {
    err2 = e
  }
  expect(err2).toBeInstanceOf(ManagedInputsError)
  expect(err2).not.toBeInstanceOf(DataChangePreviewError)
  expect((err2 as Error).message).toContain("受管输入")
})

test("覆盖5：损坏的 thread-profile 记录调用受管操作时 fail-closed 拒绝", async () => {
  const f = setupWorker()
  const threadId = await f.worker.createThread({ profile: "managed" })
  const turnId = await f.worker.startTurn(threadId, "受管测试")
  const profileFile = path.join(f.worker.paths.codexHome, "harness-thread-profiles", `${threadId}.json`)
  writeFileSync(profileFile, "{corrupted")

  await (f.worker as any).onDynamicTool({
    id: "corrupted-spec",
    method: "item/tool/call",
    params: { tool: "research_spec", threadId, turnId, arguments: { ...BASE_SPEC, execution: VALID_EXECUTION } },
  })
  expect(f.replies.at(-1)!.body.success).toBe(false)
  expect(replyBody(f.replies).error).toContain("档位记录无效")

  await (f.worker as any).onDynamicTool({
    id: "corrupted-run",
    method: "item/tool/call",
    params: { tool: "research_run", threadId, turnId, arguments: { specId: "c".repeat(16) } },
  })
  expect(f.replies.at(-1)!.body.success).toBe(false)
  expect(replyBody(f.replies).error).toContain("档位记录无效")
  expect(f.previewCalls.count).toBe(0)
  expect(f.managedRunCalls.count).toBe(0)
})

test("覆盖6：free 线程暴露强重放 freeDeliverToolSpec 与 research_report，不带 entrypoint 的裸估计 JSON 仍被拒收", async () => {
  const f = setupWorker()
  const freeThread = await f.worker.createThread()
  const freeStart = f.calls[0]!.params
  const freeDeliver = freeStart.dynamicTools.find((t: any) => t.name === "research_deliver")
  expect(freeDeliver).toBeDefined()
  expect(freeDeliver.description).toContain("entrypoint")
  expect(freeDeliver.description).toContain("sample_flow.json")
  expect(freeDeliver.inputSchema.properties.runId).toBeUndefined()
  expect(freeDeliver.inputSchema.properties.mainResult).toBeDefined()
  expect(freeDeliver.inputSchema.properties.entrypoint).toBeDefined()
  expect(freeDeliver.inputSchema.properties.support).toBeDefined()
  expect(freeDeliver.inputSchema.properties.method).toBeDefined()
  expect(freeStart.dynamicTools.some((t: any) => t.name === "research_report")).toBe(true)
  expect(freeStart.dynamicTools.some((t: any) => t.name === "research_run")).toBe(false)
  const freeSpec = freeStart.dynamicTools.find((t: any) => t.name === "research_spec")
  expect(freeSpec.description).toContain("entrypoint")
  expect(freeSpec.description).toContain("research_report")
  expect(freeSpec.description).not.toContain("execution")

  const managedThread = await f.worker.createThread({ profile: "managed" })
  const managedStart = f.calls[1]!.params
  const managedDeliver = managedStart.dynamicTools.find((t: any) => t.name === "research_deliver")
  expect(managedDeliver.inputSchema.properties.runId).toBeDefined()
  expect(managedDeliver.inputSchema.properties.method).toBeDefined()
  expect(managedStart.dynamicTools.some((t: any) => t.name === "research_report")).toBe(true)
  expect(managedStart.developerInstructions).toContain("严格受管模式规则")

  const turnId = await f.worker.startTurn(freeThread, "标准模式分析")
  await (f.worker as any).onDynamicTool({
    id: "spec-free",
    method: "item/tool/call",
    params: { tool: "research_spec", threadId: freeThread, turnId, arguments: BASE_SPEC },
  })
  f.worker.reply(f.worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
  const specNote = replyBody(f.replies).note as string
  expect(specNote).toContain("entrypoint")
  expect(specNote).toContain("research_report")

  writeFileSync(path.join(f.worker.paths.outputs, "main_result.json"), JSON.stringify({
    schema_version: 2,
    dependent: "y",
    nobs: 100,
    coefficients: { names: ["x"], estimate: [1.5] },
  }))
  await (f.worker as any).onDynamicTool({
    id: "deliver-free-estimation",
    method: "item/tool/call",
    params: { tool: "research_deliver", threadId: freeThread, turnId, arguments: { title: "回归交付", summary: "主回归系数 1.5", files: ["main_result.json"] } },
  })
  const deliverReply = f.replies.at(-1)!.body
  expect(deliverReply.success).toBe(false)
  const errText = deliverReply.contentItems[0].text as string
  expect(errText).toContain("受管来源存在未知或错配")
  expect(errText).toContain("entrypoint")
  expect(managedThread).toBeTruthy()
})
