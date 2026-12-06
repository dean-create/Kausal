# StatsPAI 空间计量（`spatial`）准入测试夹具与 R 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块与金标准**：
  - `65_spatial.csv` / `65_spatial_R.json`：`sdm`（空间杜宾模型，LeSage & Pace 2009），对照 R 4.5.2 `spatialreg::lagsarlm(..., Durbin = TRUE)`（`spatialreg 1.4.3`），12×12 Rook 邻接行标准化空间权重矩阵 `W`（`n = 144`）。验收容差：`rel_tol = 1e-6`（系数与全信息渐近标准误，实测最大相对误差 `est <= 4.2e-8`、`se <= 1.0e-8`）。
  - `66_spatial_gmm.csv` / `66_spatial_gmm_R.json`：
    - `sar_gmm`（空间滞后 2SLS，`w_lags=1`），对照 R 4.5.2 `spatialreg::stsls(..., W2X = FALSE)`（`spatialreg 1.4.3`），12×12 Rook 行标准化 `W`（`n = 144`）。验收容差：`rel_tol = 1e-6`（系数与 `n - k` 标准误，实测最大相对误差 `est <= 1.3e-14`、`se <= 2.1e-15`）。
    - `sem_gmm`（空间误差广义矩估计，Kelejian & Prucha 1999），对照 R 4.5.2 `spatialreg::GMerrorsar`（`spatialreg 1.4.3`），12×12 Rook 行标准化 `W`（`n = 144`）。验收容差：`rel_tol = 1e-6`（仅核对系数与空间误差参数 `lambda` 点估计，实测最大相对误差 `est <= 4.7e-8`；上游因残差方差估计口径不同且不返回 `lambda` 标准误而仅发布点估计金标准）。
- **独立双库核验（`verifier`）**：当前锁定底座未安装 `spreg`/`libpysal` 且 Kausal 自研引擎未实现空间计量，故 3 个方法的 `verifier` 均填 `null`。
