import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Interaction, TurnTelemetry } from "../../../packages/contract/src"
import { api, type SettingsView } from "../src/api"
import { InteractionCard } from "../src/components/Interaction"
import { DecisionLine, formatTelemetryDuration, formatTelemetryTokens, ItemView } from "../src/components/Items"
import { ThreadModelSwitcher } from "../src/components/ModelChip"
import { InlineProviderEditor, MAX_OUTPUT_TOKENS_LIMIT, parseMaxOutputTokensInput } from "../src/components/ProvidersSettings"
import { ReadConfirm } from "../src/components/ReadConfirm"
import { groupSearchHitsByWorkspace } from "../src/components/Sidebar"
import * as storeMod from "../src/store"

const savedApi = { ...api }
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const origWindow = (globalThis as any).window
const origRaf = globalThis.requestAnimationFrame
const origCancelRaf = globalThis.cancelAnimationFrame

beforeAll(() => {
  if (!(globalThis as any).window) (globalThis as any).window = { innerWidth: 1280, location: { search: "" } }
  if (!globalThis.requestAnimationFrame) {
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number)
  }
  if (!globalThis.cancelAnimationFrame) {
    globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id))
  }
})

afterAll(() => {
  if (origWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = origWindow
  globalThis.requestAnimationFrame = origRaf
  globalThis.cancelAnimationFrame = origCancelRaf
})

afterEach(async () => {
  Object.assign(api, savedApi)
  storeMod.clearAllComposerDrafts()
  storeMod.clearReadConfirmPrompted()
  api.deleteWorkspace = async () => ({ ok: true })
  api.events = () => () => {}
  api.files = async () => ({ inputs: [], outputs: [] })
  api.threads = async () => []
  api.archivedThreads = async () => []
  api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
  // Reset store cleanly between tests so workspace state never leaks to subsequent test files
  api.health = async () => ({ ok: true, version: "1.0.0", model: "m", modelConfigured: true })
  api.workspaces = async () => []
  api.createWorkspace = async () => ({ id: "__cleanup__", name: "clean", createdAt: 1 })
  await storeMod.boot()
  await storeMod.deleteWorkspace("__cleanup__")
  Object.assign(api, savedApi)
})

describe("M6b 卡片审美重塑与契约护栏", () => {
  test("SpecCardView 覆盖全部主规格卡（含 7 行与含目标估计量/高样本流失预警/R5 校验提示）且保留 dl[tabindex=0]", async () => {
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: "t-spec", title: "Spec", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.readThread = async () => ({ turns: [] })
    api.state = async () => ({
      pending: [],
      deliveries: [],
      active: [],
      usage: [],
      pendingValidators: [
        { id: "v-1", kind: "method_diagnostic", label: "交错 DID 负权重警示", status: "warning", detail: "建议补充异质性稳健估计量" },
      ],
    })
    await storeMod.openWorkspace("ws-spec", { threadId: "t-spec" })

    const sevenRowSpec: Interaction = {
      id: "i-7",
      threadId: "t-spec",
      turnId: "turn-1",
      kind: "question",
      questions: [{
        id: "spec",
        header: "确认主规格",
        question: "请确认这次要估计的主规格。",
        isOther: true,
        options: [{ label: "确认，按此规格执行", description: "按卡执行" }],
        card: {
          title: "主规格卡",
          rows: [
            { label: "被解释变量", value: "y" },
            { label: "核心解释变量", value: '["treat"]' },
            { label: "控制变量", value: '["size", "age"]' },
            { label: "样本范围", value: "2018-2023 年企业面板" },
            { label: "固定效应", value: '["firm", "year"]' },
            { label: "推断方式", value: "企业聚类" },
            { label: "识别假设", value: "平行趋势" },
          ],
        },
      }],
    }
    const html7 = renderToStaticMarkup(createElement(InteractionCard, { i: sevenRowSpec, keyboard: true }))
    expect(html7).toContain('<dl tabindex="0" aria-label="主规格卡"')
    expect(html7).toContain("y ~ treat + size、age | FE: firm、year")
    expect(html7).toContain("交错 DID 负权重警示")
    expect(html7).toContain('class="sr-only"')

    const estimandSpec: Interaction = {
      ...sevenRowSpec,
      id: "i-est",
      questions: [{
        ...sevenRowSpec.questions[0]!,
        card: {
          title: "主规格卡",
          rows: [
            ...sevenRowSpec.questions[0]!.card!.rows,
            { label: "目标估计量", value: "ATT" },
            { label: "⚠️ 高样本流失预警", value: "流失比例 36.2%" },
          ],
        },
      }],
    }
    const htmlEst = renderToStaticMarkup(createElement(InteractionCard, { i: estimandSpec, keyboard: true }))
    expect(htmlEst).toContain("目标估计量")
    expect(htmlEst).toContain("ATT")
    expect(htmlEst).toContain("高样本流失预警")
    expect(htmlEst).toContain("流失比例 36.2%")
  })

  test("PackageInstallCard 与 SampleDropCard 与 Approval(permissions) 与多题进度胶囊", () => {
    const pkgInteraction: Interaction = {
      id: "i-pkg",
      threadId: "t1",
      turnId: "turn-1",
      kind: "question",
      questions: [{
        id: "approve_packages",
        header: "安装 Python 扩展包",
        question: "以下扩展包将通过 wheel 安装：",
        isOther: false,
        options: [{ label: "批准安装", description: "仅装当前项目" }, { label: "拒绝安装", description: "取消" }],
        card: {
          title: "Python 扩展包安装申请",
          rows: [
            { label: "目标包", value: "stat_addon==0.9.0" },
            { label: "软件源", value: "PyPI / 清华 TUNA" },
            { label: "隔离方式", value: "--only-binary=:all: → <workspace>/pydeps/" },
          ],
        },
      }],
    }
    const pkgHtml = renderToStaticMarkup(createElement(InteractionCard, { i: pkgInteraction, keyboard: false }))
    expect(pkgHtml).toContain('aria-label="Python 扩展包安装申请"')
    expect(pkgHtml).toContain("目标包")
    expect(pkgHtml).toContain("stat_addon==0.9.0")
    expect(pkgHtml).toContain("仅装当前项目纯二进制包")
    expect(pkgHtml).toContain("研究环境禁网")

    const dropInteraction: Interaction = {
      id: "i-drop",
      threadId: "t1",
      turnId: "turn-1",
      kind: "question",
      questions: [
        {
          id: "sample_drop_confirm",
          header: "确认大比例删样",
          question: "确认删样？",
          isOther: false,
          options: [{ label: "确认", description: "" }, { label: "拒绝", description: "" }],
          card: {
            title: "大比例删样确认",
            rows: [
              { label: "原始样本行数", value: "1000" },
              { label: "保留样本行数", value: "620" },
              { label: "流失比例", value: "38%" },
            ],
          },
        },
        {
          id: "q2",
          header: "补充确认",
          question: "是否保留平衡面板？",
          isOther: true,
          options: [{ label: "是", description: "" }],
        },
      ],
    }
    const dropHtml = renderToStaticMarkup(createElement(InteractionCard, { i: dropInteraction, keyboard: true }))
    expect(dropHtml).toContain('role="tablist"')
    expect(dropHtml).toContain("确认大比例删样")
    expect(dropHtml).toContain("补充确认")
    expect(dropHtml).toContain("大比例删样确认")
    expect(dropHtml).toContain("38%")
    expect(dropHtml).toContain(">Esc</kbd>")

    const permApproval: Interaction = {
      id: "i-perm",
      threadId: "t1",
      turnId: "turn-1",
      kind: "permissions",
      reason: "需要额外目录只读权限",
      detail: JSON.stringify({
        readDirs: ["/Users/test/.killstata-harness/workspaces/11111111-1111-4111-8111-111111111111/inputs"],
        nestedArr: [{ path: "/Users/test/a" }],
        network: false,
      }),
    }
    const permHtml = renderToStaticMarkup(createElement(ApprovalCompat, { i: permApproval }))
    expect(permHtml).toContain("仅允许本次执行")
    expect(permHtml).toContain("额外权限申请")
    expect(permHtml).toContain("readDirs")
    expect(permHtml).toContain("min-w-0")
    expect(permHtml).toContain("flex-wrap")
    expect(permHtml).not.toContain("[object Object]")
    expect(permHtml).toContain("&quot;path&quot;")
  })

  test("DecisionLine 与 PlanCard 与 ThreadModelSwitcher SSR 渲染", async () => {
    const dlHtml = renderToStaticMarkup(createElement(DecisionLine, { question: "按哪一层聚类？", answer: "省份" }))
    expect(dlHtml).toContain("已确认 ·")
    expect(dlHtml).toContain("按哪一层聚类？")
    expect(dlHtml).toContain("省份")

    const planHtml = renderToStaticMarkup(createElement(ItemView, {
      item: { id: "p1", type: "plan", turnId: "t1", text: "## 研究方案\n1. 基准" },
      latest: true,
    }))
    expect(planHtml).toContain("研究方案")
    expect(planHtml).toContain("待确认")

    api.health = async () => ({ ok: true, version: "1.0.0", model: "deepseek-chat", modelName: "DeepSeek-V4", modelConfigured: true, reasoningEffort: "high" })
    api.workspaces = async () => [{ id: "ws-sw", name: "Test", createdAt: 1 }]
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: "t-sw", title: "T", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    await storeMod.boot()
    const switcherHtml = renderToStaticMarkup(createElement(ThreadModelSwitcher, { threadId: "t-sw" }))
    expect(switcherHtml).toContain('aria-label="等待期切换模型：DeepSeek-V4"')
  })
})

function ApprovalCompat({ i }: { i: Interaction }) {
  return createElement(InteractionCard, { i, keyboard: false })
}

describe("M6b api.updateThreadModel, maxOutputTokens, TurnTelemetry, Fork & Search", () => {
  test("api.updateThreadModel 只发送 10 个白名单字段，绝不发送 contextWindowLimit", async () => {
    const calls: Array<{ url: string; body: any }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) })
      return new Response(JSON.stringify({ ok: true, provider: "openai", model: "gpt-4o", reasoningEffort: "high", maxOutputTokens: 4096 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    try {
      await api.updateThreadModel("ws-1", "tid-1", {
        provider: "openai",
        model: "gpt-4o",
        reasoningEffort: "high",
        maxOutputTokens: 4096,
        ...({ contextWindowLimit: 524288 } as any),
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe("/api/workspaces/ws-1/threads/tid-1/model")
      expect(calls[0]!.body).toEqual({
        provider: "openai",
        model: "gpt-4o",
        reasoningEffort: "high",
        maxOutputTokens: 4096,
      })
      expect(calls[0]!.body.contextWindowLimit).toBeUndefined()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("store.switchThreadModel 在 409 turn_in_progress 时抛出不含禁用词的中文提示", async () => {
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: "t-409", title: "T", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    await storeMod.openWorkspace("ws-409", { threadId: "t-409" })

    api.updateThreadModel = async () => {
      throw Object.assign(new Error("busy"), { code: "turn_in_progress", status: 409 })
    }
    let caught = ""
    try {
      await storeMod.switchThreadModel("t-409", { reasoningEffort: "high" })
    } catch (e) {
      caught = (e as Error).message
    }
    expect(caught).toContain("当前研究正在运行")
    expect(caught).not.toMatch(/线程|回合|令牌/)
  })

  test("parseMaxOutputTokensInput 校验 [1, 2097152] 与空值 null，InlineProviderEditor 含最大输出长度且不含禁用标签", () => {
    expect(parseMaxOutputTokensInput("")).toEqual({ ok: true, value: null })
    expect(parseMaxOutputTokensInput("1")).toEqual({ ok: true, value: 1 })
    expect(parseMaxOutputTokensInput(String(MAX_OUTPUT_TOKENS_LIMIT))).toEqual({ ok: true, value: MAX_OUTPUT_TOKENS_LIMIT })
    expect(parseMaxOutputTokensInput("0").ok).toBe(false)
    expect(parseMaxOutputTokensInput("-50").ok).toBe(false)
    expect(parseMaxOutputTokensInput("1.5").ok).toBe(false)
    expect(parseMaxOutputTokensInput("99999999").ok).toBe(false)
    expect(parseMaxOutputTokensInput("max").ok).toBe(false)

    const view: SettingsView = {
      provider: "openai",
      model: "gpt-4o",
      region: "default",
      maxOutputTokens: 8192,
      providers: [
        { id: "openai", name: "OpenAI", status: "tested", notes: "", regions: [{ id: "default", label: "官方", baseURL: "https://api.openai.com/v1" }], defaultModel: "gpt-4o", configured: true, source: "file", writable: true },
      ],
    }
    const html = renderToStaticMarkup(createElement(InlineProviderEditor, { providerId: "openai", view, onUpdate: () => {} }))
    expect(html).toContain("最大输出长度（可选）")
    expect(html).toContain('value="8192"')
    expect(html).not.toContain("推理强度")
    expect(html).not.toContain("上下文窗口")
    expect(html).not.toContain("允许发送图片")
  })

  test("TurnTelemetry 格式化与 ItemView 脚标渲染（live 隐藏、完成后显示）", () => {
    expect(formatTelemetryDuration(420)).toBe("420ms")
    expect(formatTelemetryDuration(1460)).toBe("1.5s")
    expect(formatTelemetryDuration(null)).toBeNull()

    const t: TurnTelemetry = {
      turnId: "turn-1",
      phase: "ended",
      elapsedMs: 1420,
      activeMs: 1420,
      waitingMs: 0,
      inputTokens: 320,
      outputTokens: 48,
      totalTokens: 368,
      cachedInputTokens: 0,
      source: "provider_reported",
    }
    expect(formatTelemetryTokens(t)).toBe("368 tokens")
    expect(formatTelemetryTokens({ ...t, source: "unknown", inputTokens: null, outputTokens: null, totalTokens: null })).toBeNull()

    const doneHtml = renderToStaticMarkup(createElement(ItemView, {
      item: { id: "a1", type: "agentMessage", turnId: "turn-1", text: "估计完成。" },
      telemetry: t,
      live: false,
    }))
    expect(doneHtml).toContain('data-testid="turn-telemetry-footer"')
    expect(doneHtml).toContain("1.4s · 368 tokens")

    const liveHtml = renderToStaticMarkup(createElement(ItemView, {
      item: { id: "a1", type: "agentMessage", turnId: "turn-1", text: "估计中" },
      telemetry: t,
      live: true,
    }))
    expect(liveHtml).not.toContain('data-testid="turn-telemetry-footer"')

    const partialHtml = renderToStaticMarkup(createElement(ItemView, {
      item: { id: "a2", type: "agentMessage", turnId: "turn-2", text: "已停止" },
      telemetry: { ...t, turnId: "turn-2", partial: true },
      live: false,
    }))
    expect(partialHtml).toContain("1.4s · 368+ tokens")
    expect(partialHtml).toContain("含已结算请求，已停止请求未计入")

    const offlineCmdHtml = renderToStaticMarkup(createElement(ApprovalCompat, {
      i: { id: "cmd-1", threadId: "t1", turnId: "turn-1", kind: "command", command: "python a.py", network: false },
    }))
    expect(offlineCmdHtml).toContain("本次研究不再询问")
    expect(offlineCmdHtml).toContain("允许一次")

    const netCmdHtml = renderToStaticMarkup(createElement(ApprovalCompat, {
      i: { id: "cmd-2", threadId: "t1", turnId: "turn-1", kind: "command", command: "curl https://example.com", network: true },
    }))
    expect(netCmdHtml).not.toContain("本次研究不再询问")
    expect(netCmdHtml).toContain("允许一次")
  })

  test("store.openThread 持久化 turnTelemetry 且 forkAt/editAndForkAt 保留 Turn-1 图片附件", async () => {
    const forkCalls: any[] = []
    const startCalls: any[] = []
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: "t-orig", title: "Turn 1", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async (_ws, tid) => ({
      turns: tid === "t-orig"
        ? [{
            id: "turn-1",
            status: "completed",
            telemetry: {
              turnId: "turn-1",
              phase: "ended",
              elapsedMs: 850,
              activeMs: 850,
              waitingMs: 0,
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
              cachedInputTokens: 0,
              source: "provider_reported",
            },
            items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }, { type: "image", url: TINY_PNG }] }],
          }]
        : [],
    })
    api.fork = async (_ws, _tid, body) => {
      forkCalls.push(body)
      return { id: "t-forked", editPrompt: typeof body === "object" ? body.editPrompt : undefined, images: typeof body === "object" ? body.images : undefined }
    }
    api.startTurn = async (_ws, tid, text, mode, images) => {
      startCalls.push({ tid, text, mode, images })
      return { turnId: "turn-new" }
    }

    await storeMod.openWorkspace("ws-fork", { threadId: "t-orig" })
    expect(storeMod.useStore).toBeDefined()

    await storeMod.forkAt("turn-1", "改写第一轮", [TINY_PNG])
    expect(forkCalls[0]).toEqual({ lastTurnId: null, editPrompt: "改写第一轮", images: [TINY_PNG] })

    await storeMod.openThread("t-orig")
    const ok = await storeMod.editAndForkAt("turn-1", "原地修改第一轮", [TINY_PNG])
    expect(ok).toBe(true)
    expect(forkCalls[1]).toEqual({ beforeTurnId: "turn-1", editPrompt: "原地修改第一轮", images: [TINY_PNG] })
    expect(startCalls[0]).toEqual({ tid: "t-forked", text: "原地修改第一轮", mode: "default", images: [TINY_PNG] })
  })

  test("editAndForkAt 在 api.fork 失败或分叉后 api.startTurn 409 失败时绝不丢失编辑内容与附图", async () => {
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: "t-orig", title: "Turn 1", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({
      turns: [{
        id: "turn-1",
        status: "completed",
        items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "原提示" }, { type: "image", url: TINY_PNG }] }],
      }],
    })
    await storeMod.openWorkspace("ws-fork-fail", { threadId: "t-orig" })

    function readStoreSnapshot(): storeMod.State {
      const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
      const previous = internal.H
      internal.H = { useSyncExternalStore: (_sub: unknown, get: () => unknown) => get() }
      const select = storeMod.useStore
      try {
        return select((s) => s)
      } finally {
        internal.H = previous
      }
    }

    // 1) api.fork 抛出错误：返回 false，停留在原研究并给出错误提示（Items.tsx 保留编辑态）
    api.fork = async () => { throw new Error("分叉服务暂不可用") }
    const okForkFail = await storeMod.editAndForkAt("turn-1", "用户改写内容", [TINY_PNG])
    expect(okForkFail).toBe(false)
    expect(readStoreSnapshot().threadId).toBe("t-orig")
    expect(readStoreSnapshot().notice?.level).toBe("error")

    // 2) api.fork 成功但 api.startTurn 409 失败：返回 false，新分叉研究输入框完整保留草稿与图片附件
    api.fork = async (_ws, _tid, body) => ({
      id: "t-forked-fail",
      editPrompt: typeof body === "object" ? body.editPrompt : undefined,
      images: typeof body === "object" ? body.images : undefined,
    })
    api.threads = async () => [
      { id: "t-forked-fail", title: "Forked", updatedAt: 2 },
      { id: "t-orig", title: "Turn 1", updatedAt: 1 },
    ]
    api.startTurn = async () => {
      throw Object.assign(new Error("请先确认数据读取方式"), { code: "inputs_unconfirmed", status: 409 })
    }
    const okTurnFail = await storeMod.editAndForkAt("turn-1", "改写后待保留的新提示词", [TINY_PNG])
    expect(okTurnFail).toBe(false)
    const afterFail = readStoreSnapshot()
    expect(afterFail.threadId).toBe("t-forked-fail")
    expect(afterFail.draft).toBe("改写后待保留的新提示词")
    expect(storeMod.getComposerDraft("t-forked-fail")).toBe("改写后待保留的新提示词")
    expect(afterFail.composerImages).toHaveLength(1)
    expect(afterFail.composerImages[0]?.dataUrl).toBe(TINY_PNG)
    expect(afterFail.notice?.level).toBe("error")
  })

  test("ReadConfirm 渲染无冗长引导句且格式切换安全", () => {
    const html = renderToStaticMarkup(createElement(ReadConfirm, { name: "data.xlsx", onClose: () => {} }))
    expect(html).toContain("确认数据读取方式")
    expect(html).not.toContain("程序会严格按这里的设置读取")
  })

  test("groupSearchHitsByWorkspace 按工作区归组并去重重复 threadId", () => {
    const grouped = groupSearchHitsByWorkspace([
      { workspaceId: "w1", workspaceName: "数字经济", threadId: "t1", threadTitle: "异质性", matchKind: "thread_title", snippet: "异质性", updatedAt: 2 },
      { workspaceId: "w1", workspaceName: "数字经济", threadId: "t1", threadTitle: "异质性", matchKind: "agent_message", snippet: "结果显著", updatedAt: 2 },
      { workspaceId: "w2", workspaceName: "绿色金融", threadId: null, threadTitle: null, matchKind: "workspace_name", snippet: "绿色金融", updatedAt: 1 },
    ])
    expect(grouped["w1"]).toHaveLength(1)
    expect(grouped["w2"]).toHaveLength(1)
  })

  test("switchThreadModel 同步维护 switchingModelThreadIds 并在切换期间禁用 Questions/Approval 提交与取消", async () => {
    api.events = () => () => {}
    api.files = async () => ({ inputs: [], outputs: [] })
    api.threads = async () => [{ id: "t-race", title: "Race", updatedAt: 1 }]
    api.archivedThreads = async () => []
    api.state = async () => ({ pending: [], deliveries: [], active: [], usage: [] })
    api.readThread = async () => ({ turns: [] })
    api.health = async () => ({ ok: true, version: "1.0.0", model: "m", modelConfigured: true })
    await storeMod.openWorkspace("ws-race", { threadId: "t-race" })

    let resolveSwitch!: (v: any) => void
    api.updateThreadModel = () => new Promise((r) => { resolveSwitch = r })

    const readSnap = () => {
      let snap!: storeMod.State
      function Probe() {
        snap = storeMod.useStore((s) => s)
        return null
      }
      renderToStaticMarkup(createElement(Probe))
      return snap
    }

    const pendingPromise = storeMod.switchThreadModel("t-race", { reasoningEffort: "high" })
    // 同步进入 switchingModelThreadIds
    expect(readSnap().switchingModelThreadIds).toContain("t-race")

    const qInteraction: Interaction = {
      id: "i-q-race",
      threadId: "t-race",
      turnId: "turn-1",
      kind: "question",
      questions: [{ id: "q1", header: "确认", question: "选择？", isOther: false, options: [{ label: "A", description: "" }] }],
    }
    const qHtml = renderToStaticMarkup(createElement(InteractionCard, { i: qInteraction, keyboard: false }))
    expect(qHtml).toContain('disabled="" title="取消提问并停止本轮研究"')

    const approvalInteraction: Interaction = {
      id: "i-a-race",
      threadId: "t-race",
      turnId: "turn-1",
      kind: "command",
      command: "python run.py",
      network: false,
    }
    const aHtml = renderToStaticMarkup(createElement(InteractionCard, { i: approvalInteraction, keyboard: false }))
    expect(aHtml).toMatch(/disabled=""[^>]*>拒绝</)
    expect(aHtml).toMatch(/disabled=""[^>]*>允许一次</)

    resolveSwitch({ ok: true, provider: "openai", model: "m", reasoningEffort: "high" })
    await pendingPromise
    expect(readSnap().switchingModelThreadIds).not.toContain("t-race")
  })
})
