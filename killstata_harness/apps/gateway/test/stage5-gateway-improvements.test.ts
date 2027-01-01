// Stage 5 Gateway 与提示词根治回归测试：覆盖 #1/#2/#3/#4/#7 全部正反边界与真实 Python 签名/AST 对齐。
import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { paths } from "../src/config"
import { DataProfileManager } from "../src/data-profile"
import { createDelivery, precheckFreeDelivery } from "../src/delivery"
import { assessDelivery, checkSampleFlow, collectEngineDecisions, CONFIRM_LABEL, confirmMainSpec, KIND_LABEL, KINDS, parseMainSpec, sameEstimand } from "../src/ledger"
import { isDeterministicMethod } from "../src/ledger-helpers"
import { providerById, providers } from "../src/providers"
import { redact } from "../src/redact"
import { extractReportFailureDetail } from "../src/reports"
import {
  buildMethodRunnableSnippet,
  parseInspectRequest,
  ResearchInspectError,
  ResearchInspectService,
} from "../src/research-inspect"
import { KAUSAL_SDK_METHODS } from "../src/research-inspect-catalog"
import {
  DEFAULT_REASONING_MAX_OUTPUT_TOKENS,
  resolveEffectiveMaxOutputTokens,
  type Settings,
} from "../src/settings"
import { formatCardSignature } from "../src/statspai-tiers"
import { bindThreadProfile } from "../src/thread-profiles"
import { WorkspaceWorker } from "../src/worker"
import {
  formatSpecRefusalCircuitMessage,
  SPEC_REFUSAL_STOP_DIRECTIVE,
  specFingerprint,
  SpecRefusalGuard,
} from "../src/worker-notices"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const envSnap = captureEnvSnapshot()
const CACHE_DIR = path.resolve(import.meta.dir, "../../../.cache/stage5-gw-tests")
mkdirSync(CACHE_DIR, { recursive: true })
const tempDirs: string[] = []

afterEach(() => {
  restoreEnvSnapshot(envSnap)
  while (tempDirs.length) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {}
  }
})

function makeWorkspace(tag: string): { w: WorkspacePaths; tid: string } {
  const dir = mkdtempSync(path.join(CACHE_DIR, `${tag}-`))
  tempDirs.push(dir)
  process.env.KILLSTATA_DATA_DIR = dir
  process.env.DEEPSEEK_API_KEY = "synthetic-only"
  const ws = createWorkspace(`stage5-${tag}`)
  const w = workspacePaths(ws.id)
  mkdirSync(w.inputs, { recursive: true })
  mkdirSync(w.outputs, { recursive: true })
  return { w, tid: randomUUID() }
}

function makeResult(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 2,
    label: "main",
    dependent: "dep_var",
    library: "pyfixest",
    model_class: "Feols",
    spec: "dep_var ~ x | firm_id + year",
    coefficients: {
      names: ["x"],
      estimate: [1.25],
      std_error: [0.25],
      t: [5.0],
      p: [0.0001],
      ci_low: [0.76],
      ci_high: [1.74],
    },
    vcov: { names: ["x"], matrix: [[0.0625]], type: "CRV1", detail: null },
    nobs: 200,
    df: { k: 1, resid: 190 },
    fixed_effects: ["firm_id", "year"],
    clusters: { variables: ["firm_id"], counts: { firm_id: 40 }, note: null },
    sample: { nobs: 200, used_rows: 200, mask: null, mask_note: null, index: null },
    converged: true,
    ...overrides,
  }
}

describe("#1 ledger.ts SampleFlow 新可选字段与不变量守卫", () => {
  const makeRichFlow = () => ({
    schema: "sample_flow",
    version: 1,
    name: "企业主表",
    sourceRawRows: 520,
    startRows: 500,
    finalRows: 380,
    steps: [
      {
        reason: "非删行零值审计",
        kind: "variable_construction",
        before: 500,
        after: 500,
        dropped: 0,
        metrics: { zero_trade: 120, share_zero: 0.24, total_assets_sum: 1e20, has_panel: true, note: "PPML保留全量", empty_tag: null },
      },
      {
        reason: "合并宏观表",
        kind: "sample_filter",
        before: 500,
        after: 400,
        dropped: 100,
        merge: {
          rightName: "宏观年表",
          on: ["city", "year"],
          how: "inner",
          relationship: "many_to_one",
          leftRows: 500,
          rightRows: 80,
          matched: 400,
          leftOnly: 100,
          rightOnly: 5,
          rightFlow: { startRows: 83, finalRows: 80, sourceRawRows: 86, name: "宏观原表" },
        },
      },
      {
        reason: "高维 FE 剔除单期单例组",
        kind: "estimation",
        before: 400,
        after: 380,
        dropped: 20,
      },
      {
        reason: "确认无新增缺失",
        kind: "estimation",
        before: 380,
        after: 380,
        dropped: 0,
      },
    ],
  })

  test("放行并规范保留 sourceRawRows / estimation / metrics / merge.rightFlow，向后兼容旧格式", () => {
    const rich = makeRichFlow()
    expect(checkSampleFlow(rich)).toEqual([])

    const legacy = {
      schema: "sample_flow",
      version: 1,
      name: "legacy.csv",
      startRows: 200,
      finalRows: 180,
      steps: [{ reason: "dropna", kind: "missing_handling", before: 200, after: 180, dropped: 20 }],
    }
    expect(checkSampleFlow(legacy)).toEqual([])

    const { w, tid } = makeWorkspace("s5-flow")
    writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify(rich))
    writeFileSync(path.join(w.outputs, "main.json"), JSON.stringify(makeResult({ nobs: 380 })))
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "dep_var",
        explanatory: ["x"],
        controls: [],
        sample: "N=380",
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        inference: "企业聚类",
        identification: "panel_fe",
      }),
    )
    expect(KINDS).toContain("estimation")
    expect(KIND_LABEL.estimation).toBe("估计样本")
    mkdirSync(path.join(w.outputs, "ledger"), { recursive: true })
    writeFileSync(
      path.join(w.outputs, "ledger", "decisions.jsonl"),
      `${JSON.stringify({ kind: "estimation", content: "HDFE 剔除 20 条单期单例组", basis: "fixef_rm=singleton" })}\n`,
    )
    const collected = collectEngineDecisions(w, tid, "t1", [], "")
    expect(collected.some((d) => d.kind === "estimation" && d.content.includes("单期单例组"))).toBe(true)
    const assessed = assessDelivery(
      w,
      tid,
      { title: "rich flow", summary: "ok", method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" } },
      ["main.json", "sample_flow.json"],
    )
    expect(assessed.problems).toEqual([])
    const sf = assessed.ledger.sampleFlow!
    expect(sf.sourceRawRows).toBe(520)
    expect(sf.steps[0]!.metrics).toEqual({
      zero_trade: 120,
      share_zero: 0.24,
      total_assets_sum: 1e20,
      has_panel: true,
      note: "PPML保留全量",
      empty_tag: null,
    })
    expect(sf.steps[1]!.merge?.rightFlow).toEqual({ startRows: 83, finalRows: 80, sourceRawRows: 86, name: "宏观原表" })
    expect(sf.steps[2]!.kind).toBe("estimation")
    expect(assessed.ledger.decisions.some((d) => d.kind === "estimation" && d.content.includes("单期单例组"))).toBe(true)
  })

  test("严格拒绝非法新字段与篡改算术不变量", () => {
    const badCases: Array<(d: any) => void> = [
      (d) => { d.sourceRawRows = 0 },
      (d) => { d.sourceRawRows = -10 },
      (d) => { d.sourceRawRows = 12.5 },
      (d) => { d.sourceRawRows = "520" },
      (d) => { d.steps[2].after = 405; d.steps[2].dropped = -5; d.steps[3].before = 405; d.steps[3].after = 405; d.finalRows = 405 }, // estimation 不允许增行
      (d) => { d.steps[0].metrics = "not-a-dict" },
      (d) => { d.steps[0].metrics = { nested: { a: 1 } } },
      (d) => { d.steps[0].metrics = { arr: [1, 2] } },
      (d) => { d.steps[0].metrics = { badNum: Number.NaN } },
      (d) => { d.steps[0].metrics = { badInf: Number.POSITIVE_INFINITY } },
      (d) => { d.steps[0].metrics = { badCtrl: "line1\nline2" } },
      (d) => { d.steps[0].metrics = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i])) },
      (d) => { d.steps[1].merge.rightFlow = "bad" },
      (d) => { d.steps[1].merge.rightFlow.finalRows = 79 }, // 与 merge.rightRows=80 不一致
      (d) => { d.steps[1].merge.rightFlow.sourceRawRows = 0 },
      (d) => { d.steps[1].merge.rightFlow.startRows = -1 },
      (d) => { d.steps[1].merge.matched = 399 }, // 原有算术不变量仍硬拒
    ]
    for (const mutate of badCases) {
      const doc = makeRichFlow()
      mutate(doc)
      expect(checkSampleFlow(doc).length).toBeGreaterThan(0)
    }
  })
})

describe("#2 settings.ts 思考型模型 maxOutputTokens 默认扩容", () => {
  const makeUpstream = (
    providerId: string,
    overrides: Partial<Settings> = {},
  ) => {
    const provider = providerById(providerId)!
    expect(provider).toBeDefined()
    const settings: Settings = {
      provider: provider.id,
      model: provider.defaultModel,
      region: provider.regions[0]!.id,
      modelInfo: { contextWindow: 131072, images: null },
      imageInputEnabled: true,
      ...overrides,
    }
    return { provider, settings }
  }

  test("全 26 家内置厂商默认配置仅 5 家思考模型扩容至 32768，其余 21 家默认非思考不误发大上限", () => {
    expect(DEFAULT_REASONING_MAX_OUTPUT_TOKENS).toBe(32768)
    const defaultReasoningIds = new Set(["deepseek", "minimax", "scnet", "infiniai", "ppio"])
    const expanded: string[] = []
    const untouched: string[] = []
    for (const p of providers) {
      const cap = resolveEffectiveMaxOutputTokens(makeUpstream(p.id))
      if (defaultReasoningIds.has(p.id)) {
        expect(cap).toBe(32768)
        expanded.push(p.id)
      } else {
        expect(cap).toBeUndefined()
        untouched.push(p.id)
      }
    }
    expect(expanded.length).toBe(5)
    expect(untouched.length).toBe(21)
    expect(providers.length).toBe(26)
  })

  test("思考模型名或显式开启 reasoningEffort 时安全扩容至 min(32768, 上限)，且不越过低上限模型/厂商", () => {
    // 思考模型 + 高上限声明 -> 32768
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("deepseek", { modelInfo: { contextWindow: 1048576, images: null, maxOutputTokens: 393216 } }))).toBe(32768)
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("anthropic", { protocol: "anthropic-messages", reasoningEffort: "high", modelInfo: { contextWindow: 200000, images: true, maxOutputTokens: 64000 } }))).toBe(32768)
    // anthropic 未开 reasoningEffort 时严格保持既有 8192 上限语义
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("anthropic", { protocol: "anthropic-messages", modelInfo: { contextWindow: 200000, images: true, maxOutputTokens: 16384 } }))).toBe(8192)
    // 思考模型 + 低上限声明 -> 卡在模型声明上限，绝不发 32768 触发 400
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("openai", { model: "o3-mini", modelInfo: { contextWindow: 128000, images: true, maxOutputTokens: 4096 } }))).toBe(4096)
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("anthropic", { protocol: "anthropic-messages", reasoningEffort: "high", modelInfo: { contextWindow: 200000, images: true, maxOutputTokens: 16384 } }))).toBe(16384)
    // 各类思考模型名自动扩容；非思考模型名（如 deepseek-chat / gpt-4o / qwen-plus / o365）不扩容
    for (const [pid, model] of [
      ["deepseek", "deepseek-reasoner"],
      ["deepseek", "deepseek-v4"],
      ["openai", "o3-mini"],
      ["qwen", "qwq-32b"],
      ["moonshot", "kimi-k2-thinking"],
      ["zhipu", "GLM-5.3-Flash"],
      ["minimax", "MiniMax-M3.1-Flash"],
      ["hunyuan", "hunyuan-t1-latest"],
      ["xai", "grok-3-mini"],
    ] as const) {
      expect(resolveEffectiveMaxOutputTokens(makeUpstream(pid, { model }))).toBe(32768)
    }
    for (const [pid, model] of [
      ["deepseek", "deepseek-chat"],
      ["openai", "gpt-4o"],
      ["openai", "gpt-o365"],
      ["qwen", "qwen-plus"],
      ["zhipu", "glm-4.6"],
      ["minimax", "MiniMax-M2.5"],
    ] as const) {
      expect(resolveEffectiveMaxOutputTokens(makeUpstream(pid, { model }))).toBeUndefined()
    }
    // 低上限厂商 stepfun：默认 step-2-16k 不扩容；开思考或切 step-r1 时卡在厂商上限 8192；声明高上限时封顶 32768
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("stepfun"))).toBeUndefined()
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("stepfun", { reasoningEffort: "high" }))).toBe(8192)
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("stepfun", { model: "step-r1-v-mini" }))).toBe(8192)
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("stepfun", { reasoningEffort: "high", modelInfo: { contextWindow: 128000, images: null, maxOutputTokens: 65536 } }))).toBe(32768)
  })

  test("非思考型厂商、关闭思考或用户显式手填时严格保持原语义", () => {
    for (const nonReasoning of ["agnes", "ollama", "spark", "sensenova"]) {
      expect(resolveEffectiveMaxOutputTokens(makeUpstream(nonReasoning))).toBeUndefined()
      expect(resolveEffectiveMaxOutputTokens(makeUpstream(nonReasoning, { model: "deepseek-r1", reasoningEffort: "high" }))).toBeUndefined()
    }
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("deepseek", { reasoningEffort: "off" }))).toBeUndefined()
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("deepseek", { maxOutputTokens: 2048 }))).toBe(2048)
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("openai", { maxOutputTokens: 8192, modelInfo: { contextWindow: 128000, images: true, maxOutputTokens: 4096 } }))).toBe(4096)
    expect(resolveEffectiveMaxOutputTokens(makeUpstream("deepseek", { maxOutputTokens: 65536, modelInfo: { contextWindow: 1048576, images: null, maxOutputTokens: 131072 } }))).toBe(65536)
  })
})

describe("#3 research_inspect(methods) 9 项工作流 API、前缀归一、Top-3 建议、签名扩容与 base-instructions", () => {
  test("新增 9 个核心工作流/校验/存结果 API 签名与真实 Python inspect.signature 对齐且全部 20 个 SDK snippet 通过 ast.parse", async () => {
    const { w } = makeWorkspace("s5-sdk")
    const svc = new ResearchInspectService(path.basename(w.root), w, new DataProfileManager(), async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
    const ctx = { threadId: randomUUID(), turnId: randomUUID(), isCurrent: () => true }

    const expectedNew = [
      ["sdk_sample_flow", "SampleFlow", ["df", "name=", "key="]],
      ["sdk_save_result", "save_result", ["model, path", "dependent=", "fixed_effects=", "estimand="]],
      ["sdk_save_structured_result", "save_structured_result", ["terms", "estimates", "std_errors=", "converged=", "library", "method"]],
      ["sdk_smoke_check", "smoke_check", ["estimator, simulate, truth", "seed=", "min_ratio=", "max_ratio="]],
      ["sdk_crosscheck", "crosscheck", ["value, reference", "tol", "reference_name="]],
      ["sdk_recovery_check", "recovery_check", ["estimator, simulate, truth", "tol", "reps="]],
      ["sdk_ar_f_confidence_set", "ar_f_confidence_set", ["y, x, z, w", "alpha=0.05"]],
      ["sdk_read_table", "read_table", ["source", "sheet=", "allow_alternate_sheet="]],
      ["sdk_checked_merge", "checked_merge", ["left, right, on", "relationship=", "how=", "flow="]],
    ] as const

    for (const [id, fn, tokens] of expectedNew) {
      const detail = (await svc.forModel({ action: "methods", methodId: id }, ctx, async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))) as any
      expect(detail.method.fn).toBe(fn)
      expect(detail.method.returnFields?.length).toBeGreaterThan(0)
      for (const tok of tokens) expect(detail.method.signature).toContain(tok)
    }

    // 与真实 Python 模块 inspect.signature 参数名对齐校验 + 全 20 个 SDK snippet ast.parse 校验
    const sdkSnippets = KAUSAL_SDK_METHODS.map((m) => ({
      id: m.id,
      fn: m.fn,
      signature: m.signature,
      code: buildMethodRunnableSnippet(m),
    }))
    const pyCheck = spawnSync(
      paths.python,
      [
        "-c",
        `import ast, inspect, json, re, sys
sys.path.insert(0, sys.argv[1])
from killstata_econometrics_engine import research, validation, ar_f, ledger, save_result, tables, dataprep
real_objs = {
    "SampleFlow": ledger.SampleFlow.__init__,
    "save_result": save_result.save_result,
    "save_structured_result": save_result.save_structured_result,
    "smoke_check": validation.smoke_check,
    "crosscheck": validation.crosscheck,
    "recovery_check": validation.recovery_check,
    "ar_f_confidence_set": ar_f.ar_f_confidence_set,
    "read_table": tables.read_table,
    "checked_merge": dataprep.checked_merge,
}
items = json.load(sys.stdin)
ast_errs = []
sig_mismatches = []
for x in items:
    try:
        ast.parse(x["code"])
    except SyntaxError as e:
        ast_errs.append((x["id"], str(e)))
    fn = x["fn"]
    if fn in real_objs:
        real_params = [p for p in inspect.signature(real_objs[fn]).parameters.keys() if p != "self"]
        sig_body = x["signature"].split("(", 1)[1].rsplit(")", 1)[0]
        doc_params = [re.split(r"\\s*=\\s*", p.strip())[0] for p in sig_body.split(",") if p.strip() not in ("", "*", "/")]
        missing = [p for p in real_params if p not in doc_params]
        if missing:
            sig_mismatches.append((fn, missing))
print(json.dumps({"count": len(items), "astErrs": ast_errs, "sigMismatches": sig_mismatches}))`,
        path.join(paths.engine, "src"),
      ],
      { input: JSON.stringify(sdkSnippets), encoding: "utf8", timeout: 30_000 },
    )
    expect(pyCheck.status).toBe(0)
    const report = JSON.parse(pyCheck.stdout)
    expect(report.count).toBe(20)
    expect(report.astErrs).toEqual([])
    expect(report.sigMismatches).toEqual([])
  })

  test("methodId 前缀归一化命中、未命中返回 Top-3 模糊候选 suggestions、非法穿越仍拒收", async () => {
    const { w } = makeWorkspace("s5-norm")
    const svc = new ResearchInspectService(path.basename(w.root), w, new DataProfileManager(), async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
    const ctx = { threadId: randomUUID(), turnId: randomUUID(), isCurrent: () => true }

    const cases: Array<[string, string]> = [
      ["killstata_fit_iv_2sls", "fit_iv_2sls"],
      ["sp.callaway_santanna", "callaway_santanna"],
      ["statspai.threshold", "threshold"],
      ["pf.feols", "feols"],
      ["pf.did2s", "fit_staggered_did"],
      ["SampleFlow", "SampleFlow"],
      ["sampleflow", "SampleFlow"],
    ]
    for (const [rawId, expectedFn] of cases) {
      const res = (await svc.forModel({ action: "methods", methodId: rawId }, ctx, async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))) as any
      expect(res.method.fn).toBe(expectedFn)
    }

    // 未命中但接近真实方法 -> inspect_missing 且返回 Top-3 suggestions
    let caught: unknown
    try {
      await svc.forModel({ action: "methods", methodId: "callaway_santan" }, ctx, async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ResearchInspectError)
    const err = caught as ResearchInspectError
    expect(err.code).toBe("inspect_missing")
    expect(err.suggestions?.length).toBeGreaterThanOrEqual(1)
    expect(err.suggestions!.length).toBeLessThanOrEqual(3)
    expect(err.suggestions!.some((s) => s.fn === "callaway_santanna")).toBe(true)
    expect(err.message).toContain("callaway_santanna")

    // 非法路径穿越与畸形字符仍硬拒
    for (const badId of ["../evil", "a..b", "/etc/passwd", ".hidden", "foo."]) {
      expect(() => parseInspectRequest({ action: "methods", methodId: badId })).toThrow(ResearchInspectError)
    }
  })

  test("扩充中文同义词命中与 formatCardSignature maxOptional=18 关键参数保底与 returnFields", async () => {
    const { w } = makeWorkspace("s5-zh")
    const svc = new ResearchInspectService(path.basename(w.root), w, new DataProfileManager(), async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
    const ctx = { threadId: randomUUID(), turnId: randomUUID(), isCurrent: () => true }
    const search = async (query: string) =>
      ((await svc.forModel({ action: "methods", query }, ctx, async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))) as any)
        .methods.map((m: any) => m.fn)

    expect(await search("门槛回归")).toContain("threshold")
    expect(await search("动态面板")).toContain("xtabond")
    expect(await search("Fama-MacBeth")).toContain("fama_macbeth")
    expect(await search("合成控制")).toContain("synth")
    expect(await search("分位数")).toContain("qreg")
    expect(await search("面板计数")).toContain("fit_discrete_count")
    expect(await search("空间面板")).toContain("spatial_panel")
    expect(await search("样本流")).toContain("SampleFlow")
    expect(await search("冒烟")).toContain("smoke_check")

    // 22 个可选参数中排在末尾的高频关键参数必须被保底保留，且总可选参数上限为 18
    const props: Record<string, { default: unknown }> = { data: { default: undefined }, y: { default: undefined } }
    for (let i = 1; i <= 16; i++) props[`opt_${i}`] = { default: i }
    for (const key of ["cluster", "vce", "absorb", "n_boot", "seed", "ref_p", "method", "covariates", "robust", "weights"]) {
      props[key] = { default: null }
    }
    const sig = formatCardSignature("sp_demo", { parameters: { required: ["data", "y"], properties: props } })
    for (const key of ["cluster=", "vce=", "absorb=", "n_boot=", "seed=", "ref_p=", "method=", "covariates=", "robust=", "weights="]) {
      expect(sig).toContain(key)
    }
    expect(sig).toContain("(+8 params)")

    // 方法详情透出返回对象属性提示
    const sunDetail = (await svc.forModel({ action: "methods", methodId: "sun_abraham" }, ctx, async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))) as any
    expect(sunDetail.method.returnSummary).toContain("CausalResult")
    expect(sunDetail.method.returnFields?.length).toBeGreaterThan(0)

    // base-instructions.md 补齐 HDFE singleton 与工程避坑速记且保持精简与受管区块
    const base = readFileSync(path.join(paths.harnessRoot, "config/base-instructions.md"), "utf8")
    expect(Buffer.byteLength(base, "utf8")).toBeLessThan(65536)
    expect(base).toContain("<!-- managed-only-start -->")
    expect(base).toContain("<!-- managed-only-end -->")
    expect(base).toContain('fixef_rm="singleton"')
    expect(base).toContain('fixef_rm="none"')
    expect(base).toContain("PingFang SC")
    expect(base).toContain(".tidy()")
    expect(base).toContain("smoke_check")
  })
})

describe("#4 reports.ts 错误透传与 ledger.ts did2s / sameEstimand / validation 示例", () => {
  test("extractReportFailureDetail 解析 EngineError message_zh/code/field 并对 stderr 脱敏截尾", () => {
    const engineErr = extractReportFailureDetail({
      exitCode: 1,
      stdout: JSON.stringify({
        code: "INVALID_ARGUMENT",
        field: "models",
        message_zh: "v2 含不支持的顶层字段：custom_extra。\n修复建议：仅传合规字段。",
        retryable: false,
      }),
      stderr: "",
    })
    expect(engineErr).toContain("INVALID_ARGUMENT:models")
    expect(engineErr).toContain("v2 含不支持的顶层字段")

    // 前置 warning + 末行 JSON 仍能解析
    const multiline = extractReportFailureDetail({
      exitCode: 1,
      stdout: "UserWarning: font fallback\n" + JSON.stringify({ code: "REPORT_FAILED", message_zh: "模型系数列为空" }),
      stderr: "",
    })
    expect(multiline).toContain("模型系数列为空")

    // stdout 无结构化错误时回退脱敏 stderr 末行，不泄路径与密钥
    const fromStderr = extractReportFailureDetail({
      exitCode: 1,
      stdout: "",
      stderr: 'Traceback (most recent call last):\n  File "/Users/alice/secret/report_export.py", line 42\nValueError: failed reading /Users/alice/work/model.json with sk-SECRETKEY1234567890ABCD',
    })
    expect(fromStderr).toContain("ValueError:")
    expect(fromStderr).not.toContain("/Users/alice")
    expect(fromStderr).not.toContain("sk-SECRETKEY1234567890ABCD")
    expect(fromStderr).toContain("[路径]")
    expect(fromStderr).toContain("[已脱敏]")

    // Windows 盘符路径同样脱敏
    const winStderr = extractReportFailureDetail({
      exitCode: 1,
      stdout: "",
      stderr: "OSError: cannot open C:\\Users\\bob\\Desktop\\secret.json",
    })
    expect(winStderr).not.toContain("C:\\Users\\bob")
    expect(winStderr).toContain("[路径]")

    // P2 #5：中文全角标点紧邻本机绝对路径（stderr / JSON message_zh / redact）全部脱敏且不误伤 URL
    const zhPosix = extractReportFailureDetail({
      exitCode: 1,
      stdout: "",
      stderr: "读取失败：/Users/bob/private/did.xlsx，请检查文件（/Users/bob/backup/a.csv）",
    })
    expect(zhPosix).not.toContain("/Users/bob")
    expect(zhPosix).toContain("[路径]")

    const zhWin = extractReportFailureDetail({
      exitCode: 1,
      stdout: "",
      stderr: "路径：C:\\Users\\alice\\secret\\data.xlsx 无效",
    })
    expect(zhWin).not.toContain("C:\\Users\\alice")
    expect(zhWin).toContain("[路径]")

    const zhJson = extractReportFailureDetail({
      exitCode: 1,
      stdout: JSON.stringify({ code: "DATA_ERROR", message_zh: "读取失败：/Users/bob/private/did.xlsx" }),
      stderr: "",
    })
    expect(zhJson).not.toContain("/Users/bob")
    expect(zhJson).toContain("DATA_ERROR")
    expect(zhJson).toContain("[路径]")

    expect(redact("读取失败：/Users/bob/private/did.xlsx")).toBe("读取失败：[路径已脱敏]")
    expect(redact("路径：C:\\Users\\alice\\secret\\data.xlsx 无效")).toBe("路径：[路径已脱敏] 无效")
    expect(redact("参考文档：https://example.com/a/b")).toBe("参考文档：https://example.com/a/b")

    // 全空时回退退出码
    expect(extractReportFailureDetail({ exitCode: 2, stdout: "", stderr: "" })).toBe("退出码 2")
  })

  test("ledger.ts 支持 <dep>_hat 二阶段 FE、长中文 estimand 匹配，且严守 IRR/AME/Odds Ratio vs Coefficient 红线并附验证示例", () => {
    // 1. sameEstimand 长中文描述匹配核心词元
    expect(sameEstimand("PPML 泊松伪最大似然系数（半弹性）", "PPML")).toBe(true)
    expect(sameEstimand("Quantile（0.5 分位数效应）", "Quantile")).toBe(true)
    expect(sameEstimand("ATT：交错双重差分平均处理效应", "ATT")).toBe(true)
    expect(sameEstimand("LATE - 局部平均处理效应", "LATE")).toBe(true)
    expect(sameEstimand("DID 双向固定效应系数", "DID")).toBe(true)
    expect(sameEstimand("Coefficient（线性回归斜率）", "Coefficient")).toBe(true)
    // snake_case 复合估计量（如 First_stage_coefficient / IV_LATE / Staggered_ATT）应识别核心词元，且不破坏非线性尺度红线
    expect(sameEstimand("First_stage_coefficient", "Coefficient")).toBe(true)
    expect(sameEstimand("Panel_FE_Coefficient", "Coefficient")).toBe(true)
    expect(sameEstimand("IV_LATE", "LATE")).toBe(true)
    expect(sameEstimand("first_or_second_coefficient", "Coefficient")).toBe(true)

    // 真实尺度冲突红线绝不放松
    for (const [a, b] of [
      ["IRR", "Coefficient"],
      ["PPML_IRR", "Coefficient"],
      ["IRR（发生率比）", "Coefficient"],
      ["PPML 发生率比 IRR", "Coefficient"],
      ["AME", "Coefficient"],
      ["Logit_AME", "Coefficient"],
      ["AME（平均边际效应）", "Coefficient"],
      ["Odds Ratio", "Coefficient"],
      ["Logit_OR", "Coefficient"],
      ["Hazard Ratio", "Coefficient"],
      ["Cox_HR", "Coefficient"],
      ["ATT", "LATE"],
      ["ATT", "RD_Robust"],
    ] as const) {
      expect(sameEstimand(a, b)).toBe(false)
    }

    // 2. did2s 二阶段 <dep>_hat ~ ... 识别 FE（entityVar / timeVar）
    const { w, tid } = makeWorkspace("s5-did2s")
    writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify({ schema: "sample_flow", version: 1, name: "d.csv", startRows: 200, finalRows: 200, steps: [] }))
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "dep_var",
        explanatory: ["treat"],
        controls: [],
        sample: "N=200",
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        inference: "企业聚类",
        identification: "staggered did2s",
        estimand: "ATT：交错双重差分平均处理效应",
      }),
    )
    writeFileSync(
      path.join(w.outputs, "did2s_ok.json"),
      JSON.stringify(makeResult({
        dependent: "dep_var",
        spec: "dep_var_hat ~ 1 + i(treat)",
        fixed_effects: [],
        entityVar: "firm_id",
        timeVar: "year",
        estimand: "ATT",
        coefficients: { names: ["treat"], estimate: [0.6], std_error: [0.15], p: [0.001] },
      })),
    )
    const did2sRes = assessDelivery(
      w,
      tid,
      { title: "did2s", summary: "ok", method: { kind: "did", implementation: "library", library: "pyfixest.did2s" } },
      ["did2s_ok.json", "sample_flow.json"],
    )
    expect(did2sRes.problems).toEqual([])

    // 3. IRR 主规格交 Coefficient 结果仍被硬拒绝
    const { w: wIrr, tid: tidIrr } = makeWorkspace("s5-irr")
    writeFileSync(path.join(wIrr.outputs, "sample_flow.json"), JSON.stringify({ schema: "sample_flow", version: 1, name: "d.csv", startRows: 200, finalRows: 200, steps: [] }))
    confirmMainSpec(
      wIrr,
      tidIrr,
      "t1",
      parseMainSpec({
        dependent: "dep_var",
        explanatory: ["x"],
        controls: [],
        sample: "N=200",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "ppml",
        estimand: "IRR（发生率比）",
      }),
    )
    writeFileSync(
      path.join(wIrr.outputs, "coef.json"),
      JSON.stringify(makeResult({ estimand: "Coefficient", fixed_effects: [], clusters: { variables: [], counts: {} } })),
    )
    const irrBlocked = assessDelivery(
      wIrr,
      tidIrr,
      { title: "irr", summary: "bad", method: { kind: "discrete_count", implementation: "library", library: "pyfixest.fepois" } },
      ["coef.json", "sample_flow.json"],
    )
    expect(irrBlocked.problems.join(" ")).toContain("目标估计量")

    // 4. 手写估计量缺验证文件时拒收文案直接附 1 行导入与调用示例
    const { w: wHand, tid: tidHand } = makeWorkspace("s5-hand")
    writeFileSync(path.join(wHand.outputs, "sample_flow.json"), JSON.stringify({ schema: "sample_flow", version: 1, name: "d.csv", startRows: 200, finalRows: 200, steps: [] }))
    confirmMainSpec(
      wHand,
      tidHand,
      "t1",
      parseMainSpec({
        dependent: "dep_var",
        explanatory: ["x"],
        controls: [],
        sample: "N=200",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "custom",
      }),
    )
    writeFileSync(
      path.join(wHand.outputs, "hand.json"),
      JSON.stringify(makeResult({ fixed_effects: [], clusters: { variables: [], counts: {} } })),
    )
    const handBlocked = assessDelivery(
      wHand,
      tidHand,
      { title: "hand", summary: "bad", method: { kind: "ols", implementation: "handwritten" } },
      ["hand.json", "sample_flow.json"],
    )
    const msg = handBlocked.problems.join("\n")
    expect(msg).toContain("from killstata_econometrics_engine.research import")
    expect(msg).toContain("smoke_check(")
    expect(msg).toContain("crosscheck(")

    // 5. 超过 2MB 的超大结果 JSON 必须返回显式超限诊断，而不是误报“没有用 save_result”
    const { w: wBig, tid: tidBig } = makeWorkspace("s5-oversize")
    writeFileSync(path.join(wBig.outputs, "sample_flow.json"), JSON.stringify({ schema: "sample_flow", version: 1, name: "d.csv", startRows: 200, finalRows: 200, steps: [] }))
    confirmMainSpec(
      wBig,
      tidBig,
      "t1",
      parseMainSpec({
        dependent: "dep_var",
        explanatory: ["x"],
        controls: [],
        sample: "N=200",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "ols",
      }),
    )
    writeFileSync(path.join(wBig.outputs, "huge_result.json"), `{"blob":"${"a".repeat(2 * 1024 * 1024 + 128)}"}`)
    const bigBlocked = assessDelivery(
      wBig,
      tidBig,
      { title: "oversize", summary: "bad", method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" } },
      ["huge_result.json", "sample_flow.json"],
      { forceEstimation: true },
    )
    const bigMsg = bigBlocked.problems.join("\n")
    expect(bigMsg).toContain("huge_result.json")
    expect(bigMsg).toContain("超过 2MB")

    // 混合多结果交付（主结果超 2MB + 辅结果正常但不匹配主规格）不得吞掉主结果超限报错
    writeFileSync(
      path.join(wBig.outputs, "robust_small.json"),
      JSON.stringify(makeResult({ dependent: "other_y", fixed_effects: [], clusters: { variables: [], counts: {} } })),
    )
    const mixedBlocked = assessDelivery(
      wBig,
      tidBig,
      { title: "mixed", summary: "bad", method: { kind: "ols", implementation: "library", library: "statsmodels.OLS" } },
      ["huge_result.json", "robust_small.json", "sample_flow.json"],
      { forceEstimation: true, mainResult: "huge_result.json" },
    )
    expect(mixedBlocked.problems.join("\n")).toContain("huge_result.json")
    expect(mixedBlocked.problems.join("\n")).toContain("超过 2MB")
  })
})

describe("#7 onSpec 连续拒签断路器（纯逻辑 + WorkspaceWorker 集成）", () => {
  test("SpecRefusalGuard 纯单测：连续 2 次无意见拒签熔断、同指纹拒签熔断、新意见+改新规格重置", () => {
    const g = new SpecRefusalGuard(2)
    const fp1 = specFingerprint({ dependent: "y", explanatory: ["x"], sample: "A" })
    const fp2 = specFingerprint({ dependent: "y", explanatory: ["x"], sample: "B" })
    expect(fp1).not.toBe(fp2)
    expect(fp1).toBe(specFingerprint({ sample: "A", explanatory: ["x"], dependent: "y" }))

    // 连续 2 次无意见拒签（即使换了规格）-> 第 3 次拦截
    expect(g.checkTripped("t1", "turn1", fp1)).toBeNull()
    expect(g.recordRefusal("t1", "turn1", fp1, false).tripped).toBeNull()
    expect(g.recordRefusal("t1", "turn1", fp2, false).tripped).toBe("no_feedback")
    expect(g.checkTripped("t1", "turn1", specFingerprint({ dependent: "y", sample: "C" }))).toBe("no_feedback")
    expect(formatSpecRefusalCircuitMessage("no_feedback")).toContain(SPEC_REFUSAL_STOP_DIRECTIVE)

    // 换新回合 scope 自动重置
    expect(g.checkTripped("t1", "turn2", fp1)).toBeNull()

    // 带修改意见拒签：同一指纹 2 次被拒 -> 同指纹被拦，但改新规格立即放行
    expect(g.recordRefusal("t1", "turn2", fp1, true).tripped).toBeNull()
    expect(g.recordRefusal("t1", "turn2", fp1, true).tripped).toBe("same_spec")
    expect(g.checkTripped("t1", "turn2", fp1)).toBe("same_spec")
    expect(g.checkTripped("t1", "turn2", fp2)).toBeNull()

    // 1 次无意见拒签后用户给出具体意见 -> 重置连续无意见计数，改新规格放行
    g.clearThread("t1")
    expect(g.recordRefusal("t1", "turn3", fp1, false).noFeedbackStreak).toBe(1)
    expect(g.recordRefusal("t1", "turn3", fp2, true).noFeedbackStreak).toBe(0)
    expect(g.checkTripped("t1", "turn3", specFingerprint({ dependent: "y", sample: "C" }))).toBeNull()
  })

  test("WorkspaceWorker onSpec 集成：连续 2 次无意见拒签后第 3 次直接确定性拦截；新回合与修改输入自动重置", async () => {
    const { w, tid } = makeWorkspace("s5-spec-breaker")
    const csvPath = path.join(w.inputs, "panel.csv")
    writeFileSync(csvPath, "id,year,y,x\n1,2020,1.0,2.0\n2,2021,2.0,3.0\n")
    chmodSync(csvPath, 0o444)

    const replies: Array<{ id: unknown; body: any }> = []
    const worker = new WorkspaceWorker(
      path.basename(w.root),
      { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" },
      () => {},
    )
    ;(worker as any).rpc = {
      async request() { return {} },
      respond(id: unknown, body: any) { replies.push({ id, body }) },
      close() {},
      async closeAndWait() {},
    }
    bindThreadProfile(w, tid, "free")
    let turnId = "turn-spec-1"
    ;(worker as any).active.set(tid, turnId)

    const specArgs = (sample: string) => ({
      dependent: "y",
      explanatory: ["x"],
      controls: [],
      sample,
      fixedEffects: [],
      clusterBy: [],
      inference: "HC1",
      identification: "ols",
    })
    const callSpec = (id: string, sample: string) =>
      (worker as any).onDynamicTool({
        id,
        method: "item/tool/call",
        params: { tool: "research_spec", threadId: tid, turnId, arguments: specArgs(sample) },
      })

    try {
      // 第 1 次无意见拒签
      await callSpec("sp-1", "样本 v1")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      expect(replies.at(-1)!.body.success).toBe(true)

      // 第 2 次无意见拒签
      await callSpec("sp-2", "样本 v2")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      expect(replies.at(-1)!.body.success).toBe(true)

      // 第 3 次必须直接熔断拦截，不弹窗！
      await callSpec("sp-3-tripped", "样本 v3")
      expect(worker.pendingInteractions()).toHaveLength(0)
      const tripped = replies.find((r) => r.id === "sp-3-tripped")!
      expect(tripped.body.success).toBe(false)
      const trippedPayload = JSON.parse(tripped.body.contentItems[0].text)
      expect(trippedPayload.circuitTripped).toBe(true)
      expect(trippedPayload.code).toBe("spec_refusal_circuit_tripped")
      expect(trippedPayload.error).toContain(SPEC_REFUSAL_STOP_DIRECTIVE)

      // 回合结束进入新回合 -> 断路器自动重置，可正常弹窗并确认
      ;(worker as any).onNotification({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } })
      turnId = "turn-spec-2"
      ;(worker as any).active.set(tid, turnId)
      await callSpec("sp-4-new-turn", "样本 v3")
      expect(worker.pendingInteractions()).toHaveLength(1)

      // 验证：带意见拒签同一规格 2 次 -> 第 3 次同指纹拦截，但改新规格立即放行
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["请换样本说明"] } })
      await callSpec("sp-5-same", "样本 v3")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["还是不对，请改掉"] } })

      await callSpec("sp-6-same-tripped", "样本 v3")
      expect(worker.pendingInteractions()).toHaveLength(0)
      const sameTripped = JSON.parse(replies.find((r) => r.id === "sp-6-same-tripped")!.body.contentItems[0].text)
      expect(sameTripped.circuitTripped).toBe(true)

      // 改新规格指纹 -> 自动放行弹窗并可正常确认
      await callSpec("sp-7-revised", "修改后的样本 v4")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
      const okPayload = JSON.parse(replies.find((r) => r.id === "sp-7-revised")!.body.contentItems[0].text)
      expect(okPayload.confirmed).toBe(true)
      expect(existsSync(path.join(w.root, "ledger", `${tid}.json`))).toBe(true)

      // 验证：连续 2 次无意见拒签熔断后，修改输入文件（inputsFingerprint 变更）与 cleanup 均自动重置
      await callSpec("sp-8-a", "样本 v5")
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      await callSpec("sp-8-b", "样本 v6")
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      await callSpec("sp-8-tripped", "样本 v7")
      expect(worker.pendingInteractions()).toHaveLength(0)

      // 修改输入文件 -> inputsFingerprint 变更 -> 自动重置，第 4 次重新弹窗
      chmodSync(csvPath, 0o644)
      writeFileSync(csvPath, "id,year,y,x\n1,2020,1.0,2.0\n2,2021,2.0,3.0\n3,2022,3.0,4.0\n")
      chmodSync(csvPath, 0o444)
      await callSpec("sp-9-after-input-change", "样本 v7")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })

      // 触发 cleanup -> 真正清空断路器状态（重新绑定 rpc/active 后可正常弹窗）
      await callSpec("sp-10-b", "样本 v8")
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      await callSpec("sp-10-tripped", "样本 v9")
      expect(worker.pendingInteractions()).toHaveLength(0)
      const savedRpc = (worker as any).rpc
      ;(worker as any).cleanup()
      ;(worker as any).rpc = savedRpc
      ;(worker as any).active.set(tid, turnId)
      await callSpec("sp-11-after-cleanup", "样本 v9")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      await callSpec("sp-11-b", "样本 v10")
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: ["需要修改"] } })
      await callSpec("sp-11-tripped", "样本 v11")
      expect(worker.pendingInteractions()).toHaveLength(0)

      // 触发 deleteThread（须在非运行态）-> 清理该线程断路器状态
      ;(worker as any).active.delete(tid)
      await worker.deleteThread(tid)
      ;(worker as any).active.set(tid, turnId)
      await callSpec("sp-12-after-delete", "样本 v11")
      expect(worker.pendingInteractions()).toHaveLength(1)
      worker.reply(worker.pendingInteractions()[0]!.id, { kind: "answers", answers: { spec: [CONFIRM_LABEL] } })
      expect(JSON.parse(replies.find((r) => r.id === "sp-12-after-delete")!.body.contentItems[0].text).confirmed).toBe(true)

      // 附带验证 WorkspaceWorker.onInspectTool 透传 suggestions 给模型
      const svc = new ResearchInspectService(path.basename(w.root), w, new DataProfileManager(), async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
      ;(worker as any).inspectTool = (raw: unknown, ctx: any, runPy: any) => svc.forModel(raw, ctx, runPy)
      await (worker as any).onDynamicTool({
        id: "inspect-miss-sugg",
        method: "item/tool/call",
        params: { tool: "research_inspect", threadId: tid, turnId, arguments: { action: "methods", methodId: "callaway_santan" } },
      })
      const missReply = replies.find((r) => r.id === "inspect-miss-sugg")!
      expect(missReply.body.success).toBe(false)
      const missPayload = JSON.parse(missReply.body.contentItems[0].text)
      expect(missPayload.code).toBe("inspect_missing")
      expect(Array.isArray(missPayload.suggestions)).toBe(true)
      expect(missPayload.suggestions.some((s: any) => s.fn === "callaway_santanna")).toBe(true)
    } finally {
      await worker.stopAndWait()
    }
  }, 60_000)
})

describe("P1 #1 delivery.ts 阻断 structured 无标准误/伪装 deterministic 绕过", () => {
  test("isDeterministicMethod 精确识别纯确定性非抽样方法并无条件拒绝推断伪装", () => {
    for (const [mc, method] of [
      ["EntropyIndex", "entropy_weight"],
      ["BaconDecompositionResult", "bacon_decomposition"],
      ["DEASBM", "sbm_efficiency"],
      ["PCAIndex", "pca"],
      ["CompositeWeight", "topsis"],
      ["ShapleyDecomposition", "shapley"],
      ["综合评价", "熵权综合指数"],
    ] as const) {
      expect(isDeterministicMethod(mc, method)).toBe(true)
    }
    for (const [mc, method] of [
      ["OLS", "ols_deterministic"],
      ["Feols", "feols_weight"],
      ["DID2S", "did2s_index"],
      ["Custom", "my_regression_deterministic"],
      ["OLS", "entropy_weight"],
      ["PanelOLS", "composite_index"],
      ["Custom", "deterministic"],
      ["Custom", "确定性"],
      ["ARIMAIndex", "arima"],
      ["DoubleML", "weight"],
      ["PanelFe", "panel_fe_index"],
      ["", ""],
    ] as const) {
      expect(isDeterministicMethod(mc, method)).toBe(false)
    }
  })

  test("precheckFreeDelivery 与 createDelivery 硬拒无标准误/伪装 deterministic/退化 CI，并放行合法 deterministic 与有效 CI", async () => {
    const setupCase = (tag: string, resultOverrides: Record<string, unknown>, methodKind = "ols") => {
      const { w, tid } = makeWorkspace(`p1-${tag}`)
      bindThreadProfile(w, tid, "free")
      const sf = { schema: "sample_flow", version: 1, name: "d.csv", startRows: 200, finalRows: 200, steps: [] }
      const resDoc = makeResult({
        structured: true,
        fixed_effects: [],
        clusters: { variables: [], counts: {} },
        ...resultOverrides,
      })
      writeFileSync(path.join(w.outputs, "sample_flow.json"), JSON.stringify(sf))
      writeFileSync(path.join(w.outputs, "main.json"), JSON.stringify(resDoc))
      writeFileSync(path.join(w.inputs, "seed.csv"), "dep_var,x\n1.0,1.0\n2.5,2.0\n")
      writeFileSync(
        path.join(w.outputs, "run.py"),
        "import csv, pathlib\nwith open('../inputs/seed.csv') as fh:\n    rows = list(csv.DictReader(fh))\nassert len(rows) == 2\n",
      )
      confirmMainSpec(
        w,
        tid,
        "t1",
        parseMainSpec({
          dependent: "dep_var",
          explanatory: ["x"],
          controls: [],
          sample: "N=200",
          fixedEffects: [],
          clusterBy: [],
          inference: "HC1",
          identification: methodKind,
        }),
      )
      const args = {
        title: `case-${tag}`,
        summary: "test delivery sanity gate",
        entrypoint: "run.py",
        mainResult: "main.json",
        files: ["main.json", "sample_flow.json", "run.py"],
        method: { kind: methodKind, implementation: "library", library: "statsmodels.OLS" },
      }
      return { w, tid, args }
    }

    // 1. 手写 structured=true 且 std_error/CI 全 null -> precheck & createDelivery 双硬拒
    const nullSe = setupCase("null-se", {
      model_class: "OLS",
      method: "ols",
      coefficients: { names: ["x"], estimate: [1.25], std_error: [null], t: [null], p: [null], ci_low: [null], ci_high: [null] },
    })
    expect((await precheckFreeDelivery(nullSe.w, nullSe.tid, nullSe.args)).ok).toBe(false)
    await expect(createDelivery(nullSe.w, nullSe.tid, nullSe.args)).rejects.toThrow("缺少有效标准误")

    // 2. 伪装 inference_mode="deterministic" + 推断方法名 -> precheck & createDelivery 双硬拒
    const fakeDet = setupCase("fake-det", {
      inference_mode: "deterministic",
      model_class: "OLS",
      method: "ols_deterministic",
      coefficients: { names: ["x"], estimate: [1.25], std_error: [null], t: [null], p: [null], ci_low: [null], ci_high: [null] },
    })
    expect((await precheckFreeDelivery(fakeDet.w, fakeDet.tid, fakeDet.args)).ok).toBe(false)
    await expect(createDelivery(fakeDet.w, fakeDet.tid, fakeDet.args)).rejects.toThrow("禁止绕过标准误校验")

    // 3. 非法 inference_mode 枚举 -> 双硬拒
    const badMode = setupCase("bad-mode", {
      inference_mode: "approx",
      model_class: "OLS",
      method: "ols",
    })
    expect((await precheckFreeDelivery(badMode.w, badMode.tid, badMode.args)).ok).toBe(false)
    await expect(createDelivery(badMode.w, badMode.tid, badMode.args)).rejects.toThrow("inference_mode")

    // 4. 退化零宽区间且无标准误 -> 硬拒
    const degenCi = setupCase("degen-ci", {
      model_class: "OLS",
      method: "ols",
      coefficients: { names: ["x"], estimate: [1.25], std_error: [null], t: [null], p: [null], ci_low: [1.25], ci_high: [1.25] },
    })
    expect((await precheckFreeDelivery(degenCi.w, degenCi.tid, degenCi.args)).ok).toBe(false)

    // 5. 合法确定性方法（EntropyIndex / entropy_weight + inference_mode="deterministic"）-> 放行
    const validDet = setupCase("valid-det", {
      inference_mode: "deterministic",
      model_class: "EntropyIndex",
      method: "entropy_weight",
      coefficients: { names: ["x"], estimate: [0.35], std_error: [null], t: [null], p: [null], ci_low: [null], ci_high: [null] },
    })
    expect((await precheckFreeDelivery(validDet.w, validDet.tid, validDet.args)).ok).toBe(true)

    // 6. 无 std_error 但有合法有限区间（如分位数/AR-F 置信区间）-> 放行
    const validCi = setupCase("valid-ci", {
      model_class: "Quantile",
      method: "quantile",
      coefficients: { names: ["x"], estimate: [1.25], std_error: [null], t: [null], p: [null], ci_low: [0.8], ci_high: [1.7] },
    })
    expect((await precheckFreeDelivery(validCi.w, validCi.tid, validCi.args)).ok).toBe(true)
  }, 60_000)
})
