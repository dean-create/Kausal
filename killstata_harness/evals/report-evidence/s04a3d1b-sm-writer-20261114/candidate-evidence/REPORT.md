# S04a3d1b Statsmodels sample writer candidate

仅隔离候选，尚未应用真实树；独立审查未发现有证据且值得修复的缺陷，可交Root接入。原源码/公开资产126项前后0漂移，baseline副本0漂移，candidate只改`save_result.py:_add_v2_fields`并新增`tests/test_result_model_sample_statsmodels.py`。Root独占真实应用、公共契约、PLAN/PROGRESS；无commit/push、安装、真实Provider/token/CLI或私有Excel。

保存阶段仅statsmodels函数内懒查`research_fit._lookup_model_sample`；有效绑定的used.physical_count与本次nobs一致才投影。样本声明列与ordered/set hash来自拟合时冻结声明及库真实缺失位置；来源引用按components首次出现去重。identity.inputs只保存source_ref，两SHA仍null；run/spec/revision/code仍null，derivation_refs仍空。alignment始终unknown，独立核对来源及已确认预期主样本仍未完成。count的证据为library_extracted；列/ref/hash为caller_declared并说明库真实位置；父identity/analysis_sample保持unknown，null叶子保留具体理由。沿现_key生成RFC6901路径，未改schema、validator、reader、公共签名、旧mask、数值/推断/CSV和其它库。

未登记、对象/设计/数学/位置/非Patsy失证、拷贝或refit均不取得hash；同N错data、后补attrs/可变read_receipt不能改冻结hash或补签。ID摘要不证明数据值未变、来源真实、样本符合主规格或研究识别成立；未产生managed_execution，envelope恒provenance_verified=false。

## 证据与测试

精确argv、cwd、白名单env、退出码和耗时在`verification.jsonl`；使用现venv、独立HOME/TMP/XDG_CACHE、cache/jit-cache、PYTHONHASHSEED=0、禁pyc，没有继承宿主Provider凭据。已安装库版本与4个实际来源文件hash见`installed-source-pins.json`。

- 有效原红：`original-red-final.log`，真实读取ID→显式float转换→fit→save/load/validator之后，ordered_hash实际为None而非手工物理位置oracle。最小实现后`primary-green.log`通过。
- 目标7项/16子例通过，最终`final-target.log`含15个保留的Statsmodels EvalEnvironment FutureWarning；未屏蔽警告。最终正控逐项array_equal核同eval_env=-1及相同fit_kwargs的native参数、协方差、CI，并核保存数值不变。
- baseline相关12文件147项/462子例/62warnings通过，见`baseline-related.log`；其中59个为现有拟合入口EvalEnvironment路径，另2个预期秩亏和1个LM缺失警告。
- 初次candidate相关13文件154项/478子例/76warnings通过，见`related-green.log`。其后只给新正控补native math断言，最终目标7项另过；最终同源相关组合`final-related.log`自然通过154项/478子例/77warnings，161.64秒；未改超时或重试。
- `compatibility-extended-results.json`逐字节对照旧原producer：11组CSV全同，10组未绑定/设计数学失证/其它库v2 JSON全同；唯一绑定JSON仅identity/analysis_sample/evidence改变。旧v1三JSON及一CSV原hash与加载前后原字节不变。首次9组对照也单独保留，未覆盖原证据。
- 坏内部投影count=nobs+1、未列source_ref、空input.source_ref确实被原共享validator拒绝，错误pointer分别为/analysis_sample/count、/analysis_sample/source_refs、/identity/inputs/0/source_ref；既有JSON/CSV原字节不变，无tmp，新目录未创建。
- 三个独立副本单点变异均真实断言红：撤lookup→原正控hash为None；从attrs后补绑定→native/copy/refit四子例均误出非nullhash；alignment改matched→原正控明确拒绝。patch/log与`mutation-results.json`冻结；candidate未被变异改动。

早期测试夹具错误单独保留：`original-red.log`误从包顶层导入read_table、`original-red-verified.log`误从research导入；真实入口在tables。这两次均为收集错误，不算writer原红。`original-red-actual.log`另证reader含pd.NA的可空Float64直接喂Patsy时原生TypeError（boolean value of NA is ambiguous），发生在writer之前，也不算writer原红。Root明确允许仅测试调用方将x/y.astype(float)再拟合，保留源行ID，不改reader/fit自动cast或全局backend；新API使用者须自行提供native兼容dtype，值变换/损失不由ID摘要证明，S05变更回执仍待。

## 对抗性核验

1. 伪attrs/晚传错data或拷贝拿走绑定：真实目标反例保unknown；attrs变异使四子例真红。库真实位置与旧重复index membership掩码分开，未借旧mask认证物理行。
2. hash存在即误升matched/managed：正控显式核unknown、所有hash/ref/列caller_declared、count library_extracted、父unknown、空叶理由与envelope false；matched变异真红。来源和主规格仍须后端独立核对。
3. 内部投影结构错先覆盖产物：三类坏投影在写目录/替换之前由原validator拒绝；已有文件及CSV原字节、无tmp/无新目录均已断言。未放宽任何schema或数值检查。

## 独立审查

独立副本`.cache/s04a3d1b-independent-review-8BSTsZ/evidence`实际通过97项/186子例/81warnings，pytest 13.78秒；新增4个独立测试含4个坏ref/hash拒写子例。已核跨全局backend切换与lookup投影返回副本污染不改冻结绑定；错physical_count退回原unknown并JSON/CSV同字节；重排、重复index、同N错data仍保拟合位置hash和caller_declared；坏内部ref/hash在写前拒绝且已有文件/新目录边界成立。AST只_add_v2_fields，候选127/基线126源资产前后0漂移，给定pin一致。审查者停止扩大测试，未报告需修问题。独立最终报告`review.json` SHA256：4912106f2fbfae2dab8723ca3f045d04e0669784e2f59b00998fcbbfdfb7b4c5，作者已读取实际日志/审计并核该hash。

## 冻结入口

`candidate.patch`、`candidate-pins.json`、`ast-scope.json`、`source-{before,after}.json`、`baseline-assets{,-after}.json`、`candidate-assets.json`、`source-audit.json`及本报告。候选SHA：writer f64c9789197e7a6c41d4e5c9a595a4666a85bed80eb295405e77702120f1ad3b；新test eb9a9e6bc47bf8edab904fe36216a92043ca4c2ef02a9b510042bdb392d2df0f。完整公开Python由Root独审接后运行，不以本相关门禁冒充完整公开/真实Provider/科学验收。

使用的skills：test-driven-development、verification-before-completion、systematic-debugging、requesting-code-review。subagents：writer_test_advice（只读建议）、writer_independent_review（独立审查）。没有调用MCP。
