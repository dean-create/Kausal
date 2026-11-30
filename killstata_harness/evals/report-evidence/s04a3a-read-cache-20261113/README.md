# S04a3a 读取缓存/一次性Iterable隔离候选

仅本.cache副本实施，真实source/docs/contract未改；Provider/key0、不读私有Excel、不装依赖、不spawn。总a3纯身份/哈希/三库样本SDD已另交root，本片不实现rowID、完整effective readspec、TOCTOU或缓存可信IO架构。

## 两步与证据

1. before-green.log：原test_tables完整18项通过。
2. cache-key-red.log：两个永久反例2红。只改textColumnIndexes[]→[0]时旧缓存仍命中旧Int64；固定旧cache key夹具也被复用。最小修仅给key加入cacheSchema=2及spec.textColumnIndexes；cache-key-green.log原18+2共20通过。before-na-fix/封存此时源码/测试/红绿与随后generator红例测试版本。
3. na-iterable-red.log：同NA标记generator冷读/缓存生成与list不相等，2失败项/子例（另2子例已过）。最小修仅入口na_markers=tuple(na_markers)，同一份数据供key和实际转换；green-final.log最终21项/7子例通过。

tables.py实际仅两个read_table片段改变（一次物化、cache key），无其他函数/参数默认/转换/命名/筛选/Cache IO代码变化。test_tables原方法全文逐字保留，只新增3个测试和必要import。缓存仍只是加速，不由本片认证来源。

## 已验三种失败方式

1. **读法变了还拿旧数据**：显式textColumnIndexes切换，正确冷读string值["1","2"]并与强制fresh全部frame/receipt一致；同一完整配置再读仍热命中。原前导零/确认冲突/公式拒绝/格式识别等18断言未放宽。
2. **升级借用旧cache**：测试按真实旧key公式生成旧格式parquet/JSON并放可识别错误值99，最终读取原CSV得[1,2]且新配置热读可用；旧两缓存文件及原CSV字节原样。读法切换前已有缓存文件也全字节保留。
3. **一次性Iterable被耗尽或空标记仍改文本**：list/tuple/set/generator同标记在冷读的值/dtype/receipt相同，generator建cache后list命中仍相同；无marks的四种容器保留NA/破折号/数字为原文本，不悄悄补缺失。

以上反例真实失败过。独审可只在额外隔离副本分别移除textColumnIndexes键或tuple物化行，验证对应门禁；不在真实源/本冻结候选撤回。

## 冻结交接

candidate.patch仅tables.py/test_tables.py，candidate-pin.json固定哈希；AST通过，轻导入科学库[]。source-baseline.json覆盖27真实源/原测试及先前公开观察的7个原XLSX/CSV/metadata/cache文件，前后全部0漂移。before/与before-na-fix/源码、两红两绿和最终日志均保留。

commands.json记录env -i/受管Python-B/副本PYTHONPATH/禁pytest自动插件，全部临时/绘图/JIT缓存限本目录。没有运行公共全量或真实Gateway；root接入后另跑相关publicTables。旧缓存一致性/同bytes解析与rowHash都留后续，不能由此片声称缓存防篡改或来源认证。

技能：systematic-debugging、test-driven-development、verification-before-completion；未启动subagent。
