# Codex Client

- 负责 `codex app-server` stdio JSON-RPC 客户端（`rpc.ts`，采用 `StringDecoder("utf8")` 分帧、`initialize` `clientInfo: { name: "killstata", title: "Kausal" }` 与 `KAUSAL_CODEX_INIT_TIMEOUT_MS` 并在子进程退出/异常时立即拒绝挂起 waiter）、权限档案（`profile.ts` `"Kausal 研究工作区…"`）、身份校验（`identity.ts` 含 `/$bunfs/` 与 `B:\~BUN` `resolveHarnessRoot`、`codexLauncherPath` `codex.exe`、`codexProcessEnv` Windows 核心环境变量保留）与模型目录（`catalog.ts`）。
- 必须使用独立 `CODEX_HOME`，严禁读写宿主用户个人 Codex 配置；运行版本锁定在 `codex.lock` 与 `.cache/npm-codex`（由 `scripts/setup.ts` 准备）。
- 保留 `research`（输入只读、仅输出目录可写、默认禁网）与 `repro` 命名权限档案，不可因联调放宽。
- 保持 `test/no-legacy-paths.test.ts` 与 `test/no-home-writes.test.ts` 严格有效，不豁免 `AGENTS.md` 的解耦扫描。
