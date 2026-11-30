# S06 C2：固定renderer与报告派生链（进行中）

2026-11-15。规格`docs/report-reproduction.md`；C1另见`s06-portable-20261115`。C2单主结果完整链真实重放与Web下载已验，不代表整个S00–S12完成。

- Root从managed-code原fingerprint实现提取只读inventory返回digest/files，原摘要算法不变；原红→主树8/90。C1返回原来源`assertCurrent`闭包供复合包复核，ZIP内容不增字段；负控原红→1/4，guard0，不重复压缩或另造来源校验。
- renderer两文件已独审/CAS：副本`inputs/.ks-reports/<reportId>/code`全0444，私有`codex-home/harness-reports/<id>/renderer.json`0600，descriptor不含绝对codeRoot；同ID幂等保origin，坏半目标/链接/代码漂移确拒，不靠live修补。主树6/118、独审1/22均零子进程。[独审](../../../.cache/s06-renderer-review-20261115/REPORT.md)
- reports.ts已切执行前capture、PYTHONPATH固定副本、发布前read核指纹。live后来改变仍保已固定版本，固定副本改写仍拒发布；主树8/569、guard=[]。旧ReportRecord/schema/九冻结bytes不变；旧代码exact恢复必须捕获前后都核原指纹，不能把补捕获说成历史执行认证。[接线门禁](../../../.cache/s06-renderer-main-20261115/wire-green.json)
- v2 Node与runner四目标已CAS；主树Node7/541、guard=[]，Python22（含原14兼容）全通过。Node复用真实C1及闭包，v2只加入renderer/record/九expected；runner从本次actual主JSON生成九派生。合法主结果别名属于metadata；任何actual消失/错renderer/单derived变化都不能通过。[主树](../../../.cache/s06-report-chain-main-20261115/)
- 整体独审真实旧来源→Node v2 ZIP→真实stdlib/依赖预检→两明确mock child，四+九匹配；actual移走而expected保留仍拒、坏DOCX/precision bool拒。独审不含真实engine/拟合；Python3.12.13+14锁定包，勿称15包。最终test已显式迁移legacy/new captured，57依赖pins匹配；共享owned-source258文件前后不变，不沿用历史211计数。[独审](../../../.cache/s06-report-chain-review-20261115/REPORT.md)
- Root前端已加具体reportId的POST下载/显式exact恢复，旧C1 GET保留；ReportLinks取得实际Delivery才挂完整报告链按钮，版本切换abort/清理并重置状态。11/72过；C2 POST已接4096B/fatalUTF8/仅两key/no query/原认证/scope/固定错误；HTTP+reports limitedstrict0、Web tsc/vite build0。补充独审实际Gateway回调1/43（server/builder替身、无网络）验证六坏请求提前拒/取消与workspace变化409/不泄异常路径/C1旧GET兼容；无发现。[审查](../../../.cache/s06-report-chain-review-20261115/supplementary-http.md)。真实完整4+9及POST浏览器下载仍待，不把局部通过说成全链完成。

## 实际完整重放与Web

- A例在公开N48/beta2.5来源的owned clone调用真实createReport，实际固定renderer代码路径生成一次九文件（0fit）；未改原202文件。随后481047B/105条v2包SHA `68152dcef01928bb818a0cad889a93a7b658d7b0a11c5a902f3555bbf780f46f`在新目录真实执行：analysis1次fit+report1次派生，bootstrap及两child均exit0，四+九全部sha/bytes match。原C1包/首评不改，未放宽任何容差。[重放](../../../.cache/s06-report-chain-actual-20261115/replay/replay-result.json)
- 独立只读复核13个actual↔ZIP expected↔记录/manifest一致；N48/系数2.5，重定位仅workspaceRoot，固定输入/分析代码/renderer代码相同，原202个文件SHA零漂移，原报告record/九文件未改。生成report1、全链analysis1+report1，bootstrap另计入口，不把它说成全局Python只有2。[审计](../../../.cache/s06-report-chain-review-20261115/actual-audit.md)
- Web B例与A分开：实际用户按钮POST指定旧报告8f510…，显式exact恢复的origin=`recovered_exact_fingerprint`，498782B/SHA `de29658f335c25330bcbfe01712f50f7d68fb5bd5e72f792215e9367b74d4dae`真下载匹配预先确定包。实际bootstrap ZIP/bindings/renderer预检105条/4+9expected通过，不再启动child，不冒充B真拟合。[下载](../../../.cache/s06-report-chain-web-20261115/download.json)
- 实际HTTP：GET405/query400/recover=false400/额外path400/4097B413/坏UTF8 400/错report409；无认证401/错Origin与Host403。375px报告链按钮266px、document宽375、无alert，人工看截图。下载本身报告执行0/模型0。Native72682/Bun exit0，190当时源码/211原研究文件0漂移。[截图](../../../.cache/s06-report-chain-web-20261115/narrow-375.png)

单主结果报告链现已闭合；多模型表图继续支持，完整跨run多模型链留后续版本工作，不能静默省掉模型。DEV新增模块负控2/12、48filtered不计通过。下一S07事实/恢复主线；真实DeepSeek/科学验收仍单独，整个Goal不标完成。

三类风险：源或代码错配靠真实reader/固定清单/hash；坏归档/alias/半目标/取消与actual-vs-expected边界确拒；旧数据/报告/代码版本不被live替换。来源、严格字节重建和科学识别各自保持证据边界。
