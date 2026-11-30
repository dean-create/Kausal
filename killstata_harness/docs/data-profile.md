# S03a 确定性数据画像开发规格（2026-11-14）

> **2026-11-22 现状对齐**：S03a1/a2/a3（画像引擎、Gateway 投影、Web 卡片与 Int64 精度修复）均已合入主树，语义字典也已在 [data-dictionary.md](data-dictionary.md)（S03b）接入。本页保留当年 S03a 设计口径与实施记录；画像不授予来源认证、变量角色、单位或处理权限。

历史切片快照（2026-11-14）：确定性画像、Gateway/Web 与 S03a3 精度修复已接主树；Root 最终 Python 定向 51、HTTP/Web 38、实际浏览器 25 及两端类型/构建通过，15 目标 0 漂移。证据见 `evals/report-evidence/s03a-integer-integration-20261114`。

## 1. 成功标准与第一场景

- 两份公开 CSV `engine/tests/fixtures/synthetic_panel_{predictors,outcomes}.csv` → 各表画像 → 展示候选 `unit_id/year` 的实际重复/缺失/覆盖证据 → 用户确认实体与跨表关系 → 原 `checked_merge` → 原 OLS/FE 链。S03a 只做到画像/只读卡，不执行合并/拟合。
- 当前公开基线预期：predictors 48 行/3 列/8 实体/2015–2020 六年；outcomes 50 行/3 列/9 实体，额外 U9999 两行。两表键唯一、匹配48/仅右2是既有夹具/测试预期，本次未重跑（`test_public_panel_baseline.py:65–90`；README:7–9）。不能把相同代码值认作同一真实实体。
- 用户不用看终端即可区分：实际读到什么、统计覆盖多少行、发现什么疑点、哪些语义仍未知。正常体检不再索取研究决定或进程扩权。

## 2. 当前链路与可复用点（路径均相对 Harness，行号为本次读取位置）

| 位置 | 真实行为 / S03a 用法 |
|---|---|
| `tables.py:440–488` | `profile_workbook` 是读取说明；最多前20000原始行、`sampled` 明示。保留旧 `.profile.json`，不能拿其行数作整表画像。 |
| `tables.py:663–709` | `read_table` 原公开读入口；稳定副本 parse/hash，opt-in 行ID仅 declared。画像默认不追加ID列。 |
| `tables.py:761–878` | 确认冲突/公式拒绝/空行处理/原坐标/effectiveReadSpec/缓存；复用，不复制 reader 或转换逻辑。 |
| `tables.py:508–515` | `confirmed_spec(...expected_sha256)` 校验确认时的内容hash。Excel画像还须要求 confirmedByUser，而非只给 header_rows 绕过确认。 |
| `tables.py:852–861` | effectiveReadSpec 包含实际默认、sheet、header/footer/name、文本列索引、NA、编码/分隔符、原坐标单位、规则与库/Python版本。完整入hash。 |
| `tables.py:884–891` | `_versions` 已取 pandas/openpyxl/xlrd/pyarrow；画像自身另记 numpy/Python/engine分发版本与独立计算器版本。 |
| `research_identity.py:152–172` | `make_read_identity(sha, effectiveSpec, [])['read_sha256']` 复用现有域分离/长度框定JSON hash，不分叉算法、不生成整表ID。它本身不认证读法或来源。 |
| `dataprep.py:47–79` | `DataChecks.variable` 的观测极值/正值量级计数可复用；不传未确认 unit/min/max，不自动触发处理。 |
| `dataprep.py:82–93` | `period_mix` 可复用已明确格式的日期列检查；不将 year 整数直接传 pd.to_datetime（会被当纳秒时间）。 |
| `dataprep.py:105–139` | `checked_merge` 保留给后续执行，重复键违背声明时真拒绝，不拿它来“探查”而生成派生表。 |
| `diagnosis.py:20–29,99–157` | content_fingerprint是值摘要，不是原输入hash；diagnose_dataframe强制dataset/stage、还做方法建议，不导入其工作流入口。 |
| `engine/python/econometrics/data_preprocess.py:1116–1128` | 纯实体列名识别可复用；候选名只决定检查什么，不决定实体语义。 |
| 同文件 `153–177,1131–1355` | profile_dataframe已有distinct/missing；build_data_readiness还含generatedAt/方法/aggregate建议/矩阵秩。避免整包导入或把建议投影成许可；首片只借纯实体名识别与pandas计数。 |
| `research.py:1–20,68–114` | 自由脚本复用API、不建立工作流；画像直接模块导入即可，首片不扩Registry/protocol或dataset/stage字段。 |
| `apps/gateway/src/inputs-read.ts:14–15,40–59,74–89` | 旧读取说明/确认文件与状态、后台去重/完成通知模式；保原接口与Excel未确认研究门禁。 |
| `apps/gateway/src/worker.ts:430–443` | `profileInput`以repro权限档案执行固定Python argv、180s/200k输出限额、脱敏；新增画像调用照此模式，不经过模型生成命令。 |
| `apps/gateway/src/http.ts:270–316,358–369` | 文件列表/读取说明/确认/上传，Host/Origin/session认证；新路由保这些检查和安全文件归属。 |
| `apps/gateway/src/repro.ts:24–40` | 输入hash只含原文件和 `.read.json`，读取说明是派生信息；新画像不进入输入hash清单。 |
| `apps/web/src/components/ReadConfirm.tsx:10–39,47–106` | 确认保存后refreshFiles；维持它处理读法，另加DataProfile卡，不重写该窗口。 |
| `Composer.tsx:15–27`；`store.ts:73–74,211–217` | 未确认附件阻断send；上传后刷新和workspace epoch防串；新卡读取同样绑定workspace/name/hash/request代次。 |

上表tables/dataprep/diagnosis/research路径均位于 `engine/src/killstata_econometrics_engine/`。（注：下文 3–7 节及 S03a2/3 为当时实施与接线设计记录，前端 `DataProfile.tsx` 与 Gateway `data-profile.ts` 均已合入并随主链通过验收。）

## 3. Python API、读法与缓存

首片只新增 `engine/src/killstata_econometrics_engine/data_profile.py` 与 `engine/tests/test_data_profile.py`，必要的同文件模块CLI供第二片使用；不改 `__init__`/research导出也能直接导入。

```python
profile_table(source, *, read_options=None, max_rows=20000,
              key_candidates=None, time_columns=None, cache=True) -> dict
select_profile(profile, *, columns=None, sections=None) -> dict
```

- `read_options` 是对read_table现有读法字段的严格白名单；不接受df、receipt、认证标签、row_id_column、任意callable/路径输出。`max_rows`为正原生整数（拒bool），候选键最多12组/每组最多3列、列名必须真实存在；columns/sections严格枚举与限额，不存在列真拒绝。
- 内部自己调用原 `read_table(..., cache=False, verbose=False, row_id_column=None)`；立即复制当前调用产生的receipt，只把它作为本计算输入，绝不接受调用者可改attrs的“认证事实”。完整源parse由原稳定副本完成。Excel在开始统计/写画像前必须检查本次自有receipt.confirmedByUser；即使传显式读法，没有匹配用户确认也返回READ_SPEC_REQUIRED。Gateway在调用前沿原readState门禁拒绝未确认Excel；同次reader仍负责稳定内容与确认hash核对。不为此改read_table公共签名，不用调用前后两个独立hash来认证。
- 首片保守选择：读取DataFrame缓存不复用；复用原reader、confirmed spec、稳定副本和`.ks-cache`约定，画像另有缓存。现有DataFrame缓存校验结构不等于来源认证（`tables.py:717–758`）；避免把可变parquet/attrs补成受管证据。这意味着画像cache命中仍会parse全源，只省统计，不是流式大数据优化。无需为提速先改reader。
- `readSpecHash`用完整实际effectiveReadSpec算，不能用asked、`.read.json`字节或简化的sheet/header字段替代。inputSHA来自同次稳定parse的receipt；空表允许且scope明确，不生成虚构rowID。
- 画像cache key：域 `KillStata.data-profile.v1\0` + canonical JSON `{inputSHA256,effectiveReadSpec,readSpecHash,profilerVersion,engineVersion,pythonVersion,libraries,statisticsPolicy,keyCandidates,timeColumns}`；64位SHA，JSON排序/UTF-8/无NaN，数组顺序有语义。statisticsPolicy含maxRows/抽样算法/分位数插值/候选规则版本。源文件名别名不影响内容key；当前文件名放传输外壳，缓存内容不保source路径/fromCache/时间戳。
- 路径 `cwd/.ks-cache/data-profile-v1/<key>.json`；单独schema，先完整校验命中内容/绑定/计数自洽/有限数，再投影。坏/旧cache保字节，回源计算不覆盖坏pair；缓存失败可返回正确计算结果并给非阻断诊断。写新key用同目录临时文件+原子rename，不写inputs、不复用 `.profile.json`。cache只加速，不为自由Python产物或后续拟合发证。

## 4. 确定性DataProfile草案（交Root，非已存在公共契约）

```ts
type ProfileScope = {
  kind: "full" | "sample"; populationRows: number; observedRows: number;
  strategy: "all" | "evenly_spaced_v1"; positionsSha256: string;
};
type DataProfile = {
  schema: "killstata_data_profile"; version: 1;
  inputSHA256: string; readSpecHash: string; effectiveReadSpec: EffectiveReadSpec;
  calculator: { version: string; engineVersion: string; pythonVersion: string;
    libraries: Record<string, string>; policy: ProfilePolicy };
  evidence: { computation: "owned_reader_call"; sourceAuthentication: "unverified" };
  table: { rows: number; columns: number; droppedEmptyRows: number };
  scope: ProfileScope;
  columns: ColumnProfile[]; keyCandidates: KeyProfile[];
  timeCoverage: TimeProfile[]; suspicions: ProfileSuspicion[];
};
```

`EffectiveReadSpec`不是新dataset，内容原样来自reader；公共TS细型由Root单独维护。如下所有统计除table和明确的readDiagnostics外继承scope，禁止UI只显示数值而省略scope：

- ColumnProfile：index/name/pandasDtype/logicalType（numeric/text/date/bool/other）、observed/missing/nonFinite/uniqueNonMissing/constant，leadingZeroRetainedCount，readDiagnostics（原reader已有naMarkers/textNumbers/trimmedWhitespace/numericCellsAsText/unparsed/labels；缺字段记unknown，不把未记数量补0）。数值有限值n/min/q25/median/q75/max/mean/std(ddof=1)；n<2时std=null。类别仅top5 count（按count降序、类型标记+UTF-8值确定打破并列），不自动回传整表/完整取值。
- 前导零在转换后的文本值上数 `^0\d+$`，只能称“保留的前导零”；数字代码列只能提示可能已丢失，不能反推原始000。按文本列的reader当前未逐token记NA数量，画像只能给实际missing和精确NA口径，不能伪造原token数（tables.py:574–589）。
- KeyProfile：columns、origin=`explicit|name_candidate`、nullKeyRows、duplicateRows(keep=False)、duplicateExcessRows(keep=first)、distinctNonNullKeys、最多5例与sourcePosition；`observedUnique`与`fullTableUnique: true|false|null`分开。full只有缺失0且重复0才true；sample无重复必须null，抽样重复可以证明存在重复但计数仍只是样本。unique也只表示读后值唯一，实体含义仍未知。
- 自动候选只用既有纯实体名识别+明确时间名称，最多8实体/4时间、最终12组；先保明确候选，不穷举所有列组合。候选键可含缺失或重复，它们就是待解释事实；不输出aggregate/drop_duplicates操作。
- TimeProfile：column、encoding=`year_integer|iso_date|datetime|unparsed`、parsed/missing/unparsed、min/max/uniquePeriods、年份/年末月日计数、候选实体各期覆盖摘要。年数值按整数年单独解释；字符串只认明确ISO日期/显式格式，模糊03/04/05保持unparsed；不修值、不选择年报。抽样的min/max只叫观测覆盖，不叫总体范围。
- ProfileSuspicion：code/column/evidence字段引用/观察值/ruleVersion；单位疑点只由列名/保留label中的单位字面与量级计数给出，如`possible_mixed_scale`。允许不报警；跨度本身不证明混单位，不给“换算1e4”的授权。
- 语义另立未来`annotations`字段/文件：`source|model_suggestion|user_confirmed|unknown` + 引用inputSHA/readSpecHash/列 + 原始说明。S03a默认unknown；不把列名候选、单位猜测、两表键重叠写成用户确认或权限；不接S05变更回执。

## 5. 全量、抽样与CSV口径

- Reader仍parse完整原表；table.rows/columns和readDiagnostics说明是全读事实。统计样本n<=max_rows用all；否则按原保留行序的 `floor(i*(N-1)/(k-1))` 选k行（k=1取0），保原sourcePositions摘要，不用随机种子或df.index替代。此处抽样只限统计计算，不承诺降低reader内存；超限/超时返回失败，不静默少读后标全量。
- 全表key判断、时间全覆盖、全表missing必须scope=full才可用；需要全量判键时显式提高max_rows到N并重新计算/cache key，不允许前端改scope标签。任意统计未计算要null/omitted+reason，不能写0。
- CSV/TSV不新增一律确认门禁，沿现有默认：CSV首行表头/尾注0/名称row；UTF-8-SIG→GB18030→latin-1、delimiter实际sniff、保前导零、默认NA_MARKERS来自tables.py:30与有效spec。卡上显示这些实际默认及“未由用户确认”。
- 默认NA含"NA"，所以原字面NA可能已被reader当缺失；必须显式告知，不声称已保留。`read_options.na_markers=[]`时NA是合法文本且画像不得再转缺失；textColumns也不能被误当成“保留NA”的开关。S03a不另推断NA、不静默改默认，不把NA含义作事实；若产品要用户改该口径，作为后续独立读法确认规格，不混进首片。
- Excel未确认只返回旧读取说明/needs_confirmation，不生成DataProfile；保存新spec后再生成。公式无缓存/读法冲突/hash变更沿reader错误返回，不能给“有缺失的成功画像”掩盖读取失败。

## 6. 第二片：受限Gateway投影与真实Web卡

- 最小新文件 `apps/gateway/src/data-profile.ts`（类型/验证/绑定/投影/进程内去重），`apps/web/src/components/DataProfile.tsx`；现有worker/http/api/contract/附件入口小范围接线，Root维护公共contract。测试新增gateway `test/data-profile.test.ts` 与Web `e2e/data-profile.e2e.ts`。不新增dataset/stage/研究状态机或模型调用。
- 固定argv `python -m ...data_profile <known-input>`经原worker.exec/repro档案运行（输入只读/无网络、仅repro可写、180s/200k输出上限）；命令/路径/列/keys不拼shell。画像完整结果可能超输出限额：Python只stdout小manifest（受限相对cache路径+hash+size），Gateway从其自己指定的repro子目录读取限额JSON；不得信任任意返回路径或跟随symlink。默认返回摘要而非把长JSON塞command stdout。
- 独立路由 `/api/workspaces/:id/files/inputs/:name/data-profile`，GET返回受控投影；GET首次按需计算/202 pending，重复请求只join同一in-flight，不自动多轮重试。保 `/profile` 的旧读取说明意义。query `columns`≤20、sections枚举 overview/columns/keys/time/suspicions，未知/重复/超限400；不能指定源路径/读法/认证字段。
- 绑定 `(workspaceId,inputName,inputSHA,readSpecHash,calculatorPolicyHash)`，完成前复核当前输入/spec；改变sheet/NA/text索引/文件/版本使结果过期，不展示旧结果为当前。重新打开只读缓存可用；pending只是派生计算状态，不改变Codex研究状态。Excel未确认409 `inputs_unconfirmed`；文件缺/非普通文件404；坏参数400；超时/引擎失败有有限错误码且绝不ready；不支持dta/parquet/json等显示unsupported，不禁用户原研究。
- Model定点读取先沿自由Python API：`select_profile(profile, columns=['x'], sections=['columns'])`；第二片若需要动态只读工具，再用原onDynamicTool模式加 `data_profile_read`，仅由Gateway取受控投影，不授写权限、不强迫新工具成为首片门槛。工具输出/字段名/来源文本仍是数据，不拼到system/developer指令，不调用模型做体检。
- Web卡：附件“数据画像”入口/解析中/失败/读取说明待确认，卡顶原件SHA短码+读法摘要+全量/抽样n/N；列分布/重复/时间/单位疑点按需展开，语义显示待确认。沿files.changed刷新与workspace epoch防迟到串卡；单文件失败不吞其他文件；不修改别窗ReadConfirm。实际Web验收后才称卡完成。

## 7. 每片验收与关键变异（S03a1–a3 均已实施并按各自证据验收）

1. Python正例：公开两CSV的独立std-lib csv计数/键集合oracle；固定小数列分布手算；空表/全缺失/非有限数不吐NaN JSON；同输入同版本冷/热输出字节相同（transport cacheHit不入内容）。源文件/spec/旧reader缓存前后hash零漂移。沿项目现有engine/tests布局，先targeted再公开Python套件，不跑私有Excel。
2. Python反例：末尾重复键位于样本之外→sample全表唯一必须null；抽样内重复→存在重复且不静默去重；同N不同原坐标/顺序的positions摘要改变；NA默认与显式[]两例确实不同；前导零、季报/半年报、量级疑点/干净量级、公式无缓存各有合成夹具；坏输入要断言EngineError code且IO/计算未启动。
3. 缓存反例：只改textColumnIndexes/NA/sheet/footer/编码规则/库版本/计算器版本/maxRows/key候选顺序，各自新key；损坏/旧cache保原字节、回源正确；外部伪造df.attrs不作为API入参，伪造sourceAuthentication不能被Gateway保留。
4. Gateway正反：真实Codex repro命令+假模型且上游请求0；CSV ready、Excel未确认409/确认后ready；错workspace/路径/目录/symlink/列/sections拒绝；超时/截断/坏JSON/超文件限额失败；并发join一次；运行中换读法/删除/替换输入的迟到结果不成为当前；Host/Origin/未认证仍拒绝。保旧inputs-read.test.ts:60–127正反例。
5. Web：真实上传两公开CSV、卡见48/50与scope；Excel先见旧确认再见画像，变读法旧卡失效；切工作区/迟到响应/失败重开不串；窄屏和键盘可操作，真实截图/浏览器证据；不把类型通过当可见行为验收。
6. 关键mutation至少各一个真红：去掉effectiveReadSpec/cache版本绑定；sample→full/把null唯一性改true；二次把文本NA强制isna；省Excel确认；去掉迟到binding检查；把疑点投影为confirmed。复核输入/错误/接口兼容/注入与权限边界后停止扩审。

对抗复核三问：A缓存/attrs伪造能否借到认证（API不收attrs，认证恒unverified，坏缓存/绑定反例）；B样本能否冒充全量主键（尾部重复oracle+scope mutation）；C疑点/NA/跨表同名能否悄悄改口径（双NA口径、checked_merge原拒绝、suggestion永不confirmed）。上述验证的实际已运行范围见本页状态与各片证据，不能凭本清单视为全部通过。

不含PDF/OCR/向量库/方法新增、S03b语义确认、S05受管变更、S04b来源认证。首片完成不能称S03a整体验收完成；第二片真实Web卡及关键反例/变异通过后才能结算S03a工程，真实研究验收仍沿a.md既定主链单独记录。

## Root实施边界补充

第一片当时只实现第3–5节纯Python与第7节对应正反例，API直接模块导入，不改research/__init__/reader/writer/Registry/contract/HTTP/UI。采样索引用整数整除等价实现floor公式避免浮点定位误差；抽样以原sourcePositions绑定，sample不能冒充full。现时间/单位规则仅疑点，保持不确定，不执行drop/merge/scale。旧Excel读取说明、私有gf/test_datasets基线、模型调用均不进入本片。

实际接入补充：profilerVersion=1.0.1。确认状态只从本次owned receipt投影，不入统计cache；列级读取诊断scope=full_read，不能与sample统计混读。top频数沿pandas原生等价分桶，统计副本/输出规范符号零，不改变原值。unparsed.examples限5×160、全局warnings限20×160，exampleSummary/warningSummary记total/included/omitted/truncated；total是reader实际提供的示例数，未伪称全部不同原值数。列子集省全局warning正文并给column_selection原因，所选列保结构化诊断。offset时间保持unparsed，不做时区换算。两原实害红例、修复、8变异和独审5对抗均保留，见[实际SUMMARY](../evals/report-evidence/s03a-data-profile-20261114/SUMMARY.md)；不能称S03整体或Web卡已完成。

## S03a2 Gateway/Web接线规格（已接入，通过定向、HTTP/Web 与浏览器验收）

实际公共类型由packages/contract/src/data-profile.ts定义，Root独占；不复刻Python状态机。GET /api/workspaces/:id/files/inputs/:name/data-profile，202/200正文都含status判别；绑定workspace/input/实际源SHA/确认文件SHA/计算器指纹，ready额外带实际readSpecHash。query仅refresh=1、jobId、重复column（最多20）与section（四个实际Python字段名），重复/未知/过长/refresh与jobId混用400且不启动计算。UI每次打开显式refresh=1；同输入/读法的在途请求合并，随后按jobId轮询；关闭只取消客户端等待，原命令仍沿已有180s超时。重开重新计算，Python统计缓存自身核实际库版本，不以Gateway旧ready值替代新环境。

Worker只加一个profileDataInput薄入口，沿现ensure/私有exec、repro权限与180s+30s RPC预算，不新增裸宿主Python/模型请求或普通线程。固定argv/常量Python程序，参数独立传入；源输入只读，完整JSON写Root分配的repro子目录，stdout仅小manifest（固定profile.json、SHA、字节数）。Gateway只读自己指定的普通文件、不跟链接、限2MB且核hash/有限结构；stderr不原样回UI。成功前后复核当前文件/确认文件/计算器来源，变更或删除即stale；不得让旧pending/ready在新读法下复活。

只缓存当前派生job投影，jobId不冒充研究运行ID。CSV默认读法透明；Excel先核现readState及确认源SHA，再由同次reader验证。非法路径/目录/链接404，未确认Excel409，超时/坏JSON/截断/超限有限失败，绝不ready；失败不自动重试。计算期间workspace删除409（防初始化与trash竞态），输入删除/读法修改可进行并令旧job失效。Host/Origin/session边界不变；files.changed继续原事件，Web增加文件请求代次，事件/刷新开始即废弃旧卡请求，接口绑定与UI代次双核，状态不跨workspace/文件/读法。

Web只挂当前Canvas数据页（已有他窗变更须保留）：新DataProfile卡显示n/N、full/sample、默认/已确认读法、列分布/键/时间与疑点，来源始终未独立认证；未确认Excel沿原ReadConfirm，不加研究口径/执行授权。沿useModalFocus、颜色令牌、tidyPaths、键盘/375px/浅深axe与状态画廊；不修改思考/过程组布局。模型仍可用既有select_profile自由Python定点读取，不增加新特权工具。

验证先Gateway纯受控executor反例，再真实Codex repro命令+零上游、HTTP认证/参数/并发/源及spec中途变化/删除/超时；相关Gateway合并命令与strict/Web类型通过后接UI，再真实上传两CSV48/50、Excel确认前后、切workspace及迟到响应、窄屏键盘/axe。去迟到绑定、sample误升full、绕Excel确认的变异须业务真红。来源认证/语义确认/S05仍为后片。

## S03a3 整数精度修复契约（已接入，定向/独审/实际Web已验）

原红：相邻大整数ID经float合并，影响键判断。Reader纯整数/精确整数字面量直接Int64，含NA不经Float64；不适合Int64或与非整数混列将丢精度时，仅风险列透明保留原文本并给回执warning。普通小数/前导零/NA/显式文本与非有限计数守旧；Decimal仅有界分类，不创建无界大整数；SpreadsheetML提前float同片消除。rawCells/conversion规则升v2，旧缓存/确认/研究记录不改签。

画像schema v2、profiler2.0.0、派生缓存data-profile-v2；HTTP任务封套仍v1。unsafe Int64的top/key值用type=integer、value为规范十进制string、truncated=false，禁止前导零/+号/-0/指数/越界；min/max为number|string|null，在原生值上取实际极值，unsafe Int64用十进制串。numeric.arithmetic=float64必选，分位数/均值/标准差明确浮点近似，不能包装为精确整数；UI显示计算口径。新ready不接受旧profile-v1或畸形编码；旧派生文件保留。来源认证/研究授权仍不提升。

成功标准：原始token手工oracle→reader→profile→原始JSON/JS→Web相邻值各自保真，unique2/duplicate0；Int64边界/科学与.0/NA/风险混列/超界/旧cache实际正反；坏标签与裸unsafe观测值真正拒绝。全Python公开、相关HTTP/Web/types/build及独审后才声称关闭；不借完整门禁已有红为本片正确性证据。完整短设计见.cache/s03a-integer-precision-spec-20261114/SPEC.md。实际验收与范围以本页顶部证据为准；独审补正2^52附近小数吞并条件，普通小数仍保原二进制近似，不宣称十进制任意精度。
