# 方法库评估：缺口、候选与安装方案（未安装，等待批准）

日期：2026-11-08。版本、发布日期、许可证来自 PyPI 页面（pypi.org/pypi/<包名>/json）的实际读取；**依赖列表只读到了 wildboottest 的**，其余在安装前要再核对。当前运行环境没有安装下列任何一个包。

| 需求 | 候选包 | 最新版本（发布日） | 许可证 | 备注 |
|---|---|---|---|---|
| 交错 DID（Callaway–Sant'Anna） | `csdid` | 0.4.5（2026-10-27） | **元数据自相矛盾**：license 字段写 MIT，分类器写 Apache | 来自 d2cml-ai，`requires_python` 未声明；安装前要看仓库里的 LICENSE 原文 |
| 交错 DID（Callaway–Sant'Anna 等） | `differences` | 0.3.0（2026-04-12） | **GPLv3** | Python ≥3.10 |
| 密度/操纵检验（RDD） | `rddensity` | 3.0（2026-05-21） | **GPL-3.0-only** | Python ≥3.10 |
| 合成控制 | `pysyncon` | 1.7.0（2026-09-13） | MIT | Python ≥3.8 |
| 野聚类自助法（pyfixest 的 `wildboottest()` 依赖它） | `wildboottest` | 0.3.2（2024-09-01） | MIT | 依赖 numba≥0.57、numpy、pandas、statsmodels、tabulate；**numba 较重**，要确认与 Python 3.12 及现有 numpy 2.x 兼容 |

## 还没有现成实现的诊断（不是包的问题，是整个生态里没找到现成的）
- 有效 F（Montiel Olea–Pflueger）与 Anderson–Rubin 置信集：linearmodels 只提供第一阶段的 `f.stat`（稳健时是 chi2）。引擎现已有实验性的单工具/单控制/同方差经典 AR-F 数值核心 `ar_f.py`（未进入静态 Registry，详见仓库根 `e.md`）；有效 F 与稳健 AR 置信集仍需手写，必须声明并附验证文件。
- PSM 对不可观测混杂的敏感性分析（Rosenbaum 界）：没有核实到可用的库。

## 许可证的提醒
GPL 类许可证（`differences`、`rddensity`）对“分发”有要求。Kausal 现已提供对外内测安装包分发，发行底座环境严格保持零 GPL 传染依赖，不将 GPL 包打入底座镜像或安装包；如用户在各自本机按需评估扩展库，仍须遵守相应开源许可证义务。我不是法律意见，只是标出来。

## 如果你批准，安装方案（不动全局环境）
1. 在 `engine/requirements.lock` 里加入锁定版本（先用 `uv pip compile --generate-hashes` 生成带哈希的版本，核对 `csdid` 的许可证原文）。
2. `bun run setup python` 重装到项目自己的运行环境（`~/.kausal/runtime`，兼容回退旧 `~/.killstata-harness/runtime`），不碰全局。
3. 跑全量 Python 测试。`engine/tests/test_method_cards.py::test_cards_do_not_promise_unavailable_tools` 会失败，提醒同步更新方法卡里“没装/不可用”的说法。
4. 给每个新库补一道有标准答案的评测题和技能里的可运行代码块。

## 需要你决定
- 是否批准安装：哪些、哪个版本；对 GPL 包是否接受。
- 在批准之前，模型遇到这些方法只能：手写（必须声明并附验证文件）或告诉用户做不了。
