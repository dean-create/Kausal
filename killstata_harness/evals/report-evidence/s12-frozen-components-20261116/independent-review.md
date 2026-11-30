# S12 A/B 三类独审收口

本片范围内无待修复finding；Root提出的历史policy待验点已实证P2并最小修闭合。数据记录、哈希、资格声明与产品ref均不构成Trial/Eval/Apply或真实RCA/来源认证，本片没有这些控制链的完成结论。

## 三类与实际证据

1. **私有代读/资格/漂移**：A合成Start保留原finding unknown/false，独立声明Pin按闭字段绑定；合法其它Start可读仅为数据。3个read API对非canonical私有Pin均在Reader前拒（read调用0）。错qualification报告绑定、extra passed真拒；live基hash变更拒新candidate，历史Start仍读，失败ordinal不可重用。
2. **objects/slot/历史**：live draft/target/report改变后冻结target/rationale仍按objects读；坏object真拒，不fallback。两线程在独占ordinal前同步，2并发只1成功，另record_exists；下一slot坏rationale失败后修正仍不能复用。并发动态验证为两线程，未声称额外跨进程批次。
   policy红：只增加records.PROTECTED，原Start/Candidate读均record_invalid。修后同原history场景通过：Start/Candidate/content保持冻bytes；当前新freeze仍拒旧gov，当前roots下extra approval/越界file也拒。历史≠当前就绪；原红保留。
3. **产品模式/隔离**：B真实none/static/retrieved文件与完整helper/resource/exec mode；同files同digest，none不需skills存在。写入期间caller换kind/names仍守原选择、不读未选trap。old/new/oldRef rollback 3 workspace，真实prepareCodexHome纯IO重物化6次，live/派生毒化后各守本地版本；badref未发布、fallback0/child0。Python元数据查询替身化，未启动产品或Hook。

## 运行按版本分列

- B：product/independent-initial.log，**2 pass/55 assertions**，15 pins稳定；未跑作者7。
- A初版ada95519…：records/independent-initial.log，**4场景通过**，17 pins稳定；未跑作者21/Root组合。
- Root新增policy边界在原test_c单独实红：records/HISTORY-policy-red.log，run-p7gw0234/；没有第5个A场景。
- A修后094a8638…：**仅test_c 1 pass/exit0**，records/HISTORY-policy-fixed.log / run-mk4_wkzr/；其他3/A、2/B和原Gov2绿未重跑。不把多版记录拼成一次修后整套绿色。
- `engine/python` 只新增1条合成断言：product/ENGINE-PYTHON.log / ENGINE-PYTHON-EVIDENCE.json，完整record和旧fingerprint均因改字节失效。前版治理2绿及旧4 pins保留在governance/HANDOFF，仅截至该版，不升级为新策略证据。

最终17 MAIN-PINS-02逐项currentDrift=[]，history运行前后相同；对初版仅records产品/新回归test两文件变，见FINAL-PINS-VALIDATION.json。原源/红/metadata均未覆写。

A/B阶段共4个开发者Python进程（engine断言1、A初验1、policy红1、修后1）；前版治理额外2场景另1进程。B重物化自身Python0；Native/Provider/科研fit/真实owner/key/holdout/check/apply全部0。显式写入仅自有cache，主树修复均由Root CAS。

沿用skills：systematic-debugging、verification-before-completion。
