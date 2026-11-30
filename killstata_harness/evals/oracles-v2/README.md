# 独立数值参考 v2

只读既有公开case字节；旧case/reference/score与首评不修改。当前c01描述统计、c02 HC1、c03 firm-CRV1、c04 region-CRV1的数学参考已独立计算并交叉核。

每题numeric.json保全系数、SE/t/p/CI、具名完整vcov、推断df/SSC、物理行数/统计N和原始CSV记录坐标；provenance.json记录输入、builder与数值SHA/版本/预定容差。描述标准差ddof=1；整数必须exact。新v2结构数值容差rel1e-8/abs1e-10预先固定，不以旧文本四舍五入阈值替代。

它们不是completeSuccess或数据识别证明。随机run/spec ID、字节指纹与自由说明属于source-bound工程检查，不能从结果抄入当科研真值。实际行身份/有效读法与scorer expected配置仍须组装；缺项保持unknown。

复算时运行产品 Python `build_numeric.py NEW_OUTPUT_DIRECTORY`，目标已存在即拒绝，不覆盖本目录或旧数据。原历史计算日志/pins 曾位于本机未入库的 `.cache/s04c-oracle-20261114`（不随仓分发），本目录 `numeric.json` 与 `provenance.json` 为独立固化参考；numpy/SM 最大 vcov 差约 1e-17；FE 另有 LM 系数交叉核。
