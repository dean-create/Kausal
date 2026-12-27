import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Delivery, IdentificationCaveat } from "../../../packages/contract/src"
import { buildDataEditorAudit } from "../src/data-editor-audit"
import { writeDeliveryManifestAtomic } from "../src/delivery"
import {
  evaluateIdentificationCaveats,
  extractDiagnosticCaveatsFromDoc,
  extractPreLeadPeriod,
} from "../src/identification-audit"
import { assessDelivery, confirmMainSpec } from "../src/ledger"
import { buildVerifiableReviewHtml } from "../src/verifiable-review-html"
import { reconcileDeliveryProse } from "../src/worker-notices"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []

function makeTempWorkspace(): WorkspacePaths {
  const base = mkdtempSync(path.join(tmpdir(), "kausal-id-audit-"))
  tempDirs.push(base)
  const root = path.join(base, randomUUID())
  const w: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const d of [w.inputs, w.outputs, w.deliveries, w.repro, w.codexHome]) {
    mkdirSync(d, { recursive: true })
  }
  return w
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {}
  }
})

describe("extractDiagnosticCaveatsFromDoc — 6 类识别诊断确定性规则", () => {
  test("1. pretrend_rejected：显式联合 p 值与 event_study 区分", () => {
    expect(
      extractDiagnosticCaveatsFromDoc("pretrend", "pretrend.json", { pretrend_wald: { p_value: 0.004 } }),
    ).toMatchObject([{ code: "pretrend_rejected", severity: "high", value: 0.004 }])

    expect(
      extractDiagnosticCaveatsFromDoc("pretrend", "pretrend.json", { pretrend_wald: { f_pval: 0.02 } }),
    ).toMatchObject([{ code: "pretrend_rejected", severity: "high", value: 0.02 }])

    expect(
      extractDiagnosticCaveatsFromDoc("event_study", "es.json", { extra: { pretrend_wald_p: 0.01 } }),
    ).toMatchObject([{ code: "pretrend_rejected", severity: "high", value: 0.01 }])

    expect(
      extractDiagnosticCaveatsFromDoc("pretrend", "pretrend.json", { p_value: 0.03 }),
    ).toMatchObject([{ code: "pretrend_rejected", severity: "high", value: 0.03 }])

    // event_study 顶层泛化 p 不代表平行趋势联合检验，不得误触发
    expect(
      extractDiagnosticCaveatsFromDoc("event_study", "es.json", { p: 0.001, p_value: 0.001 }),
    ).toEqual([])

    // 合格的平行趋势检验返回空数组
    expect(
      extractDiagnosticCaveatsFromDoc("pretrend", "pretrend.json", { pretrend_wald: { p_value: 0.41 } }),
    ).toEqual([])
  })

  test("1b. pretrend_rejected：事前领先项解析、基准期/政策后期排除与去重", () => {
    expect(extractPreLeadPeriod("t-2")).toBe(-2)
    expect(extractPreLeadPeriod("t-3")).toBe(-3)
    expect(extractPreLeadPeriod("rel_time::-4")).toBe(-4)
    expect(extractPreLeadPeriod("lead_2")).toBe(-2)
    expect(extractPreLeadPeriod("pre_3")).toBe(-3)
    expect(extractPreLeadPeriod("C(rel_time, Treatment(-1))[T.-2]")).toBe(-2)
    expect(extractPreLeadPeriod("-3")).toBe(-3)
    // 严格排除基准期 t-1/-1、政策后 >= 0、截距与普通控制变量
    expect(extractPreLeadPeriod("t-1")).toBeNull()
    expect(extractPreLeadPeriod("-1")).toBeNull()
    expect(extractPreLeadPeriod("rel_time::-1")).toBeNull()
    expect(extractPreLeadPeriod("lead_1")).toBeNull()
    expect(extractPreLeadPeriod("pre_1")).toBeNull()
    expect(extractPreLeadPeriod("t+0")).toBeNull()
    expect(extractPreLeadPeriod("t+2")).toBeNull()
    expect(extractPreLeadPeriod("rel_time::2")).toBeNull()
    expect(extractPreLeadPeriod("Intercept")).toBeNull()
    expect(extractPreLeadPeriod("const")).toBeNull()
    expect(extractPreLeadPeriod("size")).toBeNull()

    // 列式 coefficients：3 个事前领先项中 2 个 p < 0.05 -> 触发
    const colCaveats = extractDiagnosticCaveatsFromDoc("event_study", "es.json", {
      coefficients: {
        names: ["Intercept", "t-4", "t-3", "t-2", "t-1", "t+0", "t+1"],
        p: [0.001, 0.008, 0.021, 0.45, 0.001, 0.002, 0.001],
      },
    })
    expect(colCaveats).toHaveLength(1)
    expect(colCaveats[0]).toMatchObject({ code: "pretrend_rejected", severity: "high", value: 0.008 })

    // 仅政策后与基准期显著、事前均不显著 -> 返回 []
    expect(
      extractDiagnosticCaveatsFromDoc("event_study", "es.json", {
        coefficients: {
          names: ["const", "t-3", "t-2", "t-1", "t+0", "t+1"],
          p: [0.001, 0.42, 0.65, 0.001, 0.002, 0.001],
        },
      }),
    ).toEqual([])

    // 单个事前领先项：p = 0.03 不触发，p = 0.005 < 0.01 触发
    expect(
      extractDiagnosticCaveatsFromDoc("event_study", "es.json", {
        extra: { event_study: [{ period: -2, p: 0.03 }, { period: -1, p: 0, isRef: true }, { period: 0, p: 0.001 }] },
      }),
    ).toEqual([])
    expect(
      extractDiagnosticCaveatsFromDoc("event_study", "es.json", {
        extra: { event_study: [{ period: -2, p: 0.005 }, { period: -1, p: 0, isRef: true }] },
      }),
    ).toMatchObject([{ code: "pretrend_rejected", severity: "high", value: 0.005 }])

    // 同时有显式联合 p < 0.05 与显著领先项 -> 去重仅返回 1 条
    const deduped = extractDiagnosticCaveatsFromDoc("event_study", "es.json", {
      pretrend_wald: { p_value: 0.004 },
      coefficients: {
        names: ["rel_time::-3", "rel_time::-2", "rel_time::-1"],
        p: [0.002, 0.01, 1.0],
      },
    })
    expect(deduped).toHaveLength(1)
    expect(deduped[0]!.metric).toBe("pretrend_wald.p_value")
  })

  test("2. weak_iv：第一阶段 F < 10 触发，F >= 10 通过", () => {
    expect(
      extractDiagnosticCaveatsFromDoc("first_stage_f", "iv_f.json", { first_stage_f: 6.4 }),
    ).toMatchObject([{ code: "weak_iv", severity: "high", value: 6.4 }])
    expect(
      extractDiagnosticCaveatsFromDoc("iv_first_stage", "iv_f.json", { kp_rk_wald_f: 9.99 }),
    ).toMatchObject([{ code: "weak_iv", severity: "high", value: 9.99 }])
    expect(
      extractDiagnosticCaveatsFromDoc("weak_iv", "iv_f.json", { extra: { first_stage: { f_stat: 3.1 } } }),
    ).toMatchObject([{ code: "weak_iv", severity: "high", value: 3.1 }])
    expect(
      extractDiagnosticCaveatsFromDoc("first_stage_f", "iv_f.json", { first_stage_f: 24.5 }),
    ).toEqual([])
    expect(
      extractDiagnosticCaveatsFromDoc("first_stage_f", "iv_f.json", { first_stage_f: Number.NaN }),
    ).toEqual([])
  })

  test("3. overid_rejected 与 hansen_j dynamic_panel_overfit", () => {
    expect(
      extractDiagnosticCaveatsFromDoc("overid_test", "overid.json", { p_value: 0.012 }),
    ).toMatchObject([{ code: "overid_rejected", severity: "high", value: 0.012 }])
    expect(
      extractDiagnosticCaveatsFromDoc("sargan", "sargan.json", { sargan_p: 0.04 }),
    ).toMatchObject([{ code: "overid_rejected", severity: "high", value: 0.04 }])
    expect(
      extractDiagnosticCaveatsFromDoc("hansen_j", "hansen.json", { hansen_j_p: 0.996 }),
    ).toMatchObject([{ code: "dynamic_panel_overfit", severity: "warn", value: 0.996 }])
    // 普通 overid_test p = 0.996 不触发 dynamic_panel_overfit
    expect(
      extractDiagnosticCaveatsFromDoc("overid_test", "overid.json", { p_value: 0.996 }),
    ).toEqual([])
    expect(
      extractDiagnosticCaveatsFromDoc("hansen_j", "hansen.json", { hansen_j_p: 0.42 }),
    ).toEqual([])
  })

  test("4. rdd_manipulation：密度检验 p < 0.05 触发", () => {
    expect(
      extractDiagnosticCaveatsFromDoc("density_test", "rdd_dens.json", { T_p: 0.008 }),
    ).toMatchObject([{ code: "rdd_manipulation", severity: "high", value: 0.008 }])
    expect(
      extractDiagnosticCaveatsFromDoc("mccrary", "mccrary.json", { extra: { density_p: 0.02 } }),
    ).toMatchObject([{ code: "rdd_manipulation", severity: "high", value: 0.02 }])
    expect(
      extractDiagnosticCaveatsFromDoc("rddensity", "rdd_dens.json", { p_value: 0.62 }),
    ).toEqual([])
  })

  test("5. dynamic_panel_ar2：仅检查 AR(2) p < 0.05，不误报 AR(1)", () => {
    expect(
      extractDiagnosticCaveatsFromDoc("ar_test", "ar.json", { ar1_p: 0.001, ar2_p: 0.019 }),
    ).toMatchObject([{ code: "dynamic_panel_ar2", severity: "high", value: 0.019 }])
    expect(
      extractDiagnosticCaveatsFromDoc("arellano_bond", "ar.json", { ar2: { p_value: 0.03 } }),
    ).toMatchObject([{ code: "dynamic_panel_ar2", severity: "high", value: 0.03 }])
    expect(
      extractDiagnosticCaveatsFromDoc("ar_test", "ar.json", { ar1_p: 0.0001, ar2_p: 0.48 }),
    ).toEqual([])
  })

  test("6. psm_imbalance：|SMD| > 0.25 为 high，0.10–0.25 为 warn，<= 0.10 为空", () => {
    expect(
      extractDiagnosticCaveatsFromDoc("balance", "bal.json", { max_abs_smd: 0.31 }),
    ).toMatchObject([{ code: "psm_imbalance", severity: "high", value: 0.31 }])
    expect(
      extractDiagnosticCaveatsFromDoc("covariate_balance", "bal.json", { extra: { max_abs_smd: 0.16 } }),
    ).toMatchObject([{ code: "psm_imbalance", severity: "warn", value: 0.16 }])
    expect(
      extractDiagnosticCaveatsFromDoc("balance", "bal.json", { max_smd: 0.07 }),
    ).toEqual([])
  })

  test("非有限/缺失/字符串/applicable=false 字段静默跳过返回空数组", () => {
    expect(extractDiagnosticCaveatsFromDoc("pretrend", "p.json", { p_value: "0.001" })).toEqual([])
    expect(extractDiagnosticCaveatsFromDoc("pretrend", "p.json", { p_value: null })).toEqual([])
    expect(extractDiagnosticCaveatsFromDoc("pretrend", "p.json", { p_value: -0.05 })).toEqual([])
    expect(extractDiagnosticCaveatsFromDoc("first_stage_f", "f.json", { f_stat: Number.POSITIVE_INFINITY })).toEqual([])
    expect(extractDiagnosticCaveatsFromDoc("overid_test", "o.json", { applicable: false, p_value: 0.001 })).toEqual([])
  })
})

describe("evaluateIdentificationCaveats 安全边界与文件过滤", () => {
  test("拒绝符号链接与超过 4 MiB 的诊断文件，损坏 JSON 静默返回空数组", () => {
    const w = makeTempWorkspace()
    const outside = path.join(w.root, "outside.json")
    writeFileSync(outside, JSON.stringify({ p_value: 0.001 }), "utf8")
    symlinkSync(outside, path.join(w.outputs, "sym_pretrend.json"))

    // 超过 4 MiB 文件
    const bigPad = " ".repeat(4 * 1024 * 1024 + 64)
    writeFileSync(path.join(w.outputs, "huge_pretrend.json"), `{"p_value":0.001}${bigPad}`, "utf8")

    // 损坏 JSON
    writeFileSync(path.join(w.outputs, "broken.json"), "{not-valid-json", "utf8")

    // 合法失败诊断
    writeFileSync(path.join(w.outputs, "real_pretrend.json"), JSON.stringify({ pretrend_wald: { p_value: 0.004 } }), "utf8")

    const caveats = evaluateIdentificationCaveats(w, [
      { name: "pretrend", required: true, present: true, file: "sym_pretrend.json", note: "ok" },
      { name: "pretrend", required: true, present: true, file: "huge_pretrend.json", note: "ok" },
      { name: "pretrend", required: true, present: true, file: "broken.json", note: "ok" },
      { name: "pretrend", required: true, present: true, file: "real_pretrend.json", note: "ok" },
    ])
    expect(caveats).toHaveLength(1)
    expect(caveats[0]).toMatchObject({ code: "pretrend_rejected", file: "real_pretrend.json", value: 0.004 })
  })
})

describe("reconcileDeliveryProse 识别警报与因果夸大护栏", () => {
  const highPretrend: IdentificationCaveat[] = [
    {
      code: "pretrend_rejected",
      severity: "high",
      diagnostic: "pretrend",
      file: "pretrend.json",
      metric: "pretrend_wald.p_value",
      value: 0.004,
      threshold: "p < 0.05",
      message: "平行趋势联合检验未通过",
    },
  ]
  const warnOnly: IdentificationCaveat[] = [
    {
      code: "psm_imbalance",
      severity: "warn",
      diagnostic: "balance",
      file: "bal.json",
      metric: "max_abs_smd",
      value: 0.14,
      threshold: "|SMD| > 0.10",
      message: "轻度失衡",
    },
  ]
  const sigMain = { nobs: 900, terms: [{ name: "treat", p: 0.001 }] }

  test("高风险识别警报存在时拦截无保留因果表述（含句界隔离与非否定词防护）", () => {
    const flagged1 = reconcileDeliveryProse(
      "基准回归样本量 N = 900，政策显著促进了企业未来三年的绿色专利产出。",
      sigMain,
      [900],
      highPretrend,
    )
    expect(flagged1).toContain("识别诊断未通过（平行趋势未通过）")
    expect(flagged1).toContain("可复现不等于因果成立")

    // 句 1 提到未通过，句 2 仍做无保留因果断言 -> 应按句界隔离并拦截
    const flagged2 = reconcileDeliveryProse(
      "平行趋势检验未通过。基准结果验证了研究假设并支持政策因果效应。",
      sigMain,
      [900],
      highPretrend,
    )
    expect(flagged2).toContain("识别诊断未通过")

    // 包含“不确定性”而非否定语义 -> 仍应拦截
    const flagged3 = reconcileDeliveryProse(
      "回归表明政策显著降低了市场不确定性。",
      sigMain,
      [900],
      highPretrend,
    )
    expect(flagged3).toContain("识别诊断未通过")
  })

  test("含谨慎保留或否定表述时不误报；仅 warn 级警报不触发高风险护栏", () => {
    expect(
      reconcileDeliveryProse(
        "回归系数虽表现为显著促进，但由于平行趋势未通过，因果解读受限，仅作参考。",
        sigMain,
        [900],
        highPretrend,
      ),
    ).toBeNull()

    expect(
      reconcileDeliveryProse(
        "结果显示政策并未显著提升产出，不能认定存在因果效应。",
        sigMain,
        [900],
        highPretrend,
      ),
    ).toBeNull()

    expect(
      reconcileDeliveryProse(
        "回归表明政策未带来显著增长，因果效应存疑，有待进一步核验。",
        sigMain,
        [900],
        highPretrend,
      ),
    ).toBeNull()

    expect(
      reconcileDeliveryProse(
        "政策显著促进了产出增长。",
        sigMain,
        [900],
        warnOnly,
      ),
    ).toBeNull()
  })
})

describe("ledger + data-editor-audit + verifiable-review-html 端到端贯通", () => {
  function writeFrozenDeliveryWithPretrend(
    w: WorkspacePaths,
    opts: {
      pretrendDoc: Record<string, unknown>
      summary?: string
      withStoredCaveats?: IdentificationCaveat[]
    },
  ): Delivery {
    const deliveryId = randomUUID()
    const threadId = randomUUID()
    const snap = path.join(w.deliveries, deliveryId, "files")
    mkdirSync(snap, { recursive: true })

    const mainText = JSON.stringify({
      schema_version: 2,
      dependent: "y",
      nobs: 900,
      r2: 0.45,
      vcov_type: "CRV1",
      clusters: { variables: ["city"], counts: { city: 80 } },
      coefficients: {
        names: ["treat"],
        estimate: [0.125],
        std_error: [0.032],
        t: [3.9],
        p: [0.0001],
        ci_low: [0.062],
        ci_high: [0.188],
      },
    })
    const pretrendText = JSON.stringify(opts.pretrendDoc)
    const codeText = "print('ok')\n"
    writeFileSync(path.join(snap, "main.json"), mainText, "utf8")
    writeFileSync(path.join(snap, "pretrend.json"), pretrendText, "utf8")
    writeFileSync(path.join(snap, "analysis.py"), codeText, "utf8")

    const delivery: Delivery = {
      id: deliveryId,
      threadId,
      title: "事件研究基准交付",
      summary: opts.summary ?? "政策系数 0.125，样本量 N=900。",
      createdAt: Date.now(),
      files: [
        { path: "main.json", size: Buffer.byteLength(mainText), sha256: sha256(mainText), role: "result" },
        { path: "pretrend.json", size: Buffer.byteLength(pretrendText), sha256: sha256(pretrendText), role: "result" },
        { path: "analysis.py", size: Buffer.byteLength(codeText), sha256: sha256(codeText), role: "code" },
      ],
      verification: "verified",
      credibilityTier: "L1",
      credibilityLabel: "跨库复算一致",
      provenance: "script_reproduced",
      entrypoint: "analysis.py",
      reproduction: {
        status: "reproduced",
        reason: "matched",
        entrypoint: "analysis.py",
        exitCode: 0,
        files: [
          { path: "main.json", result: "match" },
          { path: "pretrend.json", result: "match" },
        ],
        note: "reproduced",
      },
      ledger: {
        estimation: true,
        decisions: [],
        mainResult: "main.json",
        sampleFlow: {
          schema: "sample_flow",
          version: 1,
          name: "main",
          startRows: 1000,
          finalRows: 900,
          steps: [{ reason: "dropna", kind: "dropna", before: 1000, dropped: 100, after: 900 }],
        },
        method: {
          kind: "did",
          label: "双重差分",
          implementation: "library",
          library: "pyfixest.feols",
          diagnostics: [{ name: "pretrend", required: true, present: true, file: "pretrend.json", note: "ok", recomputed: true }],
          strictness: "flag",
        },
        ...(opts.withStoredCaveats ? { identificationCaveats: opts.withStoredCaveats } : {}),
        checks: [{ name: "main_spec_confirmed", ok: true, note: "ok" }],
      },
      inputs: [{ path: "did.xlsx", size: 1024, sha256: "a".repeat(64) }],
      environment: { python: "3.12.4", PYTHONHASHSEED: "0" },
    }
    writeDeliveryManifestAtomic(w, delivery)
    return delivery
  }

  test("assessDelivery 在不阻断交付的前提下记录 identificationCaveats（干净交付则省略）", () => {
    const w = makeTempWorkspace()
    const threadId = randomUUID()
    confirmMainSpec(w, threadId, "turn-1", {
      dependent: "y",
      explanatory: ["treat"],
      controls: [],
      sample: "全样本",
      fixedEffects: ["city", "year"],
      clusterBy: ["city"],
      inference: "城市聚类",
      identification: "DID",
    })
    writeFileSync(
      path.join(w.outputs, "main.json"),
      JSON.stringify({
        schema_version: 2,
        dependent: "y",
        nobs: 900,
        fixed_effects: ["city", "year"],
        vcov_type: "CRV1",
        clusters: { variables: ["city"], counts: { city: 80 } },
        coefficients: { names: ["treat"], estimate: [0.2], std_error: [0.05], t: [4], p: [0.001], ci_low: [0.1], ci_high: [0.3] },
      }),
    )
    writeFileSync(
      path.join(w.outputs, "sample_flow.json"),
      JSON.stringify({ schema: "sample_flow", version: 1, name: "m", startRows: 1000, finalRows: 900, steps: [{ reason: "na", kind: "dropna", before: 1000, dropped: 100, after: 900 }] }),
    )
    writeFileSync(
      path.join(w.outputs, "pretrend_fail.json"),
      JSON.stringify({
        schema_version: 2,
        nobs: 900,
        coefficients: {
          names: ["t-3", "t-2", "t-1", "t+0"],
          estimate: [-0.068, -0.042, 0, 0.052],
          std_error: [0.029, 0.02, 0, 0.023],
          p: [0.019, 0.036, 1.0, 0.024],
        },
        extra: { pretrend_wald: { p_value: 0.004 } },
      }),
    )
    writeFileSync(
      path.join(w.outputs, "pretrend_ok.json"),
      JSON.stringify({
        schema_version: 2,
        nobs: 900,
        coefficients: {
          names: ["t-3", "t-2", "t-1", "t+0"],
          estimate: [0.01, -0.008, 0, 0.08],
          std_error: [0.03, 0.025, 0, 0.022],
          p: [0.74, 0.75, 1.0, 0.0003],
        },
        extra: { pretrend_wald: { p_value: 0.55 } },
      }),
    )

    const withFail = assessDelivery(
      w,
      threadId,
      {
        title: "DID",
        summary: "估计摘要",
        method: { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend_fail.json" }] },
      },
      ["main.json", "sample_flow.json", "pretrend_fail.json"],
    )
    expect(withFail.problems).toEqual([])
    expect(withFail.ledger.identificationCaveats).toHaveLength(1)
    expect(withFail.ledger.identificationCaveats![0]!.code).toBe("pretrend_rejected")

    const withOk = assessDelivery(
      w,
      threadId,
      {
        title: "DID",
        summary: "估计摘要",
        method: { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend_ok.json" }] },
      },
      ["main.json", "sample_flow.json", "pretrend_ok.json"],
    )
    expect(withOk.problems).toEqual([])
    expect(withOk.ledger.identificationCaveats).toBeUndefined()
  })

  test("data-editor-audit 在识别警报存在时将 method_diagnostics 降级为 warn 并联动正文对账", () => {
    const w = makeTempWorkspace()
    const legacyFail = writeFrozenDeliveryWithPretrend(w, {
      pretrendDoc: { pretrend_wald: { p_value: 0.004 } },
      summary: "样本量 N=900，政策显著促进了地区产出增长。",
    })
    const report = buildDataEditorAudit(w, legacyFail.id)
    const diagCheck = report.checks.find((c) => c.id === "method_diagnostics")
    const provCheck = report.checks.find((c) => c.id === "numeric_provenance")
    expect(diagCheck?.status).toBe("warn")
    expect(diagCheck?.detail).toContain("平行趋势未通过")
    expect(diagCheck?.detail).toContain("可复现不等于因果成立")
    expect(diagCheck?.evidence?.identificationCaveatCount).toBe(1)
    expect(provCheck?.status).toBe("warn")
    expect(provCheck?.detail).toContain("识别诊断未通过")

    const clean = writeFrozenDeliveryWithPretrend(w, {
      pretrendDoc: { pretrend_wald: { p_value: 0.48 } },
      summary: "样本量 N=900，政策显著促进了地区产出增长。",
    })
    const cleanReport = buildDataEditorAudit(w, clean.id)
    expect(cleanReport.overallStatus).toBe("pass")
    expect(cleanReport.passedCount).toBe(6)
  })

  test("verifiable-review-html 仅在存在警报时渲染区块并彻底转义 XSS", () => {
    const w = makeTempWorkspace()
    const clean = writeFrozenDeliveryWithPretrend(w, { pretrendDoc: { pretrend_wald: { p_value: 0.52 } } })
    const cleanHtml = buildVerifiableReviewHtml(w, clean.id)
    expect(cleanHtml).not.toContain("识别假设警报")

    const xss = '</script><img src=x onerror="alert(1)">'
    const poisoned = writeFrozenDeliveryWithPretrend(w, {
      pretrendDoc: { pretrend_wald: { p_value: 0.004 } },
      withStoredCaveats: [
        {
          code: "pretrend_rejected",
          severity: "high",
          diagnostic: `pretrend_${xss}`,
          file: `pretrend_${xss}.json`,
          metric: "pretrend_wald.p_value",
          value: 0.004,
          threshold: "p < 0.05",
          message: `平行趋势未通过 ${xss}`,
        },
      ],
    })
    const html = buildVerifiableReviewHtml(w, poisoned.id)
    expect(html).toContain("识别假设警报（可复现 ≠ 因果成立）")
    expect(html).not.toContain('<img src=x onerror="alert(1)">')
    expect(html).not.toContain("</script><img")
    expect(html).toContain("&lt;/script&gt;&lt;img")
    expect(html).toContain("\\u003c/script\\u003e\\u003cimg")
  })

  test("审查回归：兼容 Kausal 自研 SDK 原生嵌套路径与 overIdentification.applicable=false 跳过", () => {
    const didSaved = extractDiagnosticCaveatsFromDoc("pretrend", "did.json", {
      extra: { diagnostics: { pretrend_wald: { f_stat: 4.9, f_pval: 0.012 } } },
      coefficients: { names: ["rel_time::-2", "rel_time::-3"], p: [0.07, 0.08] },
    })
    expect(didSaved).toHaveLength(1)
    expect(didSaved[0]!.code).toBe("pretrend_rejected")
    expect(didSaved[0]!.value).toBeCloseTo(0.012, 6)

    const psmBal = extractDiagnosticCaveatsFromDoc("balance", "psm.json", {
      balance: { pre_max_abs_smd: 0.45, post_max_abs_smd: 0.32 },
    })
    expect(psmBal).toHaveLength(1)
    expect(psmBal[0]!.code).toBe("psm_imbalance")
    expect(psmBal[0]!.severity).toBe("high")

    const psmExtraBal = extractDiagnosticCaveatsFromDoc("balance", "psm_saved.json", {
      extra: { diagnostics: { balance: { post_max_abs_smd: 0.16 } } },
    })
    expect(psmExtraBal).toHaveLength(1)
    expect(psmExtraBal[0]!.severity).toBe("warn")

    const ivOverid = extractDiagnosticCaveatsFromDoc("overid_test", "iv.json", {
      overidentification: { statistic: 11.4, p_value: 0.003 },
    })
    expect(ivOverid).toHaveLength(1)
    expect(ivOverid[0]!.code).toBe("overid_rejected")

    const ivNotApp = extractDiagnosticCaveatsFromDoc("overid_test", "iv_exact.json", {
      overIdentification: { applicable: false, sargan: { p: 0.001 } },
    })
    expect(ivNotApp).toEqual([])
  })

  test("真模型回归：pretrend_joint_wald_f 别名、p_value 字段与 evt_m4/m3/m2 事前领先项命中识别警报", () => {
    expect(extractPreLeadPeriod("evt_m4")).toBe(-4)
    expect(extractPreLeadPeriod("evt_m2")).toBe(-2)
    expect(extractPreLeadPeriod("evt_m1")).toBeNull()
    expect(extractPreLeadPeriod("evt_p1")).toBeNull()
    expect(extractPreLeadPeriod("dm2")).toBeNull()
    expect(extractPreLeadPeriod("t_m3")).toBe(-3)

    const jointHit = extractDiagnosticCaveatsFromDoc("pretrend_joint_wald_f", "pretrend_joint_test.json", {
      test: "pretrend_joint_wald_F",
      F_stat: 78.831,
      p_value: 0.0,
      reject_parallel_trend_at_5pct: true,
    })
    expect(jointHit).toHaveLength(1)
    expect(jointHit[0]!.code).toBe("pretrend_rejected")
    expect(jointHit[0]!.severity).toBe("high")
    expect(jointHit[0]!.value).toBe(0)

    const evtHit = extractDiagnosticCaveatsFromDoc("event_study", "event_study_result.json", {
      schema_version: 2,
      coefficients: {
        names: ["did", "evt_m4", "evt_m3", "evt_m2", "evt_m1", "evt_p1"],
        p: [0.0, 0.0, 2.2e-16, 9.5e-9, 0.0033, 0.627],
      },
    })
    expect(evtHit).toHaveLength(1)
    expect(evtHit[0]!.code).toBe("pretrend_rejected")

    // 端到端 assessDelivery：使用 pretrend_joint_wald_f 键 + p_value=0.0 时既满足 pretrend 必做诊断又触发警报
    const w = makeTempWorkspace()
    const threadId = randomUUID()
    confirmMainSpec(w, threadId, "turn-1", {
      dependent: "y",
      explanatory: ["did"],
      controls: ["x_size"],
      sample: "全样本",
      fixedEffects: ["firm_id", "year"],
      clusterBy: ["firm_id"],
      inference: "按 firm_id 聚类",
      identification: "DID",
    })
    writeFileSync(
      path.join(w.outputs, "sample_flow.json"),
      JSON.stringify({
        schema: "sample_flow",
        version: 1,
        name: "panel",
        startRows: 606,
        steps: [{ kind: "drop", reason: "去重", before: 606, after: 600, dropped: 6 }],
        finalRows: 600,
      }),
    )
    writeFileSync(
      path.join(w.outputs, "main.json"),
      JSON.stringify({
        schema_version: 2,
        method: "fe",
        nobs: 600,
        dependent: "y",
        fixed_effects: ["firm_id", "year"],
        vcov_type: "CRV1",
        clusters: { variables: ["firm_id"], counts: { firm_id: 60 } },
        coefficients: { names: ["did"], estimate: [3.65], std_error: [0.06], t: [60.8], p: [0.0], ci_low: [3.53], ci_high: [3.77] },
      }),
    )
    writeFileSync(
      path.join(w.outputs, "pretrend_joint_test.json"),
      JSON.stringify({
        test: "pretrend_joint_wald_F",
        F_stat: 78.831,
        p_value: 0.0,
        reject_parallel_trend_at_5pct: true,
      }),
    )
    const assessed = assessDelivery(
      w,
      threadId,
      {
        title: "DID",
        summary: "主回归结果",
        method: {
          kind: "did",
          implementation: "library",
          library: "pyfixest",
          diagnostics: [{ name: "pretrend_joint_wald_f", file: "pretrend_joint_test.json" }],
        },
      },
      ["main.json", "sample_flow.json", "pretrend_joint_test.json"],
    )
    expect(assessed.problems).toEqual([])
    expect(assessed.ledger.checks.find((c) => c.name === "diagnostic_pretrend")?.ok).toBe(true)
    expect(assessed.ledger.identificationCaveats).toHaveLength(1)
    expect(assessed.ledger.identificationCaveats![0]!.code).toBe("pretrend_rejected")
  })

  test("嵌套 pretrend_tests.json 通过必做诊断校验且正确捕获嵌套 p_f/pvalue 拒斥；review.html 回显 vcov.type；数值溯源兼容同交付稳健性样本量", () => {
    const w = makeTempWorkspace()
    const threadId = randomUUID()
    confirmMainSpec(w, threadId, "turn-1", {
      dependent: "y",
      explanatory: ["did"],
      controls: ["x_size"],
      sample: "2005-2021 面板",
      fixedEffects: ["region", "year"],
      clusterBy: ["region"],
      inference: "地区聚类稳健标准误",
      identification: "交错 DID",
    })
    const flowJson = JSON.stringify({
      schema: "sample_flow",
      version: 1,
      name: "panel",
      startRows: 4709,
      steps: [],
      finalRows: 4709,
    })
    const mainJson = JSON.stringify({
      schema_version: 2,
      method: "fe",
      nobs: 4709,
      dependent: "y",
      fixed_effects: ["region", "year"],
      vcov: { type: "CRV1", detail: "cluster" },
      clusters: { variables: ["region"], counts: { region: 277 } },
      coefficients: { names: ["did"], estimate: [0.12], std_error: [0.03], t: [4.0], p: [0.0001], ci_low: [0.06], ci_high: [0.18] },
    })
    const robJson = JSON.stringify({
      schema_version: 2,
      method: "fe",
      nobs: 4675,
      dependent: "y",
      fixed_effects: ["region", "prov_year"],
      vcov: { type: "CRV1" },
      clusters: { variables: ["region"], counts: { region: 277 } },
      coefficients: { names: ["did"], estimate: [0.11], std_error: [0.03], t: [3.6], p: [0.0003], ci_low: [0.05], ci_high: [0.17] },
    })
    const nestedPretrendOk = JSON.stringify({
      twfe_event_study_pretrend_wald: { f_stat: 1.12, p_f: 0.34 },
      sun_abraham_pretrend_wald: { f_stat: 0.98, p_f: 0.42 },
      cs_pretrend_test: { statistic: 3.1, pvalue: 0.28 },
    })
    const nestedPretrendBad = JSON.stringify({
      twfe_event_study_pretrend_wald: { f_stat: 1.12, p_f: 1.5 },
    })
    writeFileSync(path.join(w.outputs, "sample_flow.json"), flowJson)
    writeFileSync(path.join(w.outputs, "main.json"), mainJson)
    writeFileSync(path.join(w.outputs, "robust_prov_year.json"), robJson)
    writeFileSync(path.join(w.outputs, "pretrend_tests.json"), nestedPretrendOk)
    writeFileSync(path.join(w.outputs, "pretrend_bad.json"), nestedPretrendBad)

    // 1. 合法嵌套 pretrend_tests.json 通过诊断校验且无 pretrend_rejected 误报
    const assessed = assessDelivery(
      w,
      threadId,
      {
        title: "交错 DID 交付",
        summary: "主规格结果显著，省份×年份固定效应稳健性检验（N=4675）结论保持一致。",
        method: {
          kind: "did",
          implementation: "library",
          library: "pyfixest",
          diagnostics: [{ name: "pretrend", file: "pretrend_tests.json" }],
        },
      },
      ["main.json", "robust_prov_year.json", "sample_flow.json", "pretrend_tests.json"],
    )
    expect(assessed.problems).toEqual([])
    expect(assessed.ledger.checks.find((c) => c.name === "diagnostic_pretrend")?.ok).toBe(true)
    expect(assessed.ledger.identificationCaveats ?? []).toEqual([])

    // 1b. 非法嵌套 p_f > 1 仍被拒绝
    const badAssessed = assessDelivery(
      w,
      threadId,
      {
        title: "非法平行趋势",
        summary: "测试",
        method: { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend_bad.json" }] },
      },
      ["main.json", "sample_flow.json", "pretrend_bad.json"],
    )
    expect(badAssessed.ledger.checks.find((c) => c.name === "diagnostic_pretrend")?.ok).toBe(false)

    // 1c. 嵌套对象中任一 p_f/pvalue < 0.05 必须触发 pretrend_rejected
    const rejectedCaveats = extractDiagnosticCaveatsFromDoc("pretrend", "pretrend_tests.json", {
      twfe_event_study_pretrend_wald: { f_stat: 1.12, p_f: 0.34 },
      cs_pretrend_test: { statistic: 18.4, pvalue: 0.008 },
    })
    expect(rejectedCaveats).toHaveLength(1)
    expect(rejectedCaveats[0]).toMatchObject({ code: "pretrend_rejected", severity: "high", value: 0.008 })

    // 2. 冻结交付并核验 review.html 回显 vcov.type + 数值溯源放行同交付稳健性样本量 4675
    const delivId = randomUUID()
    const filesDir = path.join(w.deliveries, delivId, "files")
    mkdirSync(filesDir, { recursive: true })
    writeFileSync(path.join(filesDir, "main.json"), mainJson)
    writeFileSync(path.join(filesDir, "robust_prov_year.json"), robJson)
    writeFileSync(path.join(filesDir, "sample_flow.json"), flowJson)
    const delivery: Delivery = {
      id: delivId,
      threadId,
      title: "交错 DID 交付",
      summary: "省份×年份固定效应稳健性检验（N=4675）结论保持一致。",
      createdAt: Date.now(),
      files: [
        { path: "main.json", size: Buffer.byteLength(mainJson), sha256: sha256(mainJson), role: "result" },
        { path: "robust_prov_year.json", size: Buffer.byteLength(robJson), sha256: sha256(robJson), role: "result" },
        { path: "sample_flow.json", size: Buffer.byteLength(flowJson), sha256: sha256(flowJson), role: "result" },
      ],
      verification: "unverified",
      provenance: "script_reproduced",
      reproduction: { status: "reproduced", reason: "ok", files: [], note: "ok" },
      ledger: assessed.ledger,
    }
    writeDeliveryManifestAtomic(w, delivery)
    const audit = buildDataEditorAudit(w, delivId)
    expect(audit.checks.find((c) => c.id === "numeric_provenance")?.status).toBe("pass")

    const reviewHtml = buildVerifiableReviewHtml(w, delivId)
    expect(reviewHtml).toContain("CRV1")
    expect(reviewHtml).not.toContain("标准误口径：—")

    // 2b. 摘要编造不存在的样本量 9999 仍必须报警
    const badSummaryDelivery: Delivery = { ...delivery, id: randomUUID(), summary: "伪造样本量 N=9999 显著。" }
    const badDir = path.join(w.deliveries, badSummaryDelivery.id, "files")
    mkdirSync(badDir, { recursive: true })
    writeFileSync(path.join(badDir, "main.json"), mainJson)
    writeFileSync(path.join(badDir, "robust_prov_year.json"), robJson)
    writeFileSync(path.join(badDir, "sample_flow.json"), flowJson)
    writeDeliveryManifestAtomic(w, badSummaryDelivery)
    const badAudit = buildDataEditorAudit(w, badSummaryDelivery.id)
    expect(badAudit.checks.find((c) => c.id === "numeric_provenance")?.status).toBe("warn")

    // 3. 审查回归：显式 pretrend_wald 通过但同文件嵌套 cs_pretrend_test 显著 -> 不得被 ?? 短路漏报
    const mixedCaveats = extractDiagnosticCaveatsFromDoc("pretrend", "pretrend_tests.json", {
      pretrend_wald: { p_value: 0.42 },
      cs_pretrend_test: { statistic: 19.5, pvalue: 0.002 },
    })
    expect(mixedCaveats).toHaveLength(1)
    expect(mixedCaveats[0]).toMatchObject({ code: "pretrend_rejected", severity: "high", value: 0.002 })

    // 3b. 嵌套 lead_* 键与 wald_p/joint_p 字段对齐
    const leadCaveats = extractDiagnosticCaveatsFromDoc("pretrend", "pretrend_tests.json", {
      lead_joint_check: { wald_p: 0.01 },
    })
    expect(leadCaveats).toHaveLength(1)
    expect(leadCaveats[0]).toMatchObject({ code: "pretrend_rejected", value: 0.01 })

    // 3c. applicable=false 的嵌套对象不得绕过必做诊断
    writeFileSync(
      path.join(w.outputs, "pretrend_inapplicable.json"),
      JSON.stringify({ twfe_pretrend_wald: { applicable: false, p_f: 0.4 } }),
    )
    const inappAssessed = assessDelivery(
      w,
      threadId,
      {
        title: "不适用平行趋势",
        summary: "测试",
        method: { kind: "did", implementation: "library", library: "pyfixest", diagnostics: [{ name: "pretrend", file: "pretrend_inapplicable.json" }] },
      },
      ["main.json", "sample_flow.json", "pretrend_inapplicable.json"],
    )
    expect(inappAssessed.ledger.checks.find((c) => c.name === "diagnostic_pretrend")?.ok).toBe(false)

    // 3d. 兄弟结果文件磁盘内容被篡改（SHA-256 不一致）时，不得信任其 nobs
    const tamperedDelivery: Delivery = {
      ...delivery,
      id: randomUUID(),
      summary: "稳健性检验（N=4675）成立。",
    }
    const tamperedDir = path.join(w.deliveries, tamperedDelivery.id, "files")
    mkdirSync(tamperedDir, { recursive: true })
    writeFileSync(path.join(tamperedDir, "main.json"), mainJson)
    writeFileSync(path.join(tamperedDir, "robust_prov_year.json"), JSON.stringify({ nobs: 4675, tampered: true }))
    writeFileSync(path.join(tamperedDir, "sample_flow.json"), flowJson)
    writeDeliveryManifestAtomic(w, tamperedDelivery)
    const tamperedAudit = buildDataEditorAudit(w, tamperedDelivery.id)
    expect(tamperedAudit.checks.find((c) => c.id === "numeric_provenance")?.status).toBe("warn")
  })
})
