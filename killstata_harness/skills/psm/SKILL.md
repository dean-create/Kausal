---
name: psm
description: 倾向得分匹配与加权 PSM、最近邻匹配 NN Matching、逆概率加权 IPW、回归调整 RA、双重稳健 AIPW、共同支撑、平衡性 SMD。观察数据处理效应分析时使用。
---
# 倾向得分方法

**前置数据结构硬边界**：PSM 要求一行一个独立分析单位（横截面）。如果数据是实体×年份长面板（同一实体出现多期重复行），**严禁直接把多年份观测当作独立个体做匹配或加权**——必须先停下，用 `request_user_input` 向用户确认切期截面方案、处理前基期协变量聚合方式或改用面板 DID。

步骤：检查一行一单位 → 估计倾向得分（只用处理前协变量）→ 检查共同支撑 → 匹配或加权 → 检查平衡性（`max|SMD|`）→ 估计 `estimand="ATT"` 或 `"ATE"`，并通过 `fit_psm_aipw(...).save(...)` 或 `save_structured_result(...)` 写入标准 `schema_version=2` 结果文件（严禁裸写 `json.dump`）。

在标准模式中优先使用引擎高层 SDK `fit_psm_aipw`（支持 `estimator="nn_matching" | "ipw" | "ra" | "aipw"`，显式声明 `estimand="ATT"` 或 `"ATE"`，其中 `nn_matching` 仅支持 `ATT` 并需指定唯一单位列 `unit`），内置共同支撑与匹配前后平衡性诊断：
```python
from killstata_econometrics_engine.research import fit_psm_aipw
cs = df.groupby("entity", as_index=False).first()
res_att = fit_psm_aipw(
    cs, "y", "treat", ["x", "c1"],
    estimator="nn_matching", estimand="ATT", unit="entity", n_boot=50, cross_check=True,
)
res_att.save("psm_att.json", data=cs, label="PSM NN Matching ATT")
res_ate = fit_psm_aipw(
    cs, "y", "treat", ["x", "c1"],
    estimator="aipw", estimand="ATE", cross_check=True,
)
res_ate.save("psm_aipw_ate.json", data=cs, label="AIPW ATE")
print(res_att.tidy(), res_att.diagnostics)
```
若因自定义核匹配/熵平衡等需手写估计量，必须经 `save_structured_result(..., method="psm_custom", estimand="ATT", converged=True, extra={"diagnostics": ..., "smoke_check": smoke_check(...)})` 保存并通过合成真值冒烟检验。

必须报告：协变量及选择理由（只用处理前变量）、卡尺与匹配比例、匹配前后最大绝对标准化均值差（`max|SMD|`）、被丢弃的样本。

匹配只处理可观测选择；不可观测混杂仍是局限。不要为了平衡反复调整直到显著。

## 方法卡（交付时的 method.kind：psm）
- **适用条件**：处理不是随机分配，一行一个独立分析单位，且在可观测协变量之后可以认为“可比”（条件独立），处理组与对照组在协变量上有重叠。
- **识别假设**：给定协变量，处理分配与潜在结果独立；共同支撑成立。匹配不能处理不可观测的混杂。
- **必做诊断**：`common_support`（倾向得分的重叠范围，剔除了多少样本）、`balance`（匹配前后协变量的标准化差异）。建议：`sensitivity_to_unobservables`（不可观测混杂敏感性分析：配对样本可用内置 `sp.rosenbaum_bounds(...)`，线性回归可用 `sp.oster_bounds(...)` 或 `sp.sensemakr(...)`）。
- **推荐库与函数**：引擎高层 SDK `fit_psm_aipw(..., estimator="nn_matching"|"ipw"|"ra"|"aipw", estimand="ATT"|"ATE", cross_check=True)` + `.save(...)`；需 Stata `psmatch2` 核/半径/近邻口径时用 `sp.psmatch2(...)`（建议 `ties=True` 避免行序依赖），需精确协变量矩平衡时用 `sp.ebalance(...)`，均经 `save_result` 保存；自定义扩展经 `save_structured_result` 保存。
- **参考结果**：引擎各 PSM 方法在 NSW-DW 数据上与独立的 scipy 参照一致（`engine/tests/test_benchmark_oracles.py` 中 `test_psm_*`），数值不在卡里重复。
- **出处**：Caliendo–Kopeinig 2008（Journal of Economic Surveys 22(1)；IZA DP 1588）：估计倾向得分、选匹配算法、检查共同支撑、评估匹配质量、敏感性分析。
