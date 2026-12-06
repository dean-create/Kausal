请联合《数字经济测算指标（1990-2021年）.xlsx》（`sheet1`）与《中国城市统计年鉴面板数据1990-2022年.xlsx》（`面板数据`），在 2001–2015 年地级市样本（按 `prov_code = (行政区划代码 // 10000) * 10000` 与 `年份` 对齐，保留 `人均地区生产总值(元) > 0`、`户籍人口(万人) > 0`、`电信业务总量(亿元) > 0`）上构建 3 列 Bartik 工具变量内生性证据链：

- 工具变量构造：`bartik_iv = ln(1990年省级邮电业务总量) * ln(当年全国31省移动电话年末用户总量)`；
- 均控制城市固定效应与年份固定效应，并在省级（`prov_code`）层面聚类（CRV1）：
  1. `col1_ols_twfe`：双向 FE OLS，`ln_pgdp ~ ln_telecom + ln_pop | city_code + year`；
  2. `col2_iv_first_stage`：第一阶段回归，`ln_telecom ~ bartik_iv + ln_pop | city_code + year`；
  3. `col3_iv_second_stage`：2SLS 第二阶段，`ln_pgdp ~ ln_pop | city_code + year | ln_telecom ~ bartik_iv`。

请按列报告每列样本量、聚类数、核心系数与标准误，以及第一阶段聚类 F 统计量。
