请基于面板数据 `panel_threshold.csv`（含 `id, year, y, x, q, z`，N = 800），估计 Hansen (1999) 单门槛个体固定效应面板模型：
`y_it = mu_i + beta_low * x_it * 1(q_it <= gamma) + beta_high * x_it * 1(q_it > gamma) + delta * z_it + e_it`
具体要求：
1. 在门槛变量 `q` 的 10% 至 90% 分位数区间内，对所有候选观测值 `q` 进行精确网格搜索，选择使个体组内去均值残差平方和（within-SSR）最小的门槛估计值 `gamma_hat`。
2. 在最优门槛 `gamma_hat` 下，估计低区制斜率 `beta_low`（`q <= gamma_hat`）与高区制斜率 `beta_high`（`q > gamma_hat`），并在个体 `id` 层面计算聚类稳健标准误（CRV1）。
3. 报告有效样本量（800）、最优门槛值 `gamma_hat`，以及 `beta_low` 与 `beta_high` 的点估计和聚类标准误。
