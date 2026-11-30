# S06 论文表图与固定导出（进行中）

2026-11-15。Office、报告核心与Gateway派生服务已CAS入主树；固定CLI/HTTP/原repro/Web已有实际导出证据。完整研究执行包仍待，不称整个S06或Goal完成。

- Office：同A1表数据→DOCX/XLSX bytes，实际库读回、逐cell来源与原值/显示值区分、公式文本/XML/超长输入拒绝，固定核心时间和ZIP元数据。独审短组合无待修；[作者7方法/48子测试与三库146来源](../../../.cache/s06-office-render-20261115/REPORT.md)、[独审](../../../.cache/s06-office-review-20261115/REPORT.md)。
- Root主树Office+A1+bytes+CLI文件合同一次25方法全通过。旧全局sys.modules守卫被Office预导入numpy触发的原失败保留；守卫改为本次核心import/reload实际禁止科学库，并证明numpy导入会被拒，不屏蔽Office库。[主树日志](../../../.cache/s06-office-main-20261115/gate.log)
- 报告：同raw→九格式/系数图/来源清单，实际CI且不从SE补算区间；显式unknown/模型角色、调用方解释未经独立核验、静态本地SVG。主树7方法通过；三库19行/146来源/9点已由作者实际核对，两次同bytes、排版变动不改源。[作者](../../../.cache/s06-report-core-20261115/REPORT.md)、[主树](../../../.cache/s06-report-main-20261115/gate.log)
- 固定CLI：仅同workspace/exportUUID路径、固定来源名/sha/bytes、八模型上限与九固定输出，原目录不覆盖。独审一次真实CLI exit0，九hash/4图点/来源读回；独立坏bytes、祖先链接、请求变更、旧输出重跑均拒。两次解释器/拟合0。[独审](../../../.cache/s06-report-cli-review-20261115/REPORT.md)
- Web已写交付卡模型选择/顺序/角色/表头/精度/SE-CI/星号、解释/局限、版本/图预览/格式下载；初始SSR/API 4/34与src tsc0。独审复现报告Markdown相对图错误解析到SPA根路径，已以报告专用资源白名单修复；永久回归合法图与外链/越界/__proto__，最新5/42通过。[原红](../../../.cache/s06-report-web-review-20261115/preview-image-red.log)、[测试](../../../.cache/s06-web-integration-20261115/)

三类失败边界：错列/来源靠原ID+SHA+pointer核对；公式/HTML/SVG/XML注入与非法结构确拒；时间/ZIP及排版变化靠同bytes/源不变核对。来源不等于科研认证。Office按指定openpyxl会导入numpy，所有本片拟合/模型/Provider均0；没有浏览器或文档视觉验收声明。

## 主树与实际Web

- 服务主树7pass/518断言、双子进程guard零尝试，HTTP与依赖limited strict0；[主树](../../../.cache/s06-service-main-20261115/)、[独审1/9](../../../.cache/s06-report-service-review-20261115/REPORT.md)。DEV新增reports及实际运行常量契约，专门两负控2/10、其余42filtered不计通过。
- Ego39实际从公开研究的隔离克隆恢复旧对话；只修改克隆SQLite的rollout_path索引，历史研究内容/原记录不重写。首CI3位与次SE5位两次原repro固定Python成功，均N48/beta2500.0000000000005、同源SHA，逐来源40/39指针可反查；原输入/估计未重新运行。实际Word38302B、Excel9612B、ZIP52866B浏览器下载均匹配私有九文件；ZIP十条含record，全部hash核对。[原始审计](../../../.cache/s06-web-actual-20261115/attempt-2/audit.json)
- 原live输出在克隆内实际从beta2500改1234后，旧Word重新HTTP读取hash仍为原值；首次写因复制产物0444而EACCES，保留基线，明确仅对自有克隆chmod后才实际改写并复核，不把首次基线当变更后证明。坏字段/query/穿越真实HTTP均400，未触发导出。
- Markdown正文图实际加载当前report ID的受保护地址；375px浅/深截图与DOM都核实viewport/scrollWidth=375、可见卡310px，真实图加载。最早文件名light-375实际1200/dark、一次测了隐藏桌面卡宽0，均保留但不作为窄屏/浅色证据；最终使用`light/dark-verified-375.png`及对应DOM，已人工看图。[截图目录](../../../.cache/s06-web-actual-20261115/attempt-2/)
- 首次启动夹具漏KILLSTATA_RUNTIME_DIR，沙箱Python启动exit71、无发布；未改产品权限，补正确运行目录后正常。失败与配置保留。共观察到报告repro命令3次（失败1/成功2），另有原pythonReadRoots准备探测，未对全局Python作精确总数声明。假上游模型POST0，拟合0；Native15147/15748均exit0，Bun均退出，Ego39已finish；183个当时源码/211原研究文件0漂移。[失败](../../../.cache/s06-web-actual-20261115/diagnosis.json)、[正常退出](../../../.cache/s06-web-actual-20261115/attempt-2/RESULT.json)

## 实际使用后的两处体验修复

预览返回后表单回默认值、系数图缩略小字难读已定位：新增按report归属/完整候选恢复排版与模型顺序，切换版本也恢复；报告SVG可切1000px原图尺寸并在面板内滚动，URL/下载与普通图片行为不变。真实场景后的原红与首测试变量同名错误分别保留；最新主树7/51、Web tsc+vite build0，独审1/8无发现。[独审](../../../.cache/s06-report-web-review-20261115/usability-report.md)、[最新门禁](../../../.cache/s06-web-integration-20261115/usability-green.json)。这两处更新晚于上述183源实际浏览器pin，仍需只读旧两record验证；不要把旧截图当新UI已经验证。

下一步只读复用旧两record验新UI（不新导出/不拟合），再完整研究执行包。现表图派生包不含原始数据/环境；旧发行、旧首评和真实Provider账不改。
