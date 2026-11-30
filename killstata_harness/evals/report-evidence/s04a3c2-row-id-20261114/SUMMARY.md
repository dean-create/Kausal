# S04a3c2 显式行身份实际接入

read_table新增keyword-only row_id_column=None；仅tables.py与新test_table_row_id.py两目标，131真实基线先核、两目标SHA1ca3a670…e173/cee0fb7e…801e精确patch接入，其余源无漂移。默认None的列/值/dtype/index/receipt/schema4缓存保原。显式ID列在文件IO前复用既有_text校验，最终名冲突真拒（空表也拒）；实际稳定副本parse后复用make_read_identity，按原源坐标追加StringDtype末列，有限5字段rowIdentity只标declared。

显式ID每次禁cache读写，cache=True/False均重parse，docstring明确例外与大文件成本；已有正常/毒值/坏/缺pair不改字节，不给可改cache补ID。receipt.cols仍源列数，别名/文件名不进readSpec/namespace。身份随原行，后续改非ID值不会自动改ID，不认证值、来源或模型样本。

作者精确相关201通过/571子例/16旧warnings；独审同相关一次201＋独立4通过，三独立进程证明baseline/省略/显式None的默认值、dtype、index、完整receipt、cache key/JSON字节一致，132候选源0漂移。AST仅read_table改变，三变异连续补号/别名入spec/撤cache绕过均目标断言真红。错误field最初落details和测试拦截过宽、审查报告编码/pyc采集错误均保留，未以这些设置失败代替产品红或弱化断言。

Root实际公开Python472通过/911子例/26既有warnings，134公开源/配置/选择器前后0漂移；进程29.863秒、pytest自报29.30秒。实际命令/env/退出码在actual-public-result.json，原stdout在actual-public.log；私有baseline NOT_RUN、Provider0。

三类失败验证：原行错号/摘要错误由CSV逻辑记录与稀疏XML/XLSX手工ID和framed hash抓住；坏缓存发身份由先确认默认热读毒值、再确认opt-in真实_load/零cache IO/保字节抓住；非法名/冲突/长度错及parse/helper错误由真拒/EngineError.field/临时副本清理抓住。256字节正控及空表StringDtype通过。

真OLE XLS、大XLSX性能和三库实际模型绑定仍未验；save_result及纯identity helper未改，不授managed/verified/matched或科学识别成立。无CLI/真实Provider/key/私有Excel/依赖安装/commit/push/发布。执行read_coordinates_impl/Root，独审row_id_read_review；skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
