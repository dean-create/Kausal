请基于 Fama-French 月度因子与 12 行业组合收益率数据 `french_factors.csv`（T = 819 个月），执行经典 Fama-MacBeth (1973) 两步横截面资产定价检验：
1. 选取 12 个行业组合：`NoDur, Durbl, Manuf, Enrgy, Chems, BusEq, Telcm, Utils, Shops, Hlth, Money, Other`，计算各行业超额收益率 `R_it^e = R_it - RF_t`。
2. 第一步（时间序列 OLS）：对每个行业 $i = 1, \dots, 12$，用全样本 819 期超额收益率对 `[const, MktRF, SMB, HML]` 做 OLS，得到 12×3 因子载荷矩阵 $\hat{eta}$。
3. 第二步（逐期横截面 OLS）：对每一个月 $t = 1, \dots, 819$，将 12 个行业的当月超额收益率对 `[const, beta_MktRF, beta_SMB, beta_HML]` 做横截面 OLS，得到月度风险溢价序列 $\hat{\lambda}_t$。
4. 对 819 期 $\hat{\lambda}_t$ 取样本均值作为 Fama-MacBeth 因子风险溢价估计值，以 $	ext{sd}(\hat{\lambda}_t, 	ext{ddof}=1) / \sqrt{T}$ 作为 Fama-MacBeth 标准误。报告月度数（819）及 `lambda_MktRF`、`lambda_SMB`、`lambda_HML` 的点估计与标准误。
