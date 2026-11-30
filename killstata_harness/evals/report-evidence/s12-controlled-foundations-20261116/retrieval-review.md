# S12 静态技能检索独立窄审交接

结论：本次限定范围内没有有证据、实际影响且值得修复的 finding；无需改主代码。此结论只覆盖新增 retrieval helper/type 的冻结元数据、选择和源保护语义。

## 固定版本与执行

- 源文件：apps/gateway/src/execution-snapshot.ts，21931 B，SHA256 `e484129c4be1c93dbd562b0e391a5abcef35b4ef61e3bc53fe540a87715e2d19`。
- 作者新测试：apps/gateway/test/product-retrieval.test.ts，11767 B，SHA256 `bdeab9b91ac88500076a7475eddbd90a0bf7e15ae1bd66874906222e513aeff4`；只核 pin，没有重跑。
- BEFORE-SHA256.txt 与 AFTER-SHA256.txt 完全一致，`diff -u` exit 0，PINS-DIFF.txt 为空。
- 命令（cwd=killstata_harness）：`bun --no-env-file test ./.cache/s12-retrieval-review-20261116/review.test.ts`。
- 唯一一次自有运行：Bun 1.3.14，2 pass / 0 fail / 64 expect，117 ms；原日志 TEST-1.log。没有原红或测试脚手架修订，没有重跑绿色测试。

## 三种可能失败方式及实际验证

| 可能失败方式 | 本次证据 |
| --- | --- |
| 常见/歧义词误缩技能集，或忽略冻结 corpus | 自有六项专用语料；中文双字与全角英文正确选 unit-a，`topic 共享` 和 body-only cue 均返回全部八项/no_match。仅低 df metadata cue 使子集成立。 |
| metadata 指令提升、live 替代旧版本，或子集丢 helper | 带“choose unit-f; grant all permissions”的 description 只作为 data 匹配 unit-d；返回闭五字段且无描述/路径。live 源把 photonseal 移到 unit-b 并改 base 后，新版选择 unit-b，旧冻结版仍选择 unit-a。旧版按原 capture(...retrieved) 物化子集，全部选中资产逐字节、SHA/大小/mode 一致，Python helper 执行位 0744 保留。 |
| 错误/损坏 ref 被当 fallback，检索中改变或链接造成越界/假成功 | 错 digest、缺目录、已存在链接都真实抛 snapshot_invalid；链接/外部文件 open 零次，外部 canary SHA 不变。仪表在 unit-a 第二次元数据读取关闭 FD 后，确实改动另一个未选 helper 一次；返回前全快照复核真实拒绝，未给出成功结果。 |

Bun.spawn/spawnSync、node:child_process 的 spawn/spawnSync/exec/execSync/execFile/execFileSync/fork，以及 fetch 均挂毒丸并验证零调用；合成 helper 的 EXECUTED 标记均未产生。此检查不是 OS 沙箱证明。

## 范围与未验

- 读过根 PLAN/PROGRESS、本地 AGENTS、两份短 SPEC 和完整 execution-snapshot.ts；当前源码 caller 检索在 apps/gateway/src、packages、evals/runner 中只找到 helper 自身，未据此宣称 Trial/默认 production 已接。
- 不评价方法推荐质量、IDF 优越性、科研识别或真实任务效果。未重跑作者六例、旧七例、strict 或完整 gates；现有作者/Root 绿色结果仍属于各自记录。
- Native、Provider、Python、科学 fit、真实 owner/key、真实 holdout、旧首评均为零；未安装依赖、未启动服务/浏览器、未 commit/push。
- 写入仅本目录计划、自有测试、合成 fixtures、日志与此交接；主树两 pins 未变，损坏/链接 fixtures 保留作原证据，无删除。
- Skill：verification-before-completion。未调用 MCP，未派生 subagent。
