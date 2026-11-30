# d2c3b 固定Target到私有Worker实际接入

Root精确应用已独审v4的六个生产/测试目标，probe-worker SHA1526b026…1207、worker8c5273ff…d7fc。公共contract/HTTP/controller未改；文档由Root保留现规格并合并终态补充。完整patch55b5351e…06f及生产only patch、应用前后清单见本目录，不覆盖别窗UI。

startProbeWorker只消费已捕获目标，固定原Upstream/accounting/isCurrent及scope副本，独立Adapter与probe Worker先核版本再返回；自己不建thread/turn/model loop、不读key或owner。close先同步发布共享Promise并标probe终态，等待child实际退出后才停Adapter。ordinary Worker可重启语义保留。

Root实际默认相关19文件206通过/1887断言（55.823秒），完整Gateway+h4 19通过/72断言，strict types exit0；1076相关后端源前后0漂移，远端Provider0。完整argv、有限env、退出码和日志见actual-SUMMARY.json及actual-*.log。独审副本同门禁另3例45断言；独审报告保留于independent-review/。

三类对抗：异步init改外层目标不能替换冻结引用，坏/旧目标和预取消在资源前拒绝；guard失效令第二个请求0新增fetch、unknown80保留，而旧在途known14结原账且重建仍halt；close重入共享同Promise，abort/init取消/已退出RPC窗口的late ensure均0新增spawn，实际PID退出/端口关闭才算清理。四项guard/scope/accounting/probe终态变异在业务断言真红。

旧RuntimeIdentity五来源单test的5s/15s超时保留，旧基线同样失败；按每独立boot拆20s test保所有断言，生产CLI仍10s，不称生产Bug修复。Root另接c0w两项实际runtime source pins，独立38/202门禁见相邻c0w-runtime-source-closure-20261114；不挪作本候选测试。

controller/四探针评分与结算通知/档案更新/HTTP/Web及真实Provider未由本片验证，不外推科学识别或远端停止计费。使用subagent probe_factory_impl、factory_test_advice、probe_factory_review；skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
