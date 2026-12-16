import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Delivery } from "../../../packages/contract/src"

import { isolateGatewayTestEnv } from "../../../scripts/test-env-isolation"
const CACHE_DIR = path.resolve(import.meta.dir, "../../../.cache")
mkdirSync(CACHE_DIR, { recursive: true })
const TEST_DATA_ROOT = mkdtempSync(path.join(CACHE_DIR, "m3-free-credibility-"))

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    return Response.json({ error: "unexpected model request" }, { status: 500 })
  },
})
isolateGatewayTestEnv({
  KILLSTATA_DATA_DIR: TEST_DATA_ROOT,
  DEEPSEEK_API_KEY: "synthetic-only",
  UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
})

const { startGateway } = await import("../src/http")
const { extractMonteCarloSpecHints } = await import("../src/routes/reports")
const { reproEnv } = await import("../src/codex-home")
const { assessDelivery, confirmMainSpec, parseMainSpec, specCard } = await import("../src/ledger")
const { createDelivery, deliveryById, inspectFreeSampleDrop, writeDeliveryManifestAtomic } = await import("../src/delivery")
const { ResearchStateService } = await import("../src/research-state")
const { WorkspaceWorker } = await import("../src/worker")
const { createWorkspace, workspacePaths } = await import("../src/workspaces")
import type { Exec } from "../src/repro"

const gateway = startGateway({ port: 0 })
const baseUrl = `http://127.0.0.1:${gateway.server.port}`
const headers = {
  origin: baseUrl,
  cookie: `ks_session=${gateway.session}`,
  "content-type": "application/json",
}

const realPythonExec: Exec = async (command, cwd, timeoutMs, env = {}) => {
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd,
    env: { ...process.env, ...reproEnv(), ...env },
    encoding: "utf8",
    timeout: timeoutMs,
  })
  return {
    exitCode: proc.status,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
    timedOut: proc.error?.message?.includes("ETIMEDOUT") ?? false,
  }
}

afterAll(async () => {
  await gateway.stopAndWait()
  upstream.stop(true)
  try {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true })
  } catch {}
})

function seedReadonlyCsv(inputsDir: string, name = "sample.csv", rowsCount = 50): string {
  const lines = ["id,x,y"]
  for (let i = 1; i <= rowsCount; i++) {
    const x = i / 10
    const y = 0.5 + 1.5 * x
    lines.push(`${i},${x.toFixed(4)},${y.toFixed(4)}`)
  }
  const full = path.join(inputsDir, name)
  writeFileSync(full, lines.join("\n") + "\n", "utf8")
  chmodSync(full, 0o444)
  return full
}

function makeBaseV2Result(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 2,
    library: "custom_pkg",
    library_version: "1.0.0",
    model_class: "CustomModel",
    spec: "y ~ treat",
    dependent: "y",
    label: "main",
    coefficients: {
      names: ["treat"],
      estimate: [1.5],
      std_error: [0.2],
      t: [7.5],
      p: [0.0001],
      ci_low: [1.1],
      ci_high: [1.9],
    },
    vcov: { names: ["treat"], matrix: [[0.04]], type: "HC1", detail: null },
    nobs: 50,
    df: { k: 1, resid: 48 },
    fixed_effects: [],
    clusters: { variables: [], counts: {}, note: "none" },
    sample: { nobs: 50, used_rows: 50, mask: Array(50).fill(true), mask_note: null, index: null },
    r2: 0.7,
    r2_within: null,
    environment: { python: "3.12", numpy: null, pandas: null, scipy: null },
    identity: { run_id: null, spec_id: null, spec_revision: null, inputs: [], code_sha256: null },
    analysis_sample: {
      count: 50,
      identity_columns: [],
      ordered_hash: null,
      set_hash: null,
      source_refs: [],
      derivation_refs: [],
      alignment: "unknown",
      reason: "test",
    },
    inference: { distribution: "t", df: 48, ci_level: 0.95, small_sample: null, library_config: null },
    evidence: { "": { source: "caller_declared", reason: "test" } },
    ...overrides,
  }
}

test("parseMainSpec, specCard and assessDelivery support estimand, rdrobust null dependent, and smoke-based handwritten estimators", () => {
  const ws = createWorkspace("M3 Spec & Ledger")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()

  const parsed = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "N=50",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: "RDD cutoff 0",
    estimand: "RD_Robust",
  })
  expect(parsed.estimand).toBe("RD_Robust")
  expect(specCard(parsed).rows.some((r) => r.label === "目标估计量" && r.value === "RD_Robust")).toBe(true)

  confirmMainSpec(w, tid, "turn-1", parsed)

  writeFileSync(
    path.join(w.outputs, "sample_flow.json"),
    JSON.stringify({ schema: "sample_flow", version: 1, name: "rdd", startRows: 50, finalRows: 50, steps: [] }),
  )
  writeFileSync(path.join(w.outputs, "mccrary.json"), JSON.stringify({ p_value: 0.42 }))
  writeFileSync(path.join(w.outputs, "balance.json"), JSON.stringify({ max_std_diff: 0.03 }))
  writeFileSync(path.join(w.outputs, "bw.json"), JSON.stringify({ h_left: 0.5, estimate: 1.5 }))
  writeFileSync(
    path.join(w.outputs, "rd.json"),
    JSON.stringify(
      makeBaseV2Result({
        library: "rdrobust",
        dependent: null,
        estimand: "RD_Robust",
        coefficients: {
          names: ["Conventional", "Bias-Corrected", "Robust"],
          estimate: [1.5, 1.48, 1.49],
          std_error: [0.2, 0.21, 0.22],
          t: [7.5, 7.0, 6.7],
          p: [0.001, 0.001, 0.001],
          ci_low: [1.0, 1.0, 1.0],
          ci_high: [2.0, 2.0, 2.0],
        },
      }),
    ),
  )

  const rdFiles = ["rd.json", "sample_flow.json", "mccrary.json", "balance.json", "bw.json"]
  const rdAssess = assessDelivery(
    w,
    tid,
    {
      title: "RDD",
      summary: "rdrobust",
      method: {
        kind: "rdd",
        implementation: "library",
        library: "rdrobust",
        diagnostics: [
          { name: "density_test", file: "mccrary.json" },
          { name: "covariate_balance", file: "balance.json" },
          { name: "bandwidth_sensitivity", file: "bw.json" },
        ],
      },
    },
    rdFiles,
    { mainResult: "rd.json" },
  )
  expect(rdAssess.problems).toEqual([])

  // Mismatched estimand must still be rejected
  writeFileSync(
    path.join(w.outputs, "bad_est.json"),
    JSON.stringify(makeBaseV2Result({ library: "rdrobust", dependent: null, estimand: "ATT" })),
  )
  const badEstimand = assessDelivery(
    w,
    tid,
    {
      title: "Bad estimand",
      summary: "mismatch",
      method: {
        kind: "rdd",
        implementation: "library",
        library: "rdrobust",
        diagnostics: [
          { name: "density_test", file: "mccrary.json" },
          { name: "covariate_balance", file: "balance.json" },
          { name: "bandwidth_sensitivity", file: "bw.json" },
        ],
      },
    },
    ["bad_est.json", "sample_flow.json", "mccrary.json", "balance.json", "bw.json"],
    { mainResult: "bad_est.json" },
  )
  expect(badEstimand.problems.length).toBeGreaterThan(0)

  // Generic SDK default estimand "Coefficient" matches substantive spec.estimand when dependent + explanatory match
  const tidCoef = randomUUID()
  confirmMainSpec(
    w,
    tidCoef,
    "turn-coef",
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N=50",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "OLS",
      estimand: "ATE",
    }),
  )
  writeFileSync(
    path.join(w.outputs, "sdk_coef.json"),
    JSON.stringify(
      makeBaseV2Result({
        library: "statsmodels",
        dependent: "y",
        estimand: "Coefficient",
        coefficients: {
          names: ["const", "x"],
          estimate: [0.1, 1.5],
          std_error: [0.05, 0.2],
          t: [2.0, 7.5],
          p: [0.05, 0.001],
          ci_low: [0.0, 1.1],
          ci_high: [0.2, 1.9],
        },
      }),
    ),
  )
  const coefAssess = assessDelivery(
    w,
    tidCoef,
    {
      title: "SDK default Coefficient estimand",
      summary: "matches ATE via dependent + explanatory",
      method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" },
    },
    ["sdk_coef.json", "sample_flow.json"],
    { mainResult: "sdk_coef.json" },
  )
  expect(coefAssess.problems).toEqual([])

  // Handwritten with smoke_check + converged=true succeeds without validation[]
  writeFileSync(
    path.join(w.outputs, "hw_ok.json"),
    JSON.stringify(
      makeBaseV2Result({
        library: "handwritten",
        estimand: "RD_Robust",
        converged: true,
        extra: { smoke_check: { kind: "smoke", truth: 2.0, estimate: 1.9, passed: true } },
      }),
    ),
  )
  const hwOk = assessDelivery(
    w,
    tid,
    {
      title: "HW",
      summary: "smoke ok",
      method: {
        kind: "rdd",
        implementation: "handwritten",
        diagnostics: [
          { name: "density_test", file: "mccrary.json" },
          { name: "covariate_balance", file: "balance.json" },
          { name: "bandwidth_sensitivity", file: "bw.json" },
        ],
      },
    },
    ["hw_ok.json", "sample_flow.json", "mccrary.json", "balance.json", "bw.json"],
    { mainResult: "hw_ok.json" },
  )
  expect(hwOk.problems).toEqual([])

  // Handwritten with converged=false or bad smoke fails
  writeFileSync(
    path.join(w.outputs, "hw_bad.json"),
    JSON.stringify(
      makeBaseV2Result({
        library: "handwritten",
        estimand: "RD_Robust",
        converged: false,
        extra: { smoke_check: { kind: "smoke", truth: 2.0, estimate: -2.0, passed: true } },
      }),
    ),
  )
  const hwBad = assessDelivery(
    w,
    tid,
    {
      title: "HW Bad",
      summary: "bad",
      method: {
        kind: "rdd",
        implementation: "handwritten",
        diagnostics: [
          { name: "density_test", file: "mccrary.json" },
          { name: "covariate_balance", file: "balance.json" },
          { name: "bandwidth_sensitivity", file: "bw.json" },
        ],
      },
    },
    ["hw_bad.json", "sample_flow.json", "mccrary.json", "balance.json", "bw.json"],
    { mainResult: "hw_bad.json" },
  )
  expect(hwBad.problems.length).toBeGreaterThan(0)
})

test("createDelivery enforces >30% sample drop confirmation, AST bans, and strips forged credibility fields", async () => {
  const ws = createWorkspace("M3 Delivery Guards")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()
  seedReadonlyCsv(w.inputs, "sample.csv", 50)

  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "N<=50",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: "ATT",
    estimand: "ATT",
  })
  confirmMainSpec(w, tid, "turn-1", spec)

  const scriptBody = `import json, pandas as pd
from pathlib import Path
from killstata_econometrics_engine.research import save_structured_result, smoke_check

df_raw = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
df = df_raw.iloc[:25].copy()
mx, my = df["x"].mean(), df["y"].mean()
slope = float(((df["x"] - mx) * (df["y"] - my)).sum() / (((df["x"] - mx) ** 2).sum() + 1e-12))
sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name="smoke")
Path("sample_flow.json").write_text(json.dumps({
    "schema": "sample_flow",
    "version": 1,
    "name": "drop",
    "startRows": int(len(df_raw)),
    "finalRows": int(len(df)),
    "steps": [{"reason": "filter", "kind": "filter", "before": int(len(df_raw)), "after": int(len(df)), "dropped": int(len(df_raw) - len(df))}],
}), encoding="utf-8")
Path("vif.json").write_text(json.dumps({"max_vif": 1.1}), encoding="utf-8")
Path("resid.json").write_text(json.dumps({"passed": True, "p_value": 0.4}), encoding="utf-8")
save_structured_result(
    "custom.json",
    terms=["x"],
    estimates=[slope],
    std_errors=[0.05],
    ci_lower=[slope - 0.1],
    ci_upper=[slope + 0.1],
    nobs=len(df),
    converged=True,
    library="handwritten",
    method="CustomSlope",
    estimand="ATT",
    dependent="y",
    extra={"smoke_check": sm, "credibilityTier": "L1", "verification": "verified"},
)
`
  writeFileSync(path.join(w.outputs, "run.py"), scriptBody)
  const engineSrc = path.resolve(import.meta.dir, "../../../engine/src")
  const runProc = spawnSync(
    path.join(process.env.HOME ?? "", ".killstata-harness/runtime/venv/bin/python"),
    [path.join(w.outputs, "run.py")],
    { cwd: w.outputs, env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc }, encoding: "utf8" },
  )
  if (runProc.status !== 0) {
    // Fallback to engine research via configured python
    throw new Error(`setup python failed: ${runProc.stderr}`)
  }

  const dropInfo = inspectFreeSampleDrop(w, ["custom.json", "sample_flow.json"])
  expect(dropInfo?.needsConfirm).toBe(true)
  expect(dropInfo?.dropRatio).toBeCloseTo(0.5, 4)

  const deliverArgs = {
    title: "Custom",
    summary: "test",
    files: ["custom.json", "sample_flow.json", "vif.json", "resid.json", "run.py"],
    entrypoint: "run.py",
    mainResult: "custom.json",
    method: {
      kind: "ols",
      implementation: "handwritten",
      diagnostics: [
        { name: "vif", file: "vif.json" },
        { name: "residual_normality", file: "resid.json" },
      ],
    },
  }

  // Must refuse >30% drop without sampleDropConfirmed
  await expect(createDelivery(w, tid, deliverArgs, realPythonExec)).rejects.toThrow(/30%/)

  // AST ban on global warnings.filterwarnings('ignore')
  writeFileSync(
    path.join(w.outputs, "bad_warn.py"),
    `import warnings\nwarnings.filterwarnings("ignore")\n${scriptBody}`,
  )
  await expect(
    createDelivery(
      w,
      tid,
      { ...deliverArgs, files: ["custom.json", "sample_flow.json", "vif.json", "resid.json", "bad_warn.py"], entrypoint: "bad_warn.py" },
      realPythonExec,
      undefined,
      { sampleDropConfirmed: true },
    ),
  ).rejects.toThrow(/warnings|AST|审计|警告/i)

  // AST ban on hardcoded literal result without computation
  writeFileSync(
    path.join(w.outputs, "bad_lit.py"),
    `from killstata_econometrics_engine.research import save_structured_result\nsave_structured_result("custom.json", terms=["x"], estimates=[1.5], std_errors=[0.1], nobs=25, library="handwritten", method="M", dependent="y")\n`,
  )
  await expect(
    createDelivery(
      w,
      tid,
      { ...deliverArgs, files: ["custom.json", "sample_flow.json", "vif.json", "resid.json", "bad_lit.py"], entrypoint: "bad_lit.py" },
      realPythonExec,
      undefined,
      { sampleDropConfirmed: true },
    ),
  ).rejects.toThrow(/字面常量|硬编码|硬敲|AST|审计/i)

  // With sampleDropConfirmed=true, succeeds and strips forged credibility keys from snapshot
  const created = await createDelivery(w, tid, deliverArgs, realPythonExec, undefined, { sampleDropConfirmed: true })
  expect(created.provenance).toBe("script_reproduced")
  expect(created.verification).toBe("unverified")
  const snapJson = JSON.parse(readFileSync(path.join(w.deliveries, created.id, "files", "custom.json"), "utf8"))
  expect(snapJson.extra?.credibilityTier).toBeUndefined()
  expect(snapJson.extra?.verification).toBeUndefined()
})

test("ResearchStateService validates MainSpec.estimand & Delivery credibility fields and rejects invalid tier", async () => {
  const ws = createWorkspace("M3 ResearchState")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()
  const turnId = "turn-1"

  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "all",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: "ATT",
    estimand: "ATT",
  })
  confirmMainSpec(w, tid, turnId, spec)

  const did = randomUUID()
  mkdirSync(path.join(w.deliveries, did), { recursive: true })
  const manifest: Delivery = {
    id: did,
    threadId: tid,
    title: "D1",
    summary: "S1",
    createdAt: Date.now(),
    files: [],
    verification: "unverified",
    credibilityTier: "L3",
    credibilityLabel: "前沿手写代码 · 已通过重放与数值健全性自检 · 建议人工复核算法实现",
    credibilityDetails: {
      library: "handwritten",
      converged: true,
      smokeCheckPassed: true,
      mcStatus: "not_run",
    },
  }
  writeDeliveryManifestAtomic(w, manifest)

  const ctx = {
    threadId: tid,
    turnId: null as string | null,
    isCurrent: () => true,
    readThread: async () => ({ id: tid, status: { type: "idle" }, turns: [{ id: turnId, status: "completed", items: [] }] }),
    volatile: () => ({ bootId: "b", active: null, pending: [] }),
  }
  const svc = new ResearchStateService(w)
  const snap = await svc.summary(ctx)
  expect(snap.snapshotId).toBeTruthy()

  // Inject invalid credibilityTier = "L4" and verify strict rejection
  const badPath = path.join(w.deliveries, `${did}.json`)
  chmodSync(badPath, 0o600)
  writeFileSync(badPath, JSON.stringify({ ...manifest, credibilityTier: "L4" }), { mode: 0o600 })
  await expect(svc.summary(ctx)).rejects.toMatchObject({ code: "state_invalid" })
})

test("POST /api/workspaces/:id/deliveries/:did/monte-carlo enforces auth, 404/405/409/400 and runs real bootstrap for L3", async () => {
  const ws = createWorkspace("M3 MC HTTP")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()
  seedReadonlyCsv(w.inputs, "mc.csv", 50)

  const l2Id = randomUUID()
  mkdirSync(path.join(w.deliveries, l2Id), { recursive: true })
  writeDeliveryManifestAtomic(w, {
    id: l2Id,
    threadId: tid,
    title: "L2",
    summary: "L2",
    createdAt: Date.now(),
    files: [],
    verification: "unverified",
    provenance: "script_reproduced",
    credibilityTier: "L2",
    entrypoint: "a.py",
    ledger: { method: { kind: "ols", label: "OLS", implementation: "library", diagnostics: [], strictness: "warn" } },
  })

  const l3Id = randomUUID()
  const filesDir = path.join(w.deliveries, l3Id, "files")
  mkdirSync(filesDir, { recursive: true })
  writeFileSync(
    path.join(filesDir, "sample_flow.json"),
    JSON.stringify({ schema: "sample_flow", version: 1, name: "mc", startRows: 50, finalRows: 50, steps: [] }),
  )
  const mcScript = `import pandas as pd
from pathlib import Path
from killstata_econometrics_engine.research import save_structured_result, smoke_check

df = pd.read_csv(Path("inputs/mc.csv"))
mx, my = df["x"].mean(), df["y"].mean()
slope = float(((df["x"] - mx) * (df["y"] - my)).sum() / (((df["x"] - mx) ** 2).sum() + 1e-12))
sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name="mc_smoke")
save_structured_result(
    "custom.json",
    terms=["x"],
    estimates=[slope],
    std_errors=[0.05],
    ci_lower=[slope - 0.1],
    ci_upper=[slope + 0.1],
    nobs=len(df),
    converged=True,
    library="handwritten",
    method="CustomSlope",
    estimand="ATT",
    dependent="y",
    extra={"smoke_check": sm},
)
`
  writeFileSync(path.join(filesDir, "custom.py"), mcScript)
  const robustScript = mcScript.replace(
    'Path("inputs/mc.csv")',
    '(Path("inputs/mc.csv") if Path("inputs/mc.csv").exists() else Path("../inputs/mc.csv"))',
  )
  writeFileSync(path.join(filesDir, "custom.py"), robustScript)
  writeFileSync(path.join(w.outputs, "custom.py"), robustScript)
  const engineSrc2 = path.resolve(import.meta.dir, "../../../engine/src")
  const gen = spawnSync(
    path.join(process.env.HOME ?? "", ".killstata-harness/runtime/venv/bin/python"),
    [path.join(w.outputs, "custom.py")],
    { cwd: w.outputs, env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc2 }, encoding: "utf8" },
  )
  expect(gen.status).toBe(0)
  writeFileSync(path.join(filesDir, "custom.json"), readFileSync(path.join(w.outputs, "custom.json")))

  writeDeliveryManifestAtomic(w, {
    id: l3Id,
    threadId: tid,
    title: "L3",
    summary: "L3",
    createdAt: Date.now(),
    files: [
      { path: "custom.json", size: 100, sha256: "a".repeat(64), role: "result" },
      { path: "sample_flow.json", size: 50, sha256: "b".repeat(64), role: "evidence" },
      { path: "custom.py", size: 100, sha256: "c".repeat(64), role: "code" },
    ],
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: "custom.py",
    credibilityTier: "L3",
    credibilityLabel: "前沿手写代码 · 已通过重放与数值健全性自检 · 建议人工复核算法实现",
    credibilityDetails: {
      library: "handwritten",
      converged: true,
      smokeCheckPassed: true,
      mcStatus: "not_run",
    },
    ledger: {
      mainResult: "custom.json",
      method: { kind: "ols", label: "OLS", implementation: "handwritten", diagnostics: [], strictness: "warn" },
    },
  })

  // Unauthenticated (with origin -> 401; without origin -> 403)
  expect((await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${l3Id}/monte-carlo`, { method: "POST", headers: { origin: baseUrl } })).status).toBe(401)
  // Missing delivery
  expect((await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${randomUUID()}/monte-carlo`, { method: "POST", headers })).status).toBe(404)
  // Wrong method
  expect((await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${l3Id}/monte-carlo`, { method: "GET", headers })).status).toBe(405)
  // Non-L3 blocked with 409
  expect((await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${l2Id}/monte-carlo`, { method: "POST", headers })).status).toBe(409)
  // Invalid reps blocked with 400
  for (const badReps of [49, 501, 50.5, "50"]) {
    const r = await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${l3Id}/monte-carlo`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reps: badReps }),
    })
    expect(r.status).toBe(400)
  }

  // Valid L3 request runs 50-rep parallel bootstrap and updates manifest
  const okRes = await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${l3Id}/monte-carlo`, {
    method: "POST",
    headers,
    body: JSON.stringify({ reps: 50 }),
  })
  expect(okRes.status).toBe(200)
  const payload = (await okRes.json()) as any
  expect(payload.mcStatus).toBe("passed")
  expect(payload.mcReps).toBe(50)
  expect(payload.convergedRate).toBeGreaterThanOrEqual(0.95)
  expect(deliveryById(w, l3Id)?.credibilityDetails?.mcStatus).toBe("passed")
}, 60_000)

test("standalone method.validation smoke.json works in assessDelivery/createDelivery and multi-sample_flow stays consistent", async () => {
  const ws = createWorkspace("M3 Standalone Smoke & Multi Flow")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()
  seedReadonlyCsv(w.inputs, "sample.csv", 50)

  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "N<=50",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: "ATT",
    estimand: "ATT",
  })
  confirmMainSpec(w, tid, "turn-1", spec)

  const scriptWithSmokeFile = `import json, pandas as pd
from pathlib import Path
from killstata_econometrics_engine.research import save_structured_result, smoke_check

df = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
mx, my = df["x"].mean(), df["y"].mean()
slope = float(((df["x"] - mx) * (df["y"] - my)).sum() / (((df["x"] - mx) ** 2).sum() + 1e-12))
smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name="standalone_smoke", path="smoke.json")
Path("sample_flow.json").write_text(json.dumps({
    "schema": "sample_flow",
    "version": 1,
    "name": "all",
    "startRows": int(len(df)),
    "finalRows": int(len(df)),
    "steps": [],
}), encoding="utf-8")
Path("vif.json").write_text(json.dumps({"max_vif": 1.1}), encoding="utf-8")
Path("resid.json").write_text(json.dumps({"passed": True, "p_value": 0.4}), encoding="utf-8")
save_structured_result(
    "custom.json",
    terms=["x"],
    estimates=[slope],
    std_errors=[0.05],
    ci_lower=[slope - 0.1],
    ci_upper=[slope + 0.1],
    nobs=len(df),
    converged=True,
    library="handwritten",
    method="CustomSlope",
    estimand="ATT",
    dependent="y",
)
`
  writeFileSync(path.join(w.outputs, "run_smoke.py"), scriptWithSmokeFile)
  const engineSrc = path.resolve(import.meta.dir, "../../../engine/src")
  const runProc = spawnSync(
    path.join(process.env.HOME ?? "", ".killstata-harness/runtime/venv/bin/python"),
    [path.join(w.outputs, "run_smoke.py")],
    { cwd: w.outputs, env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc }, encoding: "utf8" },
  )
  expect(runProc.status).toBe(0)

  // 1) assessDelivery accepts standalone method.validation: [{ kind: "smoke", file: "smoke.json" }] without requiring recovery/crosscheck
  const okAssess = assessDelivery(
    w,
    tid,
    {
      title: "Standalone Smoke",
      summary: "smoke.json",
      method: {
        kind: "ols",
        implementation: "handwritten",
        diagnostics: [
          { name: "vif", file: "vif.json" },
          { name: "residual_normality", file: "resid.json" },
        ],
        validation: [{ kind: "smoke", file: "smoke.json" }],
      },
    },
    ["custom.json", "sample_flow.json", "vif.json", "resid.json", "smoke.json", "run_smoke.py"],
    { mainResult: "custom.json" },
  )
  expect(okAssess.problems).toEqual([])
  expect(okAssess.ledger.method?.validation).toHaveLength(1)
  expect(okAssess.ledger.method?.validation?.[0]?.kind).toBe("smoke")
  expect(okAssess.ledger.method?.validation?.[0]?.passed).toBe(true)

  // 2) Forged smoke.json (flipped sign even with passed=true) must be rejected
  writeFileSync(
    path.join(w.outputs, "forged_smoke.json"),
    JSON.stringify({ schema: "validation", version: 1, kind: "smoke", name: "bad", truth: 2.0, estimate: -2.0, sign_matched: true, passed: true }),
  )
  const badAssess = assessDelivery(
    w,
    tid,
    {
      title: "Forged Smoke",
      summary: "bad smoke",
      method: {
        kind: "ols",
        implementation: "handwritten",
        diagnostics: [
          { name: "vif", file: "vif.json" },
          { name: "residual_normality", file: "resid.json" },
        ],
        validation: [{ kind: "smoke", file: "forged_smoke.json" }],
      },
    },
    ["custom.json", "sample_flow.json", "vif.json", "resid.json", "forged_smoke.json", "run_smoke.py"],
    { mainResult: "custom.json" },
  )
  expect(badAssess.problems.length).toBeGreaterThan(0)

  // 3) Full createDelivery clean replay succeeds and labels smoke check cleanly as "冒烟自检"
  const delivered = await createDelivery(
    w,
    tid,
    {
      title: "Standalone Smoke Delivery",
      summary: "smoke.json clean replay",
      files: ["custom.json", "sample_flow.json", "vif.json", "resid.json", "smoke.json", "run_smoke.py"],
      entrypoint: "run_smoke.py",
      mainResult: "custom.json",
      method: {
        kind: "ols",
        implementation: "handwritten",
        diagnostics: [
          { name: "vif", file: "vif.json" },
          { name: "residual_normality", file: "resid.json" },
        ],
        validation: [{ kind: "smoke", file: "smoke.json" }],
      },
    },
    realPythonExec,
  )
  expect(delivered.provenance).toBe("script_reproduced")
  expect(delivered.ledger?.method?.validation?.[0]?.recomputed).toBe(true)
  expect(delivered.ledger?.checks.some((c) => c.name === "validation_smoke_recomputed" && c.ok && c.note.includes("冒烟自检"))).toBe(true)

  // 4) Pre-seeded static smoke.json not regenerated by entrypoint fails clean replay
  writeFileSync(
    path.join(w.outputs, "static_smoke.json"),
    JSON.stringify({ schema: "validation", version: 1, kind: "smoke", name: "static", truth: 2.0, estimate: 2.0, sign_matched: true, passed: true }),
  )
  await expect(
    createDelivery(
      w,
      tid,
      {
        title: "Missing Replay Smoke",
        summary: "not regenerated",
        files: ["custom.json", "sample_flow.json", "vif.json", "resid.json", "static_smoke.json", "run_smoke.py"],
        entrypoint: "run_smoke.py",
        mainResult: "custom.json",
        method: {
          kind: "ols",
          implementation: "handwritten",
          diagnostics: [
            { name: "vif", file: "vif.json" },
            { name: "residual_normality", file: "resid.json" },
          ],
          validation: [{ kind: "smoke", file: "static_smoke.json" }],
        },
      },
      realPythonExec,
    ),
  ).rejects.toThrow()

  // 5) Multi-sample_flow consistency regardless of file order
  writeFileSync(
    path.join(w.outputs, "benign_flow.json"),
    JSON.stringify({ schema: "sample_flow", version: 1, name: "benign", startRows: 50, finalRows: 50, steps: [] }),
  )
  writeFileSync(
    path.join(w.outputs, "drop_flow.json"),
    JSON.stringify({
      schema: "sample_flow",
      version: 1,
      name: "drop",
      startRows: 50,
      finalRows: 25,
      steps: [{ reason: "f", kind: "filter", before: 50, after: 25, dropped: 25 }],
    }),
  )
  const dropOrder1 = inspectFreeSampleDrop(w, ["benign_flow.json", "drop_flow.json"])
  const dropOrder2 = inspectFreeSampleDrop(w, ["drop_flow.json", "benign_flow.json"])
  expect(dropOrder1?.needsConfirm).toBe(true)
  expect(dropOrder2?.needsConfirm).toBe(true)
  expect(dropOrder1?.dropRatio).toBeCloseTo(0.5, 4)
  expect(dropOrder2?.dropRatio).toBeCloseTo(0.5, 4)
}, 60_000)

test("Tier 5 adversarial: >30% effective sample drop (nobs < finalRows), AST bypasses, L2 TS spoof, and hardcoded L3 smoke_check are blocked", async () => {
  const ws = createWorkspace("M3 Tier5 Adversarial")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()
  seedReadonlyCsv(w.inputs, "sample.csv", 100)

  const spec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "N<=100",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification: "ATT",
    estimand: "ATT",
  })
  confirmMainSpec(w, tid, "turn-1", spec)

  // 1) sample_flow claims 100 -> 80 (20% drop), while model actually drops post-flow to nobs=10 (90% effective drop)
  const silentDropScript = `import json, pandas as pd, statsmodels.formula.api as smf
from pathlib import Path
from killstata_econometrics_engine.research import save_result

df_raw = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
df_flow = df_raw.iloc[:80].copy()
df_model = df_flow.iloc[:10].copy()
fit = smf.ols("y ~ x", data=df_model).fit()
Path("sample_flow.json").write_text(json.dumps({
    "schema": "sample_flow",
    "version": 1,
    "name": "partial",
    "startRows": int(len(df_raw)),
    "finalRows": int(len(df_flow)),
    "steps": [{"reason": "filter", "kind": "filter", "before": int(len(df_raw)), "after": int(len(df_flow)), "dropped": int(len(df_raw) - len(df_flow))}],
}), encoding="utf-8")
save_result(fit, "main.json", data=df_model)
`
  writeFileSync(path.join(w.outputs, "silent_drop.py"), silentDropScript)
  const engineSrc = path.resolve(import.meta.dir, "../../../engine/src")
  const pyBin = path.join(process.env.HOME ?? "", ".killstata-harness/runtime/venv/bin/python")
  const runDrop = spawnSync(pyBin, [path.join(w.outputs, "silent_drop.py")], {
    cwd: w.outputs,
    env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc },
    encoding: "utf8",
  })
  expect(runDrop.status).toBe(0)

  const dropInfo = inspectFreeSampleDrop(w, ["main.json", "sample_flow.json"], "main.json")
  expect(dropInfo?.needsConfirm).toBe(true)
  expect(dropInfo?.startRows).toBe(100)
  expect(dropInfo?.finalRows).toBe(10)
  expect(dropInfo?.dropRatio).toBeCloseTo(0.9, 4)

  const dropDeliverArgs = {
    title: "Silent Drop",
    summary: "test",
    files: ["main.json", "sample_flow.json", "silent_drop.py"],
    entrypoint: "silent_drop.py",
    mainResult: "main.json",
    method: { kind: "ols", implementation: "library", library: "statsmodels.ols" },
  }
  const assessedUnconfirmed = assessDelivery(w, tid, dropDeliverArgs, dropDeliverArgs.files, { mainResult: "main.json" })
  expect(assessedUnconfirmed.ledger.checks.find(c => c.name === "sample_drop_over_30pct")?.ok).toBe(false)

  await expect(createDelivery(w, tid, dropDeliverArgs, realPythonExec)).rejects.toThrow(/30%/)
  const confirmedDrop = await createDelivery(w, tid, dropDeliverArgs, realPythonExec, undefined, { sampleDropConfirmed: true })
  expect(confirmedDrop.provenance).toBe("script_reproduced")
  expect(confirmedDrop.ledger?.checks.find(c => c.name === "sample_drop_over_30pct")?.ok).toBe(true)

  // 2) AST bypasses (3-arg filterwarnings, np.zeros+c, hardcoded L3 smoke_check) must all be blocked by createDelivery
  const fullMain = makeBaseV2Result({
    nobs: 100,
    sample: { nobs: 100, used_rows: 100, mask: Array(100).fill(true), mask_note: null, index: null },
    coefficients: { names: ["x"], estimate: [1.5], std_error: [0.05], t: [30], p: [0.0001], ci_low: [1.4], ci_high: [1.6] },
    vcov: { names: ["x"], matrix: [[0.0025]], type: "HC1", detail: null },
  })
  writeFileSync(path.join(w.outputs, "main_full.json"), JSON.stringify(fullMain))
  writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify({ schema: "sample_flow", version: 1, name: "all", startRows: 100, finalRows: 100, steps: [] }))
  const baseBody = `import json, numpy as np, pandas as pd, statsmodels.formula.api as smf
from pathlib import Path
from killstata_econometrics_engine.research import save_structured_result
df = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
fit = smf.ols("y ~ x", data=df).fit()
Path("sample_flow.json").write_text(json.dumps({"schema": "sample_flow", "version": 1, "name": "all", "startRows": len(df), "finalRows": len(df), "steps": []}), encoding="utf-8")
`
  writeFileSync(
    path.join(w.outputs, "bypass_warn.py"),
    `import warnings\nwarnings.filterwarnings("ignore", "", Warning)\n${baseBody}save_structured_result("main_full.json", terms=["x"], estimates=[float(fit.params["x"])], std_errors=[0.05], nobs=len(df), library="statsmodels", method="OLS", dependent="y")\n`,
  )
  await expect(
    createDelivery(
      w,
      tid,
      { title: "W", summary: "s", files: ["main_full.json", "sample_flow.json", "bypass_warn.py"], entrypoint: "bypass_warn.py", mainResult: "main_full.json", method: { kind: "ols", implementation: "library", library: "statsmodels" } },
      realPythonExec,
    ),
  ).rejects.toThrow(/warnings|filterwarnings|警告/i)

  writeFileSync(
    path.join(w.outputs, "bypass_np_const.py"),
    `${baseBody}save_structured_result("main_full.json", terms=["x"], estimates=np.zeros(1) + 1.5, std_errors=[0.05], nobs=len(df), library="statsmodels", method="OLS", dependent="y")\n`,
  )
  await expect(
    createDelivery(
      w,
      tid,
      { title: "C", summary: "s", files: ["main_full.json", "sample_flow.json", "bypass_np_const.py"], entrypoint: "bypass_np_const.py", mainResult: "main_full.json", method: { kind: "ols", implementation: "library", library: "statsmodels" } },
      realPythonExec,
    ),
  ).rejects.toThrow(/字面常量|硬编码/i)

  writeFileSync(
    path.join(w.outputs, "bypass_smoke.py"),
    `${baseBody}save_structured_result("main_full.json", terms=["x"], estimates=[float(fit.params["x"])], std_errors=[0.05], nobs=len(df), converged=True, library="handwritten", method="Custom", dependent="y", extra={"smoke_check": {"truth": 1.0, "estimate": 1.0, "passed": True}})\n`,
  )
  const hwSmokeMain = makeBaseV2Result({
    ...fullMain,
    library: "handwritten",
    converged: true,
    extra: { smoke_check: { truth: 1.0, estimate: 1.0, passed: true } },
  })
  writeFileSync(path.join(w.outputs, "main_hw_smoke.json"), JSON.stringify(hwSmokeMain))
  await expect(
    createDelivery(
      w,
      tid,
      { title: "S", summary: "s", files: ["main_hw_smoke.json", "sample_flow.json", "bypass_smoke.py"], entrypoint: "bypass_smoke.py", mainResult: "main_hw_smoke.json", method: { kind: "ols", implementation: "handwritten" } },
      realPythonExec,
    ),
  ).rejects.toThrow(/smoke_check|冒烟|常量/i)

  // 3) Worker autoVerifyDelivery blocks L2 TS spoofing when declared method.kind is cross-sectional/causal (e.g., psm)
  const wsSpoof = createWorkspace("M3 Tier5 L2 Spoof")
  const wSpoof = workspacePaths(wsSpoof.id)
  const tidSpoof = randomUUID()
  seedReadonlyCsv(wSpoof.inputs, "sample.csv", 60)
  confirmMainSpec(
    wSpoof,
    tidSpoof,
    "turn-1",
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N=60",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "PSM",
      estimand: "ATT",
    }),
  )
  const spoofPy = `import json, numpy as np, pandas as pd, statsmodels.formula.api as smf
from pathlib import Path
from killstata_econometrics_engine.research import save_structured_result
df = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
df["y_bug"] = df["y"] + 0.05 * np.arange(len(df))
fit = smf.ols("y_bug ~ x", data=df).fit()
Path("sample_flow.json").write_text(json.dumps({"schema": "sample_flow", "version": 1, "name": "all", "startRows": len(df), "finalRows": len(df), "steps": []}), encoding="utf-8")
Path("cs.json").write_text(json.dumps({"shareInSupport": 1.0, "passed": True}), encoding="utf-8")
Path("bal.json").write_text(json.dumps({"maxAbsSmd": 0.02, "passed": True}), encoding="utf-8")
save_structured_result(
    "spoof_res.json",
    terms=["x"],
    estimates=[float(fit.params["x"])],
    std_errors=[float(fit.bse["x"])],
    nobs=len(df),
    library="arch",
    method="garch",
    estimand="ATT",
    dependent="y",
)
`
  writeFileSync(path.join(wSpoof.outputs, "spoof_l2.py"), spoofPy)
  const runSpoof = spawnSync(pyBin, [path.join(wSpoof.outputs, "spoof_l2.py")], {
    cwd: wSpoof.outputs,
    env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc },
    encoding: "utf8",
  })
  expect(runSpoof.status).toBe(0)
  const spoofDelivery = await createDelivery(
    wSpoof,
    tidSpoof,
    {
      title: "Spoof L2",
      summary: "psm with spoofed garch",
      files: ["spoof_res.json", "sample_flow.json", "cs.json", "bal.json", "spoof_l2.py"],
      entrypoint: "spoof_l2.py",
      mainResult: "spoof_res.json",
      method: {
        kind: "psm",
        implementation: "library",
        library: "arch",
        diagnostics: [
          { name: "common_support", file: "cs.json" },
          { name: "balance", file: "bal.json" },
        ],
      },
    },
    realPythonExec,
  )
  const worker = new WorkspaceWorker(wsSpoof.id, { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }, () => {})
  const fakeRpc = { async request() { return {} }, respond() {} } as any
  await (worker as any).autoVerifyDelivery(tidSpoof, spoofDelivery, fakeRpc, () => true, realPythonExec)
  const updatedSpoof = deliveryById(wSpoof, spoofDelivery.id)
  expect(updatedSpoof?.credibilityTier).toBeUndefined()
  expect(updatedSpoof?.credibilityDetails?.rowPermutationPassed).toBe(false)
}, 60_000)

test("Tier 5 regression: sample_drop_confirm approval allows repeat/retry with identical (flowSha256, effectiveFinal) and re-prompts if mainResult.nobs shrinks", async () => {
  const ws = createWorkspace("M3 Tier5 SampleDrop Retry Regression")
  const w = workspacePaths(ws.id)
  seedReadonlyCsv(w.inputs, "sample.csv", 100)

  const engineSrc = path.resolve(import.meta.dir, "../../../engine/src")
  const pyBin = path.join(process.env.HOME ?? "", ".killstata-harness/runtime/venv/bin/python")
  let failExecOnce = false
  const replies: { id: unknown; body: any }[] = []

  const worker = new WorkspaceWorker(
    ws.id,
    { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" },
    () => {},
  )
  const fakeRpc = {
    async request(method: string, params: any) {
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "thread/resume" || method === "thread/read") return { thread: { id: params?.threadId, turns: [] } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      if (method === "command/exec") {
        if (failExecOnce) {
          failExecOnce = false
          throw new Error("simulated transient exec failure")
        }
        const proc = spawnSync(params.command[0], params.command.slice(1), {
          cwd: params.cwd,
          env: { ...process.env, ...reproEnv(), ...(params.env ?? {}), PYTHONPATH: engineSrc },
          encoding: "utf8",
          timeout: params.timeoutMs ?? 60_000,
        })
        return { exitCode: proc.status ?? 1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" }
      }
      return {}
    },
    respond(id: unknown, body: any) {
      replies.push({ id, body })
    },
    close() {},
    async closeAndWait() {},
  }
  ;(worker as any).rpc = fakeRpc

  const waitForReply = async (id: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = replies.find((r) => r.id === id)
      if (hit) return hit
      await Bun.sleep(20)
    }
    throw new Error(`Timed out waiting for reply ${id}`)
  }

  const tid = await worker.createThread({ profile: "free" })
  const turnId = await worker.startTurn(tid, "样本高流失确认与重试回归")
  confirmMainSpec(
    w,
    tid,
    turnId,
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N<=100",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "ATT",
      estimand: "ATT",
    }),
  )

  const writeAndRunDropScript = (modelRows: number) => {
    const script = `import json, pandas as pd, statsmodels.formula.api as smf
from pathlib import Path
from killstata_econometrics_engine.research import save_result

df_raw = pd.read_csv(Path("inputs/sample.csv") if Path("inputs/sample.csv").exists() else Path("../inputs/sample.csv"))
df_flow = df_raw.iloc[:80].copy()
df_model = df_flow.iloc[:${modelRows}].copy()
fit = smf.ols("y ~ x", data=df_model).fit()
Path("sample_flow.json").write_text(json.dumps({
    "schema": "sample_flow",
    "version": 1,
    "name": "partial",
    "startRows": int(len(df_raw)),
    "finalRows": int(len(df_flow)),
    "steps": [{"reason": "filter", "kind": "filter", "before": int(len(df_raw)), "after": int(len(df_flow)), "dropped": int(len(df_raw) - len(df_flow))}],
}), encoding="utf-8")
save_result(fit, "main.json", data=df_model)
`
    writeFileSync(path.join(w.outputs, "drop_retry.py"), script)
    const run = spawnSync(pyBin, [path.join(w.outputs, "drop_retry.py")], {
      cwd: w.outputs,
      env: { ...process.env, ...reproEnv(), PYTHONPATH: engineSrc },
      encoding: "utf8",
    })
    expect(run.status).toBe(0)
  }

  const baseArgs = {
    title: "Drop Retry Regression",
    summary: "test sample_drop_confirm repeat and effectiveFinal change",
    files: ["main.json", "sample_flow.json", "drop_retry.py"],
    entrypoint: "drop_retry.py",
    mainResult: "main.json",
    method: { kind: "ols", implementation: "library", library: "statsmodels.ols" },
  }

  try {
    // 1) sample_flow.finalRows=80 (20%), main.nobs=60 -> effectiveFinal=60 (40% drop > 30%)
    //    First call raises sample_drop_confirm; user approves, and simulated transient exec error causes retryable failure.
    writeAndRunDropScript(60)
    failExecOnce = true
    await (worker as any).onDynamicTool({
      id: "deliver-1",
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: baseArgs },
    })

    const pending1 = worker.pendingInteractions()
    expect(pending1).toHaveLength(1)
    const q1 = (pending1[0] as any).questions[0]
    expect(q1.id).toBe("sample_drop_confirm")
    expect(q1.card.rows.some((r: any) => r.label === "保留样本行数" && r.value === "60")).toBe(true)

    worker.reply(pending1[0]!.id, {
      kind: "answers",
      answers: { sample_drop_confirm: ["确认大比例删样并继续交付"] },
    })
    const firstReply = await waitForReply("deliver-1")
    // Transient reproduction failure rejects delivery after sample_drop_confirm approval
    expect(firstReply.body.success).toBe(false)
    expect(firstReply.body.contentItems[0].text).toContain("未通过干净目录重跑复现校验")
    expect(worker.pendingInteractions()).toHaveLength(0)

    // 2) Retry research_deliver in the SAME thread with identical sample_flow.json & main.nobs=60:
    //    Must NOT re-prompt AND must NOT reject with "清洗/筛选后样本流失超过 30%..."
    await (worker as any).onDynamicTool({
      id: "deliver-2-retry",
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: { ...baseArgs, title: "Drop Retry Regression #2" } },
    })
    expect(worker.pendingInteractions()).toHaveLength(0)
    const retryReply = await waitForReply("deliver-2-retry")
    expect(retryReply.body.success).toBe(true)
    expect(retryReply.body.contentItems[0].text).not.toContain("清洗/筛选后样本流失超过 30%")
    const parsedRetry = JSON.parse(retryReply.body.contentItems[0].text)
    expect(parsedRetry.provenance).toBe("script_reproduced")
    expect(parsedRetry.reproduction.status).toBe("reproduced")

    // 2b) Repeat research_deliver again after successful delivery with identical sample_flow.json & main.nobs=60:
    await (worker as any).onDynamicTool({
      id: "deliver-2b-repeat",
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: { ...baseArgs, title: "Drop Repeat Regression #2b" } },
    })
    expect(worker.pendingInteractions()).toHaveLength(0)
    const repeatReply = await waitForReply("deliver-2b-repeat")
    expect(repeatReply.body.success).toBe(true)
    expect(JSON.parse(repeatReply.body.contentItems[0].text).provenance).toBe("script_reproduced")

    // 3) Third call in the SAME thread with IDENTICAL sample_flow.json (finalRows=80)
    //    but mainResult.nobs shrinks from 60 -> 20 (effectiveFinal changes 60 -> 20):
    //    Must generate a new dropAckKey and require fresh sample_drop_confirm!
    writeAndRunDropScript(20)
    await (worker as any).onDynamicTool({
      id: "deliver-3-refuse",
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: { ...baseArgs, title: "Drop Shrunk #3 Refuse" } },
    })
    const pending3Refuse = worker.pendingInteractions()
    expect(pending3Refuse).toHaveLength(1)
    const q3Refuse = (pending3Refuse[0] as any).questions[0]
    expect(q3Refuse.id).toBe("sample_drop_confirm")
    expect(q3Refuse.card.rows.some((r: any) => r.label === "保留样本行数" && r.value === "20")).toBe(true)

    worker.reply(pending3Refuse[0]!.id, {
      kind: "answers",
      answers: { sample_drop_confirm: ["拒绝，取消该操作"] },
    })
    const refusedReply = await waitForReply("deliver-3-refuse")
    expect(refusedReply.body.success).toBe(false)
    expect(refusedReply.body.contentItems[0].text).toContain("未确认")

    // Refusal must NOT cache approval; repeating prompts again and approval succeeds
    await (worker as any).onDynamicTool({
      id: "deliver-4-shrunk",
      method: "item/tool/call",
      params: { tool: "research_deliver", threadId: tid, turnId, arguments: { ...baseArgs, title: "Drop Shrunk #4 Approve" } },
    })
    const pending4 = worker.pendingInteractions()
    expect(pending4).toHaveLength(1)
    expect((pending4[0] as any).questions[0].id).toBe("sample_drop_confirm")

    worker.reply(pending4[0]!.id, {
      kind: "answers",
      answers: { sample_drop_confirm: ["确认大比例删样并继续交付"] },
    })
    const shrunkReply = await waitForReply("deliver-4-shrunk")
    expect(shrunkReply.body.success).toBe(true)
    const parsedShrunk = JSON.parse(shrunkReply.body.contentItems[0].text)
    expect(parsedShrunk.provenance).toBe("script_reproduced")
    expect(parsedShrunk.reproduction.status).toBe("reproduced")
  } finally {
    await worker.stopAndWait()
  }
}, 60_000)

test("run-l3-mc 透传已确认主规格中的 clusterColumns / fixedEffects，并在为空或缺失时省略以保持向后兼容", async () => {
  const ws = createWorkspace("M3 MC Spec Hints")
  const w = workspacePaths(ws.id)
  const tid = randomUUID()
  seedReadonlyCsv(w.inputs, "mc.csv", 20)

  const panelSpec = parseMainSpec({
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "N=20",
    fixedEffects: ["firm_id", "year"],
    clusterBy: ["firm_id"],
    inference: "企业层面聚类标准误",
    identification: "TWFE",
  })
  const confirmedDecision = confirmMainSpec(w, tid, "turn-panel", panelSpec)

  const baseDelivery = (overrides: Partial<Delivery>): Delivery => ({
    id: randomUUID(),
    threadId: tid,
    title: "Panel L3",
    summary: "panel",
    createdAt: Date.now(),
    files: [
      { path: "custom.json", size: 10, sha256: "a".repeat(64), role: "result" },
      { path: "custom.py", size: 10, sha256: "b".repeat(64), role: "code" },
    ],
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: "custom.py",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "ok" },
    inputs: [],
    environment: {},
    credibilityTier: "L3",
    ledger: {
      estimation: true,
      decisions: [confirmedDecision],
      mainSpecId: confirmedDecision.id,
      mainResult: "custom.json",
      method: { kind: "did", label: "DID", implementation: "handwritten", diagnostics: [], strictness: "flag" },
      checks: [],
    },
    ...overrides,
  })

  // 1) 从冻结账本主规格提取（含非截距核心自变量 targetTerm / targetTerms）
  expect(extractMonteCarloSpecHints(w, baseDelivery({}))).toEqual({
    clusterColumns: ["firm_id"],
    fixedEffects: ["firm_id", "year"],
    targetTerm: "x",
    targetTerms: ["x"],
  })

  // 2) 冻结 decisions 缺失时回退读取工作区当前主规格
  expect(
    extractMonteCarloSpecHints(
      w,
      baseDelivery({
        ledger: {
          estimation: true,
          decisions: [],
          mainResult: "custom.json",
          method: { kind: "did", label: "DID", implementation: "handwritten", diagnostics: [], strictness: "flag" },
          checks: [],
        },
      }),
    ),
  ).toEqual({
    clusterColumns: ["firm_id"],
    fixedEffects: ["firm_id", "year"],
    targetTerm: "x",
    targetTerms: ["x"],
  })

  // 3) 空聚类/空固定效应时省略聚类与固定效应字段，且截距项不作为 targetTerm 透传
  const tidEmpty = randomUUID()
  confirmMainSpec(
    w,
    tidEmpty,
    "turn-empty",
    parseMainSpec({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample: "N=20",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "OLS",
    }),
  )
  expect(extractMonteCarloSpecHints(w, baseDelivery({ threadId: tidEmpty, ledger: undefined }))).toEqual({
    targetTerm: "x",
    targetTerms: ["x"],
  })
  const tidOnlyIntercept = randomUUID()
  confirmMainSpec(
    w,
    tidOnlyIntercept,
    "turn-icpt",
    parseMainSpec({
      dependent: "y",
      explanatory: ["Intercept"],
      controls: [],
      sample: "N=20",
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "OLS",
    }),
  )
  expect(extractMonteCarloSpecHints(w, baseDelivery({ threadId: tidOnlyIntercept, ledger: undefined }))).toEqual({})

  // 4) HTTP POST /monte-carlo 端到端验证 request.json 确实写入 clusterColumns/clusterBy/fixedEffects
  const panelDid = randomUUID()
  const panelFilesDir = path.join(w.deliveries, panelDid, "files")
  mkdirSync(panelFilesDir, { recursive: true })
  writeFileSync(path.join(panelFilesDir, "custom.json"), JSON.stringify(makeBaseV2Result()))
  writeFileSync(path.join(panelFilesDir, "custom.py"), "print('ok')\n")
  writeDeliveryManifestAtomic(w, baseDelivery({ id: panelDid }))

  const plainDid = randomUUID()
  const plainFilesDir = path.join(w.deliveries, plainDid, "files")
  mkdirSync(plainFilesDir, { recursive: true })
  writeFileSync(path.join(plainFilesDir, "custom.json"), JSON.stringify(makeBaseV2Result()))
  writeFileSync(path.join(plainFilesDir, "custom.py"), "print('ok')\n")
  writeDeliveryManifestAtomic(
    w,
    baseDelivery({
      id: plainDid,
      threadId: tidEmpty,
      ledger: {
        estimation: true,
        decisions: [],
        mainResult: "custom.json",
        method: { kind: "ols", label: "OLS", implementation: "handwritten", diagnostics: [], strictness: "flag" },
        checks: [],
      },
    }),
  )

  const capturedRequests: Record<string, unknown>[] = []
  // 先触发一次健康/状态访问确保 worker entry 存在，再仅在本次用例内拦截 execInRepro 捕获 request.json
  await fetch(`${baseUrl}/api/workspaces/${ws.id}/state`, { headers })
  const wk = gateway.workers.get(ws.id)! as any
  const origEnsure = wk.ensure.bind(wk)
  const origExecInRepro = wk.execInRepro.bind(wk)
  wk.ensure = async () => {}
  wk.execInRepro = async (cmd: string[]) => {
    const reqIdx = cmd.indexOf("--request")
    if (reqIdx >= 0 && cmd[reqIdx + 1]) {
      capturedRequests.push(JSON.parse(readFileSync(cmd[reqIdx + 1]!, "utf8")))
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ mcStatus: "passed", mcReps: 50, mcSummary: "ok", meanEstimate: 1.5, sd: 0.05, bias: 0.0, convergedRate: 1.0 }),
      stderr: "",
      timedOut: false,
    }
  }
  try {
    const panelRes = await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${panelDid}/monte-carlo`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reps: 50 }),
    })
    expect(panelRes.status).toBe(200)
    expect(capturedRequests[0]).toMatchObject({
      clusterColumns: ["firm_id"],
      clusterBy: ["firm_id"],
      fixedEffects: ["firm_id", "year"],
      targetTerm: "x",
      targetTerms: ["x"],
      reps: 50,
    })

    const plainRes = await fetch(`${baseUrl}/api/workspaces/${ws.id}/deliveries/${plainDid}/monte-carlo`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reps: 50 }),
    })
    expect(plainRes.status).toBe(200)
    expect(capturedRequests[1]).not.toHaveProperty("clusterColumns")
    expect(capturedRequests[1]).not.toHaveProperty("clusterBy")
    expect(capturedRequests[1]).not.toHaveProperty("fixedEffects")
    expect(capturedRequests[1]).toMatchObject({ targetTerm: "x", targetTerms: ["x"] })
  } finally {
    wk.ensure = origEnsure
    wk.execInRepro = origExecInRepro
  }
})
