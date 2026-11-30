# S09：文件隔离的研究分支与增量复算

2026-11-15（状态于 2026-11-22 对齐）；基于`.cache/s09-branch-design-20261115/DESIGN.md`及当前源码。A1/A2（来源/创建/HTTP/Web）、C（前缀与分支缓存 `prefix-cache.ts`/`prefix_cache.py`）与 D（分支比较 `branch-comparison*.ts`/`BranchComparison.tsx`）均已实现并有对应证据（见 `s09-branches-20261115`、`s09-native-history-20261115`、`s09-web-20261115`、`s09-prefix-cache-20261116`、`s09-branch-cache-20261116`、`s09-comparison-20261116`）。B 跨 scope 显式批准沿用与完整分支组合验收仍待；不把同workspace对话fork称文件隔离，不承诺跨CODEX_HOME复制Native会话。

## 基线与子工作区

- 首片从精确parentWorkspace/thread/completed v2 run/resultSHA固定BranchBasis：原spec/决定引用、输入/实际读法、完整preview/proof/ordered prefix、原code与product/实际thread指令、环境身份和所选冻结产物。缺证据明确unknown，不以最新文件补签。
- 独立新workspace及Native新thread，inputs/outputs/repro/deliveries/CODEX_HOME独占。只复制白名单固定输入/读法/代码及所选产物，不复制父Native history/config/auth/usage/凭据，不用共享可写inode或跨workspace链接。
- product取父不可变快照；约定取父实际thread原文。child developer路径由可信生成器生成，不把父绝对路径原样拼给child；父生成器版本无法核等价则显示差异、不自动沿用批准。
- 私有basis/action保原身份/hash与独立副本；最后发布workspace索引/branch记录，取消或复制中改源不列成功。父活动输出不改；切回原版本是导航原冻结run/产物。

## 用户动作与权限

- “沿用所选已确认方案创建独立分支”必须展示完整基线摘要/版本并由用户明确操作，只创建、不隐式启动模型或估计；普通复制只带事实。
- 保存认证用户创建action的clientActionId、所见basisSHA、原决定引用、沿用范围与child IDs。父决定、缓存或research_state不是自动跨scope批准。
- child实际preview和binding重新生成，逐项与基线核等价；仅ID/可信路径变化不算研究实变。后续由共用批准来源解析器核“真实action→原决定→basis→child绑定”，不能复制父ledger或伪造Native问答出处。
- 原用户主卡路径保持；改样本/步骤顺序/缩尾/单位/变量/控制/权重/FE/聚类/推断、输入读法或计算实现时展示完整新方案+真实差异并确认一次。Plan、取消、旧RPC/迟到回答不授执行权；实验owner/unknown预留不因branch重置。

## 依赖与缓存

- 复用现有真实preview prefix/proof；首版缓存须有可验证物化frame，不能把prefix hash当已有计算缓存。
- 缓存键绑定原input bytes/有效read spec、有序前缀/直接输入proof、engine codeDigest/当前受信cache实现、环境版本与实际参数；每一边界改变使受影响后缀失效。未知依赖重算，不自动修补假命中。
- 中间frame保typed值/dtype/lineage；缓存只读并以私有receipt和原SHA验证，模型可写内容的自述hash不认证来源。缓存命中不继承权限或科研状态。
- 父旧代码不支持缓存时完整重算，不偷偷用新helper冒充原版本；新代码能力在明确版本来源下验。拟合仅在实际样本/规格/code/env完全同源时才可复用其原身份记录，不改成child新估计。
- 比较以明确两run/SHA及原basis定位：规范参数/实际预览/样本交集与值差、具名beta/SE/CI/口径/失败原因。namespace或推断不可对齐就not_comparable，不凭同N判相同。

## 实施与验证

当前A1：`cloneProductSnapshot`只取完整父快照；`stageBranchWorkspace`固定原thread约定并重新生成child路径，旧模板差异显式标记，不复制批准/凭据/Native、不发模型请求、不创建workspace索引。主树23项/279断言与限定strict通过；独审复现的子目录被替换仍返回成功已用全部子目录原身份复核修正。此primitive只提供内部准备，完整创建由A2负责。

当前A2：`inspectBranchSource/copyTo/readBranchCopy`固定完整v2基线、白名单副本与可见事实JSON；`ResearchBranchService`绑定精确创建动作/原来源，独立新thread并最后发布索引，历史origin无parent依赖。原18/396、DEV4/16/strict0、两独审四P2闭合见[证据](../evals/report-evidence/s09-branches-20261115/SUMMARY.md)。复制总额含A1及metadata预留；取消等自有关闭，commit后temp清理失败不假报失败，旧failure不重建。Native原500以固定legacy+合法真实命名持久化修正，最终主树15/178/strict0、独审3/43，真HTTP空→本机假回复→完整非空→重启通过，[新证据](../evals/report-evidence/s09-native-history-20261115/SUMMARY.md)。旧paginated热线程不迁移；Web见下，后续B沿用批准/C缓存/D比较，创建事实不授执行权。

Web A2 与 C/D 模块已接入（参见 `s09-web-20261115/SUMMARY.md`、`s09-prefix-cache-20261116/`、`s09-comparison-20261116/`）；其中 B 跨 scope 显式沿用批准仍待补齐。

1. A固定basis/独立workspace/新thread：Root公共types与service，再HTTP；错scope/hash/链接/复制改源/超限/取消拒，真实双目录同名写互不影响，父字节/凭据不变。创建事务先固定来源，最后索引发布。
2. B action/原决定/child binding共用解析：事实复制不批准，显式同方案沿用不二次问，改聚类/前置单位只一整卡；Plan/旧许可/取消/迟到无fit/无交付。同步ledger/managed-run/D3与v1/v2兼容，不分散猜继承。
3. C真实中间frame缓存：公开四操作仅改末步，记录实际step/cache/fit调用；分别改source/read/order/值/code/env都需失效，删关键键mutant被抓，旧代码不可用明确fallback。
4. D Web“原规格→改一项→比较→切回”：同N错行/不可比/失败可见，375px/浅深色/产物；原冻结字节、父活动数据和同实验预算不重置。真实Provider另按适用授权范围冻结记录，不用fake替代。

建议错误code：branch_invalid400、branch_missing404、branch_changed409、branch_running409、branch_limit413、branch_not_applicable422、branch_failed503。clientActionId同body幂等/异body409；请求不能填绝对路径、代码、批准字段。建议bounds沿用code/product现限，basis2MiB/复制512MiB-4096文件/300s，超限明确拒，不声称目录就是OS沙箱。

三类主要失败：共享文件假隔离→A1本地双写/父字节与目录替换负控已做，实际Native权限/完整创建待；沿用事实伪批准→缺action/坏basis/新binding/迟到实拒待B；缓存缺依赖或比较误报→对应模块级测试已覆，完整组合回归仍待收口。不能以A1局部门禁替代整个S09验收。
