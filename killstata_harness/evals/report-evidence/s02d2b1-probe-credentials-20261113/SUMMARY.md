# S02d2b1 私有凭据捕获实际应用

settings新增自检专用metadata/capture：metadata只有availability/configured/source/generation，capture才额外返回本次key；env代次绑定provider/来源名/boot，文件代次来自同FD稳定stat，不含keyhash/路径。文件仅64KiB、普通0600单链接、UTF8/JSON全字符串值；改写/替换/坏文件拒绝且不修补。普通settings原函数逐字保留，不接HTTP/Worker/controller。

29候选pin与11基线先核后精确应用两文件，SHA见actual-apply.json。独审及实际纯回归均49/0/402，strict types0；实际原settings完整Gateway文件10/0/41，真实Codex＋假上游，2.829秒；42相关源码/测试前后0漂移，命令/环境/退出码见actual-SUMMARY.json。真实Provider0、真实凭据读取0。

首轮完整Gateway检查的隔离PATH漏带Node，npm开发版Codex shebang报env: node: No such file or directory；中断的原日志、-2退出和诊断在before-node-path/。只把已有/opt/homebrew/bin加入该测试进程PATH后完整10项通过，源码/断言/超时未改。候选文档中的“Gateway13”是此前预估误数，当前原文件实际10项，无删/跳测试凑数。发行物的Bun wrapper不因此改动。

三类对抗：metadata序列化不含key且env优先/boot与轮换代次正确；真实inode改写和最终路径替换均拒绝且FD关闭，隔离删除finalpath guard确定1红；坏类型/UTF8/超限/权限/链接与I/O错误保原字节/模式。候选原红、路径变异与类型记录在candidate/；独审结论independent-verification-summary.json。

这是后端私有捕获基础，不代表旧自检已能随凭据切换失效；运行bundle/Codex身份、目标绑定、合成Worker和Web仍待后续。无secret缓存/持久化，env同boot热改不承诺失效；不认证凭据有效性。执行s02_budget_design/root，独审usage_lifecycle_review；技能test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。未commit/push/发布。
