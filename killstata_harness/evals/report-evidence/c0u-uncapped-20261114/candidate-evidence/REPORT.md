# c0u 显式无总额候选（隔离冻结，待独审/Root应用）

候选根：`killstata_harness/.cache/c0u-uncapped-20261114/harness`。仅4目标：`evals/runner/budget.ts`、`experiment.ts`及新增`budget-uncapped.test.ts`、`experiment-uncapped.test.ts`。未改真实树/公共contract/PLAN/PROGRESS；未读token.md、实际凭据或真实owner；Codex CLI/Provider请求均0，无依赖安装。

## 实现

- `BudgetOwner.create/open`及`ExperimentPolicy`显式接受`number|null`；只有null表示没有总额。缺省/undefined/bool/NaN/Infinity/非正或非安全整数拒绝。数值mode继续写v1；null写v2 owner与所有ledger记录。显式expectedLimit选择严格replay版本，未知/混版本、跨mode、ID或limit不符拒绝且保原账；锁记录继续使用原独立schema v1，无自动迁移/reset。
- null只跳过财务总额比较；maxRequests/字节/output/reservation、同owner批次、唯一request、原usage解析/幂等/冲突、unknown/pending重开/写失败停排不变。BigInt核累计预留/已知表示范围；null超安全表示范围先拒预留，known累计超范围降原unknown保预留，seq超范围落盘前拒。MAX_SAFE_INTEGER是number表示范围，不是配置额度。
- null snapshot为`limit:null, availableTokens:null, blocked:false`；未知仍`blocked:true`。`PLAN_LIMIT=null`，原PLAN_OWNER_ID/控制目录/固定官方端点/CLI不可覆盖owner与limit/原AdapterAccounting引用均保留。
- factory只在数值mode核estimate<=limit及剩余额度；estimate仍必填正安全整数。先审批/源/case/ready后读key，每请求继续复核；未开放HTTP/Web端点。

## 证据

- 旧4文件基线56通过/0失败/267断言：`logs/baseline-with-local-deps.log`。初次副本漏apps/web本地node_modules导致旧real入口1个ERR_MODULE_NOT_FOUND；`logs/baseline.log`保原。只补既有依赖只读链接后恢复完整旧基线，无源码修补/安装。
- 新增19例在原实现实际0通过/19失败：`logs/red.log`，null创建被拒及PLAN_LIMIT仍10M。最小实现首次19/0：`logs/green.log`。
- 收到Root C3a真实合入final绿通知后，刷新15个非目标文件（含4个核心/4个相关测试及并行UI文件），保存原副本`pre-refresh/`与逐文件`refresh-differences.json`；预算2目标先核原SHA未漂移。刷新root绝对路径脚本首次因`__file__`未resolve在测试前失败；当次旧副本相关绿与测试helper的port可选类型7个TS错误保留`before-refresh-path-fix/`。修正脚本路径并把helper接收adapter对象后重新冻结，无生产语义更改。
- 最终相关8文件 **89通过/0失败/688断言**（0.818秒）：`related-result.json`及`logs/related.log`。涵盖原有限模式、null2新文件、CLI纯参数/无批准拒绝、Adapter accounting/request-guard/raw usage。
- 最终strict types **exit0**（1.273秒）：`types-result.json`及`logs/types.log`，包含预算/factory/旧新tests与run-one/all源；没有执行会启动真实Codex CLI的`runner.test.ts`。
- 最终1265真实基线、1267候选文件前后0漂移：`root-baseline-final.json`、`source-before.json`、`source-after-check.json`。4目标前后SHA见`candidate-pin.json`；精确差异`candidate.patch`。
- 完整命令/cwd/白名单环境/exit/时间见各`*-result.json`；执行器`checks.py`。所有Bun均`--no-env-file`，测试用env-i/自有HOME/TMP/既有Bun与Node；仅127.0.0.1假上游。

## 对抗检查

1. 去掉总额时误移除有限批次门禁：新factory实际两批各2次调用/累计24M，第三次409，上游总数精确4；过大output实际400、过大输入实际409。撤maxRequests比较的变异使第3次200，被测试真抓。
2. null/unknown混淆、重开洗账或并发计数越界：null累计18M跨批次重开不归零；pending恢复unknown保6M，known冲突/超reserve/已关闭FD停排；MAX_SAFE双预留及known累计越界拒/unknown且不返舍入数。撤range比较变异实际不拒，测试真抓；同accounting新Adapter缺usage/402后上游仍1，新experiment/重开也停排。
3. 老账错误解释或批准/源码被替换：v1/v2跨mode与混/未知版本拒绝、ledger字节不变；源/case/approvalRef/过期每请求实际第二次409，上游仍1；错批准/坏estimate在key/start前0次。撤版本核使混version open成功、撤每请求revalidate使改源第二次200，均被测试真抓。

四个变异日志：`logs/mutation-{count,range,version,revalidation}.log`，完整命令见同名result；`mutations-result.json`。逐一真实断言失败而非启动/编译错误，finally恢复候选。源恢复后才做最终相关/strict/哈希核。

以上只证明本地工程模式和阻断；不证明真实DeepSeek鉴权/能力、研究识别或完整S12。Root独审后才能串行应用。使用skills：test-driven-development、verification-before-completion；未用MCP、未另起subagent。
