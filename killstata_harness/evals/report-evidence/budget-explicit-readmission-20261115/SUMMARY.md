# 显式人工新批次准入：代码已接，真实授权未应用

2026-11-15。原一次HTTP402续排只绑定旧三家，不应被借给新的官方DeepSeek批次。新增可信本地operator API `authorizeHttp402Readmission`，默认未知停排与原一次续排不变；代码/离线验证不等于用户已批准真实调用。

- 新append-only事件精确绑定owner、当前seq、全部旧unknown reservation/settlement快照、唯一人工ref和单一新grant（含manifest/model/endpoint/上限）。只最新精确batch有效；任何新unknown/402、pending、hardhalt/坏账继续停止。旧unknown/全部预留/known/limit或null均不重置，不向模型或Web工具开放此API。
- Root按SHA CAS三目标：budget.ts当前5eecf1a5…273b51，旧885662aa…e2d27原件保留；新增两测试。主树6文件62pass/485断言，limited strict0；独审另10pass/57，三类scope/unknown/有限余额mutant分别被4/5/1失败抓住。所有真实owner/凭据/Provider推理动作0。
- 三种失败方式：借旧ref/篡改grant扩大scope→拒且不追加；新unknown/hardhalt/pending借人工通道绕过→停；finite owner释放旧预留/超余额→LIMIT_EXCEEDED，原header/旧行不变。既有factory仍在key前检查manifest/source/approval，没有因新API削弱检查。
- 当前真实旧账raw只读核对10477B/seq25/known18318/四unknown/4016384预留不变。Snapshot-02官方deepseek-flash三题各1次，通常4次/硬6，每次输出4096，manifest SHA617124a726aa8b52367b4136436a3a033e197691aa7cb69ee9f7481801185772，scopeRef=user-official-deepseek-synth3-20261115-snapshot02。239冻结文件/30host依赖复核，旧Snapshot保留。
- 用户确认问题仅新增这份精确批次的旧unknown后有限准入（a.md原例外仅旧Qwen/Kimi/MiniMax）；不是重问无总额度，也不涵盖候选应用。已用异步问题呈具体清单，未收到答复前不生成真实approval/不open或追加真实账/不读取推理key/不发推理。

原件：`.cache/budget-explicit-readmission-20261115/{SPEC.md,SUMMARY.md,CANDIDATE-PINS.json,budget.patch,RED.log,GATE.log,main-gate.log,TYPECHECK.log,MUTANTS.json,MAIN-SOURCE-CAS.json,ROOT-APPLIED.json}`；独审`.cache/budget-explicit-readmission-review-20261115/REVIEW.md`。准备包`.cache/deepseek-official-ready-20261115/{REVIEW-02.md,OPERATOR-SEQUENCE-02.md,FINAL-CHECK-02.json,operator-02/}`。批准模板approvedAt=null当前无效，不能直接执行；48小时过期或任何源码/原账变化须重核，不自动修改expectedSeq或授权。
