# GLM 单请求文本烟测独立审查

结论：在已冻结 Snapshot-20261114-02 的本次范围内，未发现需要阻止 Root 执行唯一真实文本请求的明确问题。此结论不授予完整能力、研究正确性、DeepSeek 或 Web 验收通过。

审查者 `/root/glm_smoke_review`，2026-11-14。只读作者准备目录/正式产品源码，在本自有 cache 写验证副本、测试与报告；未读取 token.md、真实凭据或真实 owner，未执行 Codex CLI/driver 真实模式/远端 Provider，也未修改正式产品或冻结目录。

## 绑定的冻结输入

- Snapshot：`../real-glm-smoke-prepare-20261114/Snapshot-20261114-02`。
- manifest SHA256：`54f1c8e68fafea43ba3e97877aa1efeb76b504285accee58462134a214587f16`。
- fullSourceMap SHA256：`c93f9f2cf88a081b99a694709facf546fa0ebb1088b01840c02c70ce6508b1b2`。
- 独立重读 156 个 inventory 文件、143 个 sourcePins 和全部 case 文件，无 hash/size/regular-file 漂移；manifest/fullSourceMap 摘要均吻合。冻结 driver/scorer/preflight/fake 与本次所审 assets 字节一致。
- 上一 Snapshot-01 因误拒正常 userMessage 而在 0 reserve/0 fetch 前失败，原证据保留；没有把它算作通过或覆盖。

## 已执行的独立验证

1. 自有副本纯 scorer、实际 driver 回调片段回放、operator runtime 静态输入：7 tests/30 assertions。另增加实际 driver fetch 包装片段提取测试 3 tests/20 assertions：允许唯一指定 endpoint；第二次调用和错 host/path/query 实际拒绝且不增加底层调用；取消信号确实到达 fetch 参数。合计 **10 pass/0 fail/50 assertions**，见 `pure-tests.log`。片段测试不冒充完整 driver 执行。
2. 复制当前 Adapter/accounting/guard/budget 相关源到本隔离树，执行项目原两文件：**25 pass/0 fail/320 assertions**，见 `adapter-tests.log`。所有远端响应来自本机合成假上游，包含 unknown usage、402/429、取消、预留/结算写失败、二次 guard 失效、重建 Adapter 仍停排和禁止重定向。15 项被复制源码测试前后 SHA 无漂移。
3. 只读核 Snapshot-02 的唯一 fake 结果：exact ACK、completed、actual fake fetch 1、known usage 104、reservation 清零、blocked=false。独立 `os.kill(97606,0)` 得 ESRCH；Adapter 60819 与 fake 60635 端口 connect_ex=61(ECONNREFUSED)，确认当时均已退出。见 `snapshot-02-readonly-verification.json`。未重跑该 fake。

本人的首个副本准备命令存在 Python 括号语法错误，在创建目录/执行测试前失败；随后仅修正该准备命令。它不计为产品红例或测试失败。

## 三种对抗性失败方式及依据

- **发生额外请求或发往其它端点**：driver 原第68–75行在调用原 fetch 前核精确 URL 和最多一次；独立片段反例真拒第二次/错目标。Adapter 在实验 accounting 下使用 redirect=manual，项目真实本机 307 反例证明不会跟随到未批准目标。factory 在每次 reserve 重新核 manifest/source/case；当前冻结所有实际 hash 已独立重核。它仍是可信本机冻结观测，不是代码签名或强隔离。
- **Provider 失败/缺用量被当作免费重试或少记账**：原 Adapter 的 unknown/402/取消/坏流相关反例均保留未知预留并拒后续 fetch；driver 只有一个预留、明确 known usage、completed 和精确文本时才可能通过，unknown 或任何 failureCode 强制失败。真实 Provider 的实际协议/usage 是否兼容仍待 Root 唯一请求，当前假上游通过不能替代。
- **意外交互/清理不实却被算通过**：实际事件回放保留正常 userMessage，但 command/fileChange/dynamicTool/unknown 终态真拒；scorer 对非空 refusal、不确定清理、unknown usage 和错误文本均返回 false。Snapshot-02 的 PID/端口另外做了独立退出观察。此批未测试工具回读、连续工具、活动工具取消或 Web UI，因此结果明确 fullFourProbes=NOT_RUN/researchCorrectness=NOT_EVALUATED。

## 凭据与运行链只读核验

`text-transport-once.ts:77` 只在 approved.start 源/批准复核后通过闭包读 SCNET_API_KEY；实际 key 不进入结果对象、请求体日志或前端。`codexProcessEnv` 只传 PATH、独立 HOME/CODEX_HOME、回环 NO_PROXY 和额外的本机 Adapter token，未继承 SCNET_API_KEY。Adapter 错误/流错误路径以当前实际 key 做精确替换；driver 错误仅落有限 code，事件只投影 type/status 和文本摘要。driver 的 DATA_DIR/TMPDIR/CODEX_HOME 指向冻结根外本批私有输出；Worker/Identity 有独立 HOME/CODEX_HOME。当前 codexProcessEnv 不转发 TMPDIR，native CLI 临时文件使用系统默认 tmp（仍在 FrozenRoot 外），不能声称全部子进程独占本批 TMP。Root 已知并接受该边界，本次不因此修改生产实现。Python/runtime 来自 Root 显式已有路径，preflight 真拒不存在/非 venv 输入。

Root 后续应只使用上述已审 manifest SHA 和冻结 driver，在可信 operator 进程内临时注入已授权 SCNet GLM key，保留失败/用量/清理实录；不得把本报告当作真实请求已经执行。原 owner/BYOK 状态和实际候选应用确认边界保持不变。
