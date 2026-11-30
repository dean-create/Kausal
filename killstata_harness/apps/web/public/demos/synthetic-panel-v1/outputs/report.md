# 合成两表面板演示

录制源为 scripted-offline：本机预设上游驱动真实 Gateway、Codex 和 Python 引擎。回放不调用模型。

## 检查与连接

predictors 48 行，outcomes 50 行；按 unit_id + year 一对一内连接得到 48 行、8 个实体，2015–2020 年。右表另外两行未匹配，完整计入 data_checks.json；没有静默去重。

## 一次预设规格确认与 FE

主规格 y ~ x | unit_id + year；按 unit_id 聚类。录制时预设确认只适用于这个隔离演示，不代表观看者授权。

| 变量 | 系数 | CRV1 标准误 |
|---|---:|---:|
| x | 2.5 | 0.193932471503 |

这是实际 pyfixest 结果；与公开 DGP 的 2.5 核对。8 个聚类不足以支持可靠渐近推断，不作因果解释。没有运行 OLS、野聚类自助法或其他稳健性，不宣称已完成完整研究链。

## 文件与复现

analyze.py 从两份只读原始 CSV 生成全部结果；save_result 保存模型与样本掩码，SampleFlow 保存样本流转，DataChecks 保存匹配证据。Gateway 另在干净目录重跑并逐字节比较，复现状态见交付卡；复现不证明识别有效。
