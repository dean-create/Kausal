# S04b2 固定入口（Gateway尚未接通）

Root新增managed_execution.py/test，actual data+PF+save_result+v2 validator组合最终6 passed/2 subtests，-Werror/strict pytest，6源码pin无漂移；命令/退出码/完整SHA见integration-final.json，日志targeted-final.log。

- 多CSV OLS/FE：left合并24行→实际used23；fweights统计N46、count null；原input不变，所有来源/readSHA与最终结果bytes/SHA保留，alignmentunknown/reader provenancefalse。
- 保存数学量被改：原红result-mismatch-red.log→加实际extracted交叉核→同例绿；不让返回记录脱离fit观测。
- 独审复现fit期间repro被换链接导致越界落盘：Root原红repro-swap-red.log→仅在落盘前再核repro祖先，最终该例绿。独审原-P -m特殊中文/Intercept列与outer/fweights正例通过，修后原独立路径单例1/1及严格语法退出0，final两目标pin一致；只收口该已证窗口。

声明codeSHA只是执行清单字段；engine代码固定、Gateway同卡批准、原repro档案真正command/exec、私有completed收据及正式D3仍待。公开run.observed不是授权或私有回执；本地路径检查不是OS强隔离，也不声称防敌对宿主任意时序修改。旧save_result/schema/API未改。

Root短规格 .cache/s04b2-managed-execution-runner-spec-20261114.md；组合旧pin与原红 .cache/s04b2-managed-runner-integration-20261114；独审 .cache/s04b2-managed-execution-review-20261114。无真实Provider/整套门禁/私有Excel/commit/push。
