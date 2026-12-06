请复现 Cattaneo, Frandsen & Titiunik (2015) 美国参议院选举在任优势的 Sharp RDD 估计（数据集 `rdrobust_senate.csv`）：
1. 驱动变量为 `margin`（上次选举民主党领先幅度），断点为 `c = 0`，处理指示变量 `D = 1(margin >= 0)`，结果变量为 `vote`（下一次选举民主党得票率）。
2. 在固定对称带宽 `h = 20`（`|margin| <= 20`）内，使用三角核权重 `w = 1 - |margin| / 20` 进行局部线性加权最小二乘回归：`vote ~ D + margin + D:margin`，计算 HC1 异方差稳健标准误。
3. 报告带宽内有效样本量、断点局部平均处理效应 `D` 的点估计与 HC1 标准误。
