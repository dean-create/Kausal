# 上传完成前禁止发送

生产改动仅`apps/web/src/components/Composer.tsx`三处：submit拒绝`uploading.length`非零，发送/补充按钮同步禁用，placeholder提示“正在上传数据，完成后即可发送”。不改store、HTTP API、上传状态、后端校验或launcher；用户草稿不会被本次拒绝清空。

## 复现与验证

- 原版真实浏览器反例：`red-complete.log`，**7/15失败**。两spinner时按钮可用、Enter创建研究、草稿丢失，全部完成后产生多余研究/模型请求。首轮`red.log`另有测试脚本`waitForFunction`受CSP unsafe-eval拒绝的准备问题，保留，不当作产品失败。
- 修后：`green.log`，**15/15通过**。命令：`CHROME_PATH=<现有managed Chromium> SHOTS=<本目录>/green-shots bun --no-env-file apps/web/e2e/upload-pending.e2e.ts`。
- `build-green.log`：`bun --no-env-file run build:web`退出0，含Web TypeScript检查与Vite构建。保留既有Node DEP0205弃用提示，无构建错误。
- 新测试沿用`launchApp`的真实Gateway、真实Codex与本地假上游。页面内`DataTransfer`构造内存`File`，触发隐藏input的真实`change`事件；只把`window.fetch`的上传发送时点挂起，release后使用原fetch走实际`/files/inputs`路由，不伪造上传响应。
- 两次上传确实201，服务器输入目录的两个CSV字节与内存夹具相同；完成上传后的研究请求202，**1次turn请求、1次假模型请求**。真实Provider调用为0。

## 三类失败路径

1. **按钮禁用但Enter漏过**：同时检查按钮disabled及Enter后没有threads/turns/steer POST、没有模型请求、草稿原字节保留；原版明确失败，修后通过。
2. **只完成首文件就提前解锁**：两个文件顺序上传，先仅release首文件；第二个仍spinner时继续禁用，Enter仍不能发请求，草稿保留。修后通过。
3. **全部完成后永久锁死或重复发送**：release第二文件，确认上传201/落盘字节后按钮恢复；点击受理202且仅1次turn/模型请求，成功后草稿清空，页面无脚本错误。修后通过。

截图：根目录`upload-pending.png`/`upload-complete.png`为红版，`green-shots/`为修后；主线程原始`../s01-install-local-20261113/cli-web-upload-pending.png`未改动。已视觉检查修后pending截图，两文件spinner及禁用发送按钮可见。

## 范围与冻结

- macOS现有Chromium；测试注入gate沿用其他e2e的`launchApp({bypassCSP:true})`，没有修改产品CSP，不证明CSP本身验收通过。主线程重建发行物后在原安全策略下做Web可见验收。
- 原Ego文件桥接/File.arrayBuffer超时未定位，本切片不宣称修复该传输问题。
- Composer SHA256：`2f2e57b06f9e8a65a1e694f53dea1d701eac4dbb3e9c83802963b01e70818684`。
- 新e2e SHA256：`746f882a21421003730bd460acaf1fdb852ec9c3b6ceede745d2d21c8db53891`。
- 已冻结上述两文件，未commit/push；PLAN/PROGRESS与发行物整合由主线程更新。

使用技能：`test-driven-development`、`systematic-debugging`、`playwright`、`verification-before-completion`。未新增subagent或使用MCP。
