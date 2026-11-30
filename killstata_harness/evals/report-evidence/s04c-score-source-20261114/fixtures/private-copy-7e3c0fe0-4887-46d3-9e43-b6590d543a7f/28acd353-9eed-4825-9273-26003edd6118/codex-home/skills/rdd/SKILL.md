---
name: rdd
description: 断点回归：运行变量、断点、带宽、操纵检验、连续性检验。存在明确分配阈值时使用。
---
# 断点回归

```python
from rdrobust import rdrobust, rdbwselect
print(rdrobust(y=df.y, x=df.running, c=0))
```
断点、运行变量和精确/模糊设计由制度规则确定，不从数据里搜索。

必须检查并报告：运行变量密度（操纵）、协变量在断点处连续、带宽敏感性、绘图。结论只适用于断点附近的局部效应。

## 方法卡（交付时的 method.kind：rdd）
- **适用条件**：处理由一个连续的“运行变量”是否越过断点决定。先分清是尖锐断点还是模糊断点。
- **识别假设**：断点两侧的个体可比（运行变量不能被精确操纵），潜在结果在断点处连续。
- **必做诊断**：`density_test`（运行变量在断点处的密度/操纵检验）、`bandwidth_sensitivity`（换带宽结论是否稳健，存成文件）。建议：`placebo_cutoff`、`covariate_continuity`。
- **推荐库与函数**：`rdrobust.rdrobust(y, x, c=断点)`（默认 MSE 最优带宽、三角核、稳健偏差校正）；引擎的 `rdd_sharp`。**`rddensity` 没装**：密度检验当前没有现成实现，可用断点附近的计数做二项检验，必须声明是自己的实现并附验证文件。
- **参考结果（rdrobust_senate 数据，vote 对 margin，断点 0）**：传统估计 7.4141（发表值 7.414131），MSE 最优带宽 h=17.7544，断点两侧有效样本 360 与 323。引擎 `rdd_sharp` 与发表值和独立局部线性 WLS 实现一致（`test_benchmark_oracles.py::test_rdd_matches_published_and_independent_local_linear_estimate`）。
- **出处**：Cattaneo–Titiunik 2022（Annual Review of Economics，arXiv 2108.09400）。
