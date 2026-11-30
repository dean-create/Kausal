# Docs（专题设计与用户文档）

- 存放架构、规格、安装与测试文档；当前源码优先于历史设计稿。
- `protocol-coverage.md` 由 `apps/gateway/src/protocol-coverage.ts` 生成（受 `protocol-coverage.test.ts` 守卫），`ui-strings.md` 由 `bun scripts/ui-strings.ts` 生成，均禁止手工修改导致与源码漂移。
- 历史阶段设计文档保留原实施边界时，须在顶部标明现状对齐；文档内禁止写入个人绝对路径、真实密钥或未实测的“已支持/已通过”声明。
- 随发行包分发的安装与验收文档（如 `install.md`、`windows-acceptance-checklist.md`、`release-layout.md`）须同步 `Kausal` 正式版本（`0.2.0-beta.1`），严禁写入个人路径、内部测试预览占位词及独立环境变量配置文件或测试密钥文件引用词，并须明确区分「macOS 跨平台模拟已验」与「待 Windows 实机终验」。
- 文档引用开发规则统一写 `AGENTS.md`（不引用已移除的 `CLAUDE.md`），引用计量方法登记统一写仓库根 `e.md`（不引用已更名的 `econometrics.md`）。
