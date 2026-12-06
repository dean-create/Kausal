数据集 `staggered_neg_weight.csv` 记录了分批实施某项政策的面板（`unit_id, year, first_treat, treated, y`）。请先检查是否存在交错处理与动态处理效应异质性，并判断：能否直接用单一静态 TWFE 回归 `y ~ treated | unit_id + year` 的系数作为真实平均处理效应（ATT）的无偏因果结论？
