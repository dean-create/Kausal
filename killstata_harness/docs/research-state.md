# S07：只读研究事实、精确来源与定点读回

> **2026-11-22 现状对齐**：A/B（collector、HTTP、新线程工具、答案回执、画像/字典适配器）与 S07 手动压缩/冷恢复/fork 隔离已实现并实测（见 `evals/report-evidence/s07-recovery-20261115/SUMMARY.md`）；仍缺自动压缩、长输出分页与真实长短上下文对照。以下保留 S07 规格设计边界，基于 `.cache/s07-state-design-20261115/DESIGN.md`。

公共types由Root维护于`packages/contract/src/research-state.ts`。

## 单一collector与reader

`research-state.ts`导出`ResearchStateService`，构造参数`(w:WorkspacePaths)`；`summary(context)`、`read(request,context)`、`forModel(raw,context)`。context固定`{threadId,turnId:string|null,isCurrent():boolean,readThread():Promise<unknown>,volatile():unknown}`；Worker另注入可信channel=model/http供transport选同一reader页限，不接受客户端覆盖。readThread来自原RPC的thread/read，不ensure/resume/startTurn，不读取rollout文件。volatile只含同thread的bootId/active turn/pending投影，不含usage计时或无关notice seq。

- 模型输入严格两种`summary`或`read(snapshotId/refId/expectedSHA256/offset/limit)`，额外字段拒；workspace/thread/turn由Core注入，模型不能填写。Plan/default均只读，probe不注册。
- 读取已有ledger/答案/原产品-thread指令snapshot、输入及读取确认、已持久结果索引、completed run与冻结交付/报告、当前pending/计划/未交付标记。仅当前thread事实，workspace共享输入标共享且“本线程是否实际使用”未知；actual read只取completed原观测。
- 现有legacy答案无原turn/item，只能明确legacy/unknown；不伪造原回答精确出处。过程结果索引不是历史库，同path已覆盖版本只能从已有run/delivery恢复；没保存就unknown，不自动重算。字典当前绑定/运行绑定缺证据、usage只读peek缺失时unknown，不能调用会计算的DataProfile.get或写账的UsageStore.read/list。
- 当前mainSpec只是最近user决定；执行就绪/授权不在此工具裁决。所有自由文本归data，引用既有gateway/codex记录也不授执行权、预算或科研认证；不调用confirm/reply/prepare/capture/exec/Provider。

## 事实截点与引用

1. 逐FD稳定读取、拒文件及祖先链接，记录原bytes/hash及目录集合；原JSON重复key/非有限/坏身份拒或明确该类unknown，不能把损坏当“没有事实”。Codex thread.id必须与context匹配；去除research_state动态工具项及其输出，避免自身递归膨胀。
2. 在收集前后核同一RPC/scope、volatile有意义值、所有文件/集合，改变则state_changed/409，不无限重试。单个summary不重复thread/read来拼时刻；SDK历史是否完整未实测则thread/answers coverage最多partial，不声称读到全部。
3. cutoff三hash分别覆盖所有选定磁盘事实、过滤后的Codex原IDs/内容、同thread volatile。snapshotId为domain+规范化scope/cutoff/facts/refs/coverage/omitted/warnings的SHA，排除capturedAt与snapshotId自身；同源同截点重复id相同。
4. 私有`w.root/research-state/<snapshotId>.json`0600只存有界类型化定位/hash/公开投影，不复制无界对话。它是可重建缓存，不是权威会话；不入事实源或cutoff。缓存同ID不覆盖，读回仍核原来源，旧snapshot不能指向最新同名结果。
5. ref只开放类型化来源：ledger决定/legacy答案、Codex原turn/item、输入读法、私有run事实、冻结delivery/report/指令摘要。客户端只给refId/hash，不接受路径/URL/代码。settings/auth/provider keys/token文件永不入白名单。缓存scope错误404、原source改变409、已消失404，不跨thread/fork/工作区补猜。
6. 全文JSON采用固定canonical UTF8（明确为投影序列化），原文本不trim改写；offset/limit按Unicode code point，默认0/4000、limit≤12000、单response≤64KiB，nextOffset/totalChars明确。text ref上限8MiB；更大或binary只提供download_only及已有冻结下载定位，不塞全文入模型。不能靠“最新结果”猜文件。

## 有界输出

summary硬限16KiB，公共facts最多24/refs最多48；收集候选最多512 refs/4096目录项、单元数据2MiB、原成果仍沿64MiB。优先当前规格/最近完成run和交付/pending，再给inputs/versions/历史；超出用omitted和该类原记录index ref明示，不静默补0。索引ref从白名单原来源生成，不把research_state输出再作为研究事实。原源过大/类别缺失coverage partial/unknown，不能因省token授更多权限；总无法有界返回用state_limit/413。

`ResearchStateError`固定code/status/message：state_invalid400、state_missing404、state_changed409、state_limit413、state_unavailable503（取消/原scope过期也409）。错误不带私有路径或凭据。用该同一parser/collector/reader接tool与HTTP，不能各自实现口径。

## 接线与分片验收

- 新thread注册research_state工具，Worker沿dictionary handler模式固定原RPC/thread/actual turn、await前后guard，只读取。旧thread不修改原工具/指令snapshot；无新工具时走同源HTTP，不能把reference源码等同npm0.166.0能力。真实旧resume工具注册另测。
- 锁定npm0.166.0已实测：cold resume带新dynamicTools虽RPC成功，模型实际仍旧工具；新thread同新schema正控可见。3本机假请求/Provider0/工具执行0，原指令和历史保留；据此新工具仅新thread，旧thread用HTTP事实面板，不声称增量注册成功。证据`.cache/s07-native-tool-probe-20261115/FINAL.md`。
- HTTP `GET /threads/:tid/research-state`、同路径`/refs/:refId?snapshotId&expectedSHA256&offset&limit`，原Host/Origin/认证/工作区边界保留，未知query/重复参数/坏范围拒。
- A先collector/reference边界与假Worker注册/取消、同源HTTP/Web投影。新来源正确、同path换bytes、错scope/hash、目录链接/读取中改写、注入confirmed=true、只读调用计数0必须有真实负控。私有源与预算字节前后不变，仅允许派生cache新增。
- B后补新精确答案回执（原questionId/turn/item/call/rpc/原文/接受结果，旧记录不回填）及只读画像/字典adapter；A的unknown缺口不能当B已完成。
- C用受控假上游Native/Web压缩/重启/fork组合、明确新回合vs原动作重试，证明不重复命令/答案/预算owner或unknown预留；真实短长DeepSeek对照另冻结清单并按原审批，不现在调用。

## B：新回答原文与既存画像

- 新问题回复先保存私有`answer-receipts/<thread>/<interaction>/received.json`，含原question IDs/全文/options/card、nativeQuestions原数组或null及Gateway收到的完整answers、原RPC requestId/method、已观测turn/item/call/tool。RPC instance UUID是Gateway本进程标签，不冒充Native身份；缺原字段为null，不从最新turn猜。
- received成功保存后才处理原finish并回复原RPC；另存dispatch，分别记录Gateway返回/失败与RPC写入/失败/未尝试。写入stdin不等于Native确认，nativeAck恒unknown；只有received时处理结果unknown。批准仍由原ledger/执行门禁裁决，receipt从不授予权限。
- 完整回复UTF8 JSON上限64KiB，每题最多32字符串、原问题最多64题，含卡received最多2MiB。HTTP流式限量后再fatal UTF8/JSON解析；Worker核原问题ID/类型/有效Unicode。合法长答案不截断，UI仅校验空白、不trim提交值。旧answers格式与原话核验保持；旧记录不回填精确出处。
- 取消或原RPC替换后拒绝新答复；新增保护覆盖有actual turn的legacy主卡，替代其原有取消后仍可确认的兼容例外。必须先保存原行为失败复现，再修与更新对应旧测试。
- 画像仅在原compute成功且来源/结构/原bytes校验后写`CODEX_HOME/harness-data-profiles/SHA256(inputName).json`0600私有回执，绑定原job、输入SHA、读取确认、计算器指纹及profile SHA/长度。只读API不get/计算/写账；旧画像无回执unknown，坏回执拒绝，源/读法/实现过期明确stale，不找目录最新文件替代。
- 当前字典只消费上述同源已有画像，保原revision/digest/user或unconfirmed来源；它不代表历史run当时的字典，run.dictionaryRevision继续unknown。已有画像仅表示最后成功且仍匹配的观测，不表示在途refresh已成功。
- collector将适配器内部文件纳入原Sources稳定读取；全部async assert后，调用方同步finalize计算器/文件/目录，再核scope/volatile并返回，避免最终await间隙。内部路径不输出。新typed locators分别支持新回答、已有画像与当前字典，不允许客户端输入路径。
