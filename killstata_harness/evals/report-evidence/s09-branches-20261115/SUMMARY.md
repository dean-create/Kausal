# S09 A2：固定来源、独立分支创建与恢复收据

2026-11-15。后端已接，Web入口/沿用批准/缓存/比较未接。下文保留首次Native读取失败；后续已按固定0.166最小修正并完成HTTP空→非空→重启联验，见[新证据](../s09-native-history-20261115/SUMMARY.md)，整个S09仍未完成。

## 已接行为

- `branch-source.ts`对指定completed v2 run/thread/resultSHA固定基线、规范规格、原决定引用、实际读法、完整预览/有序prefix/proof、原代码与产品/实际指令引用、四个源产物。原preview已记录的解释器SHA保留；平台/生效环境未记录则null、cacheReusable=false，不从live补签。
- 只复制白名单；源副本保原parent身份。child有独立原表/读法、旧代码、四个来源产物及可见只读`inputs/research-branch.json`；不把父结果改成child新估计，不把来源当开发者指令或批准。
- `research-branches.ts`保存精确创建动作；来源/副本/新thread及私有指令均核对后，最后独占发布workspace索引。同clientActionId/同body返回原记录，异body409；未完成或已有failure的动作不自动重建。
- 取消/300秒回调只关闭自己的child，关闭确认后收尾，不等待迟到start；未确认关闭单列unknown。成功commit后的临时文件清理失败不改报失败；异常预存索引移动留存且不列成功。
- HTTP：GET `/threads/:tid/runs/:run/branch-basis?expectedResultSHA256=...`、POST同run的`/branches`、GET child工作区的`/branch-origin`。保原Host/Origin/session；请求4096B、UTF8/字段/scope校验，不接受路径/代码/批准字段。parent删除在创建进行时409。
- 创建不发模型turn/估计；creationGrantsExecution=false。复制总额512MiB/4096项包含A1和重复副本；controller另预留copy descriptor 2MiB和操作收据64KiB，宁可限额拒绝，不静默跳文件。

## 定向门禁与独审

- Root controller缺模块原红4、HTTP缺路由原红3、DEV遗漏新来源原红4均保`.cache/s09-branches-20261115/`。初次source/controller9/319、HTTP3/23、strict0不替代最终结果。
- source独审复现APFS路径别名嵌套及copy.json最后写窗口两P2；原红1pass/2fail。分别加入祖先dev/ino检查、末尾全目录/来源/副本复核和失败回执隔离；原目录恢复后仍不能把失败副本读为完成。作者8/284/strict0；独审原3例单次3/13通过。[来源独审](../../../.cache/s09-source-review-20261115/REVIEW.md)。
- controller独审复现取消/300s仍等待、失败动作被回放成功/索引未绑定两P2。Root新3原红保`controller-red.log`，按根因分两次修；最终独审原4场景4/32通过，原5绿色控制未重复。[创建独审](../../../.cache/s09-controller-review-20261115/REVIEW.md)。
- 最终主树`branch-source.test.ts`、`research-branches.test.ts`、`research-branches-http.test.ts`：**18 pass / 396断言 / 0 fail**，`main-gate.log`；限定strict全7目标exit0，`strict-final.log`。DEV四来源缺失/改写4/16通过，58项过滤，`identity-green.log`。没有跑整套；已有其他阶段失败/未验仍保留。
- 测试使用已有公开v2冻结夹具的独立副本，只rebasing私有workspaceRoot定位，不修改原输入、规格、结果bytes；不声称本片重新估计或证明研究成立。原source/agent夹具权限与SHA独审均不变。

## 真实Native检查：创建通过，立即读取未通过

原件`.cache/s09-native-20261115/{MANIFEST.json,RESULT.json,run.log,source-before.json}`，一次固定清单、未重跑。

- 真HTTP读取basis200→创建201→child origin200；源N48，原result SHA `3fd7608b5fa5a866d2b609ba4c4f585cc91cc240ecc68081db1ad52e74d8866b`。child workspace `7577f542-64bb-49b4-b407-73621bce284d`、thread `01a1e11f-7a26-7113-bdea-36c29d1abffc`；私有source仅测试定位重建，templateEquivalent=false，不追认为同模板沿用批准。
- **立即读取500**：`thread/read: list_turns is not supported yet`；停止后新Native读取同thread200。证明线程创建/持久化，但当前Worker includeTurns=true读取路径未满足新分支首次打开，正在按固定0.166协议定位；不能用重启200掩盖500。
- 只1个thread/start、0 turn/model/远程Provider/研究Python；Python仅1次解释器base_prefix配置探测。Native 98389与98439均exit0，Gateway/上游本机监听已关；原夹具、克隆已有文件、当时源码pins全部不变。
- driver exit0只证明检查和资源收尾完成；其acceptance明确标记emptyThreadReadable=false，不等于功能全过。

## 三类主要失败与证据

1. 假隔离/坏来源：APFS别名、主目录替换、改公开事实/删copy条目、复制中源变化、超限均实际拒；副本独立，父原文件不变。
2. 来源变成child批准或串scope：wrong thread/run/hash/额外approved均拒，child ledger空、原IDs保留、creationGrantsExecution=false；本片没有跨scope自动批准功能。
3. 取消/失败/重启伪成功：挂起start在关闭后能cancel/timeout；原失败动作不重建；索引异物不发布；真实Native首次读取错误原样保留待修。

固定Native读取后续修正与新联验见上方索引，原失败不覆盖。下一接Web创建/来源卡；B共用批准来源解析、C实际物化缓存、D比较/切回及之前S07/其他缺口继续必需。官方DeepSeek新例外待用户回复，未调用真实owner或token.md。

技能：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review。subagent：s09_branch_source、s09_source_review、s09_controller_review；s09_native_history正在定位。MCP0。
