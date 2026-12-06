请复现 Holzer, Block, Cheatham & Knott (1993, ILRR) / Wooldridge 经典案例：政府职业培训补贴对制造业企业废品率的影响（数据集 `jobtraining.csv`）：
1. 估计企业与年份双向固定效应模型：`lscrap ~ grant + grant_1 | fcode + year`，标准误在企业（`fcode`）层面聚类（CRV1）。
2. 报告有效样本量（剔除 `lscrap` 缺失与单例企业后）、企业聚类数、`grant`（当年补贴）与 `grant_1`（滞后一期补贴）的估计系数与聚类标准误。
