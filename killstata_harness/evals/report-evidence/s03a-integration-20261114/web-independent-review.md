# S03a Web v3独立审查

2026-11-14。结论：已固定UI v3未发现剩余明确实害、值得阻断的问题，可由Root核beforeSHA后串行接入。只对应本报告九目标，不替代Gateway完整合并门禁或Root主树/Web实际验收。仅写本独审cache，未改主树、作者副本或公共contract，未读token/真实owner、私有Excel或调用Provider/安装依赖。

## 精确范围

- 最终patch SHA `7ba3ce52e12d64290f6a584c0b245296f25134dca9b097779be85f2fb4f9d10d`，cwd Harness、strip0，九目标见evidence/pinned-candidate-v3.json。
- 固定源取作者frozen-ui-v1→v2→v3，未审其活动浏览器source。v3四个生产目标与已执行v2完全同字节，仅新测试类型与新e2e启动期错误收口；63固定源最终前后0漂移，Root九目标仍与beforeSHA匹配。
- v1审查断点已保REPORT-v1.md及原13通过/2业务红日志。Root/其它窗口API、store、读取确认、公共contract均只读。

## 实害关闭与fresh证据

两项独立实际业务红：1,000,001总行及抽样分母被取整成1,000,000；binding无确认文件却接受confirmedByUser=true并可展示人确认。v2只以safe integer精确格式化、读取确认及fullReadRows绑定修正；新固定副本原两红转绿，作者14＋独立3共17通过/138断言、0.104秒。xlsm漏支持由父代理指出，源码正则已与后端格式一致，作者保真实浏览器原红→绿；本审查不把读取其日志冒称独立实跑。

生产strict exit0。额外含新tests strict发现作者ready()返回union过宽与fetch mock缺preconnect的类型错误，原exit2日志保留；v3仅类型narrow/cast/参数标注后，含新tests严格编译exit0。对两版实际测试经TypeScript去类型后的JS逐字节相同，所以不重复无变化的广绿色单测。

初次review配置放Root层导致vite/client解析失败已单列保types-v2.log，随后按apps/web实际配置解析并启用JSON fixture，未安装任何依赖；不归因为产品错误。精确argv/cwd/白名单env/退出码均在evidence/*-v2.json及types-v3.json。

## 三类对抗

1. **迟到响应、重复timer或错误来源串线。** 原作者同job串行轮询/关闭AbortSignal/代次失效/错workspace-name-job-source-readSpec/failed停止/demo0fetch等同组通过；独立A→B→A后旧timer不再fetch，只有pending一次提交。组件每await由watch检查fresh getter，只有当前请求写view/job。
2. **抽样、精度或确认标记误升。** 独立百万级计数原红已关闭，safe integers不再受六有效位限制；sample显示n/N且不出全表唯一证明，矛盾确认标记及fullReadRows不符在ready前拒绝。列值注入仅React转义、路径经tidyPaths，来源仍未独立核对，不授变量/单位或处理权限。
3. **测试筛掉真正错误或隐藏新展开态。** Gallery只在原SECTIONS加入新状态，旧检查、0.30%阈值、375整页比较均保留，无视觉图改动。专属新UI e2e实际展开数据画像本区所有summary含长列/诊断后axe/375；旧Gallery基线若因新增整页高度变化，仍须Root人工检查后处理，不能用已有小片绿跳过。

新e2e 409分类精确限制console文字、同文件URL及已验证response.body.code=inputs_unconfirmed；v2监听晚于launchApp的启动期遗漏已在v3用startupErrors原样并回。独立执行从实际v3脚本AST取出的判定式：仅已验证409通过，启动错误、页面脚本错误、不同URL409、同URL500四反例均拒，合计5/5；不泛化屏蔽所有409或console异常。

## 浏览器证据边界

本审查未另开浏览器或重复四套已绿脚本；已独立读取并归档作者完整argv/退出码和raw log：v3受影响真实浅色21/21（18.584秒），生产字节同v2的真实深色21/21、UI fixture浅深各13/13，包含xlsm、CSV48/50、Excel确认、真实工具侧Python0模型请求、375键盘/axe与新details展开。记录在evidence/author-browser-observed。父代理另实际查看两张375展开截图。这里不将作者执行改称独立浏览器验收。

Gateway完整合并EISDIR仍由Root独立归因；本UI结论不声称它通过，也不以固定组合的小片浏览器绿替代全Gate。Root实际应用后的组合源码与浏览器仍需自己的证据。

最终机器摘要evidence/FINAL.json，63源后核source-after-final.json；本scope问题已收口，不扩旧store/reader或无关风格检查。

使用skills：requesting-code-review、verification-before-completion、systematic-debugging；subagent s03a_web_review。记忆仅复用已复现/源码确认/未验证分层，当前判断均来自本次固定源码和运行。
