---
name: referee-audit
description: "顶刊审稿人风格实证审计清单：坏控制与对撞偏误、样本删失 sample_flow.json、弱工具变量、少聚类野自助法、事前趋势与安慰剂核查。"
---
> 开源参考适配自：`hanlulong/econ-paper-review-skill`（已按 Kausal 审稿交付门禁与确定性诊断工具适配）。

# 顶刊审稿人实证审计清单

在提交最终报告前，以顶刊匿名审稿人视角逐项核查以下五类高危退稿点。发现缺陷时先量化影响，不静默修改主规格。

## 1. 坏控制与对撞偏误（Bad Controls / Colliders）

- 核对每个控制变量是否**严格测量于处理之前**或不受处理影响。
- 若控制变量本身是处理的中介变量或结果衍生变量（post-treatment outcome），纳入回归会引入对撞偏误（collider bias）；须在稳健性中对比“无控制 / 仅前定控制”与原规格的系数差异。

## 2. 样本删失与 `sample_flow.json` 审计

- 核查每一步清洗（缺失值、合并未匹配、极端值截尾、单例剔除）的样本流失比例。
- 若累计删样超过 30%，必须核验删样是否与处理状态或结果相关，并留存 `sample_flow.json` 与删样原因说明。

## 3. 弱工具变量（Weak IV）

- 2SLS 必须报告聚类稳健第一阶段 F 统计量（单内生变量下关注 Kleibergen–Paap rk Wald F，避免仅凭非稳健 Cragg–Donald F 放行）。
- 若第一阶段 F < 10（或 Lee et al. 2022 临界值），须补充弱工具稳健推断（如 Anderson–Rubin 检验）并降低结论强度。

## 4. 少聚类推断（G < 30 Wild Cluster Bootstrap）

- 统计聚类簇数 `G`；当 `G < 30` 时，常规 `CRV1` 聚类标准误存在过度拒绝风险，必须运行离线野聚类自助法 `wild_cluster_bootstrap` 并对比 p 值。

## 5. 事前趋势与安慰剂核查（Pre-trend & Placebo）

- DID/事件研究必须同时报告事前各期点估计与联合 Wald F 检验（使用 `cluster_wald_f`，严禁把 $\chi^2$ 错标为 `F`）。
- 建议补充时间安慰剂（虚构提前处理时点）或随机化推断，确认效应非虚假趋势驱动。

## 一键审稿诊断脚本示例

```python
import json
import pyfixest as pf
from killstata_econometrics_engine.research import (
    cluster_wald_f,
    wild_cluster_bootstrap,
)

# 1) 样本流与聚类数核查（遵循 SampleFlow v1 协议）
n_raw = int(len(df))
d_clean = df.dropna(subset=["y", "x", "c1", "entity", "year"]).copy()
n_clusters = int(d_clean["entity"].nunique())
sample_flow = {
    "schema": "sample_flow",
    "version": 1,
    "name": "referee_audit",
    "startRows": n_raw,
    "finalRows": int(len(d_clean)),
    "steps": [
        {
            "reason": "删除关键变量缺失观测",
            "kind": "missing_handling",
            "before": n_raw,
            "after": int(len(d_clean)),
            "dropped": n_raw - int(len(d_clean)),
        }
    ],
}
with open("sample_flow.json", "w", encoding="utf-8") as f:
    json.dump(sample_flow, f, ensure_ascii=False, indent=2)

# 2) 事件研究事前联合 Wald F 检验
es = pf.feols("y ~ i(rel_time, ref=-1) + c1 | entity + year", d_clean, vcov={"CRV1": "entity"})
pre_terms = [name for name in es.coef().index if "rel_time" in name and "-" in name]
pretrend_wald = cluster_wald_f(es, pre_terms)

# 3) 少聚类子样本野聚类自助法演示（固定 seed 确保可重放）
d_small = d_clean[d_clean["entity"] < 20].copy()
wcb = wild_cluster_bootstrap(
    d_small,
    y="y",
    x=["x", "c1"],
    cluster="entity",
    test_var="x",
    fixed_effects=["entity", "year"],
    weights_type="rademacher",
    impose_null=True,
    n_boot=99,
    seed=42,
)
with open("referee_audit.json", "w", encoding="utf-8") as f:
    json.dump(
        {
            "pretrend_f": float(pretrend_wald["f_stat"]),
            "pretrend_p": float(pretrend_wald["p_f"]),
            "wcb_p": float(wcb["p_value"]),
        },
        f,
        ensure_ascii=False,
        indent=2,
    )
```
