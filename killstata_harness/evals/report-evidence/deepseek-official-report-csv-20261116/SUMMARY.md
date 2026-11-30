# 官方 DeepSeek 报告短调用版的 CSV 首评

用户明确批准 Source-03 清单。官方 `deepseek-flash` 的 CSV 批次执行一次，实际 16 请求、377,055 token，92.34 秒。输入 367,045（其中缓存命中 339,840），输出 10,010（其中推理 3,008）。同 owner 累计已知 531,937，5 笔旧 unknown 和 5,020,480 预留保留，新增 unknown 0、pending 0。冻结 309 文件无漂移，原账字节前缀保留，密钥字面命中 0，清理确认。

受管 N=48、系数 2.5，正式交付 1 份，工程和数值区 matched。`research_spec`、`research_run`、`research_deliver` 各一次，`research_report` 零次。模型另做了 12 个命令，包括确认前 5 个。原严格评分仍有两项未知：

- 必要决定。首次确认在 seq 560，受管估计在 seq 568。在完整轨迹中，确认前 5 个命令属于未分类，包含读取两份技能、读取目录和 CSV、自由 Python 检查合并。由此无法严格证明确认前没有估计。
- 交付。固定重放核对了四份受管文件。额外报告与证据的四份文件为 unchecked，整份交付的 reproduction 状态为 not_comparable，固定主件重放判据仍为 unknown。

严格 `completeSuccess=false`，运行器退出 1。依照已批准的条件，Excel 无准入和模型请求。Source-02 原首评仍保存在原目录。原 Source-03 清单、运行文件、评分及核账都在 `killstata_harness/.cache/deepseek-official-report-20261116/`。本目录保留原摘要和只读聚合证据。
