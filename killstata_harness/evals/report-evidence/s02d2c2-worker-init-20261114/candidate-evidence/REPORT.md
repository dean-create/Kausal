# S02d2c2 Worker 初始化版本交叉核：隔离候选

状态：候选已验证，待Root独审/精确应用。只改自有.cache内worker.ts和新增worker-initialization.test.ts；真实树、SDK、公共contract、Adapter、HTTP、Target及probe purpose/路径均未改。未安装、commit、push或发布。

## 改动

Worker私有adapter参数增加可选expectedCodexVersion。省略/显式undefined完全沿原init及后续hook行为；启用时在prepare/spawn前复用现parseCodexServerVersion对构造头解析并要求原字符串精确相等，坏类型/空/控制/坏版本不准备home、不spawn。

init返回后、this.rpc/ticker/hook/ready及任何thread/turn之前，精确核对readonly serverVersion。null/失配为version_mismatch，init拒绝为initialization_failed。错误统一WorkerInitializationError，仅含invalid_expected_version/version_mismatch/initialization_failed及固定message，不保存输入、UA、key、路径、原异常或cause。

启用分支失败直接await局部rpc.closeAndWait，再抛有限错误；没有调用尚未赋this.rpc时无效的Worker.stopAndWait。复用原SDK退出确认/5秒强制结束，不增加RPC factory、重试或进程管理框架。ordinary原始init错误对象及其旧生命周期保持，未借本片宣称修复。

## 已运行证据

- baseline-tests.log：旧SDK/初始化、Worker/配置及完整Gateway fake设置，33 pass / 0 fail / 194断言，7文件，3.50秒。
- red-clean.log：原无检查实现，3个兼容/同版正例通过、5个业务失败，28断言；首red.log的Bun accessor spy不支持是测试夹具错误，改为测试实例只读getter注入，原日志保留，不计为产品红证。
- green-first.log：新8项全部通过，235断言，1.452秒。实际锁定Codex只init；wrong/unknown/init失败的child在失败返回时已实际退出，成功与ordinary child也由finally关闭。
- related-final.log：31 pass / 0 fail / 388断言，7文件，1.303秒，含新8项及原SDK identity/真实init/process-env/catalog/Worker顺序/配置绑定。
- gateway-settings-final.log：完整原Gateway fake设置10 pass / 0 fail / 41断言，2.53秒；该回归包含本机假上游的普通模型回合，真实Provider0。
- types-final.log：strict TypeScript exit0。首types-first的错误仅为负例工厂传unknown输入的测试类型，已明确强制转换测试边界后通过，生产未放宽类型。
- verification-result.json：上述最终三个命令、白名单env及实际退出码均完整保留。所有命令env -i、独立HOME/TMPDIR，PATH明确包含Bun/Node/现venv；共享npm runtime/fflate只读链接，未改其内容。
- after-verification.json：117真实基线与118候选源前后0漂移；最终日志实际扫描无合成secret或Unhandled。git apply --check exit0，只校验未应用。

## 三类对抗性验证

1. 未知/错误版本被误认：真实init同版本通过，错版本0.0.0、只读getter注入null均在hook/thread/turn前拒绝；客户端0.0.0不能借位，0初始化模型请求。撤exact比较变异失败于“应拒却成功”的业务断言。
2. 失败留下局部进程或pending：真实child引用实测exitCode/signalCode已终结；合成secret init拒绝与concurrent ensure/createThread失败都只有一次spawn，this.rpc/ticker/ready未启用、active pending清空。撤局部close变异失败于childExited=false，不靠导入失败或60秒超时；测试finally用原SDK close清掉自己的真实child。
3. 输入拒绝或ordinary兼容被削弱：13类坏expected逐个拒绝，prepare/spawn均0且不执行对象toString；省略/显式undefined仍接受unknown getter并执行原hook；ordinary init抛出的原Error严格同对象。旧SDK/Worker/Gateway回归保持。

版本unknown getter、secret init错误为必要合成注入，真实SDK/进程初始化未替换；没有生产RPC fake工厂。真实init测试模型canary计数均0、无收费请求；后续私有ProbeWorker、Target接线及四探针仍未实施。未模拟OS无法SIGKILL的退出故障，不把源检查或本地init称作完整自检。

## 冻结交接

目录：killstata_harness/.cache/s02d2c2-worker-init-20261114。

- 2目标candidate-pin.json SHA256：6df8fe13c23f2574ee189126ea8cc3f80885268a640913ef8ea65dcd0f2549d1
- candidate.patch SHA256：84d28f28d266a76fccbad95ba29a5d1cbf346dfb73c1a71f5a9a7fd550fba174
- baseline.json/baseline-check.json固定117源；source-before.json/after-verification.json固定118候选源及前后比较。
- mutations-result.json及两个mutation日志保留完整命令/退出码；原红/基线未覆盖。

Root先独审此pin，再核基线精确应用与真实树相关回归。根PLAN/PROGRESS由Root维护；大purpose设计已停止，必要后续断点仅在先前只读提案中。

使用skill：test-driven-development、verification-before-completion。
