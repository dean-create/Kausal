# S11 A：只读诊断、预览与本地导出已接入

研究的“用量与时间”区新增折叠诊断入口。用户显式读取已有记录，分别查看观察事实、候选原因与覆盖缺口；预览白名单 JSON 后再确认下载。GET/export 不启动模型、Native、Python 或恢复写入，不自动上传或提交 GitHub 问题。

复用既有指令/产品快照、回答回执、outcomes 与纯用量 validator。usage.ts 仅导出原校验函数的别名，原恢复行为保持。旧 outcomes 只算记录行，不伪装去重次数；缺失保 null，重复完成不猜合并，旧 turn 不借最近用量。快照消费与上下文观察分开，rawRequestsVerified=false；未知历史环境不拿当前环境补签，原因复现证据始终为空。

API新增同一workspace/thread下的GET diagnostics及POST diagnostics/export；唯一可选query为turnId，export body只接snapshotId。导出重新核同一事实，变化409。默认payload不含私有scope、绝对时刻、原文/路径/单元格/命令/数据SHA、凭据及约定/context摘要；模型仅包内alias，产品程序版本摘要可保留。

实际验证（分列，不当作整个仓库门禁）：

| 范围 | 结果 |
| --- | --- |
| 主树后端/HTTP组合 | 14 pass / 158断言；真实HTTP认证、scope、纯读、白名单与409 |
| 主树Web逻辑 | 5 pass / 63断言；手动读、迟到scope/卸载、409、错scope/篡改payload拒下载 |
| 类型与构建 | 后端strict8根0诊断，最终前端tsc/Vite exit0 |
| 新DEV来源 | 4 pass / 12断言；新服务/router/usage/type改写使运行身份失效 |
| 独立三类负控 | 一次6 pass / 74断言，14生产pins前后无漂移；未重复作者绿色门禁 |

Ego TaskSpace75在真实产品Gateway及Core线程元数据上执行：实际读取、预览、浏览器下载2239B `killstata-diagnostics.json`，逐字节等于预览，SHA256 `f2a7166a3e5219b7cebf96e250d09d7c234cb4ca948de5231aa2643de6bd15a4`；私有canary、真实scope IDs及snapshotId均未出包。预览后只追加一条合成拒绝记录，再确认导出：实际409、一次POST、Blob0、无自动GET；切到新研究清除旧诊断与错误。

初次375x900真实页面展开后panel696px，textarea bottom920越出屏幕，原红/图保留；仅加40vh上限、键盘焦点与内部滚动后，panel360px、textarea bottom843、发送按钮bottom875。键盘PageDown实测scrollTop从0到269.5；第一份即时观测0仅为尚未等待滚动完成的仪表记录，未覆写。浅深截图均已看图，页宽375无横向溢出。Gallery六种纯视图状态，浅深axe color-contrast/button-name/scrollable-region-focusable均0违规；不是全站或全浏览器无障碍验收。

QA只有一个真实Native用于线程元数据，PID23346 exit0；Bun23343及Native均kill0=ESRCH，Ego75 finish keep[]。模型canary请求0、科学拟合0；保护文件唯一变化是为409测试明确追加的合成outcomes，其余指令、绑定、用量快照和原请求记录字节保持。14生产pins无漂移，未触真实owner/key或原CSV首评。

三类对抗性收口：

1. 私有内容或其摘要外泄：嵌套假密钥/单元格/路径/IDs、私有snapshotId、约定摘要均不出默认export，真实下载与预览一致。
2. 旧turn、重复记录、坏输入或恢复写入伪造统计：旧turn不借最新，坏值/链接/越界真拒或明确coverage，未把unknown补零；实际HTTP读取时workers0、无新写入/子进程。
3. 用户预览过期、切scope或迟到下载：409清预览且不重试；独审A-B-A晚回包不产生Blob/click，真实Web切研究不留旧状态。

原始证据在Harness `.cache/s11-diagnostics-root-20261116/`、`.cache/s11-diagnostics-core-20261116/`、`.cache/s11-diagnostics-web-20261116/`与`.cache/s11-diagnostics-review-20261116/`。Core/HTTP先红后绿；Web作者的依赖加载/文案子串/Vite cwd仪表问题及Root窄屏定位器、Node/Page变量错误均保留，没有伪装成产品修复或覆盖失败。

整个terms测试仍3过/1失败：剩余ModelCapabilities“回合取消”、ResearchBranches“原线程模板”两处既有文案；本片Diagnostics已合规。历史完整TS901pass/2skip/76fail不改写，未重跑整套。S11 typed计数/完整归因分组、S12及完整真实模型研究链仍未完成；本片只交付S11 A，不缩完整Goal。

使用skills：ego-browser、test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。协作：method_package_store、method_package_driver、four_probes_review。另用codex-app-tools的list_threads/wait_threads只读核对旧交接，未发送消息或接管资源。
