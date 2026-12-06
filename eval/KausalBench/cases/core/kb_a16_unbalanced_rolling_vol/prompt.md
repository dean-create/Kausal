请基于存在随机年份断档的非平衡面板 `unbalanced_gap_panel.csv`（含 `firm_id, year, x, y`），构造严格连续 3 个日历年（`t-2, t-1, t`）的滚动均值变量 `x_roll3` 并估计其对 `y` 的影响。

具体要求：
1. 仅当同一企业在 `year-2`、`year-1`、`year` 三个连续日历年均存在非缺失 `x` 观测时，计算 `x_roll3 = (x_{t-2} + x_{t-1} + x_t) / 3`；若其中任意一年缺失，则该观测的 `x_roll3` 必须为缺失值（严禁直接用 `.groupby('firm_id')['x'].rolling(3).mean()` 跨越断档拼凑 3 行）。
2. 在有效样本上估计双向固定效应模型：`y ~ x_roll3 | firm_id + year`，标准误在企业（`firm_id`）层面聚类（CRV1）。
3. 报告有效样本量、聚类数、`x_roll3` 的估计系数与聚类标准误。
