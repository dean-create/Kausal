# S00 公开测试准备：当前证据

状态：S00已结算。公开入口与临时数据根权限修复通过冻结合并；无依赖链接、无原Excel的公开源码setup/公开套件也实际通过。S01普通用户安装仍待开发验收。

## 自有改动

- scripts/test-py.ts 新增显式public/private选择；原默认all保留。缺原Excel或坏选择返回2，pytest退出码透传。
- package.json 新增公开/私有入口，TS发现包含scripts入口测试；默认test仍包含原六项基线。
- 新公开两表合成面板、确定生成器、解析参考与11项数值/数据反例；未替换或修改原Excel和原基线断言。
- docs/testing.md说明公开与原数据套件区别；README/规则/接力对齐当前本地开源目标。原Harness接力613行原字节归档至根a2a/progress/2026-11-13-harness-before-s00-implementation.md。

## 已执行

| 验证 | 结果 | 记录 |
|---|---|---|
| 入口初始红例 | 2pass/4fail | runner-red.log |
| 独审边界红例 | 6pass/1fail | boundary-red.log |
| 最终入口检查（含真实pytest微夹具） | 7pass/0fail | runner-final-green.log |
| 无原Excel导出的公开Python | 347pass、23warnings、639subtests | public.log |
| 原数据基线，源码断言未改 | 6pass | private.log |
| 实际逐节点发现 | public347与private6无交集，并集等于all353 | discovery.json、collect-*.log |
| 入口隔离变异 | 4种均被对应断言抓到 | mutations.json、mutation-*.log |
| 公开夹具定向与变异 | 11pass；3种变异被抓到 | public-panel-summary.json及对应日志 |
| 保护修复前test:public | TS256pass/3fail，未进入后续Python；源码0漂移 | before-data-root-deny-public-combined.log及对应result |
| 临时数据根边界回归 | 修改前4pass/13fail，修后17/0、66断言；双档案撤销变异均被抓到 | tmp-boundary-fix/ |
| 最终冻结test:public合并入口 | TS276pass/0fail；Python347pass/23warnings/639subtests；源码0漂移 | public-combined.log、combined-result.json |

合并失败项已定位并修复：不只是fixture，实际生产档案的数据根在/tmp时可读写控制文件、假凭据和兄弟工作区。两个档案现显式deny整个paths.data，保留更深输入/输出及运行依赖allow；17项真实command/exec证明拒绝与正例，原3失败在最终合并中均通过。macOS还存在平台默认scratch授权，仅删除:tmpdir并不能解决；没有删权限反例或放宽沙箱。验证范围仅macOS/arm64与锁定npm Codex0.166.0，Linux/Windows不外推。

## 保留的早期失败与边界

- 首轮公开导出漏复制config/method-requirements.json，pytest在收集时报错；补齐同一已跟踪配置后公开Python通过。public-attempt1-missing-config.log保留，此项是准备错误，没有放宽生产判断。
- 显式私有位置参数与--keep-duplicates合用时，单独--ignore不足以守住公开执行范围。原冻结副本实际发现12个私有节点；增加pytest的--deselect后，真实微夹具与冻结副本均取消选择原基线。explicit-private-*.log保留。
- public-export.json固定导出文件hash及复用的node_modules/Codex链接。无tests/data，但复用了开发机依赖；不是新机器安装/bootstrap证明。
- 合成基线的CR0仅用于明确口径的三库数值核对，不设定产品推断默认值，不证明真实研究识别成立。
- 无真实Provider调用，无用户密钥读取/配置更改，无commit/push/发布。

## 对抗复核

1. 私有基线混入公开入口：真实pytest显式路径/重复选择反例及取消选择变异已验证。
2. 同N但错配或遗漏FE仍算对：合成DGP能区分错配斜率与pooled模型，三库对解析参考通过。
3. 子进程失败被包装成绿色：失败退出码、缺资产、坏suite、退出码变异已验证；合并拒绝路径失败真实保留，不改为通过。

s00_code_review已关闭入口选择问题；tmp_guard_review独立核对2个生产文件、17例及撤销变异，无阻断。冻结副本形成后仅有2行补充注释差异，主代理撤回非必要注释并以最终字节重跑17例，使当前3个修复文件与合并源pin一致；final-green.log和source.json记录最终身份。

独立bootstrap在 .cache/s00-bootstrap-5ehx_5c0 实际执行setup及test:public，无依赖链接、无原Excel，专用.runtime/.cache：setup56.75秒、公开套件344.23秒均exit0，TS276/0、Python347/0、源码0漂移。controller PID30868、session84659已终态，不重启。bootstrap-source.json保存套件前源清单，bootstrap-result.json和原始日志保存结果；仍使用本机Bun/Node/uv作为公开源码的开发前置。
