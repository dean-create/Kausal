# S04a3a 读取忠实度修复实际接入

两项实害先分别复现再最小修：确认的textColumnIndexes变化不再命中旧数值缓存；NA标记generator先物化一次，不再被cache key消耗后导致实际转换丢标记。新cacheSchema2与索引入key，旧缓存文件不删除/覆盖；未改变默认读法、命名、筛选或原数据，也未加rowID。

独审21通过/7子例，原18方法逐字不变；撤索引key变异1红、撤tuple2红，均0执行错误。根核27源/原测试后精确应用两文件，真实相关tables/dataprep/公开面板41通过、11子例，其他基线0漂移。完整命令/退出码在actual-related-result.json，原始日志actual-related.log；原观察和两次红绿保留同目录/候选缓存。

三类验证为读法切换冷/热值dtype/receipt一致、旧poison99缓存不借且原字节保留、list/tuple/set/generator与空标记语义一致。输入XLSX/CSV不变，既有读取确认/冲突/前导零/公式拒绝不弱化。真实Provider0、私有Excel未读。

本片不认证缓存未篡改或源hash和解析同一字节，不将DataFrame.attrs当来源，稳定源读取/rowID/样本摘要仍待后续。旧418公开门禁在此修复前冻结，不冒称覆盖本次；当前完成的是适用相关回归。执行s01_release_readiness/root，独审usage_lifecycle_review；技能systematic-debugging、test-driven-development、verification-before-completion、requesting-code-review。未commit/push/发布。
