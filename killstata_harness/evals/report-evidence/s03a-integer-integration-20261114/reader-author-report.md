# Reader v2：独审小数吞并问题最小修复

v1完整快照保留于 ../frozen-v1/source，原patch/原红/门禁均未覆盖。正式新pin为candidate-targets-v2.json，source指向不可变frozen-v2/source；三个目标不变。

独审实证：2^52与2^52+0.5、9007199254740990与+0.5、负对称值都小于JS安全整数阈值，但Float64已经不能保存其小数，旧风险条件仅检查abs(value)>safe，因而仍合并成相同键。作者补四个相邻正负案例再跑，4子例实际红；正负2^51+0.5（仍可精确表示）与普通0.1/1.25三个正控实际绿。

相对v1仅修改一条生产if：非整数Decimal转float成为整数且确实不等时，也按float64_precision_loss保原token为文本。没有改诊断字段、read rules、缓存、header逻辑、profile或API，也没有构造巨型指数int。普通0.1等非整数近似保持；native已经舍入的float不反推原数。

修后完整相关六文件109 tests/206subtests全部通过，59.828秒；原公共CSV48/50行与普通混合3行的新旧DataFrame/dtype/上传说明一致、receipt仅两批准rule改变、原件不变。129个冻结源仅3批准目标变化，无其它漂移。v1两变异保留，按上限未追加第三变异；新增原红与独审复核证明新条件必要。

对抗性审查：
1. 正负临界与科学/小数字面值：旧大整数/NA/Int64端点及新增4子例均在109/206门禁通过，真实键值不再合并。
2. 普通浮点被过度降级：正负2^51+0.5及0.1正控和三兼容对照均通过；可精确表示的1e16+0.5仍Float64。
3. 规则/旧缓存被意外改变：v2生产仅1条件、metadata expected不再改动；原污染v1 cache隔离测试/字节保留仍通过，冻结129源核验仅批准3目标变化。

尚未apply主树；Root需与profile-v2/Gateway/Web组合后跑适用全链门禁。新独审终态由s03a_integer_python_review记录。使用skills：test-driven-development、systematic-debugging、verification-before-completion；无MCP/子代理。
