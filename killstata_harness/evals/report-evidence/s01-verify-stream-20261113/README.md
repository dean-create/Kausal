# S01 verifier 固定块读取

范围仅 scripts/release-manifest.ts、scripts/release-memory.test.ts；没有改归档、安装、运行时、builder或它们原有测试，没有重新打包真实ZIP。读取对象是既有128资产公开程序发行目录，不含研究原始数据；无HTTP/模型调用。

基线与修改后均为同一个driver.ts源、同一Node v26.5.0、同一PATH、同一已核manifest摘要和478,750,898字节/128资产目录；各启动一个新Node进程。context.json保存输入、Node路径及driver/source hash，baseline/after保存原结果，comparison.json核对所有摘要相同。这里只观察一对进程，不给出稳定耗时或总体内存保证。

结果：原始maxRSS460704→55280（Node返回单位KiB，约449.91→53.98MiB，下降88.0%）；耗时360.73→260.06ms。asset-list SHA均c82508b1c17edea058741a1bdb5fa26953e012af4638908b45577b3cefad9ed1，manifest SHA均4a29ac0ec516e2d1f11c0f3a3ebb4570b7de377ad93a5805c9abce5e48870131。

机制：每份资产独立fd、完整读至EOF、每次64KiB累积SHA-256，前后fstat核大小和mode；无缓存和跳验。只保留codex.lock、wrapper/native package三份已经过hash核对的原字节，每份最多1MiB。manifest最多4MiB，可信摘要仍针对本次解析的同一份字节。API/schema保持原样，hash/size/mode、来源链接和Codex元数据拒绝语义保留。

红例：新文件9项中6项原有完整性检查通过，3项失败——实际Node跟踪拒绝readFileSync大资产、过大但有效的package JSON、过大但有效的manifest。实现后9/0/14断言，实际Node跟踪最大readSync请求不超过65536，且不存在大资产readFileSync。错hash（同大小只改一个字节）、错size、mode、symlink和重新计算asset摘要后伪造Codex metadata仍拒绝。

green-final.log及types-final.log是最终定向检查；pre-stream.release-manifest.ts.txt保留原源，未在共享源码中撤销变异。before/after的程序资产与driver一致，改后verifier源在测量前后稳定。后续主CLI需要重新bundle此共享模块；先前CLI的源码pin不能外推覆盖新版本。
