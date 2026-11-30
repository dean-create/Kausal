# S05旧调用测试迁移与复核

四个测试目标已按CAS接主树：managed-run、delivery-managed、managed-repro及三处共用的managed-v2 fixture helper。不修改产品门禁，不替换原24/64/12行场景；新默认setup真实预览→user确认→v2执行，之后冻结/fake复用。旧根reuse-fixture.json不再覆盖，历史v1只读分支保留。

原三个成功setup均真实run_invalid/spawn0，日志保留。作者实际7 Python=3preview+3run+1clone，fit4；原物理/统计N23/46、63/126、12/12不变，12行clone四文件match。新增PATH断言曾在spawn前错放，修到实际childEnv后只补该clone，没有重跑前三个拟合。

Root正确命令见correct-command.json：**18 pass / 207 assertions / 0 fail / 0 skip**，targeted-main.log中forbiddenChildAttempts=[]、Python/fit均0。strict-main.log四目标及依赖exit0。独审19/216含合法fake replay正控，排除“负控本来就无效”的假绿；三个新冻结源各126文件、历史140文件及四索引未改。

三类对抗检查：新默认没有private预览不能执行；数学/来源/取消/交付篡改/祖先替换原断言保留；原冻结源和索引只读clone，fweights统计N与物理N不混，v1仍三文件历史重放。

## Root误调用记录（不掩盖）

首次把--preload放test前，Bun实际选择包test脚本：979项TS，901pass/2skip/76fail，耗时280.63s。原始wrong-invocation.log保留；私有/完整Python套件位于&&右侧，因TS exit1没有启动，但TS自检可运行离线Python/Native，不能把整次误调用说成Python0。

等待时sample观察到外层Bun wait4；稍后SIGTERM操作返回ESRCH，进程已自然退出，没有成功杀进程。initial-diagnosis.json保留最初不完整推测，更正以wrong-invocation.json为准。之后使用已验证的test→--preload顺序只复核指定三文件，未为该问题改产品代码。

76失败只读分诊见`.cache/s05-broad-failure-triage-20261115/REPORT.md`：旧发布/预览策略夹具32、DEV新来源名单夹具35、其他9。当前不能报告整套绿；旧epoch的23失败本次未复现，不能重复沿用旧数字。此误调用提供后续待修线索，具体产品回归须定向复现，不能把全部失败直接算成新产品缺陷。
