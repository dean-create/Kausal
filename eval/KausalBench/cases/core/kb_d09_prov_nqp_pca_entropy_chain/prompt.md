请基于《新质生产力数据Excel版本.xlsx》（31 省面板），以 `ln_newprod = ln(高技术企业的新产品销售收入)`（正值）为被解释变量，利用除 `高技术企业的新产品销售收入` 与 `新质生产力水平` 之外的其余 18 项正向底层指标（第 3–21 列剔除 `高技术企业的新产品销售收入`）分别构造两个综合指数：
1. `nqp_entropy`：极差归一化（`[0, 1]`，平移 `1e-12`）后的熵权法综合得分；
2. `nqp_pca1`：对这 18 项指标按 Z-score 标准化（`ddof=0`）后提取第一主成分得分（符号统一规定为与 `nqp_entropy` 正相关）。

请在省份与年份双向固定效应（省份层面聚类 CRV1）下构建 3 列稳健性证据链：
- 第 (1) 列 `col1_entropy`：`ln_newprod ~ nqp_entropy | 地区 + year`；
- 第 (2) 列 `col2_pca1`：`ln_newprod ~ nqp_pca1 | 地区 + year`；
- 第 (3) 列 `col3_lag1_entropy`：`ln_newprod ~ L1_nqp_entropy | 地区 + year`（严格 `year - 1` 日历滞后）。

请报告每列样本量、聚类数、核心系数与标准误。
