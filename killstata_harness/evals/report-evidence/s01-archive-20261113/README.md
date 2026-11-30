# S01a3 本地ZIP与HTTPS下载

代码仅新增 packages/launcher/src/archive.ts 与 test/archive.test.ts，没有改release/安装/运行时/公开contract或package锁。

接口：packReleaseArchive(source,outFile,{expectedManifestSha256?,signal?})；extractReleaseArchive(archive,newDestination,{expectedArchiveSha256,expectedManifestSha256,maxExtractedBytes?,signal?})；downloadArchive(httpsURL,newFile,{expectedArchiveSha256,fetchImpl?,maxBytes?,signal?})。返回值遵循主代理约定。

资源：实际总解压≤1GiB、文件≤512MiB、条目≤4096、manifest≤4MiB。下载≤512MiB。可选上限只允许更低。ZIP写入逐文件/逐64KiB原始块；ZIP读取先对同一已打开fd流式核摘要，再预检中央/本地记录、压缩区间与安全名称，deflate以1KiB压缩块解码并实际计数。文件CRC和最终清单均核对；没有读取整个ZIP或使用unzipSync。

解压只写新自有目录内普通文件。模式由已预检manifest的0644/0755恢复；最后调用同一个verifyRelease(expectedManifestSha256)。失败只清理本次创建的解压目录。下载/打包只在SHA完成后用link的EEXIST语义无覆盖发布part；失败清自己创建的part，保留并发出现的外部目标。

下载每个redirect都manual核HTTPS、无userinfo，最多5跳；实际数据量有上限，信号传给fetch并主动取消reader。测试fetchImpl只返回本地Response流，无真实URL请求。

证据：red.log为缺模块16红；green-attempt1.log为16绿。新增膨胀反例在green-expanded.log出现EBADF，fd-probe-bun/node.log确认Bun会在for-await异常退出时关闭autoClose=false的fd、Node不会；改为唯一所有者的显式分块read后green-expanded2.log为21绿。最终结果/源pin见后续记录。

反例包括：ZIP穿越/绝对/drive/反斜杠/重复名；坏摘要、坏模式/最终schema、目标已存在/祖先link；4097条、单文件超限、伪报usize的压缩膨胀；截断目录、未声明条目；HTTP降级/userinfo、流失败、坏SHA、实际下载超限、取消、并发目标保护。实际Node消费者完成8MiB数据往返；这不是完整产品发行物/真实Python运行时的整链验收。

隔离变异：只在.cache/archive-mutation副本删userinfo guard。原版Node probe拒绝且无文件；变异probe断言失败且产生合成文件，说明该反例能检测移除判断。共享生产源码未撤销，mutation-results.json保留结果。

真实发行资产的Codex为268,972,064 bytes，比原256MiB大536,608 bytes；real-cap-probe.log已实际拒绝。主代理确认单文件上限调整为512MiB，其他上限不变，原source与MAX+1反例均保留记录。

512MiB上限后真实Node无全局Bun/uv往返已通过：478,750,898 bytes/128资产，ZIP199,632,620 bytes；pack7.25秒、extract9.93秒，raw maxRSS722608。共享verifyRelease仍有逐大资产Buffer读取，不宣称整个进程低RSS。生产archive/verifier源前后hash稳定，HTTP/模型0，ZIP和解压目录留.cache，real-artifact.json保存可信双摘要供主CLI复用。
