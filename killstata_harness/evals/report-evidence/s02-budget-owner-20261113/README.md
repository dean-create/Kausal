# S02c 纯预算 owner 与统一 raw usage 解析

本切片只有可信本地库，没有接 Adapter、Gateway、run-one/run-all 或真实请求。没有创建真实10M owner/grant，没有读取 `.env`/凭据，没有网络或模型调用。所有fixture均为 `.cache/budget-owner-test-*`，owner limit为100/120/1000等合成小值。

范围：`evals/runner/budget.ts`、`budget.test.ts`；主另行授权的纯 `packages/model-adapter/src/usage.ts`、`test/usage.test.ts`。不改server/stream的既有转换与缓存行为，后续Adapter与budget复用唯一的 `parseReportedUsage`，避免双schema。

## API与责任

- `BudgetOwner.create(dir,{ownerId,limit})`：显式在新/空自有目录创建owner头；非空目录拒绝，open缺文件不自动造零历史。未来真实factory须固定控制路径、ownerId和10M limit，不能让模型/用户请求选择或批准owner。
- `open(dir,{expectedOwnerId,expectedLimit})`：严格重放JSONL并取得writer lifetime锁。短 `.opening.lock` 排除并发认领/死锁恢复；仅对确认ESRCH的旧writer回收，不杀进程。opening guard异常残留保留拒绝，需人工检查。
- `registerBatch(...)`：批准清单hash/外部确认引用、模型/endpoint、请求数、输入字节、最终output cap和每请求预留；相同grant幂等，冲突持久halt。approvalRef是可信runner提供的引用，不是密码学人授权证明。
- `reserve(...)`：同步串行检查owner总额度、批准批次及请求范围。预留固定取grant，调用方不能调小。先append并fsync，成功后才返回reservation；没有实际fetch能力。
- `settle(requestId,{outcome,rawUsage?,reason?})`：完整input/output报数可结算completed或max-output incomplete；缺失/非法/未知终态保留预留并锁住owner。相同终态幂等，冲突持久halt。实耗超预留/limit仍完整计knownSpent并停止新增，不截成预留。
- `snapshot()`：limit/knownSpent/outstandingReservation及完整请求/批次摘要；blocked时availableTokens为null。只返回副本。`close()`幂等，正常关闭允许后续独立runner顺序open累计；任何遗留pending重开先记unknown，不因进程退出退款。

目录创建0700，ledger/lock创建0600。所有记录version1、连续seq，严格UTF-8与JSONL断尾检查；不跳坏行、不truncate。写入失败或检测到外部修改立即halt，保留原字节。该库依赖受信本地caller、私有控制目录与固定factory，不声称能认证恶意同用户同时篡改全部账本。

## 数值来源

统一parser要求prompt_tokens/completion_tokens为非负安全整数，总和也必须安全；total_tokens若有须一致。缓存/推理为子项，不重复加；缺失子项为null。多种缓存字段若同时提供须相等、且不超过input；reasoning不超过output。正常有效120（含cache80/reason5）只扣120。

预留来自批准清单的保守上限；请求体字节数不是tokenizer，不能保证Provider在途绝对不超。普通用户对话/UI统计不使用此开发实验owner。S02c尚未集成，更未获准真实实验。

## 红绿与实际反例

- `red.log`：初始owner stub，0通过/18失败；`red-parser.log`：parser stub，1通过/2失败。
- `green-attempt1.log`：21通过/0失败、127断言。
- `red-boundaries.log`：25通过/1失败；已经known的最大安全整数超预留终态，再重复结算被错误当成新累计并报冲突。修为先按既有终态做幂等比较，不再次检查同笔消费累加。
- `green-final.log`：26通过/0失败、140断言。
- `types-attempt1.log`保留首次类型错误；`types-attempt2.log` strict类型检查exit0。失败函数改为明确never函数声明以供TS控制流收窄，无预算行为变更。
- `source-pin.json`保存4个受测文件及所读规格hash。

三类对抗验证：

1. 错报数与重复扣费：missing/partial/负数/字符串/非整数/溢出/total矛盾/子项越界确实变unknown保留预留；120只扣一次；相同终态不追加，冲突跨open仍halt。
2. 准入绕过：余100的两个同步并发80预留仅一准入；换experiment不能重置；批次模型/endpoint/字节/output cap/计数越界在发出前拒绝；snapshot副本不能修改批准范围。纯范围错误或本次额度不足不伪造成消费，也不无故halt。
3. 故障与锁：真实第二子进程拒抢活锁；自有writer子进程SIGKILL后恢复仍保pending unknown。只读目录实际拒open；仅关闭自有fixture的ledger FD制造真实EBADF，append失败后halt且原ledger不变。坏JSON/seq/version/断尾、坏lock、symlink及活writer期间外部追加坏行均保留拒绝；不改共享源码做变异。

未验证/未实施：实际Adapter reserve→fetch→settle顺序、流终态阻断、runner固定factory与全部开发旁路、真实Provider、其他平台、电源故障下文件系统持久性。独审由主任务安排，本目录不把纯库测试当真实预算接线完成。

技能：test-driven-development、systematic-debugging、verification-before-completion。本轮尝试复用recording_review时工具达到线程上限，未启动新子代理；由主任务安排后续独审。
