请使用劳动经济学经典数据集 `mroz.csv`（Mroz 1987, *Econometrica*，753 名已婚女性，其中 428 名在职 `inlf == 1`），围绕教育年限（`educ`）对对数小时工资（`lwage`）的回报构建 3 列证据链：

1. `col1_ols_hc1`：在职样本（`inlf == 1`）上估计 `lwage ~ educ + exper + expersq`（异方差稳健 HC1 标准误）。
2. `col2_iv_2sls`：在职样本（`inlf == 1`）上以父母受教育年限 `motheduc` 与 `fatheduc` 作为 `educ` 的排除工具变量，估计 2SLS（控制 `exper + expersq`，稳健 HC1 标准误），并汇报第一阶段 F 统计量 `iv_first_stage_f`。
3. `col3_heckman_2step`：在全样本（753 人）上先估计劳动参与 Probit 选择方程 `inlf ~ educ + exper + expersq + nwifeinc + age + kidslt6 + kidsge6`，构造逆米尔斯比率（IMR），再在在职样本上估计 `lwage ~ educ + exper + expersq + imr`（HC1 标准误），汇报 `educ` 系数与逆米尔斯比率系数 `heckman_imr_coef`。
