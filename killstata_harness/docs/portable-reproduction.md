# 完整主结果复现包

完整包关联固定输入、代码和四份主分析产物。所选报告可一并下载并离线重建。原静态文件下载仍可用。

## 接口与取源

- `apps/gateway/src/portable-repro.ts`导出`buildManagedPortableBundle(w, deliveryId, isCurrent=()=>true): {raw:Buffer,sha256:string,bytes:number}`。仅稳定读取、生成ZIP，不运行Python/模型，不改原研究。
- 准入为已发布交付，以及同一工作区、线程、runId 和主结果对应的私有完成记录。支持受管 OLS/FE v2 和 AR-F v3。包按当时用户确认的规格重放。
- 固定来源：原`.ks-managed/<runId>/inputs`及读取确认、原code清单/全部代码/lock/pyproject、prepared原manifest、execution与expected-preview原bytes。
- 四expected必须齐全并与receipt SHA/bytes相同。三个JSON优先私有原blob；CSV优先该delivery冻结文件，否则只取原固定repro输出。缺失/改源即拒，不能当场重估计补齐，也不从live输入补源。
- 不复制CODEX_HOME、凭据、环境变量、整个workspace或模型自由entry/support；导出投影只含来源IDs/spec/执行绑定摘要/原环境与四artifact。原prepared/code清单含历史路径，仅在clone生成新workspaceRoot，不改其原bytes。

## 归档合同

固定文件`__main__.py`、`reproduce.py`（版本化资源放`config/portable-main.py`、`config/portable-repro.py`）、README.md、manifest.json、source/run.json、source/prepared.json、source/code-manifest.json、source/execution.json、source/expected-preview.json、source/inputs/**、source/code/**、expected/四canonical名。

manifest类型由Root维护于`packages/contract/src/portable-repro.ts`；`files`含每个非manifest文件及用途，字典序稳定排列。所有非manifest文件都在清单中；不自循环hash。ZIP排序/1980时间/普通文件属性固定，同源下载同bytes。成品与实际解压总量均≤300MiB、≤4096条；代码沿512文件/单1MiB/总8MiB。拒绝路径穿越、绝对路径、反斜线、冒号/控制字符、NFC+casefold冲突、重复ZIP名、链接/特殊文件、加密与未知压缩法，实际流式读取不能只信声明大小。

`source/run.json`精确投影用同文件`PortableReproductionRun`：schema=`killstata_portable_run`/version1，IDs、specRevision1/spec、原executionBinding仅hash摘要、codeDigest/executionSHA256、完整preview引用、四artifacts原`managed/<runId>/<name>`路径/hash/bytes、五项已实际观测环境。artifacts与顶层expected的四basename逐项同hash/bytes；不导workspaceRoot/完整completed/用户对话。环境版本未知则拒严格包，不猜默认版本。

## 离线入口

`python package.zip --output /absolute/new-directory`，stdlib bootstrap，用户自行按包内原requirements.lock准备环境；不自动安装，不依赖产品服务器，不调用模型。

1. 校ZIP清单/重复JSON key/有限数/全部hash/bytes及内部workspace/run/spec/code/preview绑定，错误在child前拒；bootstrap自身作为用户选择执行的本地代码，不声称包已签名或不可信代码安全。
2. 新output独占，祖先无链接；失败保本次过程、不清理陌生位置。保持原workspace/run UUID，摆出`<output>/workspace/<workspaceId>/inputs/.ks-managed/<runId>`与repro；仅生成prepared.workspaceRoot重定位版并记录前后hash。执行目录不能预建managed-run父目录。
3. `sys.version`/`importlib.metadata`预检原观测环境与lock直接依赖版本；缺失/冲突在拟合前拒。lock不等于完整BLAS/OS锁，不推定跨机字节相同。
4. 固定argv启动同一Python的managed_execution，PYTHONPATH只指包内固定代码；白名单env及自有HOME/TMP/MPL/jit-cache，不shell、不继承APIkey。600s超时，取消只停止并wait自有child。
5. 重核包/source/clone固定输入代码未变，四实际产物逐sha/bytes比对；全match才strict_bytes_match/exit0。缺失/非零/超时/mismatch均失败，写新replay-result.json，不改旧expected/产品记录。C1不把环境差异删掉后称字节通过；辅助数值比较后片单独定义，不自动放宽容差。

此入口是可信本地Python进程，没有产品named profile的OS隔离；仅证明固定计算可重跑，不证明研究识别。当前真实平台先Mac arm64；Linux需实测，Windows本片不适配。

## 验收与接线

- Node包单元：完整v2/只交付主JSON也收齐四expected/读取确认/两次samebytes；v1、错归属、缺CSV/preview/确认、改源/祖先链接、容量、打包取消均确拒，零执行器调用。
- bootstrap：坏ZIP/重复名/多余项/链接/超量/坏hash/依赖/output拒；fake child非零/超时/少产物/只改preview/CSV必须失败，证明child被wait；替身不称数学验收。
- 只做一次新的真实公开合成离线重放，先pin原N48/beta2.5来源，脱离原workspace与产品源码路径执行，四match、原文件不变。Node/runner独审后再实跑；不读私有Excel、不发Provider。
- 已接入 GET `/deliveries/:id/reproduction-bundle` 与“完整研究复现包（含原始输入）”；原`/bundle`与表图包不变。真实浏览器下载不再重复拟合；在冻结提交 `3f6cd64e` 上已完成 macOS arm64 干净安装与脱离主程序 `python bundle.zip` 重跑 13/13 逐字节一致验收，见 `evals/report-evidence/phase4-clean-install-20261122/SUMMARY.md`。

C2 分别固定分析和排版代码。旧报告只有当可取得与原指纹完全一致的排版代码时，才能显式补捕获。含报告的 v2 包从本次严格匹配的单一主 JSON 重建九份报告文件。

在 AR-F 的交付中选择“生成置信集报告”，然后下载“完整复现包（含此报告与原始输入）”。表格、Word、Excel、TeX 与置信集图使用同一个已冻结的主结果。图按端点顺序示意，端点和开闭状态可在表数据及字段指针中核对。归档的 `resultKind` 为 `arci`，环境来自当时 AR-F 观测。离线入口在执行前核对归档里的角色、读法、处理步骤、行映射与冻结预览。
