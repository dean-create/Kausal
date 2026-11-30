# 开发者技能条件实验

S12 实验工具在源码目录运行。普通 Web 用户继续使用「本地方法」与画布 `审计` 页签中的 `<Diagnostics variant="card" />`（支持读取/脱敏导出 `killstata_diagnostics_export` v1，离线可通过 `evals/evolve/collect_diagnostics.py` 与 `mine_v2.py --collect-diagnostics` 聚合，且 `evolution_snippet.py` 已补齐 `plan_snippet`/`verify_observation`）；本工具不会在研究结束后自动调用模型。

`prepareSkillSelectionTrial(policy, draft, registration)` 只生成可审材料。policy 可直接用 `createPlanExperimentPolicy()`；两者分别从 `evals/evolve/prepare-skill-trial.ts` 和 `evals/runner/experiment.ts` 导入。

- draft 沿用 ExperimentManifest，去掉 sourcePins/controlledTrial，必须有 scorerV2。experimentId 使用新的规范 UUID，batchId 使用新的唯一 ID，roles 固定为 none、static、retrieved。题目、模型、端点、预算、预设回答和停止条件均由开发者预先登记。
- registration 包含 trialId、purpose、split、schedule、criteria。trialId 等于 experimentId；每题登记开发/保留集和 affected/sentinel，当前 inputSeed 使用 null，实际输入字节固定在 case.files。
- schedule 是实际执行顺序。每题每个 rep 必须包含全部三条件；按该题过滤后，一个 rep 的三条件须连续，允许不同题交错。repeated_comparison 要求每个 affected 题至少3个完整rep，并有sentinel；screening只用于筛选。
- criteria 固定 static→retrieved、actualTokens、逐题成对节省量的中位数、正整数 minSavedTokens；必要契约或sentinel退步均停止。

生成器按每题完整 prompt.txt 的固定元数据检索规则选择技能；答案不参与名单选择。完整base、compact及技能helper/mode随产品冻结。它返回 trialPin、manifestPath、manifestSha256 和 reviewOnly:true；旧slot或来源变化会拒绝，保留不完整材料。

材料位于 `.evolution/products/`、`governance/`、`trials/`、`reviews/`，均被Git忽略。生成材料不会创建预算owner、批准或grant，也不会读取模型密钥。

人工确认最终manifest与Trial后，可信操作端在原controlDirectory/approvals写入专用批准：

```json
{
  "schema": "killstata_evolution_eval_approval",
  "version": 1,
  "approvalRef": "实际人工确认记录引用",
  "manifestSha256": "最终清单原始字节的SHA256",
  "trialSha256": "Trial原始字节的SHA256",
  "approvedAt": 0,
  "expiresAt": 0
}
```

示例的时间和SHA为占位值，不能用于运行。批准文件本身不是身份签名；不得让模型或浏览器创建它。旧unknown仍按原账本规则停排，不由本工具清空。

可信端调用 `runControlledTrial({trialPin,manifestPath,evalApprovalPath,outDirectory})`，入口为 `evals/evolve/run-controlled-trial.ts`。它复用原Factory和runner，按冻结顺序给每个条件创建确切产品的新workspace。浏览器请求不能换产品，旧workspace继续原版本。

输出保留原summary与严格评分，并增加trial-summary.json：逐rep费用、成对差值、中位数与范围。缺项/重复/unknown/必要失败均为证据不足，筛选和小样本结果不授权应用。

## 文字候选对照

### 从已复现的弱点启动提案

先用 `evolution_records.freeze_start` 固定已独立复现的弱点、治理与基线候选范围。制作一份本地 JSON，放入 `scope` 和 `budget` 两个对象。`scope` 使用 `start` pin、相对 `baseProduct` ref 和 `ordinal`。`budget` 使用 `model`、`createdAt`、`expiresAt`、`maxInputBytes`、`maxOutputTokens`、`reservationTokens` 和 `estimatedTokens`。时间为毫秒 Unix 时间戳，首版每次只允许一个回合、一个上游请求和至多 4096 输出 token。

```sh
bun --no-env-file evals/evolve/candidate-proposer.ts prepare <proposal-settings.json>
```

查看返回的清单和同目录 `case/prompt.txt`。这里的 `prompt.txt` 是实际发给上游的完整文字内容。先确认这次启动，再沿用原实验预算的 `killstata_experiment_approval` v1，绑定返回的 `manifestSha256` 与批准时间。已有批次或真实候选应用的批准文件不可移用。

```sh
bun --no-env-file evals/evolve/candidate-proposer.ts start --manifest <manifest.json> --approval <start-approval.json> --out <new-path-outside-control>
```

启动沿用原预算准入参数，提案的 `attempt.json` 和 `result.json` 存在同一 owner 的 `evolution-proposals/<experimentId>-<ordinal>/` 中。同一序号最多启动一次，已冻结候选的序号在调用前拒绝。成功会返回 Candidate 和离线检查两个 pin。写入前检查真实完成和用量，解析失败或来源变化会留下固定错误代码，离线拒绝的候选保留供人查看。模型看不到报告原文、保留集或评分器，只交还对指定正文的文字编辑。真模型对照和应用仍走各自的批准入口。

### 冻结对照

用 `evolution_records.py` 冻结 Start 与 Candidate。Start 须关联已独立复现的弱点和完整基线产品。可信操作端在同一源码副本运行 `python -I -B evals/evolve/evolution_offline.py <source-root>`，从标准输入传入冻结 Candidate 的 `{path, sha256}`。成功返回 `.evolution/offline/<start-id>/<ordinal>/manifest.json` 的 pin，失败只返回固定错误码，可随原候选保存。

首版接受现有 `SKILL.md` 或 base instructions 的普通文字变更。元数据必须仍在第一行，代码块、方法卡、base 的工具锚点及研究决定到交付段落保留原字节。新增文字含显式数字、保护路径或检测到的绕过措辞会被拒绝。理由指定同一弱点和一行预期改善。离线检查只处理文本，不能确认隐含答案是否泄漏，也不能测出模型行为的变化。

`prepareCandidateComparisonTrial(policy, draft, registration)` 与三条件准备器共用清单和 case 格式。`roles` 依序取 `baseline`、`candidate`，`criteria.primaryContrast` 写相同两种角色。registration 另加 `start`、`candidate`、`offlineCheck` 三个 pin，以及同 Start 摘要的相对 `baseProduct` ref。准备器从冻结字节生成候选快照，保留其他文件、compact prompt 和可执行位，同样只返回可审材料。按上节方式由人确认本次清单并配置单独的 EvalApproval，再调用原 runner。

运行入口重验离线约束、治理字节、完整基线与实际候选文件。旧 Trial 仍可读，旧回执或其他候选的回执无法准入。修改代码示例仍需有实证的隔离运行能力。

### Linux 离线环境探针

可信开发者可用本机的 Unix Docker context 和完整镜像 ID 实测独立离线容器。镜像必须已经在本机，探针只运行两段固定程序。结果是能力证据，`authority` 固定为 `none`。候选脚本的独立执行与晋升仍走各自的验证链。 [Docker 运行参数](https://docs.docker.com/reference/cli/docker/container/run/)

```sh
bun --no-env-file evals/evolve/oci-offline-canary.ts <local-docker-context> <sha256:image-id>
```

探针以非 root 身份启动，移除容器能力，使用只读文件系统并遮蔽镜像中的项目目录。验证实际科学库计算、活动网络接口和外部路由、进程与文件限制，再观察固定 CPU 探针的终态。只检查并清理本次创建回执里的容器 ID。缺少已知终态或清理证据时返回 `unavailable`。本机证据见 [Linux 离线能力复验](../evals/report-evidence/s12-linux-resource-20261116/SUMMARY.md)。

## 应用与回滚

评测须完成预先登记的留出对照，达到配对阈值且所有哨兵和必需严格评分通过。评测父进程核对逐回合实际账本、产品和原始报告后，输出 `promotionEvidence` 的相对路径与 SHA256。失败、收益不足或筛选批次保留原汇总。无这一封存结果时停在候选阶段。

另行取得人工批准，在同一固定控制目录的 `approvals/` 写入 `killstata_evolution_apply_approval` v1。字段包括 `schema`、`version`、`approvalRef`、`evidenceSha256`、`manifestSha256`、`trialSha256`、`candidateSha256`、`expectedBaseDigest`、`candidateDigest`、`approvedAt` 和 `expiresAt`。产品摘要分别取封存记录的 `baseProduct.expectedDigest`、`candidateProduct.expectedDigest`。时间为毫秒 Unix 时间戳，应用批准须在封存后取得且仍有效。保留原评测清单与 EvalApproval 以重验当时的评测范围。

```sh
bun --no-env-file evals/evolve/apply-candidate.ts <manifest.json> <eval-approval.json> <apply-approval.json> <manifest-sha256> <evidence-sha256>
```

在准备该实验的开发 Git 副本执行。若目标存在暂存或工作树改动，或当前字节与已确认基准不符，应用被拒绝。成功时输出 `apply.json` 的相对路径和 SHA256，固定控制目录保留两份完整产品快照，原源码继续由开发者管理。旧 `gate.py apply` 会拒绝应用，即使传入 `--ack-warnings`。旧命令行 `check` 只保留静态检查。

```sh
bun --no-env-file evals/evolve/create-applied-workspace.ts candidate <manifest-sha256> <apply-sha256> <name>
bun --no-env-file evals/evolve/create-applied-workspace.ts base <manifest-sha256> <apply-sha256> <name>
```

`candidate` 显式创建新版工作区，`base` 创建回滚到当时确切基线的新工作区。两者均核对原治理与发布记录，现有工作区保留各自已冻结的产品。使用与本机 Web Gateway 相同的 `KILLSTATA_DATA_DIR` 后，新的研究出现在普通工作区列表。需要沿用旧受管研究的固定输入时，在 `<name>` 后加四个参数 `workspaceId threadId runId resultSHA256`。这会带入输入与来源回执，下一次研究需要自己的决定和确认。

上述生产命令使用默认 DeepSeek 实验策略。合成夹具的封存记录只用于本地验证。实际候选效果和真实应用由各自的获批批次与记录证明。

开发者定向检查（先按README完成本地setup）：

```sh
bun --no-env-file test ./evals/evolve/prepare-skill-trial.test.ts ./evals/evolve/prepare-skill-trial-integration.test.ts ./evals/runner/controlled-trial.test.ts ./evals/runner/trial-summary.test.ts
```

review-only准备器会在创建末尾slot后复核来源，并拒绝非空替换目录；它不提供整个源码树的文件系统事务。执行时仍由Factory在每次新请求前全文复核。
