// Wave 2 Track C 回归测试：G-01/02/03/04 主规格治理、M-15/D-10 交付与工具 Schema、D-08 Preflight、D-09/11 Inspect/Diagnostics/Packages/Skills。
import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { paths } from "../src/config"
import { DataProfileManager } from "../src/data-profile"
import { createDelivery, deliverToolSpec, freeDeliverToolSpec, precheckFreeDelivery } from "../src/delivery"
import { assessDelivery, confirmMainSpec, parseMainSpec, specToolSpec, varIdent } from "../src/ledger"
import {
  buildMethodRunnableSnippet,
  inspectToolSpec,
  parseInspectRequest,
  ResearchInspectError,
  ResearchInspectService,
} from "../src/research-inspect"
import { BUILTIN_OVERLAP_PACKAGE_HINTS, packagesToolSpec } from "../src/research-packages"
import { extractAllTerms, readResultAllTerms, summarize } from "../src/results"
import { runScriptPreflight } from "../src/script-preflight"
import { loadStatspaiCatalog, loadUnifiedMethodCatalog } from "../src/statspai-tiers"
import { reconcileDeliveryProse } from "../src/worker"
import {
  freePreflightToolSpec,
  freeSpecCurveToolSpec,
  learnToolSpec,
  researchMethodsToolSpec,
  researchStateToolSpec,
} from "../src/worker-tool-specs"
import { createWorkspace, writeWorkspaceSourceDir, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const own = path.resolve(import.meta.dir, "../../../.cache/wave2-gov-tests")
mkdirSync(own, { recursive: true })
const prevData = process.env.KILLSTATA_DATA_DIR
const cleanupDirs: string[] = []

afterEach(() => {
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevData
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

function makeWorkspace(name = "wave2-gov"): { w: WorkspacePaths; tid: string } {
  const dir = mkdtempSync(path.join(own, "data-"))
  cleanupDirs.push(dir)
  process.env.KILLSTATA_DATA_DIR = dir
  const ws = createWorkspace(name)
  const w = workspacePaths(ws.id)
  mkdirSync(w.outputs, { recursive: true })
  mkdirSync(w.inputs, { recursive: true })
  return { w, tid: randomUUID() }
}

function writeFlow(w: WorkspacePaths, rows = 200) {
  writeFileSync(
    path.join(w.outputs, "sample_flow.json"),
    JSON.stringify({ schema: "sample_flow", version: 1, name: "panel.csv", startRows: rows, finalRows: rows, steps: [] }),
  )
}

function makeResult(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 2,
    label: "main",
    dependent: "y",
    library: "pyfixest",
    model_class: "Feols",
    spec: "y ~ x | firm_id + year",
    coefficients: {
      names: ["x"],
      estimate: [1.5],
      std_error: [0.25],
      t: [6.0],
      p: [0.0001],
      ci_low: [1.0],
      ci_high: [2.0],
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

describe("G-01 & G-02: ledger 主规格强门禁（裸 OLS/IID 拒收与下划线边界防偷换）", () => {
  test("锁固定效应与聚类后，裸 OLS / IID / 缺任一 FE / 错聚类均被硬拒绝且输出字段级 diff", () => {
    const { w, tid } = makeWorkspace("g01")
    writeFlow(w)
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["x"],
        controls: [],
        sample: "200 行面板",
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        inference: "企业层面聚类稳健标准误",
        identification: "panel_fe",
      }),
    )
    const method = { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" }

    // 1. 裸 OLS + IID（fixed_effects: [], clusters.variables: []）必须硬拒绝
    writeFileSync(
      path.join(w.outputs, "bare_ols.json"),
      JSON.stringify(makeResult({ fixed_effects: [], clusters: { variables: [], counts: {}, note: "非聚类标准误" }, vcov: { type: "iid" } })),
    )
    const bareRes = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["bare_ols.json", "sample_flow.json"])
    expect(bareRes.problems.length).toBeGreaterThan(0)
    expect(bareRes.problems.join(" ")).toContain("固定效应")
    expect(bareRes.problems.join(" ")).toContain("聚类标准误")

    // 2. 有 FE 但降级为 HC1 非聚类标准误 -> 必须硬拒绝
    writeFileSync(
      path.join(w.outputs, "hc1_only.json"),
      JSON.stringify(makeResult({ clusters: { variables: [], counts: {}, note: "非聚类标准误" }, vcov: { type: "HC1" } })),
    )
    const hc1Res = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["hc1_only.json", "sample_flow.json"])
    expect(hc1Res.problems.length).toBeGreaterThan(0)
    expect(hc1Res.problems.join(" ")).toContain("聚类标准误")

    // 3. 有聚类但漏掉固定效应 -> 必须硬拒绝
    writeFileSync(path.join(w.outputs, "no_fe.json"), JSON.stringify(makeResult({ fixed_effects: [] })))
    const noFeRes = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["no_fe.json", "sample_flow.json"])
    expect(noFeRes.problems.length).toBeGreaterThan(0)
    expect(noFeRes.problems.join(" ")).toContain("固定效应")

    // 4. 匿名聚类（如 linearmodels PanelOLS "(clusters)"）+ Clustered vcov 且 FE 对齐 -> 放行
    writeFileSync(
      path.join(w.outputs, "lm_anon.json"),
      JSON.stringify(makeResult({ library: "linearmodels", clusters: { variables: ["(clusters)"], counts: { "(clusters)": 40 } }, vcov: { type: "Clustered" } })),
    )
    const anonOk = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["lm_anon.json", "sample_flow.json"])
    expect(anonOk.problems).toEqual([])

    // 5. 完全一致的 FE + 聚类 -> 放行
    writeFileSync(path.join(w.outputs, "good.json"), JSON.stringify(makeResult()))
    const ok = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["good.json", "sample_flow.json"])
    expect(ok.problems).toEqual([])
  })

  test("G-02: 锁 gdp 时，实跑 gdp_growth 或 log_gdp 必须拒绝；log(gdp)/C(gdp)[T.1] 正常放行", () => {
    const { w, tid } = makeWorkspace("g02")
    writeFlow(w)
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["gdp"],
        controls: [],
        sample: "200 行",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "ols",
      }),
    )
    const method = { kind: "ols", implementation: "library", library: "pyfixest.feols" }

    for (const fakeTerm of ["gdp_growth", "log_gdp", "real_gdp_pc"]) {
      writeFileSync(
        path.join(w.outputs, "swap.json"),
        JSON.stringify(makeResult({ fixed_effects: [], clusters: { variables: [], counts: {} }, coefficients: { names: [fakeTerm], estimate: [1.0], std_error: [0.2], p: [0.001] } })),
      )
      const res = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["swap.json", "sample_flow.json"])
      expect(res.problems.length).toBeGreaterThan(0)
      expect(res.problems.join(" ")).toContain("核心解释变量")
      expect(res.problems.join(" ")).toContain("gdp")
    }

    for (const validTerm of ["gdp", "log(gdp)", "C(gdp)[T.1]", "gdp:post"]) {
      writeFileSync(
        path.join(w.outputs, "valid.json"),
        JSON.stringify(makeResult({ fixed_effects: [], clusters: { variables: [], counts: {} }, coefficients: { names: [validTerm], estimate: [1.0], std_error: [0.2], p: [0.001] } })),
      )
      const res = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["valid.json", "sample_flow.json"])
      expect(res.problems).toEqual([])
    }
  })
})

describe("G-03: 消除 MAX_TERMS=12 截断误杀（results.ts + ledger.ts + reconcileDeliveryProse）", () => {
  test("15 项回归中第 14 项核心变量既通过主规格核对，也不触发正文显著性假告警", () => {
    const { w, tid } = makeWorkspace("g03")
    writeFlow(w)
    const names = [...Array.from({ length: 13 }, (_, i) => `ctrl_${i + 1}`), "treat_core", "ctrl_14"]
    const estimates = names.map((_, i) => (i === 13 ? 2.4 : 0.01))
    const ses = names.map((_, i) => (i === 13 ? 0.5 : 0.5))
    const pvals = names.map((_, i) => (i === 13 ? 0.001 : 0.65))
    const rec = makeResult({
      fixed_effects: [],
      clusters: { variables: [], counts: {} },
      coefficients: { names, estimate: estimates, std_error: ses, p: pvals },
    })
    writeFileSync(path.join(w.outputs, "wide_15.json"), JSON.stringify(rec))

    const sum = summarize(rec)!
    expect(sum.terms).toHaveLength(12)
    expect(sum.termCount).toBe(15)
    expect(extractAllTerms(rec)).toHaveLength(15)
    const diskAll = readResultAllTerms(w, "wide_15.json")!
    expect(diskAll).toHaveLength(15)
    expect(diskAll[13]?.name).toBe("treat_core")

    // 主规格锁定第 14 项 treat_core -> assessDelivery 必须放行
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["treat_core"],
        controls: names.slice(0, 12),
        sample: "200 行",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "ols",
      }),
    )
    const assessed = assessDelivery(
      w,
      tid,
      { title: "15项回归", summary: "s", method: { kind: "ols", implementation: "library", library: "pyfixest.feols" } },
      ["wide_15.json", "sample_flow.json"],
    )
    expect(assessed.problems).toEqual([])

    // 若用截断前 12 项会误报，改用全量 15 项则识别第 14 项 p=0.001 -> 零误报
    const prose = "基准回归样本量为 200，核心变量在 1% 水平上显著提升了产出。"
    expect(reconcileDeliveryProse(prose, { nobs: 200, terms: sum.terms }, [200])).toContain("p 值均 >= 0.10")
    expect(reconcileDeliveryProse(prose, { nobs: 200, terms: diskAll }, [200])).toBeNull()
  })
})

describe("G-04: 交互项、rdrobust+LATE、括号备注剥离与字段级 diff", () => {
  test("交互项 treat * post 匹配 treat:post / post:treat / treat#post / treat_x_post / C(treat)[T.1]:post，拒绝裸 treat", () => {
    const { w, tid } = makeWorkspace("g04-interact")
    writeFlow(w)
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["treat * post (政策交互项)"],
        controls: [],
        sample: "200 行",
        fixedEffects: ["firm_id (企业固定效应)", "year（年份固定效应）"],
        clusterBy: ["firm_id(企业层面聚类)"],
        inference: "企业聚类",
        identification: "did",
      }),
    )
    const method = { kind: "did", implementation: "library", library: "pyfixest.feols" }

    for (const term of ["treat:post", "post:treat", "treat#post", "treat_x_post", "C(treat)[T.1]:post"]) {
      writeFileSync(
        path.join(w.outputs, "ok.json"),
        JSON.stringify(makeResult({ coefficients: { names: [term], estimate: [0.8], std_error: [0.2], p: [0.001] } })),
      )
      const res = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["ok.json", "sample_flow.json"])
      expect(res.problems).toEqual([])
    }

    // 只有主效应 treat 或错误交互 treat:post_other -> 必须拒绝
    for (const badTerm of ["treat", "treat:post_other", "treat:treat"]) {
      writeFileSync(
        path.join(w.outputs, "bad.json"),
        JSON.stringify(makeResult({ coefficients: { names: [badTerm], estimate: [0.8], std_error: [0.2], p: [0.001] } })),
      )
      const res = assessDelivery(w, tid, { title: "t", summary: "s", method }, ["bad.json", "sample_flow.json"])
      expect(res.problems.length).toBeGreaterThan(0)
    }

    // varIdent 保留含中文的公式函数包裹（如 log(总资产)、C(省份)）
    expect(varIdent("log(总资产)")).toBe("log(总资产)")
    expect(varIdent("C(省份)")).toBe("c(省份)")
    expect(varIdent("firm_id (企业固定效应)")).toBe("firm_id")
    expect(varIdent("firm_id(企业固定效应)")).toBe("firm_id")
  })

  test("rdrobust + LATE（含中文括号备注）放行，但矛盾 estimand（ATT）仍被拒并报字段级 diff", () => {
    const { w, tid } = makeWorkspace("g04-rd")
    writeFlow(w)
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "y_rd",
        explanatory: ["running"],
        controls: [],
        sample: "断点样本",
        fixedEffects: [],
        clusterBy: [],
        inference: "稳健偏差校正标准误",
        identification: "Fuzzy RDD",
        estimand: "LATE (断点局部平均处理效应)",
      }),
    )
    const method = { kind: "rdd", implementation: "library", library: "rdrobust" }
    writeFileSync(
      path.join(w.outputs, "rd_ok.json"),
      JSON.stringify(makeResult({
        library: "rdrobust",
        dependent: null,
        estimand: "RD_Robust",
        fixed_effects: [],
        clusters: { variables: [], counts: {} },
        coefficients: { names: ["Conventional", "Robust"], estimate: [2.1, 2.2], std_error: [0.4, 0.45], p: [0.001, 0.001] },
      })),
    )
    const ok = assessDelivery(w, tid, { title: "RDD", summary: "s", method }, ["rd_ok.json", "sample_flow.json"])
    expect(ok.problems).toEqual([])

    writeFileSync(
      path.join(w.outputs, "rd_bad.json"),
      JSON.stringify(makeResult({
        library: "rdrobust",
        dependent: null,
        estimand: "ATT",
        fixed_effects: [],
        clusters: { variables: [], counts: {} },
        coefficients: { names: ["Conventional"], estimate: [2.1], std_error: [0.4], p: [0.001] },
      })),
    )
    const bad = assessDelivery(w, tid, { title: "RDD", summary: "s", method }, ["rd_bad.json", "sample_flow.json"])
    expect(bad.problems.length).toBeGreaterThan(0)
    expect(bad.problems.join(" ")).toContain("目标估计量")
    expect(bad.problems.join(" ")).toContain("ATT")
  })

  test("审查 P2 边界加固：非线性尺度 IRR/AME 拒收 Coefficient、hetero/robust 拒收伪聚类、ATT(中文) 保留公式与 x*log(x) 精确二分图匹配", () => {
    // 1. 非线性变换尺度（IRR/AME/OR/Hazard Ratio）vs Coefficient 必须拒绝；线性兼容 ATT vs Coefficient 放行
    const methodCount = { kind: "discrete_count", implementation: "library", library: "pyfixest.fepois" }
    for (const nonlinearEst of ["IRR", "AME", "Odds Ratio", "Hazard Ratio"]) {
      const { w, tid } = makeWorkspace(`p2-nl-${nonlinearEst.replace(/\s+/g, "_")}`)
      writeFlow(w)
      confirmMainSpec(
        w,
        tid,
        "t1",
        parseMainSpec({
          dependent: "y",
          explanatory: ["x"],
          controls: [],
          sample: "200 行",
          fixedEffects: [],
          clusterBy: [],
          inference: "HC1",
          identification: "poisson",
          estimand: nonlinearEst,
        }),
      )
      writeFileSync(
        path.join(w.outputs, "coef_only.json"),
        JSON.stringify(makeResult({
          estimand: "Coefficient",
          fixed_effects: [],
          clusters: { variables: [], counts: {} },
          coefficients: { names: ["x"], estimate: [0.3], std_error: [0.05], p: [0.001] },
        })),
      )
      const rejected = assessDelivery(w, tid, { title: "t", summary: "s", method: methodCount }, ["coef_only.json", "sample_flow.json"])
      expect(rejected.problems.length).toBeGreaterThan(0)
      expect(rejected.problems.join(" ")).toContain("目标估计量")
    }

    // 2. NON_CLUSTER_VCOV_RE 覆盖 pyfixest "hetero" 与 linearmodels "robust"
    const { w: wVcov, tid: tidVcov } = makeWorkspace("p2-vcov")
    writeFlow(wVcov)
    confirmMainSpec(
      wVcov,
      tidVcov,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["x"],
        controls: [],
        sample: "200 行",
        fixedEffects: ["firm_id"],
        clusterBy: ["firm_id"],
        inference: "企业聚类",
        identification: "fe",
      }),
    )
    const methodFe = { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" }
    for (const nonClusterType of ["hetero", "robust"]) {
      writeFileSync(
        path.join(wVcov.outputs, `${nonClusterType}.json`),
        JSON.stringify(makeResult({
          fixed_effects: ["firm_id"],
          vcov: { type: nonClusterType },
          clusters: { variables: ["(clusters)"], counts: {} },
          coefficients: { names: ["x"], estimate: [1.0], std_error: [0.2], p: [0.001] },
        })),
      )
      const res = assessDelivery(wVcov, tidVcov, { title: "t", summary: "s", method: methodFe }, [`${nonClusterType}.json`, "sample_flow.json"])
      expect(res.problems.length).toBeGreaterThan(0)
      expect(res.problems.join(" ")).toContain("聚类标准误")
    }

    // 3. FORMULA_FN_RE 保留 ATT(处理变量)/lag(营收)/diff(gdp)，同时保留带空格备注剥离
    expect(varIdent("ATT(处理变量)")).toBe("att(处理变量)")
    expect(varIdent("ATE(政策处理)")).toBe("ate(政策处理)")
    expect(varIdent("lag(营收)")).toBe("lag(营收)")
    expect(varIdent("lead(产出)")).toBe("lead(产出)")
    expect(varIdent("diff(gdp)")).toBe("diff(gdp)")
    expect(varIdent("ATT (平均处理效应)")).toBe("att")

    const { w: wPsm, tid: tidPsm } = makeWorkspace("p2-psm-cn")
    writeFlow(wPsm)
    confirmMainSpec(
      wPsm,
      tidPsm,
      "t1",
      parseMainSpec({
        dependent: "产出",
        explanatory: ["处理变量"],
        controls: [],
        sample: "200 行",
        fixedEffects: [],
        clusterBy: [],
        inference: "稳健标准误",
        identification: "psm",
      }),
    )
    writeFileSync(
      path.join(wPsm.outputs, "psm_cn.json"),
      JSON.stringify(makeResult({
        dependent: "产出",
        fixed_effects: [],
        clusters: { variables: [], counts: {} },
        coefficients: { names: ["ATT(处理变量)"], estimate: [1.5], std_error: [0.3], p: [0.001] },
      })),
    )
    const psmOk = assessDelivery(wPsm, tidPsm, { title: "t", summary: "s", method: { kind: "psm", implementation: "library", library: "statspai" } }, ["psm_cn.json", "sample_flow.json"])
    expect(psmOk.problems).toEqual([])

    // 4. 二分图精确 1-to-1 匹配：x * log(x) 匹配 log(x):x，拒绝 log(x):z 与 x:z
    const { w: wBip, tid: tidBip } = makeWorkspace("p2-bip")
    writeFlow(wBip)
    confirmMainSpec(
      wBip,
      tidBip,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["x * log(x)"],
        controls: [],
        sample: "200 行",
        fixedEffects: [],
        clusterBy: [],
        inference: "HC1",
        identification: "ols",
      }),
    )
    const methodOls = { kind: "ols", implementation: "library", library: "pyfixest.feols" }
    writeFileSync(
      path.join(wBip.outputs, "bip_ok.json"),
      JSON.stringify(makeResult({ fixed_effects: [], clusters: { variables: [], counts: {} }, coefficients: { names: ["log(x):x"], estimate: [0.4], std_error: [0.1], p: [0.001] } })),
    )
    expect(assessDelivery(wBip, tidBip, { title: "t", summary: "s", method: methodOls }, ["bip_ok.json", "sample_flow.json"]).problems).toEqual([])
    for (const badTerm of ["log(x):z", "x:z", "log(x)"]) {
      writeFileSync(
        path.join(wBip.outputs, "bip_bad.json"),
        JSON.stringify(makeResult({ fixed_effects: [], clusters: { variables: [], counts: {} }, coefficients: { names: [badTerm], estimate: [0.4], std_error: [0.1], p: [0.001] } })),
      )
      expect(assessDelivery(wBip, tidBip, { title: "t", summary: "s", method: methodOls }, ["bip_bad.json", "sample_flow.json"]).problems.length).toBeGreaterThan(0)
    }
  })
})

describe("M-15 & D-10: delivery 事件研究基准期与 17 类 method.kind / 5 工具 Schema 对齐", () => {
  test("M-15: 放行事件研究基准期 est=0, se=0，同时继续拒绝负 SE、非零项 se=0 与全零伪造结果", async () => {
    const { w, tid } = makeWorkspace("m15")
    writeFlow(w)
    writeFileSync(path.join(w.outputs, "run.py"), "print('ok')\n")
    confirmMainSpec(
      w,
      tid,
      "t1",
      parseMainSpec({
        dependent: "y",
        explanatory: ["rel_time"],
        controls: [],
        sample: "200 行",
        fixedEffects: ["firm_id", "year"],
        clusterBy: ["firm_id"],
        inference: "企业聚类",
        identification: "event_study",
      }),
    )
    const method = { kind: "event_study", implementation: "library", library: "pyfixest.feols" }

    // 1. 合法事件研究基准期（rel_time=-1: est=0, se=0）-> precheckFreeDelivery 通过
    writeFileSync(
      path.join(w.outputs, "es_ok.json"),
      JSON.stringify(makeResult({
        coefficients: {
          names: ["rel_time::-2", "rel_time::-1", "rel_time::0", "rel_time::1"],
          estimate: [0.02, 0.0, 0.55, 0.72],
          std_error: [0.08, 0.0, 0.12, 0.14],
          p: [0.8, 1.0, 0.001, 0.001],
          ci_low: [-0.14, 0.0, 0.31, 0.44],
          ci_high: [0.18, 0.0, 0.79, 1.0],
        },
      })),
    )
    const ok = await precheckFreeDelivery(w, tid, {
      title: "ES", summary: "event study", files: ["es_ok.json", "sample_flow.json", "run.py"],
      entrypoint: "run.py", mainResult: "es_ok.json", method,
    })
    expect(ok.ok).toBe(true)

    // 2. 非零系数 se=0 / 负 SE / 全零系数 se=0 -> 均被 createDelivery 拒绝
    const badPayloads = [
      { label: "nonzero_zero_se", names: ["rel_time::0", "rel_time::1"], estimate: [0.5, 0.6], std_error: [0.0, 0.1] },
      { label: "negative_se", names: ["rel_time::0", "rel_time::1"], estimate: [0.5, 0.6], std_error: [-0.1, 0.1] },
      { label: "all_zero_forged", names: ["rel_time::-1", "rel_time::0"], estimate: [0.0, 0.0], std_error: [0.0, 0.0] },
    ]
    for (const bp of badPayloads) {
      const fname = `${bp.label}.json`
      writeFileSync(
        path.join(w.outputs, fname),
        JSON.stringify(makeResult({ coefficients: { names: bp.names, estimate: bp.estimate, std_error: bp.std_error } })),
      )
      await expect(
        createDelivery(
          w,
          tid,
          { title: bp.label, summary: "bad", files: [fname, "sample_flow.json", "run.py"], entrypoint: "run.py", mainResult: fname, method },
          async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
          () => true,
        ),
      ).rejects.toThrow("标准误")
    }
  })

  test("D-10: delivery.ts 补齐全部 17 类 method.kind 且动态工具 Schema 与后端校验器严格对齐", () => {
    const reqs = JSON.parse(readFileSync(path.join(paths.harnessRoot, "config", "method-requirements.json"), "utf8"))
    const expectedKinds = Object.keys(reqs.kinds).sort()
    expect(expectedKinds).toHaveLength(17)
    expect([...deliverToolSpec.inputSchema.properties.method.properties.kind.enum].sort()).toEqual(expectedKinds)
    expect([...freeDeliverToolSpec.inputSchema.properties.method.properties.kind.enum].sort()).toEqual(expectedKinds)

    // 5 工具 Schema 对齐核验
    expect(learnToolSpec.inputSchema.properties.name.pattern).toBeTruthy()
    expect(learnToolSpec.inputSchema.properties.description.minLength).toBe(1)
    expect(learnToolSpec.inputSchema.properties.body.minLength).toBe(1)
    expect(researchMethodsToolSpec.inputSchema.properties.tags.items.minLength).toBe(1)
    expect(freePreflightToolSpec.inputSchema.properties.scriptPath.minLength).toBe(1)
    expect(freeSpecCurveToolSpec.inputSchema.properties.feSets.minItems).toBe(1)
    expect(freeSpecCurveToolSpec.inputSchema.properties.clusterVars.minItems).toBe(1)
    expect(freeSpecCurveToolSpec.inputSchema.properties.winsorLevels.minItems).toBe(1)
    expect(freeSpecCurveToolSpec.inputSchema.properties.subsamples.minItems).toBe(1)
    expect(freeSpecCurveToolSpec.inputSchema.properties.estimators.minItems).toBe(1)
    expect(researchStateToolSpec.inputSchema.properties.limit.maximum).toBe(12000)
    expect(inspectToolSpec.inputSchema.properties.columns.minItems).toBe(1)
    expect(inspectToolSpec.inputSchema.properties.sections.minItems).toBe(1)
    expect(specToolSpec.inputSchema.properties.clusterBy.maxItems).toBe(2)
    expect(packagesToolSpec.inputSchema.properties.packages.items.pattern).toBeTruthy()
  })
})

describe("D-08: script-preflight 绑定 sourceDir 时透传 --source-dir 并安全挂载 ../workdir", () => {
  test("runScriptPreflight 绑定 sourceDir 后成功读取 ../workdir 文件且未绑定时不传 --source-dir", async () => {
    const { w } = makeWorkspace("d08-preflight")
    const srcDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-wave2-srcdir-")))
    cleanupDirs.push(srcDir)
    writeFileSync(path.join(srcDir, "ref.csv"), "id,val\n1,10\n2,20\n")
    writeFileSync(
      path.join(w.outputs, "read_wd.py"),
      "import pandas as pd\ndf = pd.read_csv('../workdir/ref.csv')\nassert len(df) == 2\n",
    )

    // 未绑定 sourceDir 时不传 --source-dir
    let seenArgsUnbound: string[] = []
    await runScriptPreflight(w, { scriptPath: "read_wd.py" }, {
      execInRepro: async (cmd) => {
        seenArgsUnbound = cmd
        return { exitCode: 0, stdout: JSON.stringify({ schema: "killstata_script_preflight", version: 1, ok: true, scriptPath: "read_wd.py", sampleRows: 200, elapsedMs: 5, syntaxErrors: [], astFindings: [], runtimeError: null, savedResults: [] }), stderr: "", timedOut: false }
      },
    })
    expect(seenArgsUnbound).not.toContain("--source-dir")

    // 绑定 sourceDir 后透传 --source-dir 并实际通过 Python script_preflight 成功读取 ../workdir/ref.csv
    writeWorkspaceSourceDir(w, srcDir)
    let seenArgsBound: string[] = []
    const res = await runScriptPreflight(w, { scriptPath: "read_wd.py" }, {
      execInRepro: async (cmd, cwd, timeoutMs, env) => {
        seenArgsBound = cmd
        const proc = spawnSync(cmd[0]!, cmd.slice(1), {
          cwd,
          env: { ...process.env, PYTHONPATH: path.join(paths.engine, "src"), ...env },
          encoding: "utf8",
          timeout: timeoutMs,
        })
        return { exitCode: proc.status ?? 1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "", timedOut: false }
      },
    })
    expect(seenArgsBound).toContain("--source-dir")
    expect(res.ok).toBe(true)
    expect(res.runtimeError).toBeNull()
    expect(readFileSync(path.join(srcDir, "ref.csv"), "utf8")).toBe("id,val\n1,10\n2,20\n")
  }, 30_000)
})

describe("D-09 & D-11: runnableSnippet 100% 合法 Python AST、双引号 SQL 列名、诊断别名、包提示与 6 份 SKILL.md", () => {
  test("全量方法目录（11 SDK + 全部 statspai agent_cards + 回退签名路径）生成的 runnableSnippet 100% 通过 Python ast.parse", async () => {
    const { w } = makeWorkspace("d09-ast")
    const svc = new ResearchInspectService(path.basename(w.root), w, new DataProfileManager(), async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))
    const ctx = { threadId: randomUUID(), turnId: randomUUID(), isCurrent: () => true }
    const sdkIds = [
      "sdk_fit_ols", "sdk_fit_fe", "sdk_fit_panel", "sdk_fit_iv_2sls", "sdk_fit_did_twfe",
      "sdk_fit_staggered_did", "sdk_fit_rdd", "sdk_fit_psm_aipw", "sdk_fit_discrete_count",
      "sdk_wild_cluster_bootstrap", "sdk_cluster_wald_f",
    ]
    const allSnippets: Array<{ id: string; code: string }> = []
    for (const id of sdkIds) {
      const detail = (await svc.forModel({ action: "methods", methodId: id }, ctx, async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }))) as any
      const code = String(detail.method.runnableSnippet)
      expect(code).not.toContain(", *,")
      allSnippets.push({ id, code })
    }
    const unified = loadUnifiedMethodCatalog()
    expect(unified.length).toBeGreaterThan(100)
    for (const m of unified) {
      allSnippets.push({ id: m.id, code: buildMethodRunnableSnippet(m) })
      // 同时验证无 example 回退签名路径也绝不含 ... (+N params) 或 JS false/true/null
      const fallback = buildMethodRunnableSnippet({ ...m, example: "" })
      expect(fallback).not.toContain("... (+")
      expect(fallback).not.toMatch(/=(?:true|false|null)(?=[,)\s]|$)/)
      allSnippets.push({ id: `${m.id}__fallback`, code: fallback })
    }

    const pyCheck = spawnSync(
      paths.python,
      ["-c", "import ast, json, sys\nitems = json.load(sys.stdin)\nerrs = []\nfor x in items:\n    try: ast.parse(x['code'])\n    except SyntaxError as e: errs.append((x['id'], str(e)))\nprint(json.dumps({'total': len(items), 'errors': errs[:10], 'errorCount': len(errs)}))"],
      { input: JSON.stringify(allSnippets), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
    )
    expect(pyCheck.status).toBe(0)
    const report = JSON.parse(pyCheck.stdout)
    expect(report.total).toBeGreaterThan(200)
    expect(report.errorCount).toBe(0)
  }, 60_000)

  test("D-11 SQL 放行双引号列名 \"export\" / \"import\" / \"set\"，同时仍拦截裸 DDL 与引号受限函数", () => {
    for (const okSql of [
      'SELECT "export", "import", "set" FROM data LIMIT 10',
      'SELECT AVG("export") AS "set", SUM("import") FROM data WHERE "export" > 0',
    ]) {
      const parsed = parseInspectRequest({ action: "sql", inputName: "trade.csv", sql: okSql })
      expect(parsed).toMatchObject({ action: "sql", sql: okSql })
    }
    for (const badSql of [
      "EXPORT DATABASE '/tmp/out'",
      "IMPORT DATABASE '/tmp/in'",
      "SET home_directory='/tmp'",
      "SELECT export FROM data",
      'SELECT "getenv"(\'PATH\') FROM data',
      'SELECT "read_csv"(\'/etc/passwd\') FROM data',
      'SELECT * FROM "information_schema".tables',
    ]) {
      expect(() => parseInspectRequest({ action: "sql", inputName: "trade.csv", sql: badSql })).toThrow(ResearchInspectError)
    }
  })

  test("D-09 & D-11: method-requirements 100% 覆盖 statspai-catalog 全部 42 个诊断键、包提示无虚构函数、6 份 SKILL.md 已修正", () => {
    const cat = loadStatspaiCatalog()!
    const req = JSON.parse(readFileSync(path.join(paths.harnessRoot, "config", "method-requirements.json"), "utf8"))
    const known = new Set<string>(Object.keys(req.validators))
    for (const rule of Object.values<any>(req.validators)) {
      for (const alias of rule.aliases ?? []) known.add(alias)
    }
    const missing: string[] = []
    for (const m of cat.methods) {
      for (const d of m.requiredDiagnostics) {
        if (!known.has(d)) missing.push(`${m.fn}:${d}`)
      }
    }
    expect(missing).toEqual([])

    // research-packages.ts 不再包含虚构函数名
    expect(BUILTIN_OVERLAP_PACKAGE_HINTS.causalml).toContain("sp.metalearner")
    expect(BUILTIN_OVERLAP_PACKAGE_HINTS.causalml).not.toContain("meta_learner")
    expect(BUILTIN_OVERLAP_PACKAGE_HINTS.csdid).toBe("sp.callaway_santanna")

    // 6 份 SKILL.md 不再含误导性过时表述
    const rddSkill = readFileSync(path.join(paths.harnessRoot, "skills/rdd/SKILL.md"), "utf8")
    expect(rddSkill).toContain("sp.rddensity")
    expect(rddSkill).not.toContain("密度检验当前没有现成实现")

    const ivSkill = readFileSync(path.join(paths.harnessRoot, "skills/iv/SKILL.md"), "utf8")
    expect(ivSkill).toContain("sp.effective_f_test")
    expect(ivSkill).toContain("sp.weakrobust")
    expect(ivSkill).not.toContain("当前没有现成实现")

    const psmSkill = readFileSync(path.join(paths.harnessRoot, "skills/psm/SKILL.md"), "utf8")
    expect(psmSkill).toContain("sp.rosenbaum_bounds")
    expect(psmSkill).not.toContain("当前没有现成实现")

    const panelSkill = readFileSync(path.join(paths.harnessRoot, "skills/panel-fe/SKILL.md"), "utf8")
    expect(panelSkill).toContain('cov_type="unadjusted"')
    expect(panelSkill).not.toContain('entity_effects=True, time_effects=True).fit(cov_type="clustered"')

    const mixtapeSkill = readFileSync(path.join(paths.harnessRoot, "config/extra-skills/causal-mixtape/SKILL.md"), "utf8")
    expect(mixtapeSkill).toContain("ob.delta_star")
    expect(mixtapeSkill).not.toContain("print(ob.delta,")

    const rParitySkill = readFileSync(path.join(paths.harnessRoot, "config/extra-skills/r-parity/SKILL.md"), "utf8")
    expect(rParitySkill).toContain("sp.sdid")
    expect(rParitySkill).not.toContain("sp.synthdid(")
    expect(rParitySkill).not.toContain("sp.sem(...) 或")
  })
})
