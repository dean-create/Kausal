---
name: did
description: 双重差分与事件研究：处理时点、对照组、交错处理、平行趋势诊断。分析政策效应时使用。
---
# 双重差分

先固定设计：目标估计量、处理组、政策时点、对照来源（从未处理/尚未处理）、事件窗口、参考期。这些来自研究设计或用户确认，不从列名猜。

```python
import pyfixest as pf
# 共同处理时点
m = pf.feols("y ~ treat:post | entity + year", df, vcov={"CRV1": "entity"})
# 事件研究（参考期 -1）
es = pf.feols("y ~ i(rel_time, ref=-1) | entity + year", df, vcov={"CRV1": "entity"})
es.iplot()
```
- 交错处理且效应可能异质：不要只用普通 TWFE。`gname` 是首次处理年份（从未处理记 0）：
```python
import pyfixest as pf
fit = pf.event_study(df, yname="y", idname="entity", tname="year", gname="first", estimator="did2s", cluster="entity")
```
- 引擎方法 `did2s`、`did_static` 的参数说明：
```python
from killstata_econometrics_engine.research import describe_method
print(describe_method("did2s")["description"])
```

必须检查：处理是否从 1 回到 0、左删失、各事件期的处理与对照支持；控制项不能是处理后变量；聚类层级匹配处理分配。

未拒绝处理前系数不证明平行趋势。结论要写明实际估计对象和未验证假设。

## 方法卡（交付时的 method.kind：did / staggered_did / event_study）
- **适用条件**：有处理组与对照组、处理前后的观测。**交错处理**（不同单位在不同时点受处理）不能直接用双向固定效应的单一系数。
- **识别假设**：没有处理时，处理组与对照组的结果会平行变化（平行趋势）；处理前没有预期效应。交错处理下还要求清楚的对照来源（从未处理或尚未处理）。
- **必做诊断**（交付时在 `method.diagnostics` 里按名字指向文件）：`pretrend`（事件研究的处理前系数或平行趋势检验，存成文件）；交错处理还要 `heterogeneity_robust_estimator`（说明用了哪种对异质性稳健的估计量）。建议：`bacon_decomposition`、`placebo`。
- **推荐库与函数**：已装 pyfixest（事件研究、`did2s`）和引擎的 `did2s`。**没装**：csdid、differences（见 docs/methods-libraries.md）。没有现成库时要手写估计量，必须声明并附验证文件。
- **参考结果**：引擎的 `did2s` 在 mpdta 数据上与独立的 Gardner 两阶段 GMM 实现一致（`engine/tests/test_benchmark_oracles.py::test_did2s_matches_independent_gardner_gmm_oracle`）。
- **出处**：Goodman-Bacon 2021（J. Econometrics 225(2)）：双向固定效应是所有 2×2 比较的加权平均，含“已处理单位当对照”的负权重比较；Callaway–Sant'Anna 2021（同刊）：只用干净的 2×2 比较，估计 ATT(g,t) 再汇总。
