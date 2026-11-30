# S10 protected score_v2 ARCI 独立审查

结论：本次给定冻结来源范围内，**0 个有明确证据、实际影响且待修复的发现**。审查已收口；不延伸为完整 S10、真实 Provider 或科研识别验收。

## 范围与源 pins

已独立看实际差异、源码调用链和有限反例，不复跑作者绿色整套：

| 文件 | 冻结 SHA256 |
| --- | --- |
| Node capture 生产实现 | `bbda81b18f4cb306670bb7683e69a1537203bfffa82705721ddb18f4d466b00d` |
| Node capture 原 main | `f2db0b0e134ebee82586a2d288295caf1d8d188e5fc85018181dbf360c3c57e6` |
| Node 新 test 作者候选 | `d345488fbb3cf5888c976aedeec77c96718aa00eba9017351ad9dc4e36a1d620` |
| Root experiment.ts | `a18f40d0b86c584372f1617ab824aee49a158034c2d4c1a3a575350cb51d9cb6` |
| Root score-v2-run.ts | `3b2143049d922db932a24e2f5100fad6c63c27c473e456d12130ec7afa3c9b00` |
| Python scorer 候选及 CAS 后 main | `3c015da76d265c0cea633c442eb90653e0b10599263dc4efff49f6dc80d6bdad` |
| Python scorer 原 main | `3e838106bc54c3f043eb7b3ba5c26075f9c407b9731951f76599707729866c11` |
| Python 新 test | `935d1c9bdfc65369ef2be8485d51bae18bab3f4547d50f2899c8049fe9276578` |

协议、依赖、旧 test/schema/errors/lineage、Root source test 默认路径修订的 pins，分别见 `node-reviewed-pins.txt`、`python-final-pins.txt` 与 `RUNNER-REVIEW.md`。旧 Python 22 项测试源码未改；本独审未重跑其整套。

## 真实调用链与契约

`run-one → captureRunScoreV2 → deriveScoreV2Behavior → captureScoreV2Source → assessManagedDelivery → readCompletedManagedRun`；完成记录继续核私有固定输入、代码、用户批准、指令与 preview 锚点，ARCI 使用显式双 locator、v3/arci/engine、16 个唯一 matched D3，原始 frozen 主文件按 SHA/bytes 与私有原件绑定并严格 parse。run 仍为原 7 键，raw main 没有 identity；不会借公开 trusted 或 live identity 查 run。真实旧 FE 捕获仍 14 项 matched。

`run-all → scoreRunV2 → Python -S -B scorer → load_score_source → score_v2`；loader 同 FD/descriptor/hash/selection、闭字段与 readonly LoadedScoreSource 保留。ARCI 动态加载的是实际 SHA 的纯 stdlib ar_f_result/errors，不导入引擎 __init__ 或科学模块；数值白名单不借 coefficient/vcov/正文。五个 engineering 真值与五个 numerical 真值不可由空 expected/requiredSections 删除；16 D3 缺/重复/unknown、行为缺覆盖，以及所选 replay 不完整均保持不能 completeSuccess。

Root runner 的 task/estimator 准入、原事件策略与四区 required+matched 已静态核对；owner/usage/402 停排逻辑无 diff。对 main-only 交付，所选 replay 仍须完整覆盖 main，未选 preview 依经 Gateway 核验的私有 locator/16 D3；不会凭空要求未选 CSV/preview 的公开 replay 行。

## 三种主要失效方式及验证

1. **来源或 raw 被伪装**：Node 独立有限 suite 3 pass / 0 fail / 21 assertions。真实 ARCI 原 raw、16 唯一 D3、原 7 键和旧 FE 正控通过；ARCI 错标 OLS、缺显式 runId 但伪 green/live identity、同语义同长度 raw 改字节并双 manifest 重签均真拒且不发布 source.json。见 `node-review.log`、`NODE-REVIEW.md`。
2. **大容差吞掉计数/alpha 或集合几何**：Python 独立负控在 rel/abs 均为 1e300 时，对 N=8.000000000000002、alpha=.05000000000000001 分别报告 mismatched；固定单点真值与 bounded interval 仍 mismatched。schema 先核 expected/observed 几何，段数、无穷方向、闭合和 point 标志精确，只有有限端点走容差；其余 rays/empty/invalid closure 属本次源码核对，不冒称另跑了作者全套。
3. **同 N 换行并重签 lineage 或 main-only 缺公开 preview 被误处理**：Python main-only 正控四区均 required+matched。独立把最后一个源坐标改为原 reads 不含的 999，同时重签 input/expected/actual 双 hash 与 row IDs、保持 N 不变，`arci_full_physical_sample` 与 `physical_mapping` 均 mismatched。见 `python-review.log`、`python-review-reports.json`；Python 合计 3 tests / 0 failures / 0 errors，scienceModulesLoaded=[]。

Python 测试只复用作者纯 fixture producer，oracle 仍为预先字面量协议常数，没有从待评分 main/fit 抄 truth；未运行作者测试方法。全部负例及原始 report/fixture 字节保留在本 review cache。

## 证据边界与保护

Root 的一次真实旧 Native 交付组合仅只读审看：75 required 全 matched、四区 matched、completeSuccess=true；119 事件经原函数派生 complete/confirm42/run49/unclassified0。独立 oracle generator 已读：先校真实 CSV 的固定 Walsh 结构，再用解析 F=208*d²/(1+d²)、纯 stdlib cos^12 积分与二分求临界值，不读结果/fit 或科学库。该组合由 Root 执行，独审未重跑；其 scorer/schema/errors pins 已与本次冻结 pin 对齐。

原 ARCI/FE 必要白名单的 SHA/bytes/mode 前后相同，最终只读核对见 `final-evidence.json`。本独审只写本 cache，没有改主树、其它 cache、旧 fixture、密钥、owner；没有运行 Native、Provider、新 fit、replay、benchmark。作者 before-red/首次失败与 Root 原红均未覆盖。科学状态仍 unverified，包执行/独立资格不在本片结论内。

使用 skill：`verification-before-completion`。未使用 MCP。独立 subagent：`arci_score_review`，未再委派。
