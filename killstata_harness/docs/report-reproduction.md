# S06 C2：固定报告派生链

已实现（C2 报告派生与分析四项+报告九项 13/13 离线逐字节重放已验，见 `evals/report-evidence/s06-report-chain-20261115/` 与 `evals/report-evidence/phase4-clean-install-20261122/`）。C1旧ZIP/v1和主结果包语义保留。公共manifest v2与renderer描述由Root维护于`packages/contract/src/portable-repro.ts`。先做单一已重放主结果报告，不能静默遗漏其它模型。

## 固定renderer

`report-renderer.ts`私有服务：`captureReportRenderer(w,id,engineRoot,origin="captured_before_execution")`、`readReportRenderer(w,id)`。返回`PortableReportRenderer & {codeRoot:string}`；实际序列化sidecar只含PortableReportRenderer字段。

- 代码固定于`inputs/.ks-reports/<id>/code`，私有描述于`codex-home/harness-reports/<id>/renderer.json`；不改变旧ReportRecord/schema。代码集合/digest与`fingerprintManagedCode`一致，逐文件SHA/bytes/0444、源与副本前后校验，无链接或额外文件。复用新只读`inventoryManagedCode(engineRoot)->{digest,files}`，Root先在managed-code中提取原fingerprint读取，不改变摘要算法或旧managed代码合同。
- 新createReport在执行前capture，exec PYTHONPATH指固定副本；发布前read校验该副本，live实现后来变化不改已固定版本。Python/原工作区/请求/数据/取消仍按原规则检查，原report ID/九输出不变。
- 旧报告仅在原rendererFingerprint完全等于当前实现时，显式调用capture(origin=recovered_exact_fingerprint)补快照；代码漂移则拒完整链，旧报告下载不动。补捕获不证明历史执行用了该副本，不改原record或九产物。
- 已存在有效sidecar同ID幂等读回；已有坏/不完整目标不覆盖，不把损坏当legacy无来源。失败仍可用原表图包；重新生成会取得新report UUID。没有OS沙箱或科学认证声明。

## v2包与准入

新增`buildReportPortableBundle(w,deliveryId,reportId,scope)`，Root接POST `/deliveries/:id/report-reproduction-bundle`，JSON仅`{reportId,recoverExactRenderer:true}`，由“完整复现包（含此报告与原始输入）”按钮显式选择这份报告；不自动挑最新版本。C1 GET/query规则不放宽。

- 先真实C1准入及四expected。readReport/readReportFile稳定核已选report属于同workspace/delivery；模型数组必须恰一项、路径为该delivery.mainResult且SHA/bytes等于C1主JSON。其他模型拒完整链，原多模型表图导出保留。
- C1构建结果新增私有`assertCurrent()`闭包（不序列化进ZIP/HTTP），C2在组装与压缩前后调用原来源校验；不重复实现私有来源验证，不重复压缩C1包。
- 原C1 source/code与renderer独立，不能把新report模块塞入旧analysis代码再沿用旧digest。打包前后校来源、sidecar、模型、record/九expected，取消或漂移不返回成功包；无模型/分析执行。
- v2只新增`report`头及`report/record.json`、`report/renderer-manifest.json`（metadata）、`report/code/<files>`（renderer）、`report/expected/<九固定名>`（derived）。不打包可供阶段偷用的report model输入；必须来自本次analysis actual主JSON。
- renderer各代码限额沿C1，九expected沿报告单16MiB/总64MiB；整个ZIP与实际解压总量仍300MiB/4096条。版本1允许的文件集合不扩大；v2额外集合须逐字段、ID/digest/用途严格核。

## 离线执行

沿现stdlib bootstrap增加version2分支；version1行为不改，不新增研究状态机。

1. ZIP/源/spec/code/renderer/record/所有hash先校，report id/rendererFingerprint/origin与头及sidecar一致；model必须绑定analysis主JSON，caller role只作排版。
2. C1四文件实际strict match后，从本次`actual_root/model.result.json`稳定读hash；缺失/执行后改写必须拒，不准从expected或旧报告输入补源。
3. 在同一新workspace摆`inputs/.ks-reports/<reportId>/model-0.json`与request.json，模型原ID/标签/角色及六options完全保留，renderer代码固定在该report/code；主结果SHA必须等于原record.model SHA。
4. 固定原report_export argv、renderer PYTHONPATH及自有env；仅repro/report-<id>/files可写，父目录按该入口合同预建。检查renderer lock与本次环境；依赖冲突拒，不自动装或推测历史环境。
5. 九个actual文件逐sha/bytes比较，所有固定输入/代码/source均不变。结果分列analysis四项与report九项，v2也只有全部match才strict_bytes_match/exit0；失败保过程，不改旧expected或产品记录。

## 验收顺序

- snapshot正负控：执行确指固定代码；live改变后读旧sidecar不变；错ID/hash/祖先链接/半成品拒；旧exact恢复与漂移拒，不改原record。
- v2 Node包/runner互通：单主结果正控，错delivery/多模型/错modelSHA/缺renderer与request选项篡改确拒；v1旧14合同仍过。analysis匹配后删除/改actual主文件、同时保expected，报告阶段必须拒；对应偷读expected的变异应失败。
- 定向/独审后只安排一次必要的C2完整真实重放（四analysis+九derived），用于验证新增编排；这不是重复C1绿色门禁，新增真实拟合1/模型0，原C1首评保留。报告排版固定/来源与真实下载另核，不放宽任何数值容差。

旧report环境未被完整观测时保持未知，锁仅是声明。严格九字节再生成通过只证明本次重建相同，不回授历史执行认证或研究识别。
