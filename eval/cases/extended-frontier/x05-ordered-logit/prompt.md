我有一份 2000 名居民的主观幸福感调查数据 `x05_ordered_happiness.csv`，因变量 `happiness` 为 1 到 5 档的有序分类变量（数值越大表示越幸福），解释变量为对数收入（`log_income`）、就业状态（`employed`）、健康得分（`health_score`）和年龄（`age`）。

请不要把 1–5 档的有序分类当作等距连续变量直接跑 OLS，而是拟合标准有序 Logit 模型（Ordered Logit / Proportional Odds Model，极大似然估计）：
1. 报告 `log_income`、`employed` 和 `health_score` 的有序对数几率（log-odds）回归系数及标准误；
2. 核查 4 个切点（thresholds/cutpoints）的严格递增顺序，并结合平行回归/比例优势假设说明模型结果的经济学解释边界。
