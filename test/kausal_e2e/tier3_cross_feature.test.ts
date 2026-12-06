import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import {
  assertCleanWindowsZipLayout,
  assertDataExcelBaseline,
  createFakeUvScript,
  createIsolatedSandbox,
  DATA_EXCEL_BASELINES,
  findWindowsReleaseArtifacts,
  FROZEN_PROTOCOL_IDENTIFIERS,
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

function sha256TextOrBuf(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex")
}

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
              // Ignore non-JSON heartbeat/comment payloads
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
): Promise<{ url: string; contentType: string; disposition: string; body: string }> {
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
    const disp = res.headers.get("content-disposition") ?? ""
    const text = await res.text()
    attempts.push(`${url} -> ${res.status} (${ct})`)
    if (res.status === 200 && !ct.includes("text/html") && text.includes("随附参考脚本")) {
      return { url, contentType: ct, disposition: disp, body: text }
    }
  }
  throw new Error(`No static .do export endpoint returned HTTP 200 with disclaimer. Probed: ${attempts.join("; ")}`)
}

describe("Tier 3: Pairwise Cross-Feature Combinations (A+B, A+C, B+C, A+B+C)", () => {
  test("T3-1 (A + C): Kausal branding + Windows backslash path hygiene redaction", async () => {
    const wsId = "11111111-1111-4111-8111-111111111111"
    const winOutputs = `C:\\Users\\alice\\.kausal\\workspaces\\${wsId}\\outputs\\res.json`
    const winInputs = `C:\\Users\\alice\\.kausal\\workspaces\\${wsId}\\inputs\\did.xlsx`
    const winKausalRuntime = "C:\\Users\\alice\\.kausal\\runtime\\venv\\Scripts\\python.exe"
    const winLegacyRuntime = "C:\\Users\\alice\\.killstata-harness\\runtime\\venv\\Scripts\\python.exe"
    const winEngine = "D:\\Program Files\\Kausal\\killstata_harness\\engine\\run.py"
    const winUserCustom = "C:\\Users\\alice\\Documents\\my_private_notes.txt"

    const script = `
      import { tidyPaths } from "./apps/web/src/hygiene";
      const out = {
        outputs: tidyPaths(${JSON.stringify(winOutputs)}),
        inputs: tidyPaths(${JSON.stringify(winInputs)}),
        kausalRuntime: tidyPaths(${JSON.stringify(winKausalRuntime)}),
        legacyRuntime: tidyPaths(${JSON.stringify(winLegacyRuntime)}),
        engine: tidyPaths(${JSON.stringify(winEngine)}),
        custom: tidyPaths(${JSON.stringify(winUserCustom)}),
      };
      console.log(JSON.stringify(out));
    `
    const res = await runCmd(
      ["bun", "--no-env-file", "--no-install", "-e", script],
      { cwd: KSH_ROOT },
    )
    expect(res.exitCode).toBe(0)
    const redacted = JSON.parse(res.stdout.trim()) as Record<string, string>

    expect(redacted.outputs).toContain("输出目录")
    expect(redacted.outputs).toContain("res.json")
    expect(redacted.outputs).not.toContain(wsId)
    expect(redacted.outputs).not.toContain("C:\\Users\\alice")
    expect(redacted.outputs).not.toContain("KillStata")

    expect(redacted.inputs).toContain("输入目录")
    expect(redacted.inputs).toContain("did.xlsx")
    expect(redacted.inputs).not.toContain(wsId)

    expect(redacted.kausalRuntime).toContain("运行环境")
    expect(redacted.kausalRuntime).not.toContain("C:\\Users\\alice")
    expect(redacted.legacyRuntime).toContain("运行环境")
    expect(redacted.legacyRuntime).not.toContain("C:\\Users\\alice")

    expect(redacted.engine).toContain("计量引擎")
    expect(redacted.engine).not.toContain("D:\\Program Files\\Kausal")

    // Unknown user paths must not be corrupted
    expect(redacted.custom).toBe(winUserCustom)

    // Verify Gateway + built Web index branding alignment
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t3-1-brand-hygiene", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-t3-1-synthetic-key-123456",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      expect(gw.bannerPrefix).toBe("Kausal 已启动，请打开：")
      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.version).toBe("0.2.1")

      const homeRes = await gw.authedFetch("/")
      expect(homeRes.status).toBe(200)
      const html = await homeRes.text()
      expect(html).toContain("<title>Kausal</title>")
      expect(html).not.toContain("KillStata")

      const localImportSrc = readFileSync(
        path.join(KSH_ROOT, "apps/web/src/components/LocalImport.tsx"),
        "utf8",
      )
      expect(localImportSrc).not.toContain("重新启动 KillStata")
      expect(localImportSrc).toContain("Kausal")
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("T3-2 (B + B): Multi-file panel + missing-row did2s/free_ols oracle + CrossCheckBadge + static .do export", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createIsolatedSandbox("t3-2-oracle-do", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-t3-2-synthetic-key-123456",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const sseAbort = new AbortController()
    try {
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T3-2 多文件DID2S与缺失行" }),
      })
      expect(wsRes.status).toBe(201)
      const { id: wsId } = (await wsRes.json()) as { id: string }

      const sse = await openWorkspaceSse(gw.origin, gw.getSessionCookie()!, wsId, sseAbort.signal)
      await sse.waitFor((e) => e.type === "worker.status" && e.status === "ready")

      // Upload 2 CSV files: panel_main.csv (with 4 missing NaN rows) + panel_aux.csv (auxiliary cohort lookup)
      const panelRows = ["id,year,did,rel_time,x1,y"]
      let seed = 17
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0
        return (seed / 0x100000000) - 0.5
      }
      for (let i = 1; i <= 24; i++) {
        const g = i <= 8 ? 4 : i <= 16 ? 6 : 9999
        for (let t = 1; t <= 8; t++) {
          const rel = g === 9999 ? "-inf" : String(t - g)
          const did = g !== 9999 && t >= g ? 1 : 0
          const x1 = 0.4 * t + nextRand()
          const y = 1.0 + 0.15 * i + 0.4 * t + (did ? 1.8 : 0.0) + 0.5 * x1 + 0.2 * nextRand()
          // Inject deliberate missing rows on units 23 and 24 in years 7 & 8 (balanced panel after listwise drop)
          if ((i === 23 || i === 24) && (t === 7 || t === 8)) {
            panelRows.push(`${i},${t},${did},${rel},,${y.toFixed(6)}`)
          } else {
            panelRows.push(`${i},${t},${did},${rel},${x1.toFixed(6)},${y.toFixed(6)}`)
          }
        }
      }
      const auxRows = ["id,region"]
      for (let i = 1; i <= 24; i++) {
        auxRows.push(`${i},${i % 2 === 0 ? "East" : "West"}`)
      }

      const upMain = await gw.authedFetch(`/api/workspaces/${wsId}/files/inputs?name=panel_main.csv`, {
        method: "POST",
        body: panelRows.join("\n") + "\n",
      })
      expect(upMain.status).toBe(201)
      const upAux = await gw.authedFetch(`/api/workspaces/${wsId}/files/inputs?name=panel_aux.csv`, {
        method: "POST",
        body: auxRows.join("\n") + "\n",
      })
      expect(upAux.status).toBe(201)

      const thRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "free" }),
      })
      expect(thRes.status).toBe(201)
      const { id: threadId } = (await thRes.json()) as { id: string }

      // Mock LLM sequence:
      // 1) research_spec (staggered DID / did2s)
      // 2) exec_command writing & running run_did2s.py (uses panel_main.csv + panel_aux.csv, drops NAs, writes main_result.json + sample_flow.json + diagnostics)
      // 3) research_deliver
      // 4) final text response
      const pyScript = [
        "import json",
        "import numpy as np",
        "import pandas as pd",
        "import pyfixest as pf",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "raw = pd.read_csv('../inputs/panel_main.csv')",
        "aux = pd.read_csv('../inputs/panel_aux.csv')",
        "merged = raw.merge(aux, on='id', how='left')",
        "flow = SampleFlow(merged, 'panel_main.csv')",
        "clean = flow.keep(merged, merged['y'].notna() & merged['x1'].notna() & merged['did'].notna(), '剔除核心变量缺失行')",
        "clean.to_csv('prepared_panel.csv', index=False)",
        "m = pf.did2s(clean, yname='y', first_stage='~ x1 | id + year', second_stage='~ i(rel_time, ref=-1)', treatment='did', cluster='id')",
        "save_result(m, 'main_result.json', data=clean, cluster='id', label='交错DID两阶段')",
        "with open('main_result.json', 'r', encoding='utf-8') as fh:",
        "    doc = json.load(fh)",
        "doc['dependent'] = 'y'",
        "doc['dependentVar'] = 'y'",
        "doc['treatmentVar'] = 'did'",
        "doc['entityVar'] = 'id'",
        "doc['timeVar'] = 'year'",
        "doc['relativeTimeVar'] = 'rel_time'",
        "doc['clusterVar'] = 'id'",
        "doc['referencePeriod'] = -1",
        "doc['covariates'] = ['x1']",
        "with open('main_result.json', 'w', encoding='utf-8') as fh:",
        "    json.dump(doc, fh, ensure_ascii=False, indent=2)",
        "with open('pretrend.json', 'w', encoding='utf-8') as fh:",
        "    json.dump({'stat': 1.2, 'p': 0.55, 'df': 2, 'nobs': int(len(clean))}, fh)",
        "with open('robustness.json', 'w', encoding='utf-8') as fh:",
        "    json.dump({'estimator': 'did2s', 'nobs': int(len(clean)), 'att': float(m.coef().iloc[-1])}, fh)",
        "flow.save('sample_flow.json')",
      ].join("\n")

      const writeAndRunCmd = `cat << 'EOF' > run_did2s.py\n${pyScript}\nEOF\npython run_did2s.py`

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["rel_time"],
            controls: ["x1"],
            sample: "panel_main.csv 与 panel_aux.csv 合并并剔除缺失行（188 观测）",
            fixedEffects: ["id", "year"],
            clusterBy: ["id"],
            inference: "按个体 id 聚类标准误（DID2S）",
            identification: "Gardner (2022) 两阶段交错 DID",
          },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: { cmd: writeAndRunCmd, yield_time_ms: 30_000 },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "多文件交错DID交付",
            summary: "基于 panel_main.csv + panel_aux.csv 的两阶段 DID 估计",
            files: ["main_result.json", "sample_flow.json", "pretrend.json", "robustness.json"],
            mainResult: "main_result.json",
            entrypoint: "run_did2s.py",
            method: {
              kind: "staggered_did",
              implementation: "library",
              library: "pyfixest.did2s",
              diagnostics: [
                { name: "pretrend", file: "pretrend.json" },
                { name: "heterogeneity_robust_estimator", file: "robustness.json" },
              ],
            },
          },
        },
        { type: "text", text: "交错 DID 复现交付已完成。" },
      )

      const turnStartIdx = sse.events.length
      const turnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${threadId}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "请合并两表并按 Gardner did2s 估计后正式交付" }),
      })
      expect(turnRes.status).toBe(202)
      const { turnId } = (await turnRes.json()) as { turnId: string }

      // Confirm MainSpec interaction
      const reqEv = await sse.waitFor(
        (e) => e.type === "interaction.requested" && e.interaction?.threadId === threadId,
        turnStartIdx,
      )
      const ansRes = await gw.authedFetch(`/api/workspaces/${wsId}/interactions/${reqEv.interaction.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "answers",
          answers: { spec: ["确认，按此规格执行"] },
        }),
      })
      expect(ansRes.status).toBe(200)

      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, turnStartIdx, 120_000)

      const stateRes = await gw.authedFetch(`/api/workspaces/${wsId}/state?threadId=${threadId}`)
      expect(stateRes.status).toBe(200)
      const stateJson = (await stateRes.json()) as { deliveries: any[] }
      expect(stateJson.deliveries.length).toBeGreaterThanOrEqual(1)
      const delivery = stateJson.deliveries[0]

      // 1) Multi-file + missing-row did2s script reproduction + auto oracle verification
      expect(delivery.provenance).toBe("script_reproduced")
      expect(delivery.reproduction?.status).toBe("reproduced")
      expect(delivery.verification).toBe("verified")
      expect(delivery.verificationSummary?.oracleId).toBe("builtin-did2s-v1")
      expect(delivery.verificationSummary?.status).toBe("matched")
      expect(typeof delivery.verificationSummary?.checkedAt).toBe("number")

      // 2) CrossCheckBadge UI component inspects oracleId & checkedAt
      const itemsSrc = readFileSync(
        path.join(KSH_ROOT, "apps/web/src/components/Items.tsx"),
        "utf8",
      )
      expect(itemsSrc).toContain("CrossCheckBadge")
      expect(itemsSrc).toContain("oracleId")
      expect(itemsSrc).toContain("checkedAt")

      // 3) Static Stata .do export with mandatory unexecuted disclaimer
      const doExport = await probeStaticDoExport(gw.authedFetch, wsId, delivery.id, threadId)
      expect(doExport.body).toContain("随附参考脚本，未在 Stata 中运行")
      expect(doExport.body).toMatch(/\b(?:did2s|reghdfe|xtreg|reg(?:ress)?)\b/)
      expect(doExport.body).toMatch(/\bimport\s+(?:excel|delimited)\b|\buse\b/i)
      expect(doExport.body).toContain("y")
      expect(doExport.body).toMatch(/rel_time|did2s/)
    } finally {
      sseAbort.abort()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("T3-3 (A + B + C): Keyless Ollama preset + legacy KILLSTATA_DATA_DIR fallback + Windows-safe credentials.json permissions", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "qwen2.5:7b", name: "Qwen 2.5 7B", context_window: 32768 }],
    })
    // Configure sandbox with ONLY KILLSTATA_DATA_DIR (KAUSAL_DATA_DIR explicitly unset)
    const sandbox = createIsolatedSandbox("t3-3-ollama-legacy-winperm", {
      dataDirMode: "killstata_only",
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
      },
    })
    expect(sandbox.env.KAUSAL_DATA_DIR).toBeUndefined()
    expect(sandbox.env.KILLSTATA_DATA_DIR).toBe(sandbox.dataDir)

    // Pre-seed legacy credentials.json with valid 0o600 on POSIX host
    const credPath = path.join(sandbox.dataDir, "credentials.json")
    writeFileSync(credPath, JSON.stringify({ deepseek: "sk-legacy-deepseek-key-123456" }), { mode: 0o600 })

    // Verify Windows file-safety permission contract (0o666 allowed on win32, rejected on darwin/linux; symlinks always rejected)
    const fileSafetyCheck = await runCmd(
      [
        "bun",
        "--no-env-file",
        "--no-install",
        "-e",
        `
          import { isSecureFileStat } from "./apps/gateway/src/lib/file-safety";
          const winRegular0666 = {
            isFile: () => true,
            isSymbolicLink: () => false,
            nlink: 1n,
            mode: 0o100666n,
            size: 64n,
          };
          const winSymlink = {
            isFile: () => false,
            isSymbolicLink: () => true,
            nlink: 1n,
            mode: 0o120777n,
            size: 16n,
          };
          const winOk = isSecureFileStat(winRegular0666 as any, 0o600, { platform: "win32" });
          const posixOk = isSecureFileStat(winRegular0666 as any, 0o600, { platform: "darwin" });
          const linkOk = isSecureFileStat(winSymlink as any, 0o600, { platform: "win32" });
          console.log(JSON.stringify({ winOk, posixOk, linkOk }));
        `,
      ],
      { cwd: KSH_ROOT },
    )
    expect(fileSafetyCheck.exitCode).toBe(0)
    const permResult = JSON.parse(fileSafetyCheck.stdout.trim())
    expect(permResult.winOk).toBe(true)
    expect(permResult.posixOk).toBe(false)
    expect(permResult.linkOk).toBe(false)

    const gw = await startOpaqueGateway(sandbox)
    try {
      // 1) Verify legacy KILLSTATA_DATA_DIR credentials resolved cleanly
      const initialSettingsRes = await gw.authedFetch("/api/settings")
      expect(initialSettingsRes.status).toBe(200)
      const initialSettings = (await initialSettingsRes.json()) as {
        providers: Array<{ id: string; configured: boolean; requiresApiKey?: boolean; regions?: Array<{ baseURL: string }> }>
      }
      const deepseek = initialSettings.providers.find((p) => p.id === "deepseek")
      expect(deepseek?.configured).toBe(true)

      // 2) Verify built-in Ollama keyless preset exists (do not assert uncontracted requiresApiKey field strictly)
      const ollama = initialSettings.providers.find((p) => p.id === "ollama")
      expect(ollama).toBeDefined()
      expect(ollama?.requiresApiKey).not.toBe(true)
      expect(ollama?.regions?.[0]?.baseURL).toBe("http://127.0.0.1:11434/v1")

      // 3) Test connection & save Ollama WITHOUT any API key
      const testRes = await gw.authedFetch("/api/settings/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "ollama", baseURL: mock.baseUrlV1 }),
      })
      expect(testRes.status).toBe(200)
      const testJson = (await testRes.json()) as { ok: boolean; models?: Array<{ id: string }> }
      expect(testJson.ok).toBe(true)
      expect(testJson.models?.some((m) => m.id === "qwen2.5:7b")).toBe(true)

      const saveRes = await gw.authedFetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "ollama", model: "qwen2.5:7b", baseURL: mock.baseUrlV1 }),
      })
      expect(saveRes.status).toBe(200)

      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.model).toBe("qwen2.5:7b")
      expect(health.data?.modelConfigured).toBe(true)

      // 4) Execute a real turn with keyless Ollama (verifying /turns does not reject missing key)
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T3-3 Ollama 无密钥回合" }),
      })
      expect(wsRes.status).toBe(201)
      const { id: wsId } = (await wsRes.json()) as { id: string }

      const sseAbort = new AbortController()
      try {
        const sse = await openWorkspaceSse(gw.origin, gw.getSessionCookie()!, wsId, sseAbort.signal)
        await sse.waitFor((e) => e.type === "worker.status" && e.status === "ready")

        const thRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ profile: "free" }),
        })
        expect(thRes.status).toBe(201)
        const { id: threadId } = (await thRes.json()) as { id: string }

        mock.clearRequests()
        mock.enqueue({ type: "text", text: "Ollama 无密钥回合可用。" })
        const fromIdx = sse.events.length
        const turnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${threadId}/turns`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "确认 Ollama 免密钥可用" }),
        })
        expect(turnRes.status).toBe(202)
        const { turnId } = (await turnRes.json()) as { turnId: string }
        await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, fromIdx, 60_000)
        expect(mock.requests.some((r) => r.method === "POST" && r.path === "/v1/chat/completions")).toBe(true)
      } finally {
        sseAbort.abort()
      }
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("T3-4 (A + B + C): prune_cache.py cache hygiene + Windows release bundle integrity & zero-leak", async () => {
    // Part 1: Exercise prune_cache.py on an isolated synthetic repo root
    const sandbox = createIsolatedSandbox("t3-4-cache-winrel")
    try {
      const fakeRepo = path.join(sandbox.root, "repo")
      const fakeHarness = path.join(fakeRepo, "killstata_harness")
      const fakeCache = path.join(fakeHarness, ".cache")
      const fakeEngineCache = path.join(fakeHarness, "engine/.cache")
      mkdirSync(fakeCache, { recursive: true })
      mkdirSync(fakeEngineCache, { recursive: true })

      // Populate whitelisted item, win-staging, symlink-protected item, empty parent, and heavy disposable item
      mkdirSync(path.join(fakeCache, "releases/Kausal-win-x64"), { recursive: true })
      writeFileSync(path.join(fakeCache, "releases/keep.txt"), "keep", "utf8")
      writeFileSync(path.join(fakeCache, "releases/Kausal-win-x64/Kausal-win-x64.zip"), "win-zip", "utf8")
      mkdirSync(path.join(fakeCache, "win-staging/wheelhouse"), { recursive: true })
      writeFileSync(path.join(fakeCache, "win-staging/wheelhouse/pkg.whl"), "wheel-bytes", "utf8")
      mkdirSync(path.join(fakeCache, "linked_target"), { recursive: true })
      writeFileSync(path.join(fakeCache, "linked_target/asset.bin"), "asset", "utf8")
      mkdirSync(path.join(fakeHarness, "docs"), { recursive: true })
      symlinkSync(path.join(fakeCache, "linked_target"), path.join(fakeHarness, "docs/linked"))
      mkdirSync(path.join(fakeCache, "s09-branch-source-20261115/stale-child"), { recursive: true })
      writeFileSync(path.join(fakeCache, "s09-branch-source-20261115/stale-child/junk.dat"), "junk", "utf8")
      const heavyDir = path.join(fakeCache, "release-layout-temp-1234")
      mkdirSync(heavyDir, { recursive: true })
      const roJunk = path.join(heavyDir, "ro.bin")
      writeFileSync(roJunk, "x".repeat(2048), "utf8")
      chmodSync(roJunk, 0o444)

      const pruneScript = path.join(REPO_ROOT, ".agents/skills/cache-hygiene/scripts/prune_cache.py")
      const pruneApply = await runCmd(
        ["python3", pruneScript, "--apply", "--root", fakeRepo, "--skip-proc-check"],
        { cwd: REPO_ROOT },
      )
      expect(pruneApply.exitCode).toBe(0)
      const pruneOut = JSON.parse(pruneApply.stdout)
      expect(pruneOut.mode).toBe("apply")
      expect(pruneOut.result?.errors).toEqual([])
      expect(existsSync(heavyDir)).toBe(false)
      expect(existsSync(path.join(fakeCache, "releases/keep.txt"))).toBe(true)
      expect(existsSync(path.join(fakeCache, "releases/Kausal-win-x64/Kausal-win-x64.zip"))).toBe(true)
      expect(existsSync(path.join(fakeCache, "win-staging/wheelhouse/pkg.whl"))).toBe(true)
      expect(existsSync(path.join(fakeCache, "linked_target/asset.bin"))).toBe(true)
      expect(existsSync(path.join(fakeCache, "s09-branch-source-20261115"))).toBe(true)
      expect(readdirSync(path.join(fakeCache, "s09-branch-source-20261115"))).toEqual([])

      // Part 2: Inspect Windows release artifacts (Kausal.exe + Kausal-win-x64.zip + release-manifest.json)
      const artifacts = findWindowsReleaseArtifacts()
      expect(artifacts.exePath).not.toBeNull()
      expect(artifacts.zipPath).not.toBeNull()
      expect(artifacts.sha256SumsPath).not.toBeNull()

      // Audit ZIP central directory BEFORE extraction (catches symlinks, .., \, root/nested .env/token.md/data/*.xlsx)
      const zipEntries = await inspectZipEntries(artifacts.zipPath!)
      expect(zipEntries.length).toBeGreaterThan(10)
      await assertCleanWindowsZipLayout(artifacts.zipPath!)

      const unpackDir = path.join(sandbox.root, "unpacked_win")
      mkdirSync(unpackDir, { recursive: true })
      const unzipRes = await runCmd(
        ["unzip", "-q", artifacts.zipPath!, "-d", unpackDir],
        { cwd: sandbox.root, timeoutMs: 120_000 },
      )
      expect(unzipRes.exitCode, unzipRes.stderr).toBe(0)

      // Full non-whitelist directory secret/forbidden-asset leak scan + binary EXE UTF-8/UTF-16LE scan
      expect(scanDirectoryForSecretLeaks(unpackDir)).toEqual([])
      expect(scanBufferForSecrets(readFileSync(artifacts.exePath!))).toEqual([])

      // No disposable .cache test dirs or forbidden files in unpacked release
      const cacheDirInRelease = path.join(unpackDir, ".cache")
      if (existsSync(cacheDirInRelease)) {
        const entries = readdirSync(cacheDirInRelease)
        expect(entries).toEqual(["npm-codex"])
      }

      // Check manifest & web dist for zero dev residue ("开发预览", "0.0.0-local")
      const manifestPath = path.join(unpackDir, "release-manifest.json")
      expect(existsSync(manifestPath)).toBe(true)
      const manifestRaw = readFileSync(manifestPath, "utf8")
      const manifest = JSON.parse(manifestRaw)
      expect(manifest.schema).toBe("killstata_release")
      expect(manifest.platform).toBe("win32")
      expect(manifest.arch).toBe("x64")
      expect(manifestRaw).not.toContain("开发预览")
      expect(manifestRaw).not.toContain("0.0.0-local")

      const distHtml = readFileSync(path.join(unpackDir, "apps/web/dist/index.html"), "utf8")
      expect(distHtml).toContain("<title>Kausal</title>")
      expect(distHtml).not.toContain("开发预览")

      // Verify release integrity via release-manifest.ts verifyRelease()
      const verifyRes = await runCmd(
        [
          "bun",
          "--no-env-file",
          "--no-install",
          "-e",
          `import { verifyRelease } from "./scripts/release-manifest"; const m = await verifyRelease(${JSON.stringify(unpackDir)}); console.log(JSON.stringify({ platform: m.platform, arch: m.arch, count: m.files.length }));`,
        ],
        { cwd: KSH_ROOT },
      )
      expect(verifyRes.exitCode).toBe(0)
      const verified = JSON.parse(verifyRes.stdout.trim())
      expect(verified.platform).toBe("win32")
      expect(verified.arch).toBe("x64")
      expect(verified.count).toBeGreaterThan(10)

      // Strict SHA256SUMS.txt verification (never skips missing files)
      const exeSha = await sha256File(artifacts.exePath!)
      const zipSha = await sha256File(artifacts.zipPath!)
      const verifiedSums = await verifySha256SumsStrict(
        artifacts.sha256SumsPath!,
        artifacts.releaseDir!,
        [path.basename(artifacts.exePath!), path.basename(artifacts.zipPath!)],
      )
      expect(verifiedSums[path.basename(artifacts.exePath!)]).toBe(exeSha)
      expect(verifiedSums[path.basename(artifacts.zipPath!)]).toBe(zipSha)
    } finally {
      await sandbox.cleanup()
    }
  }, 150_000)

  test("T3-5 (A + C): Launcher CLI (--help, --version, KAUSAL_DATA_DIR) + Gateway banner + token redaction + manifest version consistency", async () => {
    const sandbox = createIsolatedSandbox("t3-5-launcher-gateway", { dataDirMode: "none" })
    try {
      const cliEntry = existsSync(path.join(KSH_ROOT, "packages/launcher/dist/cli.mjs"))
        ? path.join(KSH_ROOT, "packages/launcher/dist/cli.mjs")
        : path.join(KSH_ROOT, "packages/launcher/src/cli.ts")
      const runner = cliEntry.endsWith(".mjs") ? "node" : "bun"
      const runnerArgs = cliEntry.endsWith(".mjs") ? [cliEntry] : ["--no-env-file", "--no-install", cliEntry]

      const helpOut = await runCmd([runner, ...runnerArgs, "--help"], {
        cwd: KSH_ROOT,
        env: sandbox.env,
      })
      expect(helpOut.exitCode).toBe(0)
      expect(helpOut.stdout).toContain("Kausal")
      expect(helpOut.stdout).not.toContain("开发预览")
      expect(helpOut.stdout).not.toContain("此本地包未发布")
      expect(helpOut.stdout).not.toContain("KillStata")

      const verOut = await runCmd([runner, ...runnerArgs, "--version"], {
        cwd: KSH_ROOT,
        env: sandbox.env,
      })
      expect(verOut.exitCode).toBe(0)
      expect(verOut.stdout.trim()).toBe("0.2.1")
      expect(verOut.stdout).not.toContain("0.0.0-local")

      // KAUSAL_DATA_DIR must override KILLSTATA_DATA_DIR when both are set
      const kausalDir = path.join(sandbox.root, "kausal_primary")
      const legacyDir = path.join(sandbox.root, "killstata_legacy")
      mkdirSync(kausalDir, { recursive: true })
      mkdirSync(legacyDir, { recursive: true })

      const gw = await startOpaqueGateway(sandbox, {
        KAUSAL_DATA_DIR: kausalDir,
        KILLSTATA_DATA_DIR: legacyDir,
      })
      try {
        expect(gw.bannerPrefix).toBe("Kausal 已启动，请打开：")
        const health = await gw.getHealth()
        expect(health.status).toBe(200)
        expect(health.data?.version).toBe("0.2.1")

        const createWs = await gw.authedFetch("/api/workspaces", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "KAUSAL_DATA_DIR 优先级测试" }),
        })
        expect(createWs.status).toBe(201)
        const { id: wsId } = (await createWs.json()) as { id: string }

        expect(existsSync(path.join(kausalDir, "workspaces", wsId))).toBe(true)
        expect(existsSync(path.join(legacyDir, "workspaces", wsId))).toBe(false)

        // Launch token must never leak to stderr
        const tokenParam = new URL(gw.launchUrl).searchParams.get("token")!
        expect(tokenParam.length).toBeGreaterThan(8)
        expect(gw.stderr()).not.toContain(tokenParam)
        expect(scanBufferOrTextForSecrets(gw.stdout())).toEqual([])
        expect(scanBufferOrTextForSecrets(gw.stderr())).toEqual([])
      } finally {
        await gw.stop()
      }

      // Launcher start.ts relay must handle Kausal banner & redact tokens
      const startSrc = readFileSync(
        path.join(KSH_ROOT, "packages/launcher/src/start.ts"),
        "utf8",
      )
      expect(startSrc).toContain("Kausal 已启动，请打开：")
    } finally {
      await sandbox.cleanup()
    }
  }, 60_000)

  test("T3-6 (A + B): Office 9-format research_report (Kausal DOCX/XLSX metadata) + static .do export + isolated did.xlsx copy", async () => {
    const sandbox = createIsolatedSandbox("t3-6-office-do", { copyDataFiles: true })
    const mock = startMockLlmServer()
    const gw = await startOpaqueGateway(sandbox, {
      UPSTREAM_BASE_URL: mock.baseUrlV1,
      DEEPSEEK_API_KEY: "sk-t3-6-synthetic-key-123456",
    })
    try {
      // 1) Directly verify DOCX & XLSX author/creator metadata from regtable_office.py
      const outDir = path.join(sandbox.root, "office_check")
      mkdirSync(outDir, { recursive: true })
      const sampleRes = {
        schema_version: 2,
        library: "pyfixest",
        model_class: "Feols",
        spec: "y ~ did + x1 | id + year",
        dependent: "y",
        nobs: 100,
        coefficients: { names: ["did", "x1"], estimate: [1.5, 0.3], std_error: [0.2, 0.1], t: [7.5, 3.0], p: [0.0001, 0.003] },
        vcov: { type: "CRV1" },
        clusters: { variables: ["id"], counts: { id: 20 } },
        fixed_effects: ["id", "year"],
      }
      const resBytes = Buffer.from(JSON.stringify(sampleRes) + "\n", "utf8")
      const resSha = sha256TextOrBuf(resBytes)
      const tablePayload = {
        schema: "killstata_regression_table",
        version: 1,
        options: { precision: 3, uncertainty: "se", stars: true },
        models: [{ id: "m0", label: "Baseline", role: "main", content_sha256: resSha }],
        rows: [
          {
            label: "did",
            cells: [
              {
                state: "known",
                value: 1.5,
                display: "1.500***",
                sources: [{ result_id: "m0", content_sha256: resSha, pointer: "/coefficients/estimate/0" }],
              },
            ],
          },
        ],
        notes: ["Sample table"],
      }
      const tableJsonPath = path.join(outDir, "table.json")
      writeFileSync(tableJsonPath, JSON.stringify(tablePayload))

      const pyOffice = await runCmd(
        [
          PYTHON_BIN,
          "-c",
          `
import json, zipfile, pathlib
from killstata_econometrics_engine.regtable_office import render_regression_table_office
table = json.loads(pathlib.Path(${JSON.stringify(tableJsonPath)}).read_text())
out = pathlib.Path(${JSON.stringify(outDir)})
for fmt in ("docx", "xlsx"):
    raw = render_regression_table_office(table, fmt)
    p = out / f"table.{fmt}"
    p.write_bytes(raw)
    with zipfile.ZipFile(p) as zf:
        core = zf.read("docProps/core.xml").decode("utf-8")
        print(fmt, core)
`,
        ],
        {
          cwd: KSH_ROOT,
          env: {
            ...sandbox.env,
            PYTHONPATH: path.join(KSH_ROOT, "engine/src"),
          },
        },
      )
      expect(pyOffice.exitCode).toBe(0)
      expect(pyOffice.stdout).toContain("Kausal")
      expect(pyOffice.stdout).not.toContain("KillStata")

      // 2) Import isolated copy of data/did.xlsx, confirm read-spec & MainSpec, and verify static .do export
      const copiedDid = path.join(sandbox.copiedDataDir!, "did.xlsx")
      expect(await sha256File(copiedDid)).toBe(DATA_EXCEL_BASELINES["data/did.xlsx"])

      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T3-6 Office 与 .do" }),
      })
      expect(wsRes.status).toBe(201)
      const { id: wsId } = (await wsRes.json()) as { id: string }

      // Open workspace SSE and await worker.status=ready BEFORE /import & /files (which trigger w.ensure())
      const sseAbort = new AbortController()
      const sse = await openWorkspaceSse(gw.origin, gw.getSessionCookie()!, wsId, sseAbort.signal)
      try {
        await sse.waitFor((e) => e.type === "worker.status" && e.status === "ready")

        const importRes = await gw.authedFetch(`/api/workspaces/${wsId}/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ paths: [copiedDid] }),
        })
        expect(importRes.status).toBe(200)
        const importJson = (await importRes.json()) as { imported: Array<{ path: string }>; failed: unknown[] }
        expect(importJson.failed).toEqual([])
        expect(importJson.imported.some((f) => f.path === "did.xlsx")).toBe(true)

        // Poll until Excel profiling completes
        let ready = false
        const profDeadline = Date.now() + 60_000
        while (Date.now() < profDeadline) {
          const fRes = await gw.authedFetch(`/api/workspaces/${wsId}/files`)
          const fJson = (await fRes.json()) as { inputs: Array<{ path: string; read?: { status: string } }> }
          const entry = fJson.inputs.find((f) => f.path === "did.xlsx")
          if (entry?.read?.status === "needs_confirmation") {
            ready = true
            break
          }
          if (entry?.read?.status === "failed") {
            throw new Error(`did.xlsx profiling failed: ${JSON.stringify(entry.read)}`)
          }
          await Bun.sleep(150)
        }
        expect(ready).toBe(true)

        const specPut = await gw.authedFetch(`/api/workspaces/${wsId}/files/inputs/did.xlsx/read-spec`, {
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
        expect(specPut.status).toBe(200)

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
          "df = read_table('../inputs/did.xlsx')",
          "cols = ['高质量发展指数', 'did', '人口规模', '省份', 'year']",
          "flow = SampleFlow(df, 'did.xlsx')",
          "clean = flow.keep(df, df[cols].notna().all(axis=1), '保留关键变量非缺失')",
          "m = pf.feols('高质量发展指数 ~ did + 人口规模 | 省份 + year', data=clean, vcov={'CRV1': '省份'})",
          "save_result(m, 'main_result.json', data=clean, cluster='省份', label='基准TWFE')",
          "flow.save('sample_flow.json')",
        ].join("\n")

        mock.enqueue(
          {
            type: "tool_call",
            name: "research_spec",
            arguments: {
              dependent: "高质量发展指数",
              explanatory: ["did"],
              controls: ["人口规模"],
              sample: "did.xlsx 有效非缺失样本",
              fixedEffects: ["省份", "year"],
              clusterBy: ["省份"],
              inference: "省份聚类稳健标准误",
              identification: "双向固定效应 DID",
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
              title: "did.xlsx 实证交付",
              summary: "双向固定效应估计与静态 .do 伴随导出",
              files: ["main_result.json", "sample_flow.json"],
              mainResult: "main_result.json",
              entrypoint: "analysis.py",
              method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
            },
          },
          { type: "text", text: "交付完成。" },
        )

        const fromIdx = sse.events.length
        const turnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${threadId}/turns`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "跑双向固定效应并交付" }),
        })
        expect(turnRes.status).toBe(202)
        const { turnId } = (await turnRes.json()) as { turnId: string }

        const reqEv = await sse.waitFor(
          (e) => e.type === "interaction.requested" && e.interaction?.threadId === threadId,
          fromIdx,
        )
        const replyRes = await gw.authedFetch(`/api/workspaces/${wsId}/interactions/${reqEv.interaction.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "answers", answers: { spec: ["确认，按此规格执行"] } }),
        })
        expect(replyRes.status).toBe(200)
        await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, fromIdx, 120_000)

        const stRes = await gw.authedFetch(`/api/workspaces/${wsId}/state?threadId=${threadId}`)
        const stJson = (await stRes.json()) as { deliveries: any[] }
        const delivery = stJson.deliveries[0]
        expect(delivery?.provenance).toBe("script_reproduced")

        // Generate 9-format report & inspect DOCX/XLSX core.xml
        const repRes = await gw.authedFetch(`/api/workspaces/${wsId}/deliveries/${delivery.id}/reports`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "did.xlsx 实证回归表",
            interpretation: "基准双向固定效应估计",
            limitations: "仅作测试",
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
          const buf = Buffer.from(await dl.arrayBuffer())
          const tmpOffice = path.join(outDir, `report_${officeFile}`)
          writeFileSync(tmpOffice, buf)
          const coreXmlRes = await runCmd(
            [
              PYTHON_BIN,
              "-c",
              `import zipfile; print(zipfile.ZipFile(${JSON.stringify(tmpOffice)}).read("docProps/core.xml").decode("utf-8"))`,
            ],
            { cwd: sandbox.root },
          )
          expect(coreXmlRes.exitCode).toBe(0)
          expect(coreXmlRes.stdout).toContain("Kausal")
          expect(coreXmlRes.stdout).not.toContain("KillStata")
        }

        // Export static .do script
        const doRes = await probeStaticDoExport(gw.authedFetch, wsId, delivery.id, threadId)
        expect(doRes.body).toContain("随附参考脚本，未在 Stata 中运行")
        expect(doRes.body).toMatch(/\b(?:reghdfe|xtreg|reg(?:ress)?)\b/)
        expect(doRes.body).toMatch(/\bimport\s+(?:excel|delimited)\b|\buse\b/i)
        expect(doRes.body).toContain("高质量发展指数")
        expect(doRes.body).toContain("did")

        // Verify frozen protocol identifier in report schema remains untouched
        expect(FROZEN_PROTOCOL_IDENTIFIERS.pythonPackage).toBe("killstata_econometrics_engine")
      } finally {
        sseAbort.abort()
      }
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)

  test("T3-7 (A + B): Playwright Chromium renders approve_packages card, user approves, and pydeps.json records PyPI fallback source", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const uvSandbox = createIsolatedSandbox("t3-7-uv-bin")
    const fakeUv = createFakeUvScript(uvSandbox.root, {
      freezePins: ["numpy==2.5.3", "pandas==3.0.5", "killstata-econometrics-engine==0.1.0"],
      failMirrors: ["https://pypi.tuna.tsinghua.edu.cn/simple"],
      compilePins: ["stat-addon==0.9.0"],
    })
    const sandbox = createIsolatedSandbox("t3-7-browser-pkg", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-t3-7-synthetic-key-123456",
        KAUSAL_UV_BIN: fakeUv.uvBin,
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      await gw.authenticate()
      await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T3-7 项目" }),
      })
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const { page } = session

      const startBtn = page.getByRole("button", { name: "使用自己的模型开始", exact: true })
      if (await startBtn.isVisible().catch(() => false)) {
        await startBtn.click()
        await page.waitForSelector("text=今天研究什么")
      }

      const csvPath = path.join(sandbox.tmpDir, "pkg_panel.csv")
      writeFileSync(csvPath, "id,x,y\n1,1,2\n2,2,4\n3,3,6\n", "utf8")
      await page.setInputFiles("input[type=file]", csvPath)
      await page.getByText("pkg_panel.csv").first().waitFor({ timeout: 15_000 })

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "install", packages: ["stat_addon==0.9.0"] },
        },
        { type: "text", text: "stat_addon 安装完成。" },
      )

      const promptBox = page.getByLabel("研究问题")
      await promptBox.fill("安装 stat_addon")
      await page.locator('button[aria-label="发送"]:not([disabled])').waitFor({ state: "visible", timeout: 15_000 })
      await page.keyboard.press("Enter")

      // Browser renders the approve_packages card cleanly
      await page.getByText("安装 Python 扩展包").waitFor({ timeout: 60_000 })
      expect(await page.getByLabel("Python 扩展包安装申请").isVisible()).toBe(true)
      const bodyAtCard = await page.locator("body").innerText()
      expect(bodyAtCard).toContain("目标包")
      expect(bodyAtCard).toContain("stat_addon==0.9.0")
      expect(bodyAtCard).toContain("批准安装")
      expect(bodyAtCard).toContain("拒绝安装")

      const submitBtn = page.getByRole("button", { name: "提交回答" })
      expect(await submitBtn.isDisabled()).toBe(true)

      await page.getByText("批准安装", { exact: true }).first().click()
      expect(await submitBtn.isDisabled()).toBe(false)
      await submitBtn.click()

      await page.locator("[role=log]").getByText("stat_addon 安装完成。").waitFor({ timeout: 60_000 })

      // Verify fake uv used TUNA -> PyPI fallback and pydeps.json was written with 0o600
      const uvCalls = fakeUv.readCalls()
      expect(uvCalls.map((c) => c.args.slice(0, 2))).toEqual([
        ["pip", "freeze"],
        ["pip", "compile"],
        ["pip", "compile"],
        ["pip", "install"],
      ])

      const workspacesRoot = path.join(sandbox.dataDir, "workspaces")
      const wsIds = readdirSync(workspacesRoot)
      expect(wsIds.length).toBeGreaterThanOrEqual(1)
      const wsDir = wsIds
        .map((id) => path.join(workspacesRoot, id))
        .find((dir) => existsSync(path.join(dir, "pydeps.json")))
      expect(wsDir).toBeDefined()

      const pydepsJsonPath = path.join(wsDir!, "pydeps.json")
      expect(lstatSync(pydepsJsonPath).mode & 0o777).toBe(0o600)
      const manifest = JSON.parse(readFileSync(pydepsJsonPath, "utf8")) as {
        indexUrl: string
        packages: Record<string, { version: string; source: string; requestedSpec: string }>
      }
      expect(manifest.indexUrl).toBe("https://pypi.org/simple")
      expect(manifest.packages["stat-addon"]).toMatchObject({
        version: "0.9.0",
        requestedSpec: "stat_addon==0.9.0",
        source: "https://pypi.org/simple",
      })
      expect(existsSync(path.join(wsDir!, "pydeps/stat_addon/__init__.py"))).toBe(true)

      expect(session.consoleErrors).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      await uvSandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})
