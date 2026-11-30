# 下一小片：准备三条件 Trial 的可审核材料

1. 可信开发者 API prepareSkillSelectionTrial(policy, draft, registration)，不做 Web 实验平台。policy 复用 ExperimentPolicy，仅 sourcePins()；不初始化/open owner，不访问 controlDirectory、key、真实 Provider、Native 或研究拟合。
2. draft 是无 sourcePins/controlledTrial 的现 ExperimentManifest，roles 必须 [none,static,retrieved]；experimentId 必须 registration.trialId（规范 UUID）。预算、模型、端点、题目、次数、停止条件不可静默修改。registration 固定 {trialId,purpose,split,schedule,criteria}，按已有 Trial schema 验证，inputSeed 暂仅 null。
3. 独占 .evolution/products/<trialId>/：完整 static base、none、每 case 的 retrieved 产品；复用 captureProductSnapshot/retrieveProductSkills，自动检索只用各题已固定 prompt.txt 全文，校各题 files SHA，复制完整 helper/mode。paths/ref 必须 ROOT 内，不能复用或覆盖旧目录。
4. 固定可信 Python 读取 capture_governance(root) 并输出 JSON；Node 将完整 raw governance 独占保存 .evolution/governance/<trialId>.json。复用 freeze_trial(root,bytes)，不得调用旧 gate.check/apply/leak_terms，不执行候选。Python -I -B、清凭据环境、超时/输出限、只固定代码/显式 root。
5. 构造顺序：当前 trusted policy source pins + governance + 每产品 manifest/assets → 无 self pin 的 P → trialScopeSHA256(P,固定Trial路径) → freeze_trial → M=P+controlledTrial+唯一 self pin。最终 M 独占写 .evolution/reviews/<trialId>/manifest.json，不签发任何 approval/grant。
6. 结束前重读 source pins/治理/全部产品，变化拒绝并保留不完整材料，不自动重试。返回 {trialPin,manifestPath,manifestSha256,reviewOnly:true}；record/hash 不代表通过真实评测或应用批准。
7. 无条件覆盖、坏case pin、非空/旧slot、错ID/roles、非null seed、无scorerV2均真拒。合成 root 正例核三产品/按题名单及 helper、最终 Scope/Trial；接原 Factory 时没有 EvalApproval 必须0grant拒绝。只少量必要离线测试，红/绿与 pins 保存；不运行主树真实治理/题库/holdout。

本片不补签旧实验，不提高预算或请求数，不修改 stopConditions，不处理 candidate_comparison/离线代码执行/应用回滚。
