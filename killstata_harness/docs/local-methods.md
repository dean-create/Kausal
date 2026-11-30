# 本地方法包与实验执行

方法包保存代码和接口，用户选择确切版本后供当前工作区检索。保存、启用、加载、自检、同输入参考比较、包外独立资格是不同记录；当前实验执行不会自动提升独立资格。

## 保存与使用

1. 在输出目录准备 `killstata_method_draft` v1 JSON 及其引用的 `.py`/`.json`/`.md` 文件；完整字段见 [共享类型](../packages/contract/src/method-package.ts)。文件清单必须有实际 SHA256/字节数。入口提供 `run(frame, parameters)`，返回纯 JSON 数值结果。
2. 在「本地方法」选择 JSON 及其 SHA，预览后保存；选择确切内容 hash 启用。启用只允许检索和读取，执行还需主规格完整确认。选择旧 hash 可回滚；禁用保留历史。
3. 让研究助手在 `research_spec.execution.codeRef` 引用已启用包的 `{kind:"method_package",packageId,contentHash,selectionRevision}`。也可引用当前 outputs 内的单个普通 `.py` 文件：`{kind:"workspace_python",path,sha256,bytes}`。
4. 在同一张主规格卡核对输入、按序处理、角色、模型参数和代码版本；确认后 `research_run` 只收 `specId`。代码、输入、启用选择或实质参数变化会使旧批准失效，冻结历史仍可查看。

## 当前实验接口

当前 codeRef 执行支持经典同方差 AR-F：一个被解释变量、一个内生解释变量、一个工具变量和一个控制变量；四角色不同，无固定效应/聚类/权重，截距为真、alpha=0.05、缺失直接拒绝。数据处理先在完整方案中明确，不自动删行或换变量。

`frame` 是仅含四角色列的普通 pandas DataFrame，RangeIndex、空 attrs。`parameters` 固定八项：

```python
def run(frame, parameters):
    # dependent/endogenous/instrument/control 是四个实际列名。
    # alpha=.05, intercept=True, homoskedastic=True, missing="error"。
    # 返回 killstata_ar_f_result v1；包括 nobs/alpha/dfn/dfd/confidenceSet。
    ...
```

结果的完整结构见 [AR-F 契约](../packages/contract/src/arci.ts)。置信集可为有界、无界、两射线、单点或空集；有限端点闭合，无穷用 null/open。不得附加 passed、known、used_rows 或伪身份字段。

包的适配器必须 `json`/`path=null`；输入要求和唯一键须在实际四列上成立，声明参数须与固定八项相容。缺库或版本不符会停止执行，不自动安装或替换。手写代码只支持单文件；多文件依赖请先保存为方法包。

## 结果与边界

执行通过既有本机权限档案：候选只收到本次四列数据与已确认代码。候选命令结束并关闭后，另一个进程读取独立副本运行同输入参考；两份原始结果分别保留。网络、原研究及其它受保护目录不会因此获得新权限。

`research_run` 返回 `status="experimental"`。原结果在 `candidate/<runId>/candidate.result.json`，比较在同目录 `comparison.json`；可从模型结果或过程文件预览、下载。N/alpha/自由度及集合形态精确比较，有限端点使用预先固定容差。错误候选不会被参考结果覆盖。

同输入匹配只记录本次实验的数值比较。候选内部实际用行保持 unknown，单次研究执行的独立标记保持 unverified。确切包版本的包外资格显示在「本地方法」。缺少正式来源的实验结果留在过程文件。

## 包外合成核验

符合本页 AR-F 接口的方法包可以声明 `validatorRef: {"id":"ar-f-synthetic","version":"1"}`，并固定 `numpy`、`pandas`、`scipy` 版本。核验使用 `y`、`x`、`z`、`w` 四列及上述固定参数。选择已保存的确切版本后，点击“运行独立核验”。

每次生成三组新的合成数据，检查有界区间、双尾区间和全实数。候选依次在独占的本地沙箱执行，参考值由 Gateway 在对应进程退出后计算。三个完整集合和自由度都匹配才获得该版本的合成数值核验资格。版本、验证器实现或记录的依赖环境变化时，当前资格会重新判断。历史核验记录继续可查看。

合成资格描述上述对照族的数值表现。研究执行仍沿原主规格确认和样本追溯。分享所选包版本可在预览资源后下载 JSON。

正式交付的受管 AR-F 主结果可生成置信集报告及完整复现包。可携带包分别固定主分析和报告代码。 [复现说明](portable-reproduction.md)
