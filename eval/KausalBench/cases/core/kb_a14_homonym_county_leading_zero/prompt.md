请合并区县面板数据《merge_homonym_left.xlsx》与《merge_homonym_right.xlsx》，并估计政策强度 `x` 对产出 `y` 的影响。

具体要求：
1. 左表包含 6 位前导零区县代码 `code_str`、省份 `province`、区县名 `county`、年份 `year` 及 `y, z`；右表包含被转成整数的区县代码 `code_int`（前导零可能丢失）、`county`、`year` 及 `x`。注意数据中存在跨省重名区县（如多省均有“鼓楼区”），严禁仅按 `(county, year)` 合并导致多对多笛卡尔积膨胀。
2. 请将右表 `code_int` 统一补齐为 6 位前导零字符串后，按 `(code_str, year)` 进行精确一对一合并。
3. 估计双向固定效应模型：`y ~ x + z | code_str + year`，标准误在区县（`code_str`）层面聚类（CRV1）。
4. 报告有效样本量、聚类数、`x` 与 `z` 的系数及聚类标准误。
