请基于美国医疗支出面板调查数据 `meps.csv`（N = 10,391，含大量零药品支出 `drugexp == 0`），估计慢性病数量 `totchr` 对医疗药品支出 `drugexp` 的影响：
1. 使用泊松伪极大似然估计（PPML，对数连接函数，保留全部零值观测）：`drugexp ~ totchr + age + educyr + female + private`（含截距项），计算 HC0 异方差稳健标准误（PPML 经典三明治方差）。
2. 同时计算慢性病数量的事件发生率比 `irr_totchr = exp(beta_totchr)`。
3. 报告有效样本量（10,391）、`totchr` 的 PPML 系数与 HC0 标准误，以及 `irr_totchr`。
