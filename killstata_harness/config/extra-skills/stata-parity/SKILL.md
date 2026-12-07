---
name: stata-parity
description: "Python（pyfixest / statspai）与本机 Stata 跨栈对账规范：现代因果命令映射、自由度/小样本聚类校正（ssc / dfk）差异核对与报错诊断纪律。"
---
# Python ↔ Stata 跨栈对账与执行规范

本技能用于**用户明确要求调用本机 Stata MCP（`stata_*`）、运行既有 `.do` 脚本，或将 Python（`pyfixest`/`statspai`）与 Stata 结果进行跨栈交叉核对**的场景。默认正式估计与可复现交付仍优先使用 Python 与 `research_deliver`。

## 1. 现代因果与面板命令对照

| 方法 | Stata 命令 | Kausal Python 对照 | 对账要点 |
|---|---|---|---|
| 高维固定效应 OLS | `reghdfe y x c1, absorb(id year) vce(cluster id)` | `pf.feols("y ~ x + c1 \| id + year", df, vcov={"CRV1": "id"}, ssc=pf.ssc(k_fixef="nonnested"), fixef_rm="singleton")` | 核对剔除的单例数、聚类数 `G` 与自由度 `df_r` |
| 高维 FE 工具变量 | `ivreghdfe y c1 (x = z1 z2), absorb(id year) cluster(id)` | `pf.feols("y ~ c1 + [x ~ z1 + z2] \| id + year", df, vcov={"CRV1": "id"}, ssc=pf.ssc(k_fixef="nonnested"), fixef_rm="singleton")` | 同步比对第一阶段 F（KP rk Wald F）与第二阶段系数 |
| 交错 DID（CS） | `csdid y, ivar(id) time(year) gvar(g) method(dripw)` | `sp.callaway_santanna(df, y="y", g="g", t="year", i="id", bstrap=False)` + `sp.aggte(res, type="simple")` | 核对对照组口径（never-treated vs not-yet-treated）与解析/自助标准误 |
| 交错 DID（BJS） | `did_imputation y id year g, cluster(id)` | `sp.did_imputation(df, y="y", group="id", time="year", first_treat="g", cluster="id")` | 核对未处理观测数与静态/动态事件期权重 |
| 断点回归 | `rdrobust y x, c(0) p(1) kernel(triangular)` | `rdrobust.rdrobust(y, x, c=0, p=1, kernel="triangular")` | 核对带宽 `h`/`b`、有效左右样本量与常规/稳健偏差校正 SE |
| 高维 FE 泊松 | `ppmlhdfe y x c1, absorb(id year) vce(cluster id)` | `pf.fepois("y ~ x + c1 \| id + year", df, vcov={"CRV1": "id"}, fixef_rm="singleton")` | 核对分离观测（separated observations）剔除后样本量 `N` |

## 2. 跨栈对账核查清单

1. **样本筛选与缺失值对齐**：先对比两边最终回归样本量 `N`、聚类数 `G` 与被剔除单例数；若 `N` 不一致，先排查字符串缺失、类型转换、日期/面板键编码与 `reghdfe`/`ppmlhdfe` 自动剔除项，再比系数。
2. **点估计与标准误容差区分**：
   - 点估计（OLS/2SLS/FE/PPML）：在同样本、同公式下应达到数值级一致（通常 `|Δβ| < 1e-6`）。
   - 标准误：重点核查小样本校正口径差异——`reghdfe` 默认 `k_fixef="nonnested"` + `G/(G-1)`；`xtreg, fe vce(cluster id)` 默认带 `dfk`；`pyfixest` 需显式传 `ssc=pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True, G_df="min")` 与之对齐。
3. **跨栈差异如实披露**：若因算法收敛容差、迭代初始值或小样本自由度定义造成细微差异，须在对比表中并列给出 Python 与 Stata 各自的点估计、SE、`N` 与 `G`，并明确写出差异来源。

## 3. Opt-in 执行与报错诊断纪律

- **按需调用**：仅当用户明确要求运行 Stata 或跨栈核对时调用 `stata_*` 工具；不因普通探索任务擅自切到 Stata。
- **报错如实诊断**：当 Stata 返回错误（如缺少外部 ado 包 `r(199)`、语法/变量不存在 `r(111)`、不收敛或内存限制）时，必须依据工具返回的 `error.kind` 与 `suggestions` 向用户如实说明原因与可行方案，**严禁静默替换估计量、删改控制变量或改变样本范围以绕过报错**。
- **数据只读与输出隔离**：严禁覆写、修改或删除 `inputs/` 及项目目录中的原始数据文件；Stata 导出的图表、日志、临时 `.dta` 与回归表统一保存至 `outputs/stata/` 目录。
