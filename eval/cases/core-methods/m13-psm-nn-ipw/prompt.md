我上传了经典的 Dehejia–Wahba NSW 职业培训样本 `nsw_dw_analysis.csv`，想评估参与职业培训（`treat`）对 1978 年实际收入（`re78`）的影响。

请严格使用干预前的人口学协变量 `age`、`age_squared`、`education`、`black`、`hispanic`、`nodegree` 构建 Logit 倾向得分模型，并完成以下分析：
1. 检查倾向得分的共同支撑（common support / 重叠度）并展示分布情况；
2. 在倾向得分的 logit 尺度上取 `0.2 × sd(logit(ps))` 作为卡尺，进行有放回的 1:1 最近邻匹配（距离并列时等权拆分），报告匹配后的处理组平均处理效应（ATT）以及匹配后所有协变量的最大绝对标准化均值差（max |SMD|）；
3. 基于同一组 Logit 倾向得分，计算归一化权重（Hájek）逆概率加权（IPW）的总体平均处理效应（ATE）及其标准误，并核查加权后的协变量平衡性。
