# S05 B2：确认、同表执行、正式交付与重放

本片跨至2026-11-15；原阶段ID与证据路径保留。当前新run强制私有ready预览及原user决定，无绕过开关；同一次prepare返回的实际表在fit前比较完整expected原字节所代表的预览。新execution/observed/completed用显式v2与四文件inventory；v1仍历史读回/原固定代码重放。

Worker由HTTP固定注入prepare/current，经原RPC/request/thread/turn/default/repro权限执行。每次先新预览，再以预览语义/代码/python/规格/输入比较决定复用；只有原确认选项才写user主规格。取消、迟到、错误或未知不补权。publisher独立要求唯一data_change_preview matched；clone复制完整expected，即使只选main仍强制核实际preview。

## 当前主树验证

- `targeted-main.log`：七文件 **34 pass / 391 assertions / 0 fail / 0 skip**，全部冻结/fake模式，新增Python0；`strict-main.log`十五TS目标及依赖exit0。Root审批/发布/clone三原红已转绿。
- Python三目标CAS与主树新组合：`../s05-v2-engine-20261114/`，15方法/24subtests，fit0；独审同表对象identity、24候选允许23实际子样本、预览错配/漂移fit0、v1 exact。
- Node独立真实生成一次：`.cache/s05-v2-run-impl-20261114/fixture.json`，preview1+fit1；公开两CSV48/50，N48、独立JS双去均值beta2.5。独审冻结gate7/152、额外3/19，原v1 140及v2 196文件0漂移。
- Root实际publisher/clone：`.cache/s05-b2-actual-20261114/result.json`，真实重放Python1，四文件逐字节match、15工程来源项matched，原196文件0漂移；verification仍unverified。

## Native 与实际 Web

`.cache/s05-web-native-20261114/RESULT.json`：真实Gateway→Codex原循环→本地假上游5请求→实际repro命令。Ego TaskSpace38中先键盘原文拒绝缩尾，再确认修订完整卡；两个proposal、一个user主规格，最终实际steps只有merge/filter/unit。N48，x乘0.001后beta=2500.0000000000005，与原公开真值按单位换算一致；四文件重放match，strict15，repro命令4次、远端Provider0。Native child64226已exit0、active/pending为空，108源pin无漂移。

原fixture的`decisions=0`是仪表误读state.ledger形状，原文件未覆盖。`ledger-audit.json`直接核private ledger和事件：user main_spec均为1，spec没有winsor；以它和Core原事实为准。

Browser实测375px文档无横向溢出；长卡父区overflow:auto、高447px，原完整cutoff/后N/ID delta在DOM中存在，snapshot文本省略不等于产品截断。浅/深截图first-375.png与final-375-dark.png已人工查看。实际浏览器CSV下载169B，SHA与冻结manifest一致，download-result.json记录。

首次15分钟fixture正常退出后，用只读view恢复同一记录/完成下载，VIEW-RESULT.json显示新增modelCalls0，child68309 exit0；view按10分钟上限退出，深色图的断线条对应这次夹具定时退出。TaskSpace38已finish关闭。没有为恢复重跑研究。

UI答复记录原一律显示“已确认”，本次实际拒绝snapshot暴露语义混淆；仅Items.tsx改“已回答”。Web build(含tsc)通过且bundle含新字样；该小改不改批准逻辑。冷恢复后该答复行未显示，未将此观察声称为已修恢复问题，留S07定位。

## 三类对抗检查与独审

1. 无private预览/原批准、错scope/source/params/code/python、同N换值或公开伪造：新run拒、无新completed；数学字段及公私摘要同步伪造仍被原private blob拒。
2. 原RPC预览await期间撤销、Exec已发出后撤销、重复/迟到/错线程/Plan：不发新卡/不批准；同方案新预览后复用，末步实变只一张新卡，最大97行。
3. v1事实冒充新发布、重复matched preview、clone漏expected或实际preview缺失/篡改：拒新正式清单/拒假绿，expected错误Exec0。原件与历史字节保留。

独审索引：`.cache/s05-v2-engine-review-20261114/REPORT.md`、`s05-v2-run-review-20261114/REPORT.md`、`s05-preview-worker-review-20261114/REPORT.md`、`s05-b2-edges-review-20261114/SUMMARY.md`；分别限定运行，未把作者报告或fake-fit当真实数值验收。

## 尚待

旧三test及共用helper已迁移；主树18/207、0skip/child0、strict0，见`../s05-fixture-migration-20261115/SUMMARY.md`。Root期间误调用全TS得到901pass/2skip/76fail，原日志与分诊保留；旧23属旧epoch，本次未复现对应问题，不称已修。下一处理DEV合成名单缺两模块、旧策略夹具与录制器接口，其余9先定向。真实DeepSeek/完整oracle/科学诊断未验；Native Matplotlib缓存写被拒后回退tmp，保原权限。

S05新公开CSV/Web闭环已有工程证据，完整Goal仍需S06导出/完整包、S07–S12及获批真实Provider验收。自由Python不等于全部变换受控，来源与复现不证明识别成立。
