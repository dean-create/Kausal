# S08：独立复算与条件诊断

2026-11-15，实施规格；源码依据`.cache/s08-verification-design-20261115/DESIGN.md`。A/B/C已接：封包/第二库/报告reader、固定快照/两CLI/HTTP与Web页。公开N48 FE已真Native与Web运行；A主树23 Python/25 TS、B主树17 TS/10 CLI、strict/build0。真实OLS完整链/active并发/超时/其他数据与完整Gate仍待。S07缺口保留，不用局部数值通过代替完整S08。

## 目标与支持范围

- 用户选择精确completed v2 run，自愿增加本机固定计算，不调用模型；只读原输入/result/completed/交付，不改变研究设定与原验证状态。
- 第一实施片支持当前受管pyfixest OLS/至多两组FE、直接数值项、无权重。其它方法或缺全值/样本来源的旧结果保持原状，明确不适用/未知；后续扩展须有同口径证据。
- 复用`readCompletedManagedRun`、`read_result_bytes`、`prepare_managed_data_with_preview`、`fingerprint_frame`和实际used_positions/used_mapping；同N不等于同样本，不能从最新CSV/当前字典补原来源。
- 两阶段固定入口：原快照只做数据准备与全preview/proof重核，不fit/save；随后按原实际positions冻结模型/FE/cluster列及行身份，交给当前固定验证器。原PYTHONPATH不能覆盖验证器/oracle。

## A：固定验证器

- `engine/src/killstata_econometrics_engine/verification.py`消费可信source manifest、原严格result bytes与已核样本；不用pickle、自由formula/eval、可调用脚本、用户tol或自述passed。
- 参考实现用锁文件固定Statsmodels OLS，FE用显式dummy张成原效应空间；保原数值项、intercept开关与具名term map，不静默dropna/丢控制项。只比较原目标项，FE nuisance和归一化截距不混入斜率。
- 先exact核run/spec/source、实际行身份/物理与统计N、角色/项/cluster分区，再比较系数。推断先支持明确等价的iid/HC1/CR0口径；原SSC、df或FE修正不等价时展示差值并标not_comparable，不乘系数硬凑一致。
- 固定policy v1：可比数值`abs(a-b)<=1e-10+1e-8*abs(reference)`；身份/计数/配置exact。阈值不能由模型、候选或请求覆盖；非有限/缺metadata/病态矩阵不能matched。
- FE秩诊断核`rank([D,X])-rank(D)`；列归一化后SVD阈值`eps64*max(N,K)*sigma_max`，残差目标空间条件数>1e12为unknown。dummy基准冗余/断开分组不直接误判斜率未识别；非统计检验df/p为null。
- 固定资源policy：K≤512、预计设计矩阵工作集≤128MiB、总300s，超限不换样本或算法，给resource_limit；原结果不受损。
- 可选不变量：固定行重排、FE/cluster标签同一双射、增加非模型列、直接数值OLS X乘固定正数2。逐项核前提；缩放预期beta/SE除2、vcov对应行列缩放、拟合值/N/t/p不变。分类/交互/角色冲突/溢出/退化明确不适用。
- 最多基线+四变体参考拟合；记录变换与样本hash，不要求跨库逐字节一致。对照差异只表不同，不自动断言哪库错误。

## 报告与后续传输

- `killstata_verification/v1`字段固定：verificationId/workspaceId/threadId/runId/resultSHA256/specSHA256、sampleProof、verifier/oracle/code/library身份、items、diagnostics、executionOutcome。
- sampleProof保physicalCount/statisticalNobs/orderedHash/setHash/matrixHash；items保name/scope/applicable/status/expected/observed/error/tolerance/reason。status分matched/different/not_comparable/not_applicable/unknown；执行失败另记，不设scientificallyPassed。
- 诊断保modelId/runId/sampleSetHash、检验名/statistic/df/p/适用条件/失败原因。报告≤2MiB，模型行/原数据/完整分组标签/私有路径不进入公开报告；拒绝截断成通过。
- B服务建议`verifyManagedRun`只收thread/run/expectedResultSHA/checks，复用原固定复制/exec/repro与scope守卫，私有报告追加0600；不得接路径/代码/oracle/tol/SSC。HTTP与公共contract在B切片由Root同步定稿。
- C界面只对后端核准的run显示“独立复算”；用户显式选择增加计算，结果按thread/run/hash防迟到覆盖，逐项显示原值/差值/不可比原因，不把通过说明为识别假设成立。
- **取消范围**：已用实际npm0.166.0证明processId定点terminate与原exec终态/退出，同RPC可用；Worker.runVerificationCommand已接有界流/原RPC守卫，但完整B服务及active研究Native并发仍待。共享物理RAM预算不变；不以interrupt原研究turn、停整个Worker或关闭权限替代取消。

## 验收顺序

1. A先样本锚定/成熟库参考/秩/不变量；沿现布局新增`engine/tests/test_verification.py`，覆盖无截距、共线/全吸收/断开FE、每个不变量的适用与不适用。
2. 用已有public panel/包外oracle，外加不同truth的留出DGP；同N错行/标签换位/漏FE/改cluster须检出，常量参考/任意tol/自带passed不得获得核验通过；原fit/save毒丸应为0。
3. B检输入/hash/源码跨await漂移、超时/取消及进程退出，不发布迟到成功；C测可见归属/未知/坏输入拒绝，最后一条同源实际OLS/FE+Web链。
4. 数值对照、来源门禁、Native权限/退出、Web可见行为、Provider0分别记录；两库一致和不变量成立仍不是研究识别证明。

实现接口：`verification_sample.freeze_verification_sample`先核原全frame/actual rows后产私有packet；`read_verification_sample`须传私有可信expected_sha256。`specDocument`保原规范JSON文本再按bytes核hash/按结构比原spec，避免跨语言数字打印差异；封包不授权限。`verification.verify_sample`只消费该同bytes包和原result，容差/参考policy固定。当前证据索引：[S08 A](../evals/report-evidence/s08-core-20261115/SUMMARY.md)。

## B 固定服务接线

固定旧run输入/代码克隆与当前verifier独立快照，prepare与verify为两个原RPC/repro命令；旧依赖不覆盖当前治理验证器。固定CLI由verification_cli.py实施：inputs/.ks-verifications/<id>保存只读request/source/verifier，repro/verification-<id>保存独占clone与sample/report，codex-home/harness-verifications/<id>最后发布private record；两个PYTHONPATH分开。HTTP为threads/:tid/verification-runs索引及threads/:tid/runs/:runId/verifications创建/读取，body仅expectedResultSHA256/checks，4096B上限。请求只收expectedResultSHA256/checks，原scope/code/oracle/sample锚由私有记录提供，不能让客户端自报。

总deadline300s，HTTP取消与后台deadline只终自身command并等真实终态，不改原研究turn或预算；后台未确认退出时前端仅称取消请求。成功报告最后私有发布，半成品不列成功；同run并发拒绝，不自动重跑。公开FE真实Native/HTTP/Web链已验；原研究对话导航仅夹具元数据，不等同完整对话验收。仍需真实OLS、active并发与超时验收。

当前接线证据：[S08 Web链](../evals/report-evidence/s08-web-chain-20261115/SUMMARY.md)。观察/预览源文档当前各2MiB；sample64MiB/report2MiB，超过当前边界不声明支持。
