# S02 四项能力自检：本地 Native/Web 已接通

设置页保存模型后可显式运行四项有限自检：短文本、工具回读、连续工具、取消。一个专属 Worker、四个新线程，最多7次上游请求、每次输出≤256；刷新只读，目标变化清旧显示。复用原 Native 循环、权限、取消、会计与 CapabilityStore，不新增研究状态机。评测 Gateway 的额外自检 POST 始终拒绝，不能借科研批次授权外呼。

当前结论只覆盖真实 Native 0.166.0 与本机假上游。真实 DeepSeek 四探针尚未准入；不能把本报告作为真实模型能力、科学有效性或完整 Goal 验收。

本片证据按版本分别记录，不合并成最新整套全绿：

| 范围 | 实际结果 |
| --- | --- |
| 初版主树五文件组合 | 27 pass / 190断言，HTTP认证与评测拒绝均实际验证 |
| DEV身份四入口 | 4 pass / 12断言；改Store/controller/router/http均失效 |
| 独审三类六场景 | 初次5过/1红；第二call早于第一tool回读的误接受，最小单条件修后原例1/9通过，其余五项不重跑 |
| legacy ID兼容 | 主树新增3项/20断言；重编号可过，错历史答案/输出仍拒 |
| legacy工具投影缺失 | 主树三个负控3/18＋新正例1/7；原直播与wire条件保持，历史有工具项时仍严格对照 |
| 最终后端类型 | strict 10根，0诊断；Web最终tsc/Vite构建exit0 |
| Web丢失已受理响应 | 原红：后台running但无取消按钮；修后只GET对账，实际Web恢复running与取消按钮，不重发start |

最终 Source04 冻结365项（364文件＋launcher链接），17生产pins逐项同主树。真实产品 Gateway 上第一动作实际7次本机请求，四项 verified；第二动作等第8次请求已到假上游且挂起后，由键盘启动/取消，结果unknown/cancelled、known0/unknown1，不补零或沿用旧绿。此处84等用量来自假服务，不进真实额度账本。

Ego TaskSpace74实际验证：四项展示；整页刷新保持且不新增调用；未保存修改隐藏四绿并禁用；保存新模型生成新binding、四项未验证且usage=null；键盘激活开始与取消。375px浅深截图已查看，页宽375/card290，无横向溢出。Gallery五种合成状态在375px浅深的 axe color-contrast/button-name 均无违规；这不是全站或全浏览器无障碍验收。

Native PID11226/11262/12334均exit0，Bun11031及三Native均kill0=ESRCH；Ego74已finish keep[]。Source365项及后端pins无漂移；公开View与CapsStore合成负控未出现假密钥或nonce。原 Native 私有rollout/合成挑战文件照常保留，未声称私有记录不含nonce。

已保留的失败与协议事实：首夹具把runtime home放在app内被拒，辅助reader1687退出后确认消失；复制源码的launcher链接、只读复制权限及窄屏定位器错误保留，均未修改生产隔离。自检夹具Actual-02尝试1fake/known12因legacy条目重编号误拒；Actual-03尝试3fake/known36因legacy工具项缺失误拒；原件不重签。独立诊断首PATH失败0调用，Root明确允许补PATH后一次1Native/4fake，确认直播两条执行回执、历史省略工具，取消为known terminal→started→原ack{}→interrupted而无commandCompleted。R3/R4据此兼容投影，执行资格仍来自直播精确回执和实际wire因果。

三类对抗性收口：

1. 模型伪造回读或并行工具被误当连续：缺真实回执、错callId/原cmd/输出及第二call因果均拒；独审原红已闭合。
2. 旧目标/旧run或取消晚事件污染：CAS/代次/双请求guard与旧run负控通过；Web换目标不带旧绿，取消尾请求保留unknown。
3. 历史视图缺项或网络丢响应：真实Native证明投影覆盖与ID不稳定，改按直播证明执行；错误present历史仍拒；Web只读恢复不自动重复付费动作。

原日志均在Harness `.cache/s02-four-probes-root-20261116/`、`.cache/s02-four-probes-review-20261116/`、`.cache/s02-probe-controller-20261116/revision-{02,03,04}/`、`.cache/s02-four-probes-actual-{02,03,04}-20261116/`及`.cache/s02-native-diagnostics-20261116/`。Source04取消关闭时Native stderr两条rollout记录错误保留，未修改Codex或证明其持久化原因已修复；本结论只认已观测的当前链路与关闭结果。S07历史覆盖/恢复及完整发行仍另验。

本片真实Provider/科学拟合/真实owner和key读写均0；不覆盖官方CSV首评失败、Excel停排或原5笔未知账。完整S00–S12 Goal未完成，下一片S11诊断首片契约已准备。

使用skills：ego-browser、test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review；subagents：method_package_driver、method_package_store、four_probes_review。未调用MCP。
