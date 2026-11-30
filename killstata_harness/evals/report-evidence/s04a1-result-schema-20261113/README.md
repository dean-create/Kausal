# S04a1 隔离候选：严格v2读取与v1兼容

本片只在 `.cache/s04a1-result-schema-_8ywl4t8` 实施，未改真实engine源码/测试。复制25个公开package Python文件及原test_save_result，不复制私有Excel/测试data，不安装依赖，不调用Provider。此为开发副本，不是S12真实候选应用授权。

## 可审交付

- 当前补丁：`candidate-v2.patch`，仅三个目标：新result_schema.py、新test_result_schema.py、save_result.py中load_result极小委托。
- 当前freeze：`candidate-v2-pin.json`；原候选`candidate.patch`、`candidate-pin.json`和35项绿色日志全部保留。
- 实际source基线：`source-baseline.json`。真实save_result.py SHA为0990d5a27db1d11745b7264fa5bf44257f97f8cf43690289f4f3ee0f9a2f4695；应用前须再次核对，新增两个目标仍应不存在。
- 未改变SCHEMA_VERSION=1、三库提取、生产JSON/CSV写出、read_table、research_identity、Gateway或contract。原test_save_result.py逐字节不变。

## 行为

v1只做最小结果识别，保原data/字段/值，不补理由或来源。实际statsmodels可产生空与重复列名，新测试真实保存后仍能原样加载且legacy=true；不倒加v2的唯一/维度约束。非法版本、重复JSON key与非有限JSON仍拒绝。

v2保留旧数值字段并严格检查唯一标签、向量/方阵/顺序、有限数值、安全计数及四块新增metadata。run_id与managed_execution允许合规声明，但冻结envelope始终provenance_verified=False，文件不能覆盖，读取不授予权限或认证科学结论。unknown核心块需要reason；RFC6901根为''，父默认/子覆盖用token前缀，路径须存在。

同一有界Buffer供解析和SHA，默认64MiB，调用者可给显式有限上限；不重开文件求hash。路径先Path正规化，保持str/PathLike接口；FD/bytes/bool被TypeError拒绝，不接管调用者FD；OSError兼容。ci_level已知在(0,1)，t已知df>0，normal df=null；非null样本hash需要身份列与来源refs。这些是已确认字段约束，不新增PSD、显著性、真实行配对或状态核验。

## 红绿

- `baseline.log`：原11项11/0。
- `red.log`：新reader初始stub失败保留；`red-v1-compat.log`：实际statsmodels空/重复标签被错误拒绝，之后改为v1最小识别。
- `red-source-types.log`、`red-optional-panel.log`、`red-parser-boundaries.log`保留非法来源类型/非有限扩展、v2 panel计数及超大Pointer索引错误定位的首败。
- `green-parser-boundaries.log`：首候选35/0，26subtests。
- `independent-fd-red.log`：两个入口意外接受FD并关闭它；`independent-required-red.log`：CI/df/hash元数据7子例被接受。原review测试文本保留于`independent-*.py.txt`。
- `red-review-boundaries.log`为正式新增回归的失败记录；`green-review-boundaries.log`最终39/0、34subtests、1预期statsmodels秩亏warning。
- `independent-fd-green.log`：2/0，rejected=true/caller_fd_closed=false；`independent-required-green.log`：3组/0失败。
- `light-import-v2.json`：实际从隔离副本导入，numpy/pandas/pyfixest/scipy均未加载，AST通过，真实25源baseline零漂移。

首次6个pyfixest失败来自我创建的cwd/numba缓存目录，被Python当作无njit的namespace package；find_spec已实证。仅把自有目录改名numba-cache后恢复原先“可选numba不存在”的正常路径，无依赖安装/生产规避；见environment-diagnosis.json及green-attempt1.log。

三个对抗重点已验：空/重复旧标签兼容但v2错标签维度拒绝；自称managed不能覆盖envelope认证标记；FD/错误类型/数值边界/坏Pointer确实拒绝并保资源。reviewer另在独有副本去掉vcov顺序guard，已证明对应反例不再被拒绝。

独审usage_lifecycle_review已复跑原2+3组、39项及34subtests；候选3文件pin和应用前真实25基线前后不变，无更多需改项。Root随后核SHA并精确应用3文件，其他基线文件无漂移；actual-apply.json与actual-targeted.log记录真实树39/0、34subtests及1预期warning。联合公开套件375/0见s02d1-s04a1-joint-20261113，不代表来源认证或科学验收。

运行环境：既有受管Python3.12.13，PYTHONPATH只指副本/src，PYTHONHASHSEED=0，-B，禁pytest插件自动加载；TMPDIR/MPLCONFIGDIR/NUMBA_CACHE_DIR/XDG_CACHE_HOME均位于自有副本。定向命令为`python -B -m pytest tests/test_result_schema.py tests/test_save_result.py -q`。未跑公共全量或真实研究。

技能：test-driven-development、systematic-debugging、verification-before-completion；独审：usage_lifecycle_review。
