# 公开合成面板演示

实际固定产物：model.result.json、model.result.csv、run.observed.json、data.preview.observed.json。两CSV 48/50行，一对一内连接48行、8实体、2015–2020；pyfixest 0.70.0 双FE/CRV1系数2.5。8个聚类不足以支持可靠渐近推断，不作因果解释。

完整离线复现包位于 outputs/package.zip（已在两个空目录独立运行 `python package.zip --output <空目录>` 两次校验逐字节一致）。本说明与inspection.json仅从冻结四产物/读取回执确定性派生，不属于固定克隆的四文件重放范围。没有运行OLS或完整稳健性，也不替代网页实时计算。公开结果卡仅把受管JSON列名精确投影为x；标准JSON/CSV字节、系数和SHA保持原样；标签投影不是科研或来源认证。
