# S04b 第一阶段：实际指令与技能快照

> **2026-11-22 现状对齐**：S04b1（产品快照 `execution-snapshot.ts`、线程指令收据 `instruction-snapshots.ts`）与 S04b2（代码固定 `managed-code.ts`、受管执行 `managed-run.ts`、严格交付 `managed-delivery.ts`、重放 `managed-repro.ts`）均已合入主树，并随 Source-04 官方 DeepSeek 及 Phase 4 干净安装（13/13 逐字节重跑）完成验收（见 [portable-reproduction.md](portable-reproduction.md)、[report-reproduction.md](report-reproduction.md) 及 `deepseek-official-managed-20261122/SUMMARY.md`）。下文保留当年 S04b1/2 实施边界。

2026-11-14 历史节点记录：S04b1a/b/c 已接主树，证据 `evals/report-evidence/s04b-thread-instructions-20261114`。目标是固定新工作区产品指令与技能、每线程用户约定，旧线程重启/resume/fork不借用新版本。不是整个引擎代码/环境冻结，也不是来源签名或科学认证。Root维护主树与公共contract；本目录只交可实现规格。

## 已读到的事实

- `codex-home.ts:48` renderConfig每boot读live compact；`:83–88`先删CODEX_HOME/skills再复制live skills；`:111` baseInstructions读live文件。
- `worker.ts:209–212` threadParams每次组live base/developer；`:241–244` cold resume再次传完整threadParams；`:298–299` fork只剔除developer，仍传live base。不能用“同worker旧loaded线程没有变化”证明重启不变。
- `developerInstructions`包含固定产品文字、工作区路径及conventionsSection；只保存conventions文本但恢复时重新运行新模板，仍可能改实际developer指令。
- `conventions.test.ts:64–77`已测同worker旧V1/新V2，但没有cold restart。`:89–98`保证约定不泄露到公共接口/事件/outputs；新增全文sidecar须放CODEX_HOME内部，保此行为。
- skills当前7个有效SKILL.md目录、无链接；总树8文件22514字节含根规则文件（原名CLAUDE.md，现已更名为skills/AGENTS.md）。必须沿原规则仅收含SKILL.md的目录，skills/AGENTS.md/CLAUDE.md不应被新快照意外加载。
- 源码参考HEAD与codex.lock一致`3026a8e54e0f48c4d8074cd700f35b0697abc329`。参考`thread_processor.rs:1792–1811,4215–4216,5535–5536`将base/developer作为ConfigOverrides；`:234–240`说明running resume会忽略override。当前npm0.166.0的真实cold行为仍须后续假上游验收，源码不是运行证据。

## 第一片 S04b1a：纯快照存储，可独立验收

只新增`apps/gateway/src/execution-snapshot.ts`与`test/execution-snapshot.test.ts`。不接HTTP/Worker/Workspace、不spawn、不读全局用户目录。显式输入目标目录和已确定源路径；不由环境变量指定另一版本。使用既有fs/crypto工具，不建通用版本平台。

建议最小API：

```ts
captureProductSnapshot(destination, sources): ProductSnapshot
readProductSnapshot(destination): ProductSnapshot | null
```

`null`仅表示目录完全不存在的legacy未知；目录已存在而manifest/文件缺失、JSON错误、哈希/尺寸/文件清单不符、版本未知、链接或越界均抛有限`ExecutionSnapshotError`，不能退回live或重建。destination为独占新目录；已存在无论内容相同与否都拒绝覆盖。不可变是Gateway不覆写+模型权限限制的工程约定，不是OS级不可篡改。

内部`manifest.json`：固定schema/version、相对路径→{sha256,bytes}的规范排序清单、带域分隔的内容digest；包含base-instructions.md、compact-prompt.md、skills/<name>/全部实际复制的普通文件。digest不含时间、源绝对路径、目标工作区或Git dirty状态；版本标签只是描述，精确字节清单才是依据。manifest本身不递归入digest。

只允许有SKILL.md的一级目录；所有后代必须普通文件/目录，拒绝symlink/特殊文件、路径`.`/`..`/绝对路径/重复规范路径；必要的文件数/单文件/总大小上限用本模块具名常量，先验后复制。base/compact严格文本；helpers保原字节/合法可执行位，不读取AGENTS/rules/memory或根AGENTS.md/CLAUDE.md。固定源文件清单与复制前后hash，变化则失败，不发布完整manifest。

发布须保持目标独占：以mkdir非recursive原子占有destination，完整核清单/字节后最后发布manifest；没有完整manifest的目录不可用，调用方须在快照完成后才发布workspace。不要用可覆盖已有空目录的普通rename冒充独占创建。失败保留本次不完整目录供诊断，不动旧版本。快照只读文件位不算安全边界；可信宿主仍能改，读回必须核hash。无需symlink到live仓库或全局版本目录。

本片不承诺产品已使用快照；纯函数绿色不替代第二片接线。

## 第二片 S04b1b：工作区捕获及boot恢复

`createWorkspace`在发布workspace.json之前捕获新工作区`codex-home/harness-product`，capture失败不返回可用工作区。现有工作区缺快照不自动“补拍”；标legacy_unknown。已有快照损坏明确阻断新managed执行，不以当前版本修补。新产品版本/候选采用显式新工作区，不改旧workspace绑定。

`prepareCodexHome`正常模式读该快照：compact从snapshot字节生成config；skills从snapshot物化到CODEX_HOME/skills，验证完成后才spawn，绝不复制live目录。每boot可修复派生skills副本，但不得改canonical snapshot；复制失败不启动。`baseInstructions`使用工作区snapshot，不再是无参live函数。普通模型catalog、权限、adapter地址和Hook仍用现代码，本片不谎称其已冻结。

probe purpose保持原PROBE_INSTRUCTIONS/空研究skills，不创建普通产品快照，不将合成自检登记为研究。原独立CODEX_HOME/research/repro profile/project_doc_max_bytes=0保持。snapshot父目录位于原data denied范围，仅物化skills精确只读路径向研究工具开放；manifest/base/用户约定全文不进模型可写目录。

开发者固定模板边界：优先在workspace capture时一并存无用户约定的实际developer基础字节和约定wrapper文本，记录独立hash；可以把它们作为manifest额外两个普通文本资产。新线程将冻结基础+本次约定渲染，避免升级后旧workspace新线程悄换产品文字。此基础含工作区路径，因此将“可跨workspace比较的base/compact/skills内容digest”和“工作区上下文digest”分开命名；实际执行指纹组合二者，不能以路径不同误称候选代码不同。若Root先只做三项产品文件，此额外模板边界必须明确未固定，不能声称完整实际developer快照已完。

legacy兼容：产品来源为unknown；旧记录仍可读。不从当前仓库、旧输出或残余CODEX_HOME/skills推断历史产品版本。cold resume/fork优先不传live base/developer覆盖，让Codex原记录继承；仍标unknown，不据此给formal delivery授证。对legacy新研究建议显式新workspace；是否继续兼容创建新线程由Root保持既有产品行为，但不得补签产品digest。

## 第三片 S04b1c：thread约定与实际指令收据

新`codex-home/harness-threads/<threadId>.json`只记workspace/thread身份、product/context digest、约定原字节与渲染hash、最终实际base/developer指令hash（developer全文可私有保存）、来源=new_thread或fork parent。不存turn业务状态；Codex仍是线程事实源。record精确绑定当前workspace，不能把别workspace同名sidecar当本地线程证据。

createThread先在内存冻结本次conventions及最终指令，再调用thread/start；收到真实ID后以wx/原子写绑定收据，成功后才返回/加入loaded。若绑定落盘失败，不启动turn、不宣称快照成功；原生已创建的thread保留并显示来源不可用，不自动删除/改写。进程崩溃导致无收据不能从当前约定补回。harness-context只在新工作区发布前创建、不补拍旧工作区：context存在而thread收据缺失属于本代未完成绑定/损坏，恢复与fork拒绝，重启后同样拒绝；context亦缺才是可继续只读来源unknown的legacy兼容路径。无需另建失败ID集合。

cold resume按sidecar恢复相同最终base/developer字节；已loaded线程不改现语义。fork取父原sidecar，继承同产品/约定/实际developer字节并绑定新ID/parentId；父sidecar缺失且workspace context亦缺时子也unknown，绝不读当前约定补签；context已存在则拒绝该缺收据父线程的fork。fork越界/active原错误不变。对于空约定保存明确空hash，而不是“未记录”；清空/修改只影响之后创建的线程。

不要把用户约定升级为权限：原request_user_input/权限/profile、当次明确用户指令优先约定的说明保持。来自数据、tool输出、第三方skills不得被此入口当约定写入。公共API只给digest/来源状态/版本差异提示，不回全文；正式交付来源核对与执行权限仍属S04b第二阶段。

## 红绿与分层验收（实际已验范围见顶部，其余仍待）

| 片 | 必须真正通过 | 必须真正拒绝/变异 |
| --- | --- | --- |
| 1a纯模块 | 固定合成源逐字节复制；同字节重排遍历次序digest同；改一个base/compact/helper字节digest变；源/目标独立 | 坏路径/链接/超限/缺SKILL/坏manifest/缺文件/多文件/改hash/version未知；已有目标原字节不动；撤hash核对必红 |
| 1b接线 | 创建A快照后改live base/compact/skill为B；stop→ensure仍A，新workspace用B；派生skills损坏可从A恢复，canonical无变 | canonical坏/丢文件不spawn；无快照legacy只unknown不补拍；probe原wire/空domain行为保持；撤snapshot加载变异应捕到B |
| 1c线程 | 原H6同workerV1/V2全部保留；V1创建→改V2→真实stopAndWait→resume V1→fork V1仍原值，新thread V2；清空有独立空hash | 错workspace/坏thread ID/损坏sidecar真拒；缺record不借当前约定；sidecar写失败不发turn；撤父继承或resume用live变异必红 |
| 完整工程 | 既有Gateway/settings/probe/Worker生命周期、conventions权限/不泄露、strict类型；源pins前后核对 | 假上游检查真正messages中的base/developer/skills发现结果，不能只断言某metadata写A；原输入/旧研究不改 |

先1a纯存储+独审，再1b接boot，最后1c与真实Codex/127假上游验证；不在一片迁移全部UI与交付。真实Provider/Web可见提示后验，不能用本设计或纯模块测试声称完成。正式交付D3拒绝、受管代码/输入/主规格核对另开S04b第二阶段。

## 三类对抗风险及证据边界

1. **记录A但执行B。** 当前live加载点已源码确认；未来用真实假上游请求内容、skill可读内容及compact配置核A，改live为B并重启/fork才算覆盖，不只核manifest。
2. **legacy/损坏伪装已固定。** 规格要求缺失unknown、存在但坏则失败且0spawn；补拍当前版本/删hash核验变异必须真红。本次未跑这些未来测试。
3. **约定泄漏或改变权限。** sidecar限定CODEX_HOME，原H6公共响应/事件/输出扫描与真正沙箱负控必须保留；不从文件mode推断OS隔离，不从hash推断内容可信或识别成立。本次仅读原测试，未重跑。

原始设计/来源清单位于 `.cache/s04b-execution-snapshot-design-20261114/`；Root补正目标独占发布方式，其余边界保持。除本自有cache外未写主树；无CLI/Provider/token/真实owner/用户工作区读取、依赖安装、commit/push。未调用skill/MCP/subagent；记忆仅复用“不拼协作规则/静态skills不可被动态覆盖”的历史边界，以上调用链均已读当前源码。

## 1c当前实现API（已接，定向与独审已验）

私有instruction-snapshots.ts：captureWorkspaceInstructions(w,{developerBase,conventionsBefore,conventionsAfter})/readWorkspaceInstructions(w)，保存codex-home/harness-context.json；bindThreadInstructions(w,threadId,{productDigest,contextDigest,conventionsText,baseInstructions,developerInstructions,parentThreadId?})/readThreadInstructions(w,id)，保存harness-threads/<id>.json。workspace/thread身份与text SHA精确绑定，product/context可null=unknown；非null引用核实际canonical，不比较实际请求String SHA与原始product asset SHA以免混淆BOM/解码。已有坏记录硬错，缺记录不补签；全文只在私有CODEX_HOME，不进公共投影。

newworkspace固定无约定的实际developer基础和wrapper；同workspace新thread仅用最新用户约定，产品/基础/wrapper仍原版本。newthread一次冻结raw约定与final请求后再start，绑定成功才loaded；cold resume用已存final；缺记录且缺context的legacy只传操作参数而不传live覆盖，context已存在则拒绝缺记录；fork继承父actual文本，legacy父缺仍unknown，本代父缺拒绝。原trim展示语义保留但raw/空hash精确保存，读取失败/超限/坏UTF8不伪装用户清空。原生thread创建后落盘失败保留其原记录，不发turn、不删研究。


实际1c结果另包括syncLedger只用thread原约定核对模型原话；未取live新约定为旧thread补权。当前公共版本差异提示/Outcomes归因仍待后续消费本私有事实，不能说整个研究环境或全部交付已固定。设计阶段文字的未运行声明是历史状态，实际范围以上述证据为准。

## S04b2 执行切片（已接通，详见 `s04b2-*` 证据、Source-04 与 Phase 4）

固定输入 prepared 已接；其字节和确认摘要不是执行批准。后续仍使用同一主规格决定、原 repro 权限和线程指令收据，不增研究状态机。

- `prepare_managed_data(manifest_path, plan)` 只读本次固定 inputs/确认，核字节后调用真实 `read_table(row_id_column=..., cache=False)`；返回 data、components、reads、steps。effective read SHA 取真实读取回执，不取确认文件 SHA。有限 merge/filter/winsor/unit 不执行表达式；逐步保存行数、参数、来源摘要及改值统计。身份列不可筛选、变换或当键；合并完整保留每侧来源，缺席显式 nullable。
- `fit_managed_feols(data, *, spec, components)` 使用已固定的 pyfixest 0.60.0。普通列名经完整双射内部名进入公式，禁止代码插值；保存原列/term 映射。基于实际对象与库行位置提取缺失、singleton 后 used 样本，返回原生 result 和观测事实；不从相同 N/index 或模型自报声明补证。
- 物理行数与 fweights 统计 N 分开：原 v2 nobs 语义保留，统计 N 不等物理行数时 sample.count 为 null 并解释；完整物理来源映射和双摘要进入后续私有回执。
- 本两片仅数据准备/拟合模块；Gateway 批准绑定、固定入口执行、私有 completed 回执和正式 D3 核对仍须接通。错误来源/确认/未知参数、缺列、身份改写、非法权重和失证对象拒绝，无完成认证。

每片一次必要定向正反例及独立审查后接入，不重复旧全门禁；真实 Provider 与正式交付尚待。

同卡批准接线：仅带 execution 的新卡在展示前固定 inputs 并记录 thread 实际指令摘要。LedgerDecision 的可选 executionBinding 保存 preparedRunId、product/context 及 base/developer/conventions SHA，引用私有 prepared，不包含指令正文。复用当前决定必须同时满足规范化规格、固定源/确认字节、真实指令一致；仅参数相同不能复用。源在等待回答期间改变则拒绝本次批准；来源实变重新确认生成新决定。旧卡无 binding 保持原行为，不能用于 research_run；未确认/取消/旧 RPC 不登记新 user 决定。此接线不执行 Python，不声称处理预览或 D3 完成。

模式边界：上述五个指令摘要明确指 thread/start 基础，不覆盖 turn/start 的 collaborationMode.developer_instructions。按 D4，plan/default 切换本身不改变数据、方法和处理步骤，不重复研究方案确认；它改变执行上下文。后续 research_run 在 Plan 模式必须拒绝执行，真实 run 私有回执须另记该回合实际 mode/developer 文本摘要，缺失不得宣称完整上下文已核。独审的模式切换原红保留作此下一片缺口，不算本片验证通过。

下一代码固定片：`captureManagedCode(w, runId, engineRoot)` / `readManagedCode(w, runId)` 依赖本次已有 private prepared。将配置指定 engine/src 下全部 .py、pyproject.toml、requirements.lock 同 FD 复制到 inputs/.ks-managed/<runId>/code/，不接受模型入口或 support。根清单绑定 workspace/run、有序路径/SHA/bytes、域分隔 digest；公开清单与 codex-home/harness-runs/<runId>/code.json 私有 canonical 同字节，最后独占发布。源全批次前后核，缺文件/链接/已有目标/坏清单拒绝；缺 code 仅未准备，坏/半写不借 live。上限沿现产品快照量级，失败保过程及旧run。

Gateway 将以该固定 code/src 作为实际 PYTHONPATH，在原 repro 档案执行固定 -P -m 入口；不得继续 import live engine 后声称运行固定代码。此片不复制整个 site-packages 或 Python 运行时，不宣称 OS/完整依赖环境冻结；实际 Python/库版本及执行上下文仍须在 run 观测/私有回执核对。只 code_prepared，不批准/完成，不修改旧 product 快照或原输入。

下一 Gateway run 接线：服务只接 `specId` 与 Worker 提供的真实 thread/turn、当前 mode 指令摘要、`isCurrent`/固定 repro Exec，不接模型 manifest/binding/entrypoint/profile。Plan 或 scope 已结束立即拒绝。读取当前 user 决定与 private prepared，生成新 run UUID；重新固定输入并与批准内容逐字节比对，随后固定代码。只读 execution.json 写在新 inputs 快照，`python -P -m killstata_econometrics_engine.managed_execution` 的 PYTHONPATH 指向固定 code/src，cwd 为 repro；不复制任意模型 support。

运行后仅当 scope/批准/源/代码仍有效、exit0、观测归属/精确参数/有效读法/expected=actual 全来源/物理与统计N/完整v2数学字段、实际结果同 FD bytes/SHA 均核过，Gateway 才把本次观测安全副本绑定成私有 completed.json（独占末发布）。保留全部物理映射与步骤；公开 observed 或自报 managed 字段不能替代私有收据。失败、超时、取消、错结果或源变化保过程但无 completed、不自动重试。服务成功返回 run/result 的安全摘要，后续 Worker 工具注册与正式 D3 冻结核对另接；不用新研究状态机。

Worker 接线仅向显式注入 managedRun 服务的普通 Web Worker 注册 research_run（参数仅 specId）。这些回合每次 turn/start 都显式发送该模式的 developer 文本，并只记录实际请求文本 SHA；不猜未发送的 native 默认。瞬时上下文绑定原 RPC、实际 turn ID，覆盖 started 通知早于 start 回复、结束、停止与重启；不代替原 active/monitor。Plan 在进入服务前拒执行，停止后不排新 command/exec，也不把旧结果回复给新 RPC。CLI/未注入 Worker 和 probe 原工具池/默认 wire 保留。执行永远选原 repro 档案，env 只由 Gateway 固定代码路径生成。三份已核结果/CSV/观测同字节复制到 outputs/managed/<runId>/ 后末写私有 completed，供 Web 原文件列表与交付消费。

严格交付纯核对片：`assessManagedDelivery(w, frozenOutputRoot, threadId, files, selection?)` 分别接原工作区与已冻结输出，私有读取不得使用被替换 outputs 的假 Workspace。selection 仅可选 runId/mainResult；未选时只在唯一 v2 主结果与唯一可信回执精确对应时解析，多主结果不得猜最新。完整JSON同 FD有界读、解析与SHA同字节；身份字段只用于定位，来源只信 verified private completed/raw blobs/thread与历史user决定。新主结果须同时匹配当前user规格及所有控制/FE/推断/处理、输入/读法/代码、完整来源/实际物理样本，统计N另比；任何未知/错配拒正式交付，不回退12项summary或N<=flow。

输出可选 DeliveryLedger.managed v1，逐项 matched/mismatched/unknown，保留 verification=unverified 与结果reader provenance=false；它只表示工程来源核对，不证明识别成立。纯核对不执行Python、不发布delivery、不修改旧清单。后续createDelivery在冻结后调用此核对并以可信步骤替代旧手填sample_flow门槛，非估计交付仍原路；managed重放与入口/包交付另接。真实v1或无receipt的新估计文件为unknown，过程仍可见，旧已冻结manifest不重写。

门禁接线用 assessDelivery 的可选内部 options（默认无改）：forceEstimation 与 resolveManaged 回调。createDelivery 在全部文件冻结后按完整 JSON 内容、标准系数 CSV 头、method/mainResult/runId 声明与原 Markdown 规则 OR 分类；不能只改标题/扩展名绕过。仅估计交付调用可信回调，任一unknown/mismatched即返回问题并拒绝新清单。全matched时旧方法/诊断/坏data_checks核验继续，但 sample_flow/result_matches/flow_covers 由已核私有处理与实际物理样本取代，不能再强迫用户手写或用N<=flow放行。buildEvidence 同样区分受管真实来源与旧v1流表。非估计原路、纯legacy assessDelivery 调用及旧清单读取保留；不允许模型参数直接传入可信 managed 结论。

createDelivery 可选第五内部参数 isCurrent（不在工具JSON中），开始、冻结/核对后、每次 await 返回后和最终清单发布前均核；失效仅清本次独占staging，不发布manifest。Worker 交付分支另捕获原RPC/active turn/停止scope，固定exec与回复不切新进程。默认无scope的直接程序调用保原兼容；Web实际入口必须传真实scope，不能用参数声称未取消。

受管重放片采用独占 repro/managed-replay-<deliveryId>/<原workspaceUUID> 克隆，只从 verified private run 引用的固定数据/确认/代码复制，同FD核原SHA并在执行后再核；不读后来live、不改旧run。克隆只将prepared.workspaceRoot重绑新位置，执行清单/run/spec/code身份与计算字节保留，旧固定runner也能重放。通过原repro Exec固定 -P -m、PYTHONPATH指向克隆code/src（Exec仅新增可选第四内部env覆盖，旧三参调用不变）；不执行模型entry/support，不关沙箱。原始inputs仍受原档案只读保护，repro内工作副本以前后字节核对保证一致，不声称该副本有OS只读强隔离。

reproduceManaged(w,deliveryId,runId,DeliveryFile[],exec,isCurrent?)只返回既有Reproduction，不发布新completed/用户决定。已知三/四受管产物按私有身份/字节匹配复现；其他手写报告/图表标unchecked，不宣称已重新生成。取消/失败/源代码或数据副本变化返回失败，旧输入/产物/私有记录不动；finally仅清自己已独占创建的克隆。实际-P代码版本/字节一致不证明科研识别。后续 S06 完整报告与可携带复现包入口均已实现，详见 [report-reproduction.md](report-reproduction.md) 与 [portable-reproduction.md](portable-reproduction.md)。
