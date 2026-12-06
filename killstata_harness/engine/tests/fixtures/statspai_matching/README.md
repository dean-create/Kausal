# StatsPAI 匹配增强家族准入测试夹具与 R / Stata 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块**：
  - `matching_lalonde.csv` / `matching_R.json`：Hainmueller (2012) 熵平衡（对照 R `ebal::ebalance` 0.2.1，数据为 `MatchIt::lalonde` 614 观测 / 185 处理组；`rel_tol=1e-5`，实测 ATT 相对误差 `3.24e-7`，处理前后协变量一阶矩相对残差 `2.39e-15 < 1e-10`）。
  - `psmatch2_data.csv`、`psmatch2_radius_data.csv`、`psmatch2_kernel_data.csv` / `psmatch2_stata.json`：Leuven & Sianesi (2003) Stata `psmatch2` 4.0.12 对数（对照 Stata 18 MP 双精度输出；1:1 最近邻 ATT 相对误差 `1.18e-16`、默认解析 SE 误差 `0.00e+00`，逐行 `_pscore`/`_weight`/`_nn`/`_pdif`/`_y` 对齐；半径匹配 `caliper=0.1` ATT/SE 相对误差 `2.76e-16` / `1.08e-15`；Epanechnikov 核匹配 `bwidth=0.5` ATT/SE 相对误差 `9.10e-10` / `1.84e-11`）。
- **独立核验（`verifier`）**：
  - `ebalance`：Kausal 引擎无自研熵平衡实现，填 `null`。
  - `psmatch2`：Kausal 自研 `fit_psm_aipw(estimator="nn_matching")` 在 `logit(ps)` 空间上匹配并默认对并列取均值，而 `sp.psmatch2` 按 Stata 口径在原始倾向得分 `ps` 空间匹配（在 `matching_lalonde.csv` 614 观测上两者 ATT 相对差异 `3.25e-4 > 1e-6`），口径不一致，故按规则填 `null`。
