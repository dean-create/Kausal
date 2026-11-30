# d2c3b 固定Target→私有Worker隔离候选

2026-11-14。仅自有 `.cache/s02d2c3b-probe-factory-r_te67_n/source`；未写真树/PLAN/PROGRESS，未commit/push/安装，待Root独审与精确应用。依据真实树 `docs/capabilities.md` 最末d2c3b规格；C3a/C0u/C0v作为当前依赖，不修改其业务。

## 精确范围

最终目标仅5文件；以 `final-targets-v2.json` 和 `FINAL.json` 为准，旧无v2 pin对应自审修复前历史，不用于接入。

- 新 `apps/gateway/src/probe-worker.ts`：`startProbeWorker(target,{runId?,signal?})`，仅可用捕获目标；有限 `ProbeWorkerError`。入口固定Upstream/accounting/current函数原引用、binding/model/version和scope副本，按原receiver执行current且只接受严格true。模型必须等于固定Upstream.model，版本须合法。资源前拒旧目标/预取消/坏目标；不读settings/key/token/owner或创建会计对象。
- 每run独立现有Adapter，resolve返回原Upstream，accounting严格同对象，guard由closed/signal/原current合成。私有Worker显式model/version/scope与purpose=probe。ensure后重核current和取消；工厂不建thread/turn或发模型。
- close同步封guard和摘除signal listener，共享已建立Promise，再停止Worker并确认退出，最后停Adapter；包括同步退出事件重入。init中取消仅先标记，等ensure终态后清理；任何失败均有限错误，关闭无法确认不能报成功。
- `probe-target.ts`只将原Captured类型命名导出为CapturedTarget并更新类型引用，转译无新业务。
- RuntimeIdentity DEV和对应fixture固定列表加入实际probe-worker；新增独立缺源/改源反例，旧批量反例循环已恢复原样。
- 新包内 `probe-worker-factory.test.ts`。公共contract/HTTP/controller/四探针、底层Worker/Adapter/home/path生产实现均未改。

## 最新验证与边界

| 证据 | 实际结果 |
| --- | --- |
| `final-factory-green.log` | 25通过、232断言、0失败，真实锁定Codex0.166 init与127fake |
| `final-related-excluding-runtime-gate.log` | 18文件175通过、1724断言、0失败，23.60秒；明确排除整个RuntimeIdentity文件，不能当完整19文件门禁 |
| `gateway-gate.log` | Gateway+h4全2文件19通过、72断言、0失败，5.97秒；发生在工厂两项自审修复前，Gateway代码和其调用路径不变 |
| `final-v2-strict-types.log` | 最终5目标及worker/http依赖strict TypeScript exit0 |
| `final-runtime-factory-source.log` | 最终新增DEV来源缺失/改写反例1通过、4断言，1.30秒 |
| `final-mutation-{guard,scope,accounting}.log` | 最终候选三单点变异各业务断言真红，不是导入/超时失败 |

入口无资源反例观察Adapter调用数0、RPC数0、私有目录不存在、普通凭据函数0调用。成功init无thread/turn/fake模型请求；返回仅worker/bindingId/close。真实capture保provider=zhipu、Fixed-Factory-Model、原URL/协议token字段/extraBody，实际短回合工具池有exec_command、无research_spec/research_deliver；私有路径不登记普通workspace。普通用户capture无accounting也能init。

初始化错版本/合成init异常/target变化/取消和路径冲突均核实际child退出或0spawn、Adapter旧URL拒连；并发close、active signal取消、普通Worker不被杀、监听器移除、重复close不spawn均有断言。scope参数同原捕获副本，C3a已有双权限档案实际正负控由相关原测试再次通过。

旧已fetch请求在目标变化后仍known=14结原账一次；后续新请求409且0新增reserve/fetch。reserve await期间失效则本地fetch=0、unknown一次、预留80保留；新factory同原accounting在reserve前halt。克隆accounting变异实际导致reserve计数从1变2，确认同ref停排不是只看snapshot字面值。

### 尚未通过的默认门禁（保留，不改timeout）

`related-gate.log` 和 `final-related-gate.log` 两次19文件联合均194通过/1失败/1错误。唯一失败是既有 `固定Target实际新增四源缺失或捕获后改写都使运行身份失效` 的5秒默认测试deadline；Bun杀其未完CLI后，该测试余程又出现available断言失败。第一次错误更新fixture时误把probe-worker额外加入旧循环，已撤回该重复扩展。纠正后仍可超时，因此不能把初次原因当成全部根因或宣称完整门禁通过。

同env隔离复制真实旧runtime源和原fixture，`old-runtime-default.log` 也在5秒超时；`old-runtime-deadline-diagnostic.log` 显式15秒仍超时。候选同一原5项循环 `candidate-runtime-deadline-diagnostic.log` 显式15秒用13.84秒通过30断言；更早纠正后该原循环曾默认4.78秒通过，另新来源1.06秒通过。当前证据说明原CLI循环有运行耗时边界，未确认更深系统原因；不把显式deadline诊断升级为默认门禁验收。旧测试deadline、断言、生产CLI10秒/清理规则均未改。对照后 `ps` 按本切片路径核无残留运行进程。

## 原红、错误与最小修复

- `original-red.log`：原树没有probe-worker模块，新测试不能加载，保留缺功能原红；首实现 `first-green.log` 为14/156。
- 扩展坏返回夹具错误在模块顶层创建了rejected Promise，`extended-green.log` 保留0测试/1error；改为guard回调内创建，生产未改。
- 自审真实红 `reentrant-close-order-red.log`：Worker同步exited事件重入close，Adapter停两次，实际child退出状态为[false,true]。仅将清理函数体延到已赋共享Promise后的微任务，绿为一次[true]且同Promise。
- 自审真实红 `current-cancel-red.log`：最终current函数内部同步abort却错误返回worker。仅将最后signal检查放在current调用之后；最终该取消真拒、child退出、thread/模型0。

## 三类对抗性检查

1. 目标或取消在异步/同步边界变化：原ref快照、receiver、严格true/坏返回/抛secret、init barrier、最终current内abort；旧目标与预取消0资源，init后取消清完再拒，guard变异导致第二次真实fake请求200而非409。
2. 会计归属或停排丢失：原对象this/meta同ref、known14旧账、unknown80保预留、同ref新factory在reserve前halt；accounting克隆变异抓到实际额外reserve。
3. 清理重入或路径资源泄漏：已有run字节保留、仅Adapter窗口、init取消实际child退出/旧URL拒连、普通Worker继续活、共享close Promise和同步事件重入、关闭异常有限cleanup_unconfirmed；重入原红明确显示退出前就停Adapter，最终修后只退出后停一次。

输入/错误路径与原文风险：坏model、坏run、isCurrent非bool/Promise/抛错真拒；错误只有固定message/有限code、无cause和URL/key/path；raw错误注入仅合成。对外接口未改；无字符串拼接系统规则、无新增权限或领域工具。

## 冻结与复跑入口

`baseline.json`含124真实相关源，最终0漂移；`candidate-final-before-gates-v2.json`含2017候选源/公开资产，最终0漂移。`dependencies-before-final-gate.json`/`dependencies-after-final-gate.json`含17关键依赖及原生binary/解释器/lock SHA和实际路径，0漂移；`dependencies.json`保所有依赖链接。`FINAL.json`含最终5SHA和补丁SHA `c61e6fcece685b9a450b3005a8eaa0ba31baa77def42f61495607e76ae98d851`。

所有日志旁有 `*-command.json`，包含完整argv/cwd/env/退出码/耗时。运行以空环境字典构造（env-i等价），HOME/TMP自有，KILLSTATA_PYTHON与KILLSTATA_RUNTIME_DIR均绝对指向已有运行时，依赖仅链接。只本机fake、合成凭据与合成null-limit owner；真实Provider/key/token.md/real owner/私有Excel均0，未外推Linux/其他平台。进程清理与unknown不是远端停止计费证明。

Raw Worker保持原可重启语义；工厂close自身不重开，后续可信controller不得继续用已close的raw worker。四探针评分/档案/controller/HTTP/Web及真实Provider验收留后步；本候选不称完整自检。

执行subagent：probe_factory_impl。只读建议subagent：factory_test_advice。使用skills：test-driven-development、verification-before-completion、systematic-debugging、requesting-code-review。未调用外部MCP。Root后续须用无历史审查上下文复核最终v2 pin、默认RuntimeIdentity门禁缺口，再精确接5目标及回写文档。
