# S04a2c Statsmodels原标签实际应用

数组OLS的const与formula事后robust的Intercept/x曾被保存为x0/x1，red.log保留3个失败。只修标签来源：params.index优先，其次长度一致的model.exog_names，无/错长时沿旧匿名fallback；不改统计方法/数值/推断，writer仍1。

Root先核28源0漂移、7候选pin/独审pin后精确应用两文件，见actual-apply.json。实际定向49通过、46子例、1预期旧秩亏warning（actual-targeted.log）；独审同49及额外3通过，优先级反向变异确定1失败，见independent-review/。三类对抗：原名/优先级；缺失/错长fallback；coef/SE/t/p/CI/vcov/df/nobs/use_t和JSON/CSV字节不变，旧v1空/重复标签保留。无真实Provider调用。

LM改动单独独审/串接，之后统一跑公开Python；以上不是组合回归、v2 producer或来源认证。执行root，独审s02_budget_design；技能systematic-debugging、test-driven-development、verification-before-completion、requesting-code-review。README.md保留隔离候选阶段，实际状态以本文件为准。
