# S04a3 行身份与样本摘要

状态：a3a读取缓存/Iterable修复、a3b纯声明身份/hash已实现并通过公开Python；实际reader/model绑定尚未接，producer2默认仍unknown。a3c1a稳定读取已实际接入（公开449、命名权限档案0模型集成通过）；本文件不授来源认证或真实Provider许可。

## 已复现的读取前置问题

公开合成观察见.cache/s04a3-read-study-0zzez8rc。相同XLSX只改确认的textColumnIndexes，原cache仍返回旧数值类型，而关闭cache会正确按文本读；相同na_markers的list与generator冷读结果不同，sorted先耗尽generator。attrs在filter/改值/concat后可保旧receipt，不能据其rows/hash补签来源；merge/严格组合可能清attrs，显式左右ID列才可跟随。

## a3a 先修读取缓存与一次性Iterable

仅read_table和既有测试布局，先隔离逐个红绿：第一步缓存键显式含textColumnIndexes与新的cache schema版本，旧parquet/JSON留存但不冒用；相同完整配置仍命中。第二步na_markers在入口物化一次再用于key和实际转换，使list/tuple/set/generator表达相同标记时值、dtype、receipt一致。不顺改原数据/命名/样本筛选、其他参数、Cache IO策略或引入rowID。

验证确认读法切换冷/热一致与前导零、显式标记的NA/破折号、无标记保留文本、正常相同读法cache正控；旧cache/原XLSX/CSV字节保留，原读取确认/冲突和公开table回归不放宽。两bug分别保改前红例和最小修复，独审后接；这是读取忠实度修复，不证明缓存未篡改或源字节与解析的原子绑定。

## 随后a3b/c

先共用纯身份/有序与集合摘要，再把readSpec/源内容命名空间接到实际读取和三库拟合样本。具体API待完整读取链定稿；同N、旧索引、晚补编号和caller attrs不能自动成为matched。source/read/code与实际值变化的可信核对仍属S04b/S05，不能凭身份hash说数值没变。

### a3b 纯函数规格（a3a后，先隔离）

在research_identity.py新增make_read_identity(content_sha256,effective_read_spec,source_positions)和hash_row_identities(frame,*,components)，沿现research及包入口导出。无文件/缓存/模型IO，不改旧create_row_identity(row:v1)、compare_pairings或strict match的默认语义，不接tables/save_result或授managed/verified/matched。

make_read_identity要求64位小写内容hash、非空JSON对象readSpec，以及有序Iterable的唯一正整数source_positions（1-based，最大signed64，禁bool/float/string/set/dict，物化一次；空序列可表示空读取）。readSpec只收JSON原生值/真字符串key/有限数字，UTF8无隐式转换/归一，sort_keys+紧凑JSON且allow_nan=False，不用default=str；至多64KiB，循环/坏Unicode/非JSON拒绝。它只哈希调用方提供的有效读法，不自行认证其完整或真实；后续reader负责填全格式、选中sheet、落地读法/编码/分隔符/文本列位置/NA/转换和库版本，不放path/mtime/fromCache/警告/确认时间。

固定编码：frame(b)=u64be(len(b))+b；read_sha256=H(b"KillStata.read-spec.v1\0"+frame(canonicalSpec))，namespace=H(b"KillStata.read-namespace.v1\0"+32字节内容hash+32字节read hash)。row_ids依输入源坐标生成row:v2:<namespace>:<十进制pos>，返回{namespace,read_sha256,row_ids}。坐标由真实reader在空行删除前保留；此纯函数不能让过滤后range补号获得认证。

hash_row_identities的components为有序list/tuple的(column,source_ref,namespace)三元组，显式非空、列名唯一且存在；source_ref非空有界文本、namespace严格64hex。复用既有身份值验证：每列同为非空UTF8文本或精确signed64整数，不混type、不转浮点/日期/bool/NA。输入可0行；若复用_frame加allow_empty参数，默认False须守旧函数拒空行为，空hash不推断不存在的值类型。DataFrame的index、attrs、非身份值不参与，调用方数据不改。

头为紧凑排序JSON{schema:"killstata_row_fingerprint",version:1,components:[{column,source_ref,namespace},...],physical_count:N}。每行按components顺序编码为[["s",原文本],["i",整数精确十进制串],...]的UTF8紧凑JSON。ordered_hash=H(b"KillStata.rows.ordered.v1\0"+frame(header)+按当前序逐行frame(row))；set_hash用独立b"KillStata.rows.set.v1\0"和按整行编码bytes排序的同一序列。重复复合身份拒绝，不用set去重；返回{version:1,physical_count,ordered_hash,set_hash}。count是物理行，不是fweights96等统计nobs。

正反验证：同值跨进程确定；重排只变ordered，换行/读法/来源/namespace/列顺序均变；1与"1"、相邻大整数、Unicode和连接边界不撞；零行确定；重复/缺列/坏类型/namespace/JSON真拒且原数据不变；旧API全回归及科学库轻导入。声明components缺一侧只能形成不同的声明hash，不能证明预期来源完整；声明了却丢列必须拒绝，预期多表覆盖由后续reader/执行回执核对。哈希不证明值没变，伪attrs不授来源。独审以移除namespace或行序等定向变异验证反例后再接。

### a3c1a 稳定源读取（先隔离分两步）

新公开小复现见.cache/s04a3c-read-snapshot-study-0pg1rqhr：解析A后原件变B会返回A却写receipt hash B；key A后读取B会污染cache，恢复A仍热读B。现protocol._execution_snapshot复制A后变原B仍用A/shaA的正控已验证。它是文件版本稳定副本，不是签名或OS强隔离。

先把现stdlib+EngineError的稳定复制抽到内部source_snapshot.py，protocol._execution_snapshot保原Iterator[str]/错误码-field-message/临时prefix/cleanup及下游异常边界；不顺改拒链接/权限策略。原snapshot测试只有必要mock依赖命名空间可机械迁移，断言不弱化，生成的无用imports清理。该步先无行为红绿并封存，再接reader，不将抽helper称成读错版已修。

reader公共签名不变，original_path只查原旁read spec/显示原文件名，snapshot_path供sniff/_load/hash，快照SHA只算一次供cache key、确认SHA与receipt；confirmed_spec内部可选expected_sha256默认仍旧行为。四解析器及转换默认不改；可把原主段搬为_read_table_from_snapshot以保持边界简单。新cache schema隔离可能已污染的schema2，旧条目原字节保留、新相同读法仍热命中，不给旧cache补签。复制失败/复制中变化在parse/cache前拒绝；read parser/runner自身OSError不能误包成snapshot失败，临时path不得进成功回执/结果。

必须验两个真实窗口闭合、确认SHA对快照、旧cache污染不借与正常热读、copy中真实变化停止、cleanup/临时路径/原全部tables契约及既有执行快照回归。原输入只读、返回DataFrame值dtype/index默认不变，profile_workbook另流程不外推为全部上传原子读取。独审后接真实树；本片仍不接有效读法/原坐标/row_id_column/模型绑定，缓存一致性与attrs不授认证。

a3c1b随后记录完整有效readSpec与空行删除前原坐标（CSV逻辑records、Excel1-based）；a3c2才显式opt-in row_id_column，默认None无新增列。细节据实际cache回执设计定稿，禁止按处理后len或旧cache行数补源坐标。


### a3c1b 有效读法和原坐标（当前隔离实施规格）

仅tables.py及包内新测试，不改四loader、_trim、_names、_convert、公开read_table签名或返回列/值/dtype/index；不接row_id_column、make_read_identity、模型样本或save_result。读取回执新增effectiveReadSpec和sourcePositions，均为声明性读取事实，attrs和缓存不授认证。a3c1a同快照SHA/sniff/load/确认约束必须保留。

先在完整sh.rows上1-based枚举行位置，与现header/footer切片同行移动；公式检查仍发生在空行过滤前，删除条件仍仅原cell kind全部empty。CSV/TSV坐标指csv.reader逻辑record（引号内换行不多算一行），Excel指工作表行，SpreadsheetML补出的稀疏行须保原位置。只含NA或空白文本的行仍保留，即使转换后全缺失；禁止过滤后range(len)补号。sourcePositions与最终DataFrame逐行对应，精确正signed64整数、禁bool、严格递增、长度等于物理行数，可为空。

effectiveReadSpec为原生有限JSON，schema="killstata_effective_read_spec"、version=1，含format；Excel实际sh.name/非Excel sheet=null；实际hr/fr；hr为0时nameRow/namesMode=null，否则实际nr和真正走到的combine或row分支；最终列名解析后实际文本列的0-based升序去重textColumnIndexes；实际na集合排序去重naMarkers；实际_decode返回的encoding和解析delimiter（非文本均null，utf-8-sig不得伪称utf-8）；sourcePositionBase=1、sourcePositionUnit=excel_row或csv_record；mergedHeaderAvailable为sh.merged是否非None；versions沿原四库版本；pythonVersion为sys.version.split()[0]，以覆盖stdlib CSV/XML/datetime版本。

rules使用显式固定版本标识描述当前实现，例如rawCells="typed-cells-v1"、names="header-names-v1"、conversion="table-conversion-v1"、emptyRows="raw-empty-kind-only-v1"，不枚举统计或把不可用信息补为已知。当前转换语义保持：auto文本strip、前导零优先保文本；数字文本去ASCII/全角逗号与ASCII空格后float，bool转float；纯数列Float64且全整数则Int64，纯日期pd.to_datetime；混列先解析再回退文本，不能声称保留全部原始字面值。显式文本的raw number经_show且不匹配NA，其它类型_show().strip再匹配NA。规则实现将来变化须升规则版本。有效读法不含path/文件名/mtime/fromCache/确认状态/警告/行列统计，名字与索引选择同一文本列、默认与显式同sheet、NA顺序/重复/Iterable表达相同，应形成相同effectiveReadSpec及纯read hash。

_versions()每次读取只捕获一次，供lookup key、receipt与effectiveReadSpec；receipt.versions仍原四库形状，pythonVersion只新增到spec和key。cache schema升4，lookup仍由稳定源SHA、请求/确认参数、NA语义集合、版本与规则组成，不为求完整effectiveSpec而让热命中重新_load。JSON改为{cacheSchema:4,receipt:...}；parquet保原格式。合法命中必须包含完整有效spec/坐标，版本/规则/格式/源SHA与本次一致、receipt.rows与DataFrame长度及坐标长度一致、坐标严格正确类型/顺序；明确验证encoding/delimiter和sheet等分支字段，缺项/坏结构/旧格式均视为miss，不能按cache行数补签。cache IO失败也只能退回稳定原件解析，不得返回猜测metadata。

旧schema条目不删不改；新key已有坏/不完整pair时原字节保留，本次从原件解析且不写回覆盖该pair；无需自动修复/隔离/删文件。正常冷读写新4，正常热读只投影当前source/confirmedByUser/fromCache。cache=False、冷/热的有效spec/原坐标/值/dtype必须相同，缓存不是防篡改或来源认证。新增spec/坐标缺失不能让普通读取升级为managed。

验收先留缺字段红例，再小步实现：XLSX中间空行+尾注坐标[2,4]；SpreadsheetML稀疏行；quoted-newline CSV的逻辑坐标[2,4,5]；NA/空白文本行仍保留；默认/显式读法与名字/索引、NA list/set/generator等语义等价；真实读法或编码/分隔符变化会变hash。cold/hot/no-cache一致；旧schema3及新4缺spec/坏坐标（bool/重复/倒序/非整/长度错）/坏codec等实际触发parser重读，错误cache与输入字节保留。旧21tables、a3a3、a3c1a15及相关执行测试不弱化；手工坐标oracle及改为过滤后连续号/伪造codec的变异须真红。真xls无公开夹具时，stub只能标loader契约检查，不能报实际xls解析验收。独审后Root精确接入，最后同源公开Python门禁；Provider0。
