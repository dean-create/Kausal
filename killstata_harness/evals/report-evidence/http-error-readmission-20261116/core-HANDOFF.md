# HTTP401/402 精确单批准入核心候选

仅本 cache 新 budget.ts 与新 test；主树/旧测试/adapter/真实 owner/key 未写，产品 CAS 见 FINAL-PINS.json。

- 新 export `HttpErrorReadmissionAuthorization` 沿旧五字段 shape；新 `authorizeHttpErrorReadmission(raw):void` 追加 `http_error_readmit`，新可选 snapshot.httpErrorReadmissions 仅非空输出。
- 复用原完整 unknown/ownerSeq/九字段 batch/硬停/预留守卫，新增严格401/402策略及 authRef=approvalRef；原402 API 仍只准402，错误/旧行/旧快照保留。
- 两种 readmit 的 apply 同写 active 槽，交叉引用/未注册批次也不能复用；新增 unknown、pending/hard halt/坏写仍停，不清旧 reason/null/预留。
- 新事件闭字段、expectedSeq=row.seq-1、授权 UTF8<=60000B，重放重新校验；原 writer/append/fsync/seq/version 与 reserve/settle 不变。

实际验证（均只用本 cache synthetic owner）：
- 原 `logs/red.log` 是加载覆盖层失败，不当行为红；两份 loading-diagnostic 保存定位：Bun文件导入未触发 onResolve，onLoad 可用。
- `logs/behavior-red.log` 真红1项：新方法 undefined；实现后新 suite 首次10pass/167断言。
- 三旧文件 readmission/http402/uncapped 单次35pass/326断言，未修改旧测试；only onLoad 内存映射共享 usage import与 fixture 根到本 cache。
- 定向 strict 两根0诊断；原模块/候选同合成操作的旧 ledger 原raw2616B完全相同，四阶段 JSON snapshot 逐字节相同。
- baseline 中6份程序/旧测试/usage SHA保持；Root后来SPEC追加Factory第4参数，已全文重读并另pin当前版本，Core wire不受影响。新 Provider/Native/引擎/真实 owner读写/key读取均0。未跑全套、未调用真实 readmit。

三类对抗证据：
1. 401伪成402/漏项/重复/改历史身份、seq、null、预留或闭字段→INVALID_INPUT且账字节不改；混合集合调用旧402 API确拒。
2. batch九字段越界/旧引用或未登记批次借另一种API复用→拒；all402 的 old→new→old 交替冷重放只有最后批次可用，旧 continuation 不复活。
3. 新401/402/timeout/missing usage→停排；准入pending/hard halt/真实fixture FD坏写拒，pending冷恢复仅保留原 recovered_pending/null；新事件篡改/断尾冷开拒且不剪账。

Root后续：独审与 Factory/operator 组合、CAS、冻结新官方批次与精确用户准入；本核心不证明 Provider 可用或授权真实调用。
使用 skill：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review；本片未新增 subagent、未用 MCP。
