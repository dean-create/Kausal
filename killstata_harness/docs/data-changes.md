# S05：数据预览实施边界

> **2026-11-22 现状对齐**：A/B1/B2/C（数据预览 `data_changes.py`、`data-changes.ts`、主规格卡预览表及受管 v2 执行/交付/重放绑定）已全部接入主树，参见 `evals/report-evidence/s05-final-migrations-20261115/SUMMARY.md`。源码设计底稿见 `.cache/s05-preview-design-20261114/SPEC.md`；以下保留当年 Root 按 A/B/C 分步实施的边界与字节契约。

## A：纯预览事实

- 复用 `prepare_managed_data` 的 reader、`_plan`、`_step`，不复制 merge/filter/winsor/unit 算法。新增内部 observer 取得每步实际输入和输出；原调用的返回结构及 observations.steps exact 字段不变。
- 新 `data_changes.py` 先提供全帧 proof：完整列名/列序/dtype、非身份值的版本化 typed 内容 hash、原 lineage 与源行映射。整数不先转 float，长文本不截断；缺失、非有限值、日期时区明确编码，未知类型拒绝。index/attrs/展示值不充当内容。
- 每步独立 observation 包含参数 hash、直接上游内容与行身份、前后全量统计、改变的值/行、显式键与冲突示例、输出 proof。映射保留原 row:v2，outer 缺席明确 null。
- 预演只处理固定副本，不拟合、不签发 completed。候选表不叫实际估计样本；删模型缺失/singleton/共线仍在确认后 fit 观测。
- 首片全量重算预览，比较并保留未变前缀的事实；全计划 hash 只绑定整卡，不进入独立前缀 proof。首个差异后的证明失效，同 N 同 ID 的值变化也失效。持久 parquet 帧缓存另按性能证据实施，不作为正确性前置。

验证：四操作、同 N 值变、删换行、重排/类型/大整数/长文本尾部、nullable 合并、重复键关系拒绝；原文件不变。fit/save_result 毒丸证明预览不估计。取消内容 hash 的变异必须被拒绝测试抓到。

### A2 内部算法接口

`prepare_managed_data(..., _observe=None)`增加仅固定runner使用的内部observer；缺省调用的返回/step事实完全不变。observer沿同一reader和_step采集实际帧、原读取回执及实际生效cutoff，不重新实现四种操作。

`preview_managed_data(manifest_path, plan)`返回纯JSON：`{schema:"killstata_data_change_preview",version:1,status:"ready"|"failed",algorithmVersion:1,plan,planHash,implementation,reads,steps,final,error}`。implementation标算法及pandas/numpy版本；代码真实性稍后由Gateway固定codeDigest绑定，不用自报版本认证。

- `reads=[{name,inputName,receipt,state}]`；state为`{proof,mapping,statistics}`，mapping是按proof.lineage.components顺序的完整原row:v2/null矩阵，statistics标full_frame，有限示例仅作展示。
- `steps=[{index,parameters,parametersHash,prefixHash,directInputs,before,after,changed,identityDelta,effective}]`；只列成功步骤。before是实际直接输入name→state，after是输出state；directInputs绑定完整proof及前序来源摘要。prefixHash含前一prefix/本参数/直接输入/实现，排除全计划hash；读别名、数组顺序保留，不猜DAG等价。
- 缺失/非有限、全行重复、显式merge键/冲突、数值分布沿用S03纯统计；派生坐标不能叫原sourcePosition，readDiagnostics不伪造。未声明观测单位键时单位数未知；数值摘要注明float64，与完整proof分开。identityDelta按原source_ref/namespace/原行ID核保留/丢弃/展开，不能比较改名后的复合row_ids当同一源。
- winsor的分组/实际cutoff从原_step内部已算值观测，不能另算一套；unit同N值变化保留changed。失败返回error(code/message/field/stepIndex/parameters/before)、final=null，不生成after或完整可批准证据；源未稳定同样failed。ready时error=null。不吞编程异常冒充数据诊断。
- A2的plan/parameter hash由同一版本Python规范化JSON生成；Gateway之后绑定原固定规范化spec字节及整份预览bytes，不假设JS/Python浮点JSON写法一致。全链在确认后由相同固定算法再算，尚不授予执行权。

验证一次完整四步合成链、nullable合并、重复键失败保before、同N值变、顺序/上游改变、确定性/原输入零修改、旧prepare返回兼容；不跑拟合/Native/Provider。该接口先接算法，CLI/私有receipt/批准在B实施。

## B：固定预览与批准、执行绑定

- 在原 `research_spec` 挂起内，复用原 RPC/request/thread/turn 与 repro 权限执行固定预览代码；发卡前、回复时均核当前作用域。Plan 不执行变换。
- 私有 receipt 由 Gateway 写入，`preparedRunId` 定位，记录原输入/读法、规范化完整 spec/有序计划、实际参数、实现/环境与 previewDigest。公开文件或模型 hash 不授授权。
- 保留 `QuestionCard.title="主规格卡"` 及原确认文案；通过通用 rows 展示数据预览，不修改题型标识。完整明确方案只确认一次；实变发一张新整卡，标出首个差异，拒绝/不知道不写用户批准。
- reuse 同时核输入、读法、计划、预览及将执行的实现版本；只核旧快照仍存在不够。实际 run 从固定原输入重放，在 fit 前以同算法核 approved preview。错配时 fit=0、无新 completed/交付。
- 新内部执行/完成版本显式分支，旧冻结 v1 只读/重放保留，不追认预览。独立 preview artifact 不挤进旧固定三文件清单；固定克隆 replay 同时携带并核 expected preview。

验证：同方案一次卡；实变一次新卡、前缀事实保留；取消/错线程/重复/迟到/明确拒绝不执行；改上游值/行/顺序/实现失效；执行故意与预览不同在 fit 前拒绝。相关旧 managed-run/repro/交付兼容定向。

### B1 固定预览服务（已接入）

`prepareDataChangePreview(w,spec,scope,exec)`复用captureManagedApproval/固定输入与captureManagedCode，scope含threadId/turnId/mode/isCurrent。只在default且当前作用域调用原repro执行器：固定模块managed_preview，PYTHONPATH只指该preparedRunId的code/src。前后复核原输入、读法、代码副本/当前实现和作用域；不用stdout签证。

固定清单`inputs/.ks-managed/<preparedRunId>/preview-execution.json`为0444，exact `{schema:"killstata_managed_preview",version:1,workspaceId,threadId,turnId,preparedRunId,codeSHA256,spec}`。CLI独占输出`repro/preview-<id>/preview.observed.json`，envelope为同归属IDs/codeSHA及preview；ready/failed都只作观测，failed不发布私有可确认记录。

服务将成功原始envelope bytes另存`codex-home/harness-runs/<id>/preview.observed.json`（0600），最后发布`preview.json`私有receipt（0600）：绑定workspace/thread/turn/preparedRunId、完整spec/binding/code、原始观测SHA/bytes及整份preview的语义digest。`readDataChangePreview`只读私有固定事实，`assertDataChangePreviewCurrent`另核live输入/读法/实现；记录本身不是用户批准。schema和SHA由Root维护，不接模型指定路径/approved字段。

原始Python JSON bytes须保留，不能用JS重序列化后当原byte或在执行时比较浮点拼写。JS digest只作同规格预览比较，原始blob供后续fixed执行/clone按相同算法核对。当前只读实现摘要fingerprintManagedCode与capture使用同一domain/assets序列，检查新增文件，不创建新run。

B1 当时先单独做服务接线；B2 已将一张整卡预览、决定复用及 fit 前比较/旧冻结 v1 分支全部接入（验收见 `evals/report-evidence/s05-final-migrations-20261115/SUMMARY.md`）。

### B2 接线实现（已接入）

1. A2内部返回同一次prepare的实际表和preview，现有preview_managed_data公开返回保持。新执行必须在这张实际表fit前比对原始expected-preview，避免核预览后又另读一张表。
2. 当前research_run必须有私有ready预览与用户决定；不加新运行绕过开关。执行/完成清单显式v2，固定expected-preview原bytes进只读输入；v1仅历史读取/原固定代码重放，旧字节不迁改。
3. managed-run/readCompleted/managed-delivery/managed-repro同步识别v2额外预览观测及四文件inventory，完整核原批准/实际preview再完成。不能只改入口而让正式交付或clone跳过比较；旧v1三文件分支保持只读兼容。
4. HTTP给Worker注入固定服务；execution卡先预览再一张整卡，缺服务拒绝，不降回无预览确认。保原RPC/问题/标题，发卡前/回复时核scope。复用决定同时核私有preview/code/python及输入，旧无preview决定不能追认；不让模型提交receipt或批准布尔值。
5. 定向核同方案一次卡、改末步一次新卡/未变前缀事实、拒绝/不知道/取消/错线程/迟到/重复不授权、同N换值与改源/读法/参数/顺序/实现拒绝旧决定、fit前比较失败fit=0。再一次真实Native假上游链与Web验证，真实Provider仍另批准。

#### B2 v2共享字节契约

- `prepare_managed_data_with_preview(manifest_path,plan)`为内部接口，返回`(prepared|None, preview)`，同一次读取/四算法；公开preview_managed_data仍只返回preview，旧prepare返回不变。
- execution v2在旧exact字段增加`preview={preparedRunId,sha256,bytes}`；它引用新run只读snapshot内固定`expected-preview.json`，内容为原批准CLI envelope的完整原始bytes。preparedRunId是批准时的原ID，不是当前runId；workspace/thread/code及plan均须对应。v1清单/原固定代码保历史重放，当前Gateway新run只写v2。
- Python先核expected的大小/hash/严格JSON/envelope归属，再对同一实际prepared生成的ready preview逐字段规范JSON比较；任一失败fit=0。额外输出`data.preview.observed.json`为实际preview完整JSON。run.observed v2保旧reads/steps/fit/result字段，新增`preview={path:"data.preview.observed.json",sha256,bytes}`；旧steps元素不扩字段。v1原分支不写新文件。
- private completed v2保旧字段，新增`preview={preparedRunId,expected:{sha256,bytes},observed:{path,sha256,bytes},previewDigest}`；path为`managed/<runId>/data.preview.observed.json`。artifacts顺序固定：model.result.json、model.result.csv、run.observed.json、data.preview.observed.json。对应新观测另存private同名0600；expected原bytes在snapshot0444。previewDigest沿Gateway的语义digest，不能替代原bytes SHA。
- readCompleted同时验证v1与v2固定事实；v2重核原私有preview/同user决定/binding/spec/code、expected与observed及实际观测字段。历史读回不依赖live输入/实现。新正式交付由publisher额外要求`data_change_preview` matched；只读assessManagedDelivery仍可解释v1事实而不授新发布权限。clone同时复制expected原bytes，v2重放比较四文件，v1仍三文件。
- Worker新增内部dataChanges选项，类型DataChangePreviewToolHandler已由Root写在worker.ts；HTTP始终注入prepare/current。无服务的execution卡拒绝，不降级；非execution历史卡沿旧协议。当前scope来自原managedTurnContext，仍只有一张QuestionCard/title与原请求ID。Root负责ledger复用/HTTP/publisher/clone共同边界，agents不改packages/contract。

## C：Web 展示

沿原交互卡显示前后 N/缺失/重复/显式键/分布与有限冲突示例；单位键未明确时标未知，不把行数当单位数。摘要近似数值与完整内容 hash 分开，不使用百分比作免确认门槛。

验证375px、长卡、浅深色与键盘；真实拒绝一次不进入 run；仅一张整卡提交（浏览器实际验收记录留存 `evals/report-evidence/s05-final-migrations-20261115/`）。真实 Provider 仍按已批准批次规则（`Source-04` 已通过）。

原始保护复用复制、稳定无链接读取和 Codex 命名权限；Python helper/hash 本身不是 OS 沙箱。自由 Python 可不走受管链，预览来源一致不证明科研识别成立。
