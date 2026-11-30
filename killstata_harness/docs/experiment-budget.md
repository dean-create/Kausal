# S02c 实验台账与批次准入规格

> **2026-11-22 现状对齐**：真实实验控制目录（`~/.killstata-harness/eval-control/harness-local-web-2026-11-13`）已按 `uncapped` 模式初始化并记录至 `seq 143`、`knownSpent 955,846`（见根 [PROGRESS.md](../../PROGRESS.md) §3 与 Source-04 [SUMMARY](../evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md)）。下文 L5–L45 保留 2026-11-13/14 实施时的历史节点表述。

2026-11-14当前授权：用户允许按需使用根token.md且无总token上限，替代旧10M总额；必要真实调用仍先冻结批次，批准引用指向本次用户授权，真实候选应用另行确认。原共享owner/每请求账本/批次范围/unknown停排不取消。token.md只由可信开发执行入口临时读取，不持久注入普通设置或产品自动加载；根Git已忽略它。原授权与修订见根a.md第8节。

代码状态：c0u已独审/实际接入，相关89/688断言＋运行器13/63、strict types0，相关源无漂移；详evals/report-evidence/c0u-uncapped-20261114/SUMMARY.md。真实owner路径已只读核不存在；未改写任何旧账。以下旧10M及有限额度算式保作原有限mode/历史证据，新本计划按末尾uncapped规格实施。

原计划全部DeepSeek开发实验共享10,000,000 input+output token；不属于Codex开发Goal预算，也不是普通用户会话额度。此文件不批准任何真实请求或真实候选应用。

本地fake工程链已实现，当前同源门禁见[SUMMARY](../evals/report-evidence/s02-provider-usage-20261113/SUMMARY.md)。真实owner/批准grant未初始化，真实Provider0；一次未定位的实验Gateway测试超时仍保留，不因后续绿色宣称修好。

固定计划ID为`harness-local-web-2026-11-13`，真实控制目录为`homedir()/.killstata-harness/eval-control/<ID>`。可信operator显式初始化owner；缺文件不能自动造零历史。`createPlanExperimentFactory()`绑定这些常量，CLI不能覆写owner/总额。批准文件只引用已取得的人确认，不提供密码学身份认证。

`prepare`核清单/批准并登记grant；`openRun`对case/rep/role持久claim；`start`再次核验后才读取key。每次`accounting.reserve`还会复核批准有效期、同一manifest与源码/case，评分前再核完整case（含reference）；已在途请求仍可结算。旧real-image/real-deepseek/real-tool-turn、Web real、real-model-check和record-session入口提前拒绝，真实批次统一走批准factory。

## 责任与来源

- 一个固定plan owner、一个控制目录，位于每题输出、候选与冻结源码副本之外。新experiment/batch/进程不重置额度。owner初始化单独显式操作，不在缺文件时自动造零消耗历史。
- runner从用户确认的完整批次清单绑定owner、experiment/batch、允许模型/endpoint、调用数/大小/预留上限、源码/评分版本hash及停止条件。模型请求、Web和工具不能选择owner或审批状态。
- Gateway可注入可信实验预算钩子；普通startGateway不注入，不扣实验10M。UI消费统计也不作预算账本。
- 所有真实chat fetch（主链、候选、提案、重试、压缩、探针）均由同一Adapter入口在fetch前准入，终态向Codex发出前结算。real-image直接fetch等开发旁路须改走同一批次绑定工厂；缺实验配置即本地拒绝，不能读取key后“试一下”。

## 最小持久账本

建议严格版本化JSONL：owner头（固定ID/limit）、批准grant（manifestHash/范围）、reserve（唯一requestId与批次/角色/预留）、known settlement（raw input/output/cache及结果）、unknown（原因）。seq连续，追加后fsync；独占writer/序列化准入。坏JSON/版本/断尾/冲突结算/写失败均fail closed，不能默默跳坏行、truncate或换新路径继续。

准入满足knownSpent+outstandingReservation+newReservation<=limit，且批次已确认、请求数/模型/endpoint/请求体范围未超。先持久预留再真实fetch；重复requestId拒绝。相同终态重复结算幂等，冲突停止。任何pending/unknown在重启后继续占用并阻断新增，不因旧进程已死释放未知费用。

预留来自已批准清单的保守请求上限，须在extraBody合并后核最终output cap并限制请求体；不假装字节长度就是精确tokenizer。若实耗超预留仍完整记账并停止新增；不能承诺Provider在途绝对零超支。

## raw usage与流终态

- 使用转换前原始字段存在性。prompt_tokens/completion_tokens必须非负安全整数；若提供total_tokens必须与二者和一致。cache/reasoning是子项，不重复相加；缺cache可保持未知，不能伪造0。
- 正常完成或max-output incomplete且有权威终态usage才可known结算。发出后的fetch异常、坏JSON/流断/无终态/缺input或output、无权威usage的402/429/5xx保留预留并将整个owner锁住未知；Codex可得到本地错误，但后续上游fetch数不再增长。
- 已报告的中间usage不保证流失败后的最终账；未知不能靠换experimentId或普通重试逃过。402立即停排；不自动切Provider。
- raw observer与budget必须区分：普通统计故障可降unknown而研究继续；实验账本结算失败必须在最终响应前阻止该实验继续。

## 验证顺序与退出

1. 独立owner纯测试：120消耗含cache80/reasoning5只扣120；错字段/total矛盾/负数/溢出；重复/冲突；额度恰好耗尽；并发各reserve80仅一能准入；ledger/lock损坏、读写失败。
2. Adapter本机fake集成：reserve落盘前上游0；settle落盘前不发最终completed；流断/部分/无usage/HTTP错误之后换实验/重试仍上游不增长；extraBody覆output cap被拒。普通模式不受实验owner影响。
3. 在reserve与settle边界硬杀子进程再打开owner，未知保留；并发runner拒抢锁、不盲杀进程。冻结副本/不同输出目录共用同owner。
4. 枚举所有计划内真实脚本，缺授权清单0请求、0key读取；没有静默直连旁路。
5. 工程出口通过后才准备具体DeepSeek批次清单按D7询问一次。当前真实调用0，真实能力/主链验收仍未完成。

实际0.166请求身份先在s02-usage-probe-20261113验证普通/显式compact，后由model-adapter/test/codex-usage-identity.test.ts补验并发、429重试、自动compact及rpc重启resume（3/0/48，Provider0）。这不是这些路径的完整预算验收；预算的owner绑定不依赖模型自报thread/turn，UI归属缺身份则unknown，不能猜当前线程。


## c0u 显式无总额模式（已独审/实际接入）

仅evals/runner/budget.ts、experiment.ts及相应新测试/必要类型调用兼容；Adapter会计接口、CLI owner/limit覆盖禁令、批准/源码/case校验、旧real入口提前拒绝均不改，不读取token.md/任何真实凭据或初始化真实owner。可信BudgetOwner.create/open与ExperimentPolicy的limit/expectedLimit扩为number|null：只有显式null表示无总额，undefined/缺省/NaN/Infinity/bool/非正/非安全整数仍真拒，不以MAX_SAFE_INTEGER冒称预算。原正数mode的头与所有journal记录保持version1及既有行为；新null mode用version2头/记录，open由显式expectedLimit识别对应版本，跨mode/未知版本/旧头不符真拒且保字节，不能自动迁移/重建/reset。若实际发现旧真实owner，本片不改它。

null只去掉总量比较，批次maxRequests/maxInputBytes/maxOutputTokens/reservationTokens与nonce/run claim、有效授权/源pin/模型/端点及所有unknown/冲突/写失败锁仍照原要求。snapshot.limit=null、availableTokens=null、blocked=false明确表示未设总额度；unknown仍blocked=true且保预留，不能把所有null当有额度或把无上限当usage0。knownSpent/outstanding/seq仍精确安全整数；无总额时以BigInt核计数表示范围，溢出不得舍入/绕回继续（有限mode原LIMIT_EXCEEDED语义保留，表示范围不是财务额度）。known结算仍完整记录且实耗超reservation停排；未知/402/无usage等后同policy新Adapter/newexperiment都不得新增fetch。

experiment.PLAN_LIMIT改显式null、保PLAN_OWNER_ID和控制目录；factory inspect/ready只对有总额mode检查总额/剩余，null仍核批次范围、源/批准及blocked，不能提前读key。estimatedTokens仍必填正安全整数用于记录，不要求<=null；有限mode照旧。批准文件仍须精确绑定冻结manifest，引用2026-11-14用户授权即可，不再为本Goal必要真实调用逐批重复问；候选真实应用不在此授权。此片不改endpoint策略，官方DeepSeek仍默认；用户提供的其它明确DeepSeek接入如需使用再独立定可信范围，不能任意放开模型/浏览器目标地址。

先保原baseline，再新case原红→最小绿：null明确可创建/准入，已知累计超过旧10M仍记账并按新有限批次继续；pending/unknown及重开保预留/停排，重复known幂等/冲突拒绝；同owner跨batch不归零。有限version1旧测试/原journal字节语义保留，null/数值跨mode/坏limit/unknownversion真拒保原，范围溢出真拒而不返回舍入数。factory无总额能prepare/open/start/逐次reserve并受maxRequests/output/源/批准过期约束；错误批准0key/0fetch。用真实假上游证明有限批次数尽及unknown后fetch数不增，而不是仅snapshot字段。独审后Root串行接入，跑预算/runner/Adapter相关与strict types；无真实Provider、模型、token读取或真实owner文件操作。不能把本片绿色当真实模型或完整S12验收。


## c0v 明确的SCNet GLM试验目标（已实施）

用户2026-11-14明确SCNet可用GLM，Root只GET验证GLM-5.3-Flash在列表，尚无推理。沿同一factory/owner/账本，不旁路或把GLM写成DeepSeek。GatewayExperiment type-only模块新增可选providerId（deepseek|zhipu），省略仍deepseek；同一类型供实验manifest/policy引用，不把类型模块变成运行工厂。Gateway实验线程绑定和ProbeTarget采用真实providerId；非法provider真拒、metadata只有限字段，provider变更令旧capture粘性失效，accounting仍原ref，普通配置/凭据优先级不改。

createExperimentFactory的可信policy增加可选provider（缺省deepseek）及可选非空有界modelPrefix；manifest必须精确匹配policy provider及prefix，不凭endpoint或模型文案猜归属。默认createPlanExperimentFactory()保持官方DeepSeek；仅新增显式target="scnet-glm"，固定provider=zhipu/baseURL=https://api.scnet.cn/api/llm/v1/modelPrefix=GLM-，未知target或非GLM模型真拒。owner ID/控制目录/limit=null/批准/source/case/每请求范围与unknown停排全部复用，不允许任意URL或owner覆盖。实验start成功GLM分支把providerId传到Gateway（只GLM增加该可选字段，默认DeepSeek packet/wire保原）。

CLI仅增加可信operator的--target deepseek|scnet-glm；默认仍deepseek，SCNet GLM的readKey闭包只取SCNET_API_KEY，不借DEEPSEEK_API_KEY；key仍start复核后读取。不自动加载token.md或持久改任何用户配置。run-all显式把非默认target传给同一run-one，结果/摘要记录实际provider/model/endpointID供分组，新增字段不替换旧评分/首评；离线fixture可显式provider=zhipu/modelPrefix=GLM-但仍只能小额synthetic owner/127端点和假key，不能与真实--target混用或读取实际env key。旧fixture未提供provider仍deepseek；真实CLI不能选owner/limit/任意endpoint。

先红绿后独审/Root串行接：default deepseek旧测试/普通Gateway wire保持；GLM factory→start→Gateway实际线程绑定provider为zhipu、模型/URL精确一致，ProbeTarget metadata/provider binding正确、provider旋转旧capture永久false、accounting严格同ref。错provider/错前缀/错endpoint/未知target/fixture混用真拒且0key/0fetch；父run-all对子target正确传递可用合成spawn记录或真实fake runner验，不发真实请求。有限批次耗尽/unknown/换target同owner不重置，原批准-source-case校验保留。不得修改providers全局tested状态或用GET模型清单授能力verified。仅离线合成/env-i/自有HOME/现依赖，不读token.md/真实owner/Provider；真实GLM短批次由Root在同源冻结、授权引用与账本就绪后运行，真实候选应用仍单独确认。

## c0m 多模型对照的有限厂商身份（已实施）

用户2026-11-14要求测试其他模型。SCNet已GET列出DeepSeek/GLM/Qwen/Kimi/MiniMax；Root选择同一组合成事实/边界/工具回读任务，固定模型、源、评分与有限批次，真实调用沿原owner记账。结果只代表该服务路由和该小组任务，不改普通provider的tested状态。

最小接线仅扩私有ExperimentProviderId为现注册表五个ID：deepseek/zhipu/qwen/moonshot/minimax。factory/ProbeTarget/Gateway入口严格拒绝其它ID，start对所有非deepseek传真实providerId，deepseek原packet保持；目标capture仍固定原会计/来源/provider且变化粘性失效。现CLI --target与官方DeepSeek、scnet-glm策略不扩成任意URL；Root可信开发driver可用既有createExperimentFactory显式固定SCNet端点/具体模型前缀/原owner，模型或前端不能指定这些参数。普通凭据优先级/权限/loop不改，不读取token.md或真实owner。

先离线红绿：逐厂商factory→start实际providerId、metadata/capture/真实fake Gateway线程归属一致；未知/错model/错URL真拒且0key/0fetch，旧DeepSeek/GLM wire与原预算/guard门禁保留。仅最少既有文件/新增包内tests，strict types、独审后Root串行接。真实五模型批次由Root另冻结、唯一fake验证后运行；任何unknown/402保原账停排，普通case失败保首结果/停止该模型批次，不挑最好结果或静默重试。

实际证据：[c0m SUMMARY](../evals/report-evidence/c0m-multimodel-20261114/SUMMARY.md)。作者22文件269/2345，独审58/499，Root真实树5文件92/771及strict0、117相关源0漂移；未用这些fake结果宣称真实模型质量。

## c0h 用户确认的HTTP402有限继续（已实施并按授权执行）

真实SCNet DeepSeek返回402无usage，原owner已记unknown并保留1004096预留。用户明确允许仅继续本次Qwen/Kimi/MiniMax三批：遇明确402止该model、原账不改，允许下一家；其它unknown/超时/坏账/范围变化仍全停。授权ref=user-http402-exception-20261114，限null总额模式，不适用于有限额owner、普通研究或未来其它实验。

最小方案：可信operator给同owner追加一次不可扩写的http402_continue授权记录，绑定历史明确402的request IDs及最多3个完整BatchGrant（精确manifestSHA/model/endpoint/全部上限）。不改owner头/旧settle/usage/null/knownSpent/原预留，不从HTTP状态推定0消费。只有被此记录覆盖的旧402或这三个精确grant随后402可免全局halt；发生402的batch仍拒新case/request。新grant/已有grant的open/start/reserve都核许可精确范围，未列批次和错hash先拒且0key/0fetch。snapshot另给有限授权/已确认402 IDs/失败batch事实，unknown和预留仍可见；driver只据该明确事实区分“停止本model”与“全局停止”，不忽略所有unknown。

无授权时旧wire/错误/快照语义保持；finite owner、非402/缺seed/重复seed/无效scope/重复或冲突授权真拒且旧账字节不改。追加授权及新402经reopen保原计数，旧reader遇新record fail closed；其它halt原因/写失败/计数溢出绝不可被豁免。模型/HTTP请求不能生成或扩大此授权。先synthetic历史known＋402保预留原红→绿，三批有限继续/本batch停/外部批次0key/后续timeout全停与相关预算/guard回归；独审后Root精确接/新冻，Root唯一操作真实owner。冻结首五模型批次/评分/题目与已得GLM首结果保留，不重跑GLM/DeepSeek。

实际证据：[c0h SUMMARY](../evals/report-evidence/c0h-http402-20261114/SUMMARY.md)。Root92/748/types0/119源0漂移；独审72/648，03唯一fake9HTTP且硬停/其它unknown负例保留。Root实际只追加一次许可并测试三家，各首次402即止本model；旧账前缀/unknown/预留未改。最终结果见[五模型SUMMARY](../evals/report-evidence/multi-model-20261114/SUMMARY.md)，不把服务阻断记作模型答错。
