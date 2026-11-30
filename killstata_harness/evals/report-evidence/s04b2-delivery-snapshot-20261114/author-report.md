# S04b2 首片：正式交付冻结一致性

候选已pin，未改主树；Root独审/串行应用待做。目标仅三文件，完整前后SHA、patch SHA见`pin.json`，原源码见`before/`，最终目标见`final/`。HEAD `71d56ba82ecc959228708637109bf15b588662d3`，不冒称干净树。

## 改动与原因

1. `createDelivery`先完整冻结 requested/entry/support，再将同一 snapshot 的输出视图传给 `assessDelivery` 与 `reproduce`。保原`root`账本和`inputs`，不复制账本、不造研究状态机。
2. 共享`copyOutputSnapshot`用64KiB缓冲从同FD读、写、hash；核inode/尺寸/mtime/ctime/mode与最终路径。读取中改写、替换、文件/祖先链接均拒绝；没有新增普通产物大小上限。复现复制后再比冻结程序hash，不再读live输出。
3. 独占本次交付目录，清单完整写成后以exclusive hardlink末发布，失败只清本次拥有的目录。旧list/read/public函数签名、公共manifest数据结构未改；原zip/下载流程回归通过。

## 真实红与验证

- `red-business.log`：原核对读live路径；`red-observed.json`补核实际冻结结果dependent=z而ledger matched=true，SHA与manifest本身一致。因此不只是静态TOCTOU猜测。
- 同日志：代码A已冻结后，受控改live入口/support为B，真实Python Exec实际产生`entry=B;support=B`。`green-business.log`同两例变为2/0/13断言。
- `targeted.log`：新增8/0/81。包括反向错误快照拒绝、>2MiB及空文件hash、路径拒绝、读取中4类变化、快照程序篡改0执行、写入/发布失败保旧交付和过程文件。
- `regression.log/json`：一次相关命令 `bun --no-env-file test ./apps/gateway/test/delivery-snapshot.test.ts ./apps/gateway/test/delivery.test.ts ./apps/gateway/test/ledger.test.ts`，57/0/302、36.80秒。原两文件使用真实Gateway/Codex/既有research-repro沙箱＋127假上游；正常重现/输入拒写/拒网络/旧包读取均通过。日志仅有现有Codex deprecationNotice，不影响断言。
- `strict.log/json`：Gateway生产源码＋新增test strict类型检查exit0。
- `source-drift.json`：初始1149文件除两生产目标无变化；`main-target-drift.json`：主树两目标仍原baseline。初次测试缺`.cache`的fixture ENOENT单列`setup-missing-cache.*`，纠正后才保业务红。
- 实际进程检查仅见检查命令自身，无本cut遗留Codex/Bun子进程。测试tmp位于own source/.cache/tmp，CLI复用现有只读依赖引用，无安装。

## 三种可能失败方式与对抗审查

| 可能失败 | 验证与结果 |
| --- | --- |
| 核对A但交付B；冻结A但执行B | 两项原业务红已复现；同例修后绿，实际Exec读取的entry/support与冻结文件同字节；反向错误快照即使live变正确也拒绝。 |
| 读取时替换文件/祖先链接或同尺寸改写，hash与内容脱节 | 真实文件改写/rename/link在实际read边界触发，四种都拒绝；大文件与空文件manifest逐字节hash正控通过。 |
| 失败误清旧研究，或程序快照变了仍执行 | 路径/读取/写入/发布失败都保旧manifest/冻结文件/当前live；程序快照被篡改时exec计数0，无新交付。原沙箱输入拒写/拒网络仍通过。 |

本片没有改输入校验对外签名、权限档案或Provider凭据机制。文件内容仍为数据，不变为系统指令；`verification`保持unverified。

## 限制与下一片

这是同一份冻结输出/代码的一致性修复，不认证数据来源、实际主估计执行、研究识别或科学正确性，不完成D3。输入当前仍链接live原始inputs且`hashInputs`仍在原路径读取，受管run receipt与输入源冻结必须下一cut设计/实现；`reproduce`现有finally清运行目录的证据保留问题也保留，不顺手改生命周期。可信宿主仍能改私有交付目录，未宣称OS不可变存储。未跑wholeGate、真实Provider、Web可视化、其他平台；旧主目录23fail未重跑。

使用skills：systematic-debugging、test-driven-development、verification-before-completion。未调用MCP或新subagent。记忆只复用“真实复现与静态风险分开、技术复现不代表科学有效”的边界，当前结论均读/跑当前源码得到。
