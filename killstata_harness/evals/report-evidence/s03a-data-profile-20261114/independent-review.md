# S03a 纯 Python 数据画像 v2 独立审查

2026-11-14。结论：两项已复现实害均关闭，未发现仍值得阻断接入的问题；Root可串行接入下述v2两目标。当前真实树/公共contract/HTTP/Web均未由本审查修改，实际接入后的公开门禁仍由Root单独执行。

## 唯一候选与范围

- 作者 `.cache/s03a-data-profile-impl-20261114` 的 `evidence/candidate-v2.patch`，SHA `548859983579e2cf399a429b3731dc8460e62ac3ab97c476d2126e62b2eb150e`。
- `engine/src/killstata_econometrics_engine/data_profile.py`：`9a6a241b02bea8f2050e6a0b55b79d7b3edaacd6dbd65c3bc6c094e38c8ce5c7`。
- `engine/tests/test_data_profile.py`：`a7175205cb26600fa0fdff844f6ccb6bdb9fdadd8aae03bbbc5b77d714c318ec`。
- 已核原始v1、完整v1→v2增量与最终两文件pin，冻结后复制至本独审目录才执行。原96项engine基线在副本及主树均同作者SHA；本独审128项源/公开资产/锁/文档（含5例独立测试）最终相关门禁前后0漂移。详 `evidence/{pinned-author-v2,baseline-match-v1,source-before-v2,source-after-v2,FINAL}.json`。

API仍是显式 `profile_table` / `select_profile`；内部拥有本次read_table调用，不接外部DataFrame/receipt/认证字段。确认状态从当前owned receipt重新投影，不进统计cache；cache命中仍完整稳定parse，只有统计被复用。实际readSpec/hash/版本/policy/键与时间候选均绑定，目录/文件symlink不写入原输入。采样事实保n/N和原坐标摘要，疑点不成为实体、单位、处理授权或来源认证。

## 已关闭的两项实害

1. **正常符号零导致整个画像失败。** v1对CSV `x=[0,-0,0.5]`，原reader合法Float64且nunique=2，但type+str频数分桶为3，最终METHOD_OUTPUT_INVALID。原精确脚本 `evidence/signed-zero-repro.py`、独立原红 `independent-v1.log` 保留。v2以pandas原生等价分桶、只在统计副本/输出规范正零，未修改reader、原数据或放宽结构校验；冷热cache、行重排与非整数混入正控通过，原脚本现exit0。
2. **长原始诊断绕过定点输出。** v1一格10万字符使unparsed example为100000字符、warning100042，即使只选safe列仍返回102530B；原脚本 `large-diagnostic-repro.py` 与独立业务红 `large-diagnostic-red.log` 保留。v2 unparsed最多5×160、warnings最多20×160，明确total/included/omitted/truncated；选择列子集时全局warning正文省略，给column_selection原因，所选列保有界结构化诊断，不解析中文文案猜归属。当前receipt与cache使用相同投影；原reader/完整receipt不改。原脚本现example160、safe选择2584B、全局warning正文空。

## Fresh 验证

| 记录 | 结果 |
| --- | --- |
| `evidence/related-v2-command.json` / `related-v2.log` | 8文件125通过、370子例、0失败，2.67秒 |
| `evidence/independent-v2-command.json` / `independent-v2.log` | 独立5例全通过，0.40秒 |
| `evidence/FINAL.json` / `v2-*-repro.py.log` | 两个原精确复现脚本均exit0，128源0漂移 |

所有argv/cwd/有限env/退出码已记录。现managed venv、独立HOME/TMP/MPL/jit缓存，`-I -B`及显式受控sys.path；嵌套Python另用只指向独审副本的PYTHONPATH。无Codex CLI、模型、Provider、token.md、真实owner、私有Excel或安装。

## 三类独立对抗

1. **样本冒充全表，或同N错行。** 手造11行且重复在样本外，k=3实际观测0/5/10；sample必须全表唯一null。全表以Python独立集合/计数核重复2行；select仍保原scope，修改返回值不污染原画像。原坐标/缺失读法和既有reader回归同门禁保留。
2. **同字节别名借用确认或改NA。** 已确认CSV生成cache后，未确认别名在实际热命中（统计调用被拦）仍false；同字节Excel即使显式给sheet/header仍READ_SPEC_REQUIRED且统计0调用。默认NA与显式[]实际missing不同、readSpecHash不同；Infinity仅计数/有限JSON，不改变输入；三种坏结构在reader IO前真实拒绝。
3. **正常数值或大文本破坏可用性。** 两个原红分别验证±0等价/原源字节不变、10万字符诊断限额/子集不含无关原值/冷热一致。作者原8关键变异已逐项读源码锚与实际业务红日志：去readSpec key、sample错误提升、二次NA转换、省Excel门禁、强写确认、旧数值分桶、移除例值边界、关闭子集warning省略；均非导入错误或超时替代。详 `author-v2-mutation-audit.json`，未重复运行已关闭变异。

## 证据纠正及边界

初审相关命令漏给嵌套Python所需PYTHONPATH，两个旧lazy-import测试ModuleNotFound，其余119通过；原 `related-v1.log` 保留。只修独审env白名单后两旧case定向通过，随后v2完整相关125全绿；不归因为产品失败、不改旧断言。另一次变异日志审计漏`v2-`前缀导致读取中止，已按真实路径更正并记录；不改生产或测试。

本片只证明纯Python确定性统计/有限投影。全源仍被parse，不能称流式或低内存；时区offset保unparsed，时间/单位/实体仅疑点。cache checksum、owned reader标记和结构校验不认证来源真实性或研究识别，sourceAuthentication恒unverified。Gateway绑定/受限进程/真实Web卡及语义确认仍是下一片，不能将此审查作为S03整体交付或科学验收。

使用skills：requesting-code-review、verification-before-completion、systematic-debugging。subagent：data_profile_review（本独审）；未调用MCP，未再派子代理。记忆仅用于区分已复现与静态风险，所有当前结论均来自上述源码/运行。
