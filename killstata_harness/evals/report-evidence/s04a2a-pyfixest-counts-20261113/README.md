# S04a2a：Pyfixest实际聚类数

最新状态：独审后已精确接入真实引擎。以下隔离阶段记录保留；当前结果见末节和SUMMARY.md，不将旧候选状态冒充当前状态。

仅在 `.cache/s04a2a-pyfixest-counts-w9ku22lt` 实施。真实engine保持基线；Provider0，不读私有Excel、不装依赖、不spawn。当前只交两文件补丁，不自动应用真实树。

## 范围与原因

`_G`是SSC有效组数；默认G_df=min时双向实际8/6组会保存_G=[6,6,6]。原导出把它zip到变量上，错写unit6/year6。

候选只改save_result.py的_from_pyfixest分组计数片段：读取样本长度与模型物理行数_N_rows一致的实际_cluster_df，按原聚类列逐维nunique，复用现有_n_unique。缺框/空框/缺列时对应count为null并说明未知；不从_G或caller data回填。无聚类分组变量信息时也保留未知说明。

仅新增公开合成回归test_result_metadata_pyfixest.py。没有collector、ci_level、schema迁移、LM/SM、managed或行ID改动。生产SCHEMA_VERSION=1不变；LM之后至文件末尾以及Pyfixest之前的全部源码逐字节不变。

## 红绿与对抗

- baseline.log：复制原test_save_result和当前a1读测试，39/0、34subtests、1预期statsmodels秩亏warning。原11与原39测试文件均未修改。
- red.log：6失败/2通过（含subtests）。实际8/6误报6/6；NA后实际7/6误报6/6；删除/null/空分组信息仍假报6/6；缺列亦未未知。单向正控已过。
- green.log：44/0、37subtests、1原预期warning。新5项覆盖三类失败：
  1. 双向G_df=min：导出8/6，仍t df5；
  2. NA整组消失：原caller数据8组，拟合后7组，导出7/6；
  3. 实际分组删除/null/空框/缺列：unknown/null，不能回用有效G。
- 每次导出均对比估计、SE、t、p、CI、vcov为库对象的精确数组值；导出前后_G、_ssc、df及全部数值对象状态精确不变。单向仍8组/df7。

## 可审交付

- candidate.patch：仅save_result.py小段及新metadata测试。
- candidate-pin.json：当前候选SHA、原writer基线f2ad343db00e4059db789a7c37488f9f3d80df30ec6c156c71cb0b266d46888c、patch SHA；真正应用前应复核。
- source-baseline.json：27个公开源/原测试哈希；当前真实树全部0漂移，新测试真实树仍不存在。
- light-import.json：从新副本实际导入research，numpy/pandas/pyfixest/scipy均未提前加载。AST检查通过。

命令：既有受管Python，PYTHONPATH仅副本/src、PYTHONHASHSEED=0、-B、禁pytest自动插件；TMPDIR/MPLCONFIGDIR/NUMBA_CACHE_DIR/XDG_CACHE_HOME都在副本。`python -B -m pytest tests/test_result_metadata_pyfixest.py tests/test_save_result.py tests/test_result_schema.py -q`。

这里仅修当前对象的元数据读取，不认证对象未改或真实执行，不更改原估计/协方差/校正/推断。独审、真实树应用及应用后定向待root安排；未跑联合或公共全量门禁。旧真实v1空/重复标签夹具保留，未覆盖。

## 频数权重复审修正

独审实际发现第一候选用_N作长度guard会误拒频数权重：48行、frequency全2时_N=96、_N_rows=48、_cluster_df48，原已知8组却导出null。原审查脚本已重跑保留frequency-review-red.log；旧候选pin/patch保留为before-frequency-*，旧red/green不覆盖。

锁定Pyfixest0.60的models/feols_.py:455–472明确_set_nobs返回(N,N_rows)：N_rows=len(_Y)，fweights的N=sum(_weights)。唯一生产增量是guard改为len(cluster_df)==getattr(m,"_N_rows",None)，缺物理行数事实绝不回用_N或_G。

- 永久回归frequency-permanent-red.log：5个失败子例，单向/双向frequency2计数丢失，以及_N_rows缺失/null/不匹配仍报已知；其余7项与3子例通过。
- frequency-green.log：46项/42子例通过，1原预期warning；包含原39项、原8/6与NA后7/6、单向原例及缺实际分组未知。
- frequency-review-green.log：独审原脚本1/0，实际_N96、_N_rows48、count8且note=null。
- 每次导出额外精确核对weights、weights_type、_N、_N_rows未变化，JSON nobs仍为库_N；原coef/SE/t/p/CI/vcov/df/SSC/G精确比较保持。
- candidate-pin.json/candidate.patch已更新为最终两文件；27个真实基线源仍0漂移，AST通过，frequency-light-import.json无科学库提前导入。

技能：systematic-debugging、test-driven-development、verification-before-completion；按root指令未启动subagent。

## 真实树接入与验收

Root核27基线文件无漂移、最终patch/两候选SHA一致后应用；actual-apply.json记录仅writer与新metadata测试两文件，SCHEMA_VERSION仍1。独审原频数权重红例及正式测试47/0/42subtests，撤回_G修复的隔离变异再次导出6/6而非8/6，证据在.cache/pyfixest-counts-review-20261113。

- actual-targeted.log：真实树46/0、42subtests、1预期旧秩亏warning。
- actual-public-python.log / actual-public-result.json：公开Python382/0、24warnings、681subtests，24.811秒；88源前后0漂移，私有基线NOT_RUN。
- 真实Provider0；未重跑已冻结TS联合门禁，不宣称旧1278源pin覆盖当前修改。频数权重48行、nobs96仍真实8组；估计、协方差、CI、p、SSC和weights精确不变。
