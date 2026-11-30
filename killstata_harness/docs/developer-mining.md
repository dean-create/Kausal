# 开发者：按选定证据生成弱点报告

此工具只读取已有文件，不调用模型、不执行所选评分器或schema、不评测或应用候选。前端 `<Diagnostics variant="card" />` 现已挂载于画布 `审计` 页签（同步保留 API 与开发画廊预览）；开发者工具需要源码和明确选定的评测证据。

也可先用 `evals/evolve/collect_diagnostics.py` 从导出的 `killstata_diagnostics_export` v1 目录/文件离线脱敏收集并生成 `mine_v2.py --collect-diagnostics` 所需输入（严格保持 `proposalEligible: false`，不自动触发演化提案）。

使用setup准备的Python 3.12：

```sh
"${KILLSTATA_PYTHON:-$HOME/.killstata-harness/runtime/venv/bin/python}" -B evals/evolve/mine.py --grouped-v2 selection.json --out new-report-directory
```

`selection.json`必须包含`schema: "killstata_mine_selection"`、`version: 1`、绝对路径`root`和最多200项`runs`。每项明确指定以下文件的`{path, sha256}`，path相对root，SHA256为实际文件的64位摘要；明确缺失可用null。

- `result`：本题runner结果。
- `score`：完整score-v2报告，summary不能代替。
- `sourceRef`：受保护评分来源Ref。
- `approvedManifest`：该批冻结清单。
- `sourceDirectory`：清单中的源路径基准，相对root的明确目录，根目录可写`.`；不从清单位置猜。
- `receipt`：可选的确切私有completed记录，用于核对实际指令模式和执行环境；缺必要来源时保持unknown。

也可在selection中加入可选`diagnostics: [{path, sha256}]`，明确选择Web白名单JSON导出；runs仍必填，可为`[]`，两类合计最多200项。此通道只接受闭`killstata_diagnostics_export` v1，不接受原始View、任意日志或自签已核验。输出`ordinaryRecords`独立保持unscored/comparable=false/费用未知，不进科学评分分母。每个文件内的model-1仅是局部别名，跨文件不合并模型；只有完全相同的Pin引用去重。缺diagnostics或空列表时，旧runner输出字节保持不变。

工具核对selection、普通文件、SHA/bytes、scorer/oracle/schema和实际执行记录的连接。路径不能穿越root或经符号/硬链接；不会扫描home、读取实时额度owner或密钥。pin链表示选定证据的完整性，不能认证模型权重、科研识别或新的执行权限。

v2按请求模型/路由、已核执行版本、评分器和明确任务类型分组；缺来源单独列unknown，冲突不挑成功赢家。实际结算、上下文观察、已知小计和预留分栏，null不回填；旧unknown不算成本题费用。输出使用组/模型/题目别名，不默认复制原reason、why、路径、用户内容或私有摘要。

报告中的候选线索不等于已复现原因，产物“已复现”也不提升原因等级。当前无法判断的lever为unknown、proposalEligible=false；生成报告不授予候选评测、晋升、应用或回滚权限。

旧库函数`mine()`/`render_md()`保留。确需查看旧格式时，CLI必须显式使用`--legacy`；旧结果不能替代v2严格分组或实际费用。新入口未指定模式会拒绝，避免默认混合不同版本的旧统计。
