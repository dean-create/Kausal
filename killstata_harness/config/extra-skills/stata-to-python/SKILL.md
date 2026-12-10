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

## 3. 离散选择、面板与时间序列安全路由（避开 `statspai==1.47.0` 已知缺陷）

| Stata 命令 | 首选 Kausal Python 实现 | 避坑与口径要点 |
|---|---|---|
| `clogit y x, group(id)` | `statsmodels.discrete.conditional_models.ConditionalLogit` | 避开 `sp.clogit`（1.47.0 仅保留恰有 1 个正结果的分组） |
| `ologit y x` / `nbreg y x` | `statsmodels` `OrderedModel` / `NegativeBinomial` | 避开 `sp.ologit`（两类拒收）与 `sp.nbreg`（协方差矩阵不完整） |
| `tobit y x, ll(0)` | `sdk_econometrics.fit_tobit` | 避开 `sp.tobit` 对数似然口径偏差 |
| `ivprobit` / `truncreg` | 先标准化连续变量 + 控制函数两步法 / `scipy.optimize` MLE | `sp.ivprobit` 量纲悬殊时 SE 有偏；`sp.truncreg` 易不收敛 |
| `xtreg, fe/re/fd` / `xtgls` / `xtscc` | `pyfixest.feols` 或 `linearmodels.PanelOLS` / `FirstDifferenceOLS` | 避开 `sp.panel_fgls`（忽略 `panels='correlated'`）与 `sp.panel` FD/Hausman 偏差；异方差/聚类下用 Mundlak 回归替代经典 Hausman |
| `xtgee, corr(unstructured)` | `statsmodels.genmod.generalized_estimating_equations.GEE` | 避开 `sp.gee` 非结构化相关矩阵偏差 |
| `arima` / `arch` / `qreg` | `statsmodels` `SARIMAX` / `QuantReg`；GARCH 多初值核验 | 优化类对比对数似然值防局部最优；分位数回归多重解时改比 check-loss 与拟合值 |

## 单例剔除与自由度核对清单

1. **样本量 `N` 与单例（singleton）**：核对 `fixef_rm="singleton"` 后的有效观测数，确认与 `reghdfe` 剔除的单例数一致。
2. **嵌套固定效应自由度**：聚类层级嵌套某组固定效应（如个体 FE 嵌套在个体聚类内）时，使用 `ssc=pf.ssc(k_fixef="nonnested")`，避免把嵌套 FE 重复计入自由度扣减。
3. **小样本修正口径**：在表注中显式注明 `CRV1`、`G_df="min"` 与 `k_fixef="nonnested"`；若与 `linearmodels.PanelOLS` 交叉核对，允许标准误因小样本修正存在极小差异，但点估计必须一致。
4. **重放确定性**：涉及自助法时固定随机种子或优先解析标准误，确保无网干净目录重放逐字节一致。
