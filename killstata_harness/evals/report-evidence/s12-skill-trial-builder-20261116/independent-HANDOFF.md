# Skill Trial builder 独立审查收口

原两个 P2 均已用原失败反例关闭，当前覆盖范围没有待修 finding。主树只读，Root 实施修补；本审查新增文件、合成材料、目录替换和源改变全部限定在本目录。未重跑作者原4个绿色测试、前片8个绿色测试或 Root 的合法 EvalApproval 正向。

1. 发布路径和迟到变化：旧 ede26e83 在 review slot 创建后，普通目录替换会向已有材料目录新增 manifest；同一位置改变 compact 来源仍返回成功且发布过期 pin。symlink 替换则已正确拒绝。原红、观察和旧实现被冻结于 FINDINGS-BEFORE.md、publication-second.log、publication-before-observations.json、before-prepare-skill-trial.ts、before-pins.json。
   Root 将末尾 current 检查移到新 review slot 创建之后，并在 exclusive 中拒非空目录。原失败两项的独立窄回归 publication-regression.log 为 1 test / 1 array assertion / 0 failure，两个模式都实际到注入点、均 refused=true/published=false，且没有污染旧材料；不重复已绿 symlink。
2. 检索、helper、mode 与 Scope：independent-boundaries.test.ts 第一项为同 Trial ID、同完整 prompt、不同且反向的 reference/oracle；两组名单/querySHA/产品digest完全相同，querySHA 保留尾换行且不同于 trim 后摘要，所选 helper bytes 与 0755 mode 完整保留。Scope 随 reference/oracle pins 改变，并对预算变化失配。成功材料仍无 owner。
3. 权限边界：同文件第二项把合成 control 放入不可解析的 sentinel ledger，Builder 仍成功且 owner.open/create 都为0。固定 Python 只有 capture/freeze，-I/-B，隔离环境不携带合成凭据 canary。review 返回值、错误 Trial SHA、多余 reviewOnly 字段三种伪批准和三种错误 tuple 均在 owner 前拒绝；sentinel ledger 保持字节相同。没有创建真实或合成 BudgetOwner 实例。

第2/3类合计 boundaries-first.log 为 2 tests / 84 assertions / 0 failures，版本为 ede26e83。修后只跑上面的必要窄回归，不把不同版本拼成一个同源整套。修补触及的独占发布和末尾复核已读实际 diff（root-fix.diff），未改检索和 authority 分支。

最初 publication-first.log 是夹具错误，不计产品发现：审查预建 .evolution 使用0755，真实 Python freeze 提前 record_path，注入未发生。stage-diagnostic.json 明确记录栈和目录模式；只将合成目录改为0700后，publication-second.log 的三个模式均真实到达注入窗口。错误原日志原样保留。

源码版本：source-pins.initial.json 固定 builder ede26e83、author test d1c9f9e3、experiment f5ec016d 等11文件。source-pins.regression-before.json 固定修后 builder 6f09305a、author test 3fd28662，其他依赖未变；source-pins.final.json 记录回归结束后的相同11 pins。Root 修复仅关闭上述已实复窗口，不是 OS 对同 UID 的写入隔离或跨文件原子快照；执行前仍依原 Factory 的完整来源和批准复核。

本审查0 Native/真实 Provider/科研 fit/候选执行/真实 holdout；不读真实 owner/key/token.md，不创建批准或研究运行，无长期进程。合成 approval JSON 仅用于拒绝路径，不构成真实授权。

命令 cwd 为 Harness：`bun --no-env-file test ./.cache/s12-skill-trial-builder-review-20261116/independent-boundaries.test.ts`；修后仅 `bun --no-env-file test ./.cache/s12-skill-trial-builder-review-20261116/publication-regression.test.ts`。

使用 skill：verification-before-completion、systematic-debugging。未新增 subagent 或调用 MCP。
