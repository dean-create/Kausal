// research_inspect(action="methods") 的 Kausal 自研 SDK 方法目录、中英术语同义词、methodId 归一化与模糊推荐。
import type { UnifiedMethodEntry } from "./statspai-tiers"

export type SearchableMethod = UnifiedMethodEntry & { isSdk: boolean }
export type MethodSuggestion = { id: string; fn: string; label: string }

/** 工作流/校验/存结果类 SDK 工具（不适用末尾再追加 save_result(res, "main_result.json")）。 */
export const SDK_WORKFLOW_UTIL_FNS = new Set([
  "SampleFlow",
  "save_result",
  "save_structured_result",
  "smoke_check",
  "crosscheck",
  "recovery_check",
  "ar_f_confidence_set",
  "read_table",
  "checked_merge",
])

const ECON_RES_FIELDS = ["params (dict)", "std_errors (dict)", "pvalues (dict)", "tvalues (dict)", "ci (dict)", "nobs (int)", "r2 (float)", "fixed_effects (list)", "clusters (dict)", "save(path)"]

export const KAUSAL_SDK_METHODS: UnifiedMethodEntry[] = [
  {
    id: "sdk_fit_ols",
    fn: "fit_ols",
    label: "线性回归（OLS / WLS）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "regression",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_ols(df, y, x, *, controls=None, weights=None, vcov='HC1', cluster=None, intercept=True)",
    description: "Kausal 自研 OLS / WLS 线性回归接口，内置 HC1/HC3/CRV1 稳健与聚类标准误、自动共线性审计及 save_result 同构输出。",
    example: "from killstata_econometrics_engine.research import fit_ols\nres = fit_ols(df, y='y', x=['x'], controls=['z'], vcov='HC1')",
    assumptions: ["条件均值外生性 E[u|X]=0", "解释变量无完全共线性", "聚类稳健标准误需保证聚类数充足（建议 >= 30）"],
    requiredDiagnostics: ["collinearity_check", "robust_se"],
    failureModes: ["完全共线性 -> 自动剔除共线列并在结果中标明"],
    preferredImpl: "killstata_econometrics_engine.research.fit_ols",
    companions: ["cluster_wald_f", "wild_cluster_bootstrap"],
    citation: "Wooldridge (2010), Econometric Analysis of Cross Section and Panel Data.",
    returnSummary: "EconometricResult（可直接传入 save_result）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_fe",
    fn: "fit_fe",
    label: "高维固定效应（FE / TWFE / HDFE）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "panel",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_fe(df, y, x, *, controls=None, fe, cluster=None, vcov='CRV1', weights=None, fixef_rm='singleton', backend='pyfixest')",
    description: "Kausal 自研高维固定效应（HDFE / 双向固定效应）接口，自动剔除单观测组（singletons）并记录组内自由度。",
    example: "from killstata_econometrics_engine.research import fit_fe\nres = fit_fe(df, y='y', x=['treat'], fe=['firm_id', 'year'], cluster='firm_id')",
    assumptions: ["严格外生性：给定固定效应与控制变量，误差项与各期解释变量正交", "聚类层级与处理分配层级一致"],
    requiredDiagnostics: ["singleton_drop_report", "within_r2"],
    failureModes: ["单观测固定效应组导致自由度失真 -> 自动剔除并报告样本流转"],
    preferredImpl: "killstata_econometrics_engine.research.fit_fe",
    companions: ["cluster_wald_f", "wild_cluster_bootstrap"],
    citation: "Correia (2016), Linear Models with High-Dimensional Fixed Effects (reghdfe).",
    returnSummary: "EconometricResult（可直接传入 save_result 与 flow.record_estimation）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_panel",
    fn: "fit_panel",
    label: "面板固定/随机/一阶差分效应（FE / RE / FD + Hausman）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "panel",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_panel(df, y, x, *, entity, time, controls=None, model_type='fe', entity_effects=True, time_effects=False, cov_type='clustered', hausman=False)",
    description: "Kausal 自研面板回归接口，统一支持 FE、Swamy-Arora 随机效应 RE、一阶差分 FD 与内嵌 Hausman 检验。",
    example: "from killstata_econometrics_engine.research import fit_panel\nres = fit_panel(df, y='y', x=['x'], entity='id', time='year', model_type='re', hausman=True)",
    assumptions: ["RE 需满足个体未观测效应与解释变量正交（可用 Hausman 检验核查）", "FD 需满足严格外生性且样本跨期连续"],
    requiredDiagnostics: ["hausman_test"],
    failureModes: ["Hausman 检验拒绝 RE -> 改用固定效应 FE 并按个体聚类"],
    preferredImpl: "killstata_econometrics_engine.research.fit_panel",
    companions: ["fit_fe", "wild_cluster_bootstrap"],
    citation: "Wooldridge (2010), Econometric Analysis of Cross Section and Panel Data.",
    returnSummary: "EconometricResult（含可选 diagnostics['hausman']）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_iv_2sls",
    fn: "fit_iv_2sls",
    label: "工具变量两阶段最小二乘（IV / 2SLS）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "causal",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_iv_2sls(df, y, endog, instruments, *, controls=None, fe=None, cluster=None, vcov='robust', include_ar_f=False)",
    description: "Kausal 自研 IV / 2SLS 接口，自动报告第一阶段有效 F 统计量、过度识别检验与弱工具稳健推断。",
    example: "from killstata_econometrics_engine.research import fit_iv_2sls\nres = fit_iv_2sls(df, y='y', endog=['x'], instruments=['z'], controls=['w'], cluster='id', vcov='clustered')",
    assumptions: ["工具相关性（第一阶段足够强，有效 F >= 10）", "排他性约束：工具仅通过内生变量影响结果", "单调性（LATE 解释）"],
    requiredDiagnostics: ["first_stage_f", "overid_test", "anderson_rubin"],
    failureModes: ["弱工具变量（F < 10）-> 开启 include_ar_f=True 补充 Anderson-Rubin 稳健置信区间"],
    preferredImpl: "killstata_econometrics_engine.research.fit_iv_2sls",
    companions: ["ar_f_confidence_set"],
    citation: "Angrist & Pischke (2009), Mostly Harmless Econometrics; Olea & Pflueger (2013).",
    returnSummary: "EconometricResult（extra 含第一阶段 F 与过度识别检验）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_did_twfe",
    fn: "fit_did_twfe",
    label: "经典双重差分与双向固定效应（2x2 DID / TWFE）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "causal",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_did_twfe(df, y, treat, post=None, *, controls=None, entity=None, time=None, fe=None, cluster=None, vcov='CRV1')",
    description: "Kausal 自研经典 2x2 DID 与双向固定效应（TWFE）估计器，若检测到交错处理时点会自动给出负权重提示。",
    example: "from killstata_econometrics_engine.research import fit_did_twfe\nres = fit_did_twfe(df, y='y', treat='did', entity='city', time='year', cluster='city')",
    assumptions: ["平行趋势假设", "无预期效应", "多期交错设计存在异质性处理效应时应改用 fit_staggered_did 或 callaway_santanna"],
    requiredDiagnostics: ["pretrend", "event_study"],
    failureModes: ["交错时点存在负权重偏误 -> 切换 fit_staggered_did(estimator='did2s') 或 sp.callaway_santanna"],
    preferredImpl: "killstata_econometrics_engine.research.fit_did_twfe",
    companions: ["fit_staggered_did", "cluster_wald_f"],
    citation: "Goodman-Bacon (2021), Journal of Econometrics 225(2), 254-277.",
    returnSummary: "EconometricResult（含 DID 估计与平行趋势诊断入口）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_staggered_did",
    fn: "fit_staggered_did",
    label: "交错双重差分（Staggered DID / DID2S / Sun-Abraham）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "causal",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_staggered_did(df, y, entity, time, *, estimator='did2s', treatment=None, cohort=None, rel_time=None, controls=None, cluster=None, ref_period=-1)",
    description: "Kausal 自研异质性稳健交错 DID 接口，支持 Gardner DID2S 与 Sun-Abraham 交互加权事件研究，规避 TWFE 负权重偏误。",
    example: "from killstata_econometrics_engine.research import fit_staggered_did\nres = fit_staggered_did(df, y='y', entity='id', time='year', treatment='did', cohort='first_treat', estimator='did2s', cluster='id')",
    assumptions: ["平行趋势假设", "无预期效应", "处理不可逆（交错吸收设计）"],
    requiredDiagnostics: ["pretrend", "event_study"],
    failureModes: ["处理前趋势联合检验显著 -> 核查分组或补充 HonestDiD 敏感性分析"],
    preferredImpl: "killstata_econometrics_engine.research.fit_staggered_did",
    companions: ["callaway_santanna", "honest_did"],
    citation: "Gardner (2022), Two-Stage Differences in Differences; Sun & Abraham (2021).",
    returnSummary: "EconometricResult（支持 did2s / sun_abraham，可直接 save_result）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_rdd",
    fn: "fit_rdd",
    label: "断点回归（Sharp / Fuzzy RDD）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "causal",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_rdd(df, y, running, cutoff=0.0, *, fuzzy=None, covariates=None, cluster=None, p=1, kernel='triangular', bwselect='mserd')",
    description: "Kausal 自研断点回归接口（封装 rdrobust 偏差校正与稳健置信区间），支持 Sharp 与 Fuzzy RDD 及带宽敏感性诊断。",
    example: "from killstata_econometrics_engine.research import fit_rdd\nres = fit_rdd(df, y='y', running='score', cutoff=0.0)",
    assumptions: ["断点处潜在结果条件期望连续", "驱动变量无精确操纵（McCrary/rddensity 密度连续）"],
    requiredDiagnostics: ["density_test", "bandwidth_sensitivity", "covariate_balance"],
    failureModes: ["断点处样本堆积操纵 -> 核查密度检验并考虑 donut RDD"],
    preferredImpl: "killstata_econometrics_engine.research.fit_rdd",
    companions: [],
    citation: "Calonico, Cattaneo & Titiunik (2014), Econometrica 82(6), 2295-2326.",
    returnSummary: "EconometricResult（含 Conventional / Bias-Corrected / Robust 估计）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_psm_aipw",
    fn: "fit_psm_aipw",
    label: "倾向得分匹配与双稳健估计（PSM / IPW / AIPW）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "causal",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_psm_aipw(df, y, treat, covariates, *, estimator='aipw', estimand='ATE', unit=None, overlap_bounds=(0.05, 0.95), caliper_sd=0.2)",
    description: "Kausal 自研观测研究因果效应接口，支持倾向得分匹配（PSM）、逆概率加权（IPW）与双稳健（AIPW）估计。",
    example: "from killstata_econometrics_engine.research import fit_psm_aipw\nres = fit_psm_aipw(df, y='y', treat='d', covariates=['x1', 'x2'], estimator='aipw')",
    assumptions: ["条件独立（CIA / 无未观测混杂）", "共同支撑 / 重叠性（0 < e(X) < 1）", "SUTVA"],
    requiredDiagnostics: ["common_support", "balance"],
    failureModes: ["极端倾向得分导致权重爆炸 -> 调整 overlap_bounds 修剪极端样本或改用熵平衡"],
    preferredImpl: "killstata_econometrics_engine.research.fit_psm_aipw",
    companions: ["ebalance", "psmatch2"],
    citation: "Imbens & Rubin (2015); Glynn & Quinn (2010).",
    returnSummary: "EconometricResult（含 ATE/ATT 估计与重叠度统计）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_fit_discrete_count",
    fn: "fit_discrete_count",
    label: "离散选择与计数模型（Logit / Probit / MNL / OLogit / PPML / NB）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "regression",
    tier: 1,
    validationStatus: "certified",
    signature: "fit_discrete_count(df, y, x, *, controls=None, model_type='logit', fe=None, cluster=None, vcov=None)",
    description: "Kausal 自研离散选择与计数回归统一接口，覆盖 Logit、Probit、多项 Logit、有序 Logit、PPML（含高维固定效应）与负二项回归。",
    example: "from killstata_econometrics_engine.research import fit_discrete_count\nres = fit_discrete_count(df, y='y', x=['x'], model_type='ppml', fe=['id', 'year'], cluster='id')",
    assumptions: ["正确设定连接函数与分布族", "无完全或准完全分离"],
    requiredDiagnostics: ["marginal_effects", "separation_check"],
    failureModes: ["完全分离导致 MLE 发散 -> 核查稀疏类别或使用 Firth/惩罚似然"],
    preferredImpl: "killstata_econometrics_engine.research.fit_discrete_count",
    companions: [],
    citation: "Wooldridge (2010); Silva & Tenreyro (2006), The Log of Gravity.",
    returnSummary: "EconometricResult（默认 Coefficient 尺度，PPML 保留全量含零样本）",
    returnFields: ECON_RES_FIELDS,
  },
  {
    id: "sdk_wild_cluster_bootstrap",
    fn: "wild_cluster_bootstrap",
    label: "野聚类自助法（Wild Cluster Bootstrap）— Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "inference",
    tier: 1,
    validationStatus: "certified",
    signature: "wild_cluster_bootstrap(data, *, y, x, cluster, test_var=None, fixed_effects=None, weights_type='rademacher', n_boot=999, seed=42)",
    description: "Kausal 自研少聚类稳健推断（WCR Wild Cluster Bootstrap），适用于聚类数 G < 30 的面板与横截面聚类回归。",
    example: "from killstata_econometrics_engine.research import wild_cluster_bootstrap\nres = wild_cluster_bootstrap(df, y='y', x=['d', 'ctrl'], cluster='state', test_var='d', fixed_effects=['state', 'year'], n_boot=999)",
    assumptions: ["聚类簇间误差独立，允许簇内任意自相关与异方差"],
    requiredDiagnostics: ["few_clusters"],
    failureModes: ["极少聚类（G < 12）-> 改用 weights_type='webb' 6 点权重"],
    preferredImpl: "killstata_econometrics_engine.research.wild_cluster_bootstrap",
    companions: [],
    citation: "Cameron, Gelbach & Miller (2008), Review of Economics and Statistics 90(3), 414-427.",
    returnSummary: "dict（含 boot_p_value / p_value / t_stat / se / ci_low / ci_high / n_clusters）",
    returnFields: ["boot_p_value (float)", "p_value (float)", "t_stat (float)", "se (float)", "ci_low (float)", "ci_high (float)", "n_clusters (int)"],
  },
  {
    id: "sdk_cluster_wald_f",
    fn: "cluster_wald_f",
    label: "聚类稳健 Wald F 联合检验 — Kausal 自研 SDK",
    family: "kausal_sdk",
    familyLabel: "Kausal 自研核心",
    category: "inference",
    tier: 1,
    validationStatus: "certified",
    signature: "cluster_wald_f(model, terms, n_clusters=None)",
    description: "Kausal 自研聚类稳健 Wald F(q, G-1) 联合显著性检验，避免 pyfixest wald_test 静默回退为 chi2。",
    example: "from killstata_econometrics_engine.research import cluster_wald_f\nstat = cluster_wald_f(fit, ['lead_2', 'lead_3'])",
    assumptions: ["系数估计渐近正态且协方差矩阵按聚类正确估计"],
    requiredDiagnostics: ["pretrend"],
    failureModes: ["聚类自由度不足 -> 核查聚类数 G 与联合约束个数 q"],
    preferredImpl: "killstata_econometrics_engine.research.cluster_wald_f",
    companions: [],
    citation: "Cameron & Miller (2015), A Practitioner's Guide to Cluster-Robust Inference.",
    returnSummary: "dict（含 f_stat / p_value / df_num / df_denom）",
    returnFields: ["f_stat (float)", "p_value (float)", "df_num (int)", "df_denom (int)"],
  },
  // ---- 以下 9 项为核心工作流 / 数据读入 / 校验 / 存结果 API ----
  {
    id: "sdk_sample_flow",
    fn: "SampleFlow",
    label: "样本流转账本（SampleFlow）— Kausal 工作流 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "workflow",
    tier: 1,
    validationStatus: "certified",
    signature: "SampleFlow(df, name='原始数据', key=None, *, root=None)",
    description: "记录样本清洗、合并、变量构造与估计后有效样本（含 HDFE 单例剔除）的确定性账本（无 .df 属性，方法均传入并返回 df）；常用方法：keep(df, mask, reason, kind='sample_filter')、merge(df, right, on, right_name='右表', relationship='one_to_one', how='inner', checks=None, right_flow=None)、note(df, reason, kind='variable_construction', metrics=None)、record_estimation(result, reason=...)、rebase(df, reason)、save(path='sample_flow.json')；合法 kind 仅限 sample_filter/variable_construction/missing_handling/outliers/treatment_definition/main_spec/inference/estimation/other。",
    example: "from killstata_econometrics_engine.research import SampleFlow\nflow = SampleFlow(df, '原始面板', key=['id', 'year'])\ndf = flow.keep(df, df['y'].notna(), '剔除 y 缺失')\nflow.save('sample_flow.json')",
    assumptions: ["每次样本行数增减均经 flow.keep / flow.merge / flow.rebase / flow.record_estimation 显式记账"],
    requiredDiagnostics: [],
    failureModes: ["直接改 df 行数跳过 flow -> 触发 SAMPLE_FLOW_BROKEN，请全部经 SampleFlow 方法处理", "访问 flow.df 或漏传 df -> SampleFlow 不持有 DataFrame，始终传 df 并接收返回值"],
    preferredImpl: "killstata_econometrics_engine.research.SampleFlow",
    companions: ["read_table", "checked_merge"],
    citation: "Kausal Research Ledger & Sample Conservation Protocol.",
    returnSummary: "SampleFlow 实例（属性 rows/steps/start/key_check；as_dict() 与 save() 输出 sample_flow.json）",
    returnFields: ["rows (int)", "steps (list[dict])", "start (int)", "key_check (dict|None)", "keep(...)", "merge(...)", "note(..., metrics=...)", "record_estimation(result)", "save(path)"],
  },
  {
    id: "sdk_save_result",
    fn: "save_result",
    label: "统一模型结果保存（save_result）— Kausal 工作流 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "output",
    tier: 1,
    validationStatus: "certified",
    signature: "save_result(model, path, *, data=None, cluster=None, label=None, csv_table=True, dependent=None, estimand=None, fixed_effects=None)",
    description: "将 pyfixest、linearmodels、statsmodels、rdrobust、statspai 或 EconometricResult 保存为 schema_version=2 JSON 与系数表 CSV；支持通过 dependent/fixed_effects/cluster/estimand 显式补齐主规格核对字段。",
    example: "from killstata_econometrics_engine.research import save_result\nrec = save_result(fit, 'main_result.json', data=df, dependent='y', fixed_effects=['id', 'year'], cluster='id', estimand='ATT', label='主规格')",
    assumptions: ["输入必须是真实计量库拟合结果或 EconometricResult，不得伪造 dict/DataFrame"],
    requiredDiagnostics: [],
    failureModes: ["手写估计量无标准拟合对象 -> 改用 save_structured_result(..., converged=True)"],
    preferredImpl: "killstata_econometrics_engine.research.save_result",
    companions: ["save_structured_result"],
    citation: "Kausal Result Schema v2.",
    returnSummary: "dict（schema_version=2 结构化结果记录，同时落盘 JSON 与可选 CSV）",
    returnFields: ["schema_version (int)", "dependent (str)", "estimand (str)", "coefficients (dict)", "nobs (int)", "fixed_effects (list)", "clusters (dict)", "vcov (dict)", "extra (dict)"],
  },
  {
    id: "sdk_save_structured_result",
    fn: "save_structured_result",
    label: "手写/结构化结果保存（save_structured_result）— Kausal 工作流 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "output",
    tier: 1,
    validationStatus: "certified",
    signature: "save_structured_result(path, *, terms, estimates, std_errors=None, ci_lower=None, ci_upper=None, ci_low=None, ci_high=None, p_values=None, t_stats=None, nobs, sample_mask=None, converged=True, library, library_version=None, method, estimand=None, dependent=None, label=None, spec=None, model_class=None, fixed_effects=None, clusters=None, vcov_type=None, vcov_matrix=None, df=None, r2=None, r2_within=None, panel=None, extra=None, csv_table=True, inference_mode='inferential')",
    description: "供库中无现成实现的手写估计量或确定性指数/分解保存 schema_version=2 结果；常规推断须满足 std_errors > 0 或非空 CI 且 converged=True；非抽样确定性指标/分解可显式传 inference_mode='deterministic'。",
    example: "from killstata_econometrics_engine.research import save_structured_result\nrec = save_structured_result('main_result.json', terms=['x'], estimates=[0.42], std_errors=[0.08], nobs=300, converged=True, library='custom', method='custom_mle', dependent='y', estimand='ATE')",
    assumptions: ["手写估计量交付时须附带 smoke_check（或 recovery_check + crosscheck）验证文件"],
    requiredDiagnostics: [],
    failureModes: ["常规统计估计传入 std_errors=None 或 0 -> 被健全性校验拒收；仅确定性指数/权重分解可用 inference_mode='deterministic'"],
    preferredImpl: "killstata_econometrics_engine.research.save_structured_result",
    companions: ["smoke_check", "crosscheck", "recovery_check"],
    citation: "Kausal Result Schema v2.",
    returnSummary: "dict（schema_version=2 结构化结果记录，带 structured=True）",
    returnFields: ["schema_version (int)", "structured (bool)", "coefficients (dict)", "nobs (int)", "converged (bool)", "library (str)", "method (str)", "estimand (str)", "extra (dict)"],
  },
  {
    id: "sdk_smoke_check",
    fn: "smoke_check",
    label: "手写估计量合成真值冒烟自检（smoke_check）— Kausal 校验 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "validation",
    tier: 1,
    validationStatus: "certified",
    signature: "smoke_check(estimator, simulate, truth, *, seed=20261201, min_ratio=0.1, max_ratio=10.0, name='估计量', path=None)",
    description: "手写估计量轻量合成真值单次冒烟校验（1–5 秒验证符号与量级），传 path='smoke_check.json' 落盘即可解锁 L3 正式交付。",
    example: "from killstata_econometrics_engine.research import smoke_check\nval = smoke_check(est_fn, sim_fn, truth=1.0, name='手写估计量', path='smoke_check.json')",
    assumptions: ["simulate(rng) 接受 numpy.random.Generator 返回已知真值 truth 的合成数据；estimator(data) 返回标量估计值"],
    requiredDiagnostics: [],
    failureModes: ["估计值与真值反号或量级偏差超出 [min_ratio, max_ratio] -> passed=False 拒绝交付"],
    preferredImpl: "killstata_econometrics_engine.research.smoke_check",
    companions: ["recovery_check", "crosscheck"],
    citation: "Kausal L3 Credibility Verification.",
    returnSummary: "dict（schema='validation', kind='smoke'，包含 passed/truth/estimate/sign_matched/magnitude_ok）",
    returnFields: ["schema (str)", "kind (str)", "truth (float)", "estimate (float)", "sign_matched (bool)", "magnitude_ok (bool)", "passed (bool)"],
  },
  {
    id: "sdk_crosscheck",
    fn: "crosscheck",
    label: "独立实现数值对照验证（crosscheck）— Kausal 校验 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "validation",
    tier: 1,
    validationStatus: "certified",
    signature: "crosscheck(value, reference, *, tol, name='估计量', reference_name='对照实现', path=None)",
    description: "将手写估计量数值 value 与另一套独立实现 reference 按容差 tol 核对并输出可复现验证 JSON。",
    example: "from killstata_econometrics_engine.research import crosscheck\nval = crosscheck(my_est, ref_est, tol=1e-4, name='手写估计量', reference_name='statsmodels', path='crosscheck.json')",
    assumptions: ["value 与 reference 必须是有限实数，tol > 0 在看到结果前设定"],
    requiredDiagnostics: [],
    failureModes: ["|value - reference| > tol -> passed=False"],
    preferredImpl: "killstata_econometrics_engine.research.crosscheck",
    companions: ["smoke_check", "recovery_check"],
    citation: "Kausal Cross-Implementation Validation.",
    returnSummary: "dict（schema='validation', kind='crosscheck'，包含 abs_diff/tol/passed）",
    returnFields: ["schema (str)", "kind (str)", "value (float)", "reference (float)", "tol (float)", "abs_diff (float)", "passed (bool)"],
  },
  {
    id: "sdk_recovery_check",
    fn: "recovery_check",
    label: "蒙特卡洛模拟真值恢复检验（recovery_check）— Kausal 校验 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "validation",
    tier: 1,
    validationStatus: "certified",
    signature: "recovery_check(estimator, simulate, truth, *, tol, reps=200, seed=20240601, name='估计量', path=None)",
    description: "在 reps >= 50 次固定种子蒙特卡洛模拟上验证手写估计量均值恢复真值（|mean - truth| <= tol），输出逐字节可复现 JSON。",
    example: "from killstata_econometrics_engine.research import recovery_check\nval = recovery_check(est_fn, sim_fn, truth=1.0, tol=0.05, reps=100, name='手写估计量', path='recovery.json')",
    assumptions: ["reps >= 50 且 tol > 0；固定种子确保干净目录重跑逐字节一致"],
    requiredDiagnostics: [],
    failureModes: ["reps < 50 或估计量返回 NaN/Inf -> 抛出 EngineError"],
    preferredImpl: "killstata_econometrics_engine.research.recovery_check",
    companions: ["smoke_check", "crosscheck"],
    citation: "Kausal Monte Carlo Recovery Validation.",
    returnSummary: "dict（schema='validation', kind='recovery'，包含 mean_estimate/sd/bias/mc_se_of_mean/passed）",
    returnFields: ["schema (str)", "kind (str)", "truth (float)", "reps (int)", "mean_estimate (float)", "sd (float)", "bias (float)", "mc_se_of_mean (float)", "passed (bool)"],
  },
  {
    id: "sdk_ar_f_confidence_set",
    fn: "ar_f_confidence_set",
    label: "弱工具 Anderson-Rubin F 置信集（ar_f_confidence_set）— Kausal 推断 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "inference",
    tier: 1,
    validationStatus: "certified",
    signature: "ar_f_confidence_set(y, x, z, w, *, alpha=0.05)",
    description: "单内生变量、单工具变量、单控制变量（含截距）的同方差精确 Anderson-Rubin F 弱工具稳健置信集，正确处理无界区间与空集。",
    example: "from killstata_econometrics_engine.research import ar_f_confidence_set\nar = ar_f_confidence_set(df['y'], df['x'], df['z'], df['w'], alpha=0.05)",
    assumptions: ["四个等长一维有限数值向量，n > 3，alpha = 0.05，[1, w, z] 满秩"],
    requiredDiagnostics: ["anderson_rubin", "first_stage_f"],
    failureModes: ["工具完全与控制变量共线或含 NaN -> 抛出 EngineError"],
    preferredImpl: "killstata_econometrics_engine.research.ar_f_confidence_set",
    companions: ["fit_iv_2sls"],
    citation: "Anderson & Rubin (1949); Mikusheva (2010).",
    returnSummary: "dict（schema='killstata_ar_f_result'，confidenceSet.intervals 含精确上下界区间列表）",
    returnFields: ["schema (str)", "nobs (int)", "alpha (float)", "dfn (int)", "dfd (int)", "confidenceSet (dict)"],
  },
  {
    id: "sdk_read_table",
    fn: "read_table",
    label: "受控数据表读取（read_table）— Kausal 工作流 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "utils",
    tier: 1,
    validationStatus: "certified",
    signature: "read_table(source, *, sheet=None, header_rows=None, name_row=None, names_mode=None, footer_rows=None, text_columns=None, na_markers=NA_MARKERS, encoding=None, use_value_labels=None, cache=True, verbose=True, row_id_column=None, allow_alternate_sheet=False)",
    description: "按用户已确认的 .read.json 规格读取 Excel/CSV/DTA/SAV/Parquet，自动保留前导零文本列并写入 df.attrs['read_receipt']（含物理原始行数 raw_rows）；同工作簿读取其他工作表时传 allow_alternate_sheet=True。",
    example: "from killstata_econometrics_engine.research import read_table\ndf = read_table('../inputs/data.xlsx')",
    assumptions: ["Excel 文件须已由用户确认读取规格，显式参数不得与确认规格冲突（切表需 allow_alternate_sheet=True）"],
    requiredDiagnostics: [],
    failureModes: ["未确认 Excel 或参数与 .read.json 冲突 -> 抛出 READ_SPEC_REQUIRED / INVALID_ARGUMENT"],
    preferredImpl: "killstata_econometrics_engine.research.read_table",
    companions: ["SampleFlow", "checked_merge"],
    citation: "Kausal Controlled Table Reader.",
    returnSummary: "pandas.DataFrame（附 df.attrs['read_receipt'] 含 rows / raw_rows / cols / columns / labels）",
    returnFields: ["DataFrame", "attrs['read_receipt']['rows']", "attrs['read_receipt']['raw_rows']", "attrs['read_receipt']['columns']", "attrs['read_receipt']['labels']"],
  },
  {
    id: "sdk_checked_merge",
    fn: "checked_merge",
    label: "带唯一性与匹配审计的受控合并（checked_merge）— Kausal 工作流 API",
    family: "kausal_sdk",
    familyLabel: "Kausal 工作流与校验",
    category: "utils",
    tier: 1,
    validationStatus: "certified",
    signature: "checked_merge(left, right, on, *, relationship='one_to_one', how='inner', checks=None, flow=None, left_name='左表', right_name='右表', reason=None)",
    description: "按声明基数关系（one_to_one / many_to_one / one_to_many / many_to_many）先校验键唯一性再合并；传入 flow=flow 或 checks=checks 时自动记录匹配数、仅左/仅右与样本流转血缘。",
    example: "from killstata_econometrics_engine.research import checked_merge\ndf = checked_merge(left_df, right_df, on=['id', 'year'], relationship='many_to_one', how='left', flow=flow, right_name='宏观表')",
    assumptions: ["合并前核对键类型一致（如证券代码前导零），违反声明基数关系时不静默去重"],
    requiredDiagnostics: [],
    failureModes: ["声明 one_to_one/many_to_one 但键存在重复 -> 直接报错并给出重复样例"],
    preferredImpl: "killstata_econometrics_engine.research.checked_merge",
    companions: ["SampleFlow", "read_table"],
    citation: "Kausal Merge Integrity Protocol.",
    returnSummary: "pandas.DataFrame（合并结果表，同步写入 checks.merges 与可选 flow 血缘步骤）",
    returnFields: ["DataFrame", "checks.merges (list[dict])", "flow.steps[-1]['merge'] (dict)"],
  },
]

export const ZH_METHOD_SYNONYMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["双重机器学习", ["dml", "dml_panel"]],
  ["因果森林", ["causal_forest"]],
  ["因果冲击", ["causal_impact"]],
  ["合成双重差分", ["sdid"]],
  ["广义合成控制", ["gsynth"]],
  ["合成控制", ["synth", "sdid", "gsynth", "augsynth"]],
  ["空间杜宾", ["sdm", "spatial_panel"]],
  ["空间面板", ["spatial_panel", "sdm", "sar", "sem"]],
  ["空间滞后", ["sar", "spatial_panel"]],
  ["空间误差", ["sem", "spatial_panel"]],
  ["门槛回归", ["threshold", "panel_threshold"]],
  ["门槛", ["threshold", "panel_threshold"]],
  ["阈值", ["threshold", "panel_threshold"]],
  ["动态面板", ["xtabond", "xtabond2", "panel_gmm"]],
  ["熵权", ["entropy", "weight", "pca", "save_structured_result"]],
  ["综合评价", ["entropy", "pca", "dea", "save_structured_result"]],
  ["fama-macbeth", ["fama_macbeth"]],
  ["法玛", ["fama_macbeth"]],
  ["分位数", ["qreg", "mmqreg", "sqreg", "ivqreg", "quantile", "rif"]],
  ["面板计数", ["ppml", "ppmlhdfe", "fepois", "poisson", "fit_discrete_count"]],
  ["泊松", ["ppml", "ppmlhdfe", "fepois", "poisson", "fit_discrete_count"]],
  ["样本选择", ["heckman"]],
  ["熵平衡", ["ebalance"]],
  ["因果中介", ["mediate"]],
  ["交错", ["callaway_santanna", "sun_abraham", "fit_staggered_did", "gardner_did", "bacon_decomposition"]],
  ["事件研究", ["sun_abraham", "fit_staggered_did", "callaway_santanna", "aggte"]],
  ["工具变量", ["fit_iv_2sls", "ivreg", "ar_f_confidence_set", "bartik"]],
  ["弱工具", ["ar_f_confidence_set", "effective_f_test", "weakrobust", "fit_iv_2sls"]],
  ["断点回归", ["fit_rdd", "rdrobust", "rddensity"]],
  ["倾向得分", ["fit_psm_aipw", "psmatch2", "ebalance"]],
  ["野聚类", ["wild_cluster_bootstrap"]],
  ["自助法", ["wild_cluster_bootstrap", "bootstrap"]],
  ["样本流", ["sampleflow", "checked_merge", "read_table"]],
  ["合并", ["checked_merge", "sampleflow"]],
  ["保存结果", ["save_result", "save_structured_result"]],
  ["冒烟", ["smoke_check", "recovery_check", "crosscheck"]],
  ["模拟恢复", ["recovery_check", "smoke_check"]],
  ["对照验证", ["crosscheck", "dual_verify"]],
  ["培根分解", ["bacon_decomposition"]],
  ["巴蒂克", ["bartik"]],
  ["奥斯特", ["oster_bounds"]],
  ["面板回归", ["fit_fe", "fit_panel", "feols"]],
  ["固定效应", ["fit_fe", "fit_panel", "feols"]],
  ["随机效应", ["fit_panel"]],
  ["离散选择", ["fit_discrete_count", "logit", "probit", "ologit", "mlogit"]],
  ["生存分析", ["cox"]],
  ["分解", ["oaxaca", "bacon_decomposition", "rif"]],
]

const METHOD_ID_PREFIXES = [
  "killstata_econometrics_engine.research.",
  "killstata_econometrics_engine.",
  "killstata_",
  "kausal_",
  "statspai.",
  "statspai_",
  "sp.",
  "pyfixest.",
  "pf.",
  "sdk_",
]

const METHOD_ID_ALIASES: Record<string, string> = {
  did2s: "sdk_fit_staggered_did",
  ppml: "ppmlhdfe",
  sample_flow: "sdk_sample_flow",
}

export function normalizeMethodId(raw: string): string {
  let s = raw.trim().toLowerCase()
  let changed = true
  while (changed) {
    changed = false
    for (const prefix of METHOD_ID_PREFIXES) {
      if (s.startsWith(prefix) && s.length > prefix.length) {
        s = s.slice(prefix.length)
        changed = true
        break
      }
    }
  }
  return s
}

export function findMethodById(allMethods: readonly SearchableMethod[], rawId: string): SearchableMethod | undefined {
  const exact = rawId.trim()
  const lower = exact.toLowerCase()
  const direct =
    allMethods.find((m) => m.id === exact || m.id.toLowerCase() === lower) ??
    allMethods.find((m) => m.isSdk && m.fn.toLowerCase() === lower) ??
    allMethods.find((m) => m.fn.toLowerCase() === lower)
  if (direct) return direct

  const bare = normalizeMethodId(exact)
  const aliased = Object.hasOwn(METHOD_ID_ALIASES, bare) ? METHOD_ID_ALIASES[bare]! : bare
  return (
    allMethods.find((m) => m.id.toLowerCase() === aliased || m.id.toLowerCase() === `sdk_${aliased}`) ??
    allMethods.find((m) => m.isSdk && m.fn.toLowerCase() === aliased) ??
    allMethods.find((m) => m.fn.toLowerCase() === aliased || m.id.toLowerCase() === `statspai_${aliased}`)
  )
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    prev = curr
  }
  return prev[b.length]!
}

/** 未命中 methodId 时返回 Top-N 最接近候选方法（按词元重叠、前缀/子串命中与规范化编辑距离综合排序）。 */
export function suggestClosestMethods(
  allMethods: readonly SearchableMethod[],
  rawId: string,
  limit = 3,
): MethodSuggestion[] {
  const bare = normalizeMethodId(rawId)
  if (!bare) return []
  const qTokens = bare.split(/[._-]+/).filter(Boolean)
  const scored: Array<{ m: SearchableMethod; score: number }> = []
  for (const m of allMethods) {
    const fnLow = m.fn.toLowerCase()
    const idLow = m.id.toLowerCase()
    const mTokens = fnLow.split(/[._-]+/).filter(Boolean)
    let score = 0
    if (fnLow.startsWith(bare) || bare.startsWith(fnLow)) score += 6
    else if (fnLow.includes(bare) || bare.includes(fnLow) || idLow.includes(bare)) score += 4
    const overlap = qTokens.filter((qt) => mTokens.some((mt) => mt === qt || (qt.length >= 3 && mt.includes(qt)))).length
    score += overlap * 3
    const dist = editDistance(bare, fnLow)
    const maxLen = Math.max(bare.length, fnLow.length, 1)
    const sim = 1 - dist / maxLen
    if (sim >= 0.45) score += sim * 5
    if (m.isSdk || m.tier === 1) score += 0.25
    if (score >= 2.0) scored.push({ m, score })
  }
  return scored
    .sort((a, b) => b.score - a.score || a.m.fn.localeCompare(b.m.fn))
    .slice(0, limit)
    .map(({ m }) => ({ id: m.id, fn: m.fn, label: m.label }))
}
