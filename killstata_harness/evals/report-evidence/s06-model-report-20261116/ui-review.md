# S06 报告刷新独立窄审

结论：本轮未发现有实证影响且值得修复的问题；不是完整 S06/科研链验收。主树只读，三文件前后 SHA 均匹配 Root 给定值。

- 范围：当前 store/ReportExport、SPEC/HANDOFF、现有 API 调用边界；不扩审后端/public contract。
- 自有测试：`bun --no-env-file test ./.cache/s06-report-refresh-review-20261116/report-refresh.review.test.ts`；一次执行 **2 pass / 0 fail / 36 expect**，日志 target.log；未重跑作者六例或旧绿。
- 使用当前真实 store + ReportExport、项目 React dispatcher 模式；本测试接入 useSyncExternalStore 订阅通知并按 commit cleanup-before-setup 顺序驱动，API 全为有限合成替身，fetch 为毒丸。不是实际 React DOM/浏览器证据。

对抗场景和实际结果：
1. 错误工作区/线程/交付回包可能污染列表：逐项注入三种错误归属，均拒回填，保留有效已选版本与标题编辑，错误不显示合成 PRIVATE_WRONG 内容；同线程 failed/interrupted 完成重读，其他线程完成不重读。
2. 同线程只换交付可能让旧 POST/GET 穿透 ABA：A→B→A 后旧 GET/旧 POST 均不回填；旧 POST signal 被取消，新 scope 表单可用。
3. 自动完成刷新可能取消后续用户 POST 或用旧空列表抹掉新记录：用户 POST signal 保持未取消，成功后旧 GET signal 已取消，随后空回包不抹掉新记录；自动事件未产生额外 POST。

静态边界：缓存失效标签沿用 typed turn.completed；组件数据来自原 GET reports，未将完成数当报告事实。原 API/HTTP/public event 未新增。GET 与 POST 控制器分开，POST 回包同样校验三个归属字段。新逻辑未引入凭据读取或规则/数据提升为权限。

未验：实际 React DOM 调度、浏览器自动刷新/布局/浅深色/下载、Native/Provider/Python/科研正确性；浏览器由 Root 单独验。本轮这些调用均 0；无 owner/key 或旧研究数据访问，无安装、commit/push 或生产代码修改。

产物：before-pins.json、after-pins.json、report-refresh.review.test.ts、target.log。

使用 skill：verification-before-completion。未调用 MCP 或新 subagent。
