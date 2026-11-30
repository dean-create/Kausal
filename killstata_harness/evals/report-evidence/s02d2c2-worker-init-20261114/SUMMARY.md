# S02d2c2 Worker初始化版本交叉核实际接入

仅worker.ts及新worker-initialization.test.ts两目标，117真实基线先核，pin6df8fe13…49d1/patch84d28f28…a174与目标0cc667e5…270c/797ae489…38c4精确接入。可信adapter新增可选expectedCodexVersion；省略/undefined沿原普通路径。启用时prepare/spawn前复用现服务端头parser精确校验，init后/挂接this.rpc、ticker、hook信任、ready、thread/turn前exact比较readonly serverVersion；null/失配/init异常直接await局部rpc.closeAndWait后有限错误。此时Worker.stopAndWait看不到局部rpc，不能用于假清理。

三类失败验证：坏expected13种值实际0prepare/0spawn，固定错误无输入原文；真实0.166.0通过、错0.0.0及合成null getter在hook/thread前拒且child退出，并发ensure共一次；init/关闭异常不透secret/cause，独立barrier验证必须等真实close完成才向调用者拒绝。撤exact比较和撤局部close变异分别业务红于未拒绝及childExited=false，所有测试自有真实child finally关闭。普通unknown getter与原init错误对象保留，未顺修原ordinary失败生命周期。

作者最终同pin相关31/388断言，完整Gateway设置10/41，strict types0；独审一次相关＋独立2为33/414，Gateway10/41/types0，117真实/118候选源0漂移。真实行为证据是锁定本机Codex初始化及127canary模型0，unknown getter、init/close异常为明确有限注入，不假称真实Provider故障复现。

Root实际真实树相关31通过/388断言（1.461秒）、完整Gateway设置10通过/41断言（3.179秒），strict types exit0，相关源前后0漂移；实际source数见actual-SUMMARY.json，命令/env/原日志在各actual-*-result.json/log。Root接入脚本先沿用旧source-pin文件名，再误用清单wrapper，两次都在应用/测试前被校验拦住；已查看新source-before.json的{files:...}并亲核118哈希后纠正，两版脚本及说明保留，未改候选或重跑绿色测试。

SDK/HTTP/公共contract/Target及权限均未改；可选检查尚未接私有ProbeWorker/controller/Web或四能力自检，真实Provider0，真实10M owner/grant未建。未读实际key/私有Excel，未安装依赖/commit/push/发布。执行probe_target_impl/Root，独审worker_init_review；skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
