# S02d2c1 请求前目标guard实际接入

两目标server.ts66d7684b…a298、新request-guard.test.ts7bc2e1cc…e251，由pin ca79cd2a…ea44/patch99339f73…8289精确接入；18真实基线先核，原accounting/usage/stream/预算契约不变。新增可选可信同步requestGuard，reserve前及两个await后紧邻真实fetch各一次，严格true才放行。无guard沿原普通路径，未连接Gateway probe controller/Worker/ProbeTarget。

前置拒绝0reserve/observe/fetch；后置已reserve而未fetch，原meta/policy仅一次unknown(reason target_changed_before_fetch)，保预留并停排；settle抛错沿原有限budgetblocked。80是合成预留，不是已消费，也未伪造Provider0usage或completed。已发出的旧请求不再被新目标检查干扰，仍结原账。accounting严格同ref，WeakSet跨Adapter停排不被克隆绕过。误传原生async Promise立即拒，只挂无内容rejection handler，不await或执行任意thenable getter，原异常不泄露。

实际真实树：相关75通过/525断言，7文件12.472秒；完整Gateway设置10通过/41断言，strict types exit0。实际相关源前后0漂移，范围/精确命令/env/退出码见actual-SUMMARY.json及各result/log。假上游、真实Codex仅原设置流程，不调用远端Provider/实际key；真实10M owner/grant仍未建立。

独审原7文件只一轮75项均通过；审查者两独立夹具首轮错误input及fetch替身类型错误保日志，修自有夹具后仅独立补跑2通过/34断言、strict types0，未修改候选/原断言。补充后置rejected Promise无secret/unhandled；并发A已fetch、B后置unknown后A仍known14，重开账保unknown/80预留与blocked且原字节不增。18真实/19候选/19审查源0漂移，两pin吻合。

三类失败及实际验证：坏guard误准入/泄密由非bool/throw/rejected Promise/thenable执行0和finite扫描抓住；reserve/started真实await窗口变化由可控barrier确认0fetch且原账unknown一次；旧在途被换账或unknown重启丢失由并发及账本重开正反例确认。四单点变异分别撤前/后guard、撤WeakSet准入、clone accounting，作者和独立副本均失败于对应业务断言，未靠装载错误。

这是可选目标一致性钩子，不代替D7批准、预算reserve、SDK版本交叉核或四能力真评。不声称Web自检已串通；控制器/SDK/HTTP仍后续。未做CLI/真实Provider/私有Excel/安装或commit/push/发布。执行probe_target_impl/Root，独审request_guard_review；skill test-driven-development、systematic-debugging、requesting-code-review、verification-before-completion。
