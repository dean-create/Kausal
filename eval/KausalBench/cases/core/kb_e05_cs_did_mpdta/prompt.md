请复现 Callaway & Sant'Anna (2021, Journal of Econometrics) 使用美国 500 个县 2003–2007 年青少年就业面板 `mpdta_did.csv` 的交错 DID 估计：
1. 以 `lemp` 为被解释变量，`countyreal` 为个体标识，`year` 为时间标识，`first.treat` 为首次处理年份（`0` 表示从未处理组）。
2. 使用从未处理组（`first.treat == 0`）作为对照组、不加协变量的无条件 DiD 估计量，计算全部事后群组-时期平均处理效应 `ATT(g, t)`（`g in {2004, 2006, 2007}`，`t >= g`，以 `g - 1` 为基准期）。
3. 按 Callaway & Sant'Anna (2021) 简单加权聚合（按各 `(g, t)` 对应的处理组样本量 `n_g` 加权）计算总体 `att_simple`，并按事件时间 `e = 0`（即 `t == g`）计算当期动态效应 `att_e0`，同时报告基于个体影响函数（influence function）的聚类标准误。
