# 分组弱点报告 v2

模型绑定仅指请求配置；pin链不授来源认证、科研结论或候选权限。未知保留在总记录分母；产物复现不等于原因复现。

| 分组 | 模型 | 任务类型 | 总记录 | 严格通过 | 严格失败 | 未评分 | 无效 | 未知 |
|---|---|---|---:|---:|---:|---:|---:|---:|

费用分列见JSON：actual、context、knownSubtotal、reserved分别保存；不回填、不叠加。归因仅candidate，reproduced为空。

## 普通诊断记录

各记录独立且未评分，不加入科学分母；context/provider快照/报告token均非实际结算，actual/reserved未知。

| 记录 | 输入 | 观察覆盖 | 参数拒绝 | 可信读取 | 重复可信读取 | 输出限制 |
|---|---|---|---:|---:|---:|---:|
| ordinary-1 | matched | unknown | unknown | unknown | unknown | unknown |
| ordinary-2 | matched | complete | unknown | unknown | unknown | unknown |
| ordinary-3 | matched | complete | 1 | 2 | 1 | 1 |
