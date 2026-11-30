# S02b1 纯用量快照与持久化

只改 `apps/gateway/src/usage.ts`、`apps/gateway/test/usage.test.ts` 及本证据目录。contract、worker、circuit、HTTP、Web由主任务维护，本切片未改；没有模型请求、凭据读取或预算owner改动。

## 已实现

`UsageStore(workspaceRoot,onChange?,now=Date.now)`：

- `beginTurn(threadId,turnId,timing)`、`updateTiming(threadId,timing)`、`updateContext(threadId,turnId,rawCodexUsage)` 返回boolean；成功持久化且语义变化才true。首次context可先于同turn的权威begin；重复真正begin不重置计时。新回合之后拒绝旧回合context/timing。
- `read(threadId)` 返回快照或undefined（确实从未观测）；`list()`返回线程快照数组。返回值和callback均为副本，不让外部修改内部状态。
- 原始Codex字段missing/null→null，实际present零可保留；负数、字符串、非整数、非有限数和安全整数溢出均拒绝。compact上下文数值无需满足input+output=total。
- Codex上下文与消费分栏，消费始终unknown/null/complete=false；不把107或2085当实际消费。磁盘中伪造provider_reported记录也不采纳。
- 工作区根usage目录内按安全threadId保存；新目录0700，临时文件0600、同目录rename原子替换；写入前fsync文件。失败清理仅本次创建的临时文件，原历史不覆盖，未知状态回调且不抛进普通研究。
- 不跟随根本身、usage目录或快照的symlink；坏schema/损坏/目录被普通文件占用均显示unavailable。读取上限64KiB，来源字段按白名单归一，不记录正文或原提示。
- 正常有效文件revision跨重启单调。重启遇到running/waiting只把阶段标unknown、保留已经观察到的活动/等待累计，不加停机时长；unknown成功持久化后不反复增加revision。首次恢复写失败会继续重试恢复，不能被后续context带回running。

计时只保存Monitor提供的数值，本模块不另建时钟累计或研究状态机。`now`只用于快照时间与恢复观测时间。已有ended不会被普通timing更新带回running。

## 红绿

- `red.log`：起始stub 2通过/14失败；不是用最终测试倒推红例。
- `green-attempt1.log`：16通过/0失败、142断言。
- `red-boundaries.log`：新增4个边界后16通过/4失败：context先于begin、恢复写失败后重试、dangling目录symlink、目录失效后list丢已知线程。
- `green-boundaries.log`：20通过/0失败、161断言；真实只读目录阻断写入，原文件字节与无临时残留均有检查。
- `types.log`：两文件及其contract依赖，strict类型检查exit0。`source-pin.json`保存受测源码和契约pin。

对抗验证：坏输入确实拒绝且文件不变；旧回合/重复/外部修改不串线或重复计数；损坏、符号链接、写失败和恢复失败组合均保持原历史与未知消费。订阅回调抛错也不撤销已持久化快照。

## 明确的故障边界

独审 `recording_review` 实证并由主复核：先保存有效rev2，再把唯一文件改成坏JSON，新进程无法从坏文件恢复原counter，unavailable可能从rev1起。见 `corrupt-revision-boundary.json`，原文件保持损坏原字节，没有伪造计数或另造日志。

主已确认由集成契约处理：workspace/boot resync换代清旧投影，拒绝旧HTTP代次；当前代次的unavailable必须强制显示unknown，不能因revision较小而保留旧available。正常available仍只接更高revision。**单调保证适用于有效存储，不能宣称任意损坏后可恢复旧counter。**

本切片未验证Web上述接收规则、Gateway集成、真正进程退出恢复及真实Provider；这些由后续切片负责。这里不声明S02b整体完成。

技能：test-driven-development、systematic-debugging、verification-before-completion。独审子代理：recording_review。
