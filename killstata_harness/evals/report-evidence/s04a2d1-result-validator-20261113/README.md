# S04a2d1 共享validator隔离候选

仅本.cache副本修改；真实树未动，Provider/key0、不读私有Excel、不装依赖、不spawn、不跑public全量。

## 变化

candidate.patch仅两个目标：result_schema.py新增导出validate_result_record(record)->Literal[1,2]，将原reader版本/legacy/v2分派逐字搬入；reader解析后调用同一函数。另新增test_result_validator.py。原五个结果测试与全部旧夹具未改，save_result保持ff242dbb…a63d4，producer仍1。

校验器接收已解码的记录，返回版本，不修改调用方对象、不授予权限、不认证来源。UTF8、JSON语法/重复key/字节上限仍由reader原有解析负责；不将内存校验说成原始JSON字节认证。read_result_document仍用同一有界Buffer解析/hash，ResultDocument envelope仍provenance_verified=false。

## 红绿

- before-green.log：原57项/67子例通过，2原预期warning。
- raw-red.log：22个失败项/子例，4项通过、1子例通过；原实现缺新增共享API，这不是22个原生产bug。测试没有collection错误或依赖缺失。
- green.log：64项/89子例通过，2原预期warning（旧v1秩亏、LM NA剔除）。新直接校验与文件读取均真实拒绝指定错误，不只是相互比较通过。
- AST通过；原dispatcher逐字相等，除reader外所有旧私有validator源码逐字不变。light-import.json实际从副本导入并直接验证v1，科学库提前导入[]。
- candidate-pin.json固定两目标/patch/baseline，34真实基线源与公开旧夹具0漂移。

## 三种失败方式与验证

1. 内存与文件分叉或reader绕开共享函数：坏版本/布尔版本、重复空名、向量长度、vcov名称顺序与矩阵、CI/df/reason各自断言EngineError与明确Pointer；两路径as_dict完全相同。另mock wraps确认reader恰调用一次导出的函数；独审可在额外隔离副本移除该调用验证门禁，不改真实源。
2. 抽取误将v1收紧或给声明认证：直接v1空/重复标签仍允许，原57及冻结旧JSON断言保持；v2声明managed_execution也只保原data，envelope恒false。新API返回原int版本且不改调用方深层对象。
3. 异常/IO/hash行为漂移：_v2故意抛RecursionError时两入口仍INVALID_RESULT_FILE/json及原message/cause；直接校验禁止文件IO；原FD/bytes路径、有界同Buffer hash、轻导入等旧测试保持，原文件字节不变。

命令在commands.json：env -i+既有受管Python-B，副本PYTHONPATH，禁自动pytest插件，全部临时/绘图/JIT缓存限本目录。基线/红/绿日志均保留。尚待独审与root精确应用后的真实树定向；未实施producer2、实际推断builder、CIlevel、行ID、managed或TS。

技能：test-driven-development、verification-before-completion；未启动subagent。
