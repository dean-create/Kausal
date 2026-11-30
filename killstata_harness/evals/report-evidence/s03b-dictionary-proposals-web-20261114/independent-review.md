# S03b4 Native/模型提案/Web选择独立审查

最终结论：已审范围未发现有明确实害的阻断问题。Web final八目标已复核，五生产文件和两单测文件与已验v1逐SHA相同；仅E2E fixture与动画就绪等待变化。

仅写本review目录，未改主树、候选、contract、owner/token/私有Excel；未Provider/安装/wholeGate/commit/push。先读根与Harness规则、完整PLAN/PROGRESS及docs/data-dictionary.md，再逐项读最小diff和实际调用方。

最终输入与全部SHA见evidence/pins.json（20目标，4manifest）；实际执行时的Web v1 pin另存pins-validated-v1.json，最终生产代码字节相同，final E2E未由我重跑。

- pure tool/list 4目标：patch 1bc27602e723d34abc0e8f0960864ef01c09a145816a237be8090470c8fecb56。
- Root Worker/runtime 4目标：patch 99282d778bb03cf7695845530c0c3259a0e465c5feba9b4a5d309cb4c73d2abb；worker 13eb3ca910136094612763e427c17542a39341f6bda4c4b290f6ca1e19e79d00。
- HTTP作者4目标：patch 1250968e41538770d5ab6c1cd8c0c749ccb6d464d3e466a108d5cba74277bf16；service 9296ea8e840c7f95b281584d9bff84d3a5a4bab44f561df1aac93d1c32bb8f9e。
- Web final 8目标：patch 08e28e49bf2eeff806907fa8dd131630568350d2fd0682f8ca7cdc11b1b06b97；manifest f729f8932c481d15fe539e07078a5f3cb003f65bdd3f48fb880866fc75d988f3。E2E明确使用纯store提案＋真实owned binding/Worker事件，不再重复Native。

验证：所有argv/cwd/完整cleanenv与exit见evidence/{targeted,targeted-http-resume,gateway-strict,web-strict}.json及同名log，inheritedEnvironment=false。

- 首次必要组合13 pass/85 expects，HTTP两文件因review副本遗漏现有gateway/node_modules→fflate而未加载；原2fail/2errors保留在targeted.log，不归产品。仅补现有依赖链接，未安装/改生产，见dependency-correction.json。
- 不重复13绿例，续跑原未加载HTTP两文件13 pass/291 expects（4.261s）。两次非重叠合计26 tests/376 expects通过。
- Gateway strict0（0.988s）、Web src strict0（1.571s）。最终80相关生产源码、20候选pin零漂移；sourceBefore/After与pinDrift见verification.json。
- 独立新增1test含3场景：owned关系正控成功，只存model并补全另一表完整binding；第二表await期间改本表/他表均真正dictionary_conflict、0proposal/0event，active逐字结构不变。fixture仅替代owned profile响应，不冒称真实Python/Native链。
- Root唯一真实Codex→本机127假上游链未重跑，独立解析native-evidence原raw：3请求，call1投影/call2回执确实以tool role送回，system消息逐字不变；source=model，active revision0/unconfirmed，dictionary事件仅proposed，child90185 exit0/cleanupCompleted。证据路径/SHA和独立断言输出在native-evidence-review.json；不是远程Provider验收。

三类失败方式与核验：

1. 旧RPC、取消或await途中来源变化仍写提案：Worker真回合不匹配/旧rpc替换/active结束负控通过；host ctx失效拒写；独立本表/他表stamp变化均真拒。代码提交前同步复核ctx、双方stamp、revision/digest/CAS，不向新rpc交付旧结果。
2. 模型建议升级用户确认或覆盖脏稿：parser/host拒source/workspace/thread/权限自填；Web默认空选，所选字段partial合并草稿；原PUT才保存user。Web资源代次与用户字典分开，resync/旧A事件负控通过。实际浏览器部分接受、保原unit草稿/未选roles和关系、唯一用户PUT均由作者首次UI实际通过。
3. 读回泄露整表或截断身份：定点工具5例真实通过默认10/最多20、160字符说明截断、完整长文件/列名、32KiB真实省略标记；他表完整列名未泄漏，关系明确historical_reference；原snapshot不变。Native真实投影2列/总3/省略1，版本/source/SHA完整。

浏览器证据分层已收：原ui.log仍9/10（7.483s），未改成10/10。作者同一已存workspace只做纯查看诊断：首次dark-immediate唯一contrast节点是旧Composer模型名deepseek-flash（.max-w-\[45\%\] > .truncate），150ms主题转场21个animation运行，原比值2.99；补同节点色值实物为fg147,147,158/background80,80,84→30,30,35，settled动画0/axe[]，light也axe[]。最终仅E2E等待requestAnimationFrame＋有限animation.finished，未改生产色值/忽略规则/阈值/选择保存断言。独立复核final diff、所有SHA与深色375图；详web-final-review.json及作者theme-diagnostic-first.json/theme-diagnostic.json。不是新建议组件持续contrast缺陷，不再扩跑整个UI。

外部接口仅新增研究字典dynamic tool与只读proposal GET；原PUT绑定/关系语义、本机认证、Host/Origin、未确认Excel409和旧tool池已有正反通过。语义建议、用户声明、数据处理批准与科学认证保持分开。

缺口：未做真实Provider、完整研究处理链、其它平台或wholeGate；当前UI与Native是两条分层本机证据，不冒称同一进程端到端。旧全Gate23失败不在本片重跑或关闭。使用skills：verification-before-completion；读取requesting-code-review模板以确认审查边界，未另spawn子agent。未用MCP。
