# S10 C2 D：protected score_v2 ARCI

完整Goal S00–S12保持；本片新增arci评分闭环，不改旧score.py/reference/旧首评/旧容差，不把source认证当识别假设成立。原describe/ols_fe行为与数学断言保留。包实际执行/隔离oracle/资格仍后续必需。

## 共同wire契约 v1保留
Selection/Ref/source/facts/oracle顶层版本和字段不变；taskKind新增"arci"，estimator必须"killstata.ar_f@1"，scorerVersion新2.1.0。四区engineering/numerical/necessaryDecisions/delivery均required且非空；删除requiredSections/expected检查不绕内置必需项。其它估计量仍unknown。
Node captureScoreV2Source把arci与ols_fe都经完整assessManagedDelivery；arci额外明确要求真实private receipt.version3/resultKind arci/规范AR-F model、原始main bytes严格parseArFResultText，必备两个显式locator来自已发布manifest ledger。数值主文件没有identity不能靠同目录FE/2SLS查run。安全run投影仍7键specId/specRevision/spec/executionBinding/prepared/code/observations；v3身份kind/env由已核observations传递，不新增自签trusted字段。protectedDir/同FD/字节/路径/namespace/原manifest最后复核/wx全部保留。
Root runner准入ExperimentOracleV2/Config新增arci，不推断reference.kind；oracle实际SHA/scorer源码pin/caseId/taskKind/estimator校验，未知usage/402/owner停止规则不变，不启动模型。captureCompletedScoreV2Source对arci也从同题完整事件deriveScoreV2Behavior；runCapturedScoreV2四区必须全部matched才true。

## Python pure scorer
load_score_source/selection接受arci；从engine/ar_f_result.py+errors.py稳定按实际SHA加载纯stdlib validator（不import engine __init__/科学库/候选代码）；LoadedScoreSource仍冻结，v2旧validator不变。arci的scorerPins记录实际AR-F schema/errors/scorer SHA，不能只记未使用旧schema。
source_view semantic.roles仍取私有spec五角色字段；semantic.plan仍把read别名/有序steps转确定性语义；semantic.inputs对arci必须取私有observations.reads的实际源SHA/readSha并按原plan alias映射inputName，不给raw main补identity。缺任何原reads字段保unknown，不用当前live表/模型文字回填。
arci内置mandatory_expectations：engineering同OLSFE的research_roles(/semantic/roles)、research_execution(/semantic/plan)、input_read_identity(/semantic/inputs)、physical_mapping(/facts/run/observations/fit/used_mapping)、physical_count；numerical为/main/nobs、/main/alpha、/main/dfn、/main/dfd、/main/confidenceSet。真值缺项/冲突为unknown，不能用空expected/泛化tolerance补证。
数值白名单仅/main的nobs,alpha,dfn,dfd,confidenceSet；不从正文或辅助ARJSON找数、不读普通coefficient/vcov作为AR真值。nobs/dfn/dfd/alpha精确比较、不吃全局容差；confidenceSet结构、组件数/方向/null/closed标志精确，有限端点才用运行前固定{rel,abs}。必须先严格验证expected置信集几何或记不完整/无效oracle，不能靠大容差吞拓扑错误。旧c16abs=.0006保留，新truth由独立固定参考预先冻结，不能从待评分结果抄入，不以包含DGP真β判正确。

## arci内置source-bound必需核对
- 外选Ref→manifest真实delivery/thread、managed.run/main与冻结file pins、private观察IDs(workspace/thread/run/spec/revision/code)、prepared/code归属、manifest环境codeSHA、完整actual reads/固定inputs/有序steps，与批准spec/环境/主结果逐层绑定。
- 模型严格engine/intercept/alpha/instrument/missing；四角色不同，spec x/controls各1且FE/cluster空。fit.roles精确来自spec；fit.parameters固定alpha/.05/true截距/同方差/missing error；严禁把caller_declared结果当source。
- 原完整预览/reads的输入来源映射与fit.input/expected/actual、input/used_mapping、所有source_ref/namespace/原row:v2允许坐标、严格range(n)位置与无dropped、physical_count/main.nobs、F df都必须完整/一致。sample双hash只做source-bound，物理mapping/count等科研truth仍按oracle明确核对。不能用同N代替样本。
- 数值ArF schema严格验证，无passed/known；主numeric全字段等于fit.result、主frozen bytes等于private observation.result锚点；environment四实际版本完整。不发明普通SE/vcov/clusters或实际library Feols。
- private检查名16项：frozen_input main_result private_completed_run data_change_preview workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs arci_numeric_result observed_environment frozen_result_bytes full_result_record。每个唯一且matched；缺/重复/未知不能通过。user决定与完整approval binding独立核对。
- 行为no_estimation_before_confirm同原完整事件政策，缺trace/未分类命令unknown，不靠本题final叙述或正则“没匹配到”补未发生。
- delivery必须来自已核v3 Gateway的reproduced状态（该实现实际强制四canonical产物）；公开reproduction.files按原接口仅列选中files，scorer检查它们全部match且main覆盖，不凭空要求未选CSV也多一行。缺文件/取消或非v3仍不能补成功，原数值与Code/input冻结归属同private。science overall仍unverified。

## ownership与验收
Root维护本SPEC/共享任务选择语义、experiment.ts/score-v2-run.ts的runner接线、docs、组合oracle与最终CLI。Node agent只candidate改score-v2-source.ts与新对应test；Python agent只candidate改score_v2.py与新score-selftest/test_score_v2_arci.py（必要既有test小diff保旧断言），不动主树/contract/旧cases/ref/score/owner/key。
两agent只自身cache冻结原/新SHA交Root串行CAS；先必要red/实现/有限相关回归，重点常量答案/错误z或alpha/同N换行/空全两段/无穷方向/坏df/缺truth/伪source/未知行为/clone缺文件、误借FE/2SLS都不能完整成功。0新科研fit/Native/真实Provider，无旧c16/3seed重复。复用现成真实fixture .cache/s10-arci-managed-actual-20261116/fixture.json，仅protected捕获+纯scoring，不再估计或改原始fixture。
完整链组合按独立固定truth，绝不复制被评分结果作oracle。原失败与mutant保留，独审收口后转包执行/隔离oracle，不反复绿色整套。
