# 官方 DeepSeek CSV 首评：估计完成，交付失败

本批由用户明确批准两个有条件有限批次；先 CSV，严格成功后才准入 Excel。实际只执行 CSV 一次，未重跑、扩上限或启动 Excel。

- 冻结 Source-02：298 文件、245 source pins、92 份 TS 闭包；CSV manifest SHA256 `9a0063a4d189598547871ee5c9b31ecfa398e180bf500c7437ae061c6f45e84c`。原始清单、授权、事件和账本核对见 Harness `.cache/deepseek-official-research-20261116/`，首评保持不可覆盖。
- 模型 `deepseek-flash`，官方接口；9 次真实请求，本批已知用量 **120362 token**。最后一请求已知输出 4096 token，终态 `max_output_tokens`。本批新增 unknown=0；既有 5 笔 unknown 与 5020480 预留全部保留，不能当作已消费或零消费。
- Core 完整主规格确认一次，受管 FE 已完成：runId `753394f0-6683-4bf1-a9f7-b1c5e1d53b9e`，N=48，系数 2.5，标准误 0.19393247150305387，四份 canonical 产物已生成。事后只读核对原预设 oracle 的 11 项数值全部匹配，未重新拟合，也未改原容差。
- 正式 delivery=0；`completeSuccess=false`，保护评分为 `score_v2_run_failed`。数值部分匹配不能替代完整研究链验收，也不证明识别成立。
- 原 CSV prompt 已要求直接交付上述产物；最后可见阶段转去准备交付代码，随后输出截断。为何偏离步骤未获证明，不能把缺报告工具当作已确定根因。
- child/worker/adapter/streams 已退出，cleanup confirmed；冻结源无漂移，精确凭据泄露扫描命中 0。原账 20056 字节前缀完整保留；owner seq=59，累计已知 154882 token，23 请求，pending=0。
- `excelAllowed=false`，`retryAllowed=false`。两题原批准不覆盖失败后重跑、提高输出上限或改变清单；目前继续独立工程开发。

必要反向核对：无 delivery 不能被数值匹配补成成功（严格结果保持失败）；旧 unknown/预留不能被新已知用量冲掉（账前缀及逐字段保留）；CSV 失败不能启动 Excel（无准入、无调用）。

使用：既有受控 runner、冻结保护评分；诊断 subagent `method_package_driver`。本报告不保存密钥、原 reasoning 或完整模型请求。
