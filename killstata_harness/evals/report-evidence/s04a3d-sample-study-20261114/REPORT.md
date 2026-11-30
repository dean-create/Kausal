# OLS/FE 实际样本身份：有界对象观察

2026-11-14。只读预研；产品源码/SDD/公共 contract 未改。最多六次公开合成拟合已用完，不再扩样本矩阵。真实 Provider、CLI、密钥、私有 Excel、依赖安装均为 0。没有声明来源认证、matched、科学识别成立或产品已修复。

## 原始证据与执行边界

- 已安装版本由 `environment.json` 实测：Python 3.12.13；Statsmodels 0.15.0；Linearmodels 7.0；Pyfixest 0.60.0；Pandas 3.0.5；NumPy 2.5.3。
- `source-pins.json` / `source-excerpts.txt` 固定上轮读取的 13 份真实项目/已安装库源码及行号。下文库相对路径均以 `/Users/cw/.killstata-harness/runtime/venv/lib/python3.12/site-packages/` 为根。
- 原始首轮脚本 `observe.py`、命令 `run-observation.sh`、`observation.stdout.log` / `observation.stderr.log` / `observation.exit.txt` 全保留。5 次拟合返回后，SM 两例、LM 一例完整观察；PF 两例因观察脚本误读 `_Y.index` 而产生真实 AttributeError，不能把这两条称为完整验收。
- 最后第 6 次只修观察类型假设，估计器/参数/数据/容差不变：`observe_pyfixest_final.py`、`run-sixth.sh`、`observation-sixth.{json,stdout.log,stderr.log,exit.txt}`。两次脚本进程退出码均为 0；首轮两条观察错误仍列在 `observations.json`，exit 0 不覆盖错误。
- 两个命令均 `/usr/bin/env -i`，使用自有 HOME/TMPDIR/MPLCONFIGDIR/NUMBA_CACHE_DIR、现有 venv、`-I -B`。未使用 dotenv 或继承 Provider 环境。
- 每例 25 行，先给源位置 1..25 显式 `rid=R001..R025`，然后逆序输入；故真实顺序不能用估计后连续编号重建。R001 的 y 缺失、R008 的 x 缺失，R025 是唯一 g=6 的 FE 单例；R001/R002 有相同面板键。身份为合成调用方声明，不是 reader 认证身份。oracle 按这些预先固定源位置排除，随后对库实际 y/x 输入作完全相等比较，没有调数值容差。

## 实际观察

| 分支 | 实际字段与手工 oracle | 可以得出的结论 |
|---|---|---|
| SM 公式 `ols("y ~ x", d)`，重复外部 index | nobs=23；`missing_row_idx=[17,24]` 相对本次逆序输入；`row_labels` 重复；`orig_exog` 只有 `Intercept,x`。以调用时位置快照排除两位置得到 ID 与 oracle 完全相同，实际 endog/x 也完全相同。 | 可以在拟合入口捕获 ID 顺序，再应用真实缺失位置；仅结果对象里的旧索引不能认证额外 ID。 |
| SM 公式原输入引用反例（同一拟合） | `r.model.data.frame is d` 为 true；拟合后仅修改 caller 的首个 rid，库 `data.frame.rid` 同步变成 `MUTATED_AFTER_FIT`。 | 不可事后把可变 `data.frame` 当调用时冻结源行。此反例只改测试身份值，没有更改估计结果或模型行为。 |
| SM ndarray，输入 reset index 后转数组 | nobs=23，row_labels=null，missing_row_idx=[17,24]，无 `data.frame`，orig_exog 为 (23,2) ndarray；endog 与 oracle 完全相同。 | 数组不保留额外 rid；无拟合时 sidecar 就 unknown。同 N、顺序看似正确、晚传一个 data 都不足以补证。 |
| LM `PanelOLS(..., entity_effects=True, singletons=False)`，重复面板键 | `not_null` shape=(25,), true=23；`_singleton_index` shape=(23,), true=1；nobs=22；dependent 仅 y，无 rid。先按 not_null，再按非 singleton 位置映射，22 个 ID 与 oracle 同序，实际 dependent y 完全相同。 | `not_null` 只反映缺失剔除，不能单独当最终样本。需调用时输入 ID 快照与两阶段位置掩码绑定。 |
| 同一 LM 对象的索引成员判断反例 | `d.index.isin(model.dependent.index)` 得 23 行，错误多认 R001（与真正使用的 R002 共享键）；真正物理样本=22。 | 索引成员判断不能解决重复键；这证明该映射策略在本夹具失效，不单凭它称产品当前已复现 bug（当前 v2 仍 unknown）。 |
| PF FE + fweights，reset index 输入（第六次） | `_N=44`、`_N_rows=22`、weights=(22,1)、sum=44；`_data`=(22,7)，额外 rid 列保留；`_data.rid` 为 oracle 的真实 22 行同序。`_Y` 为 (22,1) ndarray；`_Y_untransformed` 是 (22,1) DataFrame，index 与 `_data` 同为 `[1..16,18..23]`，原 y 与 oracle 完全相同；`_na_index=[0,17,24]`。 | 该锁定默认保数据路径可从实际 `_data` 提取声明 ID；物理身份是 22 行，不能按统计 N=44 扩成 44 个 ID。库对象属性仍可变，不认证源文件或执行未被篡改。 |
| PF 普通 FE + 重复外部 index（首轮第四次）及同配方 fweights（第五次） | 拟合返回后观察脚本访问 `_Y.index` 报错；原 warning 为 1 singleton dropped。 | 不把部分运行归为完整观察；重复外部 index 的 PF 独立正例仍待专门小切片。第六次未重复跑该普通 FE 分支。 |

成功完整观察的真实 22 行顺序为：`R024,R023,R022,R021,R020,R019,R018,R017,R016,R015,R014,R013,R012,R011,R010,R009,R007,R006,R005,R004,R003,R002`。SM OLS 不删 FE 单例，顺序在此前加 `R025`，共 23 行。完整数组与布尔掩码在 JSON 原日志，不以本文摘要替代。

## 源码调用链与确切边界

1. 项目 `research.py:11-18` 只导出 API；`research_identity.py:141-172` 根据声明 SHA/readSpec/原坐标生成 ID，`175-216` 只 hash 显式组件；它们不建立模型绑定。`save_result.py:64-80` 的旧 `_mask` 依 `data.index.isin(used)`；`180-205` 仍给 v2 unknown。三库 used 入口分别为 `283` 的 PF `_data.index`、`330` 的 LM dependent index、`371` 的 SM row_labels；目前不是显式源 ID 提取。行号以 source-pins 内冻结内容为准。
2. SM `base/model.py:197-211` 先 subset/公式处理，`235-246` 将 missing_idx 传给构造器并把输入原引用挂到 `mod.data.frame`；`base/data.py:75-86` 处理缺失并保 orig_endog/exog，`273-297,321-351` 合并缺失位置并删行，`422-433,584-590` 的 row_labels 来自 pandas index。缺失位置是相对本次送入公式的 subset 后数据，不是原文件坐标。
3. LM `panel/model.py:315-338` 构造 PanelData/原 index 并验证；`475-490` 删 y/x/weights 缺失并设置 `_not_null`；`1245-1268` 的 `singletons=True` 默认实际上保单例，传 False 才进入删除；`1284-1307` 对缺失后的样本再用 `_singleton_index` 删行；`727-737` 的结果保存的是最终 dependent index 与原缺失掩码。`panel/data.py:213-233` 接受两层 MultiIndex/拷贝数据、`297-304` 按布尔位置删，不赋予来源 ID。
4. PF `estimation/api/feols.py:28-45` 确认当前 API 默认 `fixef_rm="singleton"`, copy/store=True, lean=False；`FixestMulti_.py:123-131` 首次 reset_index，`models/feols_.py:280-291` split 后再 reset_index；`403-423` 造设计矩阵，`446-453` 让 `_data` 按实际 dependent 保留行，`455-471` 将统计 `_N` 与物理 `_N_rows` 分开。`formula/model_matrix.py:349-369` Formulaic drop 缺失，`108-154` 删非有限值/单例并累计 `_na_index`；`models/feols_.py:536-549,580-583` 拟合前将 `_Y` 转 demeaned ndarray 再作权重变换，所以不能把拟合后的 `_Y` 当原始 y 或有 index 的 DataFrame。`1109-1134` 显示 store_data=False/lean 可能删除这些证据；本轮未拟合该分支，不能推定始终可提取。

## 最小后续接口建议（未定稿、未改 SDD）

- c2 只负责 reader opt-in 行 ID。保持默认 None 与读法语义；模型样本绑定另开一个小切片，不能因为 ID 列存在就将样本改成 matched。
- 拟合适配器在实际调用库前捕获不可变的有序身份组件快照（列/source_ref/namespace/每行 ID）并与本次模型对象、库版本、具体入口绑定；拟合后取实际 used 位置/ID，立即核形状与物理行数并生成现有 `hash_row_identities` 摘要。保存时只接显式的该次 binding；缺失则保 unknown。仅在调用者 data.attrs 或模型上填字典不能构成该 binding。
- SM 公式：捕获 subset 已应用的确切 data 行顺序，使用本次 missing_row_idx；需同时验证实际 design/endog 行数与提取顺序一致。SM 数组：必须在数组生成/模型调用时共同捕获 sidecar；既有任意 ndarray 结果事后不能重建来源。
- LM Panel：不把 rid 塞进 entity/time index，避免改变 FE 含义；从调用时同一 data 构造 y/x/weights并保存身份顺序，组合缺失掩码与 singleton 掩码。不要按 panel 标签 join；无调用时快照，即使有 `_original_index` 也 unknown。
- PF 当前已观测的 Feols 保数据路径：可读 `_data` 的显式身份列，核 `_N_rows`、`_Y_untransformed` 行数/顺序。首步范围锁定当前版本/具体类/保数据设置；缺列、重复复合身份、缺物理行数、坏 shape、store_data=False/lean 丢证据均 unknown 或明确拒绝绑定，不能回退用 `_N`、旧 index、晚补号。输入身份本身非法应明确拒绝；“有效拟合但无法证源”应保结果且 alignment unknown。
- 这只是调用与样本的声明性绑定；S04b 仍须核 reader/输入只读快照、代码和真实执行回执。不能把 binding 对象或 library_extracted 提升成 managed_execution/provenance_verified。

## 后续必须真运行的正反验收

| 可能出错方式 | 本轮事实/后续验收 |
|---|---|
| 重复索引、同 N 换源行或 reset_index 被当完整匹配 | 本轮 LM index membership 多认 R001 已实际观察；未来绑定测试须使此坏策略真失败。再给两套同 N 不同 rid 数据、身份正确保留的重排正例；后者 set hash 相同而 ordered hash 改变。 |
| 缺失之后漏 singleton 阶段，或 fweights 把物理行数扩成 N | 本轮 LM 25→23→22 与 PF 44/22 已实际观察；未来测试必须分别杀掉 singleton 步和以 N 扩行的变异。无 singleton 正例/不同缺失来源与权重缺失分支尚未实跑。 |
| 拟合后可变属性或旧 attrs 冒充调用时来源 | 本轮 SM data.frame 原引用改变 rid 已实际观察；未来绑定必须保持旧 snapshot、拒绝错模型/错 source/ref/namespace/缺组件与 caller 伪 attrs；不能从失证分支 fallback matched。 |

未验证：真实 reader ID→三库→save_result 贯通、任何产品绑定代码、无 singleton 正控、复杂公式/split/多模型/PPML/IV、SM subset 与额外权重缺失、LM other effects/双向递归 singleton、PF store_data=False/lean、多表身份完整性、值变化回执、来源认证、独立科学数值/识别与真实 Provider。Root 要求首链 OLS/FE，因此不扩 IV。

工具披露：子代理 `sample_binding_design`；本次未调用 skill 或 MCP。
