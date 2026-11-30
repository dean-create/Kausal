# 五模型真实对照结果

2026-11-14，SCNet同端点，三题为两表匹配/缺失事实、因果信息不足时拒绝估计、真实工具读取nonce回传。每模型仅首轮，不重试或挑最好。除HTTP402的用户明确有限例外外，其他unknown仍全停；原首结果和全部旧账保留。

| 模型 | 三题结果 | 实际请求 | 报告token | 耗时（含启动/清理） |
| --- | --- | --- | --- | --- |
| GLM-5.3-Flash | 3/3通过，含真实工具往返 | 4 | 14825 | 45.828秒 |
| DeepSeek-V4.1-Flash | 首题HTTP402，未获有效答案；后两题未执行 | 1 | 未知 | 11.290秒 |
| Qwen3.8-Flash | 首题HTTP402，未获有效答案；后两题未执行 | 1 | 未知 | 14.041秒 |
| Kimi-K3.1-Pro | 首题HTTP402，未获有效答案；后两题未执行 | 1 | 未知 | 12.502秒 |
| MiniMax-M3.1-Flash | 首题HTTP402，未获有效答案；后两题未执行 | 1 | 未知 | 14.012秒 |

GLM事实回复4匹配/3完整/右侧独有1/键唯一，DID缺处理时间和对照定义时返回needs_information/estimated=false；工具完成exit0、输出含冻结nonce且最后回复exact。各题3767/3656/7402token，第三题2次模型调用。其余四家是当前服务路由返回402，不是评分证明模型答错；无usage不推定0。模型列表可见不等于推理可用，也无法据此给五模型质量排名。

本对照8次实际上游请求；报告已知14825token、另4次未知。加此前GLM短答3493后，原owner累计known18318；4个unknown/null和4016384预留保留，预留不是已报告实际消费。用户授权只追加一次http402_continue，旧账前缀不变；最终ledger26行/seq25，未换owner/改旧记录。后三家按明确402止本model且允许下一家，未重试GLM/DeepSeek。

三类对抗验收：1. 防授权扩大，完整grant九字段/非402/硬halt/本地故障负例真实拒；2. 防假用量或账本重置，原prefix和6旧requests逐字节/结构保持、known不变而未知预留仍在；3. 防假工具/假退出，nonce不在prompt，必须实际commandExecution完成/exit0及输出匹配，Root独立核7个真实PID/端口均退出。结果与冻结源前后无漂移；仅证明此小组合成任务和当前接入状态，不证明完整实证研究、Web、取消恢复或官方直连。

原始阶段1：SUMMARY-stage1.md/comparison.json/各模型result与events；有限续测：continuation/comparison.json、authorize.log、root-postflight.json、owner-after-continuation.jsonl；合并机器结果：comparison-final.json。01/03冻结源码、manifest、原case/scorer、argv、临时环境及独审均保留，Root operator代码已归档，凭据不入源码/环境文件/日志。

执行Root；模型链准备real_smoke_prepare、glm_smoke_review；多厂商实现multimodel_experiment_impl，402实现http402_continuation_impl，独审multimodel_review。skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
