---
name: reporting
description: "中文顶刊与 AER 风格实证图表规范：LaTeX 特殊字符转义、精确 N 与固定效应行、matplotlib Agg 事件研究图与系数森林图。"
---
> 开源参考适配自：AER /《经济研究》实证排版规范（已按 Kausal 离线 `matplotlib` Agg 与结构化报告交付适配）。

# 顶刊实证表格与图形规范

交付给用户的表格与图形必须**自明、可核验、无排版破损**，数字与已保存 JSON 结果严格一致。

## 1. 出版级回归表清单（AER / 中文顶刊风格）

- **LaTeX 特殊字符转义**：变量名或表注中的 `_`、`%`、`&`、`#` 必须转义为 `\_`、`\%`、`\&`、`\#`，严禁直接输出未转义下划线导致 LaTeX 编译失败。
- **底部信息行完整**：每列必须包含精确观测数 `N`（千分位格式）、`R²` / `Within R²`、聚类层级与聚类数 `Clusters`，以及逐项标注的固定效应行（`个体固定效应: 是/否`、`年份固定效应: 是/否`）。
- **表注规范**：统一说明括号内为聚类稳健标准误（注明聚类层级）、显著性星号定义（`* p<0.10, ** p<0.05, *** p<0.01`）以及样本筛选口径。

```python
import pyfixest as pf


def escape_latex(text: str) -> str:
    for ch in ("\\", "&", "%", "$", "#", "_", "{", "}"):
        text = text.replace(ch, f"\\{ch}" if ch != "\\" else r"\textbackslash{}")
    return text


m1 = pf.feols("y ~ x | entity + year", df, vcov={"CRV1": "entity"})
m2 = pf.feols("y ~ x + c1 + c2 | entity + year", df, vcov={"CRV1": "entity"})
rows = []
for idx, (label, m) in enumerate([("(1) Baseline", m1), ("(2) +Controls", m2)], start=1):
    b = float(m.coef()["x"])
    se = float(m.se()["x"])
    rows.append(f"{escape_latex(label)} & {b:.3f} & ({se:.3f}) & {int(m._N):,} & Yes \\\\")
tex = "\n".join(rows)
with open("table_baseline.tex", "w", encoding="utf-8") as f:
    f.write(tex + "\n")
```

## 2. 出版级事件研究图与系数森林图（`matplotlib` Agg）

- 始终在无头后端 `matplotlib.use("Agg")` 下绘图，显式设置 `dpi=300`、`bbox_inches="tight"`，并关闭图框上右脊线（`top`/`right` spines）。
- 事件研究图必须标出参考期（`t = -1`，值为 0）、处理发生垂直虚线（`x = -0.5`）、零效应水平虚线与 95% 置信区间误差棒。

```python
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pyfixest as pf

# 1) 事件研究图
es = pf.feols("y ~ i(rel_time, ref=-1) + c1 | entity + year", df, vcov={"CRV1": "entity"})
tidy = es.tidy().reset_index()
es_rows = tidy[tidy["Coefficient"].str.contains("rel_time")].copy()
es_rows["k"] = es_rows["Coefficient"].str.extract(r"(-?\d+)\]?$").astype(int)
ks = np.append(es_rows["k"].to_numpy(), -1)
est = np.append(es_rows["Estimate"].to_numpy(), 0.0)
se = np.append(es_rows["Std. Error"].to_numpy(), 0.0)
order = np.argsort(ks)
ks, est, se = ks[order], est[order], se[order]

fig, ax = plt.subplots(figsize=(6.4, 4.0), dpi=150)
ax.axhline(0, color="#666666", linestyle="--", linewidth=0.9)
ax.axvline(-0.5, color="#999999", linestyle=":", linewidth=1.0)
ax.errorbar(ks, est, yerr=1.96 * se, fmt="o-", color="#1f4e79", capsize=3, linewidth=1.4)
ax.set_xlabel("Event Time (ref = -1)")
ax.set_ylabel("Estimated Effect (95% CI)")
ax.spines["top"].set_visible(False)
ax.spines["right"].set_visible(False)
fig.savefig("event_study.png", dpi=300, bbox_inches="tight")
plt.close(fig)

# 2) 多规格系数森林图
specs = [
    ("Base FE", pf.feols("y ~ x | entity + year", df, vcov={"CRV1": "entity"})),
    ("+c1", pf.feols("y ~ x + c1 | entity + year", df, vcov={"CRV1": "entity"})),
    ("+c1+c2", pf.feols("y ~ x + c1 + c2 | entity + year", df, vcov={"CRV1": "entity"})),
]
labels = [s[0] for s in specs]
betas = [float(s[1].coef()["x"]) for s in specs]
ses = [float(s[1].se()["x"]) for s in specs]

fig, ax = plt.subplots(figsize=(5.6, 3.2), dpi=150)
y_pos = np.arange(len(labels))
ax.axvline(0, color="#666666", linestyle="--", linewidth=0.9)
ax.errorbar(betas, y_pos, xerr=1.96 * np.array(ses), fmt="s", color="#1f4e79", capsize=3)
ax.set_yticks(y_pos)
ax.set_yticklabels(labels)
ax.set_xlabel("Coefficient on x (95% CI)")
ax.spines["top"].set_visible(False)
ax.spines["right"].set_visible(False)
fig.savefig("coef_forest.png", dpi=300, bbox_inches="tight")
plt.close(fig)
```
