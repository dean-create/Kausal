# 精确 HTTP 错误准入 Factory / operator 候选

- 四文件与CAS base/新SHA见 `source-pins.json`；experiment原base仍a18f40d0…，另外三目标原absent。只修改本cache候选，未写主树/budget/adapter/现runCLI。
- 新Factory `readmitHttpError(M,A,R,reviewedManifestSHA256)` 第四参数必填；首次inspect及同一writer内各次inspect都严格等于S，没有弱三参fallback。
- 初inspect校原source/manifest/approval/所有case；R只读固定control/approvals内≤60000B普通单链接文件，同FD/stamp稳定读、严格闭顶层/九字段grant、拒重复JSON键。
- 开owner前核owner/authRef=approvalRef/derived九值；同一个writer内重inspect和raw R bytes一致才authorize；authorize后、register前再核，register后也复核；finally始终close。inspect仅多返私有approval raw SHA，旧public verify/prepare/run结果不变。
- 原pending恢复照常执行并使旧快照准入拒绝；auth已追加而scope/授grant失败时保原事件/旧前缀，不回滚、不重试、不再开writer，不调用key/start/reserve。
- 新CLI `--readmit-approved --target deepseek --manifest M --approval A --authorization R --reviewed-sha256 S`；拒未知/重复/owner/limit/seq/reason参数，纯import无动作，只有import.meta.main运行。main先核M原字节，再固定factory四参，stdout为真实snapshot，错误只固定code。
- 使用Core已冻结候选7d9c9afd…；unit仅onLoad把唯一usage import映到固定主树8b17faef…，Core代码/断言未改。未启动真实准入，未读写真实owner或项目key/token文件。

有效定向证据：
- `before-red.log` 原Factory新API缺失红；`cli-before-red.log` operator缺失红。
- `reviewed-window-before-red.log` 新API初版未绑定S时，整套M/A/R换为另一合法scope后，真实synthetic账被追加新event+substituted grant，拒绝断言真红；补必填S的首次/锁内守卫后`reviewed-window-after.log`过，原账不变。
- `json-before-red.log` 重复JSON键会被覆盖而误准入的真红；仅新R解析器补重复键拒绝，旧JSON路径不改。
- `target.log`：新13 Factory +3 CLI，16 pass /149 expect /0 fail；生产两文件在该gate后未改（mtime核对已记pins）。覆盖九字段/key前scope、links/hardlink/超限、锁内四类变化、部分追加/写失败、pending恢复/旧unknown与冷重放。
- `strict-final.log` exit0；最初`strict.log`仅CLI测试stub不完整BudgetSnapshot类型。此后只将stub补完整shape，没有改产品逻辑；Root指令停止绿回归后未重跑该fixture，最终精确组合待Root。
- 首次mirror测试ROOT路径错、CLI单跑漏Core onLoad依赖映射均仅测试加载失败，原日志保留，未改产品去规避。

误调用必须单列，不能算通过：
- 我把 `--preload` 放在test前，Bun把它解析为package.json的全套test脚本；`logs/related.log`共10行，仅记录launcher前6项pass，第7 FD超时夹具已开始，发现后立即Ctrl-C，父session exit130，相关回归未完成。
- 第一launcher测试明确启动真实Gateway/Native thread，其源码与通过断言确认当次owned Native全退、modelCalls=0。可能调用Python base-prefix探测；不能声称本整轮0Native/0Python/0fit。未观察引擎fit，&&后的Python套未到达，不推断未见部分通过。
- 仅一残留fake Bun76875，路径start-api-xxCkMC与启动时间同日志；仅对该PID发TERM并确认退出，未杀其它pid/删目录/接管窗口。`mis-scoped-run-audit.json`、`mis-scoped-cleanup.json`、`mis-scoped-final-check.json`保存边界，原launcher夹具目录保留。
- 首个ps诊断输出范围过宽；未把无关argv落盘或使用，后续只输出PID与固定fixture标签。没有读取项目key/token文件，但不将此误调用表述为“绝对零敏感参数接触”。
- 只读补核：Root E2 archived native-source-pins181项0漂移；原fixture 6个归档ref/private capture锚点和原package metadata/资源7项均匹配。不是完整独立before-tree，见三份protected-*-audit.json。主树experiment base及Core候选pins仍精确不变。
- Root已要求不再运行相关绿色回归，已遵从；正确test-first解析的组合与最终验收由Root单次处理，不在本片补跑大型测试。

三类对抗检查：scope/整套替换与九字段越权真拒；同writer锁内变化/重复JSON及链接真拒；pending/部分写失败保账停且CLI import无owner/key/fetch。旧unknown/null/reason/预留不重分类，准入豁免不是usage已知。
使用skills：test-driven-development、verification-before-completion；与method_package_driver协调Core候选，未启动新子agent或MCP。
