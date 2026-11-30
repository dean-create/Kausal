# Adapter incomplete 工具事件有限独审

- 范围：Root 正式 SPEC、主树 MAIN-PINS 五源、原 Native 红的 `before/RESULT.json`。未改主树、Codex、Source-02、旧批次/原账；无新 finding，停止扩审。
- 主源 stream SHA256 `d18b4995fb5094986d5e629a8c91dba2501312517023ad25fc7b549781398dde`。五个正式 pins + 六个只读补充（translate、ProviderUsageJournal、Codex 四源）在运行前后及交接时一致；`FINAL-PINS.json` authorityMatch=true/currentDrift=[]。
- 旧 Native 原证据：1 call/1 reserve/1 settle，marker=true，turn failed/max_output_tokens，PID86866 exit0。只读引用，不改原结果、不据旧失败推断新 Native 结果。
- Codex 只读链确认：`codex-api/src/sse/responses.rs` 将 output_item.done 转为 OutputItemDone；`core/src/stream_events_utils.rs` 随即交 router 排工具；`core/src/tools/router.rs` 的 FunctionCall/CustomToolCall 分支不检查 status。终态 max_output_tokens 另提取 status=incomplete partial_output。因此只换 status 不足以阻止派发。

独立命令：`bun --no-env-file test ./.cache/adapter-incomplete-review-20261116/adapter_independent.test.ts`，2 pass / 0 fail / 46 assertions，exit0。未运行作者3或Root34绿例。
实际执行主树 startAdapter.fetch→toChatRequest→内存分片fake Response→parseSse→toResponsesEvents→原 terminal/ProviderUsageJournal；两个 Adapter 已在 afterEach stop(true)。全局真实 fetch spy 调用0，无网络发送。

1. 截断/诊断/未知：混合两个合法 function/custom 输入、交错工具分片与 UTF-8 7-byte SSE 分片；finish=length，终态无 usage，早期有 known。
   - function_call_arguments.done、custom_tool_call_input.done、工具 output_item.done 三类全部0；无 response.completed/failed。
   - 最终一次 response.incomplete/max_output_tokens，两工具 status=incomplete，function 原参数与 custom 原包装字符串逐字节保留，不补全/解包；原 text/reasoning 完成事件保留。
   - terminal 恰一次 outcome=incomplete/rawUsage=undefined；parseReportedUsage 未知，实际 ProviderUsageJournal turn/cumulative input/output/total 全 null、complete=false，不借中间 known。
2. 正常路径/单次结算：finish=tool_calls + 后置 usage-only；两个工具均保留相应完成事件，custom 正常解包，终态 output 同完成项。
   - 原 raw usage19+7=26、cached3/reasoning2 完整到原 terminal；实际 usage journal 为 provider_reported/26/complete。
   - 两场景均阻塞 settle 并确认最终事件尚未发送；release 后才 observer/终态。完整消费后 abort 不重复结算；每场 reserve/fake-fetch/settle/started/finished/probe-terminal 全部1。

三种失败方式已分别验证：截断合法 JSON 仍漏派工具→三类完成事件均无；正常路径被误阻断→两种工具正常完成；提前 usage 或异步回调重复/抢终态→未知保留且结算屏障/计数通过。
证据：`INDEPENDENT-1.log`、`LENGTH-EVENTS.json`、`NORMAL-EVENTS.json`、`OBSERVATIONS.json`，以及各自合成普通 usage 私有文件。
边界：0 Native/Provider/Python/科学 fit/真实 owner-key/真实数据，未触碰 Root after Native；此处证明离线实际 Adapter 协议，不替代 Root 的真实 Native 无副作用验收。
使用 skill：verification-before-completion；未调用 MCP 或新增 subagent。
