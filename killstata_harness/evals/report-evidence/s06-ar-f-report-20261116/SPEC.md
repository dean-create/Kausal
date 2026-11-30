# AR-F 报告和完整复现包

## 报告

- 复用现有 report-models、reports、报告文件和 ZIP 路由。AR-F 只选此交付已冻结的受管主 JSON。Gateway 以交付和 v3 私有完成事实核对来源。支持 `uncertainty: "ci"`、`stars: false`，单模型，排版选项不改变估计。AR-F 与回归结果不能合并在同一表中。
- 原 `ReportRequest` 和 Python manifest 不增加输入字段。CLI 按冻结结果的 schema 选择固定 renderer。AR-F `ReportRecord` 可选 `resultKind: "arci"`。原记录无此字段，文件名、选项和回归输出保持。AR-F 文件仍九件，`confidence-set.svg` 代替 `coefficients.svg`，其余依次 `table.json`、`table.md`、`table.csv`、`table.tex`、`table.docx`、`table.xlsx`、`report.md`、图、`derivation.json`。
- Python 新增 `build_ar_f_report(models, *, title, interpretation, limitations, precision, uncertainty, stars)`，与现有 build_report 输入相同。严格读原字节、保留整个置信集和每个数字及开闭的 ID、SHA、字段指针。表数据 `killstata_ar_f_confidence_table` v1。复用原表通用排版及 Office 固定 ZIP 写法，正确标题与行含义。无穷、双尾、空集和单点明确，图可用按顺序的示意图并明示非比例。固定源和表注，HTML、CSV 和 LaTeX 遵守原转义。不重新估计。
- 浏览器对 AR-F 显示置信集编辑和下载，隐藏无意义的 SE/星号选项。GET 恢复旧版与报告版本切换沿现有守卫。

## 归档

- 原 v1 主分析包、v2 含报告包同一 bootstrap。可选 `resultKind: "arci"` 同时出现在归档 manifest 和 run；v3 受管执行、观测与纯 AR-F 结果对应。AR-F 环境以观测的 python/numpy/pandas/scipy 为准，原 OLS/FE 的 pyfixest 绑定仍强制。原严格输入、冻结主文件、代码、读法和四件重放哈希不变。
- v2 只由当前分析包主结果重建对应 AR-F 报告。从分析实际输出核 SHA 后传给固定报告副本，逐一比较九件派生物；报告 kind 与分析 kind 一致。验证跨类型或未知字段、错冻结结果、错归属、篡改 metadata 均拒。引擎仅从本地独立完成，浏览和打包 0 Provider。
- 单个公开合成、已完成受管 AR-F 用于实际下载及固定 Python 重放，保存原件不变、四分析和九报告均字节匹配的证据。沿用旧定向回归检查兼容，不重做已完成科研估计。
