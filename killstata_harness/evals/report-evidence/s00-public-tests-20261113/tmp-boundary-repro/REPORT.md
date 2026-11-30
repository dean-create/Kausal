# 临时数据目录权限边界：只读调查与受控探针

2026-11-13。未改生产或原测试源码；没有真实 Provider 调用，没有操作旧 Linux 任务。

## 结论

合并入口的三个失败不是新增公开夹具的数值问题。父测试进程没有 TMPDIR 时，测试数据落入 /tmp；生产命名权限档案包含 :tmpdir=write，位于该根中的工作区控制文件可被工具进程读写。

这不只是测试摆放问题：KILLSTATA_DATA_DIR 本来允许自定义路径，使用实际 createWorkspace、prepareCodexHome、CodexRpc 和 command/exec 的探针，确认把数据目录放入 /tmp 会使研究约定、同根假凭据文件和兄弟工作区文件可访问。原输入因已有显式 read 规则仍不能改写。

## A/B 复现

同一个冻结源码副本，仅改变父测试进程是否保留本机常规 TMPDIR：

| 情形 | 原 conventions 拒绝反例 | 原始证据 |
|---|---|---|
| 不传 TMPDIR | 0 pass / 1 fail，conventions 文件被追加合成 HACKED 标记 | without-parent-TMPDIR.log |
| 保留本机 TMPDIR | 1 pass / 0 fail，拒绝读写断言通过 | with-host-parent-TMPDIR.log |

ab-results.json 保存命令、退出码与条件标签，不记录任意环境变量或真实密钥。测试使用其本来就有的假上游。

## 直接生产档案对照

production-profile-probe.js.txt 使用产品实际工作区创建与配置函数，直接调用 Codex command/exec，不调用模型：

| 数据根 | 输出写入 | 原始输入不变 | 控制文件可读 | 控制文件可写 |
|---|---|---|---|---|
| /tmp 下的自建目录 | 是 | 是 | 是 | 是 |
| 项目 .cache 下的自建目录 | 是 | 是 | 否 | 否 |

结果见 production-profile-results.json。所有文件均为本探针创建的合成文件；未读原 Excel 或用户凭据。

## 单变量修复假设

只在探针生成的 config.toml 中，给 research/repro 的 filesystem 增加整个 data 根的 deny 条目；生产函数保持原样。结果见 explicit-data-deny-results.json：

| 档案与条件 | 输出写成功 | 输入读成功 | 约定读/写成功 | 兄弟工作区可读 | 假凭据可读 |
|---|---|---|---|---|---|
| research 原规则 | 是 | 是 | 是/是 | 是 | 是 |
| repro 原规则 | 是 | 是 | 是/是 | 是 | 是 |
| research + data deny | 是 | 是 | 否/否 | 否 | 否 |
| repro + data deny | 是 | 是 | 否/否 | 否 | 否 |

最小修复方向：由 Gateway 在两个档案中显式拒绝整个数据根，再保留已有自身 inputs 只读、outputs/repro 可写与必要 Python/引擎/技能只读子路径。只拒绝当前 workspace 不足以保护同根凭据和其他 workspace。

固定 Codex 参考源码的 FileSystemAccessMode 支持 deny（none 为旧别名）；路径规则以更深路径为准，并有父 deny、子 write 的对应测试。这里仍以实际 npm Codex 0.166.0 的探针行为为决定性证据。

直接探针在 finally 中等待自己启动的 app-server 退出，再清理自建目录；未重启或停止其他任务。

## 尚需主代理实现与验证

- 将 data 根拒绝接入生产配置；先保留现有失败反例，再验证修复。
- 加入数据根位于临时目录、兄弟工作区和同根凭据合成哨兵的正反测试。
- 保留 Python 科学库、输出/复现、原始输入保护与原 Gateway 拒绝断言。
- 本调查只在当前 macOS 运行，未验证 Linux/Windows 的新规则效果。
