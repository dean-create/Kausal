# StatsPAI 双重机器学习（`dml`）准入测试夹具与金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块与金标准**：
  - `08_dml.csv` / `08_dml_Stata.json` / `08_dml_R.json`：`dml(model="plr")`（部分线性回归 DML2，Card 1995 仿真副本，`n = 3010`，5 折共享 `fold_id`），对照 Stata 18 MP（`08_dml_Stata.json`）与 R `DoubleML::DoubleMLPLR`（`08_dml_R.json`，注：上游 `08_dml_R.json` 含 `manual_refresh_note`，故同时核对 live Stata 18 MP 与下方 live R 4.5.2 `71_dml_family_R.json`）。验收容差：`rel_tol = 1e-10`（实测最大相对误差 `<= 6.8e-15`）。
  - `71_dml_family.csv` / `71_dml_family_R.json`：`dml` 的 `irm`（ATE）、`pliv`（PLIV）与 `iivm`（LATE）三类模型（`n = 2000`，5 折共享 `fold_id`），对照 live R 4.5.2 `DoubleML 1.0.2`（`mlr3 1.6.0`）。验收容差：`pliv` 为 `rel_tol = 1e-6`（实测 `<= 6.8e-16`），`irm` / `iivm` 为 `rel_tol = 1e-4`（因逻辑回归迭代优化，实测 `<= 1.1e-10`）。
  - `ml_causal_panel.csv` / `ml_causal_panel_unbal.csv` / `ml_causal_panel_R.json` / `ml_causal_doubleml.json`：`dml_panel`（面板固定效应 DML，Clarke & Polselli 2025），对照 R 4.5.2 `fixest::demean 0.14.0`（4 组平衡/非平衡、单向/双向组内变换，`atol = 1e-10`）、Python `DoubleML 0.11.3`（3 组点估计与聚类标准误，`rel_tol = 1e-10`，实测 `<= 1.5e-15`）及 R `ddml::ddml_plm 0.3.1`（非平衡双向 FE 点估计与 CR1 标准误换算因子，`rel_tol = 1e-10`，实测 `<= 1.1e-15`）。
- **独立双库核验（`verifier`）**：当前锁定底座未安装 `doubleml`/`econml` 且 Kausal 自研引擎未实现 DML，故 2 个方法的 `verifier` 均填 `null`。
