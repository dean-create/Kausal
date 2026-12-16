import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { assessDelivery, computePendingValidators, confirmMainSpec, inferMethodKind, validateDiagnosticFile } from "../src/ledger"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const CACHE_BASE = path.resolve(import.meta.dir, "../../../.cache")
const tempDirs: string[] = []
const prevData = process.env.KILLSTATA_DATA_DIR
const prevStrict = process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS

function setupWorkspace(kind: string, identification = "iv") {
  mkdirSync(CACHE_BASE, { recursive: true })
  const dir = mkdtempSync(path.join(CACHE_BASE, "structured-val-"))
  tempDirs.push(dir)
  process.env.KILLSTATA_DATA_DIR = dir
  const ws = createWorkspace(`validator-${kind}`)
  const w = workspacePaths(ws.id)
  const threadId = randomUUID()
  confirmMainSpec(w, threadId, "turn-1", {
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "all",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
    identification,
  })
  writeFileSync(path.join(w.outputs, "main.result.json"), JSON.stringify({
    schema_version: 2,
    label: "main",
    dependent: "y",
    library: "linearmodels",
    model_class: "IV2SLS",
    spec: "y ~ x",
    vcov: { type: "HC1" },
    nobs: 120,
    coefficients: { names: ["x"], estimate: [1.5], std_error: [0.3], p: [0.001] },
    clusters: { variables: [], counts: {} },
    fixed_effects: [],
  }))
  writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify({
    schema: "sample_flow",
    version: 1,
    name: "flow",
    startRows: 120,
    finalRows: 120,
    steps: [],
  }))
  return { w, threadId }
}

afterEach(() => {
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevData
  if (prevStrict === undefined) delete process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS
  else process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = prevStrict
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test("validateDiagnosticFile 拒绝畸形 JSON、空对象、错 schema/kind、缺统计字段及超范围值", () => {
  const { w } = setupWorkspace("reject-json")
  const badCases: [string, string, string][] = [
    ["first_stage_f", "bad_json.json", "{not valid json"],
    ["first_stage_f", "empty_obj.json", "{}"],
    ["first_stage_f", "wrong_schema.json", JSON.stringify({ schema: "sample_flow", version: 1, startRows: 10, finalRows: 10, steps: [] })],
    ["first_stage_f", "wrong_kind.json", JSON.stringify({ schema: "diagnostic", kind: "pretrend", p: 0.4 })],
    ["first_stage_f", "bad_type.json", JSON.stringify({ schema: "diagnostic", kind: "first_stage_f", firstStageFStat: "18.5" })],
    ["first_stage_f", "bad_p.json", JSON.stringify({ schema: "diagnostic", kind: "first_stage_f", firstStageFStat: 18.5, p: 1.5 })],
    ["first_stage_f", "neg_f.json", JSON.stringify({ schema: "diagnostic", kind: "first_stage_f", firstStageFStat: -1 })],
    ["pretrend", "empty_leads.json", JSON.stringify({ schema: "diagnostic", kind: "pretrend", leads: [] })],
    ["pretrend", "leads_no_num.json", JSON.stringify({ schema: "diagnostic", kind: "pretrend", leads: [{ eventTime: -2, note: "bad" }] })],
    ["rdd_density", "bad_density.json", JSON.stringify({ schema: "diagnostic", kind: "density_test", p: 1.2 })],
    ["bandwidth_sensitivity", "zero_bw.json", JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", optimalBandwidth: 0, estimates: [1.0] })],
    ["first_stage_f", "bare_digits.txt", "1234567890\n"],
    ["first_stage_f", "placeholder.txt", "placeholder 123\n"],
    ["pretrend", "one_line.csv", "event_time,coef,se\n"],
    ["pretrend", "wrong_cols.csv", "foo,bar\n1,2\n"],
  ]
  for (const [diagName, rel, content] of badCases) {
    writeFileSync(path.join(w.outputs, rel), content)
    const res = validateDiagnosticFile(w, diagName === "rdd_density" ? "density_test" : diagName, rel)
    expect(res.ok).toBe(false)
  }

  // 空文本保留精确提示
  writeFileSync(path.join(w.outputs, "empty.txt"), "没有数字的说明文字")
  expect(validateDiagnosticFile(w, "pretrend", "empty.txt")).toEqual({ ok: false, note: "文件为空或里面没有数字" })
})

test("validateDiagnosticFile 接受各计量方法有效 JSON、嵌套引擎输出、CSV 与 Markdown 表格", () => {
  const { w } = setupWorkspace("accept")
  const goodCases: [string, string, string][] = [
    ["first_stage_f", "fs.json", JSON.stringify({ schema: "diagnostic", kind: "first_stage_f", firstStageFStat: 22.4, p: 0.0001, passed: true })],
    ["first_stage_f", "iv_engine.json", JSON.stringify({ method: "iv_test", weakInstrument: { firstStageStatistic: 19.2 } })],
    ["overid_or_exclusion", "overid_na.json", JSON.stringify({ schema: "diagnostic", kind: "overid_or_exclusion", applicable: false, reason: "恰好识别" })],
    ["pretrend", "pretrend.json", JSON.stringify({ schema: "diagnostic", kind: "pretrend", leads: [{ eventTime: -2, coef: 0.01 }, { eventTime: -1, coef: 0.0 }] })],
    ["heterogeneity_robust_estimator", "did2s.json", JSON.stringify({ schema: "diagnostic", kind: "heterogeneity_robust_estimator", estimator: "did2s", att: 0.45 })],
    ["common_support", "psm_cs.json", JSON.stringify({ matching: { common_support: { passed: true }, balance: { weighted_max_abs_smd: 0.04 } } })],
    ["balance", "psm_cs.json", JSON.stringify({ matching: { common_support: { passed: true }, balance: { weighted_max_abs_smd: 0.04 } } })],
    ["density_test", "density.json", JSON.stringify({ schema: "diagnostic", kind: "density_test", p: 0.62, stat: -0.49 })],
    ["bandwidth_sensitivity", "bw.json", JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", bandwidths: [{ bandwidth: 0.5, estimate: 1.2 }, { bandwidth: 1.0, estimate: 1.15 }] })],
    ["first_stage_f", "tests.csv", 'test,statistic,pValue,df,distribution,applicable\nfirst_stage_F,24.1,0.0001,1,"F(1,98)",True\n'],
    ["pretrend", "pretrend.md", "| 指标 | 数值 |\n| --- | --- |\n| pretrend p值 | 0.41 |\n"],
  ]
  for (const [diagName, rel, content] of goodCases) {
    writeFileSync(path.join(w.outputs, rel), content)
    const res = validateDiagnosticFile(w, diagName, rel)
    expect(res.ok).toBe(true)
  }
})

test("assessDelivery 在 flag 与 refuse 下按结构化检验决定通过/拒绝，并生成 computePendingValidators", () => {
  const { w, threadId } = setupWorkspace("strictness")
  writeFileSync(path.join(w.outputs, "bad_fs.json"), JSON.stringify({ schema: "diagnostic", kind: "first_stage_f", note: "no stat 123" }))

  process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "flag"
  const flagged = assessDelivery(
    w,
    threadId,
    { title: "IV", summary: "IV", method: { kind: "iv", implementation: "library", library: "linearmodels", diagnostics: [{ name: "first_stage_f", file: "bad_fs.json" }] } },
    ["main.result.json", "sample_flow.json", "bad_fs.json"],
  )
  expect(flagged.problems).toEqual([])
  expect(flagged.ledger.method?.diagnostics.find(d => d.name === "first_stage_f")?.present).toBe(false)

  process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
  const refused = assessDelivery(
    w,
    threadId,
    { title: "IV", summary: "IV", method: { kind: "iv", implementation: "library", library: "linearmodels", diagnostics: [{ name: "first_stage_f", file: "bad_fs.json" }] } },
    ["main.result.json", "sample_flow.json", "bad_fs.json"],
  )
  expect(refused.problems.length).toBeGreaterThan(0)
  expect(refused.ledger.method?.diagnostics.find(d => d.name === "first_stage_f")?.present).toBe(false)

  const validators = computePendingValidators({
    unconfirmedInputs: ["panel.xlsx"],
    latestDelivery: {
      id: randomUUID(),
      threadId,
      title: "IV",
      summary: "IV",
      createdAt: 1,
      files: [],
      verification: "unverified",
      reproduction: { status: "mismatch", reason: "hash mismatch", files: [], note: "note" },
      ledger: refused.ledger,
      inputs: [],
      environment: {},
    },
    verifications: [{ verificationId: randomUUID(), runId: randomUUID(), executionOutcome: "completed", differentCount: 2 }],
  })
  expect(validators.some(v => v.kind === "read_confirmation" && v.status === "pending")).toBe(true)
  expect(validators.some(v => v.kind === "method_diagnostic" && v.status === "failed")).toBe(true)
  expect(validators.some(v => v.kind === "reproduction" && v.status === "failed")).toBe(true)
  expect(validators.some(v => v.kind === "oracle_verification" && v.status === "failed")).toBe(true)
})

test("M5.1 硬化回归：bandwidth_sensitivity 配对、CSV 分词防误匹配、200KB UTF-8 安全切片与 overid_or_exclusion 别名去重", () => {
  const { w, threadId } = setupWorkspace("hardening")

  // 1. bandwidth_sensitivity rejects incomplete objects, negative bandwidth, bare numbers, and non-numeric Group 2 estimates
  const badBw = [
    JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", bandwidths: [{ bandwidth: 0.5 }] }),
    JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", bandwidths: [{ bandwidth: -0.5, estimate: 1.0 }] }),
    JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", bandwidths: [0.5, 1.0] }),
    JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", optimalBandwidth: 0.5, estimates: ["bad"] }),
    JSON.stringify({ schema: "diagnostic", kind: "bandwidth_sensitivity", optimalBandwidth: 0.5, estimates: [{}] }),
  ]
  badBw.forEach((body, idx) => {
    const rel = `bad_bw_${idx}.json`
    writeFileSync(path.join(w.outputs, rel), body)
    expect(validateDiagnosticFile(w, "bandwidth_sensitivity", rel).ok).toBe(false)
  })
  writeFileSync(path.join(w.outputs, "good_bw_group2.json"), JSON.stringify({
    schema: "diagnostic",
    kind: "bandwidth_sensitivity",
    optimalBandwidth: 0.5,
    estimates: [{ estimate: 1.1 }, { coef: 1.2 }],
  }))
  expect(validateDiagnosticFile(w, "bandwidth_sensitivity", "good_bw_group2.json").ok).toBe(true)

  // 2. csvColumnsAny token matching avoids 1-2 char substring false positives while accepting pval/pvalue/fstat
  const badCsvs: [string, string, string][] = [
    ["pretrend", "csv_price.csv", "price,qty\n10,2\n"],
    ["first_stage_f", "csv_foobar.csv", "foo,bar\n10,2\n"],
    ["pretrend", "csv_year_case.csv", "year,case\n2020,1\n"],
  ]
  for (const [diagName, rel, content] of badCsvs) {
    writeFileSync(path.join(w.outputs, rel), content)
    expect(validateDiagnosticFile(w, diagName, rel).ok).toBe(false)
  }
  const goodCsvs: [string, string, string][] = [
    ["pretrend", "csv_pvalue.csv", "pvalue,other\n0.42,1\n"],
    ["density_test", "csv_p_val.csv", "p_val,stat\n0.55,0.6\n"],
    ["first_stage_f", "csv_fstat.csv", "fstat,df\n21.5,1\n"],
  ]
  for (const [diagName, rel, content] of goodCsvs) {
    writeFileSync(path.join(w.outputs, rel), content)
    expect(validateDiagnosticFile(w, diagName, rel).ok).toBe(true)
  }

  // 3. Non-JSON >200KB UTF-8 text with multi-byte character straddling byte 200,000 is validated safely
  const prefix = "pretrend p=0.41\n"
  const padLen = 199_999 - Buffer.byteLength(prefix, "utf8")
  const bigMd = prefix + "a".repeat(padLen) + "中".repeat(4_000) + "\n"
  writeFileSync(path.join(w.outputs, "big_utf8.md"), bigMd)
  expect(validateDiagnosticFile(w, "pretrend", "big_utf8.md").ok).toBe(true)

  // 4. assessDelivery maps overid_or_exclusion cleanly onto canonical overid_test without duplicate entries
  writeFileSync(path.join(w.outputs, "fs_ok.json"), JSON.stringify({ schema: "diagnostic", kind: "first_stage_f", firstStageFStat: 20.5 }))
  writeFileSync(path.join(w.outputs, "overid_ok.json"), JSON.stringify({ schema: "diagnostic", kind: "overid_or_exclusion", stat: 0.4, p: 0.53 }))
  const assessed = assessDelivery(
    w,
    threadId,
    {
      title: "IV",
      summary: "IV alias check",
      method: {
        kind: "iv",
        implementation: "library",
        library: "linearmodels.IV2SLS",
        diagnostics: [
          { name: "first_stage_f", file: "fs_ok.json" },
          { name: "overid_or_exclusion", file: "overid_ok.json" },
        ],
      },
    },
    ["main.result.json", "sample_flow.json", "fs_ok.json", "overid_ok.json"],
  )
  expect(assessed.problems).toEqual([])
  const diags = assessed.ledger.method?.diagnostics ?? []
  expect(diags.filter(d => d.name === "overid_test")).toEqual([
    { name: "overid_test", required: false, present: true, file: "overid_ok.json", note: "已交付" },
  ])
  expect(diags.some(d => d.name === "overid_or_exclusion")).toBe(false)
})

test("Tier 5 硬化：density_test 禁单字符 p 误过、嵌套 applicable=false、>200KB JSON .txt 与否定短语方法推断", () => {
  const { w } = setupWorkspace("tier5")

  // 1. Bare "p" false positive rejected; explicit p-value / p= accepted
  writeFileSync(path.join(w.outputs, "fake_density.txt"), "placeholder: 1\n")
  expect(validateDiagnosticFile(w, "density_test", "fake_density.txt").ok).toBe(false)
  writeFileSync(path.join(w.outputs, "real_density.txt"), "rddensity p = 0.42\n")
  expect(validateDiagnosticFile(w, "density_test", "real_density.txt").ok).toBe(true)

  // 2. Nested applicable: false allows null optional fields (e.g., p: null), while invalid type still fails
  writeFileSync(path.join(w.outputs, "overid_nested_na.json"), JSON.stringify({
    overIdentification: { applicable: false, reason: "just-identified" },
    p: null,
  }))
  expect(validateDiagnosticFile(w, "overid_test", "overid_nested_na.json").ok).toBe(true)
  writeFileSync(path.join(w.outputs, "overid_nested_bad_p.json"), JSON.stringify({
    overIdentification: { applicable: false, reason: "just-identified" },
    p: "not-a-number",
  }))
  expect(validateDiagnosticFile(w, "overid_test", "overid_nested_bad_p.json").ok).toBe(false)

  // 3. Valid >200KB JSON stored in a .txt diagnostic file parses in full without 200k-char truncation
  const bigJsonTxt = JSON.stringify({
    schema: "diagnostic",
    kind: "first_stage_f",
    firstStageFStat: 24.5,
    note: "x".repeat(210_000),
  })
  writeFileSync(path.join(w.outputs, "big_diag.txt"), bigJsonTxt)
  expect(validateDiagnosticFile(w, "first_stage_f", "big_diag.txt").ok).toBe(true)

  // 4. inferMethodKind ignores negated method phrases without misrouting positive ones
  const baseSpec = {
    dependent: "y",
    explanatory: ["x"],
    controls: [],
    sample: "all",
    fixedEffects: [],
    clusterBy: [],
    inference: "HC1",
  }
  expect(inferMethodKind({ ...baseSpec, identification: "OLS without IV or matching" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "不使用工具变量，仅用线性回归" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "非平衡面板固定效应" })).toBe("panel_fe")
  expect(inferMethodKind({ ...baseSpec, identification: "IV without controls" })).toBe("iv")

  // 5. Non-JSON text files (.md/.txt/.log) starting with '[' or '{' are not forced through JSON.parse
  writeFileSync(path.join(w.outputs, "note.md"), "[Note] parallel_trends passed p = 0.42\n")
  expect(validateDiagnosticFile(w, "parallel_trends", "note.md")).toEqual({ ok: true, note: "已交付" })
  writeFileSync(path.join(w.outputs, "note.txt"), "{Header} parallel_trends p = 0.42\n")
  expect(validateDiagnosticFile(w, "parallel_trends", "note.txt")).toEqual({ ok: true, note: "已交付" })
  writeFileSync(path.join(w.outputs, "note.log"), "[2026-11-23] parallel_trends p = 0.42\n")
  expect(validateDiagnosticFile(w, "parallel_trends", "note.log")).toEqual({ ok: true, note: "已交付" })

  // 6. stripNegatedMethodPhrases handles excluded / excluding / avoiding clauses
  expect(inferMethodKind({ ...baseSpec, identification: "without IV; excluded PSM; we run OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "avoiding DID and IV; use PSM" })).toBe("psm")
  expect(inferMethodKind({ ...baseSpec, identification: "excluding IV, we apply DID" })).toBe("did")

  // 7. stripNegatedMethodPhrases handles comparative/imperative exclusions without breaking positive clauses
  expect(inferMethodKind({ ...baseSpec, identification: "without IV; instead we use OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "OLS rather than IV" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "OLS instead of DID" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "rather than IV, we use OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "instead of PSM, we use OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "exclude IV; run OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "avoid IV; run OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "unlike IV, we run OLS" })).toBe("ols")
  expect(inferMethodKind({ ...baseSpec, identification: "not only IV, also OLS" })).toBe("iv")
  expect(inferMethodKind({ ...baseSpec, identification: "OLS rather than PSM using IV" })).toBe("iv")

  // 8. stripNegatedMethodPhrases bilingual punctuation/transitions, inline parenthetical aliases, contractions, comma lists, and CJK 非 triggers
  const r18Cases: [string, string | null][] = [
    ["no IV，使用OLS", "ols"],
    ["not using IV，改用DID", "did"],
    ["rather than IV，使用固定效应", "panel_fe"],
    ["不使用IV, using OLS", "ols"],
    ["不使用IV; run DID", "did"],
    ["no IV：使用OLS", "ols"],
    ["不使用IV: use OLS", "ols"],
    ["OLS without IV (2SLS)", "ols"],
    ["OLS rather than IV (2SLS) or PSM", "ols"],
    ["不使用工具变量（IV），仅用OLS", "ols"],
    ["不使用双重差分(DID)，使用OLS", "ols"],
    ["cannot use IV, use OLS", "ols"],
    ["can't use IV, use OLS", "ols"],
    ["don't use IV, use OLS", "ols"],
    ["doesn't use IV, use OLS", "ols"],
    ["didn't apply IV, run OLS", "ols"],
    ["won't use IV, use OLS", "ols"],
    ["wouldn't use IV, use OLS", "ols"],
    ["shouldn't use IV, use OLS", "ols"],
    ["couldn't use IV, use OLS", "ols"],
    ["instead of IV we use OLS", "ols"],
    ["OLS without IV, PSM, or DID", "ols"],
    ["非2SLS，使用OLS", "ols"],
    ["非iv2sls，使用OLS", "ols"],
    ["非iv_2sls，使用OLS", "ols"],
    ["非staggered，使用OLS", "ols"],
    ["非matching，使用OLS", "ols"],
    ["非fe，使用OLS", "ols"],
    ["非ols，使用DID", "did"],
    // Positive controls that MUST NOT be broken
    ["OLS (without FE)", "ols"],
    ["without IV (using DID instead)", "did"],
    ["不使用IV（改用DID）", "did"],
    ["IV (2SLS) rather than OLS", "iv"],
    ["not just IV, also OLS", "iv"],
    ["without IV, we use DID", "did"],
    ["no IV, no DID, OLS", "ols"],
    ["非平衡面板固定效应", "panel_fe"],
    // R19 semantic cases: non-Oxford conjunctions, CJK 非倾向得分匹配（PSM）, new CJK negation triggers, plural fixed effects
    ["OLS without IV, PSM and DID", "ols"],
    ["OLS without IV, PSM or DID", "ols"],
    ["without IV, we use DID and OLS", "did"],
    ["without IV, and instead we use OLS", "ols"],
    ["非倾向得分匹配（PSM），改用OLS", "ols"],
    ["不采用IV，改用OLS", "ols"],
    ["未用IV，改用OLS", "ols"],
    ["放弃IV，改用OLS", "ols"],
    ["排除IV，采用OLS", "ols"],
    ["避免使用IV，采用OLS", "ols"],
    ["non-iv; fixed effects", "panel_fe"],
  ]
  for (const [identification, expected] of r18Cases) {
    expect(inferMethodKind({ ...baseSpec, identification })).toBe(expected)
  }

  // 9. ReDoS immunity benchmark: long English and CJK comma/conjunction lists execute in < 5ms
  const xList22 = Array.from({ length: 22 }, (_, i) => `x${i + 1}`).join(", ")
  const redosInputs: [string, string][] = [
    [`OLS without ${xList22}, using FE`, "ols"],
    [`OLS without ${xList22}, using fixed effects`, "panel_fe"],
    [`without ${"a, ".repeat(200)}use OLS`, "ols"],
    [`不使用${"a、".repeat(200)}改用OLS`, "ols"],
    [`不使用${"a，".repeat(200)}改用OLS`, "ols"],
    [`without ${"a, and ".repeat(100)}use OLS`, "ols"],
  ]
  for (const [identification, expected] of redosInputs) {
    const t0 = performance.now()
    const got = inferMethodKind({ ...baseSpec, identification })
    const dt = performance.now() - t0
    expect(got).toBe(expected)
    expect(dt).toBeLessThan(5)
  }
})

test("validateDiagnosticFile 兼容 Kausal save_result/save_structured_result（列式 coefficients 与字典/空 df）且严拒无效值", () => {
  const { w } = setupWorkspace("save-result-diag")

  // 1. 合法 save_structured_result / save_result JSON：pretrend / placebo / heterogeneity_robust_estimator
  const validSaveResults: [string, string, Record<string, unknown>][] = [
    [
      "pretrend",
      "pretrend_wald.json",
      {
        schema_version: 2,
        label: "pretrend",
        nobs: 4692,
        df: {},
        coefficients: {
          names: ["lead_-3", "lead_-2"],
          estimate: [0.004, -0.001],
          std_error: [0.003, 0.002],
          p: [0.21, 0.62],
        },
      },
    ],
    [
      "placebo",
      "placebo_att.json",
      {
        schema_version: 2,
        label: "placebo",
        library: "statspai",
        model_class: "CausalResult",
        nobs: 1932,
        df: { k: 1 },
        coefficients: {
          names: ["ATT"],
          estimate: [0.0024],
          std_error: [0.0026],
          p: [0.3477],
        },
      },
    ],
    [
      "heterogeneity_robust_estimator",
      "cs_att.json",
      {
        schema_version: 2,
        label: "Callaway-Sant'Anna",
        library: "statspai",
        model_class: "CausalResult",
        nobs: 4692,
        df: null,
        coefficients: {
          names: ["ATT"],
          estimate: [-0.0038],
          std_error: [0.0027],
          p: [0.1605],
        },
      },
    ],
  ]
  for (const [diagName, rel, payload] of validSaveResults) {
    writeFileSync(path.join(w.outputs, rel), JSON.stringify(payload))
    expect(validateDiagnosticFile(w, diagName, rel)).toEqual({ ok: true, note: "已交付" })
  }

  // 2. 畸形/越界/空系数/坏 df/无 schema_version/无推断量/倒挂置信区间仍必须确定性拒收
  const invalidSaveResults: [string, string, Record<string, unknown>][] = [
    ["pretrend", "bad_no_sv.json", { nobs: 100, coefficients: { names: ["x"], estimate: [0.1], std_error: [0.05], p: [0.2] } }],
    ["placebo", "bad_no_infer.json", { schema_version: 2, nobs: 100, df: {}, coefficients: { names: ["x"], estimate: [0.1] } }],
    ["placebo", "bad_ci_inverted.json", { schema_version: 2, nobs: 100, df: {}, coefficients: { names: ["x"], estimate: [0.1], ci_low: [0.5], ci_high: [0.1] } }],
    ["heterogeneity_robust_estimator", "plain_twfe.json", { schema_version: 2, label: "TWFE", library: "pyfixest", model_class: "Feols", spec: "y ~ treat | id + year", nobs: 100, df: { resid: 90 }, coefficients: { names: ["treat"], estimate: [0.42], std_error: [0.08], p: [0.0001] } }],
    ["heterogeneity_robust_estimator", "sdk_twfe_method.json", { schema_version: 2, method: "did_twfe", label: "TWFE", library: "killstata", model_class: "EconometricResult", nobs: 200, df: {}, coefficients: { names: ["treat"], estimate: [0.31], std_error: [0.07], p: [0.001] } }],
    ["heterogeneity_robust_estimator", "plain_causalresult.json", { schema_version: 2, label: "2x2 DID", library: "statspai", model_class: "CausalResult", spec: "y ~ did", nobs: 200, df: {}, coefficients: { names: ["did"], estimate: [0.22], std_error: [0.05], p: [0.001] } }],
    ["placebo", "bad_empty_coef.json", { schema_version: 2, nobs: 100, df: {}, coefficients: { names: [], estimate: [] } }],
    ["placebo", "bad_str_coef.json", { schema_version: 2, nobs: 100, df: {}, coefficients: { names: ["ATT"], estimate: ["0.1"] } }],
    ["placebo", "bad_p_oob.json", { schema_version: 2, nobs: 100, df: {}, coefficients: { names: ["ATT"], estimate: [0.1], p: [1.5] } }],
    ["placebo", "bad_se_neg.json", { schema_version: 2, nobs: 100, df: {}, coefficients: { names: ["ATT"], estimate: [0.1], std_error: [-0.05] } }],
    ["pretrend", "bad_df_str.json", { schema_version: 2, nobs: 100, df: "bad", coefficients: { names: ["lead_-2"], estimate: [0.01], p: [0.4] } }],
    ["pretrend", "bad_df_neg.json", { schema_version: 2, nobs: 100, df: { resid: -5 }, coefficients: { names: ["lead_-2"], estimate: [0.01], p: [0.4] } }],
    ["pretrend", "bad_diag_df_zero.json", { schema: "diagnostic", kind: "pretrend", p: 0.42, df: 0 }],
    ["pretrend", "bad_diag_df_str.json", { schema: "diagnostic", kind: "pretrend", p: 0.42, df: "bad" }],
  ]
  for (const [diagName, rel, payload] of invalidSaveResults) {
    writeFileSync(path.join(w.outputs, rel), JSON.stringify(payload))
    expect(validateDiagnosticFile(w, diagName, rel).ok).toBe(false)
  }

  // 3. [P1-2] 严格模式下普通 TWFE main_result.json 不得直接冒充 staggered_did 必做/建议诊断
  const { w: w2, threadId: tid2 } = setupWorkspace("twfe-bypass", "staggered_did")
  writeFileSync(path.join(w2.outputs, "main.result.json"), JSON.stringify({
    schema_version: 2,
    label: "TWFE baseline",
    dependent: "y",
    library: "pyfixest",
    model_class: "Feols",
    spec: "y ~ x | id + year",
    vcov: { type: "CRV1" },
    nobs: 120,
    df: { resid: 100 },
    coefficients: { names: ["x"], estimate: [0.42], std_error: [0.08], p: [0.0001] },
    clusters: { variables: [], counts: {} },
    fixed_effects: [],
  }))
  process.env.KILLSTATA_DIAGNOSTICS_STRICTNESS = "refuse"
  const fakeMethod = {
    kind: "staggered_did",
    implementation: "library" as const,
    library: "pyfixest",
    diagnostics: [
      { name: "pretrend", file: "main.result.json" },
      { name: "heterogeneity_robust_estimator", file: "main.result.json" },
      { name: "placebo", file: "main.result.json" },
    ],
  }
  for (const opts of [{ forceEstimation: true, mainResult: "main.result.json" }, { forceEstimation: true }]) {
    const blocked = assessDelivery(
      w2,
      tid2,
      { title: "Fake Staggered DID", summary: "Attempt to reuse plain TWFE main result as all diagnostics", method: fakeMethod },
      ["main.result.json", "sample_flow.json"],
      opts,
    )
    expect(blocked.problems.length).toBeGreaterThan(0)
    for (const dName of ["pretrend", "heterogeneity_robust_estimator", "placebo"]) {
      expect(blocked.ledger.method?.diagnostics.find(d => d.name === dName)?.present).toBe(false)
    }
  }

  // 4. [P1-2 复核加固] 多结果文件且省略 options.mainResult，以及 ./ 路径别名，均不得绕过主结果防复用守卫
  writeFileSync(path.join(w2.outputs, "cs_att.json"), JSON.stringify({
    schema_version: 2,
    label: "Callaway-Sant'Anna",
    dependent: "y",
    library: "statspai",
    model_class: "CausalResult",
    spec: "Callaway and Sant'Anna (2021)",
    nobs: 120,
    df: null,
    coefficients: { names: ["ATT"], estimate: [0.35], std_error: [0.09], p: [0.001] },
    clusters: { variables: [], counts: {} },
    fixed_effects: [],
  }))
  const multiBlocked = assessDelivery(
    w2,
    tid2,
    {
      title: "Multi-Result Reuse Bypass Attempt",
      summary: "Two result JSONs, omitted mainResult, plus ./ alias",
      method: {
        kind: "staggered_did",
        implementation: "library",
        library: "pyfixest",
        diagnostics: [
          { name: "pretrend", file: "main.result.json" },
          { name: "placebo", file: "./main.result.json" },
          { name: "heterogeneity_robust_estimator", file: "cs_att.json" },
        ],
      },
    },
    ["main.result.json", "./main.result.json", "cs_att.json", "sample_flow.json"],
    { forceEstimation: true },
  )
  expect(multiBlocked.problems.length).toBeGreaterThan(0)
  expect(multiBlocked.ledger.method?.diagnostics.find(d => d.name === "pretrend")?.present).toBe(false)
  expect(multiBlocked.ledger.method?.diagnostics.find(d => d.name === "placebo")?.present).toBe(false)
  expect(multiBlocked.ledger.method?.diagnostics.find(d => d.name === "heterogeneity_robust_estimator")?.present).toBe(true)
})
