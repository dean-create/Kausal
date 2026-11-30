我有两份非负/计数数据需要分别采用恰当的非线性计数模型估计，请避免简单使用 `log(y + 1)` 做 OLS 线性回归：

1. **双边贸易引力模型（`m16_gravity_ppml.csv`，1500 对贸易样本）**：被解释变量是双边贸易额 `trade_value`（其中包含大量零贸易观测且存在乘性异方差），解释变量为 `log_dist`、`log_gdp_exp`、`log_gdp_imp`、`contig` 和 `rta`。请先检查零值占比，再使用泊松伪极大似然估计（PPML，配 HC1 异方差稳健标准误），报告地理距离（`log_dist`）和出口方 GDP（`log_gdp_exp`）的贸易弹性及其稳健标准误。
2. **医疗门诊就诊次数（`m16_negbin_visits.csv`，2000 名居民）**：被解释变量是年度就诊次数 `visits`，解释变量为医保覆盖（`insurance`）、慢性病状况（`chronic`）、年龄（`age`）和家庭收入（`income_k`）。请先检验因变量是否存在明显过度离散（overdispersion），再拟合标准负二项回归（NB2 MLE），报告 `insurance` 和 `chronic` 的发生率比（IRR = exp(β)）及其标准误，同时给出过度离散参数估计。
