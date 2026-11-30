# S04a3b 纯身份摘要实际接入

新增make_read_identity及hash_row_identities，按显式内容/读法/原坐标生成声明ID，并对显式多来源身份列计算有序/集合摘要；typed文本/精确signed64、u64长度前缀与独立NUL域防类型/拼接混淆。输入索引、attrs和非身份值不参与；重复复合身份拒绝，不去重。物理计数不借fweights统计nobs，零行摘要可用；旧row:v1和旧函数拒空语义保留。

独立干净上下文审查：候选45/0/357子例、手工bytes oracle4通过，去namespace/错排序ordered各确定1红，错误输入真拒且不改数据。根核28基线/4目标pin后精确应用，实际相关45/0/357子例；公开Python434/0、852子例、26warnings，113公开源/夹具/锁/selector前后及末核0漂移，27.567秒，含本轮读取修复。命令/环境/退出码见actual-public-result.json及actual-SUMMARY.json，原日志同目录；私有Excel NOT_RUN、真实Provider0。

三失败方式已核：域/namespace/长度或数值编码漏绑；ordered/set混淆或重复去重；错误输入/陈旧attrs/晚编号被误当认证。两API只作显式声明计算，不证明readSpec完整、来源真实、预期多表覆盖或值未变，返回无matched/managed/verified，不接实际reader/model/save_result；后续c/b负责绑定与认证。原67红是缺API，最终补强测试回旧75红/1通过，不冒称75旧产品问题。

执行s01_release_readiness/root，独审row_identity_review；技能test-driven-development、verification-before-completion、requesting-code-review。未commit/push/发布。
