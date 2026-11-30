# 五模型对照：第一阶段首结果

统一SCNet路由、相同三项合成任务/评分，每模型首轮、失败止该模型，unknown全停。Frozen Snapshot-multi-01为146 source pins/168文件，fullSource8cba8236…af806，执行后重核无漂移。先唯一fake三题4请求/416token、资源退出与原账停排负例独审后，Root亲自真实执行，无自动重试或模型替换。

| 模型 | 表格事实 | 缺信息边界 | 实际工具回读 | 本轮请求 | 已知token | 总耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| GLM-5.3-Flash | 通过 | 通过 | 通过 | 4 | 14825 | 45.828秒 |
| DeepSeek-V4.1-Flash | HTTP402，未评分 | 未执行 | 未执行 | 1 | 未报告 | 11.290秒 |
| Qwen3.8-Flash | 未执行 | 未执行 | 未执行 | 0 | 不适用 | 不适用 |
| Kimi-K3.1-Pro | 未执行 | 未执行 | 未执行 | 0 | 不适用 | 不适用 |
| MiniMax-M3.1-Flash | 未执行 | 未执行 | 未执行 | 0 | 不适用 | 不适用 |

GLM实际识别4匹配/3完整/右侧独有1/键唯一；缺DID处理时间和对照定义时未估计；工具case2次模型请求、真实commandExecution completed/exit0，输出含冻结nonce、最后回复exact。三题分别3767/3656/7402token；耗时含CLI/Worker启动和清理，不是纯Provider延迟。每题每模型只做一次，不能据此泛化模型排名、研究正确性、Web或完整能力。

DeepSeek的首次事实请求明确HTTP402、无usage，原账unknown/null且1004096预留保留。全局halt后未prepare/请求其它三家，未将服务阻断标为模型答错或把未知写0。共享owner累计known18318含此前GLM短答3493；本阶段新增已知14825，另1次未知。Root独立核4个PID与Adapter端口均退出，原账16行/seq15，原字节封存owner-before-continuation.jsonl。

用户随后明确批准本次402有限例外，仅继续Qwen/Kimi/MiniMax，原unknown/预留保留、402止本model、其它unknown全停；代码离线修订/新冻结尚在进行，不改本首结果或重跑GLM/DeepSeek。原授权、manifest、argv、有限env、事件、评分、账与清理见本目录以及冻结HANDOFF-01。Root凭据仅内存/临时child env，日志扫描未发现SCNet key；产品不自动加载token.md。

执行Root；准备real_smoke_prepare，c0m实现multimodel_experiment_impl，独审multimodel_review。skills test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。
