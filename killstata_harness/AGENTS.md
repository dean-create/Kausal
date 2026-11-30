# KillStata Harness 技术规则（Kausal `0.2.0-beta.1`）

遵循仓库根 `AGENTS.md`（`killstata_harness/` 简称 `ksh`，对外正式品牌名为 **Kausal** `0.2.0-beta.1`，内部冻结目录/包名 `killstata_harness/`、`killstata_econometrics_engine`、`evals/` 保持不变）；本文件补充 Harness 的技术边界。当前路线、参考与登记见根 `a.md`、`c.md`、`e.md`、`PLAN.md` 和 `PROGRESS.md`；Windows x64 离线完整包（`Kausal.exe`、`Kausal-win-x64.zip`、免安装 Python 3.12 + 离线 `win_amd64` wheelhouse）交付与核验边界见 `docs/install.md` 与 `docs/windows-acceptance-checklist.md`。历史旧版 Core/UI 已移出主树归档，不直接套入此实现。

## 架构

浏览器 → Gateway（HTTP/SSE，本机认证）→ `codex app-server`（stdio JSON-RPC）→ 模型适配层 → Provider（主链为官方 DeepSeek）。
- 对话、线程、压缩、恢复以 Codex 为准，Gateway 不另建研究状态机。
- 领域能力（计量引擎、Skills、交付校验）在本目录实现；patches/ 默认为空，改 Codex 须另行许可。
- Codex 运行版本与参考提交见 `codex.lock`，第三方许可文本已内聚至 `licenses/Codex-LICENSE` 与 `licenses/Codex-NOTICE`（本机开发若含只读 `../codex/` 亦可回退读取）。

## 运行与证据

- 必须使用独立 CODEX_HOME，不读写用户 ~/.codex，不继承开发宿主的 danger-full-access。
- 浏览器不直连 app-server；凭据只在后端，不进前端、URL、日志、产物。
- 原始输入只读；研究和复现使用已有命名权限档案，保留网络与写入边界。
- exit 0 不证明研究有效；不静默更换变量、样本、方法。
- 公开测试、原Excel基线与真实Provider验收分别记录，入口见 docs/testing.md。真实模型测试按需执行（不必每次改动后都跑，以节省 token；日常改动优先离线单测与离线 E2E）；确需执行前后端联调与端到端实证功能验收时，须使用真实 DeepSeek（可直接使用根 `token.md` 中的测试模型信息经后端或 `.env` 注入，严禁打印或泄露密钥）与根 `data/` 下真实 Excel（`did.xlsx`、`gf.xlsx`、`test_datasets.xlsx`，原始文件只读）。缺资产、SKIP、沙箱启动失败不能作为通过。
- 本机预览与联调默认端口：`http://127.0.0.1:3090/` 固定留给 `ksh` 测试与界面预览使用（`apps/gateway/src/main.ts` 默认监听 `3090`）；更新后可直接在该端口重启服务并打开浏览器查验，启动 token 绝不打印或外泄。
- 测试临时缓存与磁盘上限：`killstata_harness/.cache/` 仅在测试可再生临时目录超过阈值且无活跃测试进程时，允许通过 `.agents/skills/cache-hygiene/scripts/prune_cache.py` 自动永久清理（豁免核心运行时、发行产物 `releases/` 含 `Kausal-win-x64/`、当前验收现场、测试硬编码静态夹具、docs 引用设计目录、必须保留的空父目录及仓内符号链接目标）；所有源码、文档、数据与人工文件删除仍必须移入根 `trash/`。
- 跨平台文件安全原语：Gateway 侧 `apps/gateway/src/lib/file-safety.ts` 与引擎侧 `engine/src/killstata_econometrics_engine/fs_safety.py` 统一收敛 Windows/POSIX `lstat`、符号链接/硬链接与只读清理逻辑；跨平台 `KAUSAL_*` 环境变量优先并兼容回退 `KILLSTATA_*`，默认数据目录优先 `~/.kausal`（兼容回退 `~/.killstata-harness`）。
- 新增测试向 `.cache/` 生成大体积快照或动态软链时，须登记进 `.agents/skills/cache-hygiene/scripts/prune_cache.py` 白名单并在退出时清理；执行全仓整理前必须遵守 `evals/runner/experiment.ts:260` 冻结 `sourcePaths` 边界（完整清单与步骤见 `cache-hygiene` skill）。

## 开发协作

- 一次只做一个可验证小切片；公共 packages/contract 由主代理维护，子任务只读。
- 先核 git status 与进行中任务，保留他人变更、原始数据和旧首评。
- 本地离线测试保持零外网调用；正式 `evals/` 真实 DeepSeek 批次（`evals/runner/run-all.ts`）与 S12 真实候选应用按根 `a.md` 的 D6/D7 冻结源码、核账并经确认（日常开发不必每次改动都跑真模型，按需联调与真实数据实测按根 `AGENTS.md` 直接使用真实 DeepSeek）。
- 未经另行许可不 commit、push、发布、改历史或装全局依赖；获准 `git commit` 前必须先认真审查代码。
- 报告区分已运行、仅静态、未验证；产品机制记录与科学判断保持各自的证据边界。

## 代码图谱与轻量 Lint（code-map & lint）

- **代码图谱产物**：[code-map.html](code-map.html)（单个零依赖离线 HTML，展示 `apps/`、`packages/`、`engine/src/`、`scripts/` 核心业务源码的文件级 `import` 与 TS→Python 跨语言边界，自动排除 `node_modules/`、`dist/`、`generated/`、`test/`、`e2e/`、`*.test.*`）。
- **图谱定位与维护**：供熟悉仓库时快速浏览模块组织与上下游依赖（源码优先，与产品内置研究技能 `skills/` 隔离，开发 skill 在根 `.agents/skills/code-map/`）；增删重命名核心文件、调整跨层引用或获准 `git commit` 前，在仓库根运行 `bun .agents/skills/code-map/scripts/build-map.ts` 秒级重建。
- **双侧轻量 Lint**：TS/React 规则见 [biome.json](biome.json)（入口 `scripts/lint-ts.ts`），Python 规则见 [engine/pyproject.toml](engine/pyproject.toml) `[tool.ruff]`（入口 `scripts/lint-py.ts`，优先使用根 `.venv-dev/` 或受管 venv 中的 `ruff`）。日常开发与提交前运行 `bun run lint`（Git 增量检查，含未跟踪新文件），全量扫描运行 `bun run lint:all`；规则回归由 `scripts/lint.test.ts` 守卫。

## 子目录规则索引

- 应用层：`apps/gateway/AGENTS.md`、`apps/web/AGENTS.md`
- 公共包：`packages/contract/AGENTS.md`、`packages/codex-client/AGENTS.md`、`packages/launcher/AGENTS.md`、`packages/model-adapter/AGENTS.md`
- 领域与工程：`engine/AGENTS.md`、`evals/AGENTS.md`、`skills/AGENTS.md`、`scripts/AGENTS.md`、`deploy/AGENTS.md`、`docs/AGENTS.md`
- `config/`（产品提示词与模板目录）、`skills/*/`（内置技能）、`licenses/`、`patches/` 直接继承本文件，不放开发规则 `AGENTS.md`。
