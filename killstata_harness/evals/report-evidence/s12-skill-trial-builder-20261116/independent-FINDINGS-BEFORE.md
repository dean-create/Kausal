# 发布窗口原始发现

版本：prepare-skill-trial.ts SHA ede26e831a997381206074266c17bc40cbeccfba5a1fa89d8dba21e151fa6144；逐字节旧实现保存在本目录 before-prepare-skill-trial.ts。

两个 P2 都落在旧实现 137 行的最后发布窗口。旧代码在 130–134 行结束来源/治理/产品校验，再 exclusive(reviewDir)，只检查路径类型，不保存新 slot 的 inode 身份；之后直接 write(manifest)，没有发布阶段的来源复核。

1. 普通目录替换：在 reviewDir 的真实 mkdir 成功后，将新空目录移开，把另一既有 0700 目录移动到原路径。旧目录含 prior-review.txt，manifest.json 尚不存在。builder 返回成功并向此既有材料目录新增 manifest.json。原材料字节未覆盖，但已违反独占 slot 和旧材料隔离。
2. 末尾来源改变：在同一个真实 mkdir 成功后，改变 config/compact-prompt.md。builder 返回成功且 manifest.json 已发布；其中 compact pin 与当前文件 SHA 不同。材料仍 reviewOnly，没有授予研究执行权限；原 Factory 的后续来源校验仍可拒绝它，不能因此抹去 builder 违反末尾拒发布契约的事实。

符号链接替换正控：同一位置换成 symlink，builder 正确拒绝，既有目录没有新增 manifest。不要重跑该已绿项。

实际证据：publication-second.log、publication-before-observations.json、before-pins.json。旧红可复验命令（cwd Harness）：`bun --no-env-file test ./.cache/s12-skill-trial-builder-review-20261116/publication-before.test.ts`；该文件固定 import 旧实现。修后仅验证两项失败路径：`bun --no-env-file test ./.cache/s12-skill-trial-builder-review-20261116/publication-regression.test.ts`。

最初 publication-first.log 不是产品发现：审查夹具预建 .evolution 时默认 0755，真实 Python freeze 在 record_path 提前拒绝，未到注入点。stage-diagnostic.json 已记录明确栈和目录模式；只把夹具改为 0700 后，第二轮所有模式才到达真实发布窗口。第一轮和诊断原样保留。

主树只读。替换、源改动及材料均限本目录内合成 fixture；0真实owner、key、Native、Provider、fit或holdout。
