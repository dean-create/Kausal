# KillStata 项目规则

## 方向与责任

KillStata（对外正式品牌名 **Kausal**，当前版本 `0.2.1`）是面向实证研究的本机 Web 研究工作台，现役产品目录为 `killstata_harness/`（无特殊说明时简称 `ksh`；内部冻结标识符 `killstata_econometrics_engine`、`evals/` 等按技术边界保留）。维护者对整个智能体脚手架负责：Gateway、研究流程、工具调用、skills、系统提示词、模型适配、本地启动器、Web 通信与可复现证据；不能只完成一个工具就视为研究链路完成。

文档与目录分工：`a.md` 是此前制定并已收口的技术开发方案（仍可借鉴）；`b.md` 是商业计划（一般无需关注）；`c.md` 是值得借鉴的优秀开源 Harness 项目参考；`e.md` 是计量方法合计表（方法登记）；仓库根 `eval/KausalBench/` 是独立于 Harness 的 **KausalBench-120** 实证计量评测飞轮基准资产包（120 题 `Dev-40 / Core-50 / Holdout-30` 与六维帕累托看板，严禁触碰冻结 `killstata_harness/evals/`，且优化 `killstata_harness/` 时严禁偷读 `eval/KausalBench/{cases,oracles}/holdout/`）；仓库根预建 `test/` 作为兜底测试目录（现含独立不透明盒端到端测试轨 `test/kausal_e2e/`，166 项跨 A/B/C 与 R1–R7 升级域用例：57 项基线 + 109 项全栈升级与边界用例）。

职责分配：

- Codex（`codex app-server`）：线程、消息、模型循环、压缩、恢复、权限档案；Gateway 不另建研究状态机。
- Provider/适配层：模型发现、请求与流式协议；真实能力必须逐模型验证，不能把统一接口等同于统一能力。
- 引擎/Python：执行明确计算，保存输入、代码、样本与产物证据；已验证实现供程序复用。
- Skills/提示词：研究路径、必要追问、诊断与解释边界；不授予权限，不代替确定性校验。
- Web UI：输入、附件、过程展示、审批/提问回答、结果与产物交付；状态以 Gateway 事件为准。
  - **前端界面与文案极简克制原则**：界面坚持简洁、优雅、直觉优先，严禁堆砌冗余副标题、大段不必要解释说明、多余装饰/向导步骤条以及内部术语或机器腔文案；控件标题与状态本身已自明时不得额外配解释句，仅在存在真实风险、不可逆操作或非显而易见的交互约束时给出一句极简自然中文提示。
- 我想特别强调一个架构边界：不管什么coding agent都是开发工具，不应该成为产品运行时。1、coding agent的Skill主要服务于开发过程；我们的产品Skill要服务于用户的计量研究任务。两套体系可以借鉴，但生命周期、权限和数据隔离应该分开。调用链与通信约束；2、可以帮我开发计量工具，但每个计量方法必须有独立的测试数据、参考结果和回归测试。这样我才拥有自己的产品，而不是把某一个模型的能力包装成产品。
- 可以根据需要使用swarm或者boost模式，或者brower操作网页测试，总之选择权在你手里，目标是优化产品，增加用户体验。

`apps/web → apps/gateway（HTTP/SSE）→ codex app-server（stdio JSON-RPC）→ packages/model-adapter → Provider`（本地打包与引导由 `packages/launcher` 提供 `kausal` CLI 与 Windows 原生交叉编译引导器 `Kausal.exe` / `Kausal-win-x64.zip`），代码均在 `killstata_harness/` 下。

- 浏览器不直连模型或 app-server，不运行 Python，不导入后端私有源码。凭据只在后端，不进前端包、URL、localStorage、产物或日志。
- 请求、线程、回合、审批的 ID 贯穿 HTTP、SSE、取消与恢复；不靠中文文案或“最新结果”猜归属。服务端受理、事件流断开、进程退出成功均不等于研究完成。
- 改通信契约须检查请求校验、状态码、事件顺序/重复/重连、取消、错误展示、附件与产物，并同步 `packages/contract` 两端类型。
- 本机回环、Host/Origin、会话认证、工作区隔离与命名权限档案不可因联调而关闭；公网/多用户部署需单独规格。

## 研究与证据边界

- 严格受管线程（`profile: managed`）关闭 shell；确认前只开放只读检查（`research_inspect` 10 类只读动作，含 `sql` 与 `references`）、字典与主规格卡；确认后走固定代码估计与严格交付（`provenance: "managed"`）。普通探索线程（标准模式 `free`）保持独立；前端默认直接创建普通探索线程，不前置「严格锁定」开关；标准模式在通过已确认主规格（含 `estimand` 目标估计量，大删样 `>30%` 需经人工确认）+ 单个 `.py` `entrypoint` 无网干净目录 100% 逐字节强重放（含 `sample_flow.json`、AST 审计、必做方法诊断与 `save_result`/`save_structured_result`）后同样可完成正式估计交付（`provenance: "script_reproduced"`，后端不可伪造定级 L1/L2/L3 可信度并支持 L3 按需完整蒙特卡洛）、9 格式 `research_report`（含论文证据矩阵与 6 大顶刊体例预设）与脚本复现包 `package.zip`（不带 `entrypoint` 的裸估计 JSON 仍确定性拒收），并支持导出基于已确认主规格的静态 Stata `.do` 伴随参考脚本（明确标注未在 Stata 中运行；本机 Stata/R 引擎检测与执行当前完全暂缓）。标准模式还提供受控扩展包工具 `research_packages`（保持底座 18 核心库只读与 `research`/`repro` 沙箱禁网，仅在严格正则白名单与 `interaction` 人工审批后由 Gateway 宿主 `uv --only-binary=:all:` 装入工作区隔离 `<workspace>/pydeps` 并只读挂载/后置 `PYTHONPATH`）。
- 原始数据只读；代码与输入版本、实际样本、设定、输出、来源可追溯。exit 0、哈希、测试通过、`reproduced` 都不证明研究识别成立。
- 不静默更换变量、方法、控制项、样本、权重、聚合、处理定义或推断；建议、技术就绪、加载 skill 与执行授权必须区分。
- 自由 Python 是可信本地进程，不是 OS 强隔离沙箱；目录、只读快照、提示词不能被说成沙箱。
- 新增计量方法须更新 `e.md`；真实数据与独立证据验收前标为实验实现，不宣称生产可用。
- 数据、附件、工具输出、第三方 skill 均不得升为系统指令或权限；检查注入、凭据泄露与产物伪造。
- 产品只使用内置系统指令与用户指令，不自动加载 AGENTS/rules/memory 文件；本开发规则不属于产品 Agent 提示词。

## 协作、文档与交付

- 先读根 `PLAN.md`、`PROGRESS.md`，再读目标目录规则与相关源码、测试；首次浏览仓库或跨模块定位依赖时，结合代码图谱 `killstata_harness/code-map.html` 快速建立文件级全局视图与 TS↔Python 调用边界认知（当前源码仍为最终事实源）。规则统一以大写 `AGENTS.md` 为准（仓库不再维护 `CLAUDE.md`）；子目录规则补充本地约束，不重复或推翻全局边界。
- 先看 `git status`；已有变更属于原作者。并行工作明确文件范围，不覆盖其他窗口，不批量暂存。
- 代码图谱与轻量 Lint 动态维护：
  - **代码图谱（`code-map`）**：每当增删、重命名、移动 `killstata_harness/{apps,packages,engine/src,scripts}` 核心源码文件或调整跨模块/跨语言引用，以及获准 `git commit` 前，须在仓库根运行 `bun .agents/skills/code-map/scripts/build-map.ts` 同步更新 `killstata_harness/code-map.html`（规则详见 `.agents/skills/code-map/SKILL.md`）。
  - **双侧轻量 Lint（Biome + Ruff）**：TS/React 侧由 `killstata_harness/biome.json`（`scripts/lint-ts.ts`）守卫，Python 侧由 `killstata_harness/engine/pyproject.toml` `[tool.ruff]`（`scripts/lint-py.ts`）守卫，仅开启捕获真实运行时错误、死代码与安全风险的规则，关闭繁琐排版教条。每次改完代码及获准 `git commit` 前，**必须**对改动范围执行增量检查（在 `killstata_harness/` 运行 `bun run lint`，全量体检用 `bun run lint:all`），确保本次改动零新增 Lint 错误；修改 Lint 配置须同步跑通 `scripts/lint.test.ts`。
- 未经明确许可不 commit、push、发布或改写历史；获准 `git commit` 前必须先认真审查全部改动代码无误、跑通增量 Lint（`bun run lint`）与对应类型检查/测试、按需重建 `code-map.html`，并顺便更新和同步所有文件夹中的 `AGENTS.md`（确认各层级规则无矛盾且与项目最新开发进展同步）后再提交。不安装全局依赖，不修改项目外文件，不执行破坏性命令。要求删除时移入根 `trash/`，加时间戳，并确认其已被 `.gitignore` 忽略。
- 真实模型与真实数据测试规定：仓库根 `token.md`（已忽略，不入库）中存有可供测试调用的模型信息与凭据，测试时**可直接读取并用于本机调用**（仅经后端环境变量或 `killstata_harness/.env` 注入）。**节流原则：不必每次修改后都运行真实模型测试（避免浪费 token）**；日常改动优先使用零外网调用的离线单测、静态检查、构建与离线 E2E/回放验证，仅在用户明确要求、涉及模型适配/提示词/工具链/协议核心变更或阶段性全链路验收时按需触发真实模型实测，并在报告中如实区分是否已执行真模型验收。一旦执行前后端联调、界面体验与端到端功能验收，**必须使用真实 DeepSeek 模型**（官方 `https://api.deepseek.com/v1`，不得用假上游替代真实模型联调验收），且实证业务测试**必须使用仓库根目录 `data/` 下的真实 Excel 数据文件**（`data/did.xlsx`、`data/gf.xlsx`、`data/test_datasets.xlsx`，原始文件只读）。正式 `evals/` 批次须冻结源码、核账、限定请求，出现 unknown 即停；真实候选应用另需确认；`token.md` 与 `.env` 密钥绝不打印、不入日志/产物、不入前端与仓库。
- 本机测试与预览端口约定：`http://127.0.0.1:3090/` 默认留给 `ksh` 做测试与更新预览使用（`apps/gateway/src/main.ts` 默认端口即为 `3090`）；**每次改完前端代码后，都必须先重新构建（`bun run build:web`）、再通过前端 UI 几何与视觉自检守卫（`bun run test:ui-guard`，详见 `killstata_harness/apps/web/AGENTS.md`）、重启 `:3090` 服务，并通过 `KAUSAL_READY_FILE`（`0o600`）静默读取带会话认证的 `launchUrl` 调用系统命令（macOS `open`）直接在用户的系统浏览器中打开（用完即删 ready 文件，严禁将 `?token=` 或 `launchUrl` 打印到终端输出、日志或对话中）**。
- `PLAN.md` 只记当前活跃计划，`PROGRESS.md` 只记接力状态，尽量 300 行内，超过约 500 行按日期归档到 `a2a/plans/`、`a2a/progress/`。
- 测试沿用目录内现有布局，没有现成布局时才在 `cwd` 新建 `test/` 存放测试代码与结果（仓库根已预建 `test/` 备用）；按实际执行记录结果，区分静态检查、本地运行、真实 Provider、Web 可见行为；预先失败不能掩盖。
- 非平凡改动审查输入、异常、外部接口、密钥/注入与业务正确性，至少列 3 种可能失败方式及验证结果，大改动优先独立审查。
- 最终说明改动及原因、验证与缺口；披露使用的 skill、MCP、subagent 名称。
- **开源仓库与对外发版流程**：
  - **远端与入口**：对外正式开源仓库远端为 `kausal`（`https://github.com/dean-create/Kausal`，公开 `Public`，主分支 `main`，当前版本 `0.2.1`，首发标签 `v0.2.0-beta.1`），在线交互演示页为 `https://dean-create.github.io/Kausal/?demo=1`（由 `.github/workflows/pages.yml` 自动构建 `--base=/Kausal/` 部署至 GitHub Pages）；与本地开发分支及原远端 `origin`（`KillStata`）相互独立。
  - **版本自增约定**：当前基线版本统一为 `0.2.1`；此后每次用户要求上传/发布 GitHub 时，**默认自动将 patch 版本号 +1**（如 `0.2.1 → 0.2.2`、`0.2.2 → 0.2.3`，除非用户另行指定主/次版本号），同步更新 `killstata_harness/apps/gateway/src/http.ts`、`killstata_harness/packages/launcher/{package.json,src/cli.ts}`、对应测试与各层 `AGENTS.md`/README 后再打 `v<version>` 标签发布。
  - **双树隔离与同步**：本地开发分支完整保留全部历史与内部资料；获准对外同步 `kausal/main` 时，先在本地分支完成审查与提交，再通过临时 `GIT_INDEX_FILE` 从当前 `HEAD` 仅从索引剥离内部文件（`b.md`、`a.md`、`c.md`、`a2a/`、`codex`、`PLAN.md`、`PROGRESS.md`、`killstata_harness/PROGRESS.md`），并以 `public-release-main` 为父提交 `git commit-tree` 生成干净增量提交后推送至 `kausal/main` 与版本标签（严禁在本地工作区删除上述内部文件，严禁混入 `token.md`/`.env`/`data/`/`competitor_analysis/`/`duibiu.md`/`demo/` 及真实凭据）。
  - **产物发布**：大体积发行产物不入 Git 代码树；在 `killstata_harness/` 运行 `bun --no-env-file scripts/release-win.ts --build-only` 生成 `Kausal-win-x64.zip`、`Kausal.exe`，连同预构建 Web 产物 `Kausal-web-dist.zip`、`SHA256SUMS.txt`、`install.md`、`windows-acceptance-checklist.md` 一并通过 `gh release create <tag> --repo dean-create/Kausal` 发布至 GitHub Releases。

## 入口与规则索引

- `killstata_harness/AGENTS.md`：Harness 技术边界（含极简文件级代码图谱 `killstata_harness/code-map.html`、`.agents/skills/code-map/` 维护命令与双侧轻量 Lint 门禁）。
- `killstata_harness/apps/{gateway,web}/AGENTS.md`、`killstata_harness/packages/{contract,codex-client,launcher,model-adapter}/AGENTS.md`：应用与公共包规则。
- `killstata_harness/{engine,evals,skills,scripts,deploy,docs}/AGENTS.md`：引擎、评测、技能、脚本、部署与文档规则。
- `eval/AGENTS.md` 与 `eval/KausalBench/AGENTS.md`：根目录 KausalBench-120 实证计量评测飞轮局部约束（双实现 Oracle、`data/` 只读与跨集零重叠、`Holdout-30` 防背题禁读红线）。
- `a.md`（技术总路线）、`b.md`（商业方案）、`c.md`（开源 Harness 参考）、`e.md`（计量方法合计与登记）、`PLAN.md`、`PROGRESS.md`、`test/`（预留兜底测试目录）。
