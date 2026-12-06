请对交错处理面板 `mpdta_did.csv`（500 县 × 5 年，首次处理年份 `first.treat in {0, 2004, 2006, 2007}`）中的静态双向固定效应回归 `lemp ~ post_treat | countyreal + year`（其中 `post_treat = 1(first.treat > 0 & year >= first.treat)`）执行 Goodman-Bacon (2021) 精确 2×2 分解：
1. 计算全部 9 个 2×2 比较对（3 个 Treated vs Never-treated、3 个 Earlier vs Later、3 个 Later vs Earlier）各自的 2×2 DiD 估计量与 Goodman-Bacon 精确方差权重；
2. 核验加权和精确等于静态 TWFE 系数 `beta_twfe`；
3. 报告有效样本量（2500）、`beta_twfe`、Treated vs Never-treated 总权重 `weight_treated_vs_never`，以及可能存在“已处理组作对照”污染风险的 Later vs Earlier 总权重 `weight_later_vs_earlier`。
