# 普通研究的原始用量事实

`UsageStore` 的真实消费来自 Adapter 的原始请求观察，不使用 Codex 上下文或 outcomes token 数字，也不控制实验预算。当前实现假设每个工作区只有单个 Gateway 进程写统计。

## 归属与完整度

- Gateway 在认证后核对线程归属，开始时绑定 requestId 与原 Worker，结束沿同一绑定。统计库不猜 active，也不凭 finish 创建未观察过的请求。
- Core 创建/分叉成功后才注册 fresh；分叉不搬入父线程的历史消费。旧线程的新回合可报告已完整观察的本轮，历史累计仍未知。
- completed/incomplete 且严格 raw usage 校验通过才计数。input+output 是 total；缓存和 reasoning 是子项。缓存细分缺失仅令缓存汇总为 null，不否定已知总量。
- pending、流失败、缺字段、冲突及恢复时未结请求保持未知。当前回合由 Core beginTurn/计时选择；旧回合迟到只补其原始事实和累计。
- `complete` 仅表示已被可信观察器归属并成功持久化的请求事实具有完整覆盖，不是 Provider 账单或所有可能外呼的完备证明。

## 覆盖缺口

无法归属的已认证请求不分配给某个 active 回合。绑定层对确定受影响或可能受影响的既有线程记录 `coverage_gap`：该线程消费此后始终 unknown/complete=false，重启、新回合或后续已知请求均不恢复完整；原始事实与计时保留。缺口之后新创建的 Core 线程可独立建立 fresh 覆盖。

普通统计失败不阻止研究。如果持久化 start、finish 及缺口标记全部失败，而研究仍产生外呼，停机后仅凭旧文件无法证明漏记不存在。这是不可恢复的证据边界，不能因此声称账单全量已核对；实验预算的强制停止由独立 accounting 承担。

## 文件与失败

原始事实位于 `usage/<thread>.provider.jsonl`，只存身份、元数据指纹、状态和计数，不存消息、密钥、URL、正文或自由错误说明。该文件是统计证据，不是预算账。JSON 快照仍为可恢复投影；读取会按 raw 事实核对消费。

每文件最多 16MiB、100000 条记录，单行最多4096字节；达到上限报 unavailable，不截断历史。读取使用同一有界 FD；拒绝符号链接、坏行和未知版本；追加前核 inode/size，fsync 后发布快照。读写失败保留原文件、关闭本次 FD，并把统计降为 unavailable。它不提供 OS 文件或网络隔离保证。
