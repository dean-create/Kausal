---
name: stata-to-python
description: "Stata 到 Python 实证计量命令映射与口径对齐：reghdfe、ivreghdfe、csdid、did_imputation、eventstudyinteract、estout 与单例/自由度核对。"
---
> 开源参考适配自：`dylantmoore/stata-skill` 与 `JonasWeinert/EconAgentSkills`（已按 Kausal 19 包离线计量底座重写）。

# Stata 到 Python 实证计量映射

在将既有 `.do` 脚本迁移到 Kausal Python 引擎时，核心是**命令等价 + 样本/单例/自由度口径一致**，严禁只比点估计而忽略标准误小样本修正。

## 常用命令对照

| Stata 命令 | Kausal Python 等价实现 | 关键口径说明 |
|---|---|---|
| `reghdfe y x c1, absorb(entity year) vce(cluster entity)` | `pf.feols("y ~ x + c1 \| entity + year", df, vcov={"CRV1": "entity"}, ssc=pf.ssc(k_fixef="nonnested"), fixef_rm="singleton")` | 默认剔除单例固定效应；`k_fixef="nonnested"` 对齐 `reghdfe` 自由度 |
| `ivreghdfe y c1 (x = z1 z2), absorb(entity year) cluster(entity)` | `pf.feols("y ~ c1 + [x ~ z1 + z2] \| entity + year", df, vcov={"CRV1": "entity"}, ssc=pf.ssc(k_fixef="nonnested"))` | 同步汇报第一阶段 F 统计量 |
| `csdid y, ivar(entity) time(year) gvar(first)` | `sp.callaway_santanna(df, y="y", g="first", t="year", i="entity", bstrap=False)` + `sp.aggte(res, type="simple")` | `bstrap=False` 使用解析标准误，确保重放逐字节一致 |
| `did_imputation y entity year first` | `sp.did_imputation(df, y="y", group="entity", time="year", first_treat="first", cluster="entity")` | Borusyak–Jaravel–Spiess (2024) 插补估计量 |
| `eventstudyinteract y ..., absorb(entity year) cohort(first)` | `sp.sun_abraham(df, y="y", g="first", t="year", i="entity", cluster="entity")` | 含控制变量时优先用引擎 `sun_abraham_es` |
| `eststo` / `esttab` / `estout` | `save_result(m, "baseline.json", data=df, label="Baseline")` | 结构化保存结果与样本证据，供报告引擎渲染 |

## 1. `reghdfe` / `ivreghdfe` 与 `estout` 等价示例

```python
import pyfixest as pf
from killstata_econometrics_engine.research import save_result

ssc_stata = pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True, G_df="min")
m_fe = pf.feols(
    "y ~ x + c1 | entity + year",
    df,
    vcov={"CRV1": "entity"},
    ssc=ssc_stata,
    fixef_rm="singleton",
)
m_iv = pf.feols(
    "y ~ c1 + [x ~ z1 + z2] | entity + year",
    df,
    vcov={"CRV1": "entity"},
    ssc=ssc_stata,
    fixef_rm="singleton",
)
save_result(m_fe, "reghdfe_fe.json", data=df, label="reghdfe FE")
save_result(m_iv, "ivreghdfe_iv.json", data=df, label="ivreghdfe IV")
```

## 2. 交错 DID 命令等价示例（`csdid` / `did_imputation` / `eventstudyinteract`）

```python
import statspai as sp
from killstata_econometrics_engine.research import save_result

cs = sp.callaway_santanna(df, y="y", g="first", t="year", i="entity", bstrap=False)
cs_att = sp.aggte(cs, type="simple")
bjs = sp.did_imputation(df, y="y", group="entity", time="year", first_treat="first", cluster="entity")
sa = sp.sun_abraham(df, y="y", g="first", t="year", i="entity", cluster="entity")
save_result(cs_att, "csdid_att.json", data=df, label="CS-DID ATT")
save_result(bjs, "bjs_imputation.json", data=df, label="BJS Imputation")
save_result(sa, "sa_event.json", data=df, label="Sun-Abraham")
```

## 3. 离散选择、面板与时间序列安全路由（按 `statspai==1.65.1` 校准）

| Stata 命令 | 首选 Kausal Python 实现 | 避坑与口径要点 |
|---|---|---|
| `clogit` / `ologit` / `nbreg` | `statsmodels` 或 `statspai>=1.65.1`（按需交叉核对） | `1.48–1.65.1` 已修复 `sp.clogit`/`sp.ologit`/`sp.nbreg`、`irr=True`/`rrr=True` 比率检验与 CI、`sp.rdrobust(vce="nn", c!=0)` 结值带宽偏差、加权 `sp.ivreg` 弱工具统计量、`regress(collinear='stata')` 与中文公式列名、两步法 `heckman` 样本/SE、`synth` 嵌套 V 搜索、`gee(time=)` 时间对齐、`arima` 多初值与 `logit`/`probit`/`count` 完全分离、行序/索引不变性、聚类 `ddd`/`lp_did` `t(G-1)` 与 `fepois`/`feglm` 正态区间；新增 `sp.sensitivity_rr` HonestDiD、`sp.callaway_santanna(method="dripw"\|"drimp")` 兼容 Stata `csdid` 别名（勿与 `estimator=` 同传），`sp.oaxaca(vce="analytic", means="stochastic")` 对齐 Stata 默认 SE，`sp.probit`/`cloglog(information="expected")` 对齐 R |
| `xtprobit y L.y x, re` | `sp.panel_probit`（`1.51.1` 已修复动态 RE 与 CRE 均值） | 动态随机效应 probit 仍建议核验收敛日志并在需要时与 Stata `xtprobit, re` 交叉复核 |
| `margins` / `predict`（`oprobit` / `melogit`） | `sp.comparisons` / `sp.avg_comparisons` / `sp.predictions`（`1.51.1` 已对齐步长与响应概率） | 有序/混合模型边际效应与预测口径已随 `1.51.1` 校准至 Stata `margins` / `predict, mu` |
| `xtreg, fe/re/fd` / `xtgls` / `xtscc` | `pyfixest.feols` 或 `linearmodels.PanelOLS` / `FirstDifferenceOLS` | 高维 FE 与多维聚类首选 `pyfixest`/`linearmodels`；异方差/聚类下用 Mundlak 回归替代经典 Hausman |
| `xtgee, corr(unstructured)` | `sp.gee(..., corstr="unstructured", time=..., gaps=...)` 或 `statsmodels` GEE | 非平衡面板使用 `sp.gee` 须显式传 `time=` 按期对齐（缺 `time=` 会按行位置对齐产生偏差）；跨栈复核可对照 `statsmodels.genmod.generalized_estimating_equations.GEE` |
| `arima` / `arch` / `qreg` / `arfima` | `statsmodels` `SARIMAX` / `QuantReg`；`sp.arima(n_starts=...)` 多初值 | 优化类对比对数似然值防局部最优；`arfima` 建议先缩放序列；分位数回归多重解时改比 check-loss 与拟合值 |
| `winsor2 x, cuts(1 99)` | `sdk_features.winsorize` 或 `sp.winsor(..., method="stata")` | `1.51.0` 已正式移除 `method="r"`（传入会抛 `MethodIncompatibility`），请用默认 `method="stata"` 或 `"sas"` |
| `sdid y unit year treat` | `sp.sdid(...)`（区分 `treat=` 与 block 接口权重格式） | `treat=<0/1列>` 交错接口的 `unit_weights`/`time_weights` 为按采纳队列分列的 DataFrame（无 `'weight'` 列）；`treated_unit=/treatment_time=` block 接口（`1.51.1+` 含 `noinference`/协变量）则为 `['unit', 'weight']` 与 `Series`（勿用 `.iloc[:, 0]`）；传 `covariates=` 须显式给 `covariate_method='projected'\|'optimized'` |

## 单例剔除与自由度核对清单

1. **样本量 `N` 与单例（singleton）**：核对 `fixef_rm="singleton"` 后的有效观测数，确认与 `reghdfe` 剔除的单例数一致。
2. **嵌套固定效应自由度**：聚类层级嵌套某组固定效应（如个体 FE 嵌套在个体聚类内）时，使用 `ssc=pf.ssc(k_fixef="nonnested")`，避免把嵌套 FE 重复计入自由度扣减。
3. **小样本修正口径**：在表注中显式注明 `CRV1`、`G_df="min"` 与 `k_fixef="nonnested"`；若与 `linearmodels.PanelOLS` 交叉核对，允许标准误因小样本修正存在极小差异，但点估计必须一致。
4. **重放确定性**：涉及自助法时固定随机种子或优先解析标准误，确保无网干净目录重放逐字节一致。
