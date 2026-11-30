# S11 C1/C2 + S12前置三类独审收口

按 Root MAIN-PINS 的14个生产文件审查；三类各2场景，范围内无新finding，绿色不重跑。C1/普通lane/保护指纹均只用自有合成夹具。

## 实际运行与分界

- C1：`bun --no-env-file test ./.cache/s11-c-review-20261116/c1_independent.test.ts`，**2 pass / 0 fail / 39 assertions，exit0**。C1-initial.log / C1-OBSERVATIONS.json。
- C2+S12：`python3 -E -S -B .cache/s11-c-review-20261116/c2_protection_independent.py`，**4场景通过，exit0**；其中实际 grouped-v2 CLI1次。共2个开发者Python进程（测试1+CLI子进程1），不是4个进程。C2-PROTECTION-initial.log / c2-protection-run-xgu2fycu/。
- 两次运行各自14 pins前后相同，最终currentDrift=[]；见 C1-PINS-before/after、Python run PINS-before/after、FINAL-PINS-VALIDATION.json。没有混版或把作者结果当独审结果。

## 三类实际拒错证据

1. **C1可信来源**：走实际Worker RPC分发与可信handler元数据替身。纯parse失败计1，同码坏源不混；返回emoji区间按2个code points（UTF-16长3）计，原RPC重复去重，不同limit但同实际区间只重复1；邻页/newSHA/HTTP/取消后晚回均不冒重复。trustedStateReads=4/repeated=1，晚回复未写回，私有正文/指纹不出export。真实Adapter fakeFetch的length无usage同时记录outputLimit1/upstreamUnknown1，reportedTokens与消费null；同文件的旧turn缺feature时四新指标均null。
2. **C2普通lane**：实际库/CLI，同model-1且同内容SHA的两个文件仍ordinary2；只有同一Pin重复去重（selected3/records2/duplicates1），生成不同ordinary-model alias。科学分母0，actual/reserved=null，不借context/provider快照/typed reportedTokens。原View、嵌套私有字段、bool计数、已缓存文件的坏Pin四项真实invalid并保普通分母，错误报告不回显私有内容。动态夹具是ordinary-only；混合runner分母隔离本次仅源码调用链复核，没有声称新增混合科学批次。
3. **S12前置指纹**：main常量显式覆盖四个新增相对路径；只把库的ROOT临时指向自有合成目录。score_v2/oracles-v2/score-selftest/tasks逐一改内容均改变总fingerprint且仅相应part变化，恢复字节即恢复原指纹。没有扫描真实仓库ROOT、读取真实holdout或调用check/apply；这不是完整S12验收或候选授权。

本片Native/真实Provider/科学fit/真实owner/key为0；所选代码/评分/schema未执行，未改主树/评分器/governance。Root真实Native5fake/Web联验另记，不并入本片运行数，也不升级科研或完整Goal结论。

沿用skill：verification-before-completion。
