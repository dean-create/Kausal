# S04d：逐题批准预设

已接入主树：按原 question ID 逐题唯一匹配，拒绝/修改/不知道原文保留；混合主卡逐题识别，完整卡精确匹配；缺规则/歧义为 scenario_undefined，整组不发送部分答案。新增可选 questionId/kind 限制，旧普通规则保留。实际受管卡超过七行也可预先批准，首七个核心字段仍必需；不截卡。

run-one 同时保留 interaction/thread/turn/question ID、原问题与规则；错线程不答，非问题权限仍拒，传输异常立即失败/尝试中断。独审发现并复现“第一条交互已失败，后续并行交互仍回答”，包括第二张主卡被确认的真实可达路径；仅加 failure 入口守卫，原两例复核 2 pass/0 fail/4 assertions。

主树组合：`targeted-main.log` 17 pass / 0 fail / 78 assertions，15 旧重型测试按名过滤，没有把 filtered 算通过；`strict-main.log`六文件及依赖 exit 0。Root新增真实 answer 函数提取回归，阻塞 interrupt 时后续问题 answers POST 必须为0，防止日后去掉守卫。Root测试字面量类型首次编译失败保留在 strict-main-red.log，补 as const 后通过，未改运行逻辑。

作者唯一 Native 正常链：2 个本地假上游请求，实际上游收到 refuse=[拒绝]、change=[修改：保留原样本]、unknown=[不知道]；账本 known210/outstanding0/blocked=false。该证据对应守卫修前 run-one c8d3aa1…，修后62e0285…只跑了纯负例与类型检查，没有重复 Native。测试自有 node shim 仅设置项目 TMPDIR 后 exec 固定 node，未改 Codex 参数/权限/沙箱。新增真实 Provider0，不是 DeepSeek验收。

三类对抗验证：
1. 多题混答、拒绝变同意：纯单测/真实假上游原ID核对；反向篡改所有答案为确认的 mutant 确实失败。
2. 未知/重复ID/重叠规则：整组无答案；失败后同帧后续题与并行主卡均不得 POST，原红已关闭。
3. 伪主卡/假确认选项/错线程/传输失败：精确卡与kind隔离负控通过；错线程零调用，HTTP失败立即停止并保留错误，扩权仍 approve=false。

源码应用前后：`integration.json`；Root最终六文件：`main-pins.json`（runner.test含Root增加的停止回归，故不同于作者四目标原pin）。独审及完整原红：`.cache/s04d-responder-review-20261114/REVIEW.md`；作者修前/后源码与patch保留在 `.cache/s04d-responder-impl-20261114/before-guard/`及revised-*文件。

未验：修后新的 Native/Web 网络异常时序、真实 Provider、旧全 Gate。没有因本片局部绿灯改变这些状态。下一S05按 docs/data-changes.md 实施。
