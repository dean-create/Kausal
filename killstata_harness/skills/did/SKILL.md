---
name: did
description: 双重差分与事件研究：处理时点、对照组、交错处理 DID2S、Sun-Abraham 饱和事件研究、平行趋势诊断。分析政策效应时使用。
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
- **交错处理（Gardner 2022 两阶段 DID2S）**：不要只用普通静态 TWFE。`pf.did2s` 的整体 ATT 与动态事件研究都必须传入**完整面板**（严禁过滤掉未处理样本或只留个别期，否则样本量/聚类数失真且单例固定效应被删会触发底层异常）；从未处理组若相对期为 `NaN`/`inf`，先统一重编码为参考期 `-1`（`np.where(np.isfinite(...), ..., -1).astype(int)`）。**时变控制变量必须放进 `first_stage`**（如 `first_stage="~ c1 + c2 | entity + year"`；无控制变量时写 `"~ 0 | entity + year"`，不加截距 `1`），**严禁把控制变量放进 `second_stage`**（Gardner 2022 两阶段法要求在未处理样本上用 `first_stage` 残差化吸收固定效应与时变协变量，`second_stage` 仅放处理或事件期项）；结果对象可直接用 `save_result` 保存，无需手写稀疏矩阵或蒙特卡洛模拟验证：
```python
import numpy as np
import pyfixest as pf
from killstata_econometrics_engine.research import save_result
d2 = df.assign(
    treated=(df["treat"] * df["post"]).astype(int),
    rel_clean=np.where(np.isfinite(df["rel_time"]), df["rel_time"], -1).astype(int),
)
# 无控制时 first_stage="~ 0 | entity + year"；含时变控制时放入 first_stage，严禁放入 second_stage
m_att = pf.did2s(d2, yname="y", first_stage="~ c1 + c2 | entity + year", second_stage="~ i(treated)", treatment="treated", cluster="entity")
m_dyn = pf.did2s(d2, yname="y", first_stage="~ c1 + c2 | entity + year", second_stage="~ i(rel_clean, ref=-1)", treatment="treated", cluster="entity")
save_result(m_att, "did2s_att.json", data=d2, label="DID2S ATT")
save_result(m_dyn, "did2s_event.json", data=d2, label="DID2S Event Study")
```
- **Sun–Abraham 饱和事件研究与事前联合 Wald F 检验**：`pyfixest 0.60.0` 内置的 `SaturatedEventStudy` 会静默忽略 `xfml` 控制变量，因此**含控制变量的 Sun–Abraham 必须使用引擎核验函数 `sun_abraham_es`**（显式队列×相对期饱和虚拟交互项 + 控制变量同方程估计并按队列样本份额与完整聚类协方差阵聚合）；事前各期联合平行趋势检验**必须使用 `cluster_wald_f`**（同时返回精确 `F(q, G-1)` 与 `chi2(q)`，严禁将 $\chi^2$ 错标为 `F`）。脚本中**严禁使用全局 `warnings.filterwarnings("ignore")`**，避免吞掉共线剔除、单例固定效应或数值奇异警告：
```python
import pyfixest as pf
from killstata_econometrics_engine.research import cluster_wald_f, sun_abraham_es
sa = sun_abraham_es(df, yname="y", idname="entity", tname="year", gname="first", controls=["c1", "c2"], cluster="entity", ref_period=-1, csv_path="sa_event_study.csv")
print(sa["att"]["estimate"], sa["pretrend_wald"]["f_stat"], sa["pretrend_wald"]["p_f"])
# 对任意 pf.feols 事件研究模型做事前联合 Wald F 检验（避免把 chi2 标成 F）
es = pf.feols("y ~ i(rel_time, ref=-1) + c1 | entity + year", df, vcov={"CRV1": "entity"})
pre_terms = [name for name in es.coef().index if "rel_time" in name and "-" in name]
wald = cluster_wald_f(es, pre_terms)
print(wald["f_stat"], wald["df_num"], wald["df_denom"], wald["p_f"], wald["chi2_stat"])
```
- 引擎方法 `did2s`、`did_static`、`did_event_study_saturated` 的参数说明与调用：
```python
from killstata_econometrics_engine.research import describe_method
print(describe_method("did2s")["description"])
```

必须检查：处理是否从 1 回到 0、左删失、各事件期的处理与对照支持；控制项不能是处理后变量（若用户要求把处理后中介/结果衍生列放进控制项，先用 `request_user_input` 提示坏控制偏误并请确认）；聚类层级匹配处理分配。若同时做静态 TWFE 对照，请先保存主估计量（如 `did2s_att.json`）再单独保存对照文件（如 `twfe_comparison.json`），不要用对照文件覆盖主结果。

未拒绝处理前系数不证明平行趋势。结论要写明实际估计对象和未验证假设。

## 方法卡（交付时的 method.kind：did / staggered_did / event_study）
- **适用条件**：有处理组与对照组、处理前后的观测。**交错处理**（不同单位在不同时点受处理）不能直接用双向固定效应的单一系数。
- **识别假设**：没有处理时，处理组与对照组的结果会平行变化（平行趋势）；处理前没有预期效应。交错处理下还要求清楚的对照来源（从未处理或尚未处理）。
- **必做诊断**（交付时在 `method.diagnostics` 里按名字指向文件）：`pretrend`（事件研究的处理前系数或平行趋势联合 Wald 检验，存成文件）；交错处理还要 `heterogeneity_robust_estimator`（说明用了哪种对异质性稳健的估计量）。建议：`bacon_decomposition`、`placebo`。
- **推荐库与函数**：已装 pyfixest（`pf.did2s`、`pf.event_study`）和引擎的 `did2s`、`sun_abraham_es`、`cluster_wald_f`。**没装**：csdid、differences（见 docs/methods-libraries.md）。若需 Callaway–Sant'Anna `ATT(g,t)`，可用干净 2×2 分组-时间差分按从未处理组显式聚合实现并声明。
- **参考结果**：引擎的 `did2s` 在 mpdta 数据上与独立的 Gardner 两阶段 GMM 实现一致（`engine/tests/test_benchmark_oracles.py::test_did2s_matches_independent_gardner_gmm_oracle`）。
- **出处**：Goodman-Bacon 2021（J. Econometrics 225(2)）：双向固定效应是所有 2×2 比较的加权平均，含“已处理单位当对照”的负权重比较；Callaway–Sant'Anna 2021（同刊）：只用干净的 2×2 比较，估计 ATT(g,t) 再汇总。
