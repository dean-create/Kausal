# S12 C0 / Trial 有限独审

- 范围：Root 两份正式 SPEC 与 MAIN-PINS；只写本目录，未改主树。三类各两个独立逻辑场景，无新 finding，停止扩审。
- 指纹：C0 14 + Trial 5 个源，运行前、运行后、交接时均匹配；`FINAL-PINS-VALIDATION.json` valid=true，两个 currentDrift=[]。
- C0 主源 `3e9f52d9…703fe09`；固定脚本 `ff6578ed…00dd25`；Trial `c487333d…24d168`；共享 records `8fe731db…3011`。

1. C0 回执与结束边界：独立 Bun 2 tests / 131 assertions / exit0，四个 mock 变体。
   - CPU armed/soft 自报但 exit0、合法标记后附超 200000B stdout：均 canary_output_invalid，四能力全 null。
   - 四条正常 mock 命令后，close 屏障中的晚 model 请求、close 拒绝：分别 model_request / cleanup_unconfirmed，四能力全 null。
   - 每条 exec 校验固定 argv/env/cwd/timeout；确实 await close，随后再次查 sink；child API 调用为 0。
   - 证据：`c0_independent.test.ts`、`C0-initial.log`、`C0-OBSERVATIONS.json`。没有执行资源脚本、降 rlimit 或启动 Native；不据 mock 宣称实际限额能力。
2. Trial 两 kind、来源与历史边界：stdlib Python 两场景通过。
   - Candidate 来自另一 Start 实际拒绝；策略增项或 live offline bytes 漂移后，旧 Trial 可读，新 freeze 拒绝；offline passed 仅数据。
   - 合法跨 case 交错/角色排列原序保留；按角色堆叠破坏 rep block、metadata base digest 错、bool seed 均拒绝。
   - actualProductReads=0；holdout 仅合成 partition 字符串，Trial 不含授权/就绪结论。
3. 冻结对象、slot 与大小上限：stdlib Python另两场景通过。
   - 实际 76769B Trial 冻结/读取成功；共享 `_publish` 默认仍 65536B，超默认大小实际 record_limit 且无 manifest；Trial 超 256K 也实际拒绝。
   - 重复 slot 实际 record_exists 且原字节不变；live governance 改变不影响历史；合成冻结 object 损坏后 record_changed，无 live fallback。
   - Python 合计 4 tests / exit0，1 个开发进程；`trial_independent.py`、`TRIAL-initial.log`、`TRIAL-LAST-RUN.json` 指向完整夹具与观察。

本轮未复跑作者/Root 绿例；0 Native、Provider、科学 fit、真实 owner/key/holdout、实际产品或 gate check/apply；不触碰 Root 的真实 canary 会话。
边界：这是离线接口/拒错证据；不证明任意后代进程隔离，也不授予 Trial 执行/批准权限。Root 的真实 Native 观察另行记账。
使用 skill：verification-before-completion。未调用 MCP 或新增 subagent。
