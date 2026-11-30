# S03a 整数 Python 组合独立审查

最终结论：Reader v2 + Profile v2 冻结组合无剩余已知 Python 阻断。独审发现的一个实际精度缺口已由作者最小修复，三独立原反例已通过。没有修改主树、作者候选或公共契约；本审查仅写本目录。

## 冻结源

组合目录：`/Users/cw/Desktop/KillStata-main/killstata_harness/.cache/s03a-integer-python-review-20261114/source-v2`。

Reader v2 patch SHA256：`5ef9da71fa8f59dd98f678b2006febc0ec1b4b906eb152c24dcd64f7e2f24872`；Profile patch SHA256：`19b39240ec6ed03df6519b3d493363e9a8874d38748f439e6c4924a78eb4c181`。五目标 SHA 与各作者 pin 已逐字节核准。

- `engine/src/killstata_econometrics_engine/tables.py`: `f827cce65f69dddb1393e37f2595efa5c6b44e049227c96e462de3caecb55fc7`
- `engine/tests/test_tables.py`: `0533de0349e461560a50a37c43bd7445611aea0816ddb5b2c72dedbbfa3ef651`
- `engine/tests/test_table_read_metadata.py`: `c0c0eeb4027fbe6cd3bcc1d8e01accbe6620ced103c08627ccda198126d734d3`
- `engine/src/killstata_econometrics_engine/data_profile.py`: `bd2629e1f74aafdea060b06d3bce03c775ced5e7d20c463454d0a6d32dfdaf5a`
- `engine/tests/test_data_profile.py`: `90254482ab0bce81e5af84f034e28a4ad114a66c5accc9dc5a34c983f0f84d20`

## 唯一发现及关闭

P1，旧 Reader `tables.py:665` 只在 `abs(value) > 2^53-1` 时识别 Decimal 浮点精度损失。原始 token `4503599627370496`/`4503599627370496.5`，`9007199254740990`/`9007199254740990.5` 及负 2^52 同例，均读为重复 Float64，unique=1、画像 duplicateRows=2，且没有精度诊断。它们原本是两个不同值，因此会误导键唯一判断，符合既定“大幅度非整数小数部分被吞”风险列契约。

证据：`evidence/fraction-observation.json`、`evidence/independent-corrected-fixture-red.log`、`evidence/independent-v1-structured.*`。最后一组有真实 pytest exit=1：3 个子例失败。

Reader v2 只扩展一处既有 Decimal 风险条件：非整数转 float64 后变成整数且实际值不同，也触发原 `float64_precision_loss`。见 `evidence/reader-v1-to-v2.diff`。最终三个独立子例保留原 token、unique2、duplicate0、诊断 count1；原普通小数/2^51+.5正控、非有限兼容、NA、显式文本仍通过。未添加临时规避或任意精度运算引擎。

初次独立测试误把 `-2^63` 当作 float64 无法精确表示；实际该数可精确表示，已改用 `-2^63+1`。错误测试保留在 `evidence/independent-initial.log`，不列为产品缺陷。

## 运行验证

- 原冻结 v1 组合七个相关文件：132 passed / 428 subtests，31.46s。该绿色不覆盖独立新发现。
- 最终 v2 组合七个相关文件 + 独立六类测试：140 passed / 452 subtests，16.73s，exit0。精确 argv、cwd、耗时与退出码在 `evidence/candidate-v2-combined.json`，完整输出 `.log`。
- 执行等价命令：`REVIEW_SOURCE=/Users/cw/Desktop/KillStata-main/killstata_harness/.cache/s03a-integer-python-review-20261114/source-v2 python3 /Users/cw/Desktop/KillStata-main/killstata_harness/.cache/s03a-integer-python-review-20261114/run_suites.py candidate-v2-combined tests/test_tables.py tests/test_table_read_metadata.py tests/test_data_profile.py tests/test_table_snapshot.py tests/test_table_row_id.py tests/test_research_identity.py tests/test_source_snapshot.py ../../tests/test_independent_integer_review.py`。脚本固定受管 Python、独立 PYTHONPATH/TMPDIR/MPLCONFIGDIR/NUMBA_CACHE_DIR，不安装依赖。
- 最终源目录 131 个资产前后 SHA 零漂移；五目标 pin 复核相同。清单 `evidence/source-v2-before.json`/`source-v2-after.json`，摘要 `FINAL.json`。
- 恰两项针对变异：复合键恢复整行 `iloc` 后 examples 从 ...993 错为 ...992，独立值 oracle 失败；放开裸 unsafe number 验证后，坏 min 未抛 EngineError，独立拒绝断言失败。两次均 exit1且非收集/环境错误，见 `evidence/mutations.json` 与两 `.log`。变异运行在 Reader v1 + 完全相同的最终 Profile SHA 上；Reader v2 唯一判别改动不在这两个整数 oracle 路径内，未冒称对 v2 整体重跑变异。

## 三种失败模式及实际验证

1. 字面量换写法/小数/负边界再次合并：原 token 独立 oracle 覆盖 Int64 两端、相邻 unsafe 整数、`.0`、科学计数、NA、mixed小数与 underflow；v1 三原红、v2 全过。巨大指数 `1e100000000`/`1e-100000000` 未构造巨型整数，既有非有限计数及风险列原 token 保留通过。
2. 画像摘要或复合键展示再次经 float 丢末位：owned Reader 真调用输出保持 top/min/max 与复合键 examples；Int64 极值为规范十进制串，分位数/均值/std 为 `arithmetic=float64` 的明确近似；整行 iloc 变异真实红。未把浮点近似排序当作精确整数比较，来源始终 unverified。
3. 坏缓存或伪编码借新精度保证：`select_profile` 实际拒绝 v1、+号/前导零/-0/指数/Unicode数字/越界/安全整数假标签、裸unsafe数、truncated整数、错误arithmetic与verified来源。重算 SHA 的污染缓存仍被结构校验拒绝并回源，旧污染文件和 v1 文件原字节保留；放开 unsafe validator 变异真实红。

输入/异常、接口与安全边界：公开 read_table 签名未变；只有真实转换规则升级 v2、profile schema/计算器/派生缓存升级 v2。坏读取参数、确认冲突、缓存回源路径由相关真实测试覆盖；本片不新增模型入口、动态执行、权限或凭据字段。文件名/原 token 仍作为数据，精度文本回执不提升确认或来源认证。旧缓存/确认/研究记录不改签。

## 验收边界

只证明本次 Python 工程切片及独立反例。完整公开 Python 门禁由 Root 单独运行；本审查没有 HTTP/原始 JSON→JS/浏览器、真实 Provider、私有 Excel 或科学识别验收。原生 Excel 已由上游舍入的数无法恢复，xls 仅保库实际返回值；连续变量研究库的浮点数学与 result-v2 不在本片保证内。Source authentication 仍为 unverified。

使用技能：`verification-before-completion`、`requesting-code-review`。
