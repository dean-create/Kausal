请基于经典的 Munnell (1990) 美国 48 州面板数据 `munnell.csv`（1970–1986 年，816 条观测），构造对数生产函数变量：`ln_gsp = ln(GSP)`、`ln_pcap = ln(P_CAP)`、`ln_pc = ln(PC)`、`ln_emp = ln(EMP)` 与失业率 `unemp = UNEMP`，构建 4 列经典面板回归证据链：

- 第 (1) 列 `col1_ols`：混合 OLS，`ln_gsp ~ ln_pcap + ln_pc + ln_emp + unemp`（HC1）；
- 第 (2) 列 `col2_re`：随机效应（GLS Random Effects，州级个体效应）；
- 第 (3) 列 `col3_fe`：州固定效应（`STATE` FE，州层面聚类 CRV1）；
- 第 (4) 列 `col4_twfe`：州+年份双向固定效应（`STATE + YR` FE，州层面聚类 CRV1）。

请按列报告样本量、`ln_pcap`（公共资本弹性）的系数与标准误，以及经典 FE vs RE Hausman 检验统计量。
