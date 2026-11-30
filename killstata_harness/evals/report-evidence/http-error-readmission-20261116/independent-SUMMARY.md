# 精确 HTTP 错误准入：独立审查

三类独立审查已收口，本范围无待修复发现。Core A/B 两类一次执行 exit 0，Factory/CLI C 类另一次执行 exit 0；A/B 未重跑。生产 pin 为 Core `7d9c9afd…`、Factory `c87a74f0…`、CLI `88f3af61…`，两依赖与三生产文件的前后 SHA 精确一致。

| 可能失效 | 独立证据 | 限界 |
| --- | --- | --- |
| 混合旧账被重分类、null/预留丢失、坏事件重放通过 | A：真401旧API拒；5种快照篡改拒；混合准入保5原unknown/NULL、known14/全部预留5020480和原前缀；冷开投影一致；新事件NULL篡改、旧402事件塞401、断尾三重放均拒且bytes不变 | 全部为本目录新synthetic owner，未读真实账；不替代真实准入 |
| 旧授权复活或新增unknown/halt被豁免 | B：old402→newError→old402只最后批次可用；两向跨历史引用/旧batch复用与迟到continuation拒；新401后reserve/register/冷开全停；pending恢复保留recovered_pending事实并拒新准入；显式同名unknown_usage硬halt不可豁免 | 有限纯owner/replay，不启动adapter、Provider或Native；未重跑作者green |
| Factory/CLI在审过S之后换scope，失败抹掉部分事实或自动续跑 | C：缺失/错误S、9个grant字段变更在open owner前真拒；CLI验S后与writer内合法M/A/R整套替换、源漂移、R仅多换行均拒且旧账不变；精确准入追加auth+grant；下一新批auth追加后R变化只保1条auth无grant，同批准重试INVALID_INPUT、openRun UNAPPROVED，key/start=0，冷开原requests/预留完整 | 纯synthetic factory/注入故障，无网络、上游或研究计算；部分auth的保留不等于全owner新增硬halt，实际阻断凭未登记grant与旧批准拒绝；不自行续跑 |

命令、冻结脚本、源码/原日志/结果SHA见 `A-B-PINS.json` 与最终 `FINAL-PINS.json`。所有写入只在本review目录；Provider/Native/研究Python/真实owner与key读写均0。不重跑作者green，不扩成整套门禁或真实准入证明。真实准入与Provider研究验收仍由Root按精确批准执行。

Skill：verification-before-completion。
