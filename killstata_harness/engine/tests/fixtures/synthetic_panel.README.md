# 可公开的合成多表面板基线

这两份 CSV 专为本项目测试生成，不读取任何用户文件，不使用原 Excel 的数值或特征，可以随仓库分发。它们不替代原 gf.xlsx / test_datasets.xlsx 的 9545 行基线；两条基线应分别报告。

## 数据与已知参考

- predictors：8 个合成实体、2015–2020 六年，共 48 行，列为 unit_id、year、x。
- outcomes：同样 48 个匹配键，另有 U9999 在 2015、2016 的两行，仅用于检查未匹配记录明确进入合并证据。
- 两表的 unit_id + year 均唯一，正确一对一内连接得到完整的 48 行平衡面板。

生成器只使用 Python 标准库的有理数与十进制格式化。令实体位置 i=0,…,7，时期位置 t=0,…,5：

    a_i = 2i - 7
    b_t = 2t - 5
    c_i = a_i² - 21
    x_it = 3i/2 + 7t/10 + a_i b_t/4
    e_it = c_i b_t/40
    y_it = 100 + (5/2)x_it + 4i + t²/2 + e_it

双向固定效应残差化后的 x 为 a_i b_t/4。e 的实体、时期均值为零，并且 sum(a_i c_i)=0，因此有限样本的正确 TWFE 斜率恰为 **2.5**，同时残差非零。

以实体单向聚类、关闭 k 与 G 小样本修正时，斜率的 CR0 sandwich 方差可由 DGP 解析得到：

    sum(a_i²) = 168
    sum(a_i² c_i²) = 81024
    Var_CR0(beta) = 81024 / (100 × 168²)

测试对 pyfixest 显式设置 k_adj=False / G_adj=False，对 PanelOLS 显式关闭 debiased、auto_df、count_effects 与 group_debias，再和带实体/年份虚拟变量的 statsmodels OLS（use_correction=False）及上述解析方差对照。选择 CR0 仅为跨实现的确定性数值基准，不是产品推断默认值建议；8 个聚类也不构成可靠推断或识别有效性的证据。

夹具有意使漏掉固定效应的 pooled OLS 偏离 2.5；把实体标签反向错配后，虽然仍为 48 行，TWFE 斜率变为 -2.5。测试同时证明这些错误路径可以被夹具区分，并使用真正的 checked_merge 拒绝重复键，不静默去重。

## 再生成与核对

在 engine 目录，先向临时目录再生成并比较；不要用生成器覆盖任何用户输入：

~~~sh
python tests/fixtures/generate_synthetic_panel.py <临时输出目录>
PYTHONPATH=src <受管Python> -m pytest tests/test_public_panel_baseline.py -q
~~~

CSV 固定 UTF-8、LF 换行、六位小数和行顺序；不含随机种子、时间戳或外部路径。锁定 SHA-256：

| 文件 | SHA-256 |
|---|---|
| synthetic_panel_predictors.csv | c77c54d25b2d93dcc5bccf316f5a85883517fbf8e474ca61a08f9f8ea132b36c |
| synthetic_panel_outcomes.csv | 47ea4a98eb6f1a8cb51ee695fdc352f0ff5f220c42c17f6fb98c2b6c71b24c92 |

本基线检查公开资产、确定生成、合并关系、固定效应估计、明确口径的协方差和结果导出；不验证真实数据质量、用户研究决定或因果结论。
