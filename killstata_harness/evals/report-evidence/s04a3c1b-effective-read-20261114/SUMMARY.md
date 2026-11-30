# S04a3c1b 有效读法与原行坐标实际接入

仅tables.py与新test_table_read_metadata.py两目标，tables5dc1c7…f81d/test4ff458…9416；130真实基线先核，精确patch接入后其余源无漂移。read_receipt新增effectiveReadSpec与sourcePositions：按同一稳定副本记录实际格式/工作表/表头尾注/文本列位置/NA集合/编码分隔符/规则及库和Python版本。坐标在删除原空行前保留，Excel指工作表行、CSV指逻辑record；引号内换行不增号，NA/空白文本行沿原行为保留。

schema4缓存包含完整spec/坐标且核源SHA、版本、行列shape及坐标严格整数递增；坏/旧/不完整/不可读pair真实回源解析，旧字节保留且不覆盖。正常热读不重新_load，当前文件名/确认标志按原a3c1a投影。四loader、_trim、_names、_convert与公开read_table签名不变，默认列/值/dtype/index不变；无row_id_column或模型样本绑定。

独立194通过/549子例/16既有warning（原190＋4独立），手写spec/framed SHA和CSV[2,4,5]/XML[2,5]/XLSX[2,4] oracle、四场景与旧reader全部旧字段及DataFrame一致。作者coords连续号/伪codec/撤cache验证/撤cols检查四变异均真红；原cols两红已最小修。Root实际公开门禁461通过/881子例/26warnings，133源/选择器/配置前后0漂移，进程31.336秒（pytest自报30.67秒）；命令/有限env/原日志见actual-public-result.json/log，私有baseline NOT_RUN、Provider0。

三类失败验证：源坐标错号由手工逻辑记录和稀疏行正反例抓住；有效读法/hash错误由手工字节oracle、等价名字/索引/NA及真实codec差异抓住；错误cache被借或覆盖由实际_load调用/毒值99回原1/2/原pair字节不变抓住。所有反例都验证实际拒绝/回源，未靠fromCache单字段。

首次隔离拷贝漏engine/python的collection错误、生成pyc误入清单及把canonical映射摘要误标为manifest文件SHA均保留，最后仅证据引用纠正；独审核源码从未变更。candidate-evidence/pin-correction.json与before-pin-correction/可审。修正manifest文件SHA b5b580d0…8f20，131候选源一致，未靠反复跑绿改结果。

真XLS仅stub契约验证，未称实际XLS解析通过。cache/attrs/spec均非来源认证；身份列、实际模型样本、受管回执及正式交付校验待后续。未运行CLI/Provider/key/私有Excel或安装依赖，未commit/push/发布。执行read_coordinates_impl/Root，独审stable_read_review；skills test-driven-development、requesting-code-review、verification-before-completion。
