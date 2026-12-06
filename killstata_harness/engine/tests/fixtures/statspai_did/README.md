# StatsPAI 现代交错 DID 准入测试夹具与 R 金标准

- **上游仓库**：`https://github.com/brycewang-stanford/StatsPAI`
- **锁定版本**：`StatsPAI==1.47.0`（上游提交 `ffe3e8a6`）
- **许可证与版权**：MIT License (`Copyright (c) 2025 Bryce Wang`)
- **包含模块**：
  - `04_csdid.csv` / `04_csdid_R.json`：Callaway & Sant'Anna (2021)（对照 R `did::att_gt` + `did::aggte`）
  - `05_sunab.csv` / `05_sunab_R.json`：Sun & Abraham (2021)（对照 R `fixest::feols(... | sunab(g, t))`）
  - `16_bjs.csv` / `16_bjs_R.json`：Borusyak, Jaravel & Spiess (2024)（对照 R `didimputation::did_imputation`）
  - `20_bacon.csv` / `20_bacon_R.json`：Goodman-Bacon (2021)（对照 R `bacondecomp::bacon`）
  - `10_honest_did_R.json`：Rambachan & Roth (2023) FLCI（对照 R `HonestDiD::createSensitivityResults`）
