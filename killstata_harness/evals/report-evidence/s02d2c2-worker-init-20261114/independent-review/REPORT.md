# d2c2 独立审查

结论：本次精确范围未发现值得阻断的功能、安全或回归问题，可以由Root按pin精确接入。未改真实树、SDK、公共contract、Target、Controller、HTTP、probe purpose或权限。

- 作者pin文件SHA：`6df8fe13c23f2574ee189126ea8cc3f80885268a640913ef8ea65dcd0f2549d1`。
- patch SHA：`84d28f28d266a76fccbad95ba29a5d1cbf346dfb73c1a71f5a9a7fd550fba174`。
- 候选worker SHA：`0cc667e55573abeea6b349f0e549827759658d6bcd7026060e4e3e1e7a3d270c`；新测试SHA：`797ae489f168e6ad283e24e9f948a6421533836bae5a6514d9173e5dd4c638c4`。
- 117真实基线、118作者候选源、118独审候选源前后均0漂移；新路径无冲突。只复制清单内源文件，未复制生成物。运行依赖与锁定Codex用只读路径链接，HOME/TMP/data/CODEX_HOME均自有cache，白名单env含Bun/Node/现venv，无真实key、Provider、私有Excel或安装。
- AST证据：仅增加identity import和有限错误类，Worker仅constructor参数/start改变；constructor主体与其余成员均相同。`copy-check.json`、`ast-check.json`、`after-check.json`保留核验。

实跑一次作者精确相关7文件，加2个独立反例：**33 pass / 0 fail / 414断言**，其中作者原集31/388、独立2/26。完整Gateway假上游设置**10/0/41**；严格types（包含独立测试）exit0、无输出。精确命令与退出码见`verification-result.json`，原始日志分别为`related-plus-independent.log`、`gateway-settings.log`、`types.log`。

三个主要对抗点：

1. 坏expected可能先prepare/spawn或泄露输入：作者13种坏值实际全部拒绝，prepare0/spawn0，固定错误不含secret；格式复用现parser并与原字符串exact比对。
2. initialize成功可能把unknown/错版本当成匹配，或误用尚无this.rpc的stopAndWait假清理：真实0.166.0成功/0.0.0失配与合成null getter均验证；失配在hooks/thread/turn、ticker、ready前拒绝，局部真实child已退出，canary模型0，并发ensure一次spawn/同一失败。作者两变异经逐文件SHA核定均只改变worker单点：撤比较红在“期望Error实际undefined”，撤局部close红在“期望childExited=true实际false”。本审查核了作者pin、精确diff和原日志，未重跑作者已完成的红变异；见`author-mutation-check.json`及两份diff/log。
3. init拒绝或关闭失败可能透传secret、提前回错误或残留pending：作者原init异常路径及独审“真实handshake后再抛secret”均有限失败。独审用关闭barrier确认调用者尚未settled且child仍在，放开并完成原真实close后才收到有限错误，active/pending均空；另注入close在真实退出后抛secret，也只得到initialization_failed，无cause/secret。所有自有child在finally/afterEach用原close收尾。

省略/显式undefined均保普通unknown getter与原hook路径；普通init原错误对象保持，既有普通失败生命周期未扩修。本片尚未接ProbeTarget/私有ProbeWorker/controller/Web，不证明四探针完整能力或科学正确性。unknown getter、init异常、close异常是明确有限注入；真实行为证据仅锁定本机Codex初始化与127canary模型0，完整Gateway设置单列为假上游回归。

读日志时曾把AST日志名写为ast-check.log（实际ast.log），只产生一次cat缺文件，已读取正确日志与退出码；不涉及产品或验证失败，未因此重跑绿色集合。

使用skill：requesting-code-review、verification-before-completion。MCP：无。subagent：无（本报告由Root委派的worker_init_review独审）。参考记忆仅用于“从真实调用链与证据区分已复现/静态假设”的审查方法，旧问题未作为当前发现。
