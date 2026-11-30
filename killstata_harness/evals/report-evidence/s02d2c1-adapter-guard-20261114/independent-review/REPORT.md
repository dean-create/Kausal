# S02d2c1 Adapter 请求前目标 guard：隔离候选

状态：仅在自有.cache完成候选，待独审及Root精确应用。产品改动只有packages/model-adapter/src/server.ts和新增包内request-guard.test.ts；原accounting/usage/stream/Gateway/Worker/预算文件不改。未调用CLI、真实Provider或真实凭据，未commit/push/发布。

## 已核调用链与最小接线

以下行号对应本次baseline固定的真实源；后续Root应用后server行号会移动。

- Gateway `http.ts:86` 把experiment.accounting原对象交给Adapter；`:100-104`解析Upstream，`:105-106`向WorkspaceWorker只传url/token及可选modelId/deniedRoots。
- Worker `worker.ts:93`的入参没有accounting/Target；`:134-139`准备独立home、传Adapter token并初始化RPC。本片无需改它，也不把guard变成SDK版本验证。
- Adapter `server.ts:34-55`固定本请求Upstream/转换后的body/meta；`:56` await reserve，`:57` await observe.started，`:70`才真实fetch。两次await之间及之后都可能观察目标变化，所以采用同一个可选同步requestGuard，两处分别紧邻reserve和fetch前。
- `server.ts:59-64`原terminal闭包已抓住同一policy/meta且finalization只执行一次；`stream.ts:119-121`先await terminal再发completed。旧fetch发出后没有新增guard，不重解析目标、不换账。
- `accounting.ts:8-13`只有completed/incomplete/unknown，没有未发送退款类型；`budget.ts:119,146-148`明确unknown保预留/停排，`:209-224`的settle只要求live而不要求ready，因此其他旧在途仍可known结账。`experiment.ts:143`在unknown已持久后会主动抛UNKNOWN_USAGE，本片沿原有限预算阻断响应，不解释错误原文。

## 候选行为

- 缺省guard保原路径；提供时必须同步严格===true。false/undefined/非bool/抛错均拒绝，返回固定409 probe_target_changed。
- 首处拒绝不reserve、不observe、不fetch，不改预算。第二处拒绝先去掉本请求abort listener，再用原terminal/meta/policy调用一次unknown、reason=target_changed_before_fetch，且不fetch。settle失败一律沿原固定409 experiment_budget_blocked，不透原error；普通settle成功则probe_target_changed。
- 已reserve但本地fetch=0不会被写成Provider零usage或completed：真实BudgetOwner记录unknown、usage:null，80预留保留，knownSpent仍0且停排。这是预留，不等于实际消费；没有自动退款或新状态机。
- 原accounting不包装、不clone，WeakSet仍按同一对象阻止新Adapter继续；已进入真实fetch的旧请求继续以原policy/meta终结，后续请求在首处拒绝。
- 已reject的错误async guard仍立即拒绝：仅用原生Promise.prototype.then.call挂无内容失败handler，不await，也不调用任意thenable.then。非Promise then getter执行0。未为恶意Promise子类/跨realm/Proxy扩框架。

## 实际验证

所有测试均env -i、自有HOME、明确Bun/Node PATH；使用真实本机假上游HTTP及自有合成BudgetOwner。未运行codex-usage-identity/真实入口或CLI。

- baseline-tests.log：旧Adapter/stream/cache/usage/accounting及BudgetOwner，64 pass / 0 fail / 293断言，6文件，12.34秒。
- red-clean.log：缺hook原实现，1兼容正例通过、8项业务失败，19断言。首red.log因在途反例过早断言导致测试自身未释放barrier；修测试释放/完成顺序后保留同样业务断言，原日志未覆盖。
- red-rejected-promise.log：错误async guard实际触发Bun未处理secret rejection；该日志保留。修复后green-promise.log及最终日志实际扫描无合成secret或Unhandled输出，见finite-error-scan.json。
- related-final.log：75 pass / 0 fail / 525断言，7文件，12.42秒。其中新guard永久测试11项；新旧测试断言未删减。
- types-final.log：strict TypeScript exit0，覆盖本片源码、相关测试和BudgetOwner。
- mutations-result.json：4个单点变异均exit1，且失败于对应业务断言：撤前guard导致reserve=1而应0；撤后guard使两个await后仍fetch；撤WeakSet检查使新Adapter多调用原reserve；clone policy虽序列化相同却严格引用不同。
- baseline-check.json：18真实基线0漂移，17未改副本0漂移，新目标无冲突；candidate-pin.json固定2目标，source-pin.json固定19源。git apply --check只校验exit0，未应用真实树。

## 三类对抗性验收

1. 请求前失效/错误guard偷偷准入：false、undefined、数值/string/object、Promise、同步throw、已reject async及thenable getter均实际拒绝，0reserve/started/fetch；固定true顺序和wire同时验证。
2. reserve或observer await窗口失效产生额外fetch/悬挂账：各用可控Promise barrier真停在对应await；失效后0fetch、1reserve、原meta/ref settle一次unknown、observer finish一次，真实账status=unknown且保80预留/停排；settle持久后抛仍有限预算阻断。
3. 旧在途被新目标或新账接管：假上游已收到请求后才改变目标并释放响应；旧合法usage仍记14且无多次guard/settle，下一请求0新reserve/fetch；同accounting跨Adapter halt由严格调用计数验证，不能仅依赖owner最终又拒绝掩盖WeakSet回归。

## 交接

候选目录：killstata_harness/.cache/s02d2c1-adapter-guard-20261114。

- candidate-pin.json SHA256：ca79cd2a803e446e64ad96add8b7edc93192e7142322b43ce7579f8d9e9bea44
- candidate.patch SHA256：99339f73f8274fcf288d665d58dbbfa96358c838f80c16967bbca03ee9888289

Root独审后先核18基线与2候选pin再精确应用。此hook尚未与ProbeTarget、Gateway或Worker接线，不代表Web已启动自检、SDK版本已交叉核或真实批次已批准；后续由Root确切SDD分片推进。

使用skill：test-driven-development、verification-before-completion。未调用MCP或下级subagent。
