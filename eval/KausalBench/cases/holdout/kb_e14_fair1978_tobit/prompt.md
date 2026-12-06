请使用 Fair (1978, *Journal of Political Economy*) 经典复现数据集 `fair.csv`（6,366 名已婚受访者，其中约 67.75% 的 `affairs == 0`），复现其左删失归并 Tobit 模型：

`affairs ~ rate_marriage + age + yrs_married + children + religious + educ + occupation + occupation_husb`（左删失点为 0）

请汇报：
1. `rate_marriage`、`yrs_married`、`religious` 的 Tobit 潜变量回归系数与信息矩阵标准误；
2. 潜变量扰动项标准差 `sigma` 与左删失比例 `censored_share`；
3. 有效样本量。
