# 精确 HTTP 错误快照＋单新批准入：Root实施规格（真实操作待精确确认）

1. 本片只读源码/冻结历史；Provider、Native、引擎、测试、live owner/key 访问及真实准入均 0。Root 定协议后另行实施/独审，新官方批次冻结后一次精确请用户准入；用户已确认官方 DeepSeek，不重问切换。
2. 历史锚点来自 READY/FROZEN-OWNER-REFERENCE：同 owner=harness-local-web-2026-11-13、limit=null、seq39、14请求、known34520、pending0，5unknown=4×http_402+1×http_401；全部预留5020480不是消耗。未声称核过 live 状态。
3. 现 budget.ts:171–188 只准全部 reason=http_402；factory 仅 verify/prepare/budgetSnapshot/openRun，run CLI 无 readmit 参数。旧 operator 用冻结模块先 verify，再同一个 writer 内 authorizeHttp402Readmission→registerBatch；不在 writer 内重开 factory.prepare。

4. 新增类型 HttpErrorReadmissionAuthorization；闭五字段沿旧形状 {authorizationRef,ownerId,expectedSeq,unknownRequests,batch}。仅新增 BudgetOwner.authorizeHttpErrorReadmission(raw)，不把旧 Http402 类型/API 改名或放宽为 401。
5. unknownRequests 为完整扁平数组，1..32且 requestId 不重；每项严格闭十二字段 requestId,batchId,experimentId,role,model,endpointId,inputBytes,maxOutputTokens,reservationTokens,seq,status,settlement。
6. settlement 严格闭 {outcome,usage,reason,seq}，outcome/status 都必须 unknown，usage 必须原 null，reason 只精确 http_401/http_402；两个 seq 分别保原 reserve/settle 序号。
7. 对当前全部 unknown 按 requestId 配对，逐字段原类型/原值 exact；不允许遗漏/多出/重复/嵌套 reservation/额外字段/改 reason/null/预留/历史身份。数组及对象键序不影响输入匹配，事件保存当前账本规范顺序。
8. ownerId=固定 owner，expectedSeq=锁内当前 seq 且安全非负整数；授权引用非空/有界，跨旧 continuation、两种 readmission 的所有历史引用必须全新。不得自动更新 expectedSeq 或扩充快照。
9. batch 严格闭九字段 batchId,manifestSha256,approvalRef,model,endpointId,maxRequests,maxInputBytes,maxOutputTokens,reservationTokens，沿原 normalizeGrant 数值/id/SHA 规则，输出上限<=预留。
10. 新 batchId 必须未在 grants、旧 continuation、两种 readmission 历史中出现；不能重试旧 batch、重置请求数或借旧授权。authorizationRef=本次批准 approvalRef，batch 九值等于 factory 从实际 manifest/approval 派生的 grant。
11. 仅 blocked 恰为 {unknown_usage}、无 hardHalts、无 poisoned、无未结算 request 时允许。其它 unknown reason、missing usage、recovered_pending、显式同名 halt、额度/结算冲突均不能豁免；有限额度模式仍沿原余额守卫。

12. 新 ledger kind=http_error_readmit；行闭字段为既有 schema/version/seq/at/kind 加上述五字段；schema、version1/2与原 append/writeAll/fsync/唯一 writer 不变。authorization JSON<=60000，整行仍受65536限制。
13. 新事件 expectedSeq 必须=row.seq-1，并在 apply 当时重跑完整 normalizer；replay 按真实历史 unknown/grants/halts 核 owner、快照、引用、全新 batch 与九字段，再启用本次单批。无效行/断尾不截断、不改账。
14. 旧 http402_continue/http402_readmit 行、两个旧 API/校验/字段/错误与旧快照投影字节兼容；旧 http402_readmit 即使经新代码 replay 也仍只准402，不能把401偷偷改成402。
15. 两种 readmission 各保原历史（新增可选 snapshot.httpErrorReadmissions，仅实际存在时输出）；内部共用“按 apply 顺序最后一个 readmission”的活动槽，不能分别 .at(-1) 后总优先旧402。
16. 活动槽同时驱动 blockingReasons/continuationGrantReady/assertBatchReady：仅当前完整 unknown 集合与本授权规范快照 exact 时免 unknown_usage，且仅本单批九字段 exact 可 register/reserve；hardHalts 永不屏蔽。
17. 只要存在任一种 readmission，旧一次 continuation 不得再追加/复活；跨两类授权检查 ref/batch 不重复。已登记旧 grant 也不能绕过当前活动槽。
18. 本批新增任一 unknown（包括401/402）立即使集合不等、后续 reserve/register/openRun 全停；不能自动 readmit/fallback/改引用重试。运行收尾 pending 仍停；进行中 request 的原 reserve/settle 语义不扩展。
19. 原 requests/settlement/reason/null/knownSpent/outstandingReservation/原始 ledger 前缀一字不改；成功准入仅追加事件及新 grant，原5笔预留始终保留，snapshot 阻塞豁免不表示旧 usage 已知。

20. factory 最小新增 readmitHttpError(manifestPath,approvalPath,authorizationPath,reviewedManifestSHA256)：先原 inspect/来源/期效/全部题目校验，再严格读固定 control/approvals/ 内普通无链接的 <=60000B authorization；不接调用者 owner/limit/grant 路径。
21. 在开 owner 前核 auth.batch 九字段=派生 grant、authRef=approvalRef；随后原 openOwner，锁内 authorizeHttpErrorReadmission→registerBatch，同 writer finally close，返回真实 snapshot；不读 key/启动 Gateway/创建 run claim/reserve。
22. 若 open 恢复 pending，原 recovered_pending/null 结算机制保留，快照准入必拒并停；不得为“拒绝应零写”而绕过原恢复。授权事件成功而 grant 写失败也保留部分事实并停，不删行、自动再授权或换 owner。
23. 新 operator CLI 建议 evals/runner/http-error-readmit.ts --readmit-approved --target deepseek --manifest M --approval A --authorization R --reviewed-sha256 S；只允许这些参数，S精确绑定 M原字节，拒未知/重复/owner/limit/reason/自动 seq 参数。
24. CLI 只调用固定 createPlanExperimentFactory("deepseek").readmitHttpError；使用冻结入口和 --no-env-file，不读 key/env 路由，不触 Provider。旧 run-one/run-all 参数不变，仍先 verify/已注册 grant/当前授权后才 key/start。
25. CSV 若 fresh 核仍 seq39，例为新事件40→grant41；这只是预期，不是授权。Excel 须 CSV 严格四区成功、无新增unknown/pending/cleanup不明后 fresh seq/快照再独立单批准入，不预签第二批或复制旧 seq。

26. 后续最小正控：合成4×402+1×401→新事件+单 grant→known settle→冷重放，完整旧前缀/五项unknown/null/全部预留不变；原402 suites/API/replay/无新增快照字段保持。此处未运行。
27. 必需反例A（篡改快照/旧兼容）：第五401改402、删/多一项、usage=0、改 reserve/settle seq、旧402事件塞401；每项调用/重放真拒，保原账，证明不偷偷重分类。
28. 必需反例B（越权scope/序列）：owner/expectedSeq/authorizationRef/任一九字段错、复用旧batch/引用、改source/approval、旧grant试 reserve；在 key/start 前拒；旧402→新混合→再新402 的顺序仅最后一个活动，旧授权不复活。
29. 必需反例C（停排/重放）：新增401/402/timeout unknown、准入时pending、hard halt/写失败分别拒后续；篡改新事件或断尾冷开拒且原bytes保留，不自动发第二请求/重试。测试只能用新 synthetic owner与替身，无真实 Provider/Native/引擎。

30. 实施面建议仅 budget.ts、experiment.ts、新 operator CLI及对应预算/factory/CLI定向 tests；不动 adapter原因分类、旧cases/oracle/score、真实账。BASELINE-PINS.json绑定本次实际读到的源码与冻结历史，后续CAS须重核。

Root补充：factory在openOwner拿到writer后、authorize前再次inspect并逐字节重读authorization，与第一次source/manifest/approval/auth一致才追加；两次scope之间任何改动拒。authorize与grant之间若后续复核失败，仅保已追加事件并停止，不删除/回滚账。CLI parse/main可导出供有限纯测试，import模块绝不触真实owner；命令只在import.meta.main执行。历史old402→newhttp_error→old402的顺序正控可用全部402集合验证；实际混合401集合仍必须拒old402API。

Ownership：Core agent仅自己cache candidate evals/runner/budget.ts及新test；Factory agent仅自己cache candidate experiment.ts、新http-error-readmit.ts及新tests；Root持本SPEC/实际只读owner核账/冻结清单/独审CAS，未获精确确认不写真实owner或读key/发Provider。独审用新synthetic owner和本机假上游，0研究fit/Native。

Factory新增API的reviewedManifestSHA256第四参数必填（新API没有三参历史消费者）；CLI必须传--reviewed-sha256原S。首次inspect、writer内两次inspect均严格等于S，防CLI前验M后M/A/R整套换scope的窗口；不能只main前后比SHA而中途授权。
