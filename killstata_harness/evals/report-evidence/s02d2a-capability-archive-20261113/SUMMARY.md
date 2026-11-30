# S02d2a 能力档案实际接入

新增纯CapabilityStore及公共有限快照类型。四项能力只存状态、reasonCode、时间与计数；绑定/run的revision CAS防迟到覆盖，重复提交不写。缺档只读，坏历史/权限/链接/过大记录保留并报unavailable。这里不运行或认证探针，不接Worker/HTTP/Web。

Root核最终pin26项、原参考5项无漂移（docs为root明确更新）后精确应用两新文件，SHA见actual-apply.json。独审原红加正式测试23/0/496，strict types0；实际树相关四文件56/0/746，strict types0、Web types0，8相关源前后0漂移，原始命令/日志/退出码见actual-validation.json及同目录日志。真实Provider0。

三类对抗检查：伪verified/错误reason类型/溢出拒写；旧run和错revision拒写且重复幂等，撤除当前run guard的隔离变异会错盖run2；损坏记录移开后不得重建fresh（独审原0/1，永久两路20/2，修后22/0），权限与链接失败保持原字节。独审证据在independent-review/；作者旧pin/patch和红绿仍在.cache/s02d2a-capability-archive-20261113/before-damaged-history-freeze。

边界：单Gateway写者；最低计数不是实际探针证明，bindingId来自可信controller；失败历史消失保护限同store已观察历史，不新增持久失败标记。目标/凭据代次、合成工作区与实际工具因果检查、结算后取消、设置页自检均待后续。当前模块通过不能结算S02d或S00–S12。

执行/独审：s02_budget_design、usage_lifecycle_review、root。技能：systematic-debugging、test-driven-development、verification-before-completion、requesting-code-review。未commit/push/发布。
