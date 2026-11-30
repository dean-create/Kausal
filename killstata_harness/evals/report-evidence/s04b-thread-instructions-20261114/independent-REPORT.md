# S04b1c 独立审查

结论：最终冻结组合未发现已复现且值得阻断合入的关键问题。只写本目录，未改主树或作者候选。

## 精确版本

- caller patch：`af906bc0a60ec662b602b980c767682803681ff647b89d11a6fe46044f7c7b91`；9目标，`caller-pin.json`。
- 私有存储 patch：`f4a9cf33d1bca4a0f755a3673b3a9ff8a71e69063d25edd2a5c4eb846cb30713`；2新增目标，`storage-pin.json`。
- 已读379行完整caller diff、存储全文、原worker/codex-home/conventions/ledger实际调用链；12个组合源码/测试pin前后0漂移，见combined-before/after.json。

## 实际验证

`source`下：

```sh
bun --no-env-file test ./apps/gateway/test/instruction-snapshots.test.ts ./apps/gateway/test/thread-instructions.test.ts ./apps/gateway/test/s04b-review.test.ts
```

18 pass / 0 fail / 184 assertions，0.984秒。包含存储9、caller6、独立反例3；targeted.json/log保存精确argv、白名单环境与终态。strict完整argv见strict.json，最终exit0（1.186秒）。首strict仅审查copy漏拷现有launcher/process-group.ts导致TS2307/exit2，原strict-before-copy证据保留；补同SHA只读依赖后只重跑strict，未重复行为套件。

## 三类直接反例

1. **收据A而执行B。** 真实本机Codex→真实adapter→127假上游共5请求：首次产品A/开发者基础A/约定A；同workspace新thread仍产品/基础A但约定B；真实stopAndWait后cold resume A、再stop后cold fork A；新workspace才产品/基础B。实际上游的指令消息（adapter投影为两条system）在首次/resume/fork逐字节相同。raw约定保留空白与CRLF，清空有明确空SHA。开发者基础A/B为合成函数注入，wrapper使用当前真实字节。完整原始body逐请求保存在native-raw-bodies.json，汇总native-messages.json。
2. **损坏或未绑定降为legacy。** 独立真实linkSync写败、missing、坏developer hash、foreign workspace记录均拒resume/fork；未loaded且无turn dispatch，重建Worker后孤儿仍拒。作者既有legacy缺ctx/receipt通用参数测试本轮实际通过；不存在failed-ID状态机。quote A/B原红已读，组合本轮实际A=convention、B=model_default、用户原话C=user，legacy不借live授convention。
3. **坏输入、隐私或probe串线。** 坏UTF8/超限约定在thread/start前拒绝且保原字节。probe无普通receipt且仍原prompt/空domain tools。真实research档案读取输出正控exit0、读取私有thread sidecar exit1/Operation not permitted/空stdout；线程公开投影、事件和输出目录未含私有约定。权限正反结果在native-messages/FINAL.json。四个真实child PID 62749/62882/62928/63031全部exit0，见native-children.json。

## 边界

仅Mac本机、合成输入、假上游工程行为；Provider请求0。没有扩旧全Gate、Python/研究方法/Web套件，也未把来源记录当作科学认证或执行授权。未读token/私有Excel/真实owner，未安装、commit或push。首次strict的审查copy缺依赖是夹具问题，未归为候选缺陷。

技能：verification-before-completion。未调用MCP或创建子subagent。
