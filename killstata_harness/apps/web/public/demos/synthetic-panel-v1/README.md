# 公开合成演示

scripted-offline：本机预设上游驱动真实 Gateway / Codex / pyfixest 0.70.0。播放只读，不调用模型或执行程序。一次完整预设确认只用于隔离录制，不代表观看者授权；不是DeepSeek能力或科学识别验收。

公开原CSV 989/1115 bytes，48/50行；one_to_one inner得到48行、8实体、2015–2020。实际受管双FE/CRV1系数与DGP 2.5核对；固定克隆重算四个标准JSON/CSV并逐字节比较。outputs/package.zip 为完整离线可携带复现包（已在空目录连续重跑两次校验逐字节一致），下载后可按包内 source/code/requirements.lock 准备环境并运行 `python package.zip --output <新的绝对空目录>` 独立复现（仅验证可带走与计算复现，不替代网页实时计算）。派生report.md/inspection.json未由克隆生成，不授reproduced标签。

公开结果卡将已核受管JSON列名显示为x；canonical产物保留原字节与SHA。DGP无随机数，seed不适用。重新录制：bun --no-env-file scripts/record-demo.ts --output <不存在的新目录> --evidence <本机证据目录>。需受管Python和锁定Codex，不需模型密钥。代码SHA见outputs/source-pins.json；复现不证明研究结论。
