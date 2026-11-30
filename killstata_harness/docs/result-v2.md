# S04a 结果与样本契约草案

> **2026-11-22 现状对齐**：S04a（结果 v2 读写、三库推断提取、SM/LM 行身份绑定）与 S04b/S05/S06（受管执行快照、代码与输入固定、数据变更预览回执、严格交付来源核对及 AR-F v3）均已合入主树，详见 [execution-snapshot.md](execution-snapshot.md)、[data-changes.md](data-changes.md) 与 Source-04 验收证据。下文保留当年 S04a 分步推进时的历史记录。

2026-11-14 历史快照：S04a1/2严格读写v2、实际组数/标签/OLS-FE推断与v1兼容已实现/公开Python及过程摘要验收（S04a3/b 随后按本页下半部分接通）。本文件不批准真实评测，旧冻结交付不改；同Buffer读取的envelope恒provenance_verified=False。

## 初始源码问题与当前样本边界

初始save_result已有三库数值/掩码，但load_result仅看版本、LM FE漏提取/聚类借caller等已由a1/a2修正。当前`_mask`仍按data.index.isin(used)，不能证明同索引就是同来源行；纯身份函数也不改变这个边界，实际reader/model绑定待a3c/d，来源认证待b。

`results.ts`最多显示12项摘要，主规格核对必须读取完整冻结JSON；摘要、exit 0和模型自报hash均不代替完整证据。原始行ID必须在受管读取时产生，合并/筛选保留；估计后按新索引补编号不能补证。

## 分步实施

a2d1已抽唯一validate_result_record(record)->Literal[1,2]，将原reader的版本/legacy/v2分派与递归错误路径原样复用；reader继续同Buffer hash/parse且envelope恒false。直接内存validator与文件读取的坏版本、重复名、维度/顺序、CI/df、来源reason错误同Pointer拒绝；v1原值不变、轻导入不提前加载科学库。随后a2d2接producer2与实际推断builder，CIlevel另步，不临时向v1增加公开meta字段。producer步须同步save_result的cluster兼容参数说明：它不再填充LM拟合事实，旧签名保留。

### a2d2 写出v2子切片（共享validator后，先隔离）

save_result公共签名暂不增加参数，SCHEMA_VERSION切2，保持原系数/SE/t/p/CI/vcov/df/CSV和方法设定。私有builder补identity全null/inputs[]，analysis_sample不造行身份：hash null、alignment unknown、来源引用空并说明原因；一般count仅为库nobs，Pyfixest频数权重nobs与_N_rows不等时暂count=null说明物理行数差异，旧sample两者照留。忽略caller attrs中自填的run/spec/hash，绝不产生managed_execution。panel.entities转精确合法int或null+unknown，不放宽validator。

补入已实际复现的SM分组元数据修复：cov_kwds.groups为48×2、真实8/6时旧flatten只导出单8。按实际库np.unique语义对1D/Nx1/Nx2且行数=nobs逐维计数，一维保(groups)、二维(groups_1)/(groups_2)，缺/null/错shape保持counts{}明确未知，不借caller data回填。始终聚类型不能因分组缺失误标非聚类；匿名note说明未核定原名，不能断言DataFrame绝未保留标签。只改组数元数据，不改原估计/df/校正/CI；旧producer原JSON不回写。原候选/原红单独封存，新正反例先红再修。

实际推断仅锁定源码与合成对象核过的OLS/FE白名单：Pyfixest Feols的feols非IV→t及实际_df_t；PanelOLS结果按_debiased用t/df_resid或normal/df null；Statsmodels真实OLS结果按use_t用t/已存在df_resid_inference（不存在才resid）或normal/df null。正有限df才已知；缺配置/未知类型方法/PPML/IV等保持unknown，不凭library前缀猜。已核分支无参CI记录默认0.95，其他分支CI水平未知；不改变已有区间和p值。small_sample/library_config只存经过主源码核对的有限标量/短数组/白名单SSC及实际修正，不能dump对象、原分组/数据或反推caller auto_df。

evidence按字段声明：根默认unknown有reason，数值/实际参数及已保存标签library_extracted，label caller_declared；匿名/缺失原标签和聚类原名unknown、实际counts独立library_extracted；sample.mask仅caller_declared，库内旧行标签也不认证源行；identity/行hash仍unknown。normal的df null是已知不适用，说明理由。这里library_extracted只描述当前可变对象，不认证对象未改或科学结论。

在创建目录/覆盖文件前共享validator检查完整record，再序列化并按UTF8字节不超过DEFAULT_MAX_BYTES；坏名称、维度、非法推断/理由或超限明确拒写，已有JSON/CSV原字节不动，不静默去重/改名。沿用现JSON原子替换与CSV语义，不宣称跨文件事务。新写2，旧读1继续；将原“真实v1空/重复名”测试改用已冻结旧producer JSON/CSV（原SHA），保原兼容断言，新writer另测拒绝，不能用新producer现生旧文件或放宽数值断言。metadata测试显式期望2，旧fixture仍明确1。

验证：原三库全部数值/确定性回归；t/normal同HC1不同路径、LM debiased、SM cluster推断df与原p/CI95的独立公式对照；unknown分支/缺df不误标、fweights不造96行身份；伪attrs不生来源、匿名不能认原名；新坏record先拒写及旧v1字节保留、无科学库提前导入。独审与隔离撤校验/normal改t等变异后才应用；再跑一次公开Python与Gateway过程摘要的真实v2兼容（results.ts当前不限制版本1且仅投影旧字段），不把12项摘要用于正式核对。此步不改Gateway业务、managed/行ID或CIlevel。

1. S04a1：新增严格的v2结构校验与兼容读取。保留v1原字段/CSV列；v1加载明确为legacy，不能补签可信来源。坏版本、重复标签、向量/矩阵维度不一致、安全数范围外和结构错误拒绝，不留半成品。未知数值用null，不能补0。
2. S04a2：三库提取完整实际参数/协方差/推断元数据。每字段保存证据等级，不能用传入cluster参数伪装库提取。先保原11项数值/确定性测试，再补FE、df与小样本推断边界。
3. S04a3：受管读取生成稳定行身份与读法指纹，估计样本记录有序与集合摘要，后续S05保留多表源行映射。同N、reset_index、同名文件、不同读法分别不能碰撞。无法证明使用行对应关系就unknown。
4. 每小步定向通过后跑相关引擎与Gateway回归；S04b再把这些声明与后端只读输入、已确认规格及实际执行回执核对。a阶段不能宣称已控制任意自由Python或识别已成立。

## v2字段

以下在实现时进入Python实际类型/validator，不另复制一份公共TS类型。已有顶层数值字段保持兼容，新增字段在实现前均不是现成API。

| 字段 | 内容与可信边界 |
|---|---|
| schema_version | 2；读取器同时接受严格可识别的v1，未知版本拒绝 |
| identity | runID、specID/revision、input/read/code hash及它们的来源；未受管绑定为null或caller_declared |
| analysis_sample | count、identity columns、orderedHash、setHash、读取/派生来源引用、alignment状态与原因 |
| inference | 分布（t/normal/unknown）、实际df、CI水平、小样本修正及库原始配置；取不到就unknown |
| evidence | 字段路径→library_extracted / managed_execution / caller_declared / unknown；S04a不自行制造managed_execution |
| coefficients/vcov/df | 保存全部项，names唯一、各向量和方阵对齐；null与缺失理由可追溯 |

`runID`须来自受管执行上下文，不能随机时间戳导致同程序不可复现。没有受管上下文时保持未知；结果内容hash由消费端对实际同一Buffer计算，不信文件自填hash。

样本有序摘要区分模型行顺序，集合摘要用于比较同一行集合的重排。两者都带schema/列顺序/源读取命名空间和明确长度边界；文本身份不做隐式数值转换，整数必须精确。组合多表来源不能只保左侧行ID。值被转换但行未删时仍需后续变更回执，身份hash不能证明值没变。

## 三库已执行的分步规格

a2a/c曾在producer1阶段独立修Pyfixest组数与SM标签，再由a2d2迁2：params.index优先，否则用长度一致的model.exog_names，缺失/错长仍匿名且来源未知。旧v1空/重复JSONCSV保原，新v2同类明确拒写；数值/CI/协方差不改，原红和逐项比较见各片证据。以下保留当时逐库实施规格，不表示当前producer仍1。

LM独立子步仅改_from_linearmodels的FE/实际分组元数据并清理由此不再使用的私有_cluster_from_arg，producer仍1：按实际entity/time flags选择dependent.index.names与other_effect_cats.dataframe.columns；缺名用明确匿名占位，不从公式或caller推断。Panel从实际covariance对象_clusters、IV从cov_config.clusters取每维实际样本分组；仅1D/Nx1/Nx2且行数=nobs、按库unique语义计数，禁止flatten、禁止从caller cluster补事实。一维沿用(clusters)，二维为(clusters_1)/(clusters_2)，note明确原列名未知；坏/缺对象分组保持counts{}并解释，非聚类不因caller参数变成聚类。

LM定向先证FE丢失、caller6冒充fit8、双向8/6展平以及缺实际信息仍借caller四类失败；再守住原数值/协方差/CI/df与内部校正状态不变、NA后真实样本、other effects/匿名标签/错shape。旧“无caller必unknown”测试改为缓存原cov后移除真实分组的反例，保留拒绝伪造意图；不放宽数值断言。已冻结旧producer Panel/IV JSON用于永久legacy读取测试，CSV原字节留证据，不能用新producer现生文件替代旧兼容。

- pyfixest：核实际_coefnames/_beta_hat/_vcov、_fixef/_clustervar/_G/_df_t及实际使用行；单例剔除、缺失与重排须保持正确。
- linearmodels：面板entity/time effects、实际协方差配置、df与使用行；cluster参数只作声明，不能从“clustered”猜出变量或聚类数。IV与面板保持既有数值测试。
- statsmodels：使用exog_names保留数组模型原标签；实际cov_type/cov_kwds/use_t/df与置信区间一致。不能把normal推断按残差df重新计算t检验。
- 这些属性应按锁定库的真实对象读取并做小夹具观察；不凭字段名称猜语义。不同库默认修正不同时记录差异，不为对齐而改原估计。

## 必须拒绝/标未知的反例

1. 同N不同源行、重复索引、filter后reset_index、模型样本与传入data不一致：不能获得完整样本匹配；正确保留行ID的重排正例通过。
2. 改参数顺序却不改vcov标签、重复coef名、少一行矩阵、越界cluster计数、非法schema：读取器确实拒绝；已有正式交付原字节不改。
3. 缺FE/聚类/controls/推断来源或模型自填“library_extracted”：严格交付不能据此显示全部一致，S04b需要独立核对；普通过程结果保留可见。
4. 同内容/同环境重复生成JSON与CSV字节相同；改变原文件、读法或分析样本，相关来源摘要改变；改标签/排版不重算估计。

关键变异只在隔离副本：取消样本身份比较、移除vcov标签绑定、把unknown当matched，至少一个对应反例失败。分开报告结构校验、来源核对、数值独立复算和研究识别，不用单一passed覆盖它们。


## a3d1b SM拟合绑定投影到现v2（已实施）

仅save_result._add_v2_fields及新增包内tests，不改公共save_result签名、v2 schema/validator、旧_from适配器/legacy mask/数值/CI/CSV/reader。仅statsmodels时函数内懒查research_fit._lookup_model_sample(model)，不从attrs/model字典/data参数或caller后补dict读绑定。未绑定/失证/unsupported仍完全原unknown输出（原JSON/CSV字节对照），不为行hash接线改其它库。

有效绑定须used.physical_count与本次rec.nobs一致；沿现契约将analysis_sample填实际count、声明组件列名、used ordered/set hash和按components初次出现顺序去重source_refs，derivation_refs仍[]；alignment始终unknown，reason说明“拟合时声明ID经本次库真实缺失位置映射，尚未独立核对已确认预期主样本或来源”。不自动matched、也不因为原输入有rowIdentity就补签。identity.inputs只按distinct source_ref生成{source_ref,content_sha256:null,read_sha256:null}；run/spec/revision/code仍null。不从namespace反推文件/read hash或读可变read_receipt。

证据叶子与实际值一致：count为library_extracted；identity_columns/source_refs/ordered_hash/set_hash及inputs中的source_ref为caller_declared（ID/引用声明，行位置来自实际库），未知content/read/run/spec/code叶子保持unknown。父identity/analysis_sample仍unknown并给具体reason，正常推断及模型数字沿原library_extracted；unknown_nulls不能留下非nullhash的旧unknown空值理由。沿现_key RFC6901函数生成路径，ref/列名转义、重复ref多个组件等合法情况需验；重复输入来源条目不造。

先红绿：真实read_table(row_id_column)→fit_statsmodels_ols→save_result→load_result/严格validator的合成OLS缺失+重复index正控，有hash而alignment仍unknown、provenance_verified仍false、count/refs/证据源正确。普通native/拷贝result/改model/design/math/非patsy失证均仍null hash；改attrs/传同N错data不能补签或更换已冻结hash。字节对照原未绑定v2 JSON与全部CSV、旧v1原夹具不变。内部投影count不符须失证回原unknown、不留半身份；坏ref/hash结构应被校验拒绝且不留半文件，而非放宽schema。至少撤lookup关联/把alignment改matched/从attrs读哈希等关键变异在目标断言真红。先相关producer/reader/三库回归，独审后Root接、再同源公开Python；不实际Provider/token/CLI/私有Excel/安装。LM/PF后续另片，PF物理22与统计44先独立契约，不将count44配22行hash或偷偷放宽当前validator。

原生兼容边界：当前Patsy处理含pd.NA的pandas nullable数值列可能报错；调用方须显式提供native兼容dtypes（测试仅x/y转float并保ID）。入口/保存器不自动转换，ID hash不能证明值或dtype未变，变换回执仍待S05。

实际证据：[a3d1b SUMMARY](../evals/report-evidence/s04a3d1b-sm-writer-20261114/SUMMARY.md)。Root公开Python498通过/997子例/100warnings，140相关源0漂移；无私有Excel/Provider。未绑定与其它库JSON、全部CSV原字节兼容，不把工程门禁作为科学或来源认证。

## a3d2b LM拟合绑定接现v2（已实施）

仅现_add_v2_fields支持已落地的精确LM绑定及新增包内test；沿SM同一投影段，不重构三库适配器。used.physical_count必须等rec.nobs，身份列/ref/双hash由本次私有lookup取；LM reason准确说明缺失和singleton两阶段，SM既有文本/JSON/CSV字节保留。alignment仍unknown，count library_extracted，ID/ref/hash caller_declared，输入content/read SHA及run/spec/code仍null；不从data/attrs/旧index/同N补签，不接PF统计N与物理行数。

先真实read_table行ID→显式设面板键→fit_linearmodels_panel→save/load/validator，重复键、缺失与递归singleton用独立位置oracle；无权重及显式权重/双向FE正控，与原生数学精确对照。原生未绑定/copy/同model另fit/改mask、设计或数学仍原unknown JSON字节，全部CSV与旧v1/SM原字节不变。坏ref/hash写盘前拒、count失配回原unknown；去lookup关联、误升matched、漏singleton证据各有业务真红。相关Python回归/独审后Root精确接，再同源公开门禁；仅公开合成现venv，无CLI/Provider/key/真实owner/私有Excel/安装。

实际证据：[a3d2b SUMMARY](../evals/report-evidence/s04a3d2b-lm-writer-20261114/SUMMARY.md)。Root定向16/35子例/53warnings，公开554/1137子例/209warnings，144相关源0漂移；alignment仍unknown，未完成S04b来源认证。
