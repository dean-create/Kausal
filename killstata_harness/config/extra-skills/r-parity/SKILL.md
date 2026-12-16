---
name: r-parity
description: "Python（pyfixest / statspai）与本机 R 跨栈对账规范：fixest / did / didimputation / rdrobust / grf / synthdid / lavaan 命令映射、自由度与小样本聚类口径核对及报错诊断纪律。"
---
# Python ↔ R 跨栈对账与执行规范

本技能用于**用户明确要求调用本机 R MCP（`r_*`）、运行既有 `.R` 脚本，或将 Python（`pyfixest`/`statspai`）与 R 结果进行跨栈交叉核对**的场景。默认正式估计与可复现交付仍优先使用 Python 与 `research_deliver`。

## 1. 现代因果与计量 R 包对照

| 方法 | R 包与调用 | Kausal Python 对照 | 对账要点 |
|---|---|---|---|
| 高维固定效应 OLS / IV / PPML | `fixest::feols(y ~ x + c1 \| id + year, df, cluster = ~id)` / `fepois(...)` | `pf.feols("y ~ x + c1 \| id + year", df, vcov={"CRV1": "id"}, fixef_rm="singleton")` / `pf.fepois(...)` | 核对 `fixef_rm` 单例剔除、`ssc` 小样本自由度校正与聚类数 `G` |
| 交错 DID（CS） | `did::att_gt(yname="y", tname="year", idname="id", gname="g", data=df, est_method="dr")` + `aggte(..., type="simple")` | `sp.callaway_santanna(df, y="y", g="g", t="year", i="id", bstrap=False)` + `sp.aggte(res, type="simple")` | 核对对照组口径（`nevertreated` vs `notyettreated`）、解析 SE 与 multiplier bootstrap 种子 |
| 交错 DID（BJS） | `didimputation::did_imputation(df, yname="y", gname="g", tname="year", idname="id", cluster_var="id")` | `sp.did_imputation(df, y="y", group="id", time="year", first_treat="g", cluster="id")` | 核对未处理组观测数、静态与事件期权重对齐 |
| 断点回归（RDD） | `rdrobust::rdrobust(y, x, c=0, p=1, kernel="triangular")` | `rdrobust.rdrobust(y, x, c=0, p=1, kernel="triangular")` 或 `sp.rdrobust(...)` | 核对主/偏差带宽 `h`/`b`、有效左右样本量与常规/稳健偏差校正 SE |
| 因果森林 / 异质性处理效应 | `grf::causal_forest(X, Y, W, num.trees=2000, seed=42)` + `average_treatment_effect(...)` | `sp.causal_forest(...)` 或 `econml` 对应接口 | 固定随机种子并比较 ATE/CATE 分布与置信区间（树算法实现差异允许抽样波动） |
| 合成双重差分 | `synthdid::synthdid_estimate(setup$Y, setup$N0, setup$T0)` + `vcov(..., method="placebo")` | `sp.sdid(...)`（或 `sp.synthdid_estimate(...)`） | 核对单位权重 $\omega$、时间权重 $\lambda$、优化容差与 placebo/bootstrap SE 口径 |
| 结构方程模型（SEM） | `lavaan::sem(model, data=df, estimator="MLR")` | 无内置等价实现（注意 `sp.sem` 为空间误差模型，非结构方程 SEM）；可经 `research_packages` 安装 `semopy` 或使用本机 R `lavaan::sem` | 核对估计器（ML/MLR/WLSMV）、缺失处理（listwise vs FIML）与潜变量尺度约束 |

## 2. 跨栈对账核查清单

1. **样本筛选与数据类型对齐**：先核对两边回归样本量 `N`、聚类数 `G` 与剔除的单例/分离观测数；排查因子水平编码、字符串缺失 `""` vs `NA`、日期类型与 `fixest` 自动剔除项后再比较系数。
2. **自由度与小样本聚类口径差异**：
   - `fixest::feols(..., cluster = ~id)` 默认采用 `ssc(adj=TRUE, fixef.K="nested", cluster.adj=TRUE, cluster.df="min")`；与 `pyfixest` 对账时须显式对齐 `ssc=pf.ssc(k_adj=True, k_fixef="nested"|"nonnested", G_adj=True, G_df="min")`。
   - 点估计（OLS/2SLS/FE/PPML）在同样本、同公式下应达到数值级一致（通常 `|Δβ| < 1e-6`）；随机抽样或数值优化类方法（`grf`/`synthdid`/bootstrap SE）须记录随机种子与迭代容差。
3. **差异如实披露**：若因小样本自由度、优化器容差或 bootstrap 抽样导致细微差异，须在对比表中并列给出 Python 与 R 各自的点估计、SE、`N`、`G` 与差异原因。

## 3. Opt-in 执行与报错诊断纪律

- **按需调用**：仅在用户明确要求运行 R 或进行 Python ↔ R 跨栈核对时调用 `r_*` 工具；普通探索研究默认留在 Python 引擎。
- **报错如实诊断**：若 R 返回缺包、语法/列名错误、不收敛或安全护栏拦截，必须依据工具返回的 `error.kind` 与 `suggestions` 向用户如实说明原因与处理建议，**严禁静默更换估计量、删改控制变量、缩小样本或绕过报错**。
- **数据只读与输出隔离**：严禁覆写、修改或删除 `inputs/` 及项目目录中的原始数据文件；R 生成的图表、日志与导出结果统一保存至 `outputs/r/` 目录。
