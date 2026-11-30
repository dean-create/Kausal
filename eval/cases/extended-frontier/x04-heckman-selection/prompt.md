我上传了一份 2500 名适龄劳动者的就业与工资数据 `x04_heckman_wage.csv`，其中只有处于就业状态（`employed == 1`）的个体才能观测到对数工资（`log_wage`），未就业个体的工资缺失。我想估计教育年限（`educ`）对工资的回报率，同时控制工作经验（`exper`）和性别（`female`）。

由于是否就业存在非随机样本选择，数据中还提供了两个仅影响劳动参与决策的排他性约束变量：家中 6 岁以下儿童数量（`children_u6`）和家庭非劳动收入（`nonlabor_inc`）。请不要只对有工资的观测样本直接跑 OLS，而是采用 Heckman 两步法（Heckit）进行选择偏误校正：
1. 第一步在全样本上用 Probit 估计就业选择方程 `employed ~ 1 + educ + exper + female + children_u6 + nonlabor_inc`，检验排他性约束变量的显著性并计算就业样本的逆 Mills 比（IMR）；
2. 第二步在观测到工资的样本上估计 `log_wage ~ 1 + educ + exper + female + imr`，报告教育年限 `educ` 的主方程斜率、逆 Mills 比系数（`lambda`）以及 Heckman 两步一致标准误，并根据 IMR 的显著性判断样本选择偏误方向与强度。
