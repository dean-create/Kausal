# S03b2 字典HTTP候选

只改自有副本三目标：http.ts、worker.ts、新dictionary-http.test.ts。未改主树/contract/前端。candidate-targets.json的source为不可变evidence/frozen，依赖纯store a2506705db6c65b693723159a7a18943d8d43e919835ba39c740809bb09d4dfd与Root共享DTO只读复用，均有SHA/字节副本；store不混入HTTP补丁。

## 实际行为

- GET /files/inputs/:name/dictionary仅可选jobId，复用同DataProfileManager.get的owned全列画像，返回Root DataDictionaryResponse的pending202/failed200/ready200；未知字典不写文件，不授语义认证或处理权限。
- PUT同路由无query，仅expectedBinding/expectedRevision/changes/可选relations。最多1MiB流式读取JSON；未知top字段/source/actor/畸形预期binding拒绝。实际来源以owned ready画像为准，预期版本只是防迟到覆盖；pending409、CAS/来源冲突409、未确认Excel原409，limit413/坏历史503均有限消息，不返raw正文或stderr。
- 仅显式relations逐表核同workspace不同input的owned binding；省略保留带旧binding的历史声明，不重新确认，不为GET扫描其它大表；[]可清空。字典不给merge授权。
- 本次PUT对已取owned来源的input/读法元数据做前后与同步提交前stamp复核，避免多表await后前一表已换版仍写旧来源；不新增缓存/锁/研究状态。workspace在await期间删除时404，不重建、不新计算。
- 成功PUT只w.dictionaryChanged({inputName,revision,digest})，事件无字典正文，不filesChanged、不失效画像/重算。无HTTP proposal写入口。

## 一轮必要验证

旧HTTP首GET实际404原红保original-http-red.log；不是接口草案当已有。最终一次真实HTTP九项9/0/274断言，4.296秒；strict exit0，0.870秒。7相关源前后0漂移，完整argv/cwd/clean白名单env与原始日志在evidence/，未跑全Gateway/Python/Web或真实Provider。

本轮用公开CSV48/50、合成Excel，真实Gateway＋Codex repro画像；所有测试每步核loopback模型canary计数0，未启动模型回合。覆盖：默认未知→部分user保存→CAS；Host/Origin/未认证及坏actor/query/字段/1MiB拒绝；关系换源历史可读/省略保原/显式旧binding409/[]；输入换版/读法换版不借旧用户声明；未确认Excel409；中途删workspace不复建；pending/failed不写字典；坏最新历史不泄露、不回退。

## 三类对抗

1. 来源/读法/关系发生漂移：实际改主表、他表及Excel文本读法，旧binding/job拒绝、新版本全未知；关系await受控窗口再改本表，提交409且历史文件清单不变。
2. 浏览器或模型自填user/来源：source/actor/top额外字段、坏角色/未知列/多query均真实拒绝，CAS不覆盖；没有proposal HTTP入口。GET返回旧关系只是一份带原binding的声明，后续S05/模型读回仍须核双方当前绑定。
3. 错误/事件破坏研究链：坏结构/超限/failed stderr/坏最新历史均有限错误；dictionary.changed仅5个元数据字段，files.changed为0、Python画像执行次数不增长；已删workspace在真实HTTP暂停窗口不复建。

所有子进程在afterAll通过stopAndWait确认结束，临时数据只在自有cache，原始公共fixture不修改。未读取owner/token/私有Excel、未安装/commit/push。dict source=user仅用户声明，哈希不是批准凭证或科学认证；实际处理留S05。Web由独立作者组合此pin，UI/native模型proposal是后片。

使用skills：test-driven-development、verification-before-completion；未另派子代理。
