请使用 `moderation_het.csv`（因变量 `y`，核心自变量 `x`，连续调节变量 `mod`，分组哑变量 `group_high`，控制变量 `ctrl`）：
1. 将 `x` 与 `mod` 分别去均值中心化得到 `x_c = x - mean(x)`、`mod_c = mod - mean(mod)`，构造交互项 `x_c_mod_c = x_c * mod_c`，运行 HC1 稳健 OLS 回归 `y ~ x_c + mod_c + x_c_mod_c + ctrl`，汇报交互项 `x_c_mod_c` 的系数与 HC1 标准误；
2. 同时运行分组交互回归 `y ~ x + group_high + x * group_high + ctrl`（HC1 稳健标准误），汇报 `x * group_high` 的组间差异系数及双侧 Wald 检验 p 值。
