# a3d2b LM保存器投影独立审查

2026-11-14。结论：未发现明确实害且值得阻断的问题，Root可按已审两个目标串行接入，再跑实际树门禁。此审查只写自有cache，不修改主树/作者副本/公共contract，不触真实owner、token、Provider、CLI、私有Excel或依赖安装。

## 精确候选与范围

- patch SHA `e1cf0e2a28bfce54d6d4427d79c5207e2d010338415b4f5d14245591690d6a32`，Harness相对路径，strip=0。
- writer `9933c132a54b176dc3c20b207cd97f91bc6de1c7735f22ebe6207c3908bff756`；新增test `8ec66b2e10e62932ea756449a76368f1c77cec07920de0a66545db275af81f66`。
- 复制前核作者144项固定source/公开资产SHA，相关及独立门禁后仍144项0漂移；143主树Python相关基线末核同原。Root并行预算/模型工作不在此143范围，不宣称全工作树无变化。独立新增test另记SHA，不混入作者集合。
- 全文件AST剔除唯一 `_add_v2_fields` 后相同。公共签名、schema/validator、reader、三库数学提取/CSV/PF分支不改；只有已绑定LM的身份投影发生预期变化。

## 实际行为与兼容

现SM投影段新增接精确LM弱绑定，仍核used.physical_count==rec.nobs；LM理由准确说明缺失及singleton，SM原字符串不变。ID/ref/双hash为caller_declared，count为library_extracted，alignment始终unknown；输入content/read SHA和run/spec/code仍null。无绑定/失证/copy/同model另一结果不补签，caller attrs或晚传同N data不成为来源证明。

逐条核作者13CSV/12非目标JSON字节审计及4份实际mutation diff/业务红日志：关联撤除→hash None、误升matched→状态断言红、input替used→手工样本hash错、撤count guard→失配分支不再等于原unknown。均为对应AssertionError，非导入/timeout替代；精确恢复SHA一致。证据摘录与AST在 `evidence/ast-and-mutations.json`。

## Fresh门禁

| 记录 | 实际结果 |
| --- | --- |
| `evidence/related-command.json` / `related.log` | 同源14文件166通过、597子例、186原生warnings，53.131秒，exit0 |
| `evidence/independent-command.json` / `independent.log` | 新独立3测试全通过、11原生warnings，11.833秒，exit0 |
| `evidence/FINAL.json` | 144候选/143主树相关基线0漂移、两目标pin精确一致 |

均用现managed venv，显式有限env、独立HOME/TMP/jit/MPL，PYTHONPATH只指本固定副本，无dotenv/用户site包。没有重跑作者554项完整public，也不拿作者计数冒充实际树验证。原生MissingValue/Singleton/EvalEnvironment警告保持，不屏蔽。

## 三类独立对抗

1. **重复索引及两阶段剔除误认行。** 独立3×4核心加四条递归叶边及两个同键缺失行，共18源；y/x/weights缺失后15，再递归singleton删4，真实11。手工源位置选择核心1..12除权重缺失7；reader IDs的双hash、实际y和原生params/vcov/CI完全对照。index成员判断实际误认13。保存器只认正确11，原CSV输入字节不变，load/validator通过但provenance_verified为false。
2. **失证对象或SM旧输出回归。** 用固定旧writer f64c9789…ad3b与候选保存同一批对象；bound LM CSV相同，copy/同model二次fit/normalized weights改动后的LM JSON均原unknown字节相同。SM显式绑定结果JSON/CSV逐字节相同。伪model_sample attrs不能借到绑定。
3. **坏私有投影或计数不符被写盘。** 真LM对象lookup投影中的坏hash或空ref，在创建新目录或覆盖已有JSON/CSV之前真实抛INVALID_RESULT_FILE，原文件和tmp保持；used count不符时整个JSON回原None绑定字节，未留下半身份。不是只断言某flag。

## 限制与交接

这里只证明纯Python保存器与有限声明样本映射。S04b实际来源/执行/已确认预期主样本比对、PF统计N与物理行数、真实模型研究与Web交付不在本片验收。Root正冻结模型Snapshot02，因此本审查未接入主树，避免扰动其source pins；Root可在合适边界精确接并另保实际门禁。

使用skills：requesting-code-review、verification-before-completion。独立subagent：linearmodels_writer_review；未调用MCP或再派subagent。记忆仅用于区分已复现与静态风险，当前结论均来自本次固定源码/运行。
