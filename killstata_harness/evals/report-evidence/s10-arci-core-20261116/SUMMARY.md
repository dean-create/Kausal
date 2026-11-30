# S10 C2 A/B：AR-F 数学、严格声明、过程预览与数组观测

已接主树的共用基础：ar_f.py、ar_f_result.py、共享TS严格parser、ArFResultView与实际JSON Preview/Gallery；新增managed_arci.py只返回机械计算观测。完整C2、研究授权/私有完成/D3重放/score_v2与包外候选隔离链仍未完成，不能以本片结算整个S10/Goal。

## 数值与声明

固定经典同方差AR-F，一个工具/控制/截距、alpha=.05；全行、不自动删行。QR与尺度化避免n×n投影，float64/128eps误差预算在近退化明确返回不可用，不猜区间；保留空/全/两射线/有限集。非零分子F极点拒绝，真正0/0不可用。

数值schema仅声明nobs/alpha/F双df与最多两段的规范集合；有限端闭合、无穷用null/open，不制造点估计/SE。Python Doc认证恒False，TS/parser/视图不授执行或样本来源。原始整数若转换float64有损，Python/TS原文两端均拒，精确大int与finitefloat继续允许。

观测桥从普通DataFrame复制四向量、原ID/全行位置，真实Core前不先丢整数精度；返回matrixSHA与完整nullable来源映射、固定参数与numeric结果。结果nobs/中途改值或行不一致真拒，不读attrs/包自报used_rows。row:v2真来自哪个reader仍须后端匹配原reads，不能由此签known。

## 当前证据

- Root共享/视图/预览组合13 pass /150 assertions；测试double型修正后原Preview 3/10与strict0；Web build含生产tsc exit0。
- Root Python31 pass /228 subtests、1题明确未运行（旧c16/三seed已由作者一次核对，不重复）；其中实际SM对照39 fits。最初缺PYTHONPATH仅collection错误保留，按现有test-py.ts补engine/src后通过，不称产品bug。
- Core作者首轮9/10方法，唯一失败为n4极点对照：实际statsmodels f_test因RSS0把约束dfn降0返回NaN；生产core未改，仅对照测试改为核真实OLS RSS0/z非零与拒绝，定向1/1通过。旧c16/三个固定seed只首轮各一次，作者实际SM拟合共91。原日志与证据见[核心接力](../../../.cache/s10-arci-core-20261116/HANDOFF.md)，不把NaN补签matched。
- Root观测桥14 pass /42 subtests；独立nullableID/矩阵byte打包/同N同ID改值拒绝见[独审](../../../.cache/s10-arci-review-20261116/REVIEW.md)。原caller身份声明不作认证。
- 独审7次新固定正交core调用、40个直接F成员关系一致，端点最大F差1.15e-14；0个新增SM fit。近二次项/真0/0拒绝；另独立ABA迟到body/error不覆盖当前结果。旧cases/reference/generator未改。

## 两个实际问题的原红→绿

1. Python先float比较但返回原int，曾把逆序大端点写出，浏览器会舍入成单点。Python加有损int拒绝，TS对raw整数token用BigInt精确核对；原writer/跨语言反例独立闭合，不改旧容差。
2. Preview旧body迟到或同次切文件render会把上一份数据挂在新标题下。原3红保留；以url+kind绑定content，body后abort守卫；独立ABA负控及真实文件切换通过。普通JSON、重复字段、截断或有损整数仍展示原文，不把片段当完整AR声明。

## 实际Web与资源

Root实际4次Core→Python独占writer/readback→Web严格parser→Widget，生成有界/两射线/全实数/空集四文件；不是候选包复用或包外资格。实际文件逐个打开正确、键盘Enter展开原始精度，五份原文件不变；bad整数文件typed=false、两个原整数仍完整可见。

Ego62：375px浅/深(prefers-reduced-motion=reduce)已看图，page375、article343/内部341，无页面横溢。所有视图保留“过程声明，执行来源尚未核对”，未把N当实际样本认证。Native仅空研究列表UI启动1进程，0模型/研究turn/command；PID77251 exit0且最终消失，Bun session37454 exit0，SSE/自有监听关闭，Ego62 finish keep[]。UI阶段228既有源pin前后0漂移；观测桥在UI结束后单独CAS/测试，不混称已纳入该Web pin。

## 三类对抗覆盖

- 无界/空/近退化/F极点：完整集合与固定独立F对照；不能用真β包含或强取实根判正确。
- 非有限/伪资格/重复字段/有损整数：声明读写前真拒，writer不覆盖，不授认证；独审原int反例闭合。
- 同N换值/假attrs/迟到文件body：桥拒绝改值/行与伪观察，Preview拒串文件；观测仍须与受管读取匹配。

## 下一步必需

保持原loop/research_spec确认与research_run，扩明确AR-F角色/方法代码ref/参数、可信实际样本桥与私有完成记录、结果kind分派/D3固定重放及score_v2 arci。包外新seed的候选→实际输出→退出→隔离oracle与资格/失效另外接，不能用2SLS主结果或包passed替代。决定引用/忘记/主动导出、真实c16留出对照与完整阶段门禁仍保留。旧保存偶发400尚未定位、不盲改；真实owner/凭据本片未使用。
