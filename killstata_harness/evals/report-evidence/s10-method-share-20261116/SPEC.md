# S10 用户主动预览和导出方法包

目标：所选确切版本→完整内容预览→显式下载一个自包含JSON；只本机数据读取，不启动Native/Python/模型，不自动上传，不增加研究状态机。

1. 公共格式 SharedMethodBundle 闭 {schema:'killstata_shared_method',version:1,draft:MethodPackageDraft,files:[{path,content}]}。只含原包获准的.py/.json/.md资源；无packageId/revision/createdAt/workspace/thread/selection/qualification/check records/研究输入与输出。validatorRef仅保原声明引用，不带passed资格。接收端必须重新选择/核验。
2. prepareMethodPackageShare(packageId,contentHash)复用 snapshotVersion 全量pin/tree/mode/utf8/privateLiteral校验，按原draft.files顺序取全部已冻资源，不添加工作区文件。输出raw为JSON.stringify(bundle)+'\n'，固定hash/bytes/filename；末尾assertCurrent。无磁盘发布或新导出记录，旧包不变。
3. 两条workspace scoped显式POST：/api/workspaces/:wid/method-packages/:pid/versions/:hash/share/preview，闭body{}；/share/export，闭{expectedSHA256}。复用原method HTTP有界16KiB严格JSON/dup-key/取消/错误映射。预览回闭MethodPackageSharePreview含scope/filename/sha256/bytes/bundle；导出重读原包、比SHA再返回raw，错pin409/无自动重试，均no-store，下载带固定attachment文件名。
4. 现有Host/Origin/cookie/workspace防护保持；不注册模型tool，不让请求指定绝对路径/文件名单/资格或owner。旧HTTP路由语义与method save/select不改。
5. Web单独MethodShare子组件放在所选版本详情后，scope=workspace/package/hash；仅点击预览才POST。显示元数据和可逐项查看的全部资源（React文本，不渲染HTML/执行代码），明确只下载本机。再点击确认下载才export；核响应格式/归属、资源SHA/bytes与完整bundle SHA，下载字节必须与刚预览一致。
6. 切workspace/version、卸载、demo、刷新/ABA、请求取消：清预览且迟到回复不得更新/创建Blob；409清预览，用户手动重新预览，不能自动GET/POST。生成器不宣称内容已经匿名化，用户能看到所有将导出资源。
7. 定向验收：合法含毒丸代码包完整且byte/hash一致、不执行；不夹带inputs/outputs/私有旁文件/资格；错scope/SHA/JSON/方法/查询/取消与来源变更真拒；UI预览前0export、错归属/ABA/demo0Blob、有效下载逐字节一致。旧method必要回归、独立审查、真实浏览器375浅深/下载及源码pin/进程退出；不重无关绿色套件。

本片先完成导出；共享格式的导入与S10新数据资格、决定忘记、ARCI报告/full portable等按原Goal继续，不能据导出缩减完整S10。
