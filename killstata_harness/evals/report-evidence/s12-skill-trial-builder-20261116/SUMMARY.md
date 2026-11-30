# S12 三条件材料生成器

prepareSkillSelectionTrial已接主树：按题目完整prompt做固定元数据检索，冻结static/none/逐题retrieved产品及helper/mode、完整治理、Scope、Trial和最终manifest。只返回reviewOnly材料，不创建批准、grant或owner，不调用模型。默认计划policy复用纯构造helper，不复制sourcePaths列表。操作说明见docs/evolution-trials.md。

作者原4方法/117断言绿属于ede26e83版本；测试随后改为pythonBin解析，另一个纯读CLI正例过。Root主树正向集成1/7实际验证：无批准拒且owner不存在；另建合成批准后原Factory.prepare/openRun接受合法M及确切产品。修前与修后正例分别留日志，修后strict四入口exit0。默认policy提取原红→1/9绿。

| 可能失败方式 | 实际验证 |
| --- | --- |
| 来源/slot在末尾改变，污染旧材料或发布过期清单 | 独审确实复现两P2；Root独立原红后，新slot加空目录检查，全部current校验移到创建review目录后、写manifest前；主树1/10及独立原两例1数组断言均通过，旧材料不写、manifest不发布 |
| 用答案选技能，漏helper/mode或改变承诺范围 | 独审同prompt反向答案双夹具一致，完整helper/755模式保持，Scope随答案pin改变；必要两类2/84通过，未重作者整套 |
| 准备材料被当成批准或读到真实账/凭据 | 缺批准/3类伪批准/3错tuple真拒，既有不可读合成ledger未变；Root正向只在独立合成批准后进入原Factory；真实owner/key/Provider/Native/fit0 |

原两P2已由原审查者在6f09305a版本关闭，11 code pins前后不漂。13最终源码/说明pins见source-pins.json；原失败、修后、版本差异和独审HANDOFF均保留。Root曾在作者刷新测试pin时先复制实现，第二文件CAS拒绝；确认首文件同SHA后只补最终测试，没有覆盖他人文件或丢失原日志。

这是分阶段证据，不是全仓绿或多文件原子事务。review-only准备器无法锁住整个源码树；原Factory执行时仍每请求复核。候选隔离离线检查、candidate_comparison、真实效果、独立应用批准/CAS/启用回滚及完整Goal尚未完成。Source-03官方两批清单另已冻结待用户新准入，本片未调用真实模型。

使用skills：test-driven-development、verification-before-completion；独审另用systematic-debugging。subagents：method_package_driver、controlled_trial_review。私有原件分别在H/.cache/s12-skill-trial-builder-20261116/及s12-skill-trial-builder-review-20261116/。
