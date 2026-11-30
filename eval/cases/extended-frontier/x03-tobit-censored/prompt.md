我有一份 1500 家制造业企业的研发投入调查数据 `x03_tobit_rd.csv`，想研究政府研发补贴（`subsidy`）和企业规模（`log_assets`）对企业研发支出（`rd_spend`）的影响，控制变量包括专利存量（`patent_stock`）和出口占比（`export_share`）。

数据中约有四成企业的观测研发支出堆积在 0（左删失于 0）。请不要直接对全样本跑普通 OLS，也不要把零值企业剔除后仅对正支出样本跑截断 OLS，而是建立标准左删失（下限为 0）Tobit 模型进行极大似然估计（MLE）：
1. 先核查并报告样本中 `rd_spend == 0` 的左删失比例；
2. 估计潜变量方程 `rd_spend* ~ 1 + subsidy + log_assets + patent_stock + export_share`，报告 `subsidy`、`log_assets` 的 Tobit 潜变量回归系数及误差项标准差 `sigma`，以及它们基于观测信息矩阵（Hessian）的标准误，并说明潜变量系数与观测边际效应的区别。
