请使用经典劳动经济学数据集 `fringe.csv`（Vella 1993 / Wooldridge 附加福利数据）研究雇员年度附加福利总额（`annbens`）的决定因素。

数据中相当比例雇员的 `annbens == 0`（在 0 处存在左删失堆积）。请估计 **左删失阈值 0 的标准 Tobit 最大似然模型**：
`annbens ~ annearn + exper + tenure + educ + union + married + male`

请汇报：
1. 核心解释变量 `annearn`、`union`、`educ` 的潜变量斜率系数及其标准误；
2. 潜变量扰动项标准差 `sigma` 与样本左删失比例 `censored_share`；
3. 有效样本量。
