# S04b1a 产品快照纯存储候选

2026-11-14。只新增两个目标：execution-snapshot.ts（165行）及同名测试（150行）；均仅自有source，主树/公共contract/Worker/HTTP/用户工作区未改。最终不可变source与精确SHA见candidate-targets.json；candidate.patch在Harness cwd用-p0，Root已可串行接入。报告不声称产品已使用快照。

实现captureProductSnapshot(destination,{baseInstructions,compactPrompt,skills})与readProductSnapshot(destination)。返回schema/version/digest/files/directory及同次已核baseInstructions/compactPrompt文本；manifest仅存规范元数据，摘要含相对路径、精确字节hash/尺寸和helper执行位，不含源绝对路径/时间。技能只选择有普通SKILL.md的一级目录，根规则/普通无SKILL目录不读取。helpers保二进制及执行位；UTF8指令必须有效且无NUL。

源路径/祖先/后代链接与特殊文件拒绝，512文件/1MiB单文件/8MiB总字节/256KiB manifest限额；manifest在独占mkdir目标、全部字节与源前后清单核对之后最后发布。已有目标拒绝覆盖。失败保留本次不完整目录；读回只有目录缺失返回null，已有而坏一律有限错误，不回退live、不自动重建。不可变是工程写入约定，不是OS强隔离或来源签名。

验证：原9测试因缺模块断言真红；后真实发现SKILL.md目录可冒充、umask会丢helper执行位，两原红后最小修。另capture/read manifest尺寸边界已原红：Mac合法3级200字符目录＋400个小文件会生成超过256KiB清单，现占用目标前按同限额拒绝。最终12通过/0失败/77断言（239ms），strict TypeScript exit0；同源两目标/冻结副本SHA一致。完整命令commands.json、日志及FINAL.json同目录；未跑完整Gateway/publicPython/Web，未调用CLI/Provider/凭据或真实owner。

三类对抗：
1. 旧快照被覆盖或源与产物串版：已有目标原manifest字节不变，遍历/绝对路径重排摘要同，改base/compact/helper字节或执行位摘要改变；源复制中实际改写拒绝且manifest不存在。
2. 坏输入冒充完整快照：路径穿越/绝对路径、链接/缺文件/多文件、未知版本/错hash/尺寸/mode、NUL/坏UTF8/超限均实际拒绝；缺目录legacy和已有空目录硬错分开测试。
3. 权限或清单语义丢失：普通二进制逐字节、owner-only/helper全执行位及严格umask检查；manifest过限真拒。首过限夹具16级路径触发Mac ENAMETOOLONG，已明确列为fixture错误，保原日志，不冒充产品原红；已用合法路径重新得到业务红并转绿。

strict首轮仅test使用ES2023 toReversed不匹配目标ES2022，改等价的复制后reverse，未更改生产语义；最终strict空输出exit0。独审由Root另派，本文不代替独审或1b真实boot集成。

使用skills：test-driven-development、verification-before-completion。未调用MCP或再派subagent；与Root既有1b/独审代理仅共享pin。
