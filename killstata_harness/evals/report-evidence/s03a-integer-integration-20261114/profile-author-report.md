# S03a3 Profile v2 候选（2026-11-14）

范围仅自有 source/engine 副本中的 data_profile.py 与 test_data_profile.py；主树、contract、Provider、真实凭据及私有Excel未改/未用。Reader依赖固定196429e329330fa727f086b6af22928984ea3257646b0b1068c8e1a1a5e84535，只在combined副本组合，不包含在本patch中。

## 行为

- profile.version=2、profilerVersion=2.0.0、cache封套/域/路径v2；旧v1保字节、不读为当前结果。
- Int64及实际已可精确表示的Float64整数，超JS safe范围时top/key值用integer+规范十进制串，min/max原生值求极值后同样字符串编码。整数标签只收ASCII、有符号Int64范围、确实unsafe、truncated=false；裸unsafe数不准冒充精确观测。
- quantiles/mean/std保原float64计算并必带arithmetic。精确min/max仍比大小；分位数内部单调，边界比较在同一float64精度进行，避免合法Int64极值舍入误拒；普通越界分位数仍实际拒绝。
- 每列readDiagnostics.precisionPreservedAsText必选null或有限count/reasons，严格要求text列、计数1..全表rows、排序唯一的三个有限reason；按列投影省全局warning时仍保该诊断。
- 另实际复现复合键整行iloc升Float64导致示例ID再失真，最小改为逐列iloc，不改变重复计数。Unicode十进制字符绕过规范regex也原红后收紧至ASCII。

## 原红与验证

原红保留original-red.log；首夹具错误min=null应合法及pop缺arithmetic的测试错误在改生产前修正，另存original-red-corrected-fixture.log。Unicode/复合键有独立unicode-integer-red.log、row-coercion-red.log，均为实际断言失败，不靠静态风险断言。

初profile定向39/92子例。最终组合Reader/Profile/identity相关94 tests、369 subtests通过（pytest5.18秒，进程5.56秒），129源码/公开夹具0漂移；final-combined-targeted.log与final-verification.json保完整命令和隔离env，无继承Provider凭据。

实际owned Reader→Profile五例全部通过：CSV相邻unsafe、风险混列透明文本+列诊断、复合键examples、确认xlsx相邻文本数值、确认SpreadsheetML原始Number相邻。每例原始输入保字节、schema2、认证unverified，原始profile JSON及SHA存real-reader-profile/；不是仅mock receipt。

两种针对变异均实际业务红：回退unsafe裸number、放行未知precision reason。它们运行后又发现并修了一行_key示例取值；相关formatter/validator五函数AST在最终pin完全相同（mutations-applicability.json），最终相关全套已重核。没有伪称两个变异在最终整文件SHA上重跑，没有扩展第三个变异。

## 对抗审查

1. 修serializer却漏min/max或复合键：手工int oracle、Int64两端与实际CSV/XML/Excel组合；复合键独立原红→逐列iloc修复。
2. 任意字符串/裸unsafe/截断标签骗过校验：ASCII+范围+unsafe+false约束；大字符串、Unicode数字、正号/前导零/-0/指数/越界、坏diagnostic/reason/计数均实际EngineError拒绝。
3. float64近似误拒合法值或缓存借旧精度：极值同值列的合法舍入通过，分位数逆序/普通越界拒绝；v1目录/封套保原并重新计算v2，冷热字节一致。

## 交接

candidate-targets.json含两个before/after SHA与source；candidate.patch适用H cwd、strip0。FINAL.json含全部pin、命令/次数/结果；Root应串行组合Reader与wire改动、独审后apply，再做全公开Python及真实HTTP/Web验收。本片不改研究数值库、不认证来源、不替代科学判断。主树完整门禁已有失败仍由Root单列，不能用此片定向绿覆盖。

使用skills：test-driven-development、systematic-debugging、verification-before-completion。
