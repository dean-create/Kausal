# S04b2 nullable 多源血缘

主树已接纯编码helper与测试两个新增目标，精确SHA/命令/原日志见 integration.json /targeted.log。Root实际9 passed /52 subtests /0 failed（0.403s）；作者新旧相关46/393，独审3项及7个错误组合实际拒绝，31基线无漂移。

- left/right/outer和三源连续outer保留完整来源tuple与显式缺席；重复单侧ID不等于重复完整tuple。
- 重排只改ordered hash；换来源/namespace/缺席/声明改变摘要；子样本tuple key稳定。
- 错namespace、非规范/越界坐标、全缺席、重复tuple实际拒绝；不从index/attrs授证。

旧helper/v2结果语义未改。本纯函数不证明来源真实或执行获批；完整原ID映射仍须保留，固定runner/PF实际used样本绑定下一片。独审首轮错误缺席计数期望已按实际tuple修正，仅改审查夹具，原失败保留。

作者 .cache/s04b2-nullable-lineage-impl-20261114/source/.evidence；独审 .cache/s04b2-nullable-lineage-review-20261114。无Provider/Native/wholeGate/私有Excel/commit/push。
