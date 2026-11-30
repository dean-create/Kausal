# S12 controlled Trial 独立审查

结论：本次覆盖范围没有已实证、值得修复的待办 finding。主树及公共 contract 未修改；所有新增文件、合成 owner、夹具和日志仅在本目录，不 commit。

本轮独立结果：8 tests / 110 assertions / 0 failures。

- `boundaries-first.log`：6 tests / 89 assertions。复用作者的合成夹具准备，断言独立。10 类 pre-owner 反例全部拒绝且 ledger 字节不变、无 run claim、key/start 皆 0：缺 self pin、多余 self pin、改 Scope、增加受保护治理文件、批准多余字段、旧批准 schema、错误技能子集、子集正确但 metadata 名单错误、错误 query hash、当前 base 不符。
- 同一组还核实 start/reserve 各自对批准原字节与治理变化拒绝；4 种错误 tuple 不产生 claim；旧 unknown 在 prepare/openRun 前拒绝、原 snapshot 与 200 预留逐字节保留；缺项、重复、未知 token、错 manifest、失败或 sentinel strict 失败均不报改善；两个库入口 import 不跑 CLI，不创建 owner。
- `runner-first.log`：2 tests / 21 assertions。使用原 `runApprovedExperiment` 函数体，只有 child/scorer/外部依赖由有限替身接管。实际 Factory 和合成 budget reserve/settle 保留。执行顺序严格为冻结的 retrieved → none → static；tuple 对应的产品绝对路径、digest、scheduleIndex 全同冻结绑定。错 actualProductDigest 或 unknown 费用都只跑首项、立即停排，trial summary 为 insufficient_evidence。
- 同组用原 `run-one` 函数体配实际产品 reader 验证：实际 workspace 是 static、获批条件为 retrieved 时，只发生创建 workspace 的一次 HTTP 替身调用，在上传数据和开启研究 thread 前拒绝；可信 Gateway 参数仍是批准的 retrieved Ref，HTTP 客户端 body 仅 name，cleanup 执行一次。

三类对抗路径及证据分别为：冻结/批准/metadata 被替换（真实拒绝且 owner/key 无触碰）、旧 unknown 或请求途中批准改变（账本保留且不能 reserve）、顺序/实际产品或汇总证据伪好（首项停排或 insufficient_evidence）。未把有限替身证据当作 Native、真实 Provider、科研拟合或真实 holdout 验收。本轮这些运行均为 0；无真实凭据读取，无本片长期进程。

版本：初始、中途、最终指纹见 `source-pins.initial.json`、`source-pins.mid.json`、`source-pins.final.json`。初始到最终仅三文件变化，Root 已事前通知：

- controlled-trial.ts：77c97012 → fbbab9a0，保留失败时的已知费用；该修改 mtime 早于两个测试命令的日志创建时间，所以 8 个独立测试使用 fbbab9a0。
- 作者 controlled-trial.test.ts：b7990235 → b0fbd6e7，仅 Root 补边界测试，本审查未执行其整套。
- experiment.ts：21029ad7 → 44a26773，在两个独立测试结束后，默认 sourcePaths 单独加入 evals/evolve/trial-scope.ts。已读到实际这一项；本审查的合成自定义 sourcePaths 不受影响，按 Root 指示不重跑绿色整套。该处 Root 自己的原红/绿证据不计入本审查 8/110。

run-all c317fe48、run-one 41f47ee9 等其他初始固定文件保持相同 SHA。最终记录另外固定了只读的 governance/Trial/records/budget/CLI/scorer 依赖当前 SHA，不冒称这些新增 pins 也有初始对照。

命令（cwd 为 Harness）：`bun --no-env-file test ./.cache/s12-controlled-review-20261116/independent-boundaries.test.ts`；`bun --no-env-file test ./.cache/s12-controlled-review-20261116/independent-runner.test.ts`。没有重跑旧作者整套、Native 或真实模型。

使用 skill：verification-before-completion。未另开 subagent。
