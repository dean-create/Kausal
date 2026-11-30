# Public synthetic demo. Deterministic rational DGP; no RNG (seed: not applicable).
import json
import os
from pathlib import Path
os.environ['MPLCONFIGDIR'] = str(Path('.matplotlib').resolve())
import warnings
warnings.filterwarnings('ignore')
import pandas as pd
import pyfixest as pf
from killstata_econometrics_engine.dataprep import DataChecks, checked_merge
from killstata_econometrics_engine.ledger import SampleFlow
from killstata_econometrics_engine.research import save_result

left = pd.read_csv('../inputs/synthetic_panel_predictors.csv')
right = pd.read_csv('../inputs/synthetic_panel_outcomes.csv')
checks = DataChecks()
flow = SampleFlow(left, '公开 predictors 表', key=['unit_id', 'year'])
df = checked_merge(left, right, ['unit_id', 'year'], relationship='one_to_one', checks=checks, flow=flow, left_name='predictors', right_name='outcomes')
checks.variable(df, 'x', unit='合成单位')
checks.variable(df, 'y', unit='合成单位')
checks.save('data_checks.json')
flow.save('sample_flow.json')
df.to_csv('matched.csv', index=False, lineterminator='\n')
facts = {'leftRows': len(left), 'rightRows': len(right), 'matchedRows': len(df), 'entityCount': int(df.unit_id.nunique()), 'years': [int(df.year.min()), int(df.year.max())]}
open('inspection.json', 'w').write(json.dumps(facts, ensure_ascii=False, indent=2, sort_keys=True) + '\n')
model = pf.feols('y ~ x | unit_id + year', df, vcov={'CRV1': 'unit_id'})
result = save_result(model, 'main_result.json', data=df, label='合成演示：双向固定效应')
coefficient = result['coefficients']['estimate'][result['coefficients']['names'].index('x')]
standard_error = result['coefficients']['std_error'][result['coefficients']['names'].index('x')]
report = f'''# 合成两表面板演示

录制源为 scripted-offline：本机预设上游驱动真实 Gateway、Codex 和 Python 引擎。回放不调用模型。

## 检查与连接

predictors {len(left)} 行，outcomes {len(right)} 行；按 unit_id + year 一对一内连接得到 {len(df)} 行、{df.unit_id.nunique()} 个实体，2015–2020 年。右表另外两行未匹配，完整计入 data_checks.json；没有静默去重。

## 一次预设规格确认与 FE

主规格 y ~ x | unit_id + year；按 unit_id 聚类。录制时预设确认只适用于这个隔离演示，不代表观看者授权。

| 变量 | 系数 | CRV1 标准误 |
|---|---:|---:|
| x | {coefficient:.12g} | {standard_error:.12g} |

这是实际 pyfixest 结果；与公开 DGP 的 2.5 核对。8 个聚类不足以支持可靠渐近推断，不作因果解释。没有运行 OLS、野聚类自助法或其他稳健性，不宣称已完成完整研究链。

## 文件与复现

analyze.py 从两份只读原始 CSV 生成全部结果；save_result 保存模型与样本掩码，SampleFlow 保存样本流转，DataChecks 保存匹配证据。Gateway 另在干净目录重跑并逐字节比较，复现状态见交付卡；复现不证明识别有效。
'''
open('report.md', 'w').write(report)
print(json.dumps({'nobs': result['nobs'], 'coefficient': coefficient}))
print('ANALYSIS_OK')

