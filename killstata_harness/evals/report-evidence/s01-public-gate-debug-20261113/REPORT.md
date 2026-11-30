# 公共门禁CLI构建失败定位

原门禁`../s01-install-local-20261113/public-gate.log`：414 pass / 1 fail；唯一失败是`packages/launcher/test/cli.test.ts`的beforeAll，Bun.build报fflate的`Unexpected reading file`。本轮没有重跑完整门禁挑绿。

## 已实证的触发条件

- 目标`fflate/esm/index.mjs`是普通文件，权限0644，实际89811字节；SHA256 `b71c2efc7bbd3379c883bc59223c53f5ddb47a6db4f01adb19675b213bed0e9c`。`packages/launcher/node_modules`指向自建隔离安装workspace，再由fflate包链接指向该workspace的`.bun/fflate@0.8.2`。链接和目标均完整，全程未修改共享依赖。
- `runtime.test.ts + cli.test.ts`：12/0，见`runtime-cli.log`。
- `archive.test.ts + cli.test.ts`：21/1，见`archive-cli.log`。只选archive首个pack/extract再接CLI：2/0；只选archive真实Node消费端再接CLI：1/1，见`archive-first-cli.log`、`archive-consumer-cli.log`。
- 自有clone中，提前return不启动Node子进程仍失败（`clone-no-spawn.log`）；不执行archive测试afterAll清理也仍失败（`clone-no-cleanup.log`）。该消费端测试在Bun父进程只编译归档模块，实际归档FD读写在独立Node子进程；没有共享FS monkeypatch。
- 已缩成不导入任何KillStata代码的两个Bun测试文件：第一文件runtime import fflate并Bun.build一个仅import fflate的入口；第二文件beforeAll再次build另一入口。当前多层node_modules符号链接布局下**1/1失败**，同样Unexpected reading file（`cross-file-import-build.log`）。第一文件仅import不build：**2/0**（`cross-file-import-only.log`）；同字节fflate复制到自有普通node_modules目录：**2/0**（`cross-file-copy-build.log`）。最小源码原样保存于`minimal-probe/*.fixture`，原运行树和三个对照路径见`cross-file-path.json`。

因此能确认的根因范围是**Bun1.3.14同一测试进程跨文件连续构建与该符号链接依赖布局的缓存交互**，不是文件缺失、权限不足、应用归档关闭FD或Node子进程污染父进程。`Unseekable`/`EISDIR`等不同错误提示兼容缓存描述符失效的推断，但未定位Bun引擎内部行，不能声称修复Bun。普通单脚本import/双build/输出写入/Node子进程/删除自有入口等探针未复现，其日志也保留。

## 最小修复及验证

仅修改`packages/launcher/test/cli.test.ts`：beforeAll在自有临时目录写build.ts，用当前Bun绝对路径、`--no-env-file`与最小PATH环境启动新的Bun进程执行真正构建；非0退出码直接使初始化失败。与实际`build-launcher.ts`的独立构建进程边界一致；无捕获后吞错、无重试、无替换依赖，原Node消费端三项断言不变。

- 原`archive + cli`红组合转为**24/0**，106断言：`archive-cli-green.log`。
- CLI单例**3/0**，10断言：`cli-green.log`。
- `bun --no-env-file run typecheck:release` exit0：`typecheck-green.log`。
- 自有clone把构建入口改为真实语法错误`export const broken = ;`，beforeAll确实收到子进程exit1而失败，原三项没有蒙混运行：`build-failure-expected-red.log`。未变异共享源码。
- 冻结测试SHA256：`06efb258b346986e3c74411950369f18e385c37604a18d39c6dfb10b1fee395d`。

## 三条失败路径与证据边界

1. **跨测试缓存/链接读取失败**：最小无项目探针与原相邻组合先红，构建独立进程后原组合全绿；共享链接原样保留。
2. **真正的编译错误被掩盖**：坏语法自有clone仍exit1，beforeAll失败，完整stderr可见；没有任何重试或成功兜底。
3. **构建边界调整影响Node产品行为**：原帮助/版本、坏参数不创建目录且不泄密、空安装不回退开发环境三项仍通过，Node PATH没有全局Bun。

这是本次S01新增测试组合与当前Bun/临时依赖布局触发的失败，不是已证明存在于旧产品代码的历史缺陷；S00的276项旧基线不包含这组新增测试。完整公共门禁由主线程在本次冻结后另跑，本报告不将局部24项替代全门禁。

未改生产源码、package.json、bun.lock、共享node_modules链接；未调用真实Provider、commit、push或发布。平台仅本机macOS arm64、Bun1.3.14，Linux未知。

使用技能：`systematic-debugging`、`test-driven-development`、`verification-before-completion`；无新增subagent或MCP。
