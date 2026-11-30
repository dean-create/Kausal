# S12 A/B：受控实验的冻结组件

2026-11-16。组件已接主树，A/B三类独审完成，范围内无待修发现；不是完整S12、真实评测批准、候选应用批准或效果验收。真实Provider/Native/研究fit/owner-key访问均0。

## 已接行为

- Start固定报告/问题、独立Qualification证据Pin、baseProduct标识、治理记录及允许目标/hash/容量；Qualification是受信控制端声明，哈希不认证人或实际RCA。原mine unknown/false不自授资格，不改旧mine/gate语义。
- Candidate只读固定drafts/<exp>/<candidate>允许正文/rationale，Start与Candidate各冻objects原bytes，私有目录/文件只读/最后独占manifest。ordinal 1..N单独slot，失败保留占位、不可覆盖；历史只读冻对象，草稿/源后来变化不改历史；新freeze重新核live pins及目标原hash。此数据层不认证整产品/治理树，也不授运行或应用权限。
- captureProductSnapshot可选none/static/retrieved，默认static保持原v1 manifest/digest。retrieved复制整技能目录含helpers/modes，名单固定后不借caller后续变动；空retrieved可与none同bytes/digest，条件标签由Trial另管。
- createWorkspace私有函数可接受确切product ref，仅新workspace clone，不回退live；旧workspace/线程不改签。rollback组件为明确oldRef创建另一个workspace。未开放HTTP任意目录参数，也未接真实Trial权限。
- 显式ROOT治理capture/assert复用严格FD Reader，记录完整64SHA/bytes、确定性inventory并复核，拒链接/硬链接/特殊文件/变更/额外字段；按既有gate排除node_modules/__pycache__，不认证运行依赖或权限。Root/数据和canonical metadata限额明确，不扫描真实holdout。
- 实际runner_bridge从engine/python加载方法；旧保护tuple漏该目录，合成变更原红后仅加engine/python闭合。旧S11 C的14pins保留当时版本，不借后续变更改签。

## 当前证据

Root records主树22pass（作者21+实际Gov→Start→Candidate→历史可读/当前源失效组合1）；product主树7pass/84断言，strict3根230源/0错误。前端/HTTP未改，无新增Web或Native验收，不重复旧绿色整套。

作者A21新例最初使用旧治理常量，engine/python更新后只重受影响2例；Root22使用当前依赖。作者B保留6红/1旧兼容通过→7绿/84、类型初失败→窄修、名单自定义map原红→Array.from修后窄绿；原默认886B manifest改前改后SHA相同，不只比较新默认与新static。

Root治理初次系统Python缺pytest，改用已有受管Python3.12 -I -B，无安装；缺模块原红→初14过；新增两项存储边界原红→最小补限→受影响3过；engine/python遗漏另1红→tuple最小修→受影响2过，其他绿色不重复。全部为合成ROOT，期间仅用rg/stat核实际依赖路径及体量，未读取真实holdout内容。

治理捕获先前独立两场景通过，4旧pins当时不漂；后续engine/python新路径已用一条合成断言独立验证，A初四场景通过、B2pass/55断言，未重作者绿色。原证据按其原版本保留。

## 后续必需

受信调用者注入Start/ordinal，完整base/治理当前检查；隔离原Native提案、安全离线执行；冻结Trial与交错顺序→独立真实Eval批准/原Factory/owner→保护评分→独立Apply批准/CAS→新不可变产品/新workspace启用/精确回滚，最后实际Native重启并存。预算或数据记录均不能替代这两次批准；未批准的真实调用/应用不自动执行。

完整Goal与前序/当前源码发行仍未完成。官方CSV首评严格失败、Excel未准入，原首评/unknown/预留不变。

公开日志仅替换本机Harness/运行时绝对路径前缀；私有.cache原日志保留未改，原/公开SHA见log-provenance.json。

## 历史策略P2与最终独审

Root提出待验点后，独审原history场景实证：只增加部署的PROTECTED，原Start/Candidate两Pin历史read均record_invalid。根因是冻结数据读取复用了当前策略判据。最小修只分解码语境：历史按自身有界闭声明验证，新live freeze仍强制当前PROTECTED；不改任何旧字节/字段或批准。

Root新增回归与受影响历史正控/当前治理负控3pass/20deselected，初22不重复；独审仅重原history场景1pass，旧Start/Candidate/content可读，新freeze/extra approval/越界声明仍拒，其他三A、两B及旧Gov两例未重复。17最终pins前后与currentDrift均0；不拼成一次修后整套绿色。

三类对抗结论：canonicalPin代读、错资格绑定/脏源/自签字段真拒；objects损坏/失败slot不复用/两线程同ordinal只1成功，历史策略P2闭合（不冒跨进程并发覆盖）；三种产品模式与old/new/oldRef三个工作区共六次纯IO重物化隔离，错ref无live fallback。实际Native restart、Trial/Eval/Apply仍未验。
