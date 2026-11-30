# S09 A1：父产品精确克隆与未发布独立工作区

2026-11-15。仅内部准备能力已接主树；完整研究分支、Native新thread、HTTP/Web与缓存未接，不作为S09完成。

- `cloneProductSnapshot`验证父canonical清单和预期digest，再独占复制同字节/模式/摘要；不读live默认源。原snapshot函数不改，只追加41行。
- `stageBranchWorkspace`取父actual thread的原约定，child developer路径由可信生成器重建；历史模板差异明确`templateEquivalent=false`。不复制auth/config/history/usage/ledger/answers，不继承批准，不发布workspace索引。
- 草稿失败保留自有目录；没有成功索引，不能被普通workspace列表读成成功。后续A2须绑定精确completed v2 run/resultSHA、固定basis和白名单来源副本，再建新Native thread与创建动作、末尾发布。

## 实际验证及原失败

- Root新模块缺失原红：5 fail，见`.cache/s09-workspace-20261115/red.log`。clone候选缺export原红5及候选17/160另保在`.cache/s09-product-clone-20261115/`。
- 初次主树相关组合22/228通过，原日志`main-before-review.log`保留。限定strict首次报新test fixture nullable类型3错，见`strict-red.log`；显式验证fixture的固定digest非null并收窄后通过，没有放宽类型或断言。
- 独审实际3 pass/1 fail/48断言：准备中把child.outputs换为parent.outputs链接后，函数仍返回草稿，后续写确实覆盖合成父文件；索引始终未发布。原红及观察保留，见`.cache/s09-workspace-review-20261115/review-first.log`、`child-link-observation.before-fix.json`。
- Root先新增失败回归再修：原实现对首个子目录置换仍返回成功，见`child-directory-red.log`。修复只把原六个创建目录全部保存身份并末尾逐一复核，无链接且dev/ino保持。
- 最终主树：`bun --no-env-file test ./apps/gateway/test/branch-workspace.test.ts ./apps/gateway/test/product-clone.test.ts ./apps/gateway/test/execution-snapshot.test.ts` → **23 pass / 279断言 / 0 fail**，`main-gate.log`。十组合目录替换均实际拒绝。
- 最终限定strict同四目标文件exit0，`strict.log`。未重复完整套件。
- 独审只重跑自己的原失败例一次：**1 pass / 3 filtered / 4断言 / exit0**，未返回草稿、父文件仍`PARENT-ORIGINAL`，四文件SHA稳定。完整[独审](../../../.cache/s09-workspace-review-20261115/REVIEW.md)。

## 三类失败方式与证据

1. 共享文件或子目录假隔离：父子/两个child同名写独立，产品副本inode不同且nlink=1；inputs/outputs/deliveries/repro/home分别被换链接或新inode目录十组合均拒绝，父原字节不变。
2. 偷读live版本或复制私有权限：独立合成父源与live技能/约定改成不同内容后，child仍匹配原product及actual thread约定；auth/config/history/usage/ledger/answers/thread记录均不存在于副本。
3. 错源/漂移/半成品误报成功：错scope/未知legacy/坏digest/链接/复制中改内容、manifest、同字节换inode、文件集合变化均拒；失败草稿无workspace.json，不列成功，错误不泄私有路径或canary文本。

以上为本地文件和程序证据，不声称OS强隔离、完整跨进程攻击证明、研究有效性或真实Provider验收。新Native/研究Python/远程Provider/真实owner写入均0；未接触token.md或真实Excel。四目标文件与日志SHA见同目录MANIFEST.json。

使用skill：test-driven-development、verification-before-completion、systematic-debugging、requesting-code-review。subagent：s09_product_clone、s09_workspace_review。未调用MCP。
