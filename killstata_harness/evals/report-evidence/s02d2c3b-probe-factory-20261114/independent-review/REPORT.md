# d2c3b v4 独立审查

2026-11-14；仅自有 `.cache/s02d2c3b-independent-review-owqvf8ti`。结论：未发现具有明确实害、值得阻断的缺陷；生产六目标可由 Root 精确接入，文档第七目标只合并末尾补充段落。未修改真实树、公共 contract/HTTP/controller，也未接四探针或真实 Provider。

## Pin 与范围

- 唯一候选为作者 `s02d2c3b-probe-factory-r_te67_n/source` v4；patch SHA `55b5351ef456d1f8954c445321008146c6f3dcc1f65aca5678d4cbaaae28006f`，七目标全部匹配。
- probe-worker SHA `1526b0265edd916127378193627ff2c7d4050976a21d92f9ba47ed87aae31207`；worker SHA `8c5273ffb511941cfbe63c6a25ac983d74735b38ee82857cd21917e2fcacd7fc`。
- 2018 候选固定来源/公开资产及隔离副本、17 依赖，门禁前后哈希 0 漂移。审查新增独立测试另计，不混入作者 2018 集合。
- 原真实 scope 为 baseline.json 的124源加 baseline-new-scope.json 的1文档，共125。相对旧原基线，真实 `evals/runner/experiment.ts` 已由 Root 独占修改；不谎称原125全0漂移。自本审查 pin 后125 scope 0再漂移。Root新增 `experiment-source-closure.test.ts` 不在旧scope及本候选内，未以本门禁验收它。
- 当前真实 docs 与候选的差异仅为末尾 Root 终态/测试组织两段补充；详 `evidence/diff-docs_capabilities.md.patch`，Root保留文档独占。

## 源码与调用链

已读根 AGENTS/PLAN/PROGRESS、Harness AGENTS、真实 capability C3b/终态补充及 Adapter→Target→factory→Worker→SDK RPC/Home/私有路径→RuntimeIdentity。

工厂只消费 available capture，入口固定 Upstream/accounting/isCurrent 原引用、有限 metadata 和 scope 副本。Adapter resolve 固定原 Upstream，accounting 直接传同对象，guard 合并 closed/signal/current 严格true；Worker显式 model/version/scope/probe，ensure后再核目标和取消。工厂没有thread/turn/model loop、配置/key/owner读取或会计创建。

close同步封guard并摘abort listener，先发布共享Promise，再同步进入probe终态；沿已有初始化终态和stopAndWait等实际child退出，最后停Adapter。close/abort后raw Worker拒新ensure/createThread/startTurn；普通stop/ensure保持重启。有限错误不带cause/URL/key/path，退出不能确认时返回cleanup_unconfirmed。

`evidence/ast.json`四项均true：剔除唯一probe终态新增后Worker原AST相同；Target类型命名导出前后转译JS相同；RuntimeIdentity仅DEV多probe-worker；旧五来源loop改独立test后全部expect表达式逐项相同。生产CLI 10s/发送/停止预算未改。

## Fresh 验证

| 命令证据 | 实际结果 |
| --- | --- |
| related-command.json / related.log | 默认19文件206通过，1887断言，0失败，52.00秒；包含全部RuntimeIdentity |
| gateway-command.json / gateway.log | Gateway+h4 19通过，72断言，0失败，3.43秒 |
| strict-command.json / strict.log | strict TypeScript exit0，1.57秒 |
| independent-command.json / independent.log | 独立3例45断言，0失败；实际Codex child/127fake |

每条记录完整argv/cwd/env-i等价环境和退出码；HOME/TMP自有，显式已有managed Python/runtime，无Provider/token/real owner/私有Excel/安装。

## 三类对抗性验证

1. **目标或固定引用在异步边界变化。** 独立init barrier期间改外层Upstream/accounting/isCurrent/deniedRoots和原scope数组；返回仍使用原Upstream/accounting/receiver及scope副本。入口坏current、预取消、版本错及有限错误由完整门禁验证，错误输入确实被拒，初始化无thread/model请求。
2. **旧在途请求与新预留混账或退款。** 独立同时持有第一个已fetch请求与第二个reserve await；失效后第二个0新增fetch、unknown80保留；第一个随后known14结原meta一次，owner为known14/outstanding80/blockedtrue。重建factory仍同accounting并在reserve前halt，没有第三次reserve/fetch。
3. **关闭重入、init取消或终态后重开。** 独立同步退出事件重入close返回同Promise，立即late ensure有限拒绝，实际child已退出后才Adapter.stop，listener摘除；init取消时不提前宣称child退出，ensure终态后确认退出再拒。完整门禁另保close/abort在RPC已退出窗口的0新spawn与ordinary重启正控。

已逐个核作者四项单点变异实际源码diff及红日志，未重跑已关闭变异：guard去current→新请求200而非409；scope清空→实际deniedRoots丢失；accounting克隆→reserve从1变2；删probe终态位→真实child从1变2。均是对应业务断言红，无导入或timeout替代；精确diff存 `author-mutation-diffs.json`。

旧RuntimeIdentity默认5s及显式15s超时日志与原loop、候选13.84s/30断言诊断已读，属于保留历史；当前授权按五个独立boot每case20s，生产CLI10s及全部原断言不变，不能将测试组织修正称生产bug修复。未排除旧用例。

## 缺口与交接

这里只证明本机离线工程接线。controller/四探针评分/成功结算通知/能力档案/HTTP/Web和真实Provider仍未验证；不外推科学识别或远端停止计费。Root实际应用后的门禁与source-closure修正需单独保留记录。

审查脚本最初把依赖manifest的metadata对象当SHA比较，造成纯审查器误报；原 `inventory-before-dependency-schema-correction.json` 留证，按.sha256后17项均同值，未改生产/测试断言。记忆检索无C3b直接条目，当前判断均来自本次源码/运行。

使用skill：verification-before-completion、requesting-code-review。subagent：probe_factory_review（本独立审查）；未调用MCP。
