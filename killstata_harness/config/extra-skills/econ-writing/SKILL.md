---
name: econ-writing
description: "实证经济学论文写作规范：识别策略叙述、经济显著性与统计显著性、基准到稳健性递进结构、非因果表述纪律。"
---
> 开源参考适配自：`hanlulong/econ-writing-skill`（整合 John Cochrane《Writing Tips for Ph.D. Students》与 Jesse Shapiro 实证写作原则，已按 Kausal 证据交付规范适配）。

# 实证经济学写作规范

写作服务于可证伪的实证主张：**每个数字必须可追溯到已保存的结果文件，每个因果措辞必须匹配已验证的识别设计**。

## 1. 识别策略叙述（Identification Strategy）

- **先写目标估计量（estimand）**：明确说明估计的是 ATE、ATT 还是 LATE，对应哪一类主体与时间窗口。
- **再写识别假设与威胁**：用自然语言解释核心假设（如平行趋势、排他性约束、条件独立）在具体制度背景下为何成立，以及最可能破坏它的 1–2 个混淆来源。
- **对照来源透明**：说明对照组是“从未处理”还是“尚未处理”，以及固定效应吸收了哪些不可观测异质性。

## 2. 经济显著性与统计显著性并重

严禁只报“系数在 1% 水平上显著为正”。每次解读核心系数时，必须同步给出：
1. **点估计、标准误与 95% 置信区间**；
2. **经济量级**：自变量变动 1 个标准差（或政策从 0 变到 1）引起的因变量变化，占因变量均值或标准差的百分比；
3. **零假设与置信区间宽度**：若结果不显著，区分“精确零效应（narrow CI around 0）”与“检验力不足（wide CI）”。

```python
import json
import numpy as np
import pyfixest as pf

m = pf.feols("y ~ x + c1 | entity + year", df, vcov={"CRV1": "entity"})
beta = float(m.coef()["x"])
se = float(m.se()["x"])
ci_low, ci_high = beta - 1.96 * se, beta + 1.96 * se
sd_x = float(df["x"].std(ddof=1))
mean_y = float(df["y"].mean())
sd_y = float(df["y"].std(ddof=1))
summary = {
    "beta": round(beta, 4),
    "se": round(se, 4),
    "ci95": [round(ci_low, 4), round(ci_high, 4)],
    "one_sd_effect_in_y_sd": round((beta * sd_x) / sd_y, 4),
    "one_sd_effect_pct_of_mean_y": round(100.0 * (beta * sd_x) / mean_y, 2) if abs(mean_y) > 1e-12 else None,
}
with open("magnitude_summary.json", "w", encoding="utf-8") as f:
    json.dump(summary, f, ensure_ascii=False, indent=2)
```

## 3. 从基准到稳健性的递进结构

- **Table 1（样本与描述统计）**：给出完整样本流（原始 N → 清洗/缺失/单例 → 最终 N）及核心变量均值、标准差、分位数。
- **Table 2（基准回归）**：从无控制变量/仅固定效应逐步加入控制变量，观察核心系数稳定性；同表内尽量保持样本一致，否则显式说明样本变化原因。
- **Table 3+（识别诊断与稳健性）**：先放最直接的识别检验（事件研究事前趋势、第一阶段 F、平衡性），再放替代估计量、替代聚类层级、安慰剂检验与样本敏感性。
- **机制与异质性**：明确标注属于探索性证据还是预设定检验，避免把子样本差异夸大为因果机制。

## 4. 非因果表述纪律

- 普通 OLS、面板固定效应（无外生冲击）只能使用**条件相关**措辞（如“在控制个体与年份固定效应后，`x` 与 `y` 显著正相关”），严禁使用“导致”“驱动”“显著提升了”等因果动词。
- 即使在 DID/IV/RDD 中，未拒绝事前趋势检验也不等于“证明平行趋势成立”，应表述为“未发现显著的事前趋势偏离证据”。
