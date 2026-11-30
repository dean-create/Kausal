# GLM 公开 CSV/Excel 首次研究批次

2026-11-15；CSV首次请求被SCNet HTTP401阻断，Excel未准入/未调用。不是研究或模型能力失败证据，也没有科研/Web成功结论。未重试、未切Provider或owner，等待凭据澄清期间继续S09开发。

- 实际身份：provider=zhipu、model=GLM-5.3-Flash、SCNet https://api.scnet.cn/api/llm/v1。来源是用户“测试的时候可以狠狠使用GLM-5.3-Flash”及a.md §8；不是官方Zhipu直连。
- Source-01冻结243文件、factory217pins、静态闭包77；Mac arm64/Codex0.166.0，HEAD71d56ba8的混合工作树精确副本，不声称干净HEAD/其他平台/完整Python包树冻结。两题每题1次/32请求上限/输出4096/input1000000B/预留1004096，CSV四区严格通过才准入Excel；oracle与容差在真实调用前固定。
- CSV manifest SHA256 `035c1ffdf66e81297e09fef2bd8fdf0aaf3a91c08d93d4cd47eb8dde95d328f3`；Excel清单仅准备，SHA `429d1feb3dc17a225433962e8178dcedd14f9bd8cc417ad107df4f856eba2756`。本轮只增加同owner CSV精确readmission/grant seq36/37。
- CSV一次Provider请求38792输入JSON字节（不是token），11.274秒后批次exit1；上游HTTP401→usage未知→adapter停止新增上游→Native收到本机409并结束。0主卡/0交付/0研究拟合；严格source_run_incomplete/score_v2_run_failed，不伪造四区分数。
- 本次实际token未知；known subtotal为0表示没有任何新known结算，绝不表示免费或实耗0。新增unknown1/预留1004096全部保留。owner目前seq39/请求14/known34520/unknown5/无pending/总预留5020480，后者不是实耗。历史GLM18318、官方DeepSeek16202均不变；原4HTTP402逐字段保留，最早10477B与执行前16385B前缀hash均保持。
- 243冻结文件0漂移；Native物理关闭、SSE/Gateway/adapter确认关闭，adapter61607无监听，按Source-01/tmp-csv精确过滤无自有残留进程。310文件/348483620B扫描真实key字面量0命中；key只经临时内存/child env，未持久化。只读scan包括运行数据，未扫描用户home。

原始证据在 `.cache/glm-research-execution-20261115/`：INVENTORY-01.json、ADMITTED-csv.json、RUN-EXIT-csv.json、CLOSEOUT-csv.json、CLEANUP-AND-SECRET-SCAN.json、STDOUT/STDERR-csv.log与results-csv-once。CLOSEOUT中的usage.total是已知请求求和；由于knownRequests=0/unknownRequests=1，本批实际总token为null，不是0。Excel尚无approval/admission/results。

## 本轮运行器修复与验证

源码run-one先停止未知权限、不回复deny触发继续；等待所有owned worker.closeProbeAndWait，再关流与监听，cleanup失败如实记失败；只按共享experimentRunId+role求本题用量。run-all用同owner当前批准scope的权威budgetSnapshot核对child预算与本题请求，不把人工准入保留的旧unknown预留归到新题。export experimentRunId保持原hash输入与字节，没有修改budget.ts或旧账。

原失败与验证在 `.cache/glm-runner-main-20261116/` 与 `.cache/glm-runner-budget-20261116/source/evidence/`：权限原红、cleanup/用量2pass2fail原红→新4pass/30断言；author预算34pass/241断言；Root相关首轮32pass4fail保留（旧许可继续的预期、漏PYTHON环境的2scorer_error、mutant新import路径）；精确修订后2个parent各两真实child正常累积[105,210]，权限实际只1请求且未写文件，原ID三题答复仍准确。mutant撤销评分前guard仍会写score，但新的独立budget/source guard拒后续。Root6文件定向strict exit0；未重跑无变化整套或把历史全Gate说成绿。

独立复核 `.cache/glm-runner-review-20261116/SUMMARY.md`：18pass/74断言＋7新对抗/29断言，无待修关键问题。三种可能失败及实际验证：
1. 旧账豁免新错误/错run或owner冒充：新pending/unknown/402、rep2冒rep1、foreign owner、0请求/坏budget均拒绝，旧字节保留；本次真实401确只发1次上游。
2. 未授权权限或并行批准题继续调用：真实VM同帧负控停止应答；Native假上游只1请求/文件不存在；本次真实批次未遇权限问题，不能外推为全Native race覆盖。
3. 清理失败被当成功/串题用量：独立3worker首个失败仍等其余并标cleanup_unconfirmed；同owner多scope/role只计当前19且保旧预留；本次真实Native清理确认/无自有残留。

工具：skills systematic-debugging、test-driven-development、verification-before-completion、requesting-code-review；subagents glm_runner_budget、glm_runner_review。复用前轮Excel准备包，其使用spreadsheets:Spreadsheets和MCP mcp__codex_app.load_workspace_dependencies，不代表本轮又调用该MCP。未用浏览器。
