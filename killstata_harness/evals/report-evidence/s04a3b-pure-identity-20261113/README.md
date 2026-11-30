# S04a3b 纯读取身份与行摘要隔离候选

仅本.cache源副本修改，真实src/docs/contract未动；无Provider/key/私有Excel/依赖安装/spawn。没有接tables/save_result/模型/缓存或新增任何研究门禁。

## 范围与算法

candidate.patch仅research_identity.py、research.py及__init__.py必要导出、新test_research_fingerprints.py。旧create_row_identity的row:v1和旧比较/匹配函数正文逐字不变；_frame只增加allow_empty默认False，旧三helper仍拒空，只有新hash入口传True。

- make_read_identity(content_sha256,effective_read_spec,source_positions)：严格小写64hex，非空真JSON对象，UTF8紧凑排序无coerce/归一、至多64KiB，拒循环/坏Unicode/非有限/非JSON；source坐标是有序Iterable，一次tuple物化，唯一正signed64，保输入顺序，空序列可用。调用方声称的有效spec不由此函数证明完整或真实。
- 固定read-spec/read-namespace domain、u64be长度帧，32字节内容hash和read hash成namespace；row:v2:<namespace>:<源坐标>。domain的终止符是单个实际00，不是反斜杠+0。
- hash_row_identities(frame,*,components)：有序显式(column,source_ref,namespace)，列唯一/存在，值沿旧验证器每列同为文本或signed64整数；header含schema/version/components顺序/physical_count。每行JSON用[s,原文本]或[i,精确十进制串]标签并u64be framing；ordered按当前序，set按整行bytes排序，独立domain。重复复合身份真拒，不set去重。
- 零行不猜值类型；只哈希身份列，index/attrs/非身份值不参与，不改调用方数据。48物理行且frequency列=2/attrs nobs96仍回physical_count48（纯对象例，不是新模型验收）。

返回只含namespace/read_sha256/row_ids，或version/physical_count/ordered_hash/set_hash；没有matched、managed、verified或预期来源完整性字段。少声明一侧可以形成不同的声明hash；声明了却缺列必须拒。hash不证明值没被改，伪attrs不授权限，真实原坐标与完整readspec仍由后续reader负责。

## 实际红绿

- before-green.log：旧identity/matching32项/276子例通过。
- raw-red.log：新增API尚不存在时67个失败项/子例、1通过，非67个既有研究缺陷；旧32不变。
- green-attempt1.log：首轮44/0、350子例。
- green-final.log：最终45/0、357子例，无warning/skip；补强零行golden及调用方frame/attrs不变、DataFrame结构/物理count测试。
- encoding-vectors.json：read/ns/两domain主体向量在实现前独立按SDD拼字节预计算；零行向量随后以同样独立计算补入，均不调用被测helper。测试固定这些摘要；light-import.json实际运行四个bytes domain均以00结尾，fresh进程导入并调用make不提前加载科学库[]。
- 新tests覆盖真实拒绝坏hash/spec/Unicode/64KiB+1/循环、unordered/重复/坏sourcePos、坏components/声明缺列、重复复合行/NA/bool/float/日期/混type/越界int；拒绝时原frame不变。
- PYTHONHASHSEED0/37的两新进程同值输出相同；不依赖Python hash/index/locale或任意对象str。

## 三种失败方式与验证

1. namespace/列顺序/行序/类型边界漏绑：改变内容/readspec/source_ref/namespace/组件顺序均改digest；行重排只改ordered；1与文本1、大整数相邻值、Unicode归一前后与连接边界不撞；静态golden能抓错NUL/frame/schema/count。
2. 错误输入被悄悄coerce、去重或重编号：全部类型/重复/缺列负例真EngineError；OneShot只迭代一次；复合ID允许单列重复但全tuple重复拒绝；空hash不推断dtype且旧空表拒绝不变。
3. caller attrs/同N/IDhash被当认证或改数据：伪matched/managed/read_receipt不影响hash、非身份值变化hash仍同（明确非值完整性证明）；输出无认证键，frame/attrs/spec/components保持，缺一parent不假称完整。

独审可在额外副本移除namespace绑定或将ordered也排序，要求对应反例失败；不在真实源或本冻结候选变异。

## 交接

candidate-pin.json固定4目标/patch/28真实基线及encoding向量SHA，全部前后0漂移；AST通过。旧两测试文件全文未改，exports以外模块字节归一相同。before/原源码、红绿/向量/commands.json均保留。

只交隔离候选，待独审和root应用；没有实现read_table原始坐标捕获、完整读法构造、缓存可信IO、三库样本对齐、source/执行认证、S05值变化回执。没有把这两个纯API当a3完整交付。

技能：test-driven-development、verification-before-completion；未启动subagent。
