# S04b2 PF 实际拟合观测

两个新增目标已独审并精确接主树。作者9项/21子例通过，独审3项/7负控，Root入口组合最终6项/2子例通过；精确pins见本目录integration.json及s04b2-managed-execution-20261114/integration-final.json。

三类对抗：独立NumPy无截距/双聚类/频数权重oracle(118物理/N297、12/10组、df9)；错X/第二聚类/权重/截距实际对象漂移真拒；非法输入在native前拒绝、恶意列名零执行、原data/spec不变。普通列安全双射，全来源与真实used位置不从index/N猜。

观测仅fit时快照，不给可变native对象跨时间认证；Root固定入口立即对extracted核保存值。统计N与物理N分开，原v2语义不改。独立数据/样本/数学一致性不证明研究识别成立。

作者 .cache/s04b2-managed-fit-impl-20261114/source/.evidence；独审 .cache/s04b2-managed-fit-review-20261114。Gateway私有回执/严格D3/真实Provider尚待。
