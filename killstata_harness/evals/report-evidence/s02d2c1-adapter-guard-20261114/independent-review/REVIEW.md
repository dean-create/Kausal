# d2c1 请求守卫独立审查

结论：在已冻结的两文件候选及本次限定离线范围内，未发现有明确实害且值得修复的问题。可以由 Root 核 pin 后精确接入；本审查没有修改真实源码或作者候选。未接 Gateway/Worker/ProbeTarget，不代表 Web 自检已接通或真实 Provider 验收。

## 范围与 pin

- 读取根 AGENTS/PLAN/PROGRESS、Harness AGENTS、docs/capabilities.md 尾部 d2c1 SDD，完整候选 server 与新测试，以及原 accounting/BudgetOwner 调用语义。
- candidate-pin.json：ca79cd2a803e446e64ad96add8b7edc93192e7142322b43ce7579f8d9e9bea44。
- candidate.patch：99339f73f8274fcf288d665d58dbbfa96358c838f80c16967bbca03ee9888289。
- server.ts：66d7684bec0c91d6799f48907be875093e9328bca0ec3532b34466aaaa28a298；request-guard.test.ts：7bc2e1cce68c0b686ec2e7f3f116beef4b4bda912a9e393432e965e9b7ebe251。
- before.json/after.json：18 真实 baseline、19 候选源、19 审查原副本全部无漂移；17 未改副本核对真实 baseline 相同，真实新测试路径始终不存在。作者元报告仅只读。

## 本轮实际验证

全部使用本机 Bun 1.3.14、env -i、自有 HOME，自有 cache 副本；无安装、CLI/Codex、真实 Provider、密钥或私有数据读取。命令和退出码见各 result.json。

- 原指定 7 文件只跑一轮，75 项全部通过。该轮同时包含两项新独立夹具，整体 exit 1：审查者错误使用字符串 input（当前转换器逐项解析并拒绝，尚未进入 guard），导致一项 400、一项等待超时；完整日志与夹具原版保存在 before-fixture-fix-*，不是候选失败。修正审查夹具后，仅补跑新文件，2 pass / 0 fail / 34 断言，见 independent-final.log。未重复原 7 文件。
- strict types 最终 exit 0，覆盖候选、7 个相关文件及独立反例。首轮唯一 TS2352 为审查者 fetch 替身缺 Bun 的 preconnect 静态类型；明确 unknown cast 后通过，原失败日志已保留。
- 作者四个单点变异在独有副本各跑一次：撤前 guard 得到 reserve 1 而应 0；撤后 guard 得到 HTTP 200 而应 409；撤 WeakSet 检查导致 reserve 2 而应 1；clone accounting 触发严格引用不同。四项均 exit 1 且命中业务断言，见 mutations-result.json 与 mutations/*/result.log。
- finite-error-scan.json 对实际运行日志核合成 secret/私有路径及 unhandled rejection，命中均为 0。

## 三类失效验证

1. 目标检查误准入或错误泄露：原永久测试实际拒绝 false/undefined/其他非 bool/Promise/同步异常/原生 async rejection，thenable getter 0 次执行，0 reserve/observe/fetch；true 两次同步检查及普通 wire 同时通过。另补后置 rejected 原生 Promise：先 reserve 一次，第二处返回固定 409，fetch 0，原 meta 仅 unknown 结一次，无原文 rejection。可信 typed 回调边界内不扩恶意 Proxy/跨 realm 框架。
2. 两个 await 窗口失效导致多发或伪造免费：原测试分别真实停在 reserve/started await，失效后 0 fetch、原 accounting/meta 一次 unknown、80 预留保留且停排；settle 持久后抛错仍固定 budget blocked，observe.started 抛错容错后仍检查。撤后 guard 和撤 halt 的变异真实抓错。
3. 旧请求被新目标/新账接管，或 unknown 在重启时丢失：原测试验证已 fetch 后变化仍以原账结 14，下一请求首处拒绝。独立补充并发反例：A 已真实到达假上游，B 已 reserve 后在等待期间失效；B unknown 后 A 仍完成原账。最终 knownSpent 14、outstandingReservation 80、blocked true；重开同账字节不新增、状态 [completed, unknown] 原样保留，新 reserve 确实抛错。全程 accounting 严格同引用；同引用新 Adapter 0 新 reserve/fetch。

没有新增公共预算终态、没有假造 Provider 0 usage、没有新状态机；本地未发出只说明 fetch=0，80 是保守预留，不能说实际消费。

使用 skill：verification-before-completion、systematic-debugging。未调用 MCP 或下级 subagent。
