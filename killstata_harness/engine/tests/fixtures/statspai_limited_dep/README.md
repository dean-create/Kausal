# StatsPAI 样本选择与受限因变量准入测试夹具与 R/Stata 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块与金标准来源**：
  - `41_tobit.csv` / `41_tobit_R.json`：Tobin (1958) 左删失 Tobit MLE（对照 R `censReg::censReg`，上游容差 `rel <= 1e-6`，实测系数 `<= 1.13e-13`、SE `<= 3.14e-11`）
  - `43_heckman.csv` / `43_heckman_R.json`：Heckman (1979) 样本选择两步法（对照 R `sampleSelection::heckit`，上游容差 `rel <= 1e-6`，实测系数 `<= 7.60e-11`、SE `<= 7.86e-11`）
  - `44_mlogit.csv` / `44_mlogit_R.json`：McFadden (1974) 多项 Logit（对照 R `nnet::multinom`，上游容差 `rel <= 1e-6`，实测系数 `<= 2.64e-07`、SE `<= 4.00e-09`）
  - `45_ologit.csv` / `45_ologit_R.json`：McKelvey & Zavoina (1975) 有序 Logit（对照 R `MASS::polr(method="logistic")`，上游容差 `rel <= 1e-6`，实测系数 `<= 1.50e-07`、SE `<= 3.02e-08`）
  - `ivprobit_ivtobit_data.csv` / `ivprobit_ivtobit_stata.json`：Newey (1987) / Rivers & Vuong (1988) 工具变量 Probit（对照 Stata 18 官方 `ivprobit` 6 组 MLE/robust/cluster/twostep/双内生设定，上游容差 `rel <= 1e-6`，实测系数 `<= 2.02e-08`、SE `<= 3.61e-08`、Wald/外生性检验 `<= 1.80e-08`）
