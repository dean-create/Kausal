请复现经典 Engel (1857) / Koenker & Bassett (1982) 比利时工人家庭食品支出分位数回归（`engel.csv`，N = 235）：
1. 估计条件分位数回归模型 `foodexp ~ income`（含截距项），分别在 $	au = 0.1$、$	au = 0.5$（中位数）与 $	au = 0.9$ 三个分位点上求解。
2. 报告有效样本量（235）以及三个分位点上 `income` 的斜率系数（`income_q10`, `income_q50`, `income_q90`）与标准误。
