import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import {
  assertCleanWindowsZipLayout,
  assertDataExcelBaseline,
  createIsolatedSandbox,
  DATA_EXCEL_BASELINES,
  findWindowsReleaseArtifacts,
  inspectZipEntries,
  KSH_ROOT,
  launchAuthedBrowser,
  PYTHON_BIN,
  REPO_ROOT,
  runCmd,
  scanBufferForSecrets,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  sha256File,
  startMockLlmServer,
  startOpaqueGateway,
  verifySha256SumsStrict,
} from "./_harness"

let initialBaselines: Record<string, string> = {}

beforeAll(async () => {
  initialBaselines = await assertDataExcelBaseline()
})

afterAll(async () => {
  const finalBaselines = await assertDataExcelBaseline()
  expect(finalBaselines).toEqual(initialBaselines)
})

async function openWorkspaceSse(origin: string, cookie: string, workspaceId: string, signal: AbortSignal) {
  const events: any[] = []
  const res = await fetch(`${origin}/api/workspaces/${workspaceId}/events`, {
    headers: { cookie },
    signal,
  })
  if (res.status !== 200 || !res.body) {
    throw new Error(`Failed to open workspace SSE: status=${res.status}`)
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const pump = (async () => {
    let buf = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx: number
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "))
          if (dataLine) {
            try {
              events.push(JSON.parse(dataLine.slice(6)))
            } catch {
              // Ignore malformed heartbeat
            }
          }
        }
      }
    } catch {
      // Stream aborted cleanly on teardown
    } finally {
      reader.releaseLock()
    }
  })()

  const waitFor = async (pred: (ev: any) => boolean, from = 0, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = events.slice(from).find(pred)
      if (hit) return hit
      await Bun.sleep(50)
    }
    const seen = events.slice(from).map((e) => e.type)
    throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms. Seen: ${JSON.stringify(seen)}`)
  }

  return { events, waitFor, pump }
}

async function probeStaticDoExport(
  authedFetch: (p: string, init?: RequestInit) => Promise<Response>,
  workspaceId: string,
  deliveryId: string,
  threadId: string,
): Promise<{ url: string; contentType: string; body: string }> {
  const candidates = [
    `/api/workspaces/${workspaceId}/deliveries/${deliveryId}/stata-do`,
    `/api/workspaces/${workspaceId}/deliveries/${deliveryId}/stata.do`,
    `/api/workspaces/${workspaceId}/deliveries/${deliveryId}/do`,
    `/api/workspaces/${workspaceId}/threads/${threadId}/stata-do`,
    `/api/workspaces/${workspaceId}/threads/${threadId}/stata.do`,
  ]
  const attempts: string[] = []
  for (const url of candidates) {
    const res = await authedFetch(url)
    const ct = res.headers.get("content-type") ?? ""
    const text = await res.text()
    attempts.push(`${url} -> ${res.status} (${ct})`)
    if (res.status === 200 && !ct.includes("text/html") && text.includes("随附参考脚本")) {
      return { url, contentType: ct, body: text }
    }
  }
  throw new Error(`No static .do export endpoint returned HTTP 200 with disclaimer. Probed: ${attempts.join("; ")}`)
}

function walkTreeSafe(dir: string): { files: string[]; symlinks: string[] } {
  const files: string[] = []
  const symlinks: string[] = []
  const visit = (cur: string) => {
    for (const name of readdirSync(cur)) {
      if (name === "." || name === "..") continue
      const full = path.join(cur, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        symlinks.push(path.relative(dir, full))
      } else if (st.isDirectory()) {
        visit(full)
      } else if (st.isFile()) {
        files.push(path.relative(dir, full))
      }
    }
  }
  visit(dir)
  return { files, symlinks }
}

describe("Tier 4: Real-World End-User Acceptance Scenarios", () => {
  test("T4-S1: Fresh Web Render, Kausal Brand & Keyless Ollama Onboarding (Playwright Chromium)", async () => {
    const mock = startMockLlmServer({
      models: [
        { id: "qwen2.5:7b", name: "Qwen 2.5 7B", context_window: 32768 },
        { id: "llama3.1:8b", name: "Llama 3.1 8B", context_window: 131072 },
      ],
    })
    const sandbox = createIsolatedSandbox("t4-s1-onboarding")
    const gw = await startOpaqueGateway(sandbox)
    let session: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      expect(gw.port).not.toBe(3090)
      expect(gw.bannerPrefix).toBe("Kausal 已启动，请打开：")

      session = await launchAuthedBrowser(gw.launchUrl)
      expect(session.responseStatus).toBe(200)
      const { page } = session

      // Sync cookie into gw so we can also inspect /api/health via authedFetch
      const cookies = await session.context.cookies()
      const ksCookie = cookies.find((c) => c.name === "ks_session")
      expect(ksCookie).toBeDefined()
      gw.setSessionCookie(`ks_session=${ksCookie!.value}`)

      // 1) Title must be Kausal
      expect(await page.title()).toBe("Kausal")

      // 2) Dismiss welcome onboarding screen if shown
      const startBtn = page.getByRole("button", { name: "使用自己的模型开始", exact: true })
      if (await startBtn.isVisible().catch(() => false)) {
        await startBtn.click()
        await page.waitForSelector("text=今天研究什么")
      }

      // 3) Verify Sidebar brand text & logo render cleanly
      const bodyText = await page.evaluate(() => document.body?.innerText ?? "")
      expect(bodyText).toContain("Kausal")
      expect(bodyText).not.toContain("KillStata")
      expect(bodyText).not.toContain("开发预览")

      const logoRendered = await page.evaluate(() => {
        const sidebar =
          document.querySelector('aside[aria-label="研究列表"]') ??
          document.querySelector("aside")
        if (!sidebar) return false
        const brandSpan = [...sidebar.querySelectorAll("span")].find(
          (s) => s.textContent?.trim() === "Kausal",
        )
        if (!brandSpan) return false
        const brandHeader = brandSpan.parentElement ?? sidebar
        const brandImg = brandHeader.querySelector<HTMLImageElement>(
          'img[src*="logo"], img',
        )
        if (brandImg && brandImg.complete && brandImg.naturalWidth > 0) {
          return true
        }
        return [...brandHeader.querySelectorAll("svg")].some((svg) => {
          const r = svg.getBoundingClientRect()
          return (
            r.width >= 20 &&
            r.height >= 20 &&
            svg.querySelectorAll("path,circle,rect,polygon").length > 0
          )
        })
      })
      expect(logoRendered).toBe(true)

      // 4) Open Settings -> General tab -> verify version 0.2.0-beta.1
      await page.getByRole("button", { name: "模型设置" }).click()
      const dlg = page.getByRole("dialog")
      await dlg.waitFor()
      await dlg.getByRole("button", { name: /^通用/ }).click()
      const generalText = await dlg.innerText()
      expect(generalText).toContain("0.2.0-beta.1")
      expect(generalText).not.toContain("0.0.0-local")
      expect(generalText).not.toContain("KillStata")

      // 5) Switch to Model tab -> open/add Ollama keyless preset -> fill mock URL -> test connection without API key -> save
      await dlg.getByRole("button", { name: /^模型/ }).click()
      const collapseOllamaBtn = dlg.getByRole("button", { name: /^收起\s*Ollama/i })
      const editOllamaBtn = dlg.getByRole("button", { name: /^(?:编辑|配置)\s*Ollama/i })
      if (await collapseOllamaBtn.isVisible().catch(() => false)) {
        // Already expanded
      } else if (await editOllamaBtn.isVisible().catch(() => false)) {
        await editOllamaBtn.click()
      } else {
        await dlg.getByRole("button", { name: /添加模型提供商/ }).click()
        const addPanel = dlg.getByLabel("添加模型提供商")
        await addPanel.waitFor()
        const ollamaBtn = addPanel.getByRole("button", { name: /Ollama/i })
        await ollamaBtn.waitFor()
        await ollamaBtn.click()
        await addPanel.waitFor({ state: "detached" })
      }

      // Configure mock Ollama baseURL via 自定义设置 (never silently skip) while leaving API key empty
      const urlInput = dlg.getByLabel("自定义地址（可选）")
      if (!(await urlInput.isVisible().catch(() => false))) {
        const customToggle = dlg.getByText("自定义设置", { exact: true })
        await customToggle.waitFor({ state: "visible", timeout: 5_000 })
        await customToggle.click()
      }
      await urlInput.waitFor({ state: "visible", timeout: 5_000 })
      await urlInput.fill(mock.baseUrlV1)

      const testConnBtn = dlg.getByRole("button", { name: "测试连接" })
      expect(await testConnBtn.isDisabled()).toBe(false)
      await testConnBtn.click()
      await dlg.getByText(/模型列表读取成功/).waitFor({ timeout: 15_000 })

      const saveBtn = dlg.getByRole("button", { name: "保存设置" })
      expect(await saveBtn.isDisabled()).toBe(false)
      await saveBtn.click()
      await dlg.getByText(/已保存/).waitFor({ timeout: 15_000 })

      // 6) Verify /api/health reports modelConfigured === true without any API key
      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.modelConfigured).toBe(true)
      expect(health.data?.version).toBe("0.2.0-beta.1")

      // Zero console or page errors
      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
      expect(scanBufferOrTextForSecrets(gw.stdout())).toEqual([])
      expect(scanBufferOrTextForSecrets(gw.stderr())).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 90_000)

  test("T4-S2: Standard Mode Full Empirical Workflow + Oracle + CrossCheckBadge + .do Export + package.zip Offline Replay", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createIsolatedSandbox("t4-s2-empirical", {
      copyDataFiles: true,
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-t4-s2-synthetic-key-123456",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    const sseAbort = new AbortController()

    try {
      const copiedDid = path.join(sandbox.copiedDataDir!, "did.xlsx")
      expect(await sha256File(copiedDid)).toBe(DATA_EXCEL_BASELINES["data/did.xlsx"])

      // Authenticate Gateway API session cookie first; open Playwright browser right before UI verification
      await gw.authenticate()

      // Create workspace & import isolated did.xlsx copy
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T4-S2 端到端实证验收" }),
      })
      expect(wsRes.status).toBe(201)
      const { id: wsId } = (await wsRes.json()) as { id: string }

      const sse = await openWorkspaceSse(gw.origin, gw.getSessionCookie()!, wsId, sseAbort.signal)
      await sse.waitFor((e) => e.type === "worker.status" && e.status === "ready")

      const impRes = await gw.authedFetch(`/api/workspaces/${wsId}/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paths: [copiedDid] }),
      })
      expect(impRes.status).toBe(200)

      // Wait for profiling & confirm Excel read-spec
      let profiled = false
      const profDeadline = Date.now() + 60_000
      while (Date.now() < profDeadline) {
        const fRes = await gw.authedFetch(`/api/workspaces/${wsId}/files`)
        const fJson = (await fRes.json()) as { inputs: Array<{ path: string; read?: { status: string } }> }
        const st = fJson.inputs.find((f) => f.path === "did.xlsx")?.read?.status
        if (st === "needs_confirmation") {
          profiled = true
          break
        }
        if (st === "failed") throw new Error("did.xlsx profiling failed")
        await Bun.sleep(150)
      }
      expect(profiled).toBe(true)

      const specRes = await gw.authedFetch(`/api/workspaces/${wsId}/files/inputs/did.xlsx/read-spec`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sheet: "Data_可读",
          headerRows: 1,
          nameRow: 1,
          namesMode: "row",
          footerRows: 0,
          textColumns: [],
          textColumnIndexes: [],
        }),
      })
      expect(specRes.status).toBe(200)

      const thRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "free" }),
      })
      expect(thRes.status).toBe(201)
      const { id: threadId } = (await thRes.json()) as { id: string }

      const pyAnalysis = [
        "import pandas as pd",
        "import pyfixest as pf",
        "from killstata_econometrics_engine.tables import read_table",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = read_table('../inputs/did.xlsx')",
        "cols = ['高质量发展指数', 'did', '人口规模', '城镇化水平', '省份', 'year']",
        "flow = SampleFlow(df, 'did.xlsx')",
        "clean = flow.keep(df, df[cols].notna().all(axis=1), '保留回归所需变量非缺失观测')",
        "m = pf.feols('高质量发展指数 ~ did + 人口规模 + 城镇化水平 | 省份 + year', data=clean, vcov={'CRV1': '省份'})",
        "save_result(m, 'main_result.json', data=clean, cluster='省份', label='高质量发展基准TWFE')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "高质量发展指数",
            explanatory: ["did"],
            controls: ["人口规模", "城镇化水平"],
            sample: "did.xlsx 中关键变量非缺失的省级面板观测",
            fixedEffects: ["省份", "year"],
            clusterBy: ["省份"],
            inference: "按省份聚类稳健标准误",
            identification: "双向固定效应模型",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > analysis.py\n${pyAnalysis}\nEOF\npython analysis.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "高质量发展TWFE全流程交付",
            summary: "标准模式强重放 + 独立跨库复算 + 论文表图 + 复现包",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "analysis.py",
            method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
          },
        },
        { type: "text", text: "实证分析、独立复算与正式交付已全部完成。" },
      )

      const fromIdx = sse.events.length
      const turnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${threadId}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "请对 did.xlsx 执行双向固定效应估计并正式交付" }),
      })
      expect(turnRes.status).toBe(202)
      const { turnId } = (await turnRes.json()) as { turnId: string }

      const reqEv = await sse.waitFor(
        (e) => e.type === "interaction.requested" && e.interaction?.threadId === threadId,
        fromIdx,
      )
      const ansRes = await gw.authedFetch(`/api/workspaces/${wsId}/interactions/${reqEv.interaction.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "answers", answers: { spec: ["确认，按此规格执行"] } }),
      })
      expect(ansRes.status).toBe(200)

      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, fromIdx, 120_000)

      const stRes = await gw.authedFetch(`/api/workspaces/${wsId}/state?threadId=${threadId}`)
      const stJson = (await stRes.json()) as { deliveries: any[] }
      expect(stJson.deliveries.length).toBe(1)
      const delivery = stJson.deliveries[0]
      expect(delivery.provenance).toBe("script_reproduced")
      expect(delivery.reproduction?.status).toBe("reproduced")
      expect(delivery.verification).toBe("verified")
      expect(delivery.verificationSummary?.oracleId).toBe("builtin-free-ols-v1")

      // 1) Verify CrossCheckBadge renders in Playwright UI & exposes inspectable oracleId + checkedAt
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const startBtn = session.page.getByRole("button", { name: "使用自己的模型开始", exact: true })
      if (await startBtn.isVisible().catch(() => false)) {
        await startBtn.click()
      }
      const wsButton = session.page.getByText("T4-S2 端到端实证验收")
      if (await wsButton.first().waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false)) {
        await wsButton.first().click()
      }
      const checkedAt = Number(delivery.verificationSummary?.checkedAt ?? 0)
      expect(checkedAt).toBeGreaterThan(0)
      const badge = session.page.getByText("跨库独立复算一致").first()
      await badge.waitFor({ timeout: 15_000 })
      const beforeBodyText = await session.page.evaluate(() => document.body?.innerText ?? "")
      await badge.hover().catch(() => {})
      await badge.click().catch(() => {})
      const inspectable = await session.page.evaluate((ts) => {
        const d = new Date(ts)
        const expectedYear = String(d.getFullYear())
        const expectedHm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
        const candidates = Array.from(document.querySelectorAll("span, button"))
          .filter((el) => el.textContent?.includes("跨库独立复算一致"))
        const attrs: string[] = []
        for (const el of candidates) {
          let cur: Element | null = el
          for (let depth = 0; depth < 3 && cur; depth++) {
            const t = cur.getAttribute("title")
            const a = cur.getAttribute("aria-label")
            if (t) attrs.push(t)
            if (a) attrs.push(a)
            cur = cur.parentElement
          }
        }
        const tooltips = Array.from(
          document.querySelectorAll('[role="tooltip"], [role="status"], [data-crosscheck-detail]'),
        ).map((el) => el.textContent ?? "")
        const cardText =
          candidates[0]?.closest(".shadow-card, [data-delivery-card]")?.textContent ?? ""
        return {
          scopedText: [...attrs, ...tooltips, cardText].join("\n"),
          bodyText: document.body?.innerText ?? "",
          expectedYear,
          expectedHm,
        }
      }, checkedAt)
      const beforeLines = new Set(
        beforeBodyText
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
      )
      const newlyAddedLines = inspectable.bodyText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !beforeLines.has(l))
        .join("\n")
      const combinedDetail = `${inspectable.scopedText}\n${newlyAddedLines}`
      expect(combinedDetail).toMatch(/builtin-(?:free-ols|ols-fe)-v1/)
      const hasFormattedTimestamp =
        combinedDetail.includes(inspectable.expectedYear) ||
        combinedDetail.includes(inspectable.expectedHm) ||
        combinedDetail.includes(String(checkedAt))
      expect(hasFormattedTimestamp).toBe(true)

      // 2) Generate 9-format research_report and verify Kausal Office metadata
      const repRes = await gw.authedFetch(`/api/workspaces/${wsId}/deliveries/${delivery.id}/reports`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "高质量发展实证主表",
          interpretation: "did 对高质量发展指数具有显著影响",
          limitations: "标准模式强重放验收样本",
          precision: 3,
          uncertainty: "se",
          stars: true,
          models: [{ path: "main_result.json", label: "TWFE", role: "main" }],
        }),
      })
      expect(repRes.status).toBe(201)
      const report = (await repRes.json()) as { id: string; files: Array<{ path: string }> }
      expect(report.files.length).toBe(9)

      for (const officeFile of ["table.docx", "table.xlsx"]) {
        const dl = await gw.authedFetch(`/api/workspaces/${wsId}/reports/${report.id}/files/${officeFile}`)
        expect(dl.status).toBe(200)
        const tmpOffice = path.join(sandbox.root, officeFile)
        writeFileSync(tmpOffice, Buffer.from(await dl.arrayBuffer()))
        const xmlCheck = await runCmd(
          [
            PYTHON_BIN,
            "-c",
            `import zipfile; print(zipfile.ZipFile(${JSON.stringify(tmpOffice)}).read("docProps/core.xml").decode("utf-8"))`,
          ],
          { cwd: sandbox.root },
        )
        expect(xmlCheck.exitCode).toBe(0)
        expect(xmlCheck.stdout).toContain("Kausal")
        expect(xmlCheck.stdout).not.toContain("KillStata")
      }

      // 3) Static Stata .do export
      const doRes = await probeStaticDoExport(gw.authedFetch, wsId, delivery.id, threadId)
      expect(doRes.body).toContain("随附参考脚本，未在 Stata 中运行")
      expect(doRes.body).toMatch(/\b(?:reghdfe|xtreg|reg(?:ress)?)\b/)
      expect(doRes.body).toMatch(/\bimport\s+(?:excel|delimited)\b|\buse\b/i)
      expect(doRes.body).toContain("高质量发展指数")
      expect(doRes.body).toContain("did")

      // 4) Download package.zip and run offline strict byte-for-byte replay
      const bundleRes = await gw.authedFetch(`/api/workspaces/${wsId}/deliveries/${delivery.id}/reproduction-bundle`)
      expect(bundleRes.status).toBe(200)
      const packageZipPath = path.join(sandbox.root, "package.zip")
      writeFileSync(packageZipPath, Buffer.from(await bundleRes.arrayBuffer()))

      const cleanReplayOut = path.join(sandbox.root, "offline_replay_out")
      const replayCmd = await runCmd(
        [PYTHON_BIN, packageZipPath, "--output", cleanReplayOut],
        { cwd: sandbox.root, env: sandbox.env, timeoutMs: 120_000 },
      )
      expect(replayCmd.exitCode).toBe(0)
      const replayJson = JSON.parse(replayCmd.stdout.trim())
      expect(replayJson.status).toBe("strict_bytes_match")

      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      sseAbort.abort()
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 180_000)

  test("T4-S3: Windows Release Build, SHA256SUMS.txt, Zero-Leak Audit & Windows Acceptance Checklist", async () => {
    const artifacts = findWindowsReleaseArtifacts()
    expect(artifacts.exePath).not.toBeNull()
    expect(artifacts.zipPath).not.toBeNull()
    expect(artifacts.sha256SumsPath).not.toBeNull()
    expect(artifacts.installDocPath).not.toBeNull()
    expect(artifacts.checklistPath).not.toBeNull()

    // 1) Verify Kausal.exe is a PE32+ x86-64 Windows executable & free of UTF-8/UTF-16LE secret leaks
    const fileProbe = await runCmd(["file", artifacts.exePath!], { cwd: REPO_ROOT })
    expect(fileProbe.exitCode).toBe(0)
    expect(fileProbe.stdout).toMatch(/PE32\+.*x86-64.*MS Windows/i)
    expect(scanBufferForSecrets(readFileSync(artifacts.exePath!))).toEqual([])

    // 2) Strictly verify SHA256SUMS.txt (never skips missing files)
    const exeDigest = await sha256File(artifacts.exePath!)
    const zipDigest = await sha256File(artifacts.zipPath!)
    const verifiedSums = await verifySha256SumsStrict(
      artifacts.sha256SumsPath!,
      artifacts.releaseDir!,
      [path.basename(artifacts.exePath!), path.basename(artifacts.zipPath!)],
    )
    expect(verifiedSums[path.basename(artifacts.exePath!)]).toBe(exeDigest)
    expect(verifiedSums[path.basename(artifacts.zipPath!)]).toBe(zipDigest)

    // 3) Audit Kausal-win-x64.zip central directory BEFORE extraction, then unpack and run full non-whitelist secret scan
    const zipEntries = await inspectZipEntries(artifacts.zipPath!)
    expect(zipEntries.length).toBeGreaterThan(20)
    await assertCleanWindowsZipLayout(artifacts.zipPath!)

    const sandbox = createIsolatedSandbox("t4-s3-win-audit")
    try {
      const unpackDir = path.join(sandbox.root, "win_release")
      mkdirSync(unpackDir, { recursive: true })
      const unzipRes = await runCmd(
        ["unzip", "-q", artifacts.zipPath!, "-d", unpackDir],
        { cwd: sandbox.root, timeoutMs: 120_000 },
      )
      expect(unzipRes.exitCode, unzipRes.stderr).toBe(0)

      expect(scanDirectoryForSecretLeaks(unpackDir)).toEqual([])

      const { files, symlinks } = walkTreeSafe(unpackDir)
      expect(symlinks).toEqual([])
      expect(files.length).toBeGreaterThan(20)

      // Required Windows executables & assets inside archive
      expect(files.some((f) => f === "runtime/bun.exe")).toBe(true)
      expect(files.some((f) => f === "runtime/uv.exe")).toBe(true)
      expect(files.some((f) => f.endsWith("/codex.exe") || f === "codex.exe")).toBe(true)
      expect(files.some((f) => f === "apps/web/dist/index.html")).toBe(true)
      expect(files.some((f) => f === "release-manifest.json")).toBe(true)

      // Check zero dev residue in critical UI/manifest/launcher files
      for (const rel of ["apps/web/dist/index.html", "release-manifest.json", "start.bat", "start.ps1"]) {
        const full = path.join(unpackDir, rel)
        if (existsSync(full)) {
          const content = readFileSync(full, "utf8")
          expect(content).not.toContain("开发预览")
          expect(content).not.toContain("0.0.0-local")
        }
      }

      // 4) Audit 《Windows 实机终验清单》 completeness
      const checklistText = readFileSync(artifacts.checklistPath!, "utf8")
      expect(checklistText.length).toBeGreaterThan(200)
      expect(checklistText).toMatch(/Kausal\.exe/i)
      expect(checklistText).toMatch(/SmartScreen|杀毒|安全警告/i)
      expect(checklistText).toContain("127.0.0.1:3090")
      expect(checklistText).toMatch(/Python|uv/i)
      expect(checklistText).toMatch(/Ollama/i)
      expect(checklistText).toMatch(/0o444|只读|删除/)
      expect(checklistText).toMatch(/explorer|打开所在目录|在资源管理器中打开/i)
      expect(checklistText).toMatch(/package\.zip|复现包/)
    } finally {
      await sandbox.cleanup()
    }
  }, 150_000)

  test("T4-S4: Legacy ~/.killstata-harness Fallback + Ollama Keyless + Multi-File Missing-Row & Windows Path Hygiene", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "qwen2.5:7b", name: "Qwen 2.5 7B", context_window: 32768 }],
    })
    // Do NOT set KAUSAL_DATA_DIR or KILLSTATA_DATA_DIR; rely on HOME fallback to legacy ~/.killstata-harness
    const sandbox = createIsolatedSandbox("t4-s4-legacy-home", {
      dataDirMode: "none",
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
      },
    })
    const legacyDir = path.join(sandbox.homeDir, ".killstata-harness")
    const kausalDir = path.join(sandbox.homeDir, ".kausal")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      path.join(legacyDir, "credentials.json"),
      JSON.stringify({ deepseek: "sk-legacy-home-fallback-123456" }),
      { mode: 0o600 },
    )
    expect(existsSync(kausalDir)).toBe(false)

    const gw = await startOpaqueGateway(sandbox)
    try {
      // 1) Gateway resolves legacy ~/.killstata-harness/credentials.json automatically
      const healthBefore = await gw.getHealth()
      expect(healthBefore.status).toBe(200)
      expect(healthBefore.data?.modelConfigured).toBe(true)

      // 2) Switch to keyless Ollama preset cleanly
      const putOllama = await gw.authedFetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "ollama", model: "qwen2.5:7b", baseURL: mock.baseUrlV1 }),
      })
      expect(putOllama.status).toBe(200)
      const healthAfter = await gw.getHealth()
      expect(healthAfter.data?.model).toBe("qwen2.5:7b")
      expect(healthAfter.data?.modelConfigured).toBe(true)

      // 3) Verify multi-file + missing-row free_ols oracle directly via Python verification_oracles
      const tmpWork = path.join(sandbox.root, "oracle_missing_rows")
      mkdirSync(tmpWork, { recursive: true })
      const csvPath = path.join(tmpWork, "multi_panel.csv")
      const csvLines = ["id,y,x1,x2"]
      for (let i = 1; i <= 40; i++) {
        const x1 = i * 0.25
        const x2 = (i % 5) * 0.5
        const y = 2.0 + 1.5 * x1 - 0.8 * x2 + (i % 3) * 0.1
        if (i === 5 || i === 19) {
          csvLines.push(`${i},${y.toFixed(6)},,${x2.toFixed(6)}`)
        } else {
          csvLines.push(`${i},${y.toFixed(6)},${x1.toFixed(6)},${x2.toFixed(6)}`)
        }
      }
      writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8")

      const oracleCheck = await runCmd(
        [
          PYTHON_BIN,
          "-c",
          `
import hashlib, json, uuid, pandas as pd, statsmodels.api as sm
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.verification_oracles import verify_free_ols
raw_df = pd.read_csv(${JSON.stringify(csvPath)})
clean = raw_df.dropna(subset=["y", "x1", "x2"]).copy()
m = sm.OLS(clean["y"], sm.add_constant(clean[["x1", "x2"]])).fit()
res_path = ${JSON.stringify(path.join(tmpWork, "res.json"))}
save_result(m, res_path, data=clean, label="missing-row-ols")
rec_raw = open(res_path, "rb").read()
rep = verify_free_ols(
    raw_df,
    {"dependent": "y", "explanatory": ["x1"], "covariates": ["x2"]},
    rec_raw,
    verification_id=str(uuid.uuid4()),
    source_meta={"runId": str(uuid.uuid4()), "workspaceId": str(uuid.uuid4()), "threadId": str(uuid.uuid4()), "specId": "0"*16, "inputSHA256": "0"*64, "resultSHA256": hashlib.sha256(rec_raw).hexdigest(), "specSHA256": "0"*64},
    sample_proof={"setHash": "0"*64, "orderedHash": "0"*64, "matrixHash": "0"*64, "physicalCount": len(raw_df), "statisticalNobs": len(clean)},
)
print(json.dumps({"outcome": rep["executionOutcome"], "matched": [i["status"] for i in rep["items"] if i["scope"] == "coefficient"]}))
`,
        ],
        {
          cwd: KSH_ROOT,
          env: { ...sandbox.env, PYTHONPATH: path.join(KSH_ROOT, "engine/src") },
        },
      )
      expect(oracleCheck.exitCode).toBe(0)
      const oracleJson = JSON.parse(oracleCheck.stdout.trim())
      expect(oracleJson.outcome).toBe("completed")
      expect(oracleJson.matched.length).toBeGreaterThan(0)
      expect(oracleJson.matched.every((s: string) => s === "matched")).toBe(true)

      // 4) Verify Windows backslash path redaction for legacy & Kausal paths
      const wid = "22222222-2222-4222-8222-222222222222"
      const hygieneCheck = await runCmd(
        [
          "bun",
          "--no-env-file",
          "--no-install",
          "-e",
          `
            import { tidyPaths } from "./apps/web/src/hygiene";
            const msg = "读取失败: C:\\\\Users\\\\bob\\\\.killstata-harness\\\\workspaces\\\\${wid}\\\\inputs\\\\panel.csv (runtime C:\\\\Users\\\\bob\\\\.kausal\\\\runtime\\\\venv\\\\Scripts\\\\python.exe)";
            console.log(tidyPaths(msg));
          `,
        ],
        { cwd: KSH_ROOT },
      )
      expect(hygieneCheck.exitCode).toBe(0)
      expect(hygieneCheck.stdout).toContain("输入目录")
      expect(hygieneCheck.stdout).toContain("运行环境")
      expect(hygieneCheck.stdout).not.toContain(wid)
      expect(hygieneCheck.stdout).not.toContain("C:\\Users\\bob")
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 90_000)

  test("T4-S5: Repository Static Hygiene, ui-strings Gate, prune_cache.py Dry-Run, Dockerfile.alpha & data/*.xlsx Invariance", async () => {
    // 1) ui-strings gate
    const uiStrings = await runCmd(
      ["bun", "--no-env-file", "--no-install", "scripts/ui-strings.ts", "--check"],
      { cwd: KSH_ROOT },
    )
    expect(uiStrings.exitCode).toBe(0)

    // 2) prune_cache.py --dry-run produces valid JSON summary without deleting whitelisted assets
    const pruneScript = path.join(REPO_ROOT, ".agents/skills/cache-hygiene/scripts/prune_cache.py")
    const dryRun = await runCmd(["python3", pruneScript, "--dry-run"], { cwd: REPO_ROOT })
    expect(dryRun.exitCode).toBe(0)
    const dryJson = JSON.parse(dryRun.stdout)
    expect(dryJson.mode).toBe("dry-run")
    expect(typeof dryJson.keep_count).toBe("number")
    expect(dryJson.keep_count).toBeGreaterThan(0)

    // 3) Dockerfile.alpha must copy every workspace package.json before bun install --frozen-lockfile
    const dockerfile = readFileSync(path.join(KSH_ROOT, "deploy/Dockerfile.alpha"), "utf8")
    const installIdx = dockerfile.indexOf("bun install --frozen-lockfile")
    expect(installIdx).toBeGreaterThan(0)
    const preInstall = dockerfile.slice(0, installIdx)
    const discoveredPkgs: string[] = []
    for (const group of ["apps", "packages"]) {
      const groupDir = path.join(KSH_ROOT, group)
      for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(path.join(groupDir, entry.name, "package.json"))) {
          discoveredPkgs.push(`${group}/${entry.name}/package.json`)
        }
      }
    }
    expect(discoveredPkgs.length).toBeGreaterThanOrEqual(5)
    for (const pkgPath of discoveredPkgs) {
      expect(preInstall).toContain(pkgPath)
    }

    // 4) data/*.xlsx SHA-256 baseline invariance
    const baselines = await assertDataExcelBaseline()
    expect(baselines).toEqual(DATA_EXCEL_BASELINES)
  }, 60_000)
})
