# `/eval/` 局部规则

仓库根 `/eval/` 现已整体升级收口为唯一实证计量评测基准 **`eval/KausalBench/`（KausalBench-120）**，详细约束见 [eval/KausalBench/AGENTS.md](KausalBench/AGENTS.md)。

- 严禁触碰 `killstata_harness/evals/` 内部冻结区。
- 严禁修改根 `data/` 下 23 份只读原始数据集。
- 严禁在优化 `killstata_harness/` 产品代码时读取 `eval/KausalBench/cases/holdout/` 或 `eval/KausalBench/oracles/holdout/`。
