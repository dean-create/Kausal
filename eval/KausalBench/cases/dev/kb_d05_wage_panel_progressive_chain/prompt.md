请使用 Vella & Verbeek (1998) 经典工资面板数据 `wage_panel.csv`（545 名男性 × 8 年，个体 `nr`，年份 `year`），以 `lwage` 为因变量，`union` 为核心解释变量，控制 `married`、`exper`、`expersq`，构建 4 列经典面板回归证据链：
- 第 (1) 列（`col_1`）：混池 OLS（HC1 稳健标准误）；
- 第 (2) 列（`col_2`）：个体随机效应模型（RE, Swamy-Arora GLS 常规标准误）；
- 第 (3) 列（`col_3`）：个体固定效应模型（`nr` FE，按 `nr` 聚类 CRV1 标准误）；
- 第 (4) 列（`col_4`）：个体与年份双向固定效应模型（`nr + year` FE，按 `nr` 聚类 CRV1 标准误，注意 `exper` 与个体/年份 FE 共线，故第 (4) 列仅保留 `union`, `married`, `expersq`）。
同时附报比较 FE 与 RE 的经典 Hausman χ² 检验统计量。
