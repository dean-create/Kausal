# S06 C1：可携带主结果复现包

2026-11-15，五候选已CAS入主树；完整Goal仍未完成。来源规格见`docs/portable-reproduction.md`。

- Node真实私有来源/历史发布绑定、固定输入/代码/读取确认/预览/四expected、300MiB与路径/链接/取消校验；主树6pass/581断言，子进程guard=[]。Python stdlib ZIP入口/依赖/克隆/固定child/四文件严格比较主树14方法通过（child均替身，不冒充数学）。[主树门禁](../../../.cache/s06-portable-main-20261115/)
- 独审真实Node→ZIP→真实bootstrap/14依赖预检→替身child四match；重复ZIP与重算outer hash后的内层确认篡改都child前拒。253历史/126独立源pins无漂移。[审查](../../../.cache/s06-portable-review-20261115/REPORT.md)
- **A包唯一真实离线重放**：243271B、53项，SHA `43fcd758274c757018fb5bfde8b82fb0caf6c8157c420b8b5c9ed58bbb07875c`；N48/beta2.5，Python bootstrap与managed child exit0，四canonical实际sha/bytes全match。固定代码来自包内，只重定位prepared.workspaceRoot，原202文件重新逐SHA核对无漂移。此处只有一次新实际拟合，真实Provider/Native0。[原始重放](../../../.cache/s06-portable-actual-20261115/replay/replay-result.json)、[独立复核](../../../.cache/s06-portable-review-20261115/supplementary-actual-audit.json)
- HTTP GET `reproduction-bundle`与Web二进制下载已接；旧`/bundle`保留，按钮改为“下载交付文件包”，新完整包明确含原始输入。错误可见、取消迟到不建URL/不点击、URL清理经独审1/9；主树新3+原7共10/67，HTTP limited strict0、Web tsc/vite build0。DEV新模块/契约/两脚本负控4/18，其余44filtered不计通过。[补充审查](../../../.cache/s06-portable-review-20261115/supplementary-report.md)
- **Web B包单独验收**：复用公开研究的owned clone，15个私有workspaceRoot定位字段按既有夹具方式重定位，真实private reader准入；原211文件不改。Ego42真点击下载261108B，SHA `799f819bdf3f8228444a3cc4862482da41c3c7eb35f78ac0d8fdaa914917d95e`，与预先确定的B包完全相同；再用实际bootstrap读53项/绑定/14依赖，未启动child。它与A是不同包，未声称B已实际拟合重放。[下载](../../../.cache/s06-portable-web-20261115/download.json)、[B预检](../../../.cache/s06-portable-web-20261115/download-preflight.json)
- B冻结CSV临时缺失时，真实界面显示缺来源/旧下载可用；仅恢复owned clone原文件后成功下载，没有重算补源。真实HTTP method405/query400、Bun客户端无认证401/错Origin403/错Host403；Node fetch的Host负控未得预期，保留工具失败，不改产品保护。[边界](../../../.cache/s06-portable-web-20261115/http-auth-bun.json)
- 375px新按钮310px、文档宽375且无alert，已人工看截图。首次截图前Root提前停服务导致其它画像读取Failed to fetch，是夹具顺序错误；保留诊断，只读view-2按“浏览器完成→停服务”顺序补验，未新下载或拟合。两次Native36278/38200 exit0、Bun exit0，188当时源码/211原文件均0漂移，报告执行/模型请求0；启动时原有解释器探测不计全局Python0。[最终窄屏](../../../.cache/s06-portable-web-20261115/view-2/narrow-375.png)

三类对抗风险：跨语言字段/路径与四产物遗漏由真实interop及CSV/preview负控检出；归档越界/重复/链接/容量与取消确拒；旧规格/原文件/下载晚返回不会被新状态覆盖。hash不代表签名/科研认证；独立Python不是OS沙箱，依赖锁不是完整跨机环境锁。

后续C2固定renderer sidecar并让报告九文件从本次matched主结果重建；C1包只覆盖主结果四产物，不把静态报告说成已重算。新表单恢复/原图查看也已Ego40只读通过：5位SE/旧3位CI恢复、1000px面板内平移/适应宽度，代码184/原211无漂移、child25159 exit0/报告执行0；SDK旧ref错误已刷新纠正。[只读证据](../../../.cache/s06-web-actual-20261115/attempt-3/)
