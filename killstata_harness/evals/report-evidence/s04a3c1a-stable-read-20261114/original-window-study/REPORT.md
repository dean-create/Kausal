# S04a3c 只读方案：先稳定读取，再原坐标/读法，最后opt-in IDs

未写实现或候选，未动真实src/docs。只用自有.cache的公开小CSV/XLSX观察，Provider/key/私有Excel/依赖/spawn0。4个真实源hash前后0漂移，详observations.json。

## 先确认的实害与可复用正控

observe.py确定性控制原source被替换的窗口，不改任何项目源码：

1. _load完成解析A(x=1)后替换原文件B(x=99)：返回[1]但receipt.sha256为B，确实把解析内容与回执hash分离。
2. cache key哈希A后、_load前换B：先缓存[99]，再恢复source A，热读仍[99]且receipt.shaB≠当前source A。不是只报静态竞态。
3. 复用现protocol._execution_snapshot捕获A后改原B，read_table(snapshot,cache=False)得[1]/shaA。它已经有单FD复制及前后dev/ino/size/mtimeNs/ctimeNs一致性，临时目录退出清理；可保留路径型解析器，不用一次重写xlsx/xls/XML/CSV。

现_snapshot只核复制期间FD稳定，不是文件签名/受管来源认证；没有返回hash，临时名是input<suffix>。protocol相关已有测试覆盖原件在preflight后变化仍用同快照、copy中变化停止、下游runner IO不能被误报为snapshot失败、临时路径不出成功结果。抽共享helper要保这几个语义及yield外的错误边界，不直接让tables import整个protocol/Registry。

## 建议第一可实施片：a3c1a稳定副本

新增内部source_snapshot.py，把已有稳定复制提为stdlib+EngineError的小contextmanager（如stable_source_copy(path)->Iterator[Path]）；protocol._execution_snapshot(data_path)->Iterator[str]只做兼容包装，原错误码/field/message和后续异常分类守住。不顺加链接/权限新策略，不动公开API。

read_table公共签名不变。内部区分original_path（找.ks-meta/显示文件名）和read_path（快照）；sniff/_load/内容hash只用同一快照。对快照算一次sha，cache key/confirmation比对/receipt共用该sha，不能回头再hash原路径。confirmed_spec可加内部可选expected_sha256，默认仍旧行为，避免为了原旁文件又打开原source取hash。

为避免污染大函数，可将原read_table主处理段搬入私有_read_table_from_snapshot(original_path,read_path,source_sha256,asked,na_values,cache,verbose)，四个格式解析器正文原样。临时basename/绝对路径不进receipt或hash；display source仍用原文件名。复制失败/不稳定在解析/缓存写入前拒绝，解析器/runner自己的OSError不要被snapshot except吞成新错误。

先用新的cache schema区分旧入口产物（当前schema2可能已被该竞态污染），旧parquet/JSON保原，不借旧entry给稳定读取补签。相同新请求仍热命中；该cache只是性能数据，不是认证。

文件：内部snapshot模块、protocol最小包装、tables读取入口/sha使用；tests增加稳定复制/两个真实窗口回归，并守原test_tables21及选定旧snapshot测试。若该组合仍偏大，可先单独抽helper无行为，再接reader，不能用一个“完成”覆盖两步。

## a3c1b：实际生效读法与原坐标

在稳定源之上另一个小片做，不改转换器：

- 先选择实际sheet，落地hr/fr/nr/mode/encoding/delimiter，将显式textColumns和spec.textColumnIndexes解析成实际列位置、去重按原列序；NA使用a3a一次物化后的实际集合。
- effectiveReadSpec建议固定schema/version、reader/converter revision、format、actual sheet/null、headerRows/nameRow/namesMode/footerRows、actual textColumnIndexes、sorted unique NA、actual encoding/delimiter、empty-row/trim规则与库版本。只记录真实生效值；不用raw asked/null/default当成完整有效读法，也不把confirmedByUser推广成所有API参数的授权。
- 不放path、mtime、fromCache、warning、确认时间或输出row_id_column。读法由reader填全；a3b纯hash不能证明它完整。可用make_read_identity(sha,effectiveSpec,())只取namespace/read_sha256，别把空row_ids当数据行数，也不复制第二套编码。
- 原坐标在header/footer切片之后、drop-empty之前随row一并保留，再用保留坐标构造Frame。真正生成ID可在最终spec确定后，但不能range(len(df))补号。
- 实测CSV quoted换行例有6逻辑records/7文本行，保留record坐标[2,4,5]；Excel空行/尾注例保留sheet坐标[2,4]。当前返回RangeIndex[0..]继续保持，它不当来源。

cache新envelope需用明确版本隔离旧无坐标格式（旧文件保原），保存schema、receipt/effective spec/read hash及source_positions，len/唯一正signed64/源hash/实际spec等做一致性校验；旧cache没有坐标必须raw重读，不能按缓存行数造坐标。坐标可以放内部cache envelope，避免把大vector当attrs里自动有效的分析样本。cache/attrs都可由模型改，一致性校验不等于防伪签名；此片不扩成安全缓存系统。

## a3c2：显式可选row_id_column

read_table仅追加keyword row_id_column:str|None=None。默认None时列/原值/dtype/index及原18+3读取契约不变；传入时验证文本名，碰原列明确拒绝，不静默改名或覆盖，生成string ID列并保持原index。

首版身份模式建议明确绕过cache读取和写入，始终由原件稳定快照+真实坐标发ID；普通路径仍有热cache。这样旧/模型改过的缓存不能给IDs补签，也不会将多出的ID列混进普通cache而破坏默认列契约。receipt.fromCache如实false，说明cache策略即可，不另问研究决定。

用a3b make_read_identity(snapshot sha,effectiveSpec,source_positions)生成，receipt可带column/namespace/readSha等有限声明；不输出managed/verified/matched。filter/reset保留显式ID列，attrs可陈旧/清空；后续hash只按当前保留列，受管来源/值变换由S04b/S05独立核对或禁cache。本片不接三库/save_result。

## 兼容与三类必要反例

1. **hash/parse/cache串版本**：本观察两个窗口必须在新入口返回同一版本值/sha，copy中变化真拒；确认SHA与快照比对；旧schema entry保原且不命中，新热cache正确；原snapshot下游IO错误分类和cleanup不变。
2. **空行/quoted换行/读法默认导致坐标假同**：CSV应[2,4,5]而非文本行/Frame.index；Excel应[2,4]；header/footer/文本列索引/NA/编码分隔符/库revision变化进实际readSpec。相同实际参数的冷/热元数据一致，默认Frame列/index/数值不变。
3. **旧缓存/attrs晚补认证或ID覆盖业务列**：缺坐标旧cache不能range补ID；身份模式对改过的cache仍raw重读，旧entry和原source字节保原；冲突列拒绝，None默认无ID列。伪attrs/伪确认不产认证标志；两同N的不同source/readSpec发不同声明IDs。

只读准备已完成；是否把c1a的抽取/reader接线分成两提交切片由root定。本报告没有实现稳定读取或身份模式；真实Codex沙箱/复现路径、Gateway及S04b认证验收仍需接线后另测。profile_workbook当前另有读取流程，本次不要把read_table修复说成全部上传画像也已原子读取。

技能：verification-before-completion（以实际观察支持结论），未启动subagent。
