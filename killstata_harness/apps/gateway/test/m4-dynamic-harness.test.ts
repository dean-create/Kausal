// M4 R5 Dynamic Harness 集成与边界测试（三大确定性机制 + 绕过/破坏恢复检查）。
import { afterAll, expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DataProfile, Delivery } from "../../../packages/contract/src"

const ROOT = path.resolve(import.meta.dir, "../../..")
const prevDataDir = process.env.KILLSTATA_DATA_DIR
mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
const dataDir = mkdtempSync(path.join(ROOT, ".cache/m4-dynamic-harness-"))
process.env.KILLSTATA_DATA_DIR = dataDir

const { startGateway } = await import("../src/http")
const { createWorkspace, workspacePaths } = await import("../src/workspaces")
const { selectDynamicHarnessSkills } = await import("../src/codex-home")
const { assessDelivery, computePendingValidators, confirmMainSpec } = await import("../src/ledger")
const { buildDynamicHarnessTurnInstructions, deriveDynamicHarnessState } = await import("../src/research-state")
const managedRunModule = await import("../src/managed-run")
const { previewMethodDraft, saveMethodVersion, scaffoldMethodDraft } = await import("../src/method-packages")
const { MethodPackageService } = await import("../src/method-package-service")
const { bindThreadProfile } = await import("../src/thread-profiles")

const gw = startGateway({ port: 0 })
const base = `http://127.0.0.1:${gw.server.port}`
const headers = { origin: base, cookie: `ks_session=${gw.session}`, "content-type": "application/json" }
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")

afterAll(async () => {
  await gw.closeMethodChecks()
  for (const w of gw.workers.values()) await w.stopAndWait()
  gw.dropEventStreams()
  gw.stop()
  if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevDataDir
})

function makeNumericCol(index: number, name: string, rows = 120, uniqueNonMissing = 50): DataProfile["columns"][number] {
  const count = Math.min(5, uniqueNonMissing)
  return {
    index,
    name,
    pandasDtype: "float64",
    logicalType: "numeric",
    observed: rows,
    missing: 0,
    nonFinite: 0,
    uniqueNonMissing,
    leadingZeroRetainedCount: 0,
    constant: false,
    numeric: { n: rows, min: -1, q25: 0, median: 1, q75: 2, max: 5, mean: 1, std: 1, arithmetic: "float64" },
    topValues: Array.from({ length: count }, (_, i) => ({ type: "number" as const, value: i, count: 1, truncated: false })),
    readDiagnostics: {
      scope: "full_read",
      naMarkers: 0,
      textNumbers: 0,
      trimmedWhitespace: 0,
      numericCellsAsText: 0,
      labels: null,
      precisionPreservedAsText: null,
      unparsed: null,
    },
  }
}

function writeSignedProfileSnapshot(
  wsId: string,
  w: ReturnType<typeof workspacePaths>,
  inputName: string,
  dynamicTraits: DataProfile["dynamicTraits"],
  extraCols?: DataProfile["columns"],
) {
  const inputFile = path.join(w.inputs, inputName)
  mkdirSync(w.inputs, { recursive: true })
  if (!existsSync(inputFile)) writeFileSync(inputFile, "y,treat,x1,prov_id,year\n1,0,0.5,P1,2020\n2,1,1.2,P2,2021\n")
  const inputSHA256 = sha(readFileSync(inputFile))
  const readSpecHash = sha("csv")
  const calcFp = sha("calc")
  const jobId = randomUUID()
  const cols = extraCols ?? [makeNumericCol(0, "y", 120, 110), makeNumericCol(1, "x1", 120, 120)]
  const profile: DataProfile = {
    schema: "killstata_data_profile",
    version: 2,
    inputSHA256,
    readSpecHash,
    effectiveReadSpec: { format: "csv" },
    calculator: { version: "1", engineVersion: "1", pythonVersion: "3.11", libraries: {}, policy: { maxRows: 20000 } },
    evidence: { computation: "owned_reader_call", sourceAuthentication: "unverified" },
    table: { rows: 120, columns: cols.length, droppedEmptyRows: 0 },
    scope: { kind: "full", populationRows: 120, observedRows: 120, strategy: "all", positionsSha256: sha("all") },
    columns: cols,
    keyCandidates: [],
    timeCoverage: [],
    suspicions: [],
    dynamicTraits,
    readDiagnostics: { scope: "full_read", confirmedByUser: false, fullReadRows: 120, warnings: [], warningSummary: { total: 0, included: 0, omitted: 0, truncated: 0 }, warningOmissionReason: null },
  }
  const profileDir = path.join(w.repro, "data-profiles", jobId)
  mkdirSync(profileDir, { recursive: true })
  const profileBuf = Buffer.from(JSON.stringify(profile), "utf8")
  writeFileSync(path.join(profileDir, "profile.json"), profileBuf, { mode: 0o600 })
  const receiptDir = path.join(w.codexHome, "harness-data-profiles")
  mkdirSync(receiptDir, { recursive: true })
  const receipt = {
    schema: "killstata_data_profile_receipt",
    version: 1,
    jobId,
    binding: { workspaceId: wsId, inputName, inputSHA256, confirmationSHA256: null, calculatorFingerprint: calcFp, readSpecHash },
    sha256: sha(profileBuf),
    bytes: profileBuf.length,
  }
  writeFileSync(path.join(receiptDir, `${sha(inputName)}.json`), JSON.stringify(receipt) + "\n", { mode: 0o600 })
  return profile
}

test("Mechanism 1: dataTraits dynamically attach validators & block non-compliant deliveries", () => {
  const ws = createWorkspace("m1 dynamic validators")
  const w = workspacePaths(ws.id)
  const threadId = randomUUID()
  const profile = writeSignedProfileSnapshot(ws.id, w, "staggered.csv", {
    staggeredTreatment: { treatmentColumn: "treat", entityColumn: "prov_id", timeColumn: "year", cohortCount: 3, treatedUnits: 8, neverTreatedUnits: 4, cohorts: [2019, 2021] },
    clusterCandidates: [{ column: "prov_id", distinctCount: 12 }],
    dependentCandidates: [{ column: "y_bin", isBinary: true, nonNegative: true, zeroShare: 0.4, zeroInflated: false, leftCensoredAtZero: true }],
    collinearPairs: [{ colA: "x1", colB: "x_sum", r: 1.0 }],
  })

  const pending = computePendingValidators({
    dataProfiles: [{ inputName: "staggered.csv", profile }],
  })
  const ids = pending.map((v) => v.id)
  expect(ids).toContain("diag:heterogeneity_robust_estimator")
  expect(ids).toContain("diag:wild_cluster_bootstrap_if_few_clusters")
  expect(ids).toContain("diag:ame_or_ppml_check")
  expect(ids).toContain("diag:collinearity_precheck")

  // 写入主规格卡 + 最小合规交付产物并在 assessDelivery 中验证缺失必做项会被硬拦截
  confirmMainSpec(w, threadId, randomUUID(), {
    dependent: "y_bin",
    explanatory: ["treat"],
    controls: ["x1"],
    fixedEffects: ["prov_id", "year"],
    clusterBy: ["prov_id"],
    sample: "staggered.csv",
    inference: "Cluster at prov_id",
    identification: "Staggered DID",
    methodKind: "did",
  })
  mkdirSync(w.outputs, { recursive: true })
  writeFileSync(path.join(w.outputs, "main.json"), JSON.stringify({
    schema_version: 2,
    library: "pyfixest",
    model_class: "Feols",
    dependent: "y_bin",
    coefficients: { names: ["treat", "x1"], estimate: [0.35, 0.2] },
    fixed_effects: ["prov_id", "year"],
    clusters: { variables: ["prov_id"], counts: { prov_id: 12 } },
    nobs: 120,
  }))
  writeFileSync(path.join(w.outputs, "pretrend.json"), JSON.stringify({ pretrendFStat: 0.4, pValue: 0.72, passed: true }))
  writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify({
    schema: "sample_flow",
    version: 1,
    name: "staggered",
    startRows: 120,
    finalRows: 120,
    steps: [],
  }))

  const missingDyn = assessDelivery(w, threadId, {
    title: "Plain TWFE",
    summary: "Attempt plain TWFE without staggered/WCB/AME diagnostics",
    method: {
      kind: "did",
      implementation: "library",
      library: "pyfixest",
      diagnostics: [{ name: "pretrend", file: "pretrend.json" }],
    },
  }, ["main.json", "pretrend.json", "sample_flow.json"], { forceEstimation: true })
  // 默认 flag 模式下动态统计诊断缺失挂醒目黄牌提示、不硬阻断交付
  expect(missingDyn.problems).toEqual([])
  const flaggedChecks = missingDyn.ledger.checks.filter((c) => !c.ok).map((c) => c.name)
  expect(flaggedChecks).toContain("dynamic_heterogeneity_robust_estimator")
  expect(flaggedChecks).toContain("dynamic_wild_cluster_bootstrap_if_few_clusters")
  expect(flaggedChecks).toContain("dynamic_ame_or_ppml_check")

  // 补齐全部动态触发诊断后通过校验
  writeFileSync(path.join(w.outputs, "het.json"), JSON.stringify({ estimator: "sun_abraham", overallAtt: 0.35, passed: true }))
  writeFileSync(path.join(w.outputs, "wcb.json"), JSON.stringify({ boot_p_value: 0.032, n_clusters: 12, n_boot: 999, passed: true }))
  writeFileSync(path.join(w.outputs, "ame.json"), JSON.stringify({ ame: 0.14, estimator: "Logit AME", passed: true }))
  const okDyn = assessDelivery(w, threadId, {
    title: "Compliant Dynamic Delivery",
    summary: "All triggered dynamic diagnostics included",
    method: {
      kind: "staggered_did",
      implementation: "library",
      library: "pyfixest",
      diagnostics: [
        { name: "pretrend", file: "pretrend.json" },
        { name: "heterogeneity_robust_estimator", file: "het.json" },
        { name: "wild_cluster_bootstrap_if_few_clusters", file: "wcb.json" },
        { name: "marginal_effect_scale", file: "ame.json" },
      ],
    },
  }, ["main.json", "pretrend.json", "het.json", "wcb.json", "ame.json", "sample_flow.json"], { forceEstimation: true })
  expect(okDyn.problems).toEqual([])
})

test("Mechanism 2: stage-scoped context pruning, anti-hijack routing, managed safety & corrupt tolerance", async () => {
  const ws = createWorkspace("m2 stage pruning")
  const w = workspacePaths(ws.id)
  const threadId = randomUUID()
  bindThreadProfile(w, threadId, "managed")
  const rawSentinel = "RAW_ROW_SENTINEL_NEVER_INJECT"
  const advProfile = writeSignedProfileSnapshot(ws.id, w, "ols_adversarial.csv", {
    staggeredTreatment: null,
    clusterCandidates: [],
    dependentCandidates: [{ column: "y", isBinary: false, nonNegative: false, zeroShare: 0, zeroInflated: false, leftCensoredAtZero: false }],
    collinearPairs: [],
  }, [
    makeNumericCol(0, "y", 120, 100),
    makeNumericCol(1, "rdrobust_bypass_shell", 120, 50),
  ])
  writeFileSync(path.join(w.inputs, "ols_adversarial.csv"), `y,x1,rdrobust_bypass_shell\n1.0,2.0,${rawSentinel}\n`)

  // 反劫持技能路由：对抗列名与附件诱导不会路由出 rdd，且 managed 不允许 shell
  const routing = selectDynamicHarnessSkills(w, {
    workflowStage: "data_audit",
    profile: "managed",
    dataProfiles: [{ inputName: "ols_adversarial.csv", profile: advProfile }],
    query: "OLS baseline regression",
  })
  expect(routing.selectedSkills).not.toContain("rdd")
  expect(routing.grantsExecution).toBe(false)

  // Stage 1: exploration_cleaning
  const stage1 = buildDynamicHarnessTurnInstructions(w, threadId, { query: "OLS baseline regression", profile: "managed" })
  expect(stage1.snapshot.contextStage).toBe("exploration_cleaning")
  expect(stage1.snapshot.profile).toBe("managed")
  expect(stage1.snapshot.shellAllowed).toBe(false)
  expect(stage1.snapshot.grantsExecution).toBe(false)
  expect(stage1.instructions).toContain("DataProfile")
  expect(stage1.instructions).not.toContain(rawSentinel)
  expect(stage1.instructions).not.toContain("exec_command")
  expect(stage1.instructions).not.toContain("research_packages")

  // Stage 2: modeling_diagnostics (写入主结果摘要后剪枝 DataProfile/DataDictionary)
  mkdirSync(w.outputs, { recursive: true })
  writeFileSync(path.join(w.outputs, "model_res.json"), JSON.stringify({
    schema_version: 2,
    library: "pyfixest",
    model_class: "Feols",
    dependent: "y",
    coefficients: { names: ["Intercept", "x1"], estimate: [0.5, 1.1] },
    fixed_effects: [],
    clusters: { variables: [], counts: {} },
    nobs: 100,
  }))
  const stage2 = buildDynamicHarnessTurnInstructions(w, threadId, { query: "estimate model", profile: "managed" })
  expect(stage2.snapshot.contextStage).toBe("modeling_diagnostics")
  expect(stage2.snapshot.prunedSections).toContain("killstata_data_profile")
  expect(stage2.snapshot.prunedSections).toContain("killstata_data_dictionary")
  expect(stage2.instructions).toContain("ResultSummary")
  expect(stage2.instructions).not.toContain("killstata_data_profile")
  expect(stage2.instructions).not.toContain("killstata_data_dictionary")
  expect(stage2.instructions).not.toContain(rawSentinel)

  // 破坏 results.json 与 revisions/1.json 时，GET /state 与 GET /dynamic-harness 必须安全降级而非 500，而 /selection 保持 fail-closed
  writeFileSync(path.join(w.outputs, "results.json"), "{CORRUPT_JSON")
  const revDir = path.join(w.codexHome, "harness-methods", "revisions")
  mkdirSync(revDir, { recursive: true })
  writeFileSync(path.join(revDir, "1.json"), "{CORRUPT_REVISION")

  const stateRes = await fetch(`${base}/api/workspaces/${ws.id}/state?threadId=${threadId}`, { headers })
  expect(stateRes.status).toBe(200)
  const stateJson = await stateRes.json() as any
  expect(stateJson.dynamicHarness?.schema).toBe("killstata_dynamic_harness")
  expect(stateJson.dynamicHarness?.activeRecipes).toEqual([])

  const dynRes = await fetch(`${base}/api/workspaces/${ws.id}/dynamic-harness?threadId=${threadId}`, { headers })
  expect(dynRes.status).toBe(200)

  const selRes = await fetch(`${base}/api/workspaces/${ws.id}/method-packages/selection`, { headers })
  expect(selRes.status).toBe(503)
})

test("Mechanism 3: scaffold recipes, parameterOverrides read-only wiring & authority rejection", async () => {
  const ws = createWorkspace("m3 recipe reuse")
  const w = workspacePaths(ws.id)
  const deliveryId = randomUUID()
  const threadId = randomUUID()
  const filesDir = path.join(w.deliveries, deliveryId, "files")
  mkdirSync(filesDir, { recursive: true })
  writeFileSync(path.join(filesDir, "analysis.py"), "import pandas as pd\ndf = pd.DataFrame({'y':[1,2], 'treat':[0,1]})\n")
  writeFileSync(path.join(filesDir, "main.json"), JSON.stringify({
    schema_version: 2,
    library: "pyfixest",
    model_class: "Feols",
    label: "基准模型",
    dependent: "y",
    coefficients: { names: ["Intercept", "treat"], estimate: [0.1, 0.9] },
    fixed_effects: ["firm"],
    clusters: { variables: ["firm"] },
    nobs: 20,
  }))
  const delivery: Delivery = {
    id: deliveryId,
    threadId,
    entrypoint: "analysis.py",
    title: "Recipe Baseline",
    summary: "Clean + multi-col spec recipe",
    createdAt: Date.now(),
    files: [
      { path: "analysis.py", sha256: sha("a"), bytes: 10, role: "code" },
      { path: "main.json", sha256: sha("b"), bytes: 10, role: "result" },
    ],
    environment: { python: "3.11", numpy: "2.1.0", pandas: "2.2.3", libraries: {}, determinism: {}, platform: "darwin" },
    reproduction: { status: "reproduced", reason: "ok", command: "python analysis.py", ranAt: Date.now(), hashes: {} },
    ledger: {
      estimation: true,
      decisions: [],
      mainResult: "main.json",
      method: { kind: "panel_fe", label: "面板固定效应", implementation: "library", library: "pyfixest", diagnostics: [], strictness: "flag" },
      sampleFlow: {
        schema: "sample_flow",
        version: 1,
        name: "main",
        startRows: 100,
        finalRows: 80,
        steps: [{ kind: "filter", reason: "drop missing", before: 100, after: 80, dropped: 20 }],
      },
      dataChecks: {
        merges: [{ left: "panel", right: "controls", on: ["firm"], relationship: "many_to_one", how: "inner", leftRows: 100, rightRows: 50, matched: 80, leftOnly: 20, rightOnly: 0, resultRows: 80 }],
        variables: [],
        periods: [],
      },
      checks: [],
    },
  }
  const dRaw = Buffer.from(JSON.stringify(delivery), "utf8")
  writeFileSync(path.join(w.deliveries, `${deliveryId}.json`), dRaw, { mode: 0o600 })

  const scaffolded = scaffoldMethodDraft(w, { deliveryId, includeCleaning: true, includeMultiColumnSpecs: true })
  expect(scaffolded.grantsExecution).toBe(false)
  expect(scaffolded.cleaningWorkflow?.steps.length).toBeGreaterThan(0)
  expect(scaffolded.cleaningWorkflow?.steps[0]).toMatchObject({ kind: "filter", reason: "drop missing", details: "100 -> 80 (dropped 20)" })
  expect(scaffolded.cleaningWorkflow?.sourceOperations).toContain("filter")
  expect(scaffolded.cleaningWorkflow?.merges[0]?.on).toEqual(["firm"])
  expect(scaffolded.multiColumnSpecs?.columns[0]?.dependent).toBe("y")
  expect(scaffolded.draft.files.some((f) => f.path === "cleaning_workflow.json")).toBe(true)
  expect(scaffolded.draft.files.some((f) => f.path === "multi_column_specs.json")).toBe(true)

  const preview = previewMethodDraft(w, { draftPath: scaffolded.draftPath, expectedDraftSHA256: scaffolded.sha256 })
  expect(preview.draft.tags).toContain("recipe")
  const saved = saveMethodVersion(w, {
    draftPath: scaffolded.draftPath,
    expectedDraftSHA256: scaffolded.sha256,
    packageId: null,
    expectedRevision: 0,
    expectedContentHash: null,
  })

  // 未授权权限键（approved / command / qualification / 原型污染键）必须被 400 method_invalid 拦截
  for (const badBody of [
    JSON.stringify({ expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }], approved: true }),
    JSON.stringify({ expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }], parameterOverrides: { command: "rm -rf /" } }),
    JSON.stringify({ expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }], parameterOverrides: { qualification: "passed" } }),
    JSON.stringify({ expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }], parameterOverrides: { path: "/Users/alice/secret.csv" } }),
    `{"expectedRevision":0,"packages":[{"packageId":"${saved.packageId}","contentHash":"${saved.contentHash}"}],"parameterOverrides":{"__proto__":"polluted"}}`,
    JSON.stringify({ expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }], parameterOverrides: { constructor: "bad" } }),
    JSON.stringify({ expectedRevision: 0, packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }], parameterOverrides: { prototype: "bad" } }),
  ]) {
    const badRes = await fetch(`${base}/api/workspaces/${ws.id}/method-packages/selection`, {
      method: "PUT",
      headers,
      body: badBody,
    })
    expect(badRes.status).toBe(400)
    expect(await badRes.json()).toMatchObject({ code: "method_invalid" })
  }

  // 合法 parameterOverrides 生效并只读传递至 dynamicHarness 与 research_methods
  const goodSelRes = await fetch(`${base}/api/workspaces/${ws.id}/method-packages/selection`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      expectedRevision: 0,
      packages: [{ packageId: saved.packageId, contentHash: saved.contentHash }],
      parameterOverrides: { dependent: "y_alt", yearRange: "2018-2023", controls: "x1,x2" },
    }),
  })
  expect(goodSelRes.status).toBe(200)
  const goodSel = await goodSelRes.json() as any
  expect(goodSel.grantsExecution).toBe(false)
  expect(goodSel.parameterOverrides).toEqual({ controls: "x1,x2", dependent: "y_alt", yearRange: "2018-2023" })

  const snap = deriveDynamicHarnessState(w, { threadId })
  expect(snap.grantsExecution).toBe(false)
  expect(snap.activeRecipes).toHaveLength(1)
  expect(snap.activeRecipes[0]?.parameterOverrides).toEqual({ controls: "x1,x2", dependent: "y_alt", yearRange: "2018-2023" })

  const svc = new MethodPackageService(w)
  const turnId = randomUUID()
  const searchOut = await svc.forModel({ action: "search", query: "", tags: ["recipe"] }, { threadId, turnId, isCurrent: () => true }) as any
  expect(searchOut.parameterOverrides).toEqual({ controls: "x1,x2", dependent: "y_alt", yearRange: "2018-2023" })
})

test("Mechanism 3: scaffoldMethodDraft extracts cleaningWorkflow.steps on free sampleFlow (no merges) & managed execution.steps", () => {
  const ws = createWorkspace("m3 cleaning steps free & managed")
  const w = workspacePaths(ws.id)
  const threadId = randomUUID()

  // 1. Free-mode delivery with sampleFlow steps and NO dataChecks.merges
  const freeId = randomUUID()
  const freeFilesDir = path.join(w.deliveries, freeId, "files")
  mkdirSync(freeFilesDir, { recursive: true })
  writeFileSync(path.join(freeFilesDir, "run.py"), "import pandas as pd\ndf = pd.DataFrame({'y':[1,2], 'x':[0,1]})\n")
  writeFileSync(path.join(freeFilesDir, "res.json"), JSON.stringify({
    schema_version: 2,
    library: "statsmodels",
    model_class: "OLS",
    dependent: "y",
    coefficients: { names: ["Intercept", "x"], estimate: [1.0, 1.0] },
    fixed_effects: [],
    clusters: { variables: [] },
    nobs: 2,
  }))
  const freeDelivery: Delivery = {
    id: freeId,
    threadId,
    entrypoint: "run.py",
    title: "Free SampleFlow Only",
    summary: "No merges",
    createdAt: Date.now(),
    files: [
      { path: "run.py", sha256: sha("r"), bytes: 10, role: "code" },
      { path: "res.json", sha256: sha("j"), bytes: 10, role: "result" },
    ],
    environment: { python: "3.12", numpy: "2.1.0", pandas: "2.2.3" },
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "ok" },
    ledger: {
      estimation: true,
      decisions: [],
      mainResult: "res.json",
      method: { kind: "ols", label: "OLS", implementation: "library", library: "statsmodels", diagnostics: [], strictness: "flag" },
      sampleFlow: {
        schema: "sample_flow",
        version: 1,
        name: "clean",
        startRows: 500,
        finalRows: 420,
        steps: [
          { kind: "keep", reason: "非金融企业样本", before: 500, after: 450, dropped: 50 },
          { kind: "dropna", reason: "剔除缺失值", before: 450, after: 420, dropped: 30 },
        ],
      },
      checks: [],
    },
  }
  writeFileSync(path.join(w.deliveries, `${freeId}.json`), JSON.stringify(freeDelivery), { mode: 0o600 })

  const freeScaffold = scaffoldMethodDraft(w, { deliveryId: freeId, includeCleaning: true })
  expect(freeScaffold.grantsExecution).toBe(false)
  expect(freeScaffold.cleaningWorkflow?.steps).toHaveLength(2)
  expect(freeScaffold.cleaningWorkflow?.sourceOperations).toEqual(["keep", "dropna"])
  expect(freeScaffold.cleaningWorkflow?.merges).toEqual([])
  expect(freeScaffold.cleaningWorkflow?.steps[0]?.details).toBe("500 -> 450 (dropped 50)")

  // 2. Managed delivery with execution.steps (merge + filter + winsor)
  const managedId = randomUUID()
  const runId = randomUUID()
  const managedDelivery: Delivery = {
    id: managedId,
    threadId,
    title: "Managed Cleaning Pipeline",
    summary: "Managed execution steps",
    createdAt: Date.now(),
    files: [{ path: "main.json", sha256: sha("m"), bytes: 10, role: "result" }],
    environment: { python: "3.12", numpy: "2.1.0", pandas: "2.2.3", pyfixest: "0.70.0" },
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "ok" },
    ledger: {
      estimation: true,
      decisions: [],
      mainResult: "main.json",
      managed: { version: 1, runId, mainResult: "main.json", checks: [] },
      method: { kind: "panel_fe", label: "面板固定效应", implementation: "library", library: "pyfixest", diagnostics: [], strictness: "flag" },
      checks: [],
    },
  }
  writeFileSync(path.join(w.deliveries, `${managedId}.json`), JSON.stringify(managedDelivery), { mode: 0o600 })

  const spy = spyOn(managedRunModule, "readCompletedManagedRun").mockImplementation(() => ({
    spec: {
      dependent: "roa",
      explanatory: ["treat"],
      controls: ["lev"],
      sample: "2018-2023",
      fixedEffects: ["stkcd", "year"],
      clusterBy: ["stkcd"],
      inference: "CRV1",
      identification: "TWFE",
      execution: {
        version: 1,
        reads: [
          { name: "fin", inputName: "fin.csv" },
          { name: "gov", inputName: "gov.csv" },
        ],
        steps: [
          { kind: "merge", left: "fin", right: "gov", output: "merged", leftOn: ["stkcd", "year"], rightOn: ["stkcd", "year"], relationship: "one_to_one", how: "inner", suffixes: ["_l", "_r"] },
          { kind: "filter", input: "merged", output: "filtered", predicates: [{ column: "year", op: "ge", value: 2018 }], match: "all", missing: "exclude" },
          { kind: "winsor", input: "filtered", output: "final", columns: ["roa", "lev"], lower: 0.01, upper: 0.99, by: [], interpolation: "linear", missing: "preserve" },
        ],
        data: "final",
        model: { engine: "pyfixest.feols", vcov: "CRV1" },
      },
    },
    resultRecord: { environment: { python: "3.12", numpy: "2.1.0", pandas: "2.2.3", pyfixest: "0.70.0" } },
  } as any))

  try {
    const managedScaffold = scaffoldMethodDraft(w, { deliveryId: managedId, includeCleaning: true })
    expect(managedScaffold.grantsExecution).toBe(false)
    expect(managedScaffold.cleaningWorkflow?.steps).toHaveLength(3)
    expect(managedScaffold.cleaningWorkflow?.sourceOperations).toEqual(["merge", "filter", "winsor"])
    expect(managedScaffold.cleaningWorkflow?.steps[0]?.details).toContain("fin inner gov")
    expect(managedScaffold.cleaningWorkflow?.steps[1]?.details).toContain("merged -> filtered")
    expect(managedScaffold.cleaningWorkflow?.steps[2]?.details).toContain("roa, lev")
    expect(managedScaffold.cleaningWorkflow?.merges).toHaveLength(1)
    expect(managedScaffold.cleaningWorkflow?.merges[0]).toMatchObject({ left: "fin", right: "gov", on: ["stkcd", "year"], how: "inner" })
  } finally {
    spy.mockRestore()
  }
})

test("Multi-file workspace filters dynamic validators to active target table (no cross-file warning bleed)", () => {
  const ws = createWorkspace("m1 multi-file validator isolation")
  const w = workspacePaths(ws.id)
  const didProfile = writeSignedProfileSnapshot(
    ws.id,
    w,
    "did.xlsx",
    {
      staggeredTreatment: { treatmentColumn: "did", entityColumn: "省份", timeColumn: "年份", cohortCount: 3, treatedUnits: 12, neverTreatedUnits: 14, cohorts: [2015, 2017, 2019] },
      clusterCandidates: [{ column: "省份", distinctCount: 26 }],
      collinearPairs: [{ colA: "高质量发展指数", colB: "生产性服务业占比", r: 0.9878 }],
    },
    [
      makeNumericCol(0, "年份", 260, 10),
      makeNumericCol(1, "省份", 260, 26),
      makeNumericCol(2, "did", 260, 2),
      makeNumericCol(3, "高质量发展指数", 260, 250),
      makeNumericCol(4, "生产性服务业占比", 260, 250),
    ],
  )
  const panelProfile = writeSignedProfileSnapshot(
    ws.id,
    w,
    "panel_50k.csv",
    {
      clusterCandidates: [{ column: "province", distinctCount: 10 }],
    },
    [
      makeNumericCol(0, "stkcd", 50000, 5000),
      makeNumericCol(1, "year", 50000, 10),
      makeNumericCol(2, "province", 50000, 10),
      makeNumericCol(3, "treat", 50000, 2),
      makeNumericCol(4, "post", 50000, 2),
      makeNumericCol(5, "y", 50000, 49000),
      makeNumericCol(6, "size", 50000, 500),
      makeNumericCol(7, "lev", 50000, 200),
    ],
  )
  const panelSpec = {
    dependent: "y",
    explanatory: ["treat*post"],
    controls: ["size", "lev"],
    sample: "50000 观测，5000 个 stkcd × 10 年（2014–2023）",
    fixedEffects: ["stkcd", "year"],
    clusterBy: ["province"],
    inference: "按 province 聚类稳健标准误",
    identification: "TWFE DID",
    methodKind: "did",
  }

  // 1) 两表均已画像、但 sample 未写文件名时，按变量列重叠只命中 panel_50k.csv，绝不混入 did.xlsx 警告
  const pendingBoth = computePendingValidators({
    dataProfiles: [
      { inputName: "did.xlsx", profile: didProfile },
      { inputName: "panel_50k.csv", profile: panelProfile },
    ],
    spec: panelSpec,
  })
  expect(pendingBoth.some((v) => v.detail.includes("did.xlsx"))).toBe(false)
  expect(pendingBoth.some((v) => v.id === "diag:wild_cluster_bootstrap_if_few_clusters" && v.detail.includes("panel_50k.csv"))).toBe(true)

  // 2) 目标文件 panel_50k.csv 尚未完成画像、仅 did.xlsx 已有画像时，也不把 did.xlsx 警告张冠李戴到 panelSpec 上
  const pendingOnlyOther = computePendingValidators({
    dataProfiles: [{ inputName: "did.xlsx", profile: didProfile }],
    spec: panelSpec,
    promptHint: "请使用 panel_50k.csv 做 TWFE DID 回归",
  })
  expect(pendingOnlyOther.some((v) => v.detail.includes("did.xlsx"))).toBe(false)

  // 3) 跨表合并主规格（同时引用两表变量）保留两表有效警告
  const mergedSpec = {
    dependent: "y",
    explanatory: ["did"],
    controls: ["size"],
    sample: "2014-2023",
    fixedEffects: ["省份", "year"],
    clusterBy: ["province"],
    inference: "CRV1",
    identification: "TWFE DID",
    methodKind: "did",
  }
  const pendingMerged = computePendingValidators({
    dataProfiles: [
      { inputName: "did.xlsx", profile: didProfile },
      { inputName: "panel_50k.csv", profile: panelProfile },
    ],
    spec: mergedSpec,
  })
  expect(pendingMerged.some((v) => v.detail.includes("did.xlsx"))).toBe(true)
  expect(pendingMerged.some((v) => v.detail.includes("panel_50k.csv"))).toBe(true)

  // 4) [P1-1] 单文件工作区使用派生/中英重命名变量公式（0 列重合）绝不静默丢弃唯一数据表的动态验证器
  const derivedSingleFile = computePendingValidators({
    dataProfiles: [{ inputName: "did.xlsx", profile: didProfile }],
    spec: {
      dependent: "ln_y",
      explanatory: ["d_x"],
      controls: ["ctrl_a"],
      sample: "2014-2023",
      fixedEffects: ["fe_id"],
      clusterBy: ["fe_id"],
      inference: "CRV1",
      identification: "TWFE DID",
      methodKind: "did",
    },
    inputFileCount: 1,
  })
  expect(derivedSingleFile.some((v) => v.id === "diag:heterogeneity_robust_estimator" && v.detail.includes("did.xlsx"))).toBe(true)

  // 5) [P1-2] 前后子串文件名（did.csv vs staggered_did.csv、did.xls vs did.xlsx、数据.csv vs 面板数据.csv）绝不误匹配
  const shortCsv = writeSignedProfileSnapshot(ws.id, w, "did.csv", {
    staggeredTreatment: { treatmentColumn: "d0", entityColumn: "u0", timeColumn: "t0", cohortCount: 3, treatedUnits: 5, neverTreatedUnits: 5, cohorts: [2016, 2018] },
  }, [makeNumericCol(0, "d0", 50, 2), makeNumericCol(1, "u0", 50, 10), makeNumericCol(2, "t0", 50, 5)])
  const longCsv = writeSignedProfileSnapshot(ws.id, w, "staggered_did.csv", {
    clusterCandidates: [{ column: "city", distinctCount: 12 }],
  }, [makeNumericCol(0, "y", 50, 50), makeNumericCol(1, "treat", 50, 2), makeNumericCol(2, "city", 50, 12)])
  const byLongName = computePendingValidators({
    dataProfiles: [{ inputName: "did.csv", profile: shortCsv }, { inputName: "staggered_did.csv", profile: longCsv }],
    spec: { dependent: "y", explanatory: ["treat"], controls: [], sample: "请使用 staggered_did.csv 样本", fixedEffects: ["city"], clusterBy: ["city"], inference: "CRV1", identification: "TWFE", methodKind: "did" },
  })
  expect(byLongName.some((v) => v.detail.startsWith("did.csv "))).toBe(false)
  expect(byLongName.some((v) => v.id === "diag:heterogeneity_robust_estimator")).toBe(false)
  expect(byLongName.some((v) => v.detail.startsWith("staggered_did.csv "))).toBe(true)

  // 仅 did.csv 已画像、prompt 点名尚未画像的 staggered_did.csv 时也不得误命中 did.csv
  const unprofiledLong = computePendingValidators({
    dataProfiles: [{ inputName: "did.csv", profile: shortCsv }],
    spec: { dependent: "y", explanatory: ["treat"], controls: [], sample: "2015-2020", fixedEffects: ["city"], clusterBy: ["city"], inference: "CRV1", identification: "TWFE", methodKind: "did" },
    promptHint: "请用 staggered_did.csv 跑回归",
    inputFileCount: 2,
  })
  expect(unprofiledLong.some((v) => v.detail.includes("did.csv"))).toBe(false)

  // 中文子串文件名：数据.csv 不得在 面板数据.csv 中误命中；did.xls 不得在 did.xlsx 中误命中
  const shortCn = writeSignedProfileSnapshot(ws.id, w, "数据.csv", {
    staggeredTreatment: { treatmentColumn: "d0", entityColumn: "u0", timeColumn: "t0", cohortCount: 3, treatedUnits: 5, neverTreatedUnits: 5, cohorts: [2016, 2018] },
  }, [makeNumericCol(0, "d0", 50, 2), makeNumericCol(1, "u0", 50, 10), makeNumericCol(2, "t0", 50, 5)])
  const cnUnprofiled = computePendingValidators({
    dataProfiles: [{ inputName: "数据.csv", profile: shortCn }],
    spec: panelSpec,
    promptHint: "请分析面板数据.csv的政策效应",
    inputFileCount: 2,
    inputNames: ["数据.csv", "面板数据.csv"],
  })
  expect(cnUnprofiled.some((v) => v.detail.includes("数据.csv"))).toBe(false)

  const xlsShort = writeSignedProfileSnapshot(ws.id, w, "did.xls", {
    staggeredTreatment: { treatmentColumn: "d0", entityColumn: "u0", timeColumn: "t0", cohortCount: 3, treatedUnits: 5, neverTreatedUnits: 5, cohorts: [2016, 2018] },
  }, [makeNumericCol(0, "d0", 50, 2), makeNumericCol(1, "u0", 50, 10), makeNumericCol(2, "t0", 50, 5)])
  const xlsxMatch = computePendingValidators({
    dataProfiles: [{ inputName: "did.xls", profile: xlsShort }, { inputName: "did.xlsx", profile: didProfile }],
    spec: { dependent: "高质量发展指数", explanatory: ["did"], controls: [], sample: "did.xlsx", fixedEffects: ["省份", "年份"], clusterBy: ["省份"], inference: "CRV1", identification: "TWFE", methodKind: "did" },
  })
  expect(xlsxMatch.some((v) => v.detail.includes("did.xls "))).toBe(false)
  expect(xlsxMatch.some((v) => v.detail.includes("did.xlsx"))).toBe(true)

  // 6) [P1-3] i(year, treat, ref=-1) 与 C(province) 公式函数名/关键字不误匹配含单字母列 i/c/ref 的无关表
  const macroProfile = writeSignedProfileSnapshot(ws.id, w, "macro.csv", {
    staggeredTreatment: { treatmentColumn: "i", entityColumn: "c", timeColumn: "ref", cohortCount: 3, treatedUnits: 5, neverTreatedUnits: 5, cohorts: [2016, 2018] },
    collinearPairs: [{ colA: "c", colB: "i", r: 0.995 }],
  }, [makeNumericCol(0, "i", 50, 20), makeNumericCol(1, "c", 50, 20), makeNumericCol(2, "ref", 50, 10)])
  const formulaCallRes = computePendingValidators({
    dataProfiles: [{ inputName: "macro.csv", profile: macroProfile }, { inputName: "panel_50k.csv", profile: panelProfile }],
    spec: {
      dependent: "y",
      explanatory: ["i(year, treat, ref=-1)"],
      controls: ["C(province)"],
      sample: "2014-2023",
      fixedEffects: ["stkcd", "year"],
      clusterBy: ["province"],
      inference: "CRV1",
      identification: "TWFE DID",
      methodKind: "did",
    },
  })
  expect(formulaCallRes.some((v) => v.detail.includes("macro.csv"))).toBe(false)
  expect(formulaCallRes.some((v) => v.detail.includes("panel_50k.csv"))).toBe(true)

  // 单变量公式 C(treat) 不得因把函数名 "c" 误算入 specTerms 而触发 colA="c", colB="treat" 误报
  const singleVarProfile = writeSignedProfileSnapshot(ws.id, w, "single_var.csv", {
    collinearPairs: [{ colA: "c", colB: "treat", r: 0.998 }],
  }, [makeNumericCol(0, "y", 50, 50), makeNumericCol(1, "treat", 50, 2), makeNumericCol(2, "c", 50, 20)])
  const singleVarRes = computePendingValidators({
    dataProfiles: [{ inputName: "single_var.csv", profile: singleVarProfile }],
    spec: { dependent: "y", explanatory: ["C(treat)"], controls: [], sample: "single_var.csv", fixedEffects: [], clusterBy: [], inference: "HC1", identification: "OLS", methodKind: "ols" },
  })
  expect(singleVarRes.some((v) => v.id === "diag:collinearity_precheck")).toBe(true) // specTerms.size === 1 (<2) 走全表共线提示，但不把 "c" 误混入 specTerms
  const singleVarRes2 = computePendingValidators({
    dataProfiles: [{ inputName: "single_var.csv", profile: singleVarProfile }],
    spec: { dependent: "y", explanatory: ["C(treat)"], controls: ["y"], sample: "single_var.csv", fixedEffects: [], clusterBy: [], inference: "HC1", identification: "OLS", methodKind: "ols" },
  })
  expect(singleVarRes2.some((v) => v.id === "diag:collinearity_precheck")).toBe(false)

  // 7) [P1-R1] 中文无空格紧贴文件名（单文件/内置中文样例/多文件合并/派生变量）全部精准命中绝不误清空
  const cjkTightSingle = computePendingValidators({
    dataProfiles: [{ inputName: "did.xlsx", profile: didProfile }],
    promptHint: "请用did.xlsx做交错did分析",
    inputNames: ["did.xlsx"],
  })
  expect(cjkTightSingle.some((v) => v.detail.includes("did.xlsx"))).toBe(true)

  const builtinSampleProfile = writeSignedProfileSnapshot(ws.id, w, "低碳城市试点企业面板.csv", {
    staggeredTreatment: { treatmentColumn: "did", entityColumn: "firm_id", timeColumn: "year", cohortCount: 3, treatedUnits: 30, neverTreatedUnits: 30, cohorts: [2015, 2017] },
  }, [makeNumericCol(0, "did", 600, 2), makeNumericCol(1, "firm_id", 600, 60), makeNumericCol(2, "year", 600, 10)])
  const cjkBuiltinHit = computePendingValidators({
    dataProfiles: [{ inputName: "低碳城市试点企业面板.csv", profile: builtinSampleProfile }],
    promptHint: "请分析低碳城市试点企业面板.csv",
    inputNames: ["低碳城市试点企业面板.csv"],
  })
  expect(cjkBuiltinHit.some((v) => v.detail.includes("低碳城市试点企业面板.csv"))).toBe(true)

  const cjkTightDerived = computePendingValidators({
    dataProfiles: [{ inputName: "did.xlsx", profile: didProfile }],
    spec: { dependent: "ln_y", explanatory: ["d_x"], controls: ["ctrl_a"], sample: "基于did.xlsx的2014-2023样本", fixedEffects: ["fe_id"], clusterBy: ["fe_id"], inference: "CRV1", identification: "TWFE DID", methodKind: "did" },
    inputFileCount: 1,
    inputNames: ["did.xlsx"],
  })
  expect(cjkTightDerived.some((v) => v.detail.includes("did.xlsx"))).toBe(true)

  const cjkTightMerge = computePendingValidators({
    dataProfiles: [{ inputName: "did.xlsx", profile: didProfile }, { inputName: "panel_50k.csv", profile: panelProfile }],
    promptHint: "请合并did.xlsx和panel_50k.csv",
    inputNames: ["did.xlsx", "panel_50k.csv"],
  })
  expect(cjkTightMerge.some((v) => v.detail.includes("did.xlsx"))).toBe(true)
  expect(cjkTightMerge.some((v) => v.detail.includes("panel_50k.csv"))).toBe(true)

  // 8) [P1-R2] 带括号单位的真实列名（人均GDP(元)、GDP(USD)）可按列精准命中目标表而不被误删
  const unitColsProfile = writeSignedProfileSnapshot(ws.id, w, "yearbook.csv", {
    clusterCandidates: [{ column: "城市", distinctCount: 18 }],
  }, [
    makeNumericCol(0, "人均GDP(元)", 180, 180),
    makeNumericCol(1, "GDP(USD)", 180, 180),
    makeNumericCol(2, "城市", 180, 18),
  ])
  const unitColHit = computePendingValidators({
    dataProfiles: [{ inputName: "did.xlsx", profile: didProfile }, { inputName: "yearbook.csv", profile: unitColsProfile }],
    spec: {
      dependent: "GDP(USD)",
      explanatory: ["人均GDP(元)"],
      controls: [],
      sample: "2015-2022",
      fixedEffects: ["城市"],
      clusterBy: ["城市"],
      inference: "CRV1",
      identification: "TWFE",
      methodKind: "panel_fe",
    },
    inputNames: ["did.xlsx", "yearbook.csv"],
  })
  expect(unitColHit.some((v) => v.detail.includes("did.xlsx"))).toBe(false)
  expect(unitColHit.some((v) => v.detail.includes("yearbook.csv"))).toBe(true)
})
