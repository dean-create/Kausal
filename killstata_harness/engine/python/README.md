# killstata Python Toolbox

该目录包含 KillStata 的 Python 计量经济学基础工具库与各方法运行器。

## 目录结构

```text
python/
├── econometrics/                  # 计量经济学核心工具
│   ├── __init__.py                # 包初始化，导出核心方法
│   ├── data_preprocess.py         # 数据预处理工具（来自 Econometrics-Agent）
│   ├── data_schema.py             # 数据模式与列元数据定义
│   └── econometric_algorithm.py   # 计量方法实现（来自 Econometrics-Agent）
├── count/runner.py                # 计数模型运行器
├── data_import/runner.py          # 旧版数据集/阶段导入运行器（由 runner_bridge.py 绑定；新研究主链用 tables.py）
├── glm/runner.py                  # 广义线性模型运行器
├── heterogeneity/runner.py        # 异质性分析运行器
├── iv/runner.py                   # 工具变量（2SLS）运行器
├── iv_test/runner.py              # 工具变量有效性检验运行器
├── mcda/runner.py                 # 多准则决策分析运行器
├── multinomial/runner.py          # 多分类模型运行器
├── panel/runner.py                # 面板模型运行器
├── panel_fe/runner.py             # 面板固定效应运行器
├── preprocess/runner.py           # 数据预处理运行器
├── psm/runner.py                  # 倾向得分匹配运行器
├── pyfixest/runner.py             # pyfixest 固定效应运行器
├── quantile/runner.py             # 分位数回归运行器
├── rdd/runner.py                  # 断点回归运行器
├── recommend/runner.py            # 方法推荐运行器
├── rlm/runner.py                  # 稳健线性回归运行器
└── wls/runner.py                  # 加权最小二乘运行器
```

## 调用方式

以上模块由 `engine/src/killstata_econometrics_engine/runner_bridge.py` 在 Python 进程内直接加载调用，供引擎统一能力路由与研究脚本复用（不再经由 TypeScript 包封装）。详细 Python 研究 API 见 [../RESEARCH_API.md](../RESEARCH_API.md)。

## 许可与来源

- 核心计量与预处理实现来自 [Econometrics-Agent](https://github.com/FromCSUZhou/Econometrics-Agent)
- 遵循原项目 Apache 2.0 许可协议
