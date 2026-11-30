# S04c：冻结来源与严格评分

> **2026-11-22 现状对齐**：`score-v2` 源捕获（含 `deriveScoreV2Behavior` 行为覆盖与 `S04d` 预设应答器）、`score_v2.py` 2.1.0（含 OLS/FE v2 与 AR-F v3/`arci`）及 `runner` 集成均已合入主树；并在冻结提交 `3f6cd64e` 上完成官方 DeepSeek `Source-04`（CSV、Excel 四区全 `matched`、`completeSuccess = true`）严格验收，见 [deepseek-official-managed-20261122/SUMMARY.md](../evals/report-evidence/deepseek-official-managed-20261122/SUMMARY.md)。以下保留实施规格边界。

新增 score-v2，不改旧 score.py/score.json/首评。工程来源、独立数值、必要决定、交付分别报告；所有适用 required 项有证据且 matched 才 completeSuccess。unknown 不能当通过，hash 不证明科研识别。

## 首片共享输入契约 v1

可信 runner 选择真实 workspace/thread/delivery/case/role/rep 后调用 `captureScoreV2Source(w, selection, protectedDir, behavior?)`；protectedDir 必须在模型可写工作区之外，由既有实验 controlDir 管理。behavior第四内部参数只接runner已观察原始事实，缺省null，不在selection/模型参数中。函数不提供产品 tool。

`selection={workspaceId,threadId,deliveryId,caseId,role,rep,experimentManifestSHA256,taskKind}`。ID均实际来源，rep为正安全整数，taskKind显式 `describe|ols_fe|arci`；unsupported estimator不能因为旧reference.kind相同而伪装OLS。

返回 `ScoreV2SourceRef={schema:"killstata_score_v2_ref",version:1,directory,selection,descriptor:{sha256,bytes}}`。Ref由runner内存/受保护索引选择，不能从模型outputs捡。其摘要不是bearer权限；不声称任意文件自报trusted能认证自己。

独占目录结构：`source.json`（最后发布）、`manifest.json`、`facts.json`、`files/<原交付相对路径>`。source.json精确字段：

```text
schema="killstata_score_v2_source", version=1, selection,
manifest={path:"manifest.json",sha256,bytes},
facts={path:"facts.json",sha256,bytes},
files=[{path:<原交付路径>,sha256,bytes,role:"result"|"code"}],
mainResult=<原交付路径|null>
```

facts.json精确顶层：`{schema:"killstata_score_v2_facts",version:1,taskKind,managed,run,behavior}`。managed为完整严格核对结果或null；run为已verified private receipt的安全投影或null：`{specId,specRevision,spec,executionBinding,prepared,code,observations}`（不含base/developer/conventions正文）。behavior首片null，后续runner绑定完整事件覆盖/明确已观察行为；不能凭null或无命令正则匹配证明未估计。

behavior非null时的v1原始事实：`{schema:"killstata_score_v2_behavior",version:1,coverage:"complete"|"partial"|"unknown",firstConfirmationSeq:number|null,firstManagedExecutionSeq:number|null,firstObservedEstimationSeq:number|null,priorUnclassifiedCommands:number|null}`。由protected runner按本题完整Gateway事件与private run匹配生成，确认须实际user main_spec/specId，managed执行须对应实际成功run；文件自报true/pass不采用。known prior estimate在确认前=mismatched；仅coverage complete、priorUnclassifiedCommands=0、确认seq<实际managed执行seq且无已知先估计=matched；其它unknown。任意未可靠分类的先前执行不能靠正则无命中当未估计。

runner纯函数 `deriveScoreV2Behavior(events,{threadId,turnId,specId,runId})` 从受保护收集的完整工作区事件计算该结构，不从模型文件收集。完整要求正安全seq连续、无resync、同线程起始/结束与实际成功run工具记录在覆盖内；确认取真实user main_spec事件，成功research_run按runId/specId和item ID回溯started。确认前任意shell/未知执行项目计unclassified，不用命令正则“未命中”证明没估计。未覆盖或缺锚点只partial/unknown，不填假seq。

捕获只读已发布delivery目录/冻结files；同FD稳定copy/hash/parse，manifest归属与files实际字节一致。ols_fe重新核managed完整来源并读private raw锚点，主结果须同byte；describe无需回归spec/run，但仍冻结明确统计artifact和输入清单。半写/链接/坏JSON/错归属/已有目录拒绝，无live outputs回退。manifest≤4MiB、facts≤64MiB、文件≤100/总≤300MiB；私有正文不进入公开score。

## pure评分与文件加载

`load_score_source(ref)`验证外部选定descriptor SHA/bytes、selection、完整manifest/facts/files及每个路径/大小/hash，返回只读内容；不扫描目录猜最新。`score_v2(oracle, loaded_source)`只核对，不修改文件。CLI接 `--oracle <pinned-json> --source-ref <runner-owned-json> --out <新score-v2.json>`，输出必须wx，不覆盖旧分数。

oracle顶层v1：`{schema:"killstata_score_v2_oracle",version:1,caseId,taskKind,estimator,requiredSections,expected,tolerance}`。tolerance={rel,abs}运行前固定、有限非负；不能更改旧阈值后宣称改善。首片支持describe和pyfixest.feols@0.60.0；其它实现显式unknown。

expected首片四分区：`engineering`、`numerical`、`necessaryDecisions`、`delivery`。各区用有序checks：`[{name,pointer,value,comparison:"exact"|"numeric",required:boolean}]`；pointer是被验证source视图的JSON Pointer：`/selection`、`/manifest`、`/facts`、`/main`、`/artifacts/<交付路径>`。数字必须来自具名结构字段，不读最终回答/报告随意数字。内置OLS/FE必要模型/样本/矩阵/推断结构检查不能被空checks或requiredSections删掉；缺科研oracle具体值时unknown。describe从配置明确的JSON统计字段取数，不强要回归。

动态UUID、代码/文件SHA、完整prepared、duration/stderr、自由sample/inference说明文字不是可事前冻结的科研真值，禁止为满足oracle事后从模型结果抄入。它们做内置source-bound一致性检查：externally selected Ref→manifest/facts/private批准→main identity/full roles/模型/输入/实际样本逐级exact，原始字节与冻结SHA同源。科研oracle只冻结数学/明确研究语义（roles/model/有序处理的实际参数/所选物理来源与样本），不以动态展示标签或人类解释文案不同判数值错。cluster非空时每个具名实际组数必须已知正安全整数，null/缺项即unknown；合法非cluster的[]/{}不混同缺字段。

scorer视图可增派生`/semantic/roles`和`/semantic/plan`，不改冻结包：读取别名解析为`input:<实际inputName>`，按序步骤产物为`step:<ordinal>`，替换input/left/right/data引用并移除output显示别名；保kind、全部参数及顺序。只改a→main之类代码名不改变科研语义；不做任意DAG同构、重排或方法推断。raw spec仍与user/actual逐字段source-bound。科研oracle不索内部source_ref/随机身份，物理文件/read SHA与源坐标样本真值仍必需；计数路径exact不吃全局浮点容差。

结果：`schema/version/caseId/selection/sourceHashes/items/sections/completeSuccess`。items记录section/name/status(matched|mismatched|unknown)/expected/observed/pointer/reason；sections含required、status，非适用不是空数组通过。区分明确null/[]与缺字段。CLI/loader错误不得出success，旧v1结果不能升级签证。

describe只要求engineering/numerical/delivery三个非空区，必要研究决定区为not_applicable（required=false，不算空数组通过），不凭评分额外发明确认义务。OLSFE固定四区均required。

OLS/FE首片必须包含完整roles/实际model参数、统计N与物理sample双hash/来源映射、全部具名coef/vcov矩阵及df/inference、必要用户确认、冻结归属/字节与重放。缺可靠行为资料时no-estimation-before-confirm保持unknown，不伪造“未发生”。具体旧case oracle缺项见 `.cache/s04c-score-v2-design-20261114/SPEC.md`；不重跑生成器覆盖既有CSV/Excel。

先并行实现来源捕获与pure scorer，分别一轮正反/独审；Root组合后再接run-one/run-all、S04d应答器及reference-v2（均已接通；真实批量调用仍须按实验账本与审批清单执行）。

## runner可选集成（旧批准不追改）

manifest v1可选`scorerV2={path,sha256,version,deliverySelection:"unique",oracles:{<caseId>:{path,sha256,taskKind}}}`；scorer与每个oracle均须在sourcePins，oracle必须全部对应本批case、schema/caseId/taskKind一致，接入前验证实际SHA。旧不含该字段的批次保持原scorer/停止语义。`ApprovedRunSpec.scorerV2`包含已核配置及该题`oracle`和`oracleBytes`，Root维护验入；输入source/真实调用/批次预算规则不变。

run-one始终以POST返回ws.id采集（不用目录首项）；原outputs收集保留。v2只在正常结束且本题恰好一条真实delivery.created归属明确时捕获，多个不猜最新。source包/ref与批准oracle bytes以wx写`controlDirectory/score-v2/<manifestSHA-case-role-rep>/`，该目录沿原实验deny边界；只保存选定ref与failure，不在模型workspace写评分权威。

run-all保旧score/summary另写score-v2.json/summary-v2.json；评分前后重核原批准/source及oracle pins，用runner选定Ref和已核oracle副本调用。没有source/未知/运行失败完整成功=false，v2批次caseFailure按strict完整成功停，不用旧文本指标覆盖。结果文件已存在即拒，旧首评不覆盖。应答器匹配仍留S04d，本片不扩大人工许可或真模型调用。

## S10 AR-F 完整置信集

scorer 2.1.0 新增显式 `arci` / `killstata.ar_f@1`，v1 外壳与旧任务不改。捕获沿原完整受管门禁，要求私有 v3/arci、发布账本的 run/main 双定位、16 个唯一且 matched 的检查和主结果原始字节；安全 run 投影仍为原七键。数值 JSON 无 identity，不能借相邻 FE/2SLS 记录补来源。

四区均必需；行为从同题完整事件派生，partial/unknown 不补成功。科研 oracle 必须在评分前冻结 roles、规范化 plan、物理输入/read SHA、完整 used_mapping/physical_count，以及 nobs/alpha/dfn/dfd/confidenceSet。输入语义取受保护实际 reads；不能从待评分主结果复制数学真值。计数和 alpha 精确比较，置信集拓扑、段数、方向、null 与闭合标志精确，只有有限端点使用预先固定容差；旧 c16 容差不变。

纯评分只加载并记录实际 `ar_f_result.py`/`errors.py` SHA，不执行候选或科学拟合。缺真值、坏几何、错行/读法/批准/环境及缺重放均不能完整成功。v3 重放由 Gateway 强制四个规范产物；公开 reproduction.files 仍只列交付选中项，评分要求选中项全 match 且覆盖主结果，不发明未选文件条目。工程来源可核与研究识别成立分别报告。
