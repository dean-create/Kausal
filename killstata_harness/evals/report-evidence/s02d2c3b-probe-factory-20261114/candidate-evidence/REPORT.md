# d2c3b 固定Target到私有Worker：最终v4隔离候选

2026-11-14。仅自有 `.cache/s02d2c3b-probe-factory-r_te67_n/source`，未写真树/PLAN/PROGRESS，待Root独审及精确接入。最终以 `final-targets-v4.json`、`final-candidate-v4.patch`、`FINAL-v4.json` 为准；v1/v2/v3均为保留历史，不用于接入。

## 规格与7个精确目标

依据真实 `docs/capabilities.md` 的d2c3b及Root追加终态/测试组织授权。C3a/C0u/C0v是已接依赖，不改其业务。后端factory不接公共contract/HTTP/controller/档案/四探针，也不创建第二loop。

1. 新 `apps/gateway/src/probe-worker.ts`：只消费已capture available Target。入口固定Upstream/accounting/current原引用、binding/model/version和scope副本；current用原receiver且严格true，model与Upstream.model一致，版本合法。旧目标/预取消/坏目标在资源前拒绝，不读settings/key/token/owner，不创建会计对象。
2. 每run独立原Adapter，resolve返回原Upstream、accounting严格同对象，guard合closed/signal/原current。Worker显式model/version/scope/purpose=probe；ensure后再核current与取消。工厂本身没有thread/startTurn/模型请求，返回仅worker/bindingId/close。
3. close同步封guard、摘listener、先建立共享Promise，再同步标probe terminal，等待Worker初始化终态/退出，最后停Adapter；并发和同步事件重入均同Promise。init中取消先标记，等ensure终态再清理；有限错误，不把退出无法确认报成功。
4. `apps/gateway/src/worker.ts`仅probeClosed粘性位、ensure拒绝与closeProbeAndWait薄方法；已关闭probe不能通过raw ensure/createThread/startTurn重开。普通stop/ensure保持可重启，原RPC/线程循环与权限未变。
5. `probe-target.ts`仅原Captured类型命名导出为CapturedTarget；RuntimeIdentity DEV加实际probe-worker源。
6. RuntimeIdentity fixture同步DEV；原5来源loop拆5个独立20秒case，逐项保原全部断言，按生产单CLI10秒加清理的既定测试预算；新增factory来源独立缺失/改写反例保留。生产CLI/发送/停止预算均未修改。
7. 包内新 `probe-worker-factory.test.ts`；自有 `docs/capabilities.md`追加Root批准的终态及测试粒度SDD。共7个文件见pin。

## 最终fresh验证

| 证据 | 结果 |
| --- | --- |
| `terminal-synchronous-green.log` | 工厂30通过、268断言、0失败；真实Codex0.166 init与127fake，2.11秒 |
| `final-v4-default-related-gate.log` | 默认19文件206通过、1887断言、0失败，53.27秒；含全部RuntimeIdentity，未排除文件、未用CLI覆盖测试timeout |
| `final-v4-gateway-gate.log` | Gateway+h4全19通过、72断言、0失败，2.96秒 |
| `final-v4-strict-types.log` | 最终worker/factory/Target/http与tests strict TypeScript exit0 |
| `v4-mutation-{guard,scope,accounting,terminal}.log` | 4项单点变异均业务断言真红，无导入或超时替代 |

valid真实capture保持provider=zhipu、固定model/URL/协议token字段/extraBody，实际短回合工具池有exec_command、无research_spec/research_deliver；私有目录不登记普通workspace。普通无accounting capture也能初始化。初始化无thread/turn/上游请求；普通配置/凭据重读0。

版本错、init合成异常、init中目标变化/取消和路径冲突均有实际child退出或0spawn、旧Adapter URL拒连；并发close、同步退出事件重入、close/abort终态后raw Worker复用、已退出RPC的同步late ensure、listener摘除及普通Worker继续活/可重启都有直接断言。初始化失败/取消不返回Worker，错误仅有限code/固定message、无cause/URL/key/path。scope保捕获副本，相关C3a双权限档案正负控再次通过。

旧已fetch请求目标变化后仍known14结原账一次；后续请求409/0新增reserve/fetch。reserve await期间失效则本地fetch0、unknown一次、预留80保留；新factory同accounting在reserve前halt。accounting克隆变异实际使reserve从1变2；terminal位删除变异实际使child从1变2。

## 原红与历史错误保留

- `original-red.log`：原树无工厂模块，缺功能原红；`first-green.log`14/156。扩展坏返回fixture在模块顶层构造rejected Promise导致0测试/1error，保于`extended-green.log`；移至guard内构造，生产未因该错误修改。
- `reentrant-close-order-red.log`：同步worker.exited listener重入close，Adapter.stop实际出现child退出状态[false,true]两次。最终先同步建立共享Promise再开始probe终态关闭，只有[true]一次且Promise同ref。
- `current-cancel-red.log`：最终current同步abort却错误返回Worker；最终current之后再核signal，有限取消且child退出/thread0。
- `terminal-probe-spawn-red.log`：close和abort完成后raw ensure均实际spawn第2child；probe终态位修复，ordinary重启保留。
- `terminal-synchronous-red.log`：旧RPC已退出时，close/abort与清理微任务之间late ensure仍spawn2；最终同步Promise建立后立即进入terminal方法，阻止该窗口。不是仅封Adapter。

### 旧RuntimeIdentity计时证据与授权组织修正

两次旧联合`related-gate.log`/`final-related-gate.log`均194/1加1error：原五来源合并loop默认5秒超时，被Bun杀未完CLI后余程available断言失败。初次误把新来源重复加入旧loop已撤；原5项仍可超时。同env旧runtime实际源/原fixture在默认5秒、显式15秒均超时（`old-runtime-*.log`），候选原5项循环显式15秒用13.84秒通过30断言。更早该原循环也曾默认4.78秒通过；未证明更深系统根因。

Root明确批准将五个独立boot拆每source独立case，保每项原全部断言，并按既定CLI10秒+清理采用20秒单例预算；不是改生产timeout或放宽业务断言。拆后v3默认完整204/1875通过；最后同步terminal顺序新红修复后，v4默认完整206/1887通过。此前排除Runtime的175/1724仅保历史，不用它声称完整验收。旧5秒/15秒失败、计时及原loop均在证据/隔离旧副本保留。

## 三类对抗性失败方式

1. 目标/取消在异步或同步边界变化：固定原ref/receiver、严格true坏返回与抛secret、init barrier、最终current内abort；资源前0创建，init后清理完再拒。guard移除变异实际第二请求200而非409。
2. 会计归属或停排失效：this/meta/accounting严格同ref、known14旧账、unknown80预留、同对象跨factory在reserve前halt；克隆变异额外reserve被抓住。
3. 关闭重入、取消后重开或路径泄漏：已有run字节保留、仅Adapter窗口关闭、init/active取消实际child退出/URL拒连、同步重入同Promise、close/abort完成及RPC已退出的立即late ensure均0新增spawn。terminal移除变异spawn2，ordinary停后重启仍通过。关闭异常只返回cleanup_unconfirmed。

## 冻结、权限与交接

`FINAL-v4.json`：125真实相关源、2018候选源/公开资产、17关键依赖（runtime/解释器/原生binary/lock等）前后0漂移。依赖只链接，原链接见`dependencies.json`；前后依赖文件`dependencies-before-final-gate.json`/`dependencies-after-v4-final-gate.json`。最终patch SHA `55b5351ef456d1f8954c445321008146c6f3dcc1f65aca5678d4cbaaae28006f`。

所有日志旁有完整argv/cwd/env/退出码/耗时的`*-command.json`。空环境字典等价env-i，HOME/TMP自有，KILLSTATA_PYTHON及KILLSTATA_RUNTIME_DIR绝对指向已有运行时。只127fake、合成凭据和合成null-limit owner；真实Provider/key/token.md/real owner/私有Excel均0。未安装/commit/push/写真树，未外推其他平台，不把进程停止或unknown解释为远端停止计费。

Root后续独审最终v4七目标及四mutation，再精确应用并回写真实SDD/PLAN/PROGRESS。controller/四探针评分/能力档案/HTTP/Web及真实Provider验收仍后步，本片不是完整自检。

执行subagent：probe_factory_impl；只读建议subagent：factory_test_advice。Skills：test-driven-development、verification-before-completion、systematic-debugging、requesting-code-review。
