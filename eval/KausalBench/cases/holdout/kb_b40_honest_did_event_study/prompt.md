请使用面板数据 `honest_did_event.csv` 执行事件研究法（Event Study）动态效应估计、事前平行趋势联合检验以及 Rambachan & Roth (2023) HonestDiD 平滑趋势敏感性分析：

1. 以相对时间 `rel_time == -1` 为省略参考期，构造处理组与各相对期的交互虚拟变量 `event_m3`（`rel_time=-3`）、`event_m2`（`-2`）、`event_0`（`0`）、`event_1`（`1`）、`event_2`（`2`）、`event_3`（`3`），估计双向固定效应模型（控制 `unit` 与 `year` 固定效应，标准误按 `unit` 聚类）。
2. 汇报政策实施当期及之后两期的动态系数 `event_0`、`event_1`、`event_2` 及其聚类标准误。
3. 执行事前系数联合零检验 `H0: event_m3 = event_m2 = 0`，汇报聚类稳健 Wald F 统计量 `pretrend_wald_f`。
4. 在 Rambachan-Roth 平滑趋势假设 Δ^SD(`M = 0.05`) 下（即任意连续三期的趋势二阶差分满足 `|δ_{t+1} - 2δ_t + δ_{t-1}| ≤ 0.05`，且 `δ_{-1} = 0`），计算政策当期 `event_0` 真实处理效应的识别区间下界 `honest_did_m005_lb` 与上界 `honest_did_m005_ub`。
