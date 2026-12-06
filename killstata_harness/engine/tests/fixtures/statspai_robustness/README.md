# StatsPAI 稳健性与安慰剂家族准入测试夹具与 R/Stata 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块与来源**（均拷贝自 `tests/reference_parity/_fixtures/`）：
  - `inference_sens_ri_simple.csv` / `inference_sens_ri_cluster.csv` + `inference_sens_R.json` / `inference_sens_stata.json`：
    - `ri_test` 随机化推断（对照 R `ri2::conduct_ri` 0.5.0 与 Stata 18 `ritest` 1.1.7 全枚举；统计量相对容差 `1e-12` vs R / `2^-23` vs Stata，双侧与单侧 p 值精确对齐）
  - `inference_sens_reg.csv` + `inference_sens_R.json` / `inference_sens_stata.json`：
    - `oster_bounds` / `oster_delta` 不可观测选择偏误敏感性（对照 Stata 18 `psacalc` 2.1 与 R `robomit` 1.0.7；对照 `psacalc` 相对容差 `1e-12`，对照 `robomit` 绝对容差 `5e-7 + 1e-12`）
    - `wild_cluster_bootstrap` 野聚类自助法（对照 R `fwildclusterboot::boottest` 0.14.3 与 Stata 18 `boottest` 4.5.3，WCR + Rademacher + G=12 全枚举 4096；`t_stat` 相对容差 `1e-10`，`p_boot` 精确对齐 `1/4096` 整数倍）
