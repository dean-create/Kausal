# S01a1 可重定位本地发行目录

白名单产物包含真实Bun、锁定Codex、预构建Web、Gateway/Stop Hook、引擎Python源、内置skills/config及许可输入；无原Excel、.env或用户凭据。Python仍为bootstrap_required。

真实搬到中文/空格目录、切换cwd、PATH=/usr/bin:/bin后，Web认证、真实Codex工具回读及Stop Hook闭环通过；上游为本机假模型，真实Provider0。错误metadata原18红→18绿；实际Node消费者误触CLI已复现并拆出无副作用的单一共享verifyRelease模块。独审原P2关闭。

最新合并：发行20+doctor3+安装10+数据根17+应用运行时根19=69/0、292断言，见green-integrated.log。静态范围见tsconfig.release.json；typecheck通过，不表示整个工程已静态验收。

额外真实缺口：应用根位于/tmp时可信Hook/base可被工具改写；独立runtime根亦需deny。codex-home.ts现在两档案deny data/app/runtime根，仅允许必要Python/engine/copied skills及随包Bun文件。应用回归19绿，细节见app-root-boundary/fix/REPORT.md。Linux未验证。

过程偏差：边界作者最初曾短暂撤销共享生产源码做变异，已恢复并hash证明；这条不计合规验证。后续仅隔离源码/配置的三条变异有效，原始记录保留。最终独审另行核对当前源码。

限制：此为本地开发发行目录；真实下载、独立Python安装、版本激活与升级仍在S01后续。许可文件是构建来源记录，尚未完成公开分发义务审计；未发布。
