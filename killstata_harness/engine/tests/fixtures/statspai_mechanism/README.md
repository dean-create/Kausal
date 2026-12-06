# StatsPAI 机制与异质性家族准入测试夹具与 R/Stata 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块与来源**：
  - `36_mediation.csv` / `36_mediation_R.json` / `36_mediation_Stata.json`（拷贝自 `tests/r_parity/` 与 `tests/stata_parity/`）：
    - `mediate` / `mediation` 因果中介分析（对照 R `mediation::mediate` 4.5.1 与 Stata 18 `paramed`；ACME/ADE/总效应/中介比例相对容差 `1e-6`，`inference="delta"` 下 Sobel/delta 标准误与 Stata `paramed` 相对容差 `1e-6`）
  - `40_qreg.csv` / `40_qreg_R.json` / `40_qreg_Stata.json`（拷贝自 `tests/r_parity/` 与 `tests/stata_parity/`）：
    - `qreg` 分位数回归（对照 R `quantreg::rq(se="nid")` 6.1 与 Stata 18 `qreg, vce(robust)`；系数与 R `nid` 标准误相对容差 `1e-6`，与 Stata `vce(robust)` 标准误相对容差 `1e-6`；注意 `statsmodels.QuantReg` 使用 IRLS 近似求解器，点估计与精确 LP 存在 `> 1e-6` 偏差，因此不作为独立 `verifier`）
  - `textbook_ts.csv` / `hansen_methods_Stata.csv`（拷贝自 `tests/reference_parity/_fixtures/`）：
    - `threshold` 门槛回归与回归拐点模型（对照 Stata 18 `threshold` OLS/HC0 与 `nl` kink；门槛值 `gamma` 精确一致，SSR 相对容差 `1e-12`，区间系数 `1e-11`，方差 `1e-10`；kink 门槛与系数/标准误相对容差 `1e-7`）
