# S07 A：研究事实面板实际浏览器验收

2026-11-15，当前源码154 pins；实际Gateway + Native 0.166.0冷读取旧owned thread，Ego TaskSpace47。仅只读验收，不新增模型回合或分析。

- 桌面打开“研究事实”，会话原记录、原user message、指令snapshot和来源索引可见；不存在的规格/输入/结果/交付及usage明确unknown。
- 点击原thread指令与product记录；真实页面显示全文SHA。product显示1277字符，Node独立SHA与页面一致。thread记录3600字符，短夹具未出现“下一段”，本次不冒充长分页浏览器验收。
- 375px实际打开移动modal、刷新事实，document/dialog均375px，无alert、无页面横向溢出；刷新截点18d89e2204ec19f3未变。截图已实际查看。
- 对抗边界：缺失来源没有变为已确认；显示文本哈希匹配；只读调用未执行/写原事实。模型调用0、执行拒绝守卫命中0、154源码pins和13受保护事实文件0漂移。
- Native96628 exit0、Bun96521 exit0、SSE/Gateway/adapter/假上游关闭，TaskSpace47 finish。

原始证据：`.cache/s07-state-web-20261115/{server.ts,before.json,desktop-dom.json,visible-text-hash.json,product-first.json,mobile-panel.json,mobile-refresh.json,mobile-panel.png,RESULT.json}`。state.json为私有一次启动链接，不分发。原Native首评与真实Provider账未改变。本片无产品代码变更。
