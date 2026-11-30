# S04a3d2a LM拟合样本绑定独立审查

2026-11-14。结论：未发现具有明确实害、值得阻断的缺陷，可由Root精确接入四目标后跑实际树组合门禁。本审查只写自有cache，未改主树/作者副本/公共contract，未运行CLI、Provider、真实owner、token、私有Excel或依赖安装。

## 候选与真实范围

- 作者patch SHA `2e09f5c3ac43729000f7d04180287d48f24a33c2f6b9281a3e181a9c93ea0edc`，四目标均精确匹配candidate-targets.json。
- research_fit SHA `474297a908c2b6eb28f872ce39b0359064673d206ef8f0d28c34455f7e5e6f00`；research.py `4fb283e0d8e98762e5256adace949601a40b89230991cf3cd403a41f9192c7b3`；__init__.py `1de1ac013e705262f98014016c6719cbcb1688547b6eb9421b2d2c450392fe21`；新test `bba80185ceb846ac4c4a0ba32e09d322d94aeb8403559089f14eaec9c94b8ce7`。
- 冻结复制131项候选来源/公开资产/配置，门禁前后0漂移。独立新增test单独记录SHA，不混入作者131项。
- Root并行接入S03a两个新文件，不在本候选范围；本门禁没有验收S03a，也不以其新增误报LM目标漂移。当前HEAD仅作现场信息，文件pin是实际审查依据。

## 已核源码行为与兼容

入口从同一私有DataFrame按显式列构造本次PanelOLS，保原生flags/kwargs，不加截距、改dtype、排序或重编号；构造/fit各一次，原异常原样传播。构造后冻结原输入not_null与缺失后singleton掩码，按位置求真实used ID，拟合后再核两阶段事实未变。物理行数核result.nobs与实际PanelData三组数组，不拿PanelData.nobs期数或model._x旧矩阵冒充。

私有弱绑定核精确result/model对象、原index、两阶段mask、实际y/x/normalized weights值/dtype/shape/index/列及保存数学投影；lookup只返新有限字典，失证None。没有从attrs、同N、索引成员判断或另一结果补签。ID/ref仍声明，本片writer不接LM摘要，alignment/来源认证不升级。

独立AST核对：剔除唯一明确LM dispatch后，现SM原有类/函数8项AST全部相同；writer与真实树f64c9789…ad3b字节相同。两处导出只新增公开入口，不改HTTP/权限/凭据接口。证据evidence/FINAL.json。

## Fresh执行

| 证据 | 结果 |
| --- | --- |
| independent-command.json / independent.log | 独立3测试、8子例通过，4条原生警告；5.973秒 |
| related-command.json / related.log | 相关9文件137通过、585子例、148条警告；39.757秒 |

均为现managed venv、显式有限env与自有HOME/TMP/jit-cache；完整argv/cwd/退出码0与stdout保留。没有重跑作者全public512项或把SKIP算通过；新增MissingValue/Singleton等警告不屏蔽。

## 三类独立对抗

1. **两阶段/递归单例与重复键。** 自建3×3完整核心加4条递归叶边、两个同键缺失行：15输入→13非缺失→递归删4→真实9行。手工固定核心ID顺序及真实y/x与摘要完全吻合；index.isin实际误认11行，PanelData.nobs实际只有3期。与同参数原生结果params/cov/SE/p/CI精确一致，原输入未变。
2. **数学不变仍须识别设计或掩码变更。** 独立分别改model.not_null、实际exog、normalized weights及index名字，确认纯保存数学投影逐字节未变，但lookup全部None。证明并非只按math或nobs判断，返回的旧身份不会借给已改对象。
3. **对象关联、协方差及坏输入。** clustered实体分组结果与原生params/cov/CI精确一致；copy/deepcopy、同model第二次fit、外部native都无绑定。caller ID晚改和返回dict改动不污染原记录；非法bool/组件在原生constructor调用0时实际EngineError拒绝。

另逐项读取作者三份单点变异真实diff与红日志：撤singleton映射→正确绑定缺失断言红；撤mask guard→坏mask仍返回身份断言红；撤实际数组guard→被改y/x/weight仍返回身份断言红。均为业务AssertionError，非导入/超时代替；最终候选SHA已精确恢复，本审查未重复这些已闭变异。

## 限制与交接

这是本机公开合成工程验收，尚不证明来源认证、已确认预期主样本匹配、科学识别或真实模型研究。LM writer接线属于后片，PF统计N/物理行数契约仍独立；Root实际应用后需同源组合门禁，不用本候选512数量替代包含S03a后的真实树结果。

首次读取作者运行脚本时猜测run-gates.py而文件实际为run.py，只有read命令失败；之后从command.json读取实际argv执行，未影响生产/测试逻辑。未发现产品失败，不将静态假设报告为缺陷。

使用skills：requesting-code-review、verification-before-completion。独立subagent：linearmodels_binding_review；未调用MCP或额外子代理。
