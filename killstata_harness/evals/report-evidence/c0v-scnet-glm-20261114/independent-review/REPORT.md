# c0v 独立审查

结论：未发现有明确证据、实际影响且值得修复的阻断问题。12目标固定摘要及10既有真实树基线均匹配，可由Root在重新核pin后串行接入。未修改真实树、作者候选、共享contract、凭据或真实owner；没有远端Provider调用、安装、commit/push。

范围：根AGENTS/PLAN/PROGRESS、a.md第8节最新授权、Harness规则、docs/experiment-budget.md末尾c0v SDD；独立读取7生产/5测试差异及调用路径。作者合同助手不是本次独审依据。

## 实际验证

- 候选源1352文件摘要全匹配；独立副本完整复制并仅链接现有依赖。前后自有副本/作者候选1352摘要均0漂移；只核当前10个既有目标真实树baseline，均匹配。没有据此声明混合真实树/别窗Web/UI零漂移。
- 同作者精确20文件相关门禁，独立env白名单/HOME/TMPDIR、现有绝对managed Python及明确runtime：221 pass / 0 fail / 1927断言，51.198秒，进程exit0。见gate-command.json、gate.log。
- 后端/Gateway/runner/SDK/Adapter/contract strict：exit0；见types-command.json、types.log。Web类型沿用作者证据，没有重新执行或宣称完整UI验收。
- 独立3项16断言：3 pass / 0 fail。见independent.test.ts、independent-command.json、independent.log。
- 三作者变异逐行核精确diff、SHA和原红日志：撤前缀拒绝、撤provider粘性比较、撤父target转交均在实际业务断言失败，不是import/夹具错误。见final-pins-mutation-audit.json；未重复跑变异。

## 三类失效对抗

1. 目标或线程归属串成DeepSeek：读到默认start packet不增加provider字段，SCNet固定zhipu/GLM-/固定URL；实际门禁覆盖两provider factory→Gateway真实本机Codex线程、steer与无binding fork，以及GLM两个真实fake child摘要105→210、父target转交。撤转交作者变异精确命中业务断言。
2. 非法目标/前缀/endpoint或失效源码越过key门禁：必要相关选择真拒坏provider/prefix/endpoint/unknown target/fixture混用且0key/0fetch；独立新增GLM open后改源码，实际start抛STALE_SOURCE、SCNET闭包读取0、start0、账requestCount0。另核外部修改raw policy provider/prefix不改变构造时GLM范围。
3. provider旋转后复活capture或会计重置：独立把已捕获zhipu临时改null、经metadata观察再恢复，旧capture保持false、metadata有限unavailable，accounting同ref且无执行；门禁覆盖同null owner跨provider known14不归零、unknown保80/HALTED，以及有限批次fetch耗尽后不增。撤粘性比较作者变异精确命中业务断言。

## 证据边界

本次只证明本机工程与假上游路径；不证明真实SCNet推理/GLM能力、DeepSeek正式验收、四探针/controller/Web自检或科学识别。GET模型清单未被当作verified；相关生产diff未改providers全局tested、普通凭据优先级、Adapter会计、任意URL/owner/limit覆盖或产品token自动加载。真实Provider/owner及候选应用仍由Root按授权/冻结清单处理。

读取技能：verification-before-completion、requesting-code-review。未使用MCP或额外subagent。
