请使用 Blackburn & Neumark (1992, *Quarterly Journal of Economics*) 经典男性工资数据集 `wage_blackburn.csv`（NLSY 1980 样本），通过工具变量两阶段最小二乘法（2SLS）复现教育回报率估计：

- 因变量：对数月工资 `lwage`
- 内生解释变量：受教育年限 `educ`
- 排除工具变量：兄弟姐妹数 `sibs`、母亲受教育年限 `meduc`、父亲受教育年限 `feduc`
- 外生控制变量：`exper`、`tenure`、`married`、`south`、`urban`、`black`

请采用异方差稳健 2SLS（含小样本自由度校正），汇报 `educ` 的 2SLS 系数、稳健标准误、第一阶段 F 统计量 `first_stage_f` 与有效样本量。
