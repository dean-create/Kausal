# d2b2a SDK identity 独立只读审查

结论：限定候选未发现值得修复的实害，可交root核baseline后接入。没有改候选或真实源/contract/依赖，未spawn、未新建Codex进程/线程/turn、未读真实凭据或调用Provider。v2作者候选保持冻结未动。

## 已核

- candidate-pin为指定0e688ea6…71378985，22项封存SHA前后相符；7个真实baseline与本review复制source前后0漂移。
- 通读docs/capabilities.md d2b2a、SDD/REPORT、identity/rpc与两个测试。把4处已声明增量归一后，rpc.ts其余全部字节等于真实原源码：initialize参数/initialized行/undefined返回/call、request、错误与拒绝行为保持。
- 在本自有review副本独立跑纯3文件15/0/118；不运行identity-init.test.ts。
- 追加3个纯反例/链路验证3/0/19：走实际call/onMessage+waiter消费初始化响应，getter只得0.166.0，notes/serverRequests/waiters不留原UA/home；实际error响应仍initialized且serverVersion null，坏头不借客户端尾；Bun transpiler确认真实init测试后来那处泛型确实擦除，不执行初始化测试。
- 封存真实init-only日志SHA与pin一致，白名单记录server0.166.0/client0.0.0、仅initialize、canary modelRequests0、childExited=true；对应测试要求plugins/apps/memories/multi-agent关闭、独立home、无auth/sessions。这是核已有证据，reviewer没有重跑真实初始化。

## 三种失败方式

1. launcher迁移/空格/Unicode/相对路径发生语义变化：原表7种路径都与旧path.join直接相等；RPC归一证明其余constructor/env不变。
2. 误把客户端尾版本/其他origin/坏UA当服务端：纯表对嵌入前缀、尾部99.88.77、非killstata、坏SemVer、ASCII control、超4096/非string真返回null；真实封存报告0.166与0.0分开。
3. 元数据投影改变RPC或保留敏感原回包：原协议测试及独立实际response分派确认相同两行消息/undefined返回、error仍原路径、call reject原样、只读getter、无UA/home实例留存。

范围限制：不把serverVersion当代码签名或Provider能力认证；d2b2b的实际bundle/CLI版本与字节交叉核、root真实接入后的SDK/fakeGateway回归仍待后续。本审未扩这些范围，也不把本片称完整主动自检。

实际命令（cwd本目录，env -i，Bun --no-env-file）：

    /Users/cw/.bun/bin/bun --no-env-file test ./source/packages/codex-client/test/identity.test.ts ./source/packages/codex-client/test/catalog-metadata.test.ts ./source/packages/codex-client/test/no-legacy-paths.test.ts
    /Users/cw/.bun/bin/bun --no-env-file test ./independent.test.ts

源pin/前后校验见review-before.json、review-result.json；输出pure-review.log、independent-review.log。技能：verification-before-completion。
