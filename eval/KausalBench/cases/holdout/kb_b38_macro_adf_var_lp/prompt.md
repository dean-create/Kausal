请使用美国 1959Q1–2009Q3 宏观季度数据 `macrodata.csv` 完成时间序列平稳性检验与 Jordà 局部投影（Local Projections）脉冲响应分析：

1. 对实际 GDP 取自然对数 `ln_realgdp = ln(realgdp)`，执行含截距项、固定滞后 4 期的 ADF 单位根检验，汇报 ADF t 统计量 `adf_stat_ln_realgdp`。
2. 构造平稳变量：年化季度实际 GDP 增速 `dgdp = 400 * Δln(realgdp)` 与国库券利率一阶差分 `dtbil = Δtbilrate`。
3. 对预测期 `h = 0, 1, 2` 分别估计 Jordà 局部投影回归：
   `dgdp_{t+h} = α_h + β_h * dtbil_t + γ_1 * dtbil_{t-1} + φ_1 * dgdp_{t-1} + φ_2 * dgdp_{t-2} + ε_{t+h}`
   采用 Newey-West HAC 稳健标准误（Bartlett 核，最大滞后 `maxlags = 4`，含小样本自由度校正），汇报 `h = 0, 1, 2` 的脉冲响应系数 `lp_h0`、`lp_h1`、`lp_h2` 及其 Newey-West 标准误。
