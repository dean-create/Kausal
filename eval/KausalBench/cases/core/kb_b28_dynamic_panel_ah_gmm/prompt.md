数据集 `dynamic_panel_ab.csv` 是短面板（`T = 8`）动态面板数据（含 `firm_id, year, y, x`），生成过程为 `y_it = rho * y_{i,t-1} + beta * x_it + alpha_i + eps_it`。

具体要求：
1. 在短面板下直接用个体固定效应（Within-FE）估计动态模型会产生严重的 Nickell 向下偏误。请采用 Anderson-Hsiao (1982) 一阶差分工具变量法：
   - 构造一阶差分 `dy = y_t - y_{t-1}`、`d_L1_y = y_{t-1} - y_{t-2}`、`dx = x_t - x_{t-1}`；
   - 使用二阶滞后水平值 `L2_y = y_{t-2}` 作为内生变量 `d_L1_y` 的工具变量，以 `dx` 为外生解释变量（含截距项），使用 2SLS 估计 `dy ~ dx + [d_L1_y ~ L2_y]`，并在企业（`firm_id`）层面聚类计算去偏（debiased）标准误。
2. 报告有效一阶差分样本量、聚类数、动态滞后系数 `d_L1_y`（即 $\hat{ho}$）与聚类标准误。
