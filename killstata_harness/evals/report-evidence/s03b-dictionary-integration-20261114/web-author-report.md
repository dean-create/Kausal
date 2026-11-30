# S03b3 Web 字典候选

2026-11-14。只写自有候选，主树/contract/后端未编辑；后端仅复制固定依赖做组合。未commit/push/安装依赖/调用真实Provider或token/owner/私有Excel。

## 最终pin

- source：`../frozen-web-final2`，9目标（5生产、4测试）。
- 清单：`candidate-targets-final2.json`，SHA256 `1520889d45d04777c33f71d2f5649789ef15110c4b02579cfd523c55a522f843`。
- 补丁：`web-final2.patch`，SHA256 `262d379b5637f667c7ab4187cf199d1e1eef1eb3d84a9169856873db43b6568e`。
- store：`aa954ec12c2bb6c0dd7759d1bb15bdd540386efe089b94269819aef026bcd2af`。
- DataDictionary：`31a546bef6503285993b75555859bd31e92efc18b0267ca89a5da6b2d309a4f9`。
- HTTP组合manifest：`d43514fe84f41173500502617df7904269cec585a806c326353893b2e1797a40`，详情`combined-pins.json`；pure store固定`a2506705…d4dfd`。
- Root三既有文件beforeSHA及全部afterSHA在清单；最终`final2-apply-check.log`空且exit0。`final-source-verification.json`：9目标/107组合生产源0漂移、主树目标未变。

## 实现与原因

- 每张画像卡按需展开“变量含义与单位”，逐列编辑meaning/unit/observationUnit/timeBasis与7种roles；空白转null、空roles保未知，仅提交明确编辑字段，不自动补单位或实体。
- 关系先GET另一input当前owned binding/列，再选择1–3组列与same/different/unknown。展示历史binding并提示核当前版本；另一表版本变化后不沿用旧meaning。PUT省略relations保历史，显式[]清空；不会执行合并。
- GET/PUT复用现有req，保留202正文/AbortSignal/409 code；复用Root DTO，无新source=user伪造入口。
- dictionary.changed使用独立资源代次和metadata，不触files刷新/画像重算；迟到请求与旧工作区事件不提交。保存响应与自身SSE匹配，若更高revision已到则保留草稿并禁保存。
- 画像pending/卡片折叠不卸载编辑器；版本冲突、文件代次和事件gap保脏编辑，提供明确“放弃草稿并重新载入”。stale时仍可切列查看各列草稿。
- 独审实际复现resync gap后，只接现有reconnect/resync使语义资源失效并清旧metadata；files不动。整个files/profile恢复仍属S07待项。
- 所有资料/备注以React纯文本显示，select/textarea有稳定中文aria-label；不进入system或权限。

## 实际验证

- 新API/lifecycle初红2（功能缺失）。最初夹具binding别名误改与副本缺.cache目录的4环境失败保原，未改产品凑绿。
- `web-v1-unit.log`：必要新4+原files-generation4，8/32通过。
- `resync-original-red.log`：实际fresh getter在resync后仍true；最小修后`web-v2-unit.log`新5/27通过，独审相同fixture复核绿，fileCalls仍1。
- `web-v3-build.log`：Web strict与Vite构建0。Vite原module.register弃用warning单列。
- `final2-test-types.log`：新test/两个fixture/e2e严格类型0。
- `browser-light.log/json`：真实CSV/HTTP/Web 20/20、11.559秒；`browser-dark.log/json`：20/20、11.474秒，均107生产源0漂移。
- 覆盖：默认未知/双列partial/7roles/跨表双列映射/保存重开/真正并发旧revision409/更高revision SSE先到后的迟到旧200/历史binding变化/省略关系与[]清空/pending切列和折叠保稿/零模型/公开CSV原件字节不变/375键盘与无横滚/浅深axe无serious或critical/页面无脚本异常（真实409单列）。
- 40绿之后仅e2e调整截图滚到表单与ready label短等待10秒；生产字节不变，未重跑整套。90秒只留真实画像计算前置。
- 原375视口截图未包含完整表单，因此仅补拍表单元素：`dictionary-form-visual-light.json.png`、`dictionary-form-visual-dark.json.png`，3.136/3.072秒、生产源0漂移；人工已看两图，无截断/遮挡。

## 失败原证与证据修正

- `before-runtime-launcher/`：隔离副本未复制.cache/npm-codex，启动ENOENT；只链接已安装本地runtime后续跑，7个owned进程已核退出。
- `before-accessible-label/`：HTTP200/ready但精确label等待超时；`diagnostic-dom.json`证实原native label含options。`before-filled-label/`为同根因在保存值textarea的延伸；补aria-label，原断言保留，未弱化。
- `before-visual-locator/`：仅截图脚本section选择过宽4匹配；收窄到变量说明，未改生产/完整测试。
- v1清单误把三既有before写null，真实备份在source/.evidence/base且与最初before-sha一致；v1保留，v2及final均补齐。两个apply-check脚本cwd/相对路径错误原日志保留，最终绝对patch+正确主树cwd检查0。

## 对抗性审查

1. 迟到成功响应清空新草稿/跨工作区串结果：实际双列草稿+更高revision SSE先到、旧200后到仍保稿并禁保存；独立进程A→B→A旧事件无效。
2. 历史关系被当前化或同名列误认同实体：实际同名默认unknown；另一表临时上传副本变更后meaning回unknown，列编辑省略relations仍留旧binding，显式[]才清空。
3. 注入/坏输入/版本冲突绕过：实际HTML样式资料仅出现在textarea、无img执行/零模型；错误roles/错binding/job真实拒绝，服务端真409保草稿；事件gap原红已关闭。

独立审查：`/root/s03b_dictionary_integration_review`；HTTP作者`/root/s04b_snapshot_boot_impl`。使用skills：`test-driven-development`、`verification-before-completion`、`playwright`；未调用MCP。

本片可交Root精确接入。尚未接Native模型提案、研究按列/关系定点读回，也不声称全S03b或全部恢复机制完成。
