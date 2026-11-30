# S02c 原始消费、实验准入与生命周期

状态：当前源码同源本地门禁通过，但一次60s测试超时仍未定位。真实Provider0；真实10M owner/批准grant未初始化。所有运行是本机合成fake，不能作为DeepSeek能力/研究有效性或账单验收。

## 当前行为

- Adapter原始终态消费与Codex上下文分开；普通消费按已认证身份绑定requestId→原Worker，持久事实去重，缓存/reasoning不重复相加。fresh/legacy、迟到、重启pending与coverage gap分别处理。
- Web显示本轮/累计及输入输出/缓存明细；缺usage为未知。后端计时保留，恢复不靠前端累加。普通统计失败不阻断研究。
- 实验使用独立fail-closed owner/accounting。可信factory绑定固定计划控制目录、清单、批准、源码/评分器/完整case文件及预设回答；每次请求前复核，未知停排，在途消费仍结算。详见[工厂证据](../s02-experiment-factory-20261113/README.md)及纯owner/Adapter证据。
- 六个旧真实开发入口先拒绝，run-one/all也须有效清单；未批准0key/0fetch。测试child显式传no-env-file；Bun调用方仍必须使用文档规定命令，代码无法阻止进程启动前预加载。

## 红例与针对修复

1. 旧入口提前读key、运行中批准过期/源码变化仍外呼：独审原5红→5/0，runner/factory/CLI32/0/126；在途过期仍记账。
2. 身份缺失被忽略后误显示完整：identity-gap-red两红→实际13项合并通过；持久gap不分摊消费、不被重启洗白。未知之后新thread独立统计。
3. fork返回前context已建投影，新fork累计一直unknown：独立确定性红与实际间歇红保留；只允许Core成功创建且纯context投影建立fresh，旧Core/raw/gap仍拒。原红＋纯测试39/0/371，实际13/0/80。
4. ACK与completed同次派发，await恢复后复活active：ack-completed-red保留4/1，复用endedTurns单点guard；4文件相关15/0/97，独立原红1/0。该缺陷尚未证明导致下述60s超时。

## 已运行与证据边界

- 固定Codex0.166协议：并发线程、429重试、自动compact、resume无旧调用重放，3/0/48；Adapter相关44/0/225，19源0漂移，见identity-first与adapter-related。
- Web原3/17红→17/0；输入输出/缓存明细原2/19红→19/0。浅深色375px/axe各20/0，截图人工检查见visual-check.json；fork修后用量19/0。原红不删。
- 首次整门禁537/0、Python347/23warnings/639subtests、eval-runner55/0，1270源0漂移，保存在prefork-gate；它未捕到fork竞态，不能代替修后验收。
- 修fork后门禁538/1：experiment-budget.test整项60003ms超时，Python因前级失败NOT_RUN，1270源0漂移；保存在timeout-gate。单文件、auto-compact5000、邻接ready、160MB上传＋初始化前GC均未复现。**超时尚未定位，不能声称已修。** 当前仅为失败补白名单阶段诊断，不加超时或重试。
- 最终当前源码：TS540/0、63文件/239.88s；Python347/23warnings/639subtests/23.83s；eval-runner55/0/242断言；Web类型检查0。1270源文件前后0漂移。full-gate-result.json记录实际命令与退出码，FINAL.json为简表，run-gate.py.txt是执行器原文；这些绿色不证明此前60s问题已修。

最初integration-red把入站身份误以为会转发上游，该测试假设已纠正；随后正确3红确证未接raw消费。首轮fork fake又误选父历史marker，已修fixture选择最后用户marker，断言未放宽。相关日志保留，不当产品缺陷。

## 对抗复核与限制

错误/部分/中间usage不能补0或计最终账；错归属/迟到/重复不串线程；坏文件、symlink、inode替换、写失败和pending重启保原记录。统计假设单Gateway写者；全部持久写失败且普通研究继续后的漏记无法从旧文件重建，complete不是invoice证明，详见docs/provider-usage.md。

Goal仍active，S02d及S04–S12未完成。S04a1只在隔离副本准备，实际engine树尚未迁移；S02d能力默认值先做隔离二进制探针。没有发布或commit。

协作：s01_release_readiness、s02_budget_design、usage_lifecycle_review。技能：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review；原生浏览器验收沿用Playwright。
