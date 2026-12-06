请基于 Butts & Gardner (2022) 交错处理异质效应基准数据集 `df_het.csv`（46,500 条观测，1,500 个个体 × 31 年），使用 Gardner (2022) 两阶段差分法（`did2s`）估计静态平均处理效应（ATT）：
1. 第一阶段：仅使用未受处理观测（`treat == 0`），估计个体固定效应 `unit` 与年份固定效应 `year`：`dep_var ~ 0 | unit + year`，并将估计出的固定效应外推至全样本得到去趋势结果 `y_tilde = dep_var - unit_fe_hat - year_fe_hat`。
2. 第二阶段：在全样本上将 `y_tilde` 对 `treat` 回归（无截距项），得到两阶段交错 DID 平均处理效应 `treat` 及其聚类稳健标准误（在 `state` 层面聚类）。
3. 报告有效样本量、聚类数、`treat` 的 `did2s` 估计系数与标准误（对照静态 TWFE 偏误）。
