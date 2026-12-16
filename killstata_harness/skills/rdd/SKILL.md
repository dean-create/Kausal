---
name: rdd
description: 断点回归 Sharp RDD 与 Fuzzy RDD：运行变量、断点、MSE 带宽、三角核、带宽敏感性、操纵密度检验。存在明确分配阈值时使用。
---
# 断点回归

```python
import json
import statspai as sp
from rdrobust import rdrobust
from killstata_econometrics_engine.research import save_result
r = rdrobust(y=df.y_rd, x=df.running, c=0)
# 模糊断点：rdrobust(y=df.y_rd, x=df.running, c=0, fuzzy=treat_actual, cluster=cluster_col)
save_result(r, "rdd_main.json", data=df, label="RDD 主规格")
h = float(r.bws.loc["h", "left"])
b = float(r.bws.loc["b", "left"])
dens = sp.rddensity(df, x="running", c=0)
dens_p = float(dens.pvalue)
bw_sens = {f"{m:.2f}h": float(rdrobust(y=df.y_rd, x=df.running, c=0, h=h * m, b=b * m).coef.loc["Conventional"].iloc[0]) for m in (0.75, 1.0, 1.25)}
out = {
    "nobs": int(len(df.dropna(subset=["y_rd", "running"]))),
    "estimates": {
        "conventional_rd": {"value": float(r.coef.loc["Conventional"].iloc[0]), "se": float(r.se.loc["Conventional"].iloc[0])},
        "robust_rd": {"value": float(r.coef.loc["Robust"].iloc[0]), "se": float(r.se.loc["Robust"].iloc[0])},
    },
    "diagnostics": {
        "bandwidth_sensitivity": {"h": h, "estimates": bw_sens},
        "density_test": {"p": dens_p, "method": "cjm_rddensity"},
    },
}
open("rdd_results.json", "w", encoding="utf-8").write(json.dumps(out, ensure_ascii=False, indent=2))
open("density_test.json", "w", encoding="utf-8").write(json.dumps({"p": dens_p, "method": "cjm_rddensity"}, ensure_ascii=False, indent=2))
open("bandwidth_sensitivity.json", "w", encoding="utf-8").write(json.dumps({"h": h, "estimates": bw_sens}, ensure_ascii=False, indent=2))
```
断点、运行变量和精确/模糊设计由制度规则确定，不从数据里搜索。不要用全样本全局线性 OLS 替代局部多项式断点回归。Fuzzy RDD 须同时报告第一阶段跳变（`rdrobust(y=treat, x=running, c=cutoff, cluster=...)`）与模糊局部平均处理效应（Conventional 与 Robust）。

必须检查并报告：运行变量密度（操纵）、协变量在断点处连续、带宽敏感性、绘图。结论只适用于断点附近的局部效应。

## 方法卡（交付时的 method.kind：rdd）
- **适用条件**：处理由一个连续的“运行变量”是否越过断点决定。先分清是尖锐断点还是模糊断点。
- **识别假设**：断点两侧的个体可比（运行变量不能被精确操纵），潜在结果在断点处连续。
- **必做诊断**：`density_test`（运行变量在断点处的密度/操纵检验）、`bandwidth_sensitivity`（换带宽结论是否稳健，存成文件）。建议：`placebo_cutoff`、`covariate_continuity`。
- **推荐库与函数**：`rdrobust.rdrobust(y, x, c=断点)` / 引擎高层 SDK `fit_rdd(df, y, running, cutoff=断点)`（默认 MSE 最优带宽、三角核、稳健偏差校正，模糊断点传 `fuzzy=`，聚类传 `cluster=`；带宽敏感性缩放时须同步按同倍率缩放偏差带宽 `b`）；引擎的 `rdd_sharp` / `rdd_fuzzy`；**密度操纵检验**：内置 `statspai` 已原生提供 CJM (2020) 局部多项式密度连续性检验 `sp.rddensity(df, x="running", c=断点)`（不依赖外部 `rddensity` 包），可直接输出稳健偏差校正操纵检验 p 值。
- **参考结果（rdrobust_senate 数据，vote 对 margin，断点 0）**：传统估计 7.4141（发表值 7.414131），MSE 最优带宽 h=17.7544，断点两侧有效样本 360 与 323。引擎 `rdd_sharp` 与发表值和独立局部线性 WLS 实现一致（`test_benchmark_oracles.py::test_rdd_matches_published_and_independent_local_linear_estimate`）。
- **出处**：Cattaneo–Titiunik 2022（Annual Review of Economics，arXiv 2108.09400）。
