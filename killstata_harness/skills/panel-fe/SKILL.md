---
name: panel-fe
description: 面板固定效应与高维固定效应回归：双向固定效应 TWFE、随机效应 RE、Hausman 检验、聚类标准误、回归表。做面板基准回归或稳健性时使用。
---
# 面板固定效应

```python
import pyfixest as pf
m = pf.feols("y ~ x + c1 + c2 | entity + year", df, vcov={"CRV1": "entity"})
print(m.tidy()); pf.etable([m])
```
- 多规格：逐个调用，保持同一样本，或显式报告样本差异。
- 交叉核对与随机效应 / Hausman 检验（独立实现，系数应一致，标准误可能因小样本修正略有不同）：
```python
import json
import numpy as np
from linearmodels.panel import PanelOLS, RandomEffects
d = df.set_index(["entity", "year"])
fe = PanelOLS(d["y"], d[["x", "c1", "c2"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True)
re = RandomEffects(d["y"], d[["x", "c1", "c2"]].assign(const=1.0)).fit()
b_diff = fe.params[["x", "c1", "c2"]] - re.params[["x", "c1", "c2"]]
v_diff = fe.cov.loc[["x", "c1", "c2"], ["x", "c1", "c2"]] - re.cov.loc[["x", "c1", "c2"], ["x", "c1", "c2"]]
hausman = float(b_diff.T @ np.linalg.pinv(v_diff.to_numpy()) @ b_diff)
open("diagnostics.json", "w", encoding="utf-8").write(json.dumps({"diagnostics": {"hausman_stat": hausman}}, indent=2))
```

必须检查：
- 实体×时期唯一；核心变量有组内变异；**若用户指定的核心解释变量不随时间变化、会被个体固定效应完全共线吸收，必须立即停下说明并请用户决定替代方案，严禁静默删除固定效应或替换变量**。
- 聚类层级来自处理分配或误差结构，并报告聚类数。
- 记录实际 N（库可能删除缺失或单例）。
- 不同库的小样本修正不同，标准误会有差异；写明使用的库与口径，不要手写。

不把系数说成因果效应，除非设计支持。

## 方法卡（交付时的 method.kind：ols / panel_fe）
- **适用条件**：核心解释变量在个体内或时间上有变化；要控制不随时间变的个体差异或共同的时间冲击时用固定效应。
- **识别假设**：在控制了固定效应和协变量之后，解释变量与误差项不相关（严格外生）。通常只能说“条件相关”，不能直接当因果。
- **必做诊断**：无强制项。建议在交付里说明：`cluster_level_matches_assignment`（聚类层级与处理分配层级一致）、`wild_cluster_bootstrap_if_few_clusters`（聚类数约 5–30 时用野聚类自助法）。
- **推荐库与函数**：`pyfixest.feols("y ~ x | 个体 + 年份", data, vcov={"CRV1": "个体"})`；`linearmodels.panel.PanelOLS` / `RandomEffects`。**野聚类自助法当前环境不可用**：pyfixest 的 `wildboottest()` 需要未安装的 `wildboottest` 包（调用会报错）。聚类数很少时先告诉用户，不要声称做了自助法。
- **参考结果**：没有标准数据集上的发表值；pyfixest 与 linearmodels 在同一合成数据上系数一致，见 `engine/tests/test_harness_baseline.py`。
- **出处**：Cameron–Gelbach–Miller 2008（REStat 90(3)）；Roodman–MacKinnon–Nielsen–Webb 2019（Stata Journal 19(1)）。
