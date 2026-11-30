# S04a2a 实际应用结果

仅修Pyfixest聚类元数据：实际8/6不能被SSC有效6/6替代；按物理_N_rows校验分组长度，频数权重_N不作行数。缺分组/列/行事实保持null，不借caller或_G补全。

27基线无漂移后精确应用两文件，见actual-apply.json。真实定向46通过、42子测试、1预期旧warning；公开Python382通过、681子测试、24warnings、88源0漂移，命令/退出码见actual-public-result.json，原始完整日志同目录。真实Provider0。

对抗性审查：双向SSC min、NA整组消失、分组缺失均有改前失败；独审另发现频数权重48物理行/nobs96误拒，新增永久红例后用_N_rows修正；隔离撤回函数后6/6错误再现。数值、CI、p、vcov、df、SSC、权重对象未变，writer仍schema1。仅当前对象提取，不认证对象未改/研究有效；S04a2其余三库推断、v2 producer、行身份及S04b待做。

执行/审查：s01_release_readiness、usage_lifecycle_review及root。技能：systematic-debugging、test-driven-development、verification-before-completion。未commit/push/发布，旧失败和旧候选保留。
