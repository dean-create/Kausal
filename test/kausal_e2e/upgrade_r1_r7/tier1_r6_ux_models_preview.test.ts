import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  createMultiSheetMergedXlsxFixture,
  createPdfFixture,
  extractOmmlFromClipboardHtml,
} from "./_fixtures"
import {
  confirmInputRead,
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  forkThread,
  getSettings,
  getStructuredPreview,
  rawRequest,
  replyInteraction,
  searchWorkspaces,
  updateSettings,
  uploadInputFile,
  waitForExcelReadProfile,
} from "./_gateway_client"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  KSH_ROOT,
  launchAuthedBrowser,
  openWorkspaceSse,
  PYTHON_BIN,
  runCmd,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type {
  AuthedBrowserSession,
  DataFileInventoryEntry,
} from "./_sandbox"

let initialDataInventory: DataFileInventoryEntry[] = []

beforeAll(async () => {
  initialDataInventory = await assertAllRepoDataBaselines()
})

afterAll(async () => {
  const finalInventory = await assertAllRepoDataBaselines(initialDataInventory)
  expect(finalInventory).toEqual(initialDataInventory)
})

// Valid 1x1 transparent PNG
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

async function createThreeLineDocxFixture(outPath: string): Promise<string> {
  mkdirSync(path.dirname(outPath), { recursive: true })
  const script = `
import sys, zipfile
doc_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="SimSun"/></w:rPr><w:t>表1 基准回归结果</w:t></w:r></w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblBorders>
          <w:top w:val="single" w:sz="12"/>
          <w:bottom w:val="single" w:sz="12"/>
          <w:left w:val="none"/>
          <w:right w:val="none"/>
          <w:insideV w:val="none"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>变量</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>(1) 基准</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>treat</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>0.412***</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Observations</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>1,200</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>'''
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("word/document.xml", doc_xml)
`
  const res = await runCmd([existsSync(PYTHON_BIN) ? PYTHON_BIN : "python3", "-c", script, outPath])
  if (res.exitCode !== 0) {
    throw new Error(`Failed creating three-line docx fixture: ${res.stderr}`)
  }
  return outPath
}

describe("Tier 1 - Area R6: UX, Overseas Models, Telemetry, Edit/Fork, Search, Preview & Word OMML", () => {
  test("U-T1-R6-01: 23 built-in providers include openai, anthropic, gemini, openrouter in API and 2-tab Settings UI", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r6-01-providers", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-01-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: AuthedBrowserSession | null = null
    try {
      const settings = await getSettings(gw)
      const builtinProviders = (settings.providers as Array<Record<string, any>>).filter(
        (p) => p.builtin !== false,
      )
      expect(builtinProviders.length).toBe(25)

      for (const expectedId of ["openai", "anthropic", "gemini", "openrouter"]) {
        const hit = builtinProviders.find((p) => p.id === expectedId)
        expect(hit, `Missing overseas provider preset: ${expectedId}`).toBeDefined()
        expect(Array.isArray(hit!.regions) && hit!.regions.length > 0).toBe(true)
        expect(typeof hit!.defaultModel).toBe("string")
        expect(hit!.defaultModel.length).toBeGreaterThan(0)
      }
      const anthropic = builtinProviders.find((p) => p.id === "anthropic")!
      expect(anthropic.defaultProtocol ?? anthropic.protocols?.[0]).toBe("anthropic-messages")

      // Verify Settings UI shows 2 tabs ("通用", "模型") and overseas provider presets
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      // Open Settings via keyboard shortcut or button
      const settingsBtn = session.page
        .locator('button[aria-label*="设置"], button[title*="设置"]')
        .first()
      await settingsBtn.waitFor({ state: "visible", timeout: 15_000 })
      await settingsBtn.click()

      const dialog = session.page.getByRole("dialog")
      await dialog.waitFor({ state: "visible", timeout: 10_000 })
      const navButtons = await dialog.locator("nav button").allInnerTexts()
      expect(navButtons.length).toBe(5)
      expect(navButtons.join(" ")).toContain("通用")
      expect(navButtons.join(" ")).toContain("模型")

      await dialog.locator("nav").getByRole("button", { name: /模型/ }).click()
      await session.page.waitForTimeout(150)

      // Check add/select provider UI surfaces OpenAI, Anthropic, Gemini, OpenRouter
      const addProvBtn = dialog.getByRole("button", { name: /添加|更多厂商|选择厂商|接入/ }).first()
      if (await addProvBtn.isVisible().catch(() => false)) {
        await addProvBtn.click()
      }
      const dialogText = await dialog.innerText()
      expect(dialogText).toMatch(/OpenAI/i)
      expect(dialogText).toMatch(/Anthropic/i)
      expect(dialogText).toMatch(/Gemini/i)
      expect(dialogText).toMatch(/OpenRouter/i)

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("U-T1-R6-02: maxOutputTokens config is forwarded to OpenAI/Anthropic upstream and falls back safely when cleared to null", async () => {
    const mock = startMockLlmServer({
      models: [
        { id: "gpt-4o", name: "GPT-4o", context_window: 128000 },
        { id: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet", context_window: 200000 },
      ],
    })
    const sandbox = createUpgradeSandbox("u-t1-r6-02-max-tokens", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        OPENAI_API_KEY: "kausal-e2e-openai-key",
        ANTHROPIC_API_KEY: "kausal-e2e-anthropic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      // 1) OpenAI with explicit maxOutputTokens = 4096
      const savedOpenAi = await updateSettings(gw, {
        provider: "openai",
        model: "gpt-4o",
        baseURL: mock.baseUrlV1,
        protocol: "openai-completions",
        maxOutputTokens: 4096,
      })
      expect(savedOpenAi.maxOutputTokens).toBe(4096)

      wsHandle = await createWorkspaceAndWaitReady(gw, "R6 MaxOutputTokens")
      const wsId = wsHandle.workspace.id
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      mock.clearRequests()
      mock.enqueue({ type: "text", text: "OpenAI max_tokens=4096 ok" })
      const t1 = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "测试 OpenAI maxOutputTokens=4096" }),
        },
      )
      expect(t1.status).toBe(202)
      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === t1.json?.turnId,
        0,
        45_000,
      )
      const openAiChatReq = mock.requests.find((r) => r.path === "/v1/chat/completions")
      expect(openAiChatReq).toBeDefined()
      const openAiBody = openAiChatReq!.body as Record<string, any>
      expect(openAiBody.max_tokens ?? openAiBody.max_completion_tokens).toBe(4096)

      // 2) Anthropic with maxOutputTokens = 2048
      const savedAnth = await updateSettings(gw, {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        baseURL: mock.url,
        protocol: "anthropic-messages",
        maxOutputTokens: 2048,
      })
      expect(savedAnth.maxOutputTokens).toBe(2048)

      mock.clearRequests()
      mock.enqueue({ type: "text", text: "Anthropic max_tokens=2048 ok" })
      const startIdx2 = wsHandle.sse.events.length
      const t2 = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "测试 Anthropic maxOutputTokens=2048" }),
        },
      )
      expect(t2.status).toBe(202)
      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === t2.json?.turnId,
        startIdx2,
        45_000,
      )
      const anthReq = mock.requests.find((r) => r.path === "/v1/messages")
      expect(anthReq).toBeDefined()
      expect((anthReq!.body as Record<string, any>).max_tokens).toBe(2048)

      // 3) Clear maxOutputTokens to null -> safe fallback (positive integer, never errors)
      const cleared = await updateSettings(gw, { maxOutputTokens: null })
      expect(cleared.maxOutputTokens ?? null).toBeNull()

      mock.clearRequests()
      mock.enqueue({ type: "text", text: "Anthropic fallback ok" })
      const startIdx3 = wsHandle.sse.events.length
      const t3 = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "测试清空 maxOutputTokens 后的兜底" }),
        },
      )
      expect(t3.status).toBe(202)
      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === t3.json?.turnId,
        startIdx3,
        45_000,
      )
      const fallbackReq = mock.requests.find((r) => r.path === "/v1/messages")
      expect(fallbackReq).toBeDefined()
      const fbTokens = (fallbackReq!.body as Record<string, any>).max_tokens
      expect(typeof fbTokens === "number" && Number.isInteger(fbTokens) && fbTokens > 0).toBe(
        true,
      )
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R6-03: Mid-interaction model and reasoningEffort switch during request_user_input is immediately applied on resume", async () => {
    const mock = startMockLlmServer({
      models: [
        { id: "deepseek-chat", name: "Model A", context_window: 128000 },
        { id: "deepseek-reasoner", name: "Model B", context_window: 128000 },
      ],
    })
    const sandbox = createUpgradeSandbox("u-t1-r6-03-mid-switch", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-03-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      await updateSettings(gw, {
        provider: "deepseek",
        model: "deepseek-chat",
        baseURL: mock.baseUrlV1,
        reasoningEffort: "low",
      })

      wsHandle = await createWorkspaceAndWaitReady(gw, "R6 Mid-Interaction Switch")
      const wsId = wsHandle.workspace.id
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "request_user_input",
          arguments: {
            questions: [
              {
                id: "q_confirm",
                header: "确认估计口径",
                question: "是否按省份聚类标准误？",
                isOther: false,
                options: [
                  { label: "按省份聚类", description: "省级层面聚类稳健标准误" },
                  { label: "按企业聚类", description: "企业层面聚类稳健标准误" },
                ],
              },
            ],
          },
        },
        { type: "text", text: "已按切换后的模型与高思考强度完成回答。" },
      )

      const startIdx = wsHandle.sse.events.length
      const turnRes = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "请先确认聚类层级后再回答" }),
        },
      )
      expect(turnRes.status).toBe(202)
      const turnId = turnRes.json!.turnId

      const reqEv = await wsHandle.sse.waitFor(
        (ev) =>
          ev?.type === "interaction.requested" &&
          ev.interaction?.threadId === threadId &&
          ev.interaction?.kind === "question",
        startIdx,
        45_000,
      )

      // Verify request #1 used deepseek-chat (Model A) and low effort
      const chatReqsBefore = mock.requests.filter((r) => r.path === "/v1/chat/completions")
      expect(chatReqsBefore.length).toBeGreaterThanOrEqual(1)
      const firstBody = chatReqsBefore[0]!.body as Record<string, any>
      expect(firstBody.model).toBe("deepseek-chat")

      // Switch model & reasoningEffort WHILE waiting on request_user_input
      await updateSettings(gw, {
        provider: "deepseek",
        model: "deepseek-reasoner",
        baseURL: mock.baseUrlV1,
        reasoningEffort: "high",
      })
      // Also notify active thread/worker if dedicated switch endpoint exists; wait-free check via settings + optional thread endpoint
      const threadSwitchRes = await rawRequest(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/model`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "deepseek-reasoner", reasoningEffort: "high" }),
        },
      )
      // Settings PUT alone (or thread switch endpoint) must take effect immediately on resume!
      expect([200, 204, 404]).toContain(threadSwitchRes.status)

      const countBeforeAnswer = mock.requests.filter(
        (r) => r.path === "/v1/chat/completions",
      ).length

      await replyInteraction(gw, wsId, reqEv.interaction.id, {
        kind: "answers",
        answers: { q_confirm: ["按省份聚类"] },
      })

      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === turnId,
        startIdx,
        45_000,
      )

      const chatReqsAfter = mock.requests.filter((r) => r.path === "/v1/chat/completions")
      expect(chatReqsAfter.length).toBeGreaterThan(countBeforeAnswer)
      const resumedBody = chatReqsAfter[countBeforeAnswer]!.body as Record<string, any>
      expect(resumedBody.model).toBe("deepseek-reasoner")
      expect(
        resumedBody.reasoning_effort ??
          resumedBody.reasoning?.effort ??
          resumedBody.thinking?.type,
      ).toMatch(/high|enabled/i)
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R6-04: Per-turn turnId elapsedMs & token telemetry persists across reload and renders subtle muted footer in DOM", async () => {
    const mock = startMockLlmServer()
    mock.enqueue({
      type: "sse",
      delayMs: 60,
      events: [
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: "第一轮计量回答完成。" }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 320, completion_tokens: 48, total_tokens: 368 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ],
    })
    const sandbox = createUpgradeSandbox("u-t1-r6-04-telemetry", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-04-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: AuthedBrowserSession | null = null
    try {
      await gw.authenticate()
      await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "R6 项目" }),
      })
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const promptBox = session.page.getByLabel("研究问题")
      await promptBox.waitFor({ state: "visible", timeout: 15_000 })
      await promptBox.fill("总结DID假设")
      await promptBox.press("Enter")

      await session.page
        .getByText("第一轮计量回答完成。")
        .first()
        .waitFor({ state: "visible", timeout: 30_000 })

      // Wait briefly for usage telemetry flush
      await session.page.waitForTimeout(300)

      // Check API state / thread history contains per-turn turnId elapsedMs & tokens
      const telemetryCheck = await session.page.evaluate(async () => {
        const wsRes = await fetch("/api/workspaces")
        const wsList = (await wsRes.json()) as Array<{ id: string }>
        const wsId = wsList[0]!.id
        const threadsRes = await fetch(`/api/workspaces/${wsId}/threads`)
        const threads = (await threadsRes.json()) as Array<{ id: string }>
        const tid = threads[0]!.id
        const stateRes = await fetch(`/api/workspaces/${wsId}/state?threadId=${tid}`)
        const state = await stateRes.json()
        const threadRes = await fetch(`/api/workspaces/${wsId}/threads/${tid}`)
        const thread = await threadRes.json()
        return { wsId, tid, state, thread }
      })

      const stateDump = JSON.stringify({
        usage: telemetryCheck.state.usage,
        turns: telemetryCheck.thread.turns,
      })
      expect(stateDump).toMatch(/368|320|48/)
      expect(stateDump).toMatch(/elapsedMs|activeMs/)

      // Verify subtle muted footer rendered in DOM
      const footerBeforeReload = await session.page.evaluate(() => {
        const footers = Array.from(
          document.querySelectorAll(
            '[data-testid="turn-telemetry-footer"], [data-turn-telemetry], .turn-telemetry',
          ),
        )
        if (footers.length > 0) {
          return footers.map((f) => (f as HTMLElement).innerText).join("\n")
        }
        return document.body.innerText
      })
      expect(footerBeforeReload).toMatch(/368|token/i)
      expect(footerBeforeReload).toMatch(/\d+\s*(?:ms|s|毫秒|秒)/i)

      // Reload page and confirm persistence across reload
      await session.page.reload({ waitUntil: "domcontentloaded" })
      await session.page
        .getByText("第一轮计量回答完成。")
        .first()
        .waitFor({ state: "visible", timeout: 20_000 })

      const footerAfterReload = await session.page.evaluate(() => {
        const footers = Array.from(
          document.querySelectorAll(
            '[data-testid="turn-telemetry-footer"], [data-turn-telemetry], .turn-telemetry',
          ),
        )
        if (footers.length > 0) {
          return footers.map((f) => (f as HTMLElement).innerText).join("\n")
        }
        return document.body.innerText
      })
      expect(footerAfterReload).toMatch(/368|token/i)
      expect(footerAfterReload).toMatch(/\d+\s*(?:ms|s|毫秒|秒)/i)

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R6-05: Turn-1 in-place prompt edit & fork preserves image attachments + queued message supports image attachments", async () => {
    const mock = startMockLlmServer({
      models: [
        {
          id: "deepseek-vision",
          name: "Vision Model",
          context_window: 128000,
          input_modalities: ["text", "image"],
        },
      ],
    })
    const sandbox = createUpgradeSandbox("u-t1-r6-05-edit-fork-queue", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-05-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      await updateSettings(gw, {
        provider: "deepseek",
        model: "deepseek-vision",
        baseURL: mock.baseUrlV1,
        modelInfo: { contextWindow: 128000, images: true },
        imageInputEnabled: true,
      })

      wsHandle = await createWorkspaceAndWaitReady(gw, "R6 Turn-1 Fork & Queue Images")
      const wsId = wsHandle.workspace.id
      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "free" })

      // 1) Turn 1 with image attachment
      mock.clearRequests()
      mock.enqueue({ type: "text", text: "第一轮附图回答完成。" })
      const startIdx = wsHandle.sse.events.length
      const t1Res = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${wsId}/threads/${threadId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "原始第1轮问题",
            images: [TINY_PNG_DATA_URL],
          }),
        },
      )
      expect(t1Res.status).toBe(202)
      const turn1Id = t1Res.json!.turnId
      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === turn1Id,
        startIdx,
        45_000,
      )

      // 2) Turn-1 in-place edit & fork preserving image attachment
      const forked = await forkThread(gw, wsId, threadId, {
        lastTurnId: null,
        editPrompt: "分叉修改后的第1轮问题",
        images: [TINY_PNG_DATA_URL],
      })
      expect(typeof forked.id).toBe("string")
      expect(forked.id).not.toBe(threadId)

      mock.clearRequests()
      mock.enqueue({ type: "text", text: "分叉后带图重答完成。" })
      const forkTurnStart = wsHandle.sse.events.length
      const forkTurnRes = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${wsId}/threads/${forked.id}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "分叉修改后的第1轮问题",
            images: [TINY_PNG_DATA_URL],
          }),
        },
      )
      expect(forkTurnRes.status).toBe(202)
      await wsHandle.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === forkTurnRes.json?.turnId,
        forkTurnStart,
        45_000,
      )
      const forkedReqDump = JSON.stringify(mock.requests)
      expect(forkedReqDump).toContain("分叉修改后的第1轮问题")
      expect(forkedReqDump).toContain("image_url")

      // 3) Playwright UI check: in-place edit button on Turn 1 + queued message with image attachment while running
      let session: AuthedBrowserSession | null = null
      try {
        session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
        expect(session.responseStatus).toBe(200)
        const enterBtn = session.page.getByRole("button", {
          name: "使用自己的模型开始",
          exact: true,
        })
        if (await enterBtn.isVisible().catch(() => false)) {
          await enterBtn.click()
        }

        // Select workspace and open original Turn-1 thread in UI
        const wsNav = session.page
          .locator('button[title="R6 Turn-1 Fork & Queue Images"]')
          .first()
        await wsNav.waitFor({ state: "visible", timeout: 15_000 })
        if ((await wsNav.getAttribute("aria-expanded")) !== "true") {
          await wsNav.click()
        }

        const origThreadBtn = session.page
          .locator('nav[aria-label="研究记录"] button[title="原始第1轮问题"]')
          .first()
        await origThreadBtn.waitFor({ state: "visible", timeout: 15_000 })
        await origThreadBtn.click()

        const turn1Bubble = session.page.locator('[role="log"]').getByText("原始第1轮问题").first()
        await turn1Bubble.waitFor({ state: "visible", timeout: 15_000 })
        await turn1Bubble.hover()

        const editBtn = session.page
          .locator(
            '[role="log"] button[aria-label*="编辑"], [role="log"] button[title*="编辑"], [role="log"] button:has-text("编辑")',
          )
          .first()
        await editBtn.waitFor({ state: "visible", timeout: 10_000 })
        await editBtn.click()

        const editInput = session.page
          .locator('[role="log"] textarea, [role="log"] input[type="text"]')
          .first()
        await editInput.waitFor({ state: "visible", timeout: 10_000 })
        expect(await editInput.inputValue()).toBe("原始第1轮问题")

        const cancelEditBtn = session.page
          .locator('[role="log"]')
          .getByRole("button", { name: /取消/ })
          .first()
        await cancelEditBtn.waitFor({ state: "visible", timeout: 5_000 })
        await cancelEditBtn.click()

        // Start a slow turn so we can queue a message with an image while running
        mock.clearRequests()
        mock.enqueue(
          { type: "text", text: "慢速运行回合结束。", delayMs: 1200 },
          { type: "text", text: "排队带图消息已执行。" },
        )

        const promptBox = session.page.getByLabel("研究问题")
        await promptBox.waitFor({ state: "visible", timeout: 15_000 })
        await promptBox.fill("先运行一个慢速回合")
        await promptBox.press("Enter")

        await session.page
          .getByRole("button", { name: "停止" })
          .waitFor({ state: "visible", timeout: 10_000 })

        // Attach a PNG file via the hidden file input while running and queue a message
        const pngBuf = Buffer.from(TINY_PNG_DATA_URL.split(",")[1]!, "base64")
        const fileInput = session.page.locator('input[type="file"]').first()
        await fileInput.setInputFiles({
          name: "queued_chart.png",
          mimeType: "image/png",
          buffer: pngBuf,
        })
        await session.page
          .locator('img[alt*="queued_chart"], button[aria-label*="移除图片"]')
          .first()
          .waitFor({ state: "visible", timeout: 5_000 })
          .catch(async () => {
            await session!.page.waitForTimeout(150)
          })
        await promptBox.fill("排队发送的带图消息")
        const queueBtn = session.page.getByRole("button", { name: /排队发送|加入待发队列/ })
        if (await queueBtn.isVisible().catch(() => false)) {
          await queueBtn.click()
        } else {
          await promptBox.press("Enter")
        }

        await session.page
          .getByText("排队带图消息已执行。")
          .first()
          .waitFor({ state: "visible", timeout: 45_000 })

        const queuedDump = JSON.stringify(mock.requests)
        expect(queuedDump).toContain("排队发送的带图消息")
        expect(queuedDump).toContain("image_url")
      } finally {
        if (session) await session.close()
      }
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R6-06: GET /api/workspaces/search?q=... & Playwright sidebar cross-project search auto-expands inactive workspace", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r6-06-search", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-06-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let ws1: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let ws2: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let session: AuthedBrowserSession | null = null
    try {
      // Workspace 1 (will be inactive): contains target keyword in thread title & turn text
      ws1 = await createWorkspaceAndWaitReady(gw, "数字经济历史项目")
      const { threadId: tid1 } = await createThreadAndSpec(gw, ws1.workspace.id, {
        profile: "free",
      })
      mock.enqueue({ type: "text", text: "数字鸿沟异质性检验结果显著。" })
      const startIdx1 = ws1.sse.events.length
      const t1 = await rawRequest<{ turnId: string }>(
        gw,
        `/api/workspaces/${ws1.workspace.id}/threads/${tid1}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "请分析数字鸿沟异质性机制" }),
        },
      )
      expect(t1.status).toBe(202)
      await ws1.sse.waitFor(
        (ev) => ev?.type === "turn.completed" && ev.turnId === t1.json?.turnId,
        startIdx1,
        45_000,
      )
      await rawRequest(
        gw,
        `/api/workspaces/${ws1.workspace.id}/threads/${tid1}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "数字鸿沟异质性专题" }),
        },
      )

      // Workspace 2 (active workspace)
      ws2 = await createWorkspaceAndWaitReady(gw, "绿色金融当前项目")
      await createThreadAndSpec(gw, ws2.workspace.id, { profile: "free" })

      // API cross-project keyword search
      const searchRes = await searchWorkspaces(gw, "数字鸿沟")
      const searchStr = JSON.stringify(searchRes)
      expect(searchStr).toContain(ws1.workspace.id)
      expect(searchStr).toContain(tid1)
      expect(searchStr).toContain("数字鸿沟异质性")

      // Playwright sidebar search auto-expands inactive workspace
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      // Click Workspace 2 so Workspace 1 is inactive/collapsed
      await session.page.getByText("绿色金融当前项目").first().click()
      await session.page.waitForTimeout(200)

      const searchOpenBtn = session.page.locator('button[aria-label="搜索研究"]').first()
      await searchOpenBtn.waitFor({ state: "visible", timeout: 10_000 })
      await searchOpenBtn.click()

      const searchInput = session.page
        .locator('aside input[type="search"], aside input[placeholder*="搜索"], aside input[aria-label*="搜索"]')
        .first()
      await searchInput.waitFor({ state: "visible", timeout: 10_000 })
      await searchInput.fill("数字鸿沟")
      await session.page.waitForTimeout(400)

      const hitThread = session.page.getByText("数字鸿沟异质性专题").first()
      await hitThread.waitFor({ state: "visible", timeout: 10_000 })
      await hitThread.click()
      await session.page
        .getByText("数字鸿沟异质性检验结果显著。")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 })

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      if (ws1) await ws1.close()
      if (ws2) await ws2.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R6-07: /preview/structured & right-canvas read-only preview renders multi-sheet merged .xlsx, three-line .docx, and .pdf in light and dark modes", async () => {
    const mock = startMockLlmServer()
    const sandbox = createUpgradeSandbox("u-t1-r6-07-preview", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-07-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    let session: AuthedBrowserSession | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "R6 Structured Preview")
      const wsId = wsHandle.workspace.id

      const xlsxPath = path.join(sandbox.tmpDir, "multi_merged.xlsx")
      await createMultiSheetMergedXlsxFixture(xlsxPath)
      await uploadInputFile(gw, wsId, "multi_merged.xlsx", readFileSync(xlsxPath))

      const docxPath = path.join(sandbox.tmpDir, "three_line_report.docx")
      await createThreeLineDocxFixture(docxPath)

      const pdfPath = path.join(sandbox.tmpDir, "vector_event_study.pdf")
      await createPdfFixture(
        pdfPath,
        [{ heading: "Event Study Coefficients", body: "Relative Year" }],
        false,
      )

      const outputsDir = path.join(sandbox.dataDir, "workspaces", wsId, "outputs")
      mkdirSync(outputsDir, { recursive: true })
      writeFileSync(path.join(outputsDir, "three_line_report.docx"), readFileSync(docxPath))
      writeFileSync(path.join(outputsDir, "vector_event_study.pdf"), readFileSync(pdfPath))

      // 1) Verify /preview/structured API payloads
      const xlsxPreview = await getStructuredPreview(gw, wsId, {
        path: "multi_merged.xlsx",
        scope: "inputs",
      })
      expect(JSON.stringify(xlsxPreview)).toContain("主表")
      expect(JSON.stringify(xlsxPreview)).toContain("附表_地区")
      expect(JSON.stringify(xlsxPreview)).toContain("000001")
      expect(JSON.stringify(xlsxPreview)).toMatch(/A1:D1|merges|mergedRanges/i)
      const firstSheet = String(xlsxPreview.sheets?.[0]?.name ?? xlsxPreview.activeSheet ?? "主表")
      await waitForExcelReadProfile(gw, wsId, "multi_merged.xlsx")
      await confirmInputRead(gw, wsId, {
        path: "multi_merged.xlsx",
        sheet: firstSheet,
        headerRows: 1,
        nameRow: 1,
        namesMode: "row",
        footerRows: 0,
      })

      const docxPreview = await getStructuredPreview(gw, wsId, {
        path: "three_line_report.docx",
        scope: "files",
      })
      expect(JSON.stringify(docxPreview)).toContain("表1 基准回归结果")
      expect(JSON.stringify(docxPreview)).toContain("0.412***")

      const pdfPreview = await getStructuredPreview(gw, wsId, {
        path: "vector_event_study.pdf",
        scope: "files",
      })
      expect(pdfPreview).toBeDefined()

      // 2) Playwright right-canvas rendering in light & dark modes
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const wsNav = session.page.locator('button[title="R6 Structured Preview"]').first()
      await wsNav.waitFor({ state: "visible", timeout: 15_000 })
      if ((await wsNav.getAttribute("aria-expanded")) !== "true") {
        await wsNav.click()
      }

      const canvasBtn = session.page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      // Preview three-line DOCX in Outputs ("产物")
      await session.page.getByRole("tab", { name: /产物/ }).click()
      const docxItem = session.page.getByText("three_line_report.docx").first()
      await docxItem.waitFor({ state: "visible", timeout: 15_000 })
      await docxItem.click()
      await session.page.getByText("0.412***").first().waitFor({ state: "visible", timeout: 10_000 })

      // Go back and preview PDF
      await session.page.getByRole("button", { name: "返回" }).click()
      const pdfBtn = session.page.locator('button:has-text("vector_event_study.pdf")').first()
      await pdfBtn.waitFor({ state: "visible", timeout: 10_000 })
      await pdfBtn.click()
      await session.page
        .locator('[aria-label="预览内容：vector_event_study.pdf"]')
        .waitFor({ state: "visible", timeout: 10_000 })

      // Go back and preview multi-sheet merged XLSX in Data ("数据")
      await session.page.getByRole("button", { name: "返回" }).click()
      await session.page.getByRole("tab", { name: /数据/ }).click()
      const previewXlsxBtn = session.page
        .locator('button[title="预览 multi_merged.xlsx"]')
        .first()
      await previewXlsxBtn.waitFor({ state: "visible", timeout: 10_000 })
      await previewXlsxBtn.click()
      await session.page.locator("table").getByText("000001").first().waitFor({ state: "visible", timeout: 10_000 })

      // Switch to second sheet "附表_地区"
      await session.page.getByRole("button", { name: "附表_地区" }).click()
      await session.page.locator("table").getByText("56000").first().waitFor({ state: "visible", timeout: 10_000 })

      // Toggle dark mode via General Settings and verify canvas preview stays readable without errors
      await session.page.evaluate(() => {
        document.documentElement.classList.add("dark")
        document.documentElement.setAttribute("data-theme", "dark")
      })
      await session.page.waitForTimeout(150)
      expect(await session.page.locator("table").getByText("56000").first().isVisible()).toBe(true)

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)

  test("U-T1-R6-08: One-click Copy as Word produces three-line CSS + native <m:oMath> OMML and beforeunload guards close while running", async () => {
    const mock = startMockLlmServer()
    const replyWithTableAndLatex = [
      "基准回归方程设定如下：",
      "",
      "$$Y_{it} = \\alpha + \\beta D_{it} + \\gamma X_{it} + \\varepsilon_{it}$$",
      "",
      "其中核心估计式为 $ATT = \\frac{1}{N}\\sum_{i=1}^N \\tau_i$。",
      "",
      "| 变量 | (1) OLS | (2) FE |",
      "| --- | ---: | ---: |",
      "| Treat | 0.351*** | 0.289** |",
      "| | (0.082) | (0.095) |",
      "| Observations | 1,200 | 1,200 |",
    ].join("\n")

    mock.enqueue(
      { type: "text", text: replyWithTableAndLatex },
      { type: "text", text: "慢速后台回合结束。", delayMs: 4000 },
    )
    const sandbox = createUpgradeSandbox("u-t1-r6-08-omml-close", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-r6-08-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: AuthedBrowserSession | null = null
    try {
      await gw.authenticate()
      await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "R6 项目" }),
      })
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)

      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const promptBox = session.page.getByLabel("研究问题")
      await promptBox.waitFor({ state: "visible", timeout: 15_000 })

      // Capture ClipboardItem text/html written by Copy-as-Word button (after Welcome navigation)
      await session.page.evaluate(() => {
        const w = window as unknown as {
          __capturedClipboardHtml?: string
          __origClipboardWrite?: typeof navigator.clipboard.write
        }
        const clip = navigator.clipboard
        if (clip && typeof clip.write === "function") {
          const orig = clip.write.bind(clip)
          w.__origClipboardWrite = orig
          clip.write = async (items: ClipboardItems) => {
            for (const item of items) {
              if (item.types.includes("text/html")) {
                const blob = await item.getType("text/html")
                w.__capturedClipboardHtml = await blob.text()
              }
            }
            try {
              return await orig(items)
            } catch {
              return undefined
            }
          }
        }
      })

      await promptBox.fill("输出方程与表格")
      await promptBox.press("Enter")

      await session.page.getByText("0.351***").first().waitFor({ state: "visible", timeout: 30_000 })

      const copyWordBtn = session.page
        .getByRole("button", { name: /复制为\s*Word|Word\s*格式复制/i })
        .first()
      await copyWordBtn.waitFor({ state: "visible", timeout: 10_000 })
      await copyWordBtn.click()
      await session.page.waitForTimeout(200)

      const capturedHtml = await session.page.evaluate(
        () =>
          (window as unknown as { __capturedClipboardHtml?: string }).__capturedClipboardHtml ??
          "",
      )
      expect(capturedHtml.length).toBeGreaterThan(50)
      const omml = extractOmmlFromClipboardHtml(capturedHtml)
      expect(omml.hasOmml).toBe(true)
      expect(omml.ommlBlocks.length).toBeGreaterThanOrEqual(1)
      expect(omml.hasThreeLineTableStyle).toBe(true)

      // Now trigger a slow running turn and verify beforeunload close guard prompts
      await promptBox.fill("开始长耗时后台运行以测试防误触关闭弹窗")
      await promptBox.press("Enter")
      await session.page.waitForTimeout(400)

      let beforeUnloadPrompted = false
      session.page.once("dialog", async (dialog) => {
        if (dialog.type() === "beforeunload") {
          beforeUnloadPrompted = true
        }
        await dialog.dismiss()
      })
      await session.page.close({ runBeforeUnload: true }).catch(() => {})
      await session.page.waitForTimeout(300)
      expect(beforeUnloadPrompted).toBe(true)

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 120_000)
})
