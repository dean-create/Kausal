---
name: psm
description: 倾向得分匹配与加权：共同支撑、匹配质量、平衡性、ATT 估计。观察数据处理效应分析时使用。
---
# 倾向得分方法

步骤：估计倾向得分 → 检查共同支撑 → 匹配或加权 → 检查平衡 → 估计 ATT。

引擎方法：`psm_construction`、`psm_matching`、`psm_ipw`、`psm_double_robust`。用前查看参数：
```python
from killstata_econometrics_engine.research import describe_method
print(describe_method("psm_matching"))
```

必须报告：协变量及选择理由（只用处理前变量）、卡尺与匹配比例、匹配前后标准化差异、被丢弃的样本。

匹配只处理可观测选择；不可观测混杂仍是局限。不要为了平衡反复调整直到显著。

## 方法卡（交付时的 method.kind：psm）
- **适用条件**：处理不是随机分配，但在可观测协变量之后可以认为“可比”（条件独立），且处理组与对照组在协变量上有重叠。
- **识别假设**：给定协变量，处理分配与潜在结果独立；共同支撑成立。匹配不能处理不可观测的混杂。
- **必做诊断**：`common_support`（倾向得分的重叠范围，剔除了多少样本）、`balance`（匹配前后协变量的标准化差异）。建议：`sensitivity_to_unobservables`（对不可观测混杂的敏感性分析，当前没有现成实现）。
- **推荐库与函数**：引擎的 `psm_matching` / `psm_ipw` / `psm_regression` / `psm_double_robust`；scikit-learn 的 `LogisticRegression` 估计倾向得分。
- **参考结果**：引擎各 PSM 方法在 NSW-DW 数据上与独立的 scipy 参照一致（`engine/tests/test_benchmark_oracles.py` 中 `test_psm_*`），数值不在卡里重复。
- **出处**：Caliendo–Kopeinig 2008（Journal of Economic Surveys 22(1)；IZA DP 1588）：估计倾向得分、选匹配算法、检查共同支撑、评估匹配质量、敏感性分析。
