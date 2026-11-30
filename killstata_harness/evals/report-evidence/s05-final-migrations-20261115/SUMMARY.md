# S05 演示与旧夹具迁移

2026-11-15，主树已应用；不是全套门禁或真实Provider验收。

- DEV测试夹具补`data-changes/data-change-card`及对应缺失/变化负控，原合法入口`assets_unavailable`已复现；主树42pass/223断言。生产身份清单未放宽。[日志](../../../.cache/dev-fixture-fix-20261115/targeted-green.log)
- 合法predictors/outcomes别名被JSON对象排序误拒：原实际preview已保存，按经验证的计划refs重算来源顺序后，主树6pass/205断言。独审再验合法别名与篡改2pass/115断言、原raw不变、新Python0。[原红](../../../.cache/preview-alias-order-20261115/original-red.log) / [审查](../../../.cache/s05-policy-alias-review-20261115/REPORT.md)
- ledger/snapshot/managed-delivery三测试及专用helper完成CAS应用。原13controls、物理63/统计126、210→200及具体拒绝断言保留；自由估计旧测试改为过程核对，真实publisher仍拒旧来源。主树冻结47pass/421断言，Python阻断attempts=[]，Native8173 exit0/本机假请求18。[主树复核](../../../.cache/policy-fixture-migration-20261115/main-frozen.log) / [作者账](../../../.cache/policy-fixture-migration-20261115/REPORT.md)
- record-demo两文件已CAS。新录制实际一次完整确认→受管运行→四canonical产物正式交付/clone全match，N48/beta2.5；正常链4假请求/2拟合，所有已知进程已退出。含失败启动的作者总Python7/拟合2另记；Root别名preview1不混入该账。旧15公开资产未覆盖。[作者证据](../../../.cache/demo-managed-migration-20261115/REPORT.md)
- Root仅复用实际新录制，在主树29pass/179断言，子进程0/无新估计；原v1播放器/发行检查/API只读负控继续通过。[主树门禁](../../../.cache/demo-main-integration-20261115/gate.log) / [独审3/60](../../../.cache/demo-managed-review-20261115/REPORT.md)
- no-legacy扫描原先进入生成证据中的故意坏链接，后又暴露旧测试生成的`.managed-input-fixtures`坏链接。只排除确定的根级生成目录和evals运行证据，当前产品源码/配置继续扫描；2pass/2断言，合成旧引用确实被检出。未删除旧证据或链接。

三类对抗核对：前置来源拒绝不能掩盖具体诊断（正控+具体负控）；不能缩小场景或混淆物理/统计N（原13控制项等不变）；不能用新别名排序或演示自动确认绕过来源/整卡边界（原坏输入继续拒绝）。独审报告列出实际范围。

最新完整TS仍是历史误调用901pass/2skip/76fail，未重跑整套；以上只声明定向结果，其余tmp边界、h4/agent旧断言与uv环境失败待分片，不阻S06开发。真实Provider0，私有Excel未运行；科研/DeepSeek主链与当前源码发行均未验收。

当前继续S06：纯DOCX/XLSX与表图报告候选并行开发，接着固定导出/Gateway/Web。没有commit/push/发布，未改Codex/旧Core/真实凭据或权限档案。
