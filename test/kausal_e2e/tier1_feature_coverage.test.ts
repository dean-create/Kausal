import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import {
  assertCleanWindowsZipLayout,
  assertDataExcelBaseline,
  createFakeUvScript,
  createIsolatedSandbox,
  findWindowsReleaseArtifacts,
  KSH_ROOT,
  launchAuthedBrowser,
  openWorkspaceSse,
  PYTHON_BIN,
  REPO_ROOT,
  runCmd,
  scanBufferForSecrets,
  scanBufferOrTextForSecrets,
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

function sha256Hex(raw: string | Uint8Array): string {
  return createHash("sha256").update(raw).digest("hex")
}

function makeUuid(): string {
  return randomUUID().toLowerCase()
}

function safeReadUtf8(filePath: string): string {
  expect(existsSync(filePath), `Expected file to exist: ${filePath}`).toBe(true)
  return readFileSync(filePath, "utf8")
}

function writeReadOnlyFile(filePath: string, data: string | Uint8Array): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  if (existsSync(filePath)) {
    chmodSync(filePath, 0o644)
  }
  writeFileSync(filePath, data)
  chmodSync(filePath, 0o444)
}

function seedVerifiedDelivery(
  dataDir: string,
  wsId: string,
  threadId: string,
  opts: {
    deliveryId?: string
    verification?: "verified" | "unverified"
    oracleId?: string
    checkedAt?: number
  } = {},
): string {
  const deliveryId = opts.deliveryId ?? makeUuid()
  const deliveriesDir = path.join(dataDir, "workspaces", wsId, "deliveries")
  const snapDir = path.join(deliveriesDir, deliveryId)
  const filesDir = path.join(snapDir, "files")
  mkdirSync(filesDir, { recursive: true })

  const resultJson = JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    library_version: "0.15.0",
    model_class: "OLS",
    spec: "y ~ treat",
    dependent: "y",
    label: "主回归",
    coefficients: {
      names: ["treat"],
      estimate: [1.5],
      std_error: [0.25],
      t: [6.0],
      p: [0.0001],
    },
    nobs: 100,
    df: { resid: 98, model: 1 },
    fixed_effects: [],
    clusters: { variables: [], counts: {}, note: "非聚类标准误" },
    sample: { nobs: 100, used_rows: 100, mask: null, mask_note: null, index: null },
  })
  const entryPy = "print('ok')\n"
  const flowJson = JSON.stringify({
    schema: "sample_flow",
    version: 1,
    name: "panel.csv",
    startRows: 100,
    finalRows: 100,
    steps: [],
  })
  writeFileSync(path.join(filesDir, "main_result.json"), resultJson)
  writeFileSync(path.join(filesDir, "analysis.py"), entryPy)
  writeFileSync(path.join(filesDir, "sample_flow.json"), flowJson)

  const verification = opts.verification ?? "verified"
  const delivery = {
    id: deliveryId,
    threadId,
    title: "基准回归交付",
    summary: "双向固定效应估计结果",
    createdAt: 1700000000000,
    files: [
      {
        path: "main_result.json",
        size: Buffer.byteLength(resultJson),
        sha256: sha256Hex(resultJson),
        role: "result",
      },
      {
        path: "sample_flow.json",
        size: Buffer.byteLength(flowJson),
        sha256: sha256Hex(flowJson),
        role: "result",
      },
      {
        path: "analysis.py",
        size: Buffer.byteLength(entryPy),
        sha256: sha256Hex(entryPy),
        role: "code",
      },
    ],
    verification,
    ...(verification === "verified"
      ? {
          verificationSummary: {
            oracleId: opts.oracleId ?? "builtin-free-ols-v1",
            status: "matched",
            checkedAt: opts.checkedAt ?? 1700000123456,
            note: "纯 NumPy/SciPy 独立复算一致",
          },
        }
      : {}),
    provenance: "script_reproduced",
    entrypoint: "analysis.py",
    reproduction: {
      status: "reproduced",
      reason: "干净目录重跑所有文件字节一致。",
      entrypoint: "analysis.py",
      exitCode: 0,
      durationMs: 120,
      files: [
        { path: "main_result.json", result: "match" },
        { path: "sample_flow.json", result: "match" },
      ],
      note: "仅说明程序可重跑一致，不说明研究结论成立。",
    },
    ledger: {
      estimation: true,
      mainResult: "main_result.json",
      decisions: [],
      checks: [],
    },
    inputs: [{ path: "panel.csv", size: 100, sha256: "a".repeat(64) }],
    environment: {},
  }
  const serialized = JSON.stringify(delivery, null, 2)
  writeFileSync(path.join(deliveriesDir, `${deliveryId}.json`), serialized)
  writeFileSync(path.join(snapDir, "manifest.json"), serialized)
  return deliveryId
}

describe("Tier 1 - Area A: Brand Unification (Kausal) & Zero Dev Residue", () => {
  test("T1-A1: Web UI & built bundle render Kausal title, sidebar, home heading, and zero KillStata/dev residue", async () => {
    const distHtml = safeReadUtf8(path.join(KSH_ROOT, "apps/web/dist/index.html"))
    expect(distHtml).toContain("<title>Kausal</title>")
    expect(distHtml).not.toContain("KillStata")
    expect(distHtml).not.toContain("开发预览")
    expect(distHtml).not.toContain("0.0.0-local")

    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t1-a1-web", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      session = await launchAuthedBrowser(gw.launchUrl)
      expect(session.responseStatus).toBe(200)
      expect(await session.page.title()).toBe("Kausal")

      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }
      await session.page
        .getByLabel("研究问题")
        .waitFor({ state: "visible", timeout: 15_000 })

      const headingText = await session.page.evaluate(() => {
        const h1 = document.querySelector("h1")
        return h1?.textContent?.trim() ?? ""
      })
      expect(headingText).toBe("Kausal 研究助手")

      const bodyText = await session.page.evaluate(() => document.body?.innerText ?? "")
      expect(bodyText).toContain("Kausal")
      expect(bodyText).not.toContain("KillStata")
      expect(bodyText).not.toContain("开发预览")
      expect(bodyText).not.toContain("0.0.0-local")

      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T1-A2: Gateway startup banner, /api/health version 0.2.1, and kausal-diagnostics.json export header", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t1-a2-gw", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      expect(gw.bannerPrefix).toBe("Kausal 已启动，请打开：")
      expect(gw.stdout()).toContain("Kausal 已启动，请打开：")
      expect(gw.stdout()).not.toContain("KillStata 已启动")

      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.ok).toBe(true)
      expect(health.data?.version).toBe("0.2.1")

      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Brand Diagnostics Check" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }

      const tid = makeUuid()
      const diagRead = await gw.authedFetch(
        `/api/workspaces/${ws.id}/threads/${tid}/diagnostics`,
      )
      expect(diagRead.status).toBe(200)
      const diagView = (await diagRead.json()) as { snapshotId: string }
      expect(diagView.snapshotId).toMatch(/^[a-f0-9]{64}$/)

      const diagExport = await gw.authedFetch(
        `/api/workspaces/${ws.id}/threads/${tid}/diagnostics/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ snapshotId: diagView.snapshotId }),
        },
      )
      expect(diagExport.status).toBe(200)
      const disp = diagExport.headers.get("content-disposition") ?? ""
      expect(disp).toContain("kausal-diagnostics.json")
      expect(disp).not.toContain("killstata-diagnostics.json")
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T1-A3: Launcher CLI --help and --version output Kausal 0.2.1 with zero dev preview residue", async () => {
    const distCli = path.join(KSH_ROOT, "packages/launcher/dist/cli.mjs")
    const srcCli = path.join(KSH_ROOT, "packages/launcher/src/cli.ts")
    const cliEntry = existsSync(distCli) ? distCli : srcCli
    expect(existsSync(cliEntry)).toBe(true)

    const sandbox = createIsolatedSandbox("t1-a3-launcher")
    try {
      const verRes = await runCmd(
        ["bun", "--no-env-file", "--no-install", cliEntry, "--version"],
        { cwd: KSH_ROOT, env: sandbox.env },
      )
      expect(verRes.exitCode).toBe(0)
      expect(verRes.stdout.trim()).toBe("0.2.1")
      expect(verRes.stdout).not.toContain("0.0.0-local")

      const helpRes = await runCmd(
        ["bun", "--no-env-file", "--no-install", cliEntry, "--help"],
        { cwd: KSH_ROOT, env: sandbox.env },
      )
      expect(helpRes.exitCode).toBe(0)
      expect(helpRes.stdout).toContain("Kausal 本地Web启动器")
      expect(helpRes.stdout).not.toContain("KillStata")
      expect(helpRes.stdout).not.toContain("开发预览")
      expect(helpRes.stdout).not.toContain("此本地包未发布")
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T1-A4: Office export (DOCX and XLSX) sets docProps/core.xml creator/author to Kausal", async () => {
    const sandbox = createIsolatedSandbox("t1-a4-office")
    try {
      const pyScript = `
import json, io, zipfile
from killstata_econometrics_engine.regtable_office import render_regression_table_office

sha = "a" * 64
table = {
    "schema": "killstata_regression_table",
    "version": 1,
    "options": {"precision": 3, "uncertainty": "se", "stars": True},
    "models": [{"id": "m1", "label": "Baseline", "role": "main", "content_sha256": sha}],
    "rows": [{
        "label": "treat",
        "cells": [{
            "state": "known",
            "value": 1.25,
            "display": "1.250",
            "sources": [{"result_id": "m1", "content_sha256": sha, "pointer": "/coefficients/estimate/0"}],
        }],
    }],
    "notes": ["Synthetic office metadata verification"],
}

docx_bytes = render_regression_table_office(table, "docx")
xlsx_bytes = render_regression_table_office(table, "xlsx")

with zipfile.ZipFile(io.BytesIO(docx_bytes)) as dz:
    docx_core = dz.read("docProps/core.xml").decode("utf-8")
with zipfile.ZipFile(io.BytesIO(xlsx_bytes)) as xz:
    xlsx_core = xz.read("docProps/core.xml").decode("utf-8")

print(json.dumps({"docxCore": docx_core, "xlsxCore": xlsx_core}))
`
      const pyRes = await runCmd([PYTHON_BIN, "-c", pyScript], {
        cwd: sandbox.tmpDir,
        env: {
          ...sandbox.env,
          PYTHONPATH: path.join(KSH_ROOT, "engine/src"),
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      expect(pyRes.exitCode, pyRes.stderr).toBe(0)
      const parsed = JSON.parse(pyRes.stdout) as { docxCore: string; xlsxCore: string }
      expect(parsed.docxCore).toContain(">Kausal<")
      expect(parsed.docxCore).not.toContain("KillStata")
      expect(parsed.xlsxCore).toContain(">Kausal<")
      expect(parsed.xlsxCore).not.toContain("KillStata")
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T1-A5: User docs, base-instructions.md, and scripts/ui-strings.ts --check pass Kausal brand audit", async () => {
    const baseInstr = safeReadUtf8(path.join(KSH_ROOT, "config/base-instructions.md"))
    expect(baseInstr.startsWith("你是 Kausal")).toBe(true)

    const rootReadme = safeReadUtf8(path.join(REPO_ROOT, "README.md"))
    const kshReadme = safeReadUtf8(path.join(KSH_ROOT, "README.md"))
    const installDoc = safeReadUtf8(path.join(KSH_ROOT, "docs/install.md"))
    const methodsLibDoc = safeReadUtf8(
      path.join(KSH_ROOT, "docs/methods-libraries.md"),
    )

    for (const [label, text] of [
      ["README.md", rootReadme],
      ["killstata_harness/README.md", kshReadme],
      ["killstata_harness/docs/install.md", installDoc],
      ["killstata_harness/docs/methods-libraries.md", methodsLibDoc],
    ] as const) {
      expect(text, `${label} must mention Kausal`).toContain("Kausal")
      expect(text, `${label} must remove 开发预览`).not.toContain("开发预览")
      expect(text, `${label} must remove 0.0.0-local`).not.toContain("0.0.0-local")
      expect(text, `${label} must remove S01 本地开发预览`).not.toContain("S01 本地开发预览")
      expect(text, `${label} must remove Windows/WSL2 暂不支持`).not.toContain(
        "Windows/WSL2 暂不支持",
      )
    }
    expect(methodsLibDoc).not.toContain("KillStata")
    expect(methodsLibDoc).not.toContain("没有分发给他人")

    const uiStringsRes = await runCmd(
      ["bun", "--no-env-file", "--no-install", "scripts/ui-strings.ts", "--check"],
      { cwd: KSH_ROOT },
    )
    expect(uiStringsRes.exitCode, uiStringsRes.stderr).toBe(0)

    const termsRes = await runCmd(
      ["bun", "--no-env-file", "--no-install", "test", "apps/web/test/terms.test.ts"],
      { cwd: KSH_ROOT },
    )
    expect(termsRes.exitCode, termsRes.stderr).toBe(0)
  })
})

describe("Tier 1 - Area B: Product Alignment (duibiu.md Beta Polish)", () => {
  test("T1-B1: Keyless Ollama provider preset works end-to-end via Gateway HTTP without any API key", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "qwen2.5:7b", name: "qwen2.5:7b" }],
    })
    const sandbox = createIsolatedSandbox("t1-b1-ollama")
    const gw = await startOpaqueGateway(sandbox)
    try {
      const settingsRes = await gw.authedFetch("/api/settings")
      expect(settingsRes.status).toBe(200)
      const settings = (await settingsRes.json()) as {
        providers: Array<{
          id: string
          requiresApiKey?: boolean
          regions: Array<{ id: string; baseURL: string }>
        }>
      }
      const ollama = settings.providers.find((p) => p.id === "ollama")
      expect(ollama, "Built-in ollama provider preset must exist").toBeDefined()
      expect(ollama!.regions.some((r) => r.baseURL === "http://127.0.0.1:11434/v1")).toBe(
        true,
      )
      expect(ollama!.requiresApiKey).not.toBe(true)

      const testRes = await gw.authedFetch("/api/settings/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "ollama",
          baseURL: mock.baseUrlV1,
        }),
      })
      expect(testRes.status).toBe(200)
      const testJson = (await testRes.json()) as {
        ok: boolean
        models?: Array<{ id: string }>
        error?: string
      }
      expect(testJson.ok, testJson.error).toBe(true)
      expect(testJson.models?.some((m) => m.id === "qwen2.5:7b")).toBe(true)
      expect(mock.requests.some((r) => r.path === "/v1/models")).toBe(true)

      const saveRes = await gw.authedFetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "ollama",
          model: "qwen2.5:7b",
          baseURL: mock.baseUrlV1,
        }),
      })
      expect(saveRes.status).toBe(200)

      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.model).toBe("qwen2.5:7b")
      expect(health.data?.modelConfigured).toBe(true)

      // Actual turn execution with keyless Ollama must NOT fail with 409 "尚未配置模型密钥"
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ollama Keyless Turn Check" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }

      const threadRes = await gw.authedFetch(`/api/workspaces/${ws.id}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "free" }),
      })
      expect(threadRes.status).toBe(201)
      const thread = (await threadRes.json()) as { id: string }

      mock.enqueue({ type: "text", text: "Ollama keyless turn response ok" })
      const turnRes = await gw.authedFetch(
        `/api/workspaces/${ws.id}/threads/${thread.id}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "请确认免密钥本地模型可直接发起对话" }),
        },
      )
      const turnJson = (await turnRes.json()) as { turnId?: string; error?: string }
      expect(turnJson.error ?? "").not.toContain("尚未配置模型密钥")
      expect(turnRes.status, JSON.stringify(turnJson)).toBe(202)
      expect(typeof turnJson.turnId).toBe("string")
      expect(turnJson.turnId!.length).toBeGreaterThan(0)
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T1-B2: did2s / staggered_did script delivery auto-verifies via builtin-did2s-v1 oracle", async () => {
    const sandbox = createIsolatedSandbox("t1-b2-did2s")
    const oldKausalData = process.env.KAUSAL_DATA_DIR
    const oldKillstataData = process.env.KILLSTATA_DATA_DIR
    process.env.KAUSAL_DATA_DIR = sandbox.dataDir
    process.env.KILLSTATA_DATA_DIR = sandbox.dataDir

    try {
      const mpdtaSrc = path.join(KSH_ROOT, "engine/tests/fixtures/mpdta_did.csv")
      expect(existsSync(mpdtaSrc)).toBe(true)

      const workspacesMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/workspaces.ts")
      )
      const workerMod = await import(path.join(KSH_ROOT, "apps/gateway/src/worker.ts"))
      const ledgerMod = await import(path.join(KSH_ROOT, "apps/gateway/src/ledger.ts"))
      const codexHomeMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/codex-home.ts")
      )

      const ws = workspacesMod.createWorkspace("T1-B2 DID2S Oracle")
      const w = workspacesMod.workspacePaths(ws.id)
      // Exclude first.treat == 2004 (1 pre-period obs) so pyfixest.did2s does not hit singleton FE drop mismatch
      const rawCsvLines = readFileSync(mpdtaSrc, "utf8").trimEnd().split(/\r?\n/)
      const filteredCsv =
        [
          rawCsvLines[0]!,
          ...rawCsvLines.slice(1).filter((line) => line.split(",")[4] !== "2004"),
        ].join("\n") + "\n"
      const csvBytes = Buffer.from(filteredCsv, "utf8")
      writeFileSync(path.join(w.inputs, "mpdta_did.csv"), csvBytes)
      mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
      writeFileSync(
        path.join(w.inputs, ".ks-meta/mpdta_did.csv.read.json"),
        JSON.stringify({ sha256: sha256Hex(csvBytes), confirmedBy: "user" }),
      )

      const did2sPy = `import json
import pandas as pd
import pyfixest as pf
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow

df = pd.read_csv("../inputs/mpdta_did.csv")
flow = SampleFlow(df, "mpdta_did.csv")
clean = flow.keep(df, df["lemp"].notna(), "保留有效观测")
m = pf.did2s(
    clean,
    yname="lemp",
    first_stage="~ 0 | countyreal + year",
    second_stage="~ i(event_time, ref=-1)",
    treatment="did2s_treated",
    cluster="countyreal",
)
save_result(m, "did2s_result.json", data=clean, cluster="countyreal", label="交错DID两阶段")
with open("did2s_result.json", "r", encoding="utf-8") as fh:
    doc = json.load(fh)
doc.update({
    "dependent": "lemp",
    "treatmentVar": "did2s_treated",
    "entityVar": "countyreal",
    "timeVar": "year",
    "relativeTimeVar": "event_time",
    "clusterVar": "countyreal",
    "referencePeriod": -1,
    "covariates": [],
})
with open("did2s_result.json", "w", encoding="utf-8") as fh:
    json.dump(doc, fh, ensure_ascii=False, sort_keys=True, indent=2)
with open("pretrend.json", "w", encoding="utf-8") as fh:
    json.dump({"p": 0.45, "stat": 1.2, "df": 2, "passed": True}, fh, sort_keys=True)
with open("heterogeneity_robust_estimator.json", "w", encoding="utf-8") as fh:
    json.dump({"estimator": "did2s", "att": float(m.coef().iloc[-1]), "nobs": int(doc["nobs"]), "passed": True}, fh, sort_keys=True)
flow.save("sample_flow.json")
`
      writeFileSync(path.join(w.outputs, "run_did2s.py"), did2sPy)
      const pyRun = await runCmd([PYTHON_BIN, "run_did2s.py"], {
        cwd: w.outputs,
        env: {
          ...sandbox.env,
          ...codexHomeMod.reproEnv(),
          PYTHONPATH: path.join(KSH_ROOT, "engine/src"),
        },
      })
      expect(pyRun.exitCode, pyRun.stderr).toBe(0)
      expect(existsSync(path.join(w.outputs, "did2s_result.json"))).toBe(true)
      expect(existsSync(path.join(w.outputs, "sample_flow.json"))).toBe(true)

      const worker = new workerMod.WorkspaceWorker(ws.id, {
        url: "http://127.0.0.1:1/v1",
        token: "synthetic",
        modelId: "synthetic",
        expectedCodexVersion: "0.166.0",
      })
      const replies: Array<{ id: unknown; body: any }> = []
      ;(worker as any).rpc = {
        async request(method: string, params: any) {
          if (method === "thread/start") return { thread: { id: makeUuid() } }
          if (method === "turn/start") return { turn: { id: makeUuid() } }
          if (method === "thread/read")
            return { thread: { id: params.threadId, turns: [] } }
          return {}
        },
        respond(id: unknown, body: any) {
          replies.push({ id, body })
        },
      }
      ;(worker as any).exec = async (
        command: string[],
        cwd: string,
        timeoutMs: number,
        env: Record<string, string> = {},
      ) => {
        const res = await runCmd(command, {
          cwd,
          timeoutMs,
          env: { ...sandbox.env, ...codexHomeMod.reproEnv(), ...env },
        })
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: false,
        }
      }

      const threadId = await worker.createThread()
      const turnId = await worker.startTurn(threadId, "运行交错 DID2S 并交付")
      ledgerMod.confirmMainSpec(
        w,
        threadId,
        "turn-spec",
        ledgerMod.parseMainSpec({
          dependent: "lemp",
          explanatory: ["event_time"],
          controls: [],
          sample: "mpdta staggered DID",
          fixedEffects: ["countyreal", "year"],
          clusterBy: ["countyreal"],
          inference: "按县聚类标准误",
          identification: "交错 DID 两阶段估计",
        }),
      )

      await (worker as any).onDynamicTool({
        id: "t1-b2-deliver",
        method: "item/tool/call",
        params: {
          tool: "research_deliver",
          threadId,
          turnId,
          arguments: {
            title: "交错 DID2S 交付",
            summary: "Gardner 两阶段交错双重差分",
            files: [
              "did2s_result.json",
              "sample_flow.json",
              "pretrend.json",
              "heterogeneity_robust_estimator.json",
            ],
            mainResult: "did2s_result.json",
            entrypoint: "run_did2s.py",
            method: {
              kind: "staggered_did",
              implementation: "library",
              library: "pyfixest.did2s",
              diagnostics: [
                { name: "pretrend", file: "pretrend.json" },
                {
                  name: "heterogeneity_robust_estimator",
                  file: "heterogeneity_robust_estimator.json",
                },
              ],
            },
          },
        },
      })

      const reply = replies.at(-1)!.body
      expect(reply.success).toBe(true)
      const payload = JSON.parse(reply.contentItems[0].text)
      expect(payload.provenance).toBe("script_reproduced")
      expect(payload.reproduction?.status).toBe("reproduced")
      expect(payload.verification).toBe("verified")
      expect(payload.verificationSummary).toMatchObject({
        oracleId: "builtin-did2s-v1",
        status: "matched",
      })
    } finally {
      if (oldKausalData === undefined) delete process.env.KAUSAL_DATA_DIR
      else process.env.KAUSAL_DATA_DIR = oldKausalData
      if (oldKillstataData === undefined) delete process.env.KILLSTATA_DATA_DIR
      else process.env.KILLSTATA_DATA_DIR = oldKillstataData
      await sandbox.cleanup()
    }
  }, 60_000)

  test("T1-B3: Missing-row (NaN) OLS & multi-file script oracle robustness via listwise deletion & locateScriptInputDataPath", async () => {
    const sandbox = createIsolatedSandbox("t1-b3-na-multifile")
    const oldKausalData = process.env.KAUSAL_DATA_DIR
    const oldKillstataData = process.env.KILLSTATA_DATA_DIR
    process.env.KAUSAL_DATA_DIR = sandbox.dataDir
    process.env.KILLSTATA_DATA_DIR = sandbox.dataDir

    try {
      const workspacesMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/workspaces.ts")
      )
      const workerMod = await import(path.join(KSH_ROOT, "apps/gateway/src/worker.ts"))
      const ledgerMod = await import(path.join(KSH_ROOT, "apps/gateway/src/ledger.ts"))
      const codexHomeMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/codex-home.ts")
      )

      const ws = workspacesMod.createWorkspace("T1-B3 Missing-Row Multi-File")
      const w = workspacesMod.workspacePaths(ws.id)

      // Primary data has 40 rows, 6 with missing x1 or y -> clean nobs = 34
      const rows = ["id,x1,y,aux_note"]
      for (let i = 1; i <= 40; i++) {
        if (i % 7 === 0) {
          rows.push(`${i},,1.0,missing_x1`)
        } else {
          const x = (i - 20) / 4
          const y = 2.0 + 3.0 * x + ((i % 3) - 1) * 0.05
          rows.push(`${i},${x.toFixed(6)},${y.toFixed(6)},ok`)
        }
      }
      const primaryCsv = rows.join("\n") + "\n"
      const auxCsv = "id,region\n1,East\n2,West\n"
      writeFileSync(path.join(w.inputs, "panel_main.csv"), primaryCsv)
      writeFileSync(path.join(w.inputs, "auxiliary_meta.csv"), auxCsv)
      mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
      writeFileSync(
        path.join(w.inputs, ".ks-meta/panel_main.csv.read.json"),
        JSON.stringify({ sha256: sha256Hex(primaryCsv), confirmedBy: "user" }),
      )
      writeFileSync(
        path.join(w.inputs, ".ks-meta/auxiliary_meta.csv.read.json"),
        JSON.stringify({ sha256: sha256Hex(auxCsv), confirmedBy: "user" }),
      )

      // Entrypoint touches auxiliary_meta.csv for reference and fits OLS on panel_main.csv after NA drop
      const scriptPy = `import pandas as pd
import statsmodels.api as sm
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.ledger import SampleFlow

_aux = pd.read_csv("../inputs/auxiliary_meta.csv")
df = pd.read_csv("../inputs/panel_main.csv")
flow = SampleFlow(df, "panel_main.csv")
clean = flow.keep(df, df["x1"].notna() & df["y"].notna(), "剔除缺失值")
X = sm.add_constant(clean[["x1"]])
fit = sm.OLS(clean["y"], X).fit()
save_result(fit, "ols_na_result.json", data=clean, label="含缺失行OLS")
flow.save("sample_flow.json")
`
      writeFileSync(path.join(w.outputs, "run_na_ols.py"), scriptPy)
      const pyRun = await runCmd([PYTHON_BIN, "run_na_ols.py"], {
        cwd: w.outputs,
        env: {
          ...sandbox.env,
          ...codexHomeMod.reproEnv(),
          PYTHONPATH: path.join(KSH_ROOT, "engine/src"),
        },
      })
      expect(pyRun.exitCode, pyRun.stderr).toBe(0)

      const worker = new workerMod.WorkspaceWorker(ws.id, {
        url: "http://127.0.0.1:1/v1",
        token: "synthetic",
        modelId: "synthetic",
        expectedCodexVersion: "0.166.0",
      })
      const replies: Array<{ id: unknown; body: any }> = []
      ;(worker as any).rpc = {
        async request(method: string, params: any) {
          if (method === "thread/start") return { thread: { id: makeUuid() } }
          if (method === "turn/start") return { turn: { id: makeUuid() } }
          if (method === "thread/read")
            return { thread: { id: params.threadId, turns: [] } }
          return {}
        },
        respond(id: unknown, body: any) {
          replies.push({ id, body })
        },
      }
      ;(worker as any).exec = async (
        command: string[],
        cwd: string,
        timeoutMs: number,
        env: Record<string, string> = {},
      ) => {
        const res = await runCmd(command, {
          cwd,
          timeoutMs,
          env: { ...sandbox.env, ...codexHomeMod.reproEnv(), ...env },
        })
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: false,
        }
      }

      const threadId = await worker.createThread()
      const turnId = await worker.startTurn(threadId, "含缺失行多文件 OLS")
      ledgerMod.confirmMainSpec(
        w,
        threadId,
        "turn-spec",
        ledgerMod.parseMainSpec({
          dependent: "y",
          explanatory: ["x1"],
          controls: [],
          sample: "panel_main 有效观测",
          fixedEffects: [],
          clusterBy: [],
          inference: "常规标准误（OLS）",
          identification: "关联检验",
        }),
      )

      await (worker as any).onDynamicTool({
        id: "t1-b3-deliver",
        method: "item/tool/call",
        params: {
          tool: "research_deliver",
          threadId,
          turnId,
          arguments: {
            title: "多文件含缺失行 OLS 交付",
            summary: "主文件含缺失值且工作区存在辅助文件",
            files: ["ols_na_result.json", "sample_flow.json"],
            mainResult: "ols_na_result.json",
            entrypoint: "run_na_ols.py",
            method: {
              kind: "ols",
              implementation: "library",
              library: "statsmodels.OLS",
            },
          },
        },
      })

      const reply = replies.at(-1)!.body
      expect(reply.success).toBe(true)
      const payload = JSON.parse(reply.contentItems[0].text)
      expect(payload.provenance).toBe("script_reproduced")
      expect(payload.verification).toBe("verified")
      expect(payload.verificationSummary).toMatchObject({
        oracleId: "builtin-free-ols-v1",
        status: "matched",
      })
    } finally {
      if (oldKausalData === undefined) delete process.env.KAUSAL_DATA_DIR
      else process.env.KAUSAL_DATA_DIR = oldKausalData
      if (oldKillstataData === undefined) delete process.env.KILLSTATA_DATA_DIR
      else process.env.KILLSTATA_DATA_DIR = oldKillstataData
      await sandbox.cleanup()
    }
  }, 60_000)

  test("T1-B4: CrossCheckBadge renders '跨库独立复算一致' and exposes inspectable oracleId and checkedAt details in Web UI", async () => {
    const mock = startMockLlmServer()
    mock.enqueue({ type: "text", text: "已就绪，可查看交付结果。" })
    const sandbox = createIsolatedSandbox("t1-b4-badge", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let session: Awaited<ReturnType<typeof launchAuthedBrowser>> | null = null
    try {
      await gw.authenticate()
      await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T1-B4 项目" }),
      })
      session = await launchAuthedBrowser(gw.origin, { cookie: gw.getSessionCookie() })
      expect(session.responseStatus).toBe(200)
      const cookies = await session.context.cookies()
      const ksCookie = cookies.find((c) => c.name === "ks_session")
      expect(ksCookie).toBeDefined()

      const enterBtn = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click()
      }

      const promptBox = session.page.getByLabel("研究问题")
      await promptBox.waitFor({ state: "visible", timeout: 15_000 })
      await promptBox.fill("准备验证交付复算徽章")
      await promptBox.press("Enter")
      await session.page
        .getByText("已就绪，可查看交付结果。")
        .first()
        .waitFor({ state: "visible", timeout: 30_000 })

      const wsRoot = path.join(sandbox.dataDir, "workspaces")
      const wsIds = readdirSync(wsRoot).filter((n) => /^[0-9a-f-]{36}$/.test(n))
      expect(wsIds.length).toBeGreaterThanOrEqual(1)
      const wsId = wsIds[0]!
      const threads = await session.page.evaluate(async (id) => {
        const res = await fetch(`/api/workspaces/${id}/threads`)
        return (await res.json()) as Array<{ id: string }>
      }, wsId)
      expect(threads.length).toBeGreaterThanOrEqual(1)

      seedVerifiedDelivery(sandbox.dataDir, wsId, threads[0]!.id, {
        verification: "verified",
        oracleId: "builtin-did2s-v1",
        checkedAt: 1700000123456,
      })

      await session.close()
      session = await launchAuthedBrowser(gw.origin, {
        cookie: `ks_session=${ksCookie!.value}`,
      })
      expect(session.responseStatus).toBe(200)
      const enterAfter = session.page.getByRole("button", {
        name: "使用自己的模型开始",
        exact: true,
      })
      if (await enterAfter.isVisible().catch(() => false)) {
        await enterAfter.click()
      }

      const canvasBtn = session.page.locator('button[aria-label="打开交付与文件"]')
      await canvasBtn.waitFor({ state: "visible", timeout: 15_000 })
      await canvasBtn.click()

      const badge = session.page.getByText("跨库独立复算一致").first()
      await badge.waitFor({ state: "visible", timeout: 10_000 })
      await badge.hover().catch(() => {})
      await badge.click().catch(() => {})
      await session.page.waitForTimeout(150)

      const scopedInspection = await session.page.evaluate((checkedAtMs) => {
        // Locate the CrossCheckBadge element strictly (inner text span + its immediate badge wrapper/button)
        const candidates = Array.from(
          document.querySelectorAll("span, button, div"),
        ).filter((el) => el.textContent?.includes("跨库独立复算一致"))
        const leafBadge =
          candidates.find(
            (el) =>
              el.childElementCount === 0 &&
              el.textContent?.trim() === "跨库独立复算一致",
          ) ?? candidates[candidates.length - 1]
        if (!leafBadge) {
          return { scopedText: "", expectedTokens: [] as string[] }
        }

        const badgeContainer =
          leafBadge.closest("button") ??
          leafBadge.closest("[title], [aria-describedby], [aria-controls], [aria-label]") ??
          leafBadge.parentElement ??
          leafBadge

        const parts: string[] = []
        const collectNode = (node: Element | null) => {
          if (!node) return
          const txt = (node as HTMLElement).innerText ?? node.textContent ?? ""
          if (txt.trim()) parts.push(txt.trim())
          for (const attr of [
            "title",
            "aria-label",
            "data-oracle-id",
            "data-checked-at",
          ]) {
            const val = node.getAttribute(attr)
            if (val) parts.push(val)
          }
          const linkedIds = [
            node.getAttribute("aria-describedby"),
            node.getAttribute("aria-controls"),
          ]
            .filter((v): v is string => Boolean(v))
            .flatMap((v) => v.split(/\s+/))
          for (const id of linkedIds) {
            const target = document.getElementById(id)
            if (target) {
              const t = (target as HTMLElement).innerText ?? target.textContent ?? ""
              if (t.trim()) parts.push(t.trim())
            }
          }
        }

        collectNode(leafBadge)
        collectNode(badgeContainer)
        // If CrossCheckBadge renders an expanded detail card inside a small wrapper, inspect at most one wrapper level
        const wrapper = badgeContainer.parentElement
        if (wrapper && (wrapper.textContent?.length ?? 0) < 600) {
          collectNode(wrapper)
        }
        // Inspect any visible tooltip/popover/detail overlay opened by hover/click
        for (const overlay of Array.from(
          document.querySelectorAll(
            '[role="tooltip"], [role="dialog"], [data-radix-popper-content-wrapper], [data-cross-check-detail]',
          ),
        )) {
          collectNode(overlay)
        }

        const d = new Date(checkedAtMs)
        const pad = (n: number) => String(n).padStart(2, "0")
        const expectedTokens = [
          String(checkedAtMs),
          String(d.getFullYear()),
          d.toISOString().slice(0, 10),
          `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
          `${pad(d.getHours())}:${pad(d.getMinutes())}`,
          d.toLocaleDateString(),
        ]
        return {
          scopedText: parts.join("\n"),
          expectedTokens,
        }
      }, 1700000123456)

      expect(scopedInspection.scopedText).toContain("跨库独立复算一致")
      expect(scopedInspection.scopedText).toContain("builtin-did2s-v1")
      expect(
        scopedInspection.expectedTokens.some((tok) =>
          scopedInspection.scopedText.includes(tok),
        ),
        `CrossCheckBadge scoped details must display checkedAt date/time (got: ${JSON.stringify(scopedInspection.scopedText)})`,
      ).toBe(true)
      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("T1-B5: Static Stata .do companion script export returns HTTP 200 with unexecuted disclaimer and expected Stata command", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t1-b5-stata-do", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Stata Do Export WS" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }

      const threadRes = await gw.authedFetch(`/api/workspaces/${ws.id}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "free" }),
      })
      expect(threadRes.status).toBe(201)
      const thread = (await threadRes.json()) as { id: string }

      // Confirm MainSpec on the workspace thread ledger
      const ledgerMod = await import(path.join(KSH_ROOT, "apps/gateway/src/ledger.ts"))
      const workspacesMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/workspaces.ts")
      )
      const prevData = process.env.KAUSAL_DATA_DIR
      const prevOldData = process.env.KILLSTATA_DATA_DIR
      process.env.KAUSAL_DATA_DIR = sandbox.dataDir
      process.env.KILLSTATA_DATA_DIR = sandbox.dataDir
      try {
        const w = workspacesMod.workspacePaths(ws.id)
        ledgerMod.confirmMainSpec(
          w,
          thread.id,
          "turn-do-spec",
          ledgerMod.parseMainSpec({
            dependent: "y_out",
            explanatory: ["treat"],
            controls: ["size", "lev"],
            sample: "有效样本",
            fixedEffects: ["firm_id", "year"],
            clusterBy: ["city_id"],
            inference: "按城市聚类标准误",
            identification: "双向固定效应",
          }),
        )
      } finally {
        if (prevData === undefined) delete process.env.KAUSAL_DATA_DIR
        else process.env.KAUSAL_DATA_DIR = prevData
        if (prevOldData === undefined) delete process.env.KILLSTATA_DATA_DIR
        else process.env.KILLSTATA_DATA_DIR = prevOldData
      }

      const deliveryId = seedVerifiedDelivery(sandbox.dataDir, ws.id, thread.id)

      const candidateRoutes = [
        `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata-do`,
        `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata.do`,
        `/api/workspaces/${ws.id}/threads/${thread.id}/stata-do`,
        `/api/workspaces/${ws.id}/threads/${thread.id}/stata.do`,
      ]
      let okBody: string | null = null
      let okHeaders: Headers | null = null
      const statuses: Record<string, number> = {}
      for (const route of candidateRoutes) {
        const res = await gw.authedFetch(route)
        statuses[route] = res.status
        if (res.status === 200) {
          okBody = await res.text()
          okHeaders = res.headers
          break
        }
      }

      expect(
        okBody,
        `Expected one of Stata .do export routes to return 200, got: ${JSON.stringify(statuses)}`,
      ).not.toBeNull()
      expect(okHeaders!.get("content-disposition") ?? "").toContain(".do")
      expect(okBody!).toContain("随附参考脚本，未在 Stata 中运行")
      expect(okBody!).toMatch(/\b(reghdfe|xtreg|reg)\b/)
      expect(okBody!).toContain("y_out")
      expect(okBody!).toContain("treat")
      expect(okBody!).toContain("firm_id")
      expect(okBody!).toContain("year")
      expect(okBody!).toContain("city_id")
      expect(scanBufferOrTextForSecrets(okBody!)).toEqual([])
      expect(okBody!).not.toContain("/Users/")
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T1-B6: prune_cache.py dry-run & isolated --apply prune heavy dirs cleanly, keep KEEP_ITEMS & EMPTY_PARENT_DIRS, and Dockerfile.alpha includes all workspace package.json", async () => {
    const sandbox = createIsolatedSandbox("t1-b6-cache-docker")
    try {
      const fakeRepo = path.join(sandbox.root, "fake_repo")
      const cacheDir = path.join(fakeRepo, "killstata_harness/.cache")
      const engineCache = path.join(fakeRepo, "killstata_harness/engine/.cache")
      mkdirSync(path.join(cacheDir, "npm-codex"), { recursive: true })
      mkdirSync(path.join(cacheDir, "releases/Kausal-win-x64"), { recursive: true })
      mkdirSync(path.join(cacheDir, "win-staging/wheelhouse"), { recursive: true })
      mkdirSync(path.join(cacheDir, "release-layout-heavy-test/nested"), {
        recursive: true,
      })
      mkdirSync(path.join(cacheDir, "s09-branch-source-20261115/disposable-child"), {
        recursive: true,
      })
      mkdirSync(engineCache, { recursive: true })
      writeFileSync(path.join(cacheDir, "npm-codex/keep.txt"), "keep-me")
      writeFileSync(path.join(cacheDir, "releases/Kausal-win-x64/Kausal-win-x64.zip"), "win-zip")
      writeFileSync(path.join(cacheDir, "win-staging/wheelhouse/pkg.whl"), "wheel-bytes")
      writeFileSync(
        path.join(cacheDir, "release-layout-heavy-test/nested/blob.bin"),
        "x".repeat(4096),
      )
      writeFileSync(
        path.join(cacheDir, "s09-branch-source-20261115/disposable-child/tmp.txt"),
        "drop-me",
      )
      writeFileSync(path.join(engineCache, "disposable_py.txt"), "drop-engine-cache")

      const pruneScript = path.join(
        REPO_ROOT,
        ".agents/skills/cache-hygiene/scripts/prune_cache.py",
      )
      expect(existsSync(pruneScript)).toBe(true)

      const dryRes = await runCmd(
        [PYTHON_BIN, pruneScript, "--dry-run", "--root", fakeRepo],
        { cwd: REPO_ROOT, env: sandbox.env },
      )
      expect(dryRes.exitCode, dryRes.stderr).toBe(0)
      const dryJson = JSON.parse(dryRes.stdout) as {
        mode: string
        disposable_count: number
        heavy_hits: string[]
      }
      expect(dryJson.mode).toBe("dry-run")
      expect(dryJson.disposable_count).toBeGreaterThanOrEqual(3)
      expect(dryJson.heavy_hits).toContain("release-layout-heavy-test")

      const applyRes = await runCmd(
        [PYTHON_BIN, pruneScript, "--apply", "--skip-proc-check", "--root", fakeRepo],
        { cwd: REPO_ROOT, env: sandbox.env },
      )
      expect(applyRes.exitCode, applyRes.stderr).toBe(0)
      const applyJson = JSON.parse(applyRes.stdout) as {
        result: { removed: number; errors: unknown[] }
      }
      expect(applyJson.result.errors).toEqual([])
      expect(applyJson.result.removed).toBeGreaterThanOrEqual(3)
      expect(existsSync(path.join(cacheDir, "npm-codex/keep.txt"))).toBe(true)
      expect(existsSync(path.join(cacheDir, "releases/Kausal-win-x64/Kausal-win-x64.zip"))).toBe(true)
      expect(existsSync(path.join(cacheDir, "win-staging/wheelhouse/pkg.whl"))).toBe(true)
      expect(existsSync(path.join(cacheDir, "s09-branch-source-20261115"))).toBe(true)
      expect(existsSync(path.join(cacheDir, "s12-proposer-20261116"))).toBe(true)
      expect(existsSync(path.join(cacheDir, "release-layout-heavy-test"))).toBe(false)
      expect(existsSync(path.join(engineCache, "disposable_py.txt"))).toBe(false)

      // Dockerfile.alpha must copy every workspace package.json required by bun install --frozen-lockfile
      const dockerfile = safeReadUtf8(path.join(KSH_ROOT, "deploy/Dockerfile.alpha"))
      const rootPkg = JSON.parse(
        safeReadUtf8(path.join(KSH_ROOT, "package.json")),
      ) as { workspaces: string[] }
      expect(Array.isArray(rootPkg.workspaces)).toBe(true)
      for (const group of ["apps", "packages"]) {
        const dir = path.join(KSH_ROOT, group)
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory() && existsSync(path.join(dir, entry.name, "package.json"))) {
            const relPkg = `${group}/${entry.name}/package.json`
            expect(dockerfile, `Dockerfile.alpha missing COPY for ${relPkg}`).toContain(
              relPkg,
            )
            expect(existsSync(path.join(KSH_ROOT, relPkg))).toBe(true)
          }
        }
      }
      for (const line of dockerfile.split("\n")) {
        const m = /^COPY\s+(?:--chown=\S+\s+)?([^\s]+)\s+/.exec(line.trim())
        if (!m || line.includes("--from=")) continue
        const src = m[1]!
        if (src === ".") continue
        expect(
          existsSync(path.join(KSH_ROOT, src)),
          `Dockerfile.alpha COPY target missing: ${src}`,
        ).toBe(true)
      }
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T1-B7: research_packages happy path (list -> install TUNA->PyPI fallback -> approve_packages -> pydeps/pydeps.json -> exec_command -> research_deliver -> package.zip)", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const uvSandbox = createIsolatedSandbox("t1-b7-uv-bin")
    const fakeUv = createFakeUvScript(uvSandbox.root, {
      freezePins: ["numpy==2.5.3", "pandas==3.0.5", "killstata-econometrics-engine==0.1.0"],
      failMirrors: ["https://pypi.tuna.tsinghua.edu.cn/simple"],
      compilePins: ["numpy==2.5.3", "custom-econ-pkg==1.2.3"],
    })
    const sandbox = createIsolatedSandbox("t1-b7-pkg-e2e", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-t1-b7-synthetic-key-123456",
        KAUSAL_UV_BIN: fakeUv.uvBin,
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const sseAbort = new AbortController()
    try {
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T1-B7 扩展包全链路" }),
      })
      expect(wsRes.status).toBe(201)
      const { id: wsId } = (await wsRes.json()) as { id: string }

      const sse = await openWorkspaceSse(gw.origin, gw.getSessionCookie()!, wsId, sseAbort.signal)
      await sse.waitFor((e) => e.type === "worker.status" && e.status === "ready")

      // Upload minimal CSV
      const csvLines = ["id,x,y"]
      for (let i = 1; i <= 24; i++) {
        const x = i * 0.5
        const y = 1.0 + 2.0 * x + ((i % 3) - 1) * 0.1
        csvLines.push(`${i},${x.toFixed(4)},${y.toFixed(4)}`)
      }
      const upRes = await gw.authedFetch(`/api/workspaces/${wsId}/files/inputs?name=panel.csv`, {
        method: "POST",
        body: csvLines.join("\n") + "\n",
      })
      expect(upRes.status).toBe(201)

      const thRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "free" }),
      })
      expect(thRes.status).toBe(201)
      const { id: threadId } = (await thRes.json()) as { id: string }

      const analysisPy = [
        "import json",
        "import pandas as pd",
        "import statsmodels.api as sm",
        "import custom_econ_pkg",
        "from killstata_econometrics_engine.research import save_result",
        "from killstata_econometrics_engine.ledger import SampleFlow",
        "",
        "df = pd.read_csv('../inputs/panel.csv')",
        "flow = SampleFlow(df, 'panel.csv')",
        "clean = flow.keep(df, df['y'].notna() & df['x'].notna(), '保留有效样本')",
        "m = sm.OLS(clean['y'], sm.add_constant(clean[['x']])).fit()",
        "save_result(m, 'main_result.json', data=clean, label=f'OLS-{custom_econ_pkg.VERSION}')",
        "flow.save('sample_flow.json')",
      ].join("\n")

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_spec",
          arguments: {
            dependent: "y",
            explanatory: ["x"],
            controls: [],
            sample: "panel.csv 全量有效样本",
            fixedEffects: [],
            clusterBy: [],
            inference: "常规标准误",
            identification: "线性 OLS",
          },
        },
        {
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "list" },
        },
        {
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "install", packages: ["custom_econ_pkg==1.2.3"] },
        },
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `cat << 'EOF' > analysis.py\n${analysisPy}\nEOF\npython analysis.py`,
            yield_time_ms: 30_000,
          },
        },
        {
          type: "tool_call",
          name: "research_deliver",
          arguments: {
            title: "扩展包标准模式交付",
            summary: "使用 custom_econ_pkg==1.2.3 完成估计与强重放",
            files: ["main_result.json", "sample_flow.json"],
            mainResult: "main_result.json",
            entrypoint: "analysis.py",
            method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
          },
        },
        { type: "text", text: "扩展包安装、估计与交付已完成。" },
      )

      const fromIdx = sse.events.length
      const turnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${threadId}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "请列出并安装 custom_econ_pkg==1.2.3 后估计并交付" }),
      })
      expect(turnRes.status).toBe(202)
      const { turnId } = (await turnRes.json()) as { turnId: string }

      // 1) Confirm research_spec
      const specReq = await sse.waitFor(
        (e) =>
          e.type === "interaction.requested" &&
          e.interaction?.threadId === threadId &&
          e.interaction?.questions?.[0]?.id === "spec",
        fromIdx,
      )
      const specReply = await gw.authedFetch(
        `/api/workspaces/${wsId}/interactions/${specReq.interaction.id}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "answers", answers: { spec: ["确认，按此规格执行"] } }),
        },
      )
      expect(specReply.status).toBe(200)

      // 2) Approve approve_packages
      const pkgReq = await sse.waitFor(
        (e) =>
          e.type === "interaction.requested" &&
          e.interaction?.threadId === threadId &&
          e.interaction?.questions?.[0]?.id === "approve_packages",
        fromIdx,
      )
      const rows = pkgReq.interaction.questions[0].card?.rows as Array<{ label: string; value: string }>
      expect(rows.some((r) => r.value.includes("custom_econ_pkg==1.2.3"))).toBe(true)

      const pkgReply = await gw.authedFetch(
        `/api/workspaces/${wsId}/interactions/${pkgReq.interaction.id}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "answers",
            answers: { approve_packages: ["批准安装"] },
          }),
        },
      )
      expect(pkgReply.status).toBe(200)

      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === turnId, fromIdx, 120_000)

      // Verify fake uv recorded TUNA -> PyPI fallback and filtered numpy
      const uvCalls = fakeUv.readCalls()
      expect(uvCalls.map((c) => c.args.slice(0, 2))).toEqual([
        ["pip", "freeze"],
        ["pip", "compile"],
        ["pip", "compile"],
        ["pip", "install"],
      ])
      expect(uvCalls[1]!.args).toContain("https://pypi.tuna.tsinghua.edu.cn/simple")
      expect(uvCalls[2]!.args).toContain("https://pypi.org/simple")
      expect(uvCalls[3]!.args).toContain("custom-econ-pkg==1.2.3")
      expect(uvCalls[3]!.args).not.toContain("numpy==2.5.3")

      // Verify <workspace>/pydeps and 0o600 pydeps.json
      const wsDir = path.join(sandbox.dataDir, "workspaces", wsId)
      const pydepsDir = path.join(wsDir, "pydeps")
      const pydepsJsonPath = path.join(wsDir, "pydeps.json")
      expect(existsSync(path.join(pydepsDir, "custom_econ_pkg/__init__.py"))).toBe(true)
      expect(existsSync(path.join(pydepsDir, "numpy"))).toBe(false)
      expect(existsSync(pydepsJsonPath)).toBe(true)
      expect(lstatSync(pydepsJsonPath).mode & 0o777).toBe(0o600)
      const pydepsDoc = JSON.parse(readFileSync(pydepsJsonPath, "utf8")) as {
        indexUrl: string
        packages: Record<string, { version: string; source: string }>
      }
      expect(pydepsDoc.indexUrl).toBe("https://pypi.org/simple")
      expect(pydepsDoc.packages["custom-econ-pkg"]?.version).toBe("1.2.3")

      // Verify delivery metadata
      const stateRes = await gw.authedFetch(`/api/workspaces/${wsId}/state?threadId=${threadId}`)
      expect(stateRes.status).toBe(200)
      const stateJson = (await stateRes.json()) as { deliveries: any[] }
      expect(stateJson.deliveries.length).toBe(1)
      const delivery = stateJson.deliveries[0]
      expect(delivery.provenance).toBe("script_reproduced")
      expect(delivery.reproduction?.status).toBe("reproduced")
      expect(delivery.environment?.["ext:custom-econ-pkg"]).toBe("1.2.3")

      // Download package.zip & verify README.md
      const bundleRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/deliveries/${delivery.id}/reproduction-bundle`,
      )
      expect(bundleRes.status).toBe(200)
      const packageZipPath = path.join(sandbox.root, "package.zip")
      writeFileSync(packageZipPath, Buffer.from(await bundleRes.arrayBuffer()))

      const readmeRes = await runCmd(
        [
          PYTHON_BIN,
          "-c",
          `import zipfile; print(zipfile.ZipFile(${JSON.stringify(packageZipPath)}).read("README.md").decode("utf-8"))`,
        ],
        { cwd: sandbox.root, env: sandbox.env },
      )
      expect(readmeRes.exitCode, readmeRes.stderr).toBe(0)
      expect(readmeRes.stdout).toContain("## 扩展依赖（pydeps）")
      expect(readmeRes.stdout).toContain("custom-econ-pkg==1.2.3")

      // portable-repro.py MUST fail without pydeps on PYTHONPATH
      const outNoPydeps = path.join(sandbox.root, "replay_no_pydeps")
      const replayFail = await runCmd(
        [PYTHON_BIN, packageZipPath, "--output", outNoPydeps],
        { cwd: sandbox.root, env: sandbox.env, timeoutMs: 120_000 },
      )
      expect(replayFail.exitCode).not.toBe(0)
      const failJson = JSON.parse(replayFail.stdout.trim())
      expect(failJson.status).toBe("failed")
      expect(failJson.reason).toBe("environment_mismatch")

      // portable-repro.py MUST pass with PYTHONPATH including <workspace>/pydeps
      const outWithPydeps = path.join(sandbox.root, "replay_with_pydeps")
      const replayPass = await runCmd(
        [PYTHON_BIN, packageZipPath, "--output", outWithPydeps],
        {
          cwd: sandbox.root,
          env: { ...sandbox.env, PYTHONPATH: pydepsDir },
          timeoutMs: 120_000,
        },
      )
      expect(replayPass.exitCode, `stdout=${replayPass.stdout}\nstderr=${replayPass.stderr}`).toBe(0)
      const passJson = JSON.parse(replayPass.stdout.trim())
      expect(passJson.status).toBe("strict_bytes_match")
    } finally {
      sseAbort.abort()
      await gw.stop()
      await sandbox.cleanup()
      await uvSandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})

describe("Tier 1 - Area C: Windows Cross-Platform Compatibility & Release Integrity", () => {
  test("T1-C1: Kausal.exe is a valid cross-compiled Windows PE32+ x86-64 executable with zero secrets", async () => {
    const artifacts = findWindowsReleaseArtifacts()
    expect(artifacts.exePath, "Kausal.exe release artifact must exist").not.toBeNull()
    const exePath = artifacts.exePath!
    expect(existsSync(exePath)).toBe(true)

    const st = lstatSync(exePath)
    expect(st.isFile()).toBe(true)
    expect(st.size).toBeGreaterThan(1_000_000)

    const buf = readFileSync(exePath)
    // DOS MZ header
    expect(buf[0]).toBe(0x4d)
    expect(buf[1]).toBe(0x5a)
    // PE header offset at 0x3c -> "PE\0\0"
    const peOffset = buf.readUInt32LE(0x3c)
    expect(peOffset).toBeGreaterThan(0)
    expect(peOffset + 4).toBeLessThan(buf.length)
    expect(buf.subarray(peOffset, peOffset + 4).toString("ascii")).toBe("PE\0\0")

    const fileRes = await runCmd(["file", exePath])
    expect(fileRes.exitCode).toBe(0)
    expect(fileRes.stdout).toMatch(/PE32\+.*x86-64.*MS Windows/i)

    expect(scanBufferForSecrets(buf)).toEqual([])
  })

  test("T1-C2: Kausal-win-x64.zip layout, win32 release-manifest.json, and SHA256SUMS.txt verification pass", async () => {
    const artifacts = findWindowsReleaseArtifacts()
    expect(artifacts.zipPath, "Kausal-win-x64.zip must exist").not.toBeNull()
    expect(artifacts.sha256SumsPath, "SHA256SUMS.txt must exist").not.toBeNull()
    const zipPath = artifacts.zipPath!
    const sumsPath = artifacts.sha256SumsPath!

    await assertCleanWindowsZipLayout(zipPath)

    const unzipList = await runCmd(["unzip", "-l", zipPath])
    expect(unzipList.exitCode, unzipList.stderr).toBe(0)
    const listing = unzipList.stdout

    for (const requiredPattern of [
      /runtime\/bun\.exe/i,
      /runtime\/uv\.exe/i,
      /codex\.exe/i,
      /apps\/web\/dist\/index\.html/,
      /engine\/src\/killstata_econometrics_engine\/__init__\.py/,
      /skills\//,
      /config\/base-instructions\.md/,
      /licenses\//,
      /release-manifest\.json/,
      /(?:start\.bat|start\.ps1)/i,
    ]) {
      expect(listing, `Missing ${requiredPattern} in Kausal-win-x64.zip`).toMatch(
        requiredPattern,
      )
    }

    const sandbox = createIsolatedSandbox("t1-c2-win-zip")
    try {
      const extractDir = path.join(sandbox.root, "unpacked")
      mkdirSync(extractDir, { recursive: true })
      const unzipRes = await runCmd(["unzip", "-q", zipPath, "-d", extractDir], {
        cwd: sandbox.root,
        timeoutMs: 120_000,
      })
      expect(unzipRes.exitCode, unzipRes.stderr).toBe(0)

      const manifestPath = path.join(extractDir, "release-manifest.json")
      expect(existsSync(manifestPath)).toBe(true)
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        schema: string
        platform: string
        arch: string
      }
      expect(manifest.schema).toBe("killstata_release")
      expect(manifest.platform).toBe("win32")
      expect(manifest.arch).toBe("x64")

      // Verify SHA256SUMS.txt strictly against every listed entry and required artifacts
      const sumsDir = path.dirname(sumsPath)
      const requiredSumFiles = [path.basename(zipPath)]
      if (artifacts.exePath && path.dirname(artifacts.exePath) === sumsDir) {
        requiredSumFiles.push(path.basename(artifacts.exePath))
      }
      const verifiedSums = await verifySha256SumsStrict(
        sumsPath,
        sumsDir,
        requiredSumFiles,
      )
      expect(verifiedSums[path.basename(zipPath)]).toBe(await sha256File(zipPath))
      if (artifacts.exePath && path.dirname(artifacts.exePath) === sumsDir) {
        expect(verifiedSums[path.basename(artifacts.exePath)]).toBe(
          await sha256File(artifacts.exePath),
        )
      }
    } finally {
      await sandbox.cleanup()
    }
  }, 120_000)

  test("T1-C3: Windows install/launch guide and Windows real-machine checklist document required sections", () => {
    const artifacts = findWindowsReleaseArtifacts()
    expect(
      artifacts.installDocPath,
      "Windows install/launch guide must exist",
    ).not.toBeNull()
    expect(
      artifacts.checklistPath,
      "Windows real-machine acceptance checklist must exist",
    ).not.toBeNull()

    const installDoc = safeReadUtf8(artifacts.installDocPath!)
    const checklistDoc = safeReadUtf8(artifacts.checklistPath!)

    for (const required of ["Kausal.exe", "127.0.0.1:3090", "Ollama"]) {
      expect(installDoc, `Install guide missing ${required}`).toContain(required)
    }
    expect(installDoc).toMatch(/SmartScreen|杀毒|安全拦截/i)

    for (const required of ["Kausal.exe", "127.0.0.1:3090", "Ollama", "package.zip"]) {
      expect(checklistDoc, `Checklist missing ${required}`).toContain(required)
    }
    expect(checklistDoc).toMatch(/SmartScreen|杀毒|Defender/i)
    expect(checklistDoc).toMatch(/API|DeepSeek|密钥/i)
    expect(checklistDoc).toMatch(/实机|Windows/i)
  })

  test("T1-C4: Cross-platform Python fs_safety.py, portable-repro.py, and TS file-safety/env/gate/repro Windows contracts", async () => {
    const fileSafetyPath = path.join(KSH_ROOT, "apps/gateway/src/lib/file-safety.ts")
    const fsSafetyPyPath = path.join(
      KSH_ROOT,
      "engine/src/killstata_econometrics_engine/fs_safety.py",
    )
    expect(existsSync(fileSafetyPath), "M1 file-safety.ts must exist").toBe(true)
    expect(existsSync(fsSafetyPyPath), "M1 fs_safety.py must exist").toBe(true)

    const sandbox = createIsolatedSandbox("t1-c4-xplat")
    try {
      // 1) Python fs_safety contract: readonly bit clearing BEFORE unlink, symlink non-follow, and write_exclusive_in_dir(is_nt=True)
      const pyTest = `
import os, stat, tempfile
from pathlib import Path
from killstata_econometrics_engine import fs_safety

flags = fs_safety.safe_open_read_flags()
assert isinstance(flags, int)
assert hasattr(fs_safety, "is_nt")
assert fs_safety.is_nt() == (os.name == "nt")

with tempfile.TemporaryDirectory() as d:
    ro_file = Path(d) / "ro.txt"
    ro_file.write_text("readonly", encoding="utf-8")
    ro_file.chmod(0o444)
    assert fs_safety.is_secure_file_stat(ro_file.lstat(), 0o444)

    outside_ro = Path(d) / "outside_ro.txt"
    outside_ro.write_text("keep-readonly", encoding="utf-8")
    outside_ro.chmod(0o444)
    link_to_outside = Path(d) / "link_to_outside.txt"
    os.symlink(outside_ro, link_to_outside)

    nt_dir = Path(d) / "nt_excl_dir"
    nt_dir.mkdir(mode=0o700)
    nt_stat = nt_dir.lstat()
    parent_id = (nt_stat.st_dev, nt_stat.st_ino, nt_stat.st_mode)

    orig_is_nt = fs_safety.is_nt
    try:
        fs_safety.is_nt = lambda: True
        assert fs_safety.is_secure_file_stat(ro_file.lstat(), 0o444)
        # Verify make_writable_before_remove actually restores owner write bit BEFORE unlinking
        fs_safety.make_writable_before_remove(ro_file)
        assert bool(ro_file.lstat().st_mode & 0o200), "Owner write bit must be restored before remove"

        # Verify symlink is NEVER followed to alter external 0o444 file
        fs_safety.make_writable_before_remove(link_to_outside)
        assert stat.S_IMODE(outside_ro.lstat().st_mode) == 0o444, "Symlink target permissions must remain untouched"

        # Verify write_exclusive_in_dir under is_nt()=True writes exclusively and finalizes readonly mode
        target = nt_dir / "sealed.json"
        fs_safety.write_exclusive_in_dir(target, b'{"ok":true}', parent_id, mode=0o444)
        assert target.read_bytes() == b'{"ok":true}'
        assert (target.lstat().st_mode & 0o222) == 0, "finalize_file_mode must keep 0o444 readonly under nt"
        existed_rejected = False
        try:
            fs_safety.write_exclusive_in_dir(target, b'{"dup":true}', parent_id, mode=0o444)
        except FileExistsError:
            existed_rejected = True
        assert existed_rejected, "write_exclusive_in_dir must reject existing target"
    finally:
        fs_safety.is_nt = orig_is_nt

    ro_file.unlink()
    assert not ro_file.exists()
    outside_ro.chmod(0o644)
print("PY_OK")
`
      const pyRes = await runCmd([PYTHON_BIN, "-c", pyTest], {
        cwd: sandbox.tmpDir,
        env: {
          ...sandbox.env,
          PYTHONPATH: path.join(KSH_ROOT, "engine/src"),
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      expect(pyRes.exitCode, pyRes.stderr).toBe(0)
      expect(pyRes.stdout).toContain("PY_OK")

      // 2) TS file-safety, env.ts, gate.ts, repro.ts, codex-home.ts, local-files.ts, identity.ts Windows behavior checks
      const fileSafetyMod = await import(fileSafetyPath)
      expect(typeof fileSafetyMod.isSecureFileStat).toBe("function")
      expect(typeof fileSafetyMod.makeWritableBeforeRemove).toBe("function")

      const roTarget = path.join(sandbox.dataDir, "ro-win-test.txt")
      writeReadOnlyFile(roTarget, "immutable")
      fileSafetyMod.makeWritableBeforeRemove(roTarget, "win32")
      expect(lstatSync(roTarget).mode & 0o200).not.toBe(0)
      rmSync(roTarget)
      expect(existsSync(roTarget)).toBe(false)

      // Symlink must NOT be followed by makeWritableBeforeRemove to mutate external 0o444 file
      const extRo = path.join(sandbox.tmpDir, "external-ro.txt")
      writeReadOnlyFile(extRo, "untouched")
      const symToExt = path.join(sandbox.dataDir, "sym-to-ext.txt")
      symlinkSync(extRo, symToExt)
      fileSafetyMod.makeWritableBeforeRemove(symToExt, "win32")
      expect(lstatSync(extRo).mode & 0o777).toBe(0o444)

      // Simulated win32 stat with 0o666 mode (valid regular non-symlink file, nlink=1)
      const simWinStat = {
        isFile: () => true,
        isSymbolicLink: () => false,
        nlink: 1,
        mode: 0o100666,
        size: 10,
      }
      expect(
        fileSafetyMod.isSecureFileStat(simWinStat, 0o600, { platform: "win32" }),
      ).toBe(true)
      expect(
        fileSafetyMod.isSecureFileStat(simWinStat, 0o600, { platform: "darwin" }),
      ).toBe(false)

      // Behavioral checks on env.ts, gate.ts, codex-home.ts, local-files.ts, identity.ts, repro.ts
      const envMod = await import(path.join(KSH_ROOT, "apps/gateway/src/env.ts"))
      expect(envMod.pythonBinFor("C:\\Kausal\\runtime", "win32")).toBe(
        "C:\\Kausal\\runtime\\venv\\Scripts\\python.exe",
      )
      expect(envMod.pythonBinFor("/opt/kausal/runtime", "darwin")).toBe(
        "/opt/kausal/runtime/venv/bin/python",
      )

      expect(
        fileSafetyMod.buildPythonSubprocessPath(
          "C:\\Kausal\\runtime\\venv\\Scripts\\python.exe",
          { SystemRoot: "D:\\Windows" },
          "win32",
        ),
      ).toBe("C:\\Kausal\\runtime\\venv\\Scripts;D:\\Windows\\System32;D:\\Windows")

      const gateMod = await import(path.join(KSH_ROOT, "apps/gateway/src/gate.ts"))
      expect(gateMod.quoteHookArg("C:\\Program Files\\Kausal\\bun.exe", "win32")).toBe(
        '"C:\\Program Files\\Kausal\\bun.exe"',
      )
      const winHookCmd = gateMod.hookCommandFor(
        { codexHome: "C:\\Kausal\\ws\\codex-home" },
        "win32",
        "C:\\Kausal\\bun.exe",
        "C:\\Kausal\\delivery-gate.ts",
      )
      expect(winHookCmd).toBe(
        '"C:\\Kausal\\bun.exe" "C:\\Kausal\\delivery-gate.ts" "C:\\Kausal\\ws\\codex-home/gate"',
      )

      const codexHomeMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/codex-home.ts")
      )
      expect(codexHomeMod.systemFontDirs("win32", { SystemRoot: "D:\\Win" })).toEqual([
        "D:\\Win\\Fonts",
      ])
      expect(
        codexHomeMod.buildExecutionPath(
          "C:\\Kausal\\runtime\\venv\\Scripts\\python.exe",
          "win32",
          { SystemRoot: "C:\\Windows" },
        ),
      ).toContain("C:\\Windows\\System32;")
      expect(
        codexHomeMod.windowsSandboxToml("win32", {
          KAUSAL_WINDOWS_SANDBOX: "unelevated",
        }),
      ).toBe('[windows]\nsandbox = "unelevated"\n')
      expect(codexHomeMod.windowsSandboxToml("win32", {})).toBe("")
      const winReproEnv = codexHomeMod.reproEnv("win32", {
        SystemRoot: "C:\\Windows",
        TEMP: "C:\\Temp",
      })
      expect(winReproEnv.SystemRoot).toBe("C:\\Windows")
      expect(winReproEnv.TEMP).toBe("C:\\Temp")
      expect(winReproEnv.PATH).toContain(";")

      const localFilesMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/local-files.ts")
      )
      const winRoots = localFilesMod.defaultRootsFor({
        platform: "win32",
        home: "C:\\Users\\alice",
        env: {
          LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
          APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
          SystemRoot: "C:\\Windows",
        },
        data: "C:\\Users\\alice\\.kausal",
        runtime: "C:\\Users\\alice\\.kausal\\runtime",
      })
      expect(winRoots.home).toBe("C:\\Users\\alice")
      expect(winRoots.denied).toContain("C:\\Windows")
      expect(winRoots.denied).toContain("C:\\Users\\alice\\.ssh")
      expect(winRoots.denied).toContain(
        "C:\\Users\\alice\\AppData\\Local\\Microsoft\\Credentials",
      )
      expect(
        localFilesMod.isPathInside(
          "c:\\windows\\system32\\cmd.exe",
          "C:\\Windows",
          "win32",
        ),
      ).toBe(true)

      const identityMod = await import(
        path.join(KSH_ROOT, "packages/codex-client/src/identity.ts")
      )
      expect(identityMod.codexLauncherPath("C:\\Kausal", "win32", "x64")).toEndWith(
        "codex.exe",
      )
      expect(
        identityMod.resolveHarnessRoot(
          "/$bunfs/root",
          {},
          path.join(KSH_ROOT, "Kausal.exe"),
        ),
      ).toBe(KSH_ROOT)

      const reproSrc = safeReadUtf8(path.join(KSH_ROOT, "apps/gateway/src/repro.ts"))
      expect(reproSrc).toContain("junction")
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T1-C5: KAUSAL_DATA_DIR precedence over KILLSTATA_DATA_DIR and KILLSTATA_DATA_DIR fallback on Gateway startup", async () => {
    const mock = startMockLlmServer()

    // Case 1: KAUSAL_DATA_DIR only
    const sbKausal = createIsolatedSandbox("t1-c5-kausal-only", {
      dataDirMode: "kausal_only",
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw1 = await startOpaqueGateway(sbKausal)
    try {
      const wsRes = await gw1.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Kausal Only Dir" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }
      expect(existsSync(path.join(sbKausal.dataDir, "workspaces", ws.id))).toBe(true)
    } finally {
      await gw1.stop()
      await sbKausal.cleanup()
    }

    // Case 2: KILLSTATA_DATA_DIR fallback only
    const sbLegacy = createIsolatedSandbox("t1-c5-killstata-only", {
      dataDirMode: "killstata_only",
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw2 = await startOpaqueGateway(sbLegacy)
    try {
      const wsRes = await gw2.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Legacy Fallback Dir" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }
      expect(existsSync(path.join(sbLegacy.dataDir, "workspaces", ws.id))).toBe(true)
    } finally {
      await gw2.stop()
      await sbLegacy.cleanup()
    }

    // Case 3: Both set -> KAUSAL_DATA_DIR takes precedence
    const sbBoth = createIsolatedSandbox("t1-c5-both", {
      dataDirMode: "none",
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const preferredDir = path.join(sbBoth.root, "preferred_kausal")
    const legacyDir = path.join(sbBoth.root, "legacy_killstata")
    mkdirSync(preferredDir, { recursive: true })
    mkdirSync(legacyDir, { recursive: true })
    const gw3 = await startOpaqueGateway(sbBoth, {
      KAUSAL_DATA_DIR: preferredDir,
      KILLSTATA_DATA_DIR: legacyDir,
    })
    try {
      const wsRes = await gw3.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Precedence Check" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }
      expect(existsSync(path.join(preferredDir, "workspaces", ws.id))).toBe(true)
      expect(existsSync(path.join(legacyDir, "workspaces", ws.id))).toBe(false)
    } finally {
      await gw3.stop()
      await sbBoth.cleanup()
      mock.stop()
    }
  }, 60_000)
})
