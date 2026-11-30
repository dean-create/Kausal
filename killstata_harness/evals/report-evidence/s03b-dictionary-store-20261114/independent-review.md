# S03b1 字典纯存储独立审查

结论：最终冻结候选未发现已复现且值得阻断合入的关键问题。仅写本目录，未改主树、contract或作者候选；不审未定稿HTTP。

精确patch：`696f69671e5484543621689882da37038162a1ba3b3c863e510706ab7b9a2a86`。完整读164行模块、120行原测试及290行两目标patch。两目标与当前pin列出的两项只读DTO依赖逐一核SHA复制，共4文件前后0漂移；见candidate-targets.json与source-before/after.json。当前manifest实际列contract/data-dictionary.ts和data-profile.ts两依赖，全部imports与strict均已解析，没有缺依赖。

实际命令（cwd为本目录/source）：

```sh
bun --no-env-file test ./apps/gateway/test/data-dictionary.test.ts ./apps/gateway/test/data-dictionary-review.test.ts
```

单轮13 pass / 0 fail / 170 assertions（作者10＋独立3，0.065秒）；strict exit0（0.546秒）。精确argv、白名单环境及退出码在targeted.json/strict.json，完整日志在同名log；无失败后重跑或扩套件。

三类直接反例与正控：

1. **模型建议变用户确认。** revision0 proposal仍source=model，active保持全未知/unconfirmed；用户只选unit不会接受模型meaning/role/同实体关系。显式撤回null/[]及unknown关系保留未知。将proposal伪造为source=user并重算其内容digest仍真正拒读；额外来源字段拒写。用户更新后旧revision与原始CSV逐字节保原。
2. **CAS与来源/关系串线。** stale update/proposal真拒dictionary_conflict；inputSHA、readSpec或inputName变化返回全未知且不能借旧revision/proposal。关系同input不同SHA仍拒绝、other workspace及未知映射列拒绝；把另一workspace的合法历史实物复制进当前绑定路径也拒读。有效旧active/历史/input保原。
3. **发布失败或损坏历史绕过。** 实际link失败后空history全未知，可retry成功；在link前真实放入同名winner后调用原生link，得到EEXIST→conflict，既有winner与revision1均不覆盖。非空缺口、坏最新hash、错误0600模式同时拒read/update且不发布下一版。将store路径链接到外部合成目录会拒写，外部目录为空且输入字节不变。

边界：这里只验证Node单Gateway同步writer纯存储。binding的owned ready画像认证、另一表是否仍当前、HTTP会话身份、Web和模型工具尚未验；纯模块只检查传入绑定的一致性，不声称读取/认证原数据SHA。dict source=user不是S05/Core的数据处理或执行授权；null/[]/unknown不因snapshot.source=user而变成已同意。外部删光历史后同正文可同digest是已明确边界，本轮未扩nonce/head/跨进程锁。

Provider/研究测试/私有数据/token/安装/commit/push均0；未扩旧全Gate或研究方法。技能：verification-before-completion；未调用MCP或创建新subagent。
