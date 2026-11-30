# S04b1b 工作区捕获与boot候选

仅自有source副本，主树未改。最终6目标在candidate-targets-final.json，candidate-final.patch从Harness cwd用-p0；纯模块是Root已接的独立依赖ac008d7791f32b2184720b151afdbf89493d72a101336148a927fc5bba43ddeb，不混入本片补丁。

## 行为

- createWorkspace在workspace.json发布前捕获codex-home/harness-product。失败保留诊断目录，不返回/列出可用工作区。
- normal prepare/render从同次已核ProductSnapshot取compact；skills仅按manifest逐文件读Buffer、核SHA/bytes后写同Buffer，并按已核mode物化；不递归携带未列新文件。损坏canonical在派生清理/配置写入与RPC spawn前拒绝。baseInstructions改收工作区，worker实际threadParams调用已接。
- 缺目录legacy不补拍，保旧live兼容但产品来源仍unknown；probe不读普通产品源、不建研究快照，原catalog/权限/env/hook路径保留。
- runtime-identity的DEV显式来源清单补execution-snapshot，同构fake清单同步；缺少该实际import或其捕获后变化会令预检失效。

## 证据

- 原boot3业务红/1旧兼容绿见original-red.log；其中创建未捕获、坏canonical被忽略、失败仍发布workspace均由新行为关闭。
- 一次新5＋原catalog2＋probe-home2实际9/0/55断言（0.99秒），strict exit0（5.819秒）。5相关源前后0漂移，argv/cwd/白名单env和原始日志在evidence/。不是全Gateway/Provider门禁。
- 新原生Codex案例实际ensure/thread-start→stopAndWait→ensure/thread-start，两个不同PID与两个真实RPC参数均base-A；live改B后config仍compact-A，derived helper原字节A。第一child退出实际检查、第二child在finally等待退出，本机canary请求0。未发研究turn，因此不将参数/配置验证冒称Provider消息或技能执行验收。
- Root追加DEV一项后，新来源缺失原红实际返回available，修后该文件全部27/0/133断言（67.777秒），旧10秒/20秒阈值保留。Root随后缩小测试范围时该次整文件已在运行；保终态、不重启不追加，未扩完整Gate。
- runtime源码/fixture两目标前后0漂移；最终六目标beforeSHA仍与主树一致，冻结副本逐字节同候选。

## 三类对抗

1. 记录A却使用B：live base/compact/helper全部改B，原工作区prepare和真实原生重boot仍A，新工作区取B；derived损坏从A修复，canonical树字节不动；helper实际0755保留。
2. 坏快照借legacy回退：已有坏manifest实际拒prepare/render/base及ensure，child_process.spawn计数0，旧config原字节保留；capture缺源不能发布workspace。
3. 路径/能力或旧来源误提升：probe使用普通源不存在的负控仍沿原有限指令、空skills；legacy没有manifest且多次prepare不补拍；新runtime来源缺失/后改写实际拒并不重跑CLI。

未额外扩展变异矩阵、全套Gateway/Python/Web、真实Provider或私有数据测试。开发者产品模板、每线程用户约定收据、legacy cold-resume/fork的完整实际指令继承仍为1c；此片不声称整个执行环境已冻结或来源已认证。无凭据/owner读取、安装、commit/push或主树修改。

使用skills：test-driven-development、verification-before-completion；未再派子代理。
