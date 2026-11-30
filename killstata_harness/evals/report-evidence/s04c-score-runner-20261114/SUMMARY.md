# S04c 冻结来源评分：本地工程接线

已接：明确 delivery ID 的受保护 source/ref、完整 v2 字段评分、原始行为派生、可选 scorerV2 清单验入及 run-one/run-all。原 score.py/score.json/题目和旧首评保留；无 v2 的批次保持旧停止语义。

主树本片：`targeted-main.log` 26 pass / 0 fail / 108 assertions；`strict-main.log`限定六个新增/受影响文件及依赖，exit 0。`integration.json`记录四目标 CAS 前后 SHA。独审另核旧绿/严格 unknown、缺源、child/runner 失败、预算 blocked/pending、旧两题连续等七种逆向组合，实际调用原 run-all 脚本、mock 子进程，key读取 0。

实际纯评分桥接：`.cache/s04c-score-runner-main-20261114/bridge.ts`通过主树 scoreRunV2 调一次真实 `python -S -B`，读取既有公开 N48 冻结包及独立 NumPy/Statsmodels oracle；82 个必需项 matched、四区 matched、前后各核源，完整结果在 `bridge.json`。新增 Native/引擎 Python/Provider 0；没有重跑真实批次。

三类对抗验证：
- 错归属/无或多交付/未完成回合：不发布可信 ref；不猜最新文件。
- ref/oracle/scorer 漂移及已有分数：执行前拒绝或前后复核失败，旧字节保留；独审实测准入改源在 key 前停止，旧 usage/claim/unknown 不被重置。
- unknown/假成功：缺聚类数、行为覆盖不足、严格区 unknown、单写 passed=true 均不能完整成功；旧文本评分不能覆盖严格结果。复用 item ID 的原红已按实际成功 started seq 修复并复核。

已知界限：旧 c01–c04 目前只有独立数学参考，完整题目 oracle 尚未组装；不追认旧分数。原 delivery-only Native 回合行为是 partial。完整 runner-v2 尚未用新的 Native/Web/真实 Provider 全程验收；本次证据是来源/评分/调度的离线与真实纯评分接线，不是科研识别或 DeepSeek 验收。全 Gate 的原有失败未重跑或声称解决。

独审索引：`.cache/s04c-score-runner-review-20261114/REVIEW.md`、`.cache/s04c-admission-review-20261114/admission-review.test.ts`；来源/纯评分/行为各自原红、修复和 SHA 见当前 PROGRESS 与 `.cache/s04c-*-20261114/`。
