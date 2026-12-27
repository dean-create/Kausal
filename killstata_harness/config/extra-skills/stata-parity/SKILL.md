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

## 2. Stata 18 ↔ Python 五类数值差异归因框架

当跨栈对账出现差异时，**严禁简单归咎为“算错了”**，须按以下 5 类顺序逐一排查与定性：

| 差异类别 | 典型表现 | 正确对账与处置方法 |
|---|---|---|
| **① 默认统计口径差** | 点估计几乎一致，但 SE、p 值或 `N` 存在系统性微差 | 核对 HC0 vs HC1、`small` 小样本自由度（`k_fixef="nonnested"` / `dfk`）、单/双侧 p 值加倍、频率权重（`fweight`）有效 `N` 计法、核带宽边界与平稳性约束 |
| **② 数值优化局部最优** | `synth`、`arima`、`garch`、`interactive_fe`、有限混合模型系数略异 | 两端改用多组初值与更严收敛容差，并**同时对比目标函数值 / 对数似然值**（谁的对数似然更高，谁更接近全局最优） |
| **③ 解不唯一或数值病态** | 分位数回归（`qreg` 多重解）、合成控制权重、近似共线、完全分离（`logit`/`ppml`） | 改比可识别量（目标函数值 / check-loss / 拟合值 / 处理前 RMSPE），而非逐项硬比权重向量 |
| **④ 蒙特卡洛抽样波动** | 置换检验、`wild_cluster_bootstrap`、自助法置信区间 | 固定随机种子并提高重复次数（≥999）；两端之差在 `3 × 蒙特卡洛标准误` 内判定一致 |
| **⑤ 第三方库已知实现缺陷** | `statspai==1.62.0` 中仍在跟踪的缺陷：`gee` 非结构化相关、非平衡面板多期 DID switcher 计数（`did_multiplegt*` / `callaway_santanna(weights_period='base')`）及 `arima`/`factor` 局部最优（`1.51–1.62.0` 已修复 `irr=True`/`rrr=True` 比率检验与 CI、`aggte` 保留 `pretrend_test`、`cic` 平衡面板精确秩次、`garch` 正方差极大值、加权 `ivreg` 弱工具检验、`sp.rdrobust(vce="nn", c!=0)` 结值带宽对齐 R 至 `2e-9`、行序/索引/静默 `NaN` 不变性、聚类 `ddd`/`lp_did` `t(G-1)` 自由度、`fepois`/`feglm` 正态区间与 `log` 链接、`rdplot(cluster=)` 缺失簇剔除、`synth` SVD QR 回退及 `panel_probit`/`comparisons`/`predictions`；新增 `sp.sensitivity_rr` HonestDiD、`callaway_santanna(method="dripw"\|"drimp"\|"reg"\|"stdipw"\|"ipw")` 与 `CausalResult.att`、`continuous_did`/`qdid`、`oaxaca(vce='analytic', means='stochastic')` 对齐 Stata 默认 SE 与 `probit`/`cloglog`/`betareg(information='expected')` 对齐 R；`sp.winsor(method="r")` 已移除，`sp.feols`/`fepois` 冲突 `vcov=`+`cluster=` 与 `callaway_santanna` 冲突 `method=`+`estimator=` 将直接抛错，`sp.sdid` 须区分 `treated_unit=` block 接口 `['unit','weight']` 与 `treat=` 按队列分列 DataFrame） | 遵循 `research_inspect(action="methods")` 返回的 `caveats` 提醒，优先切换至 `pyfixest` / `linearmodels` / `statsmodels` / Kausal 自研 SDK，并在对账表中如实标注 |

## 3. 跨栈对账核查清单

1. **样本筛选与缺失值对齐**：先对比两边最终回归样本量 `N`、聚类数 `G` 与被剔除单例/分离观测数；若 `N` 不一致，先排查字符串缺失、类型转换、日期/面板键编码、`fweight` 计数口径与 `reghdfe`/`ppmlhdfe` 自动剔除项，再比系数。
2. **点估计与标准误容差区分**：
   - 点估计（OLS/2SLS/FE/PPML）：在同样本、同公式下应达到数值级一致（通常 `|Δβ| < 1e-6`，`.dta` 浮点存储精度约 `1e-4`）。
   - 标准误：重点核查小样本校正口径差异——`reghdfe` 默认 `k_fixef="nonnested"` + `G/(G-1)`；`xtreg, fe vce(cluster id)` 默认带 `dfk`；`pyfixest` 需显式传 `ssc=pf.ssc(k_adj=True, k_fixef="nonnested", G_adj=True, G_df="min")` 与之对齐。
3. **跨栈差异如实披露**：若因算法收敛容差、迭代初始值或小样本自由度定义造成细微差异，须在对比表中并列给出 Python 与 Stata 各自的点估计、SE、`N`、`G` 与目标函数/对数似然值，并明确写出差异来源。

## 4. Opt-in 执行与报错诊断纪律

- **按需调用**：仅当用户明确要求运行 Stata 或跨栈核对时调用 `stata_*` 工具；不因普通探索任务擅自切到 Stata。
- **报错如实诊断**：当 Stata 返回错误（如缺少外部 ado 包 `r(199)`、语法/变量不存在 `r(111)`、不收敛或内存限制）时，必须依据工具返回的 `error.kind` 与 `suggestions` 向用户如实说明原因与可行方案，**严禁静默替换估计量、删改控制变量或改变样本范围以绕过报错**。
- **数据只读与输出隔离**：严禁覆写、修改或删除 `inputs/` 及项目目录中的原始数据文件；Stata 导出的图表、日志、临时 `.dta` 与回归表统一保存至 `outputs/stata/` 目录。
