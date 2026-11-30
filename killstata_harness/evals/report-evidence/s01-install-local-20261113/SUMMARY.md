# S01 本地发行与安装：结算入口

2026-11-13。本机工程链已通过；完整S00–S12 Goal仍active。真实DeepSeek验收待S02c预算准入及D7批次确认；原生Linux/Windows/WSL2、独立VM未验证。旧研究执行快照与跨版本恢复提示仍与S04b联动，不能据字节保留保证执行语义不变。

## 可审核产物

- `final-artifact.json`：本地ZIP `.cache/s01-final-release-EhAjCD/release.zip`，199632661 bytes；ZIP SHA `15f926e5827850f3c8dcfde08f201182a6fd196af8090eb929a087f82621b0ad`，manifest SHA `f26cade4710cc59f9b0740527cd330b4c4b27b1bd29ab975d0014c072f0d06bd`。真实Bun、Codex0.166.0、uv0.11.26、Web/引擎/skills/config，白名单排除原Excel/凭据/开发缓存。
- `cli-web-start.json`：实际npm私有本地包仅5个白名单文件，Node消费端不依赖全局Bun/uv/Python；安装PATH仅自有Node shim与/usr/bin:/bin。Node/npm仍为宿主前置，不冒称独立VM。
- 使用说明：`docs/install.md`。未commit、push、发布或修改模型凭据。

## 最终同源门禁

- `public-gate.log` / `public-gate-result.json`：TS **417/0**（48文件，227.29s）；公开Python **347 pass /23 warnings/639 subtests**（24.19s）。296个纳入源文件零漂移；原私有6项本次NOT_RUN，S00独立原基线证据保留。
- `final-typecheck.log`：发行/doctor/launcher范围TypeScript exit0；Web构建与其tsc见`s01-upload-pending-20261113/build-green.log`。
- 原完整首轮414/1及Python未执行保存在`public-gate-attempt1/`，不是重跑挑绿：仅修新增CLI测试构建宿主。Bun1.3.14跨测试文件build与多层依赖链接交互有无项目最小对照；独立Bun构建符合正式构建边界。详见`s01-public-gate-debug-20261113/REPORT.md`。

## 真实本机安装与Web

`cli-web-ui-result.json`：全新目录、全新Python，实际npm包→ZIP验证/解压→就绪→认证Web→原生Chromium上传989/1115字节两表→实际Python内连接→Gateway干净目录复现→CSV预览→ZIP下载→独立Python标准库验SHA→刷新恢复，**102759ms，10项通过**。48/50输入行、匹配48；上游为本机预设脚本，3次假请求，真实Provider0。不是真实模型研究能力或识别验收。

热环境20.661s记录与冷环境分开；`reusedRuntime:false`确认最终102.759s不是热环境。截图与小复现ZIP在`.cache/s01-cli-web-tYJp76/`；CSV预览已目视检查，恢复截图在入场动画中，不把该瞬间亮度当布局缺陷。

早期失败完整保留：
- `cli-web-attempt1-bytecode/`：health的-I忽略环境禁止字节码，污染不可变engine，启动核验拒绝；真实Python回归先红，health只加-B后9/0，原坏版本未覆盖。
- `cli-web-attempt2-ego-file-bridge/`：Ego文件桥File.arrayBuffer超时，string/内存File201；没有宣称修复该工具桥。产品原版还允许上传中发送，实测数据缺失/拒交；Composer三处guard修复后独立浏览器15/15。
- `cli-web-attempt3-scripted-async/`：假模型不等async命令结束便交付，后端正确拒绝；测试脚本修为等待/轮询，并非放宽产品门禁。
- `cli-web-attempt4-selector/`：真实交付已reproduced，但测试未区分对话与面板两处徽章；只将定位限定交付面板。

## 升级与对抗审查

`s01-upgrade-20261113/result.json`：真实旧版4a29启动→正常停止→rollback精确恢复f26；独立坏入口exit23启动失败，current原字节不变。研究树47文件SHA/size/mode零变化，两份原发行物及主源码零漂移，父/组已退出，Provider0。

1. **坏资产、路径或元数据被采用**：发行36、归档21/96断言、流式校验9项及源/缓存/目录保护均拒绝反例；userinfo与安装保护隔离变异被抓住。读中追加/截断/改权限/改内容/抛错独立6/0，FD全部关闭。
2. **父死子活后重复启动、失败误激活**：真实CLI红例曾允许两个Gateway；修后run/preparation锁记录阶段与实际组，repair拒活组/未知、实际退出才清锁。启动15项真实Node测试，独审失败/取消保current/study。macOS纯Z进程EPERM先红后修，活组权限不确定不放行。
3. **假完成或上传串线**：上传中点击/Enter不发研究、草稿保留；首文件结束仍禁发，全部201后仅1次研究/假请求。实际安装链要求真正delivery、repro、文件SHA与可下载ZIP，模型文本不作完成证据。

独审：`s01_layout_review`、`launcher_design`、`launcher_integration_review`；代码作者范围见各切片报告。早期一次共享源码撤销变异已恢复且不计合规证据；后续均自有副本。

## 性能与边界

`s01-verify-stream-20261113/comparison.json`：同Node/同128资产目录，分块校验maxRSS460704→55280 KiB（本次约88%），耗时360.73→260.06ms；各一个新进程，仅作观测。完整SHA/size/mode/metadata同bytes绑定保留，不承诺稳定耗时收益。

当前实测macOS26.6.2 arm64、Node26.5.0/npm11.17.0；Bun/uv直接链接仅系统库。Python补丁及传递包版本见各环境ready回执，不以请求3.12和14直接依赖锁宣称跨时间逐字节相同。

下一步：S02a无密钥首次页与纯播放演示；S02b用量快照；S02c先完成真实请求准入/未知用量停排，再准备DeepSeek批次。S01恢复版本提示与S04b执行快照一并完成，最终Goal不得漏掉。
