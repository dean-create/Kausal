# c0m与多模型driver独立审查（最终）

2026-11-14。c0m七目标、已冻结driver及代表模型的唯一三任务假上游均通过独审，未发现阻断Root按既有授权开展真实对照的问题。真实五模型结果/科研正确性仍须按各自实际证据记录；本独审未调用真实Provider。

## 固定输入

- c0m候选 `.cache/c0m-multimodel-impl-20261114/source`，patch `5ad519883239981ddd701f83a53b45ee1097f52b036c7e7ef191945c23bc6a2e`，四生产/三测试目标精确同SHA；完整目标见evidence/pinned-targets.json。
- 已复制到本自有source再执行，1187源与作者固定清单吻合，执行后及末核0漂移；Root七目标与候选也全同。独审新增driver资产/测试另列，未混入1187原集合。
- driver只读审查原资产位于 `.cache/multi-model-prepare-20261114`。已复制九个当时固定资产到自有runner；本文实测对应evidence/driver-assets-pins.json，后续冻结仍需核最终资产SHA。

## c0m生产结论

生产仅五行：type union加三家、factory/Target/Gateway三处strict ID检查、start对所有非deepseek传实际providerId。默认DeepSeek原packet保持；CLI target、普通provider registry/tested状态、凭据优先级、原accounting/guard实现不变。source closure未新增运行依赖，type-only模块仍只共享类型。

独立定向三改动测试文件58通过/499断言、36.185秒：实际五家factory→Adapter的model/URL及原会计、真实Codex Gateway thread/steer/fork归属，Target provider变化永久失效，错provider/model/URL在key/start前拒绝。完整命令/有限环境/退出码见evidence/targeted.json及log；作者22文件269/2345及strict exit0的记录另保evidence/author-gates.json，未重复跑长门禁。

逐项读作者三mutation实际patch/业务红：撤非DeepSeek转交→qwen packet缺providerId；撤provider校验→坏值不再抛；撤sticky provider检查→旋转后current错误true。均是业务断言，无导入错误/超时替代。旧moonshot坏样本改unregistered保拒绝；两漏copy fixture及旧错误样本导致的首轮266/3与更正日志保留，不算产品Bug。

## 三类独立对抗与driver纯证据

1. 严格身份：boxed string、array、大小写/换行/空格、__proto__、null/object均在factory入口拒绝，原journal仍只有owner行；五个合法ID正控通过。
2. 跨厂商停排：qwen真实127 fake返回402，预留80变unknown并blocked；换moonshot仍HALTED、无新key/fetch、原账字节不变。只开自有synthetic owner，不是实际开发owner。
3. 历史账与当前失败：自有真实BudgetOwner/factory先结known14，再让实际runCase在runtime预检早拒；本case fetch/key/reserve增量0、usage空、旧known14保留。旧顺序单点mutation真实红（delta1而非0），恢复后目标1通过/8断言。该错误路径已在准备资产将baseline移至openRun后立即截取而关闭。

另验证正确nonce文本缺真实tool、缺usage、清理不实、请求不足、拒绝交互或failureCode均不能通过；严格JSON/scorer、实际事件回放和runtime输入坏值沿当时资产验证。独立四例＋纯资产合计15通过/115断言（0.067秒），见evidence/independent.json与log。纯事件回放原记录保留，真正Codex命令执行及退出另由下节完整fake核验。

## 已读driver边界

- 固定五model/provider/SCNet端点，每model同原PLAN owner、显式limit=null，原factory执行manifest/source/case/每请求准入；每case私有新Worker，不造第二loop/账本，不初始化或reset真实owner。
- 6次/model由原batch grant累计限制；临时fetch wrapper另核精确endpoint且不读头/body，source/key只在approved.start后。跨case旧known只记delta，unknown/pending/402由owner全局停排；普通失败终止该模型批次。
- 工具nonce只在冻结case/input，不在初始prompt；评分需要实际commandExecution completed/exit0/输出含nonce和最终exact，至少两次fetch。结果不原样保存reasoning/命令输出或请求体，只有有限事件与SHA/计数。
- cleanup用实际PID消失/Adapter端口拒连，缺确认则失败；120s为取消触发，不承诺远端停止计费。原native子进程仍用系统默认tmp，独立HOME/CODEX_HOME不等于全部child独占TMP。
- 仅三项合成事实/边界/工具任务，不宣称完整能力、科研有效性、官方Provider/Web或取消恢复验收。

## 最终冻结与唯一三任务fake

Snapshot位于 `.cache/multi-model-prepare-20261114/Snapshot-multi-01`。独立重算fullSourceMap `8cba8236468af957ba3877873f56668ec79309aee36eabee1e13312d5f4af806`，168完整文件/146 SourcePins、五个manifest及所有case文件SHA逐项吻合；最终六运行资产与已审稳定pin相同。实际HEAD6fcd3d4a/cleanHeadClaim=false，未把混合工作树说成干净版本。清单见evidence/frozen-before-fake.json。

代表GLM synthetic路由的唯一fake完成三case：实际4fetch=1+1+2，4预留/4已知结算合计416 token，未阻断、预留0。三个不同thread/Worker，工具case真实commandExecution completed/exit0、输出含冻结nonce且最终exact，fake实际第二次请求回传工具结果；初始请求未含nonce，两个无工具case的command均空。

本独审另核3PID均ESRCH、3Adapter端口及fake端口均ECONNREFUSED，冻结后168文件再次hash0漂移；synthetic journal仅1 owner/1 grant/4 reserve/4 settle，未重置owner。evidence/frozen-fake-final.json保逐case计数/退出/范围；该fake不代表五个真实模型效果，不扩作完整能力/科学/Web/取消恢复验收。

使用skills：requesting-code-review、verification-before-completion。subagent：multimodel_review（本独审），未再派子代理、未调用MCP。无真实Provider/owner/token读取，未改Root/作者/冻结目录。
