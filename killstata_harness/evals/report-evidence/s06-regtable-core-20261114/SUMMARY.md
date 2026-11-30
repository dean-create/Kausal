# S06 A1：统一来源的论文表核心

主树新增regtable核心及测试；models只收不可变原始bytes，内部严格reader同时解析/求SHA，不接受可变document与旧hash拼接。共享read_result_bytes复用原解析/validator，路径reader保原单次有界读取；该reader新增及旧回归31方法/53subtests绿，原缺接口红保`.cache/s06-result-bytes-20261114/original-red.log`。

Root一次最终组合：`targeted-main.log` **15 passed / 49 subtests passed**（12表方法+3bytes方法）。CAS/共享依赖SHA在integration.json。按名字跨模型对齐，缺项/unknown/n/a分开，每cell保实际SHA与字段指针；不重新估计。

实际主树排版：`tables/`含三个独立公开合成冻结结果的table.json、MD/CSV/TeX，19行；summary.json记录原source SHA和逐文件SHA，三格式重复同字节，仅改精度/星号时源SHA不变。包入口需要既有pydantic；额外尝试`python -S`在导入包时失败，未创建产物。使用正常产品环境后成功，六个科学计算模块均未导入；不把函数stdlib导入表述成整个产品包无依赖。

三类对抗验证：
1. 参数顺序/缺项错列：按原唯一名字对齐，实际三库146个来源指针核验；取消name对齐mutant真失败。
2. unknown当已知、星号边界：缺p不加星，最长前缀evidence不覆盖更具体已知字段；unknown normal不推出df n/a，原红修后仍unknown，已知normal仍不适用；错误p阈值mutant真失败。
3. 输出注入/错误输入：MD/TeX转义及CSV公式形态文本保护；负数带星的派生文本原红修后加保护，纯负数保持数字；坏raw/自报hash/错长/重复名/越界p拒绝，不改原文件。

独审两原红与修后原例闭合在`.cache/s06-regtable-core-review-20261114/REPORT.md`，原/中间候选保before-unknown-df和before-csv-negative-stars。未运行拟合/Native/Provider，未给来源或科研真实性认证。DOCX/XLSX、固定导出服务、Web、报告/图/完整包尚未接。
