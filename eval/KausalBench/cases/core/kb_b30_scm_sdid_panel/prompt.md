请基于合成控制面板数据集 `scm_panel.csv`（含 `unit, year, treated_unit, post, y`，1 个处理单元与若干控制单元），使用标准合成控制法（Abadie, Diamond & Hainmueller 2010）估计处理效应：
1. 利用所有处理前时期（`post == 0`）的结果序列，求解单纯形约束二次规划：
   $$\min_{w} \| Y_{1,	ext{pre}} - Y_{0,	ext{pre}} w \|_2^2 \quad 	ext{s.t. } w_j \ge 0,\; \sum_j w_j = 1$$
2. 计算处理后时期（`post == 1`）的平均处理效应 `att_post = mean(Y_{1,post} - Y_{0,post} w^*)` 以及处理前拟合均方根误差 `pre_rmspe = sqrt(mean((Y_{1,pre} - Y_{0,pre} w^*)^2))`。
3. 报告有效面板样本量、`att_post` 与 `pre_rmspe`。
