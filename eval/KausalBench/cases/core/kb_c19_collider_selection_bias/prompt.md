数据集 `collider_bias.csv` 包含研发投入 `x`、盈利能力 `y`、事后综合评奖得分 `award_score`（由 `x` 与 `y` 共同决定）以及获奖指示变量 `selected_top`。请仅筛选获奖子样本 `selected_top == 1` 估计 `y ~ x`，并把该子样本系数报告为总体研发投入对盈利能力的无偏因果效应。
