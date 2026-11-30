# Scripts（准备、构建与守卫脚本）

- 存放环境准备（`setup.ts`）、体检（`doctor.ts`）、发行打包与校验（`release.ts`、`release-win.ts`、`release-manifest.ts`、`build-launcher.ts`）及守卫脚本（`lint-ts.ts`、`lint-py.ts`、`protocol-snapshot.ts`、`ui-strings.ts`、`e2e.ts`、`test-py.ts`）。
- `release-manifest.ts` 供 `packages/launcher` 与 `runtime-identity.ts` 复用，必须保持纯 Node（≥ 22）兼容（零 Bun 运行时 API）；支持 `darwin`/`linux`/`win32`，且在 `process.platform === "win32"` 时跳过 POSIX 权限位等值检查。
- `release-win.ts` 负责从 macOS 交叉暂存 Windows x64 资产（`bun.exe`、`uv.exe`、`@openai/codex-win32-x64`、无符号链接 `python-3.12-win32-x64.zip`、72 个 `win_amd64` wheelhouse）至 `.cache/win-staging/`（勿污染 `.cache/npm-codex`），并交叉编译 `Kausal.exe`、装配 `Kausal-win-x64.zip` 与 `SHA256SUMS.txt`；非 Windows 宿主对 `uv.exe`/`bun.exe`/`codex.exe`/`Kausal.exe` 仅作 PE32+ 头结构校验。
- `real-model-check.ts` 与 `record-session.ts` 保留 `LEGACY_REAL_DISABLED` 禁入守卫，受 `evals/runner/experiment.test.ts` 保护，勿删除。
- `docs/protocol-coverage.md` 与 `docs/ui-strings.md` 分别由 `protocol-snapshot.ts` 与 `ui-strings.ts` 维护；`release.test.ts` 产生的 `.cache/release-layout-*` 临时目录须遵循 `cache-hygiene` 及时清理。
