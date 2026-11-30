# 真实测试模型与用量核对

2026-11-15，按原始result/batch-result逐项核对；不是Codex开发会话自身用量。

| SCNet模型 | 实际推理请求 | 已知token | 状态 |
| --- | ---: | ---: | --- |
| GLM-5.3-Flash | 5 | 18318 | 单次文本链3493 + 三题四调用14825 |
| DeepSeek-V4.1-Flash | 1 | unknown | HTTP402，无usage |
| Qwen3.8-Flash | 1 | unknown | HTTP402，无usage |
| Kimi-K3.1-Pro | 1 | unknown | HTTP402，无usage |
| MiniMax-M3.1-Flash | 1 | unknown | HTTP402，无usage |

共9次推理，已知18318、另4次unknown；原预留4016384不是实耗。GLM三题是table_facts/causal_boundary/tool_readback，不代表科研数值链验收。S07/C及当前S08的假上游/Python/取消探针不计真实Provider token。

用户告知官方DeepSeek凭据恢复后，本次只对首个官方条目GET `https://api.deepseek.com/v1/models`，HTTP200，模型列表deepseek-flash/deepseek-v4-pro；推理请求0，未改原owner/旧unknown。凭据仅内存Header，不落本记录/设置/URL。此证据只说明鉴权，不等于已验真实推理/工具/费用额度。

原件：`.cache/real-glm-smoke-actual-20261114/real-result/result.json`，`.cache/multi-model-actual-20261114/{scnet-glm,scnet-deepseek}/batch-result.json`，`.cache/multi-model-402-actual-20261114/{scnet-qwen,scnet-kimi,scnet-minimax}/batch-result.json`，`.cache/deepseek-auth-restored-20261115/AUTH.json`。未重新推理或重做旧批次。

## 后续获批官方批次（原记录保留）

用户确认Snapshot-02有限续排后，官方deepseek-flash三题4请求全部通过，新增已知16202（input15753/output449，cached input6912与reasoning241已含在各自子集）。当前累计13请求、known34520、原4unknown/4016384预留不变，无新pending。详见[真实首评](../deepseek-official-synth3-20261115/SUMMARY.md)。S09本机假模型usage不计入此真实账。用户追加GLM可多用的授权已登记，后续GLM实际批次另列。


2026-11-15 GLM研究首批追加：SCNet GLM-5.3-Flash CSV首请求HTTP401/未返回usage，新增1unknown/保留1004096预留，不记实际0token，Excel未启动。累计14请求/known34520/5unknown/总预留5020480（非实耗），owner seq39/无pending；原账与此前数字保留。详见[本批原证据](../glm-research-20261115/SUMMARY.md)。
