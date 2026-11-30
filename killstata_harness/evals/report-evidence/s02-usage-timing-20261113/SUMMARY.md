# S02b 可恢复统计结算

本步消费仍unknown/null，Codex上下文单独呈现，raw来源在S02c接。没有真实Provider调用、真实10M owner初始化或预算接线。

- 同源公共门禁：TS498/0（58文件226.44s）、Python347/23warnings/639subtests（23.47s），334源文件零漂移；public-gate-result.json。含C阶段已准备的纯parser测试，不表示C已接真实请求。
- 纯Store20/0/161断言，文件0600/目录0700，原子revision；wrong input/旧turn/重启unknown/坏历史/写失败/符号链接均验证。单一坏文件不能恢复旧revision，前端按当前代次故障优先和resync清旧，边界详见相邻s02-usage-store-20261113/。
- Monitor原13绿；尾段、等待边界、重复开始等5红后18绿；两隔离撤销变异真失败，源未改。现在结束补尾段、pending按当前thread/turn集合并集计时。
- 实际Codex0.166+本机fake集成4/0：等待只增waiting、缺usage不计消费、模型拒读usage但outputs可写、Gateway重建恢复已结束记录。Legacy outcomes.tokens保留兼容，但tokenSource=codex_context，不作实际账。
- Worker迟到u1完成/终态复活通知注入先红；新guard又误拦RPC先响应的合法顺序，独审抓到并保ack-order-red；改为monitor已开始才去重后，Store/clock/order/真实集成46/0，独审原3＋实际4绿关闭。不声称真实Codex已发送过原乱序。
- 相关circuit/H4/resilience/interrupt25/0，但其中source标签是在运行开始后更改，不冒称该次完全冻结；后续outcome/int10/0及上方完整同源门禁覆盖当前源。旧隐私substring因新标签estimate误命中保related-gate335/1，统一来源名codex_context，原隐私断言未放宽。
- Web48/0/221断言，实际usage17/0，浅深axe各18，demo32、reconnect10。独立复审pure21/0/actual17/demo32，源/入口hash不变；web-independent/与web-raw/保原记录。

UI按后端snapshot替换不累加；HTTP请求代次/SSE水位、切workspace/thread、低revision unavailable、resync、两标签、刷新均验证。活动/等待只按服务端observedAt外推；ended/unknown冻结。上下文last/total可能重算，不能叫本轮或累计实际消费。Health只投影已有回合安全限额，不显示开发实验10M。

新增dock触发旧小溢出滚动边界：max约65px向上滚被near<80立即吸附，原UX1/16红/受控小例红保留。Thread只给明确wheel-up一次短未来时间保护；小例6/0，流式后top0/max579，向下到实际底部及显式回底仍跟随；原UX原坐标/原业务断言16/0。没有重写滚动或迁就断言。

三类对抗审查已结算：消费/上下文来源与错输入；旧turn/等待/结束/恢复时序；前端竞态/故障覆盖/demo隔离。使用独立reviewer usage_lifecycle_review，UI作者s02_budget_design及usage_projection，Store作者s01_release_readiness及recording_review。VM/其他平台/真实模型/自动压缩账本仍未验。

下一步S02c：纯owner与raw parser26/0及独审2/0已准备；需接Adapter每次fetch前预留/终态前结算、runner审批/固定owner及全部开发真实旁路，工程门禁后再按D7请求具体DeepSeek批次。
