请按 6 位行政区划代码与 `年份` 精确内连接三张地级市面板：《中国城市统计年鉴面板数据1990-2022年.xlsx》（`面板数据`）、《全国地级市-数字基础设施测算+.xlsx》（`数字基础设施`）与《每百人新创企业数2000-2021.xlsx》（`Sheet1`），并构造因变量 `ln_ent = ln(1 + 每百人新创企业数)`（非负）、核心自变量 `infra = 数字基础设施指数`、控制变量 `ln_pgdp = ln(人均地区生产总值(元))`（正值）及 `sec_share = 第二产业增加值占GDP比重(%)`。

请构建 4 列递进实证证据链：
- 第 (1) 列 `col1_ols_bivariate`：无控制变量 OLS，`ln_ent ~ infra`（HC1）；
- 第 (2) 列 `col2_ols_ctrl`：加入控制变量 OLS，`ln_ent ~ infra + ln_pgdp + sec_share`（HC1）；
- 第 (3) 列 `col3_city_fe`：城市固定效应，`ln_ent ~ infra + ln_pgdp + sec_share | city_code`（城市聚类 CRV1）；
- 第 (4) 列 `col4_twfe`：城市+年份双向固定效应，`ln_ent ~ infra + ln_pgdp + sec_share | city_code + year`（城市聚类 CRV1）。

请报告每列样本量、聚类数与 `infra` 的系数和标准误。
