# StatsPAI 动态面板准入测试夹具与 R/Stata 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块与金标准来源**：
  - `50_xtabond.csv` / `50_xtabond_R.json`：Arellano & Bond (1991) 一步稳健差分 GMM（对照 R `plm::pgmm` 与 Stata `xtabond`，上游容差 `rel <= 1e-6`，实测系数 `<= 1.28e-15`、SE `<= 4.49e-16`）
