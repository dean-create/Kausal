# StatsPAI 合成控制家族准入测试夹具与 R 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块**：
  - `12_sdid.csv` / `12_sdid_R.json`：Arkhangelsky et al. (2021) Synthetic DID（对照 R `synthdid::synthdid_estimate` 0.0.9；California Prop 99 面板，`rel_tol=1e-6`，实测 `7.80e-16`；注：原生 Python 使用确定性全对照安慰剂 SE，与 R 随机安慰剂 SE 口径不同，故主准入对点估计 `att_sdid` 严对齐并校验 SE 有限为正）。
  - `19_gsynth.csv` / `19_gsynth_R.json`：Xu (2017) 广义合成控制（对照 R `gsynth::gsynth` 1.4.0；Basque 面板，`rel_tol=1e-6`，实测 `att_gsynth` `7.55e-14`，因子数 `n_factors=1` 与 `pre_rmse` 一致）。
  - `52_scm_unique.csv` / `52_scm_unique_R.json`：Abadie, Diamond & Hainmueller (2010) 经典合成控制（对照 R `Synth::synth` 1.1-10；唯一凸包识别 DGP，`rel_tol=1e-6`，实测 `avg_post_gap` `4.14e-10`，对照权重精确恢复 `[0.5, 0.3, 0.2, 0, 0]`）。注：上游 `07_scm`（Basque）外层 V 优化存在非唯一局部最优（R `Synth` 与 Stata `synth` 本身相差约 2.3%），故上游以 `52_scm_unique` 作为求解器数值正确性的严格对数认证。
- **独立核验（`verifier`）**：Kausal 引擎当前无自研合成控制实现，三项均填 `null`。
