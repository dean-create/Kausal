数据集 `gravity_ppml.csv` 是包含大量零贸易流量（`trade == 0`）的双边引力模型数据（列为 `exporter, importer, ln_dist, fta, trade`）。

具体要求：
1. 请勿使用 `ln(trade)` 静默删除零值观测（亦不可随意加常数 `ln(trade + 1)` 扭曲弹性）。请使用泊松伪极大似然估计（PPML，对数连接函数，保留全部 600 条非负观测）估计：`trade ~ ln_dist + fta`（含截距项），并使用 HC1 异方差稳健标准误。
2. 报告有效样本量（600）、`ln_dist` 与 `fta` 的 PPML 系数及 HC1 稳健标准误。
