# S04b1c 私有指令收据纯存储

2026-11-14。仅新增instruction-snapshots.ts与同名测试，主树/公共contract/Worker/caller未改。接口与Root确认：capture/readWorkspaceInstructions、bind/readThreadInstructions；w为root/codexHome结构、workspace UUID从root basename绑定，codexHome必须在该root下。实际workspace.json发布前即可捕获，不读它或live约定文件。

工作区harness-context.json保存developer基础与约定wrapper原文及带workspace身份的域摘要。线程harness-threads/UUID.json保存实际base/developer和原始约定全文、各自SHA、product/context可空引用及new_thread/fork父身份。空文本明确保存空哈希，不trim、不从当前版本补签；非null引用在bind/read均核本workspace canonical product/context，未知各自null不假造完整来源。实际权限、native线程/回合仍由原Core/Codex决定。

私有数据只写CODEX_HOME；字段文本64KiB、约定8KiB、JSON256KiB限额，合法UTF8且不接受NUL/孤立代理字符。精确schema/字段/hash/workspace-thread身份/父自指均核；已有坏文件不是legacy。目录/文件symlink拒绝，文件0600，有界同FD读并前后核stat；写wx临时文件、fsync、link独占发布，既有目标不覆盖，失败仅清理本次临时文件、有限错误不回传原始异常。纯存储不能证明caller确实发送这些文本，也不是OS强隔离或科学认证。

验证：9缺模块断言原红→最终9通过/0失败/69断言；最终单文件使用env -i白名单环境，strict exit0。没有完整Gateway/publicPython/Provider或native spawn。首strict仅Stats overload和never arrow的TS控制流收窄错误，保原log后改显式Stats/函数声明，不改判断；大写非法UUID fixture改固定字面值避免随机全数字时误成合法ID，最终同源定向绿。

三个对抗：
1. 身份或来源串线：错workspace/thread、假product/context引用、canonical记录丢失、错全文hash/版本/多字段/父自指均实际拒绝；各自null仍unknown，原约定后改不改旧receipt。
2. 路径/内容越权或信息泄漏：目录/文件链接、坏UTF8、超限、坏权限、NUL/孤立UTF16、非法路径ID拒；发布错误canary不进错误文字，发布失败不留下可读半记录。
3. 重试覆盖或旧值补签：重复context/thread写拒并逐字节保旧，缺记录仅null且不建目录，空约定精确空SHA；临时文件发布异常后原目录为空。

精确两目标及只读execution-snapshot依赖SHA见candidate-targets.json，patch为Harness cwd -p0。仍待Root将RPC前冻结、真实ID后绑定、cold resume/fork接入并独审；本片不声称产品已固定thread/context。

使用skills：test-driven-development、verification-before-completion。未调用MCP或再派subagent。
