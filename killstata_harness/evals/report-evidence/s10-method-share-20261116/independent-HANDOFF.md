# S10 方法包分享独立审查

结论：本次三类必要覆盖无已实证待修 finding。主树及公共 contract 只读，所有新增文件和合成数据仅在本目录；未跑作者整套、前片测试或全仓门禁。

- Store 与旁文件：包外私有 qualification 文件和研究输入 canary 不进入 bundle；完整资源名单和 raw SHA 精确一致。在真实 snapshot 的 method.py readSync 成功后新增版本内旁文件，有真实 injected witness，最终 method_unavailable 拒绝，错误不泄露内容，原 manifest 字节不变。
- HTTP 与取消：请求起始前取消、真实 Store 读取期间取消均409/no-store，分别确证没有到 Store 与已到 Store；使用 Unicode 转义重复 expectedSHA256 真拒400。上述两方法共23断言通过。原 HTTP Host/Origin/cookie 防线还用 http.ts 的真实 fetch/authed 函数体作 VM 验证：缺 Origin、非回环 peer、伪 cookie 均在进入 share handler 前拒绝；合法请求对照200。该专项1方法/9断言通过，使用真实 Request/Response/share handler，但没有启动 Gateway/TCP/Native。
- UI：独立3方法/24断言通过。版本 A→B→A 后旧 export 被 abort且0Blob，错误 contentHash 的预览没有下载按钮；export 的 crypto.subtle.digest 真实挂起后切 demo，不需要先 render 才阻止迟到 Blob。合法下载只预览一次/导出一次，Blob 的完整 UTF-8 字节及长度逐字节等于刚预览的 JSON+换行；下载响应改变资源则0Blob、清预览、无自动重试。

日志分列，不拼成一次同源全绿：

1. store-http-first.log：前两方法通过，共23有效断言；第三方法的审查 wrapper 直接执行 TS 非空断言，SyntaxError，尚未触发权限判断。原日志共24 expect 含该方法已经通过的入口定位断言。
2. 仅把审查 wrapper 改用已有 Bun.Transpiler 后，gateway-guard-fixed.log 专项1/9通过，不重前两绿色方法。未改产品源码。
3. ui-first.log：cache 下 React package resolution 失败，0方法执行，不计产品发现。只让审查 helper 解析到 apps/web 现有的相同 React/ReactDOM 模块；没有安装依赖。ui-resolved.log 为3/24通过。

三个失败方式及对应证据为：包外材料混入或读中变化（store-observation.json）、错误权限或取消仍交付（http-cancel-observations.json、gateway-guard-observations.json）、迟到 UI 产生错版本/错字节 Blob（ui-observations.json）。均保留明确拒错或正向字节对照，未将源码假设报告为缺陷。

source-pins.initial.json 与 source-pins.final.json 的6个初始目标 SHA 相同，0漂移。最终另固定真实 method-package contract、http guard、config、method-check-records 与当前作者 UI 测试 SHA；这些是补充当前 pins，没有冒称存在初始对照。作者补真正 unmount 的测试未被本审查当作证据，本审查也不依赖其标题。

本片0 Native/Provider/Python/科学 fit、0真实 owner/token.md/凭据读取；未创建模型客户端、服务或长期进程。Store测试只保存本地合成方法数据，不执行毒丸代码。UI为 React hook/静态渲染 harness，不能代替真实浏览器375px和原生下载验收。

命令 cwd 为 Harness：`bun --no-env-file test ./.cache/s10-method-share-review-20261116/store-http.test.ts`（原始分段结果见上）；权限修正专项加 `-t 'independent unchanged gateway guard'`；UI为 `bun --no-env-file test ./.cache/s10-method-share-review-20261116/ui-boundaries.test.ts`。

使用 skill：verification-before-completion、systematic-debugging。未新增 subagent 或调用 MCP。
