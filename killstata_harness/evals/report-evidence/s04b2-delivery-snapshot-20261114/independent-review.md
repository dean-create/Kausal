# S04b2 首 cut 独立审查

结论：未发现有真实证据且值得修复的新阻断；可按冻结三目标接入。本结论只覆盖交付输出/程序一致性，不代表受管认证、科学有效性或 D3 完成。未改 main、作者 source、公共 contract。

## pin

- delivery.ts `339e0962646ec280df0ddf877d9efb00c675361e6cd6aca1fa4bf8b6521201ee`
- repro.ts `44052f779d1cc094b04287ee5a96c3faf8b7a38d0e5c6605b82137b51cab9c80`
- 作者新增测试 `1a578453699aba0befcdb6cfc9479af156e4d0850db6396eb0733560a86dae49`
- patch `e03ac3b3c19a62970dfc9e321ac476402f963f61a75bcb6f0a403aeac7340745`
- 独立测试 `f3b3e3cb6f69e5a0e8abae0d27013605835040ba4e4a895f637dc632fbec88d2`

作者 pin/final/主树原 before 先核一致后独立复制。审后 source 与独立副本三个目标零漂移，共享依赖复制比对见 evidence/dependency-copy-check.json。

## 新运行证据

- `independent-red.log/json`：只恢复独立副本两原生产文件，同一独立反例实际 Python 输出 `B:B:raw`，应为 `A:A:raw`，0 pass / 1 fail / 3 filtered / 2 assertions；exit 1。随后恢复精确候选。
- `targeted.log/json`：作者新增8＋独立4，12 pass / 0 fail / 103 assertions；exit 0，0.150秒。未重跑作者57项。
- `strict.log/json`：Gateway全部生产＋作者/独立两测试 strict，exit 0，0.698秒。最初复制忽略 nested node_modules 导致仅 fflate TS2307；原失败留 setup-missing-gateway-link-strict.*，补作者同一只读 apps/gateway/node_modules 链接后续跑，无安装/生产修改。
- 每次完整 argv/cwd/env/退出码均在对应JSON，原始输出在对应log；共同env另存 evidence/env.json。测试使用本机真实 Python，无 Provider/Codex child 或外部请求。

## 三类失败方式

| 失败方式 | 检查与结果 |
| --- | --- |
| 核对A交付B、冻结A执行live B | 作者核对结果反例实际运行：冻结错误规格真实拒绝；独立在repro inputs链接完成后改live入口/support为B，旧实际exec B红→候选实际exec A绿，快照字节/role/input hash/unverified均核对。 |
| 源FD/目录竞态或部分写入使hash脱节 | 作者同尺寸改写/rename/file与ancestor link均真实拒绝；独立open前同尺寸换inode拒绝；实际short write循环仍逐字节/hash/size与751执行位一致。 |
| 失败覆盖/误删旧交付、坏快照仍执行 | 作者写入/发布失败及快照代码篡改0执行均过；独立固定UUID撞已有目标目录真实EEXIST，sentinel/live完整保留；旧manifest、原root账本/inputs事实源和公开读取签名源码保持。 |

## 未验界限

输入当前仍链接live inputs，hashInputs未冻结；reproduce原finally清运行目录未改。可信宿主仍能修改私有交付目录，未声称OS不可变存储。未跑 wholeGate、真实Provider、Web可视化、其他平台，旧主目录23fail未重跑。文件只作核对/执行数据，不新增system指令或权限。

Skills：verification-before-completion；另阅读 requesting-code-review 的独立审查要求。本审查未新增subagent或调用MCP。
