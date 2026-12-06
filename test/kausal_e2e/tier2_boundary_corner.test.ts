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
  FROZEN_PROTOCOL_IDENTIFIERS,
  KSH_ROOT,
  launchAuthedBrowser,
  openWorkspaceSse,
  PYTHON_BIN,
  REPO_ROOT,
  runCmd,
  scanBufferForSecrets,
  scanBufferOrTextForSecrets,
  scanDirectoryForSecretLeaks,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_harness"

let initialBaselines: Record<string, string> = {}

beforeAll(async () => {
  initialBaselines = await assertDataExcelBaseline()
})

afterAll(async () => {
  const finalBaselines = await assertDataExcelBaseline()
  expect(finalBaselines).toEqual(initialBaselines)
})

function safeReadUtf8(filePath: string): string {
  expect(existsSync(filePath), `Expected file to exist: ${filePath}`).toBe(true)
  return readFileSync(filePath, "utf8")
}

function makeUuid(): string {
  return randomUUID().toLowerCase()
}

function sha256Hex(raw: string | Uint8Array): string {
  return createHash("sha256").update(raw).digest("hex")
}

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) out.push(...collectFilesRecursive(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

describe("Tier 2 - Area A: Brand & Protocol Boundaries", () => {
  test("T2-A1: Frozen internal protocol identifiers remain preserved verbatim", async () => {
    // 1) Python package name
    expect(
      existsSync(
        path.join(
          KSH_ROOT,
          "engine/src",
          FROZEN_PROTOCOL_IDENTIFIERS.pythonPackage,
          "__init__.py",
        ),
      ),
    ).toBe(true)

    // 2) Contract schemas remain schema: "killstata_*"
    const contractDir = path.join(KSH_ROOT, "packages/contract/src")
    const contractTexts = collectFilesRecursive(contractDir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n")
    expect(contractTexts).toContain(`"${FROZEN_PROTOCOL_IDENTIFIERS.schemaPrefix}report"`)
    expect(contractTexts).toContain(
      `"${FROZEN_PROTOCOL_IDENTIFIERS.schemaPrefix}portable_reproduction"`,
    )
    expect(contractTexts).toContain(
      `"${FROZEN_PROTOCOL_IDENTIFIERS.schemaPrefix}verification"`,
    )
    expect(contractTexts).toContain(
      `"${FROZEN_PROTOCOL_IDENTIFIERS.schemaPrefix}capability_snapshot"`,
    )

    // 3) Hash domain prefixes & verification ready marker
    const verifCli = safeReadUtf8(
      path.join(
        KSH_ROOT,
        "engine/src/killstata_econometrics_engine/verification_cli.py",
      ),
    )
    expect(verifCli).toContain("KillStata.managed-code.v1\\0")
    expect(verifCli).toContain(FROZEN_PROTOCOL_IDENTIFIERS.verificationReadyMarker)

    const portableRepro = safeReadUtf8(path.join(KSH_ROOT, "config/portable-repro.py"))
    expect(portableRepro).toContain("KillStata.")

    // 4) Runtime health marker
    const launcherRuntime = safeReadUtf8(
      path.join(KSH_ROOT, "packages/launcher/src/runtime.ts"),
    )
    expect(launcherRuntime).toContain(FROZEN_PROTOCOL_IDENTIFIERS.runtimeHealthPrefix)

    // 5) Codex RPC clientInfo.name === "killstata", title === "Kausal", and server version parser
    const rpcSrc = safeReadUtf8(path.join(KSH_ROOT, "packages/codex-client/src/rpc.ts"))
    expect(rpcSrc).toContain(`name: "${FROZEN_PROTOCOL_IDENTIFIERS.codexClientName}"`)
    expect(rpcSrc).toContain('title: "Kausal"')

    const identityMod = await import(
      path.join(KSH_ROOT, "packages/codex-client/src/identity.ts")
    )
    expect(identityMod.parseCodexServerVersion("killstata/0.166.0 (e2e-check)")).toBe(
      "0.166.0",
    )
  })

  test("T2-A2: Legacy ~/.killstata-harness/credentials.json compatibility fallback works when ~/.kausal does not yet exist", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t2-a2-legacy-creds", {
      dataDirMode: "none",
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
      },
    })
    const legacyDir = path.join(sandbox.homeDir, ".killstata-harness")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    const legacyCredsPath = path.join(legacyDir, "credentials.json")
    writeFileSync(
      legacyCredsPath,
      JSON.stringify({ deepseek: "sk-legacy-fallback-synthetic-key-1234" }),
      { mode: 0o600 },
    )
    chmodSync(legacyCredsPath, 0o600)
    expect(existsSync(path.join(sandbox.homeDir, ".kausal"))).toBe(false)

    const gw = await startOpaqueGateway(sandbox)
    try {
      const health = await gw.getHealth()
      expect(health.status).toBe(200)
      expect(health.data?.modelConfigured).toBe(true)

      const settingsRes = await gw.authedFetch("/api/settings")
      expect(settingsRes.status).toBe(200)
      const settings = (await settingsRes.json()) as {
        providers: Array<{ id: string; configured: boolean }>
      }
      const deepseek = settings.providers.find((p) => p.id === "deepseek")
      expect(deepseek?.configured).toBe(true)
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T2-A3: Launcher start.ts dual banner filtering and unknown CLI flag/command rejection", async () => {
    const startSrc = safeReadUtf8(path.join(KSH_ROOT, "packages/launcher/src/start.ts"))
    expect(startSrc).toContain("Kausal 已启动，请打开：")
    expect(startSrc).toContain("KillStata 已启动，请打开：")

    const distCli = path.join(KSH_ROOT, "packages/launcher/dist/cli.mjs")
    const srcCli = path.join(KSH_ROOT, "packages/launcher/src/cli.ts")
    const cliEntry = existsSync(distCli) ? distCli : srcCli
    expect(existsSync(cliEntry)).toBe(true)

    const sandbox = createIsolatedSandbox("t2-a3-launcher-neg")
    try {
      for (const badArgs of [
        ["--definitely-unknown-flag"],
        ["unknown-subcommand"],
        ["run", "--port", "99999"],
      ]) {
        const res = await runCmd(
          ["bun", "--no-env-file", "--no-install", cliEntry, ...badArgs],
          { cwd: KSH_ROOT, env: sandbox.env },
        )
        expect(res.exitCode).not.toBe(0)
        expect(scanBufferOrTextForSecrets(res.stdout + res.stderr)).toEqual([])
        expect(res.stdout + res.stderr).not.toMatch(/\?token=/)
      }
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T2-A4: Built apps/web/dist/ bundle contains zero dev preview residue or user-facing KillStata strings", () => {
    const webDist = path.join(KSH_ROOT, "apps/web/dist")
    expect(existsSync(webDist)).toBe(true)

    const files = collectFilesRecursive(webDist).filter((f) => {
      const rel = path.relative(webDist, f).split(path.sep).join("/")
      if (rel.startsWith("demos/")) return false
      return /\.(html|js|css)$/.test(rel)
    })
    expect(files.length).toBeGreaterThan(0)

    for (const file of files) {
      const content = readFileSync(file, "utf8")
      const rel = path.relative(webDist, file)
      expect(content, `${rel} leaked 开发预览`).not.toContain("开发预览")
      expect(content, `${rel} leaked 0.0.0-local`).not.toContain("0.0.0-local")
      expect(content, `${rel} leaked 此本地包未发布`).not.toContain("此本地包未发布")
      expect(content, `${rel} leaked KillStata`).not.toContain("KillStata")
    }
  })

  test("T2-A5: Gateway auth boundary rejects unauthenticated API, bad Origin POST, and second use of ?token=", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t2-a5-auth", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      // 1) Unauthenticated GET /api/settings -> 401
      const unauth = await fetch(`${gw.origin}/api/settings`)
      expect(unauth.status).toBe(401)

      // 2) Redeem single-use ?token= once -> 302
      const cookie = await gw.authenticate()
      expect(cookie).toContain("ks_session=")

      // 3) Redeem same ?token= second time -> 401
      const replay = await fetch(gw.launchUrl, { redirect: "manual" })
      expect(replay.status).toBe(401)

      // 4) POST with invalid Origin -> 403
      const badOrigin = await fetch(`${gw.origin}/api/settings/test`, {
        method: "POST",
        headers: {
          cookie,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ provider: "deepseek" }),
      })
      expect(badOrigin.status).toBe(403)
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)
})

describe("Tier 2 - Area B: Product Polish Boundaries & Error Paths", () => {
  test("T2-B1: Keyed deepseek rejects short/whitespace API keys (400) while keyless ollama rejects malformed baseURL (400)", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t2-b1-validation")
    const gw = await startOpaqueGateway(sandbox)
    try {
      for (const badKey of ["", "short", "has space 1234"]) {
        const res = await gw.authedFetch("/api/settings/credentials", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "deepseek", apiKey: badKey }),
        })
        expect(res.status).toBe(400)
      }

      for (const badUrl of ["not-a-url", "ftp://127.0.0.1:11434/v1", "javascript:alert(1)"]) {
        const testRes = await gw.authedFetch("/api/settings/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "ollama", baseURL: badUrl }),
        })
        expect(testRes.status).toBe(400)

        const putRes = await gw.authedFetch("/api/settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "ollama",
            model: "qwen2.5:7b",
            baseURL: badUrl,
          }),
        })
        expect(putRes.status).toBe(400)
      }
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T2-B2: CrossCheckBadge renders zero badge / zero visual noise when delivery verification === 'unverified'", async () => {
    const mock = startMockLlmServer()
    mock.enqueue({ type: "text", text: "已就绪，未触发独立复算。" })
    const sandbox = createIsolatedSandbox("t2-b2-unverified-badge", {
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
        body: JSON.stringify({ name: "T2-B2 项目" }),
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
      await promptBox.fill("测试未核验徽章零噪音")
      await promptBox.press("Enter")
      await session.page
        .getByText("已就绪，未触发独立复算。")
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

      const deliveryId = makeUuid()
      const deliveriesDir = path.join(
        sandbox.dataDir,
        "workspaces",
        wsId,
        "deliveries",
      )
      const snapDir = path.join(deliveriesDir, deliveryId)
      const filesDir = path.join(snapDir, "files")
      mkdirSync(filesDir, { recursive: true })
      const noteTxt = "unverified delivery note\n"
      writeFileSync(path.join(filesDir, "note.txt"), noteTxt)
      const doc = JSON.stringify({
        id: deliveryId,
        threadId: threads[0]!.id,
        title: "未独立复算交付项",
        summary: "预期不渲染复算徽标",
        createdAt: 1700000000000,
        files: [
          {
            path: "note.txt",
            size: Buffer.byteLength(noteTxt),
            sha256: sha256Hex(noteTxt),
            role: "result",
          },
        ],
        verification: "unverified",
        provenance: "script_reproduced",
        entrypoint: "run.py",
        reproduction: {
          status: "reproduced",
          reason: "干净目录重跑一致",
          entrypoint: "run.py",
          exitCode: 0,
          durationMs: 50,
          files: [{ path: "note.txt", result: "match" }],
          note: "仅说明可重跑",
        },
        inputs: [],
        environment: {},
      })
      writeFileSync(path.join(deliveriesDir, `${deliveryId}.json`), doc)
      writeFileSync(path.join(snapDir, "manifest.json"), doc)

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

      await session.page.getByText("未独立复算交付项").first().waitFor({
        state: "visible",
        timeout: 10_000,
      })

      const bodyText = await session.page.evaluate(() => document.body.innerText)
      expect(bodyText).toContain("未独立复算交付项")
      expect(bodyText).not.toContain("跨库独立复算一致")
      expect(bodyText).not.toContain("Cross-checked")
      expect(session.pageErrors).toEqual([])
      expect(session.consoleErrors).toEqual([])
    } finally {
      if (session) await session.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 60_000)

  test("T2-B3: verify_free_ols & verify_did2s reject mismatched nobs/NA and timing violations deterministically", async () => {
    const sandbox = createIsolatedSandbox("t2-b3-oracle-neg")
    try {
      const pyTest = `
import json, uuid
import numpy as np
import pandas as pd
import statsmodels.api as sm
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.verification_oracles import verify_free_ols, verify_did2s

# 1) free_ols: 30 rows with 4 NaNs => clean_rows = 26, but result claims nobs = 28 (mismatch!)
df = pd.DataFrame({
    "y": [1.0 + 2.0 * i for i in range(30)],
    "x": [float(i) if i >= 4 else np.nan for i in range(30)],
})
clean = df.dropna()
fit = sm.OLS(clean["y"], sm.add_constant(clean[["x"]])).fit()
import tempfile
from pathlib import Path
with tempfile.TemporaryDirectory() as tmp:
    res_p = Path(tmp) / "res.json"
    save_result(fit, res_p, data=clean, csv_table=False)
    doc = json.loads(res_p.read_text(encoding="utf-8"))
    doc["nobs"] = 28  # mismatched even after listwise NA deletion (26 != 28)
    doc["sample"]["nobs"] = 28
    doc["sample"]["used_rows"] = 28
    doc["sample"]["mask"] = None
    doc["analysis_sample"]["count"] = 28
    raw = json.dumps(doc).encode("utf-8")
    try:
        verify_free_ols(
            df,
            {"dependent": "y", "explanatory": ["x"]},
            raw,
            verification_id=str(uuid.uuid4()),
            source_meta={"workspaceId": str(uuid.uuid4()), "threadId": str(uuid.uuid4()), "runId": str(uuid.uuid4()), "specId": "1"*16, "inputSHA256": "a"*64, "resultSHA256": "b"*64, "specSHA256": "c"*64},
            sample_proof={"physicalCount": len(df), "statisticalNobs": 26, "orderedHash": "a"*64, "setHash": "b"*64, "matrixHash": "c"*64},
        )
        raise AssertionError("Expected EngineError for mismatched nobs")
    except EngineError as err:
        assert getattr(err, "field", "") == "sample.count_or_roles", f"Unexpected EngineError: {err} (field={getattr(err, 'field', None)})"

# 2) did2s: treatment reversal triggers timing_invalid, never false-passes
bad_did = pd.DataFrame({
    "y": [1.0, 2.0, 3.0, 4.0, 1.5, 2.5, 3.5, 4.5],
    "d": [0, 1, 0, 1, 0, 0, 0, 0],  # reversal 1 -> 0 on entity 1
    "id": [1, 1, 1, 1, 2, 2, 2, 2],
    "t": [1, 2, 3, 4, 1, 2, 3, 4],
    "rel": [-1.0, 0.0, 1.0, 2.0, -np.inf, -np.inf, -np.inf, -np.inf],
    "cl": [1, 1, 1, 1, 2, 2, 2, 2],
})
rep = verify_did2s(
    bad_did,
    {
        "dependentVar": "y", "treatmentVar": "d", "entityVar": "id",
        "timeVar": "t", "relativeTimeVar": "rel", "clusterVar": "cl",
        "covariates": [], "referencePeriod": -1.0,
    },
    {"rowsUsed": len(bad_did), "referencePeriod": -1.0, "clusterCounts": {"cl": 2}, "coefficients": []},
    verification_id=str(uuid.uuid4()),
    source_meta={"workspaceId": str(uuid.uuid4()), "threadId": str(uuid.uuid4()), "runId": str(uuid.uuid4()), "specId": "1"*16, "inputSHA256": "a"*64, "resultSHA256": "b"*64, "specSHA256": "c"*64},
    sample_proof={"physicalCount": len(bad_did), "statisticalNobs": len(bad_did), "orderedHash": "a"*64, "setHash": "b"*64, "matrixHash": "c"*64},
)
assert any(d.get("reason") == "did2s_timing_or_cluster_invalid" for d in rep.get("diagnostics", [])), rep
assert not any(i.get("scope") == "coefficient" and i.get("status") == "matched" for i in rep.get("items", []))
print("NEG_OK")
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
      expect(pyRes.stdout).toContain("NEG_OK")
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T2-B4: Static Stata .do export rejects invalid IDs or unconfirmed spec with 400/404/409 and never leaks host paths", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t2-b4-do-neg", {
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
        body: JSON.stringify({ name: "Do Neg WS" }),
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

      // 1) Invalid workspace ID -> 400 or 404, zero secret or host-path leak
      const badWs = await gw.authedFetch(
        `/api/workspaces/${makeUuid()}/deliveries/${makeUuid()}/stata-do`,
      )
      expect([400, 404]).toContain(badWs.status)
      const badWsText = await badWs.text()
      expect(scanBufferOrTextForSecrets(badWsText)).toEqual([])
      expect(badWsText).not.toContain("/Users/")

      // 2) Invalid delivery ID -> 400 or 404, zero secret or host-path leak
      const badDeliv = await gw.authedFetch(
        `/api/workspaces/${ws.id}/deliveries/not-a-uuid/stata-do`,
      )
      expect([400, 404]).toContain(badDeliv.status)
      const badDelivText = await badDeliv.text()
      expect(scanBufferOrTextForSecrets(badDelivText)).toEqual([])
      expect(badDelivText).not.toContain("/Users/")

      // 3) No confirmed MainSpec on thread -> must NOT return 200 fabricated .do
      for (const route of [
        `/api/workspaces/${ws.id}/threads/${thread.id}/stata-do`,
        `/api/workspaces/${ws.id}/threads/${thread.id}/stata.do`,
        `/api/workspaces/${ws.id}/deliveries/${makeUuid()}/stata-do`,
      ]) {
        const res = await gw.authedFetch(route)
        expect([400, 404, 409]).toContain(res.status)
        const errText = await res.text()
        expect(scanBufferOrTextForSecrets(errText)).toEqual([])
        expect(errText).not.toContain("/Users/")
      }

      // 4) Confirm MainSpec (opaque HTTP contract check: confirmed spec -> HTTP 200 with disclaimer)
      const envMod = await import(path.join(KSH_ROOT, "apps/gateway/src/env.ts"))
      const ledgerMod = await import(path.join(KSH_ROOT, "apps/gateway/src/ledger.ts"))
      const workspacesMod = await import(
        path.join(KSH_ROOT, "apps/gateway/src/workspaces.ts")
      )
      envMod.inGatewayDataDir(sandbox.dataDir, () => {
        const w = workspacesMod.workspacePaths(ws.id)
        ledgerMod.confirmMainSpec(
          w,
          thread.id,
          "turn-t2-b4-spec",
          ledgerMod.parseMainSpec({
            dependent: "y_t2",
            explanatory: ["treat"],
            controls: ["x_ctrl"],
            sample: "有效样本",
            fixedEffects: ["firm_id", "year"],
            clusterBy: ["firm_id"],
            inference: "按公司聚类标准误",
            identification: "双向固定效应",
          }),
        )
      })

      const deliveryId = makeUuid()
      const deliveriesDir = path.join(sandbox.dataDir, "workspaces", ws.id, "deliveries")
      const snapDir = path.join(deliveriesDir, deliveryId)
      const filesDir = path.join(snapDir, "files")
      mkdirSync(filesDir, { recursive: true })
      const noteTxt = "stata-do boundary test\n"
      writeFileSync(path.join(filesDir, "note.txt"), noteTxt)
      const deliveryDoc = JSON.stringify({
        id: deliveryId,
        threadId: thread.id,
        title: "Stata Do 边界验证交付",
        summary: "已确认主规格",
        createdAt: 1700000000000,
        files: [
          {
            path: "note.txt",
            size: Buffer.byteLength(noteTxt),
            sha256: sha256Hex(noteTxt),
            role: "result",
          },
        ],
        verification: "unverified",
        provenance: "script_reproduced",
        entrypoint: "run.py",
        reproduction: {
          status: "reproduced",
          reason: "重跑一致",
          entrypoint: "run.py",
          exitCode: 0,
          durationMs: 40,
          files: [{ path: "note.txt", result: "match" }],
          note: "仅说明可重跑",
        },
        inputs: [],
        environment: {},
      })
      writeFileSync(path.join(deliveriesDir, `${deliveryId}.json`), deliveryDoc)
      writeFileSync(path.join(snapDir, "manifest.json"), deliveryDoc)

      let okBody: string | null = null
      const statuses: Record<string, number> = {}
      for (const route of [
        `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata-do`,
        `/api/workspaces/${ws.id}/deliveries/${deliveryId}/stata.do`,
        `/api/workspaces/${ws.id}/threads/${thread.id}/stata-do`,
        `/api/workspaces/${ws.id}/threads/${thread.id}/stata.do`,
      ]) {
        const res = await gw.authedFetch(route)
        statuses[route] = res.status
        if (res.status === 200) {
          okBody = await res.text()
          break
        }
      }
      expect(
        okBody,
        `Expected confirmed spec Stata .do route to return 200, got: ${JSON.stringify(statuses)}`,
      ).not.toBeNull()
      expect(okBody!).toContain("随附参考脚本，未在 Stata 中运行")
      expect(scanBufferOrTextForSecrets(okBody!)).toEqual([])
      expect(okBody!).not.toContain("/Users/")
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T2-B5: prune_cache.py safety boundaries: out-of-boundary guard, KAUSAL_KEEP_TEST_CACHE=1, active Kausal proc guard, symlink protection", async () => {
    const pruneScript = path.join(
      REPO_ROOT,
      ".agents/skills/cache-hygiene/scripts/prune_cache.py",
    )
    const pruneSrc = safeReadUtf8(pruneScript)
    expect(pruneSrc).toContain("KAUSAL_KEEP_TEST_CACHE")
    expect(pruneSrc).toContain("KILLSTATA_KEEP_TEST_CACHE")
    expect(pruneSrc).toMatch(/ACTIVE_PROC_RE[\s\S]*Kausal/)

    const sandbox = createIsolatedSandbox("t2-b5-prune-guard")
    try {
      const fakeRepo = path.join(sandbox.root, "fake_repo")
      const cacheDir = path.join(fakeRepo, "killstata_harness/.cache")
      mkdirSync(path.join(cacheDir, "symlink-target-dir"), { recursive: true })
      mkdirSync(path.join(cacheDir, "disposable-dir"), { recursive: true })
      writeFileSync(path.join(cacheDir, "symlink-target-dir/keep.txt"), "linked")
      writeFileSync(path.join(cacheDir, "disposable-dir/drop.txt"), "tmp")
      const outsideLink = path.join(fakeRepo, "killstata_harness/active-link")
      symlinkSync(path.join(cacheDir, "symlink-target-dir"), outsideLink)

      // 1) KAUSAL_KEEP_TEST_CACHE=1 skips pruning
      const keepRes = await runCmd(
        [PYTHON_BIN, pruneScript, "--apply", "--skip-proc-check", "--root", fakeRepo],
        {
          cwd: REPO_ROOT,
          env: { ...sandbox.env, KAUSAL_KEEP_TEST_CACHE: "1" },
        },
      )
      expect(keepRes.exitCode, keepRes.stderr).toBe(0)
      const keepJson = JSON.parse(keepRes.stdout) as { result: { removed: number; skipped: string } }
      expect(keepJson.result.removed).toBe(0)
      expect(keepJson.result.skipped).toContain("KEEP_TEST_CACHE")
      expect(existsSync(path.join(cacheDir, "disposable-dir/drop.txt"))).toBe(true)

      // 2) --hook-stop returns {"decision": "allow"} cleanly
      const hookProc = Bun.spawn(
        [PYTHON_BIN, pruneScript, "--hook-stop", "--root", fakeRepo],
        {
          cwd: REPO_ROOT,
          env: { ...sandbox.env, KAUSAL_KEEP_TEST_CACHE: "1" },
          stdin: new Response('{"fullyIdle": true}').body!,
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const hookOut = await new Response(hookProc.stdout).text()
      expect(await hookProc.exited).toBe(0)
      expect(JSON.parse(hookOut.trim())).toEqual({ decision: "allow" })

      // 3) Out-of-boundary safe_remove throws RuntimeError, and symlink-protected target survives --apply
      const pyGuardTest = `
import importlib.util, os, tempfile
from pathlib import Path

spec = importlib.util.spec_from_file_location("prune_cache", ${JSON.stringify(pruneScript)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with tempfile.TemporaryDirectory() as d:
    boundary = os.path.realpath(os.path.join(d, "cache"))
    os.makedirs(boundary, exist_ok=True)
    outside = os.path.join(d, "outside.txt")
    Path(outside).write_text("do-not-delete")
    try:
        mod.safe_remove(outside, boundary, [])
        raise AssertionError("safe_remove must reject out-of-boundary path")
    except RuntimeError:
        pass
    assert Path(outside).exists()
print("BOUNDARY_OK")
`
      const guardRes = await runCmd([PYTHON_BIN, "-c", pyGuardTest], {
        cwd: sandbox.tmpDir,
        env: sandbox.env,
      })
      expect(guardRes.exitCode, guardRes.stderr).toBe(0)
      expect(guardRes.stdout).toContain("BOUNDARY_OK")

      // 4) --apply preserves symlink-protected dir while deleting disposable-dir
      const applyRes = await runCmd(
        [PYTHON_BIN, pruneScript, "--apply", "--skip-proc-check", "--root", fakeRepo],
        { cwd: REPO_ROOT, env: sandbox.env },
      )
      expect(applyRes.exitCode, applyRes.stderr).toBe(0)
      expect(existsSync(path.join(cacheDir, "symlink-target-dir/keep.txt"))).toBe(true)
      expect(existsSync(path.join(cacheDir, "disposable-dir"))).toBe(false)
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T2-B6: research_packages rejects managed profile, plan mode, invalid/protected specs (>5/URL/flag/traversal/base-14), and zero-uv on user refusal", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const uvSandbox = createIsolatedSandbox("t2-b6-uv-bin")
    const fakeUv = createFakeUvScript(uvSandbox.root, {
      compilePins: ["custom-pkg==1.0.0"],
    })
    const sandbox = createIsolatedSandbox("t2-b6-pkg-neg", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-t2-b6-synthetic-key-123456",
        KAUSAL_UV_BIN: fakeUv.uvBin,
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    const sseAbort = new AbortController()
    try {
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "T2-B6 扩展包边界" }),
      })
      expect(wsRes.status).toBe(201)
      const { id: wsId } = (await wsRes.json()) as { id: string }

      const sse = await openWorkspaceSse(gw.origin, gw.getSessionCookie()!, wsId, sseAbort.signal)
      await sse.waitFor((e) => e.type === "worker.status" && e.status === "ready")

      const upRes = await gw.authedFetch(`/api/workspaces/${wsId}/files/inputs?name=data.csv`, {
        method: "POST",
        body: "id,x,y\n1,1,2\n2,2,4\n",
      })
      expect(upRes.status).toBe(201)

      // 1) Managed thread: research_packages hidden / forbidden (0 uv calls)
      const managedRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "managed" }),
      })
      expect(managedRes.status).toBe(201)
      const { id: managedTid } = (await managedRes.json()) as { id: string }

      mock.enqueue(
        {
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "list" },
        },
        { type: "text", text: "受管模式禁止扩展包工具" },
      )
      let fromIdx = sse.events.length
      const mTurnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${managedTid}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "尝试在受管模式调用 research_packages" }),
      })
      expect(mTurnRes.status).toBe(202)
      const { turnId: mTurnId } = (await mTurnRes.json()) as { turnId: string }
      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === mTurnId, fromIdx, 90_000)
      expect(sse.events.slice(fromIdx).some((e) => e.type === "interaction.requested")).toBe(false)
      expect(fakeUv.readCalls()).toEqual([])
      const managedReqDump = JSON.stringify(mock.requests)
      expect(managedReqDump).toMatch(/managed_profile_forbidden|unsupported|not found|unknown/i)

      // 2) Free thread in plan mode: install forbidden (plan_mode_forbidden, 0 uv calls)
      const freeRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "free" }),
      })
      expect(freeRes.status).toBe(201)
      const { id: freeTid } = (await freeRes.json()) as { id: string }

      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "install", packages: ["custom_pkg==1.0.0"] },
        },
        { type: "text", text: "方案模式禁止装包" },
      )
      fromIdx = sse.events.length
      const planTurnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${freeTid}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "在方案模式尝试装包", mode: "plan" }),
      })
      expect(planTurnRes.status).toBe(202)
      const { turnId: planTurnId } = (await planTurnRes.json()) as { turnId: string }
      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === planTurnId, fromIdx, 90_000)
      expect(sse.events.slice(fromIdx).some((e) => e.type === "interaction.requested")).toBe(false)
      expect(fakeUv.readCalls()).toEqual([])
      expect(JSON.stringify(mock.requests)).toContain("plan_mode_forbidden")

      // 3) Free thread in default mode: invalid specs all rejected with 0 interaction.requested and 0 uv calls
      const invalidSpecs: string[][] = [
        ["https://evil.example/a.whl"],
        ["--index-url=https://evil"],
        ["../local"],
        ["pkg>=1.0"],
        ["pyfixest==0.61.0"],
        ["numpy"],
        ["killstata-econometrics-engine"],
        ["pkg1", "pkg2", "pkg3", "pkg4", "pkg5", "pkg6"],
      ]
      mock.clearRequests()
      for (const badList of invalidSpecs) {
        mock.enqueue({
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "install", packages: badList },
        })
      }
      mock.enqueue({ type: "text", text: "全部非法包已拦截" })

      fromIdx = sse.events.length
      const badTurnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${freeTid}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "测试非法扩展包白名单" }),
      })
      expect(badTurnRes.status).toBe(202)
      const { turnId: badTurnId } = (await badTurnRes.json()) as { turnId: string }
      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === badTurnId, fromIdx, 90_000)
      expect(sse.events.slice(fromIdx).some((e) => e.type === "interaction.requested")).toBe(false)
      expect(fakeUv.readCalls()).toEqual([])
      const badReqDump = JSON.stringify(mock.requests)
      expect(badReqDump).toContain("invalid_package_spec")
      expect(badReqDump).toContain("core_package_protected")
      expect(badReqDump).toContain("invalid_packages")

      // 4) Valid install request followed by user clicking "拒绝安装" -> 0 uv calls & no pydeps.json
      mock.clearRequests()
      mock.enqueue(
        {
          type: "tool_call",
          name: "research_packages",
          arguments: { action: "install", packages: ["custom_pkg==1.0.0"] },
        },
        { type: "text", text: "用户已拒绝安装" },
      )
      fromIdx = sse.events.length
      const rejTurnRes = await gw.authedFetch(`/api/workspaces/${wsId}/threads/${freeTid}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "申请安装 custom_pkg==1.0.0 但拒绝" }),
      })
      expect(rejTurnRes.status).toBe(202)
      const { turnId: rejTurnId } = (await rejTurnRes.json()) as { turnId: string }

      const reqEv = await sse.waitFor(
        (e) =>
          e.type === "interaction.requested" &&
          e.interaction?.threadId === freeTid &&
          e.interaction?.questions?.[0]?.id === "approve_packages",
        fromIdx,
      )
      const ansRes = await gw.authedFetch(
        `/api/workspaces/${wsId}/interactions/${reqEv.interaction.id}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "answers",
            answers: { approve_packages: ["拒绝安装"] },
          }),
        },
      )
      expect(ansRes.status).toBe(200)
      await sse.waitFor((e) => e.type === "turn.completed" && e.turnId === rejTurnId, fromIdx, 90_000)

      expect(fakeUv.readCalls()).toEqual([])
      const wsDir = path.join(sandbox.dataDir, "workspaces", wsId)
      expect(existsSync(path.join(wsDir, "pydeps.json"))).toBe(false)
      expect(existsSync(path.join(wsDir, "pydeps/custom_pkg"))).toBe(false)
      expect(JSON.stringify(mock.requests)).toContain("user_rejected")
    } finally {
      sseAbort.abort()
      await gw.stop()
      await sandbox.cleanup()
      await uvSandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})

describe("Tier 2 - Area C: Windows Compatibility, Security & Leak Boundaries", () => {
  test("T2-C1: Kausal-win-x64.zip has 0 symlinks & 0 traversal entries, and file-safety/fs_safety reject symlinks", async () => {
    const artifacts = findWindowsReleaseArtifacts()
    expect(artifacts.zipPath, "Kausal-win-x64.zip must exist").not.toBeNull()

    const entries = await assertCleanWindowsZipLayout(artifacts.zipPath!)
    expect(entries.length).toBeGreaterThan(0)

    const sandbox = createIsolatedSandbox("t2-c1-zip-safety")
    try {
      const fileSafetyPath = path.join(KSH_ROOT, "apps/gateway/src/lib/file-safety.ts")
      expect(existsSync(fileSafetyPath), "M1 file-safety.ts must exist").toBe(true)
      const fileSafetyMod = await import(fileSafetyPath)

      const symStat = {
        isFile: () => false,
        isSymbolicLink: () => true,
        nlink: 1,
        mode: 0o120777,
        size: 10,
      }
      expect(
        fileSafetyMod.isSecureFileStat(symStat, null, { platform: "win32" }),
      ).toBe(false)
      expect(
        fileSafetyMod.isSecureFileStat(symStat, null, { platform: "darwin" }),
      ).toBe(false)

      const pySymTest = `
import os, tempfile
from pathlib import Path
from killstata_econometrics_engine import fs_safety

with tempfile.TemporaryDirectory() as d:
    target = Path(d) / "target.txt"
    target.write_text("hi", encoding="utf-8")
    link = Path(d) / "sym.txt"
    os.symlink(target, link)
    assert not fs_safety.is_secure_file_stat(link.lstat())
    assert not fs_safety.is_secure_dir_stat(link.lstat())
print("SYM_REJECT_OK")
`
      const pyRes = await runCmd([PYTHON_BIN, "-c", pySymTest], {
        cwd: sandbox.tmpDir,
        env: {
          ...sandbox.env,
          PYTHONPATH: path.join(KSH_ROOT, "engine/src"),
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      expect(pyRes.exitCode, pyRes.stderr).toBe(0)
      expect(pyRes.stdout).toContain("SYM_REJECT_OK")
    } finally {
      await sandbox.cleanup()
    }
  })

  test("T2-C2: Readonly 0o444 file & 0o555 directory cleanup via makeWritableBeforeRemove & Gateway input delete succeed without EPERM", async () => {
    const fileSafetyPath = path.join(KSH_ROOT, "apps/gateway/src/lib/file-safety.ts")
    expect(existsSync(fileSafetyPath), "M1 file-safety.ts must exist").toBe(true)
    const fileSafetyMod = await import(fileSafetyPath)

    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t2-c2-ro-cleanup", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    try {
      // 1) Direct makeWritableBeforeRemove("win32") on nested 0o444 file inside 0o555 dir
      const roDir = path.join(sandbox.root, "ro_nested_dir")
      mkdirSync(roDir, { recursive: true })
      const roFile = path.join(roDir, "locked.csv")
      writeFileSync(roFile, "a,b\n1,2\n")
      chmodSync(roFile, 0o444)
      chmodSync(roDir, 0o555)
      fileSafetyMod.makeWritableBeforeRemove(roDir, "win32")
      rmSync(roDir, { recursive: true, force: true })
      expect(existsSync(roDir)).toBe(false)

      // 2) Gateway upload (which chmods 0o444) followed by DELETE /files/inputs/:name
      const wsRes = await gw.authedFetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Readonly Input Cleanup" }),
      })
      expect(wsRes.status).toBe(201)
      const ws = (await wsRes.json()) as { id: string }

      const uploadRes = await gw.authedFetch(
        `/api/workspaces/${ws.id}/files/inputs?name=locked_input.csv`,
        {
          method: "POST",
          body: "id,val\n1,42\n",
        },
      )
      expect(uploadRes.status).toBe(201)
      const uploadedPath = path.join(
        sandbox.dataDir,
        "workspaces",
        ws.id,
        "inputs",
        "locked_input.csv",
      )
      expect(lstatSync(uploadedPath).mode & 0o777).toBe(0o444)

      const delRes = await gw.authedFetch(
        `/api/workspaces/${ws.id}/files/inputs/locked_input.csv`,
        { method: "DELETE" },
      )
      expect(delRes.status).toBe(200)
      expect(existsSync(uploadedPath)).toBe(false)
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T2-C3: Gateway local-files rejects traversal/sensitive dirs (400/403) and portable-repro.py accepts Windows drive paths on nt while rejecting traversal", async () => {
    const mock = startMockLlmServer()
    const sandbox = createIsolatedSandbox("t2-c3-local-repro", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "kausal-e2e-synthetic-key",
      },
    })
    mkdirSync(path.join(sandbox.homeDir, ".ssh"), { recursive: true, mode: 0o700 })
    mkdirSync(path.join(sandbox.homeDir, ".codex"), { recursive: true, mode: 0o700 })

    const gw = await startOpaqueGateway(sandbox)
    try {
      const relTraverse = await gw.authedFetch(
        `/api/local/browse?path=${encodeURIComponent("../outside")}`,
      )
      expect(relTraverse.status).toBe(400)

      const sshRes = await gw.authedFetch(
        `/api/local/browse?path=${encodeURIComponent(path.join(sandbox.homeDir, ".ssh"))}`,
      )
      expect(sshRes.status).toBe(403)

      const codexRes = await gw.authedFetch(
        `/api/local/browse?path=${encodeURIComponent(path.join(sandbox.homeDir, ".codex"))}`,
      )
      expect(codexRes.status).toBe(403)

      // portable-repro.py Windows path compatibility & traversal rejection
      const portableSrc = safeReadUtf8(path.join(KSH_ROOT, "config/portable-repro.py"))
      expect(portableSrc).not.toContain("本片不宣称Windows适配")
      expect(portableSrc).toMatch(/nt|win32|PureWindowsPath/)

      const pyReproCheck = `
import importlib.util, ntpath, os
from pathlib import Path, PureWindowsPath

spec = importlib.util.spec_from_file_location("portable_repro", ${JSON.stringify(
        path.join(KSH_ROOT, "config/portable-repro.py"),
      )})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert hasattr(mod, "resolve_cli_output"), "portable-repro.py must expose resolve_cli_output"

# Relative/traversal paths must always fail (never swallow AssertionError)
for bad in ["relative_out", "../escape_out"]:
    rejected = False
    try:
        mod.resolve_cli_output(bad)
    except (mod.ReplayError, ValueError):
        rejected = True
    assert rejected, f"resolve_cli_output must reject {bad!r}"

# Simulate Windows nt absolute output resolution by actually calling mod.resolve_cli_output
class _WinParent(PureWindowsPath):
    def resolve(self, strict=False):
        return self
    def is_dir(self):
        return True

class _WinPath(PureWindowsPath):
    @property
    def parent(self):
        return _WinParent(super().parent)

orig_os_name = mod.os.name
orig_path_mod = mod.os.path
orig_Path = mod.Path
orig_lexists = ntpath.lexists
try:
    mod.os.name = "nt"
    mod.os.path = ntpath
    ntpath.lexists = lambda _p: False
    mod.Path = _WinPath

    win_out = r"C:\\Users\\alice\\repro_out"
    resolved_win = mod.resolve_cli_output(win_out)
    assert resolved_win == win_out, f"Unexpected Windows resolved path: {resolved_win!r}"

    win_trav_rejected = False
    try:
        mod.resolve_cli_output(r"C:\\Users\\alice\\..\\escape_out")
    except (mod.ReplayError, ValueError):
        win_trav_rejected = True
    assert win_trav_rejected, "resolve_cli_output must reject Windows traversal path"
finally:
    ntpath.lexists = orig_lexists
    mod.os.name = orig_os_name
    mod.os.path = orig_path_mod
    mod.Path = orig_Path

print("PORTABLE_REPRO_OK")
`
      const pyRes = await runCmd([PYTHON_BIN, "-c", pyReproCheck], {
        cwd: sandbox.tmpDir,
        env: sandbox.env,
      })
      expect(pyRes.exitCode, pyRes.stderr).toBe(0)
      expect(pyRes.stdout).toContain("PORTABLE_REPRO_OK")
    } finally {
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 45_000)

  test("T2-C4: apps/web/src/hygiene.ts tidyPaths() redacts Windows backslash internal paths cleanly", async () => {
    const hygieneMod = await import(path.join(KSH_ROOT, "apps/web/src/hygiene.ts"))
    const tidyPaths = hygieneMod.tidyPaths as (text: string) => string

    const wsId = "11111111-1111-4111-8111-111111111111"
    expect(
      tidyPaths(`C:\\Users\\alice\\.kausal\\workspaces\\${wsId}\\inputs\\did.xlsx`),
    ).toBe("输入目录\\did.xlsx")

    expect(
      tidyPaths(`C:\\Users\\alice\\.kausal\\workspaces\\${wsId}\\outputs\\res.json`),
    ).toBe("输出目录\\res.json")

    expect(
      tidyPaths("C:\\Users\\alice\\.killstata-harness\\runtime\\venv\\Scripts\\python.exe"),
    ).toBe("运行环境\\Scripts\\python.exe")

    expect(
      tidyPaths("C:\\Users\\alice\\.kausal\\runtime\\venv\\Scripts\\python.exe"),
    ).toBe("运行环境\\Scripts\\python.exe")

    expect(tidyPaths("D:\\tools\\killstata_harness\\engine\\src")).toBe(
      "计量引擎\\src",
    )

    // Unrelated user paths must remain untouched
    const userOwn = "D:\\research_data\\my_panel.xlsx"
    expect(tidyPaths(userOwn)).toBe(userOwn)
  })

  test("T2-C5: Zero secret or forbidden-asset leak in Windows release artifacts and data/*.xlsx SHA-256 invariance", async () => {
    const artifacts = findWindowsReleaseArtifacts()
    expect(artifacts.zipPath, "Kausal-win-x64.zip must exist").not.toBeNull()
    expect(artifacts.exePath, "Kausal.exe must exist").not.toBeNull()
    expect(artifacts.releaseDir).not.toBeNull()

    await assertCleanWindowsZipLayout(artifacts.zipPath!)

    const sandbox = createIsolatedSandbox("t2-c5-leak-audit")
    try {
      const extractDir = path.join(sandbox.root, "audit_extract")
      mkdirSync(extractDir, { recursive: true })
      const unzipRes = await runCmd(
        [
          "unzip",
          "-q",
          artifacts.zipPath!,
          "-d",
          extractDir,
        ],
        { timeoutMs: 120_000 },
      )
      expect(unzipRes.exitCode, unzipRes.stderr).toBe(0)

      expect(scanDirectoryForSecretLeaks(extractDir)).toEqual([])
      expect(scanBufferForSecrets(readFileSync(artifacts.exePath!))).toEqual([])
    } finally {
      await sandbox.cleanup()
    }

    // Re-verify read-only data/*.xlsx SHA-256 invariants
    await assertDataExcelBaseline()
  }, 120_000)
})
