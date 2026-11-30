# 公开合成演示

scripted-offline：本机预设上游驱动真实 Gateway / Codex / pyfixest。播放不调用模型、不执行程序。预设确认只用于隔离录制，不代表观看者授权；不是 DeepSeek 能力或科学识别验收。

两CSV固定公开字节为989/1115；48/50行，一对一内连接48行、8实体、2015–2020。FE系数来自实际 main_result.json，与公开DGP2.5核对。没有运行OLS或完整稳健性；8聚类的推断需谨慎。

重新录制：在项目根执行 bun --no-env-file scripts/record-demo.ts --output <不存在的新目录> --evidence <本机证据目录>。需要已配置的受管Python和锁定Codex，不需要模型密钥。DGP无随机数，seed不适用；代码与引擎SHA见outputs/source-pins.json。录制时间/ID可变，同语义与原输入SHA不变。analyze.py经实际干净目录重跑，结果文件逐字节一致；复现不证明研究结论。
