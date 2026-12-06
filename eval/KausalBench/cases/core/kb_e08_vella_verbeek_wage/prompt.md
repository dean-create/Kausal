请复现 Vella & Verbeek (1998, Journal of Applied Econometrics) 美国青年男性面板工资方程 `wage_panel.csv`（545 人 × 8 年 = 4360 观测）：
1. 估计个体与年份双向固定效应模型：`lwage ~ union + married + expersq | nr + year`（注意 `exper` 与 `nr + year` 完全共线，不应作为独立解释变量放入），标准误在个体（`nr`）层面聚类（CRV1）。
2. 报告有效样本量（4360）、聚类数（545）、工会成员溢价 `union` 与已婚溢价 `married` 的估计系数及聚类标准误。
