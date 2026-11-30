# S03a2 Gateway v2 独立审查

2026-11-14。结论：已复现的两项畸形指纹门禁问题关闭，当前固定v2未发现剩余明确实害、值得阻断的问题；Root可按五目标精确接入，再保留实际树和真实Web验收。作者完整packages/Gateway门禁另行结算，不以本文定向绿色替代它。

## 唯一候选与所有权

- 作者 `.cache/s03a-gateway-impl-20261114/evidence/candidate-v2.patch`，SHA `307abb88fa1ad1ed5da1eead1197e39a1911ecc0a10fa1852cc2477812b76b41`，cwd Harness、strip0，五目标。
- 新manager SHA `8fc53b9a4fd3bfb4f8d80c95733abaee5857f0bec963ccf76f965a2746e97304`；worker/http/两tests精确pin见 `evidence/pinned-candidate-v2.json`。
- 本审查固定1385项复制源/公开资产，加一个独立test共1386项，fresh门禁前后0漂移；目标5项0漂移。Root公共contract/API/store只读复制，未修改主树、作者副本或用户工作区。
- 现场HEAD曾从6fcd变为a85aa79a（他窗三个提交）；实际判断按文件SHA，不把旧HEAD或混合tree说成clean。末核五主目标仍匹配原beforeSHA，manager/tests尚未在主树。

## 已复现并关闭的门禁问题

初pin仅用RegExp.test检查readSpecHash与positionsSha256，JavaScript会将单元素数组`[hex]`强制转字符串。使用真实Python画像，单独将任一字段改为数组、写入正确manifest SHA后，Gateway返回ready；readSpecHash数组还进入公开binding，违反字符串契约。这是坏产物校验边界，不是正常reader产生了数组。

两条独立原红在 `evidence/bad-hashes-v1-red.log`；UTF8与1e999正反控制在同组确实拒绝。作者仅为两字段补显式typeof字符串判断，保原pin/日志，v2两原例都failed而不再ready。源码与validator约束未放宽。

## Fresh验证

| 证据 | 结果 |
| --- | --- |
| `new-v2-command.json` / `new-v2.log` | 新两文件21通过、335断言、0失败，3.387秒，实际Codex repro/本机假上游 |
| `independent-v2-command.json` / `independent-v2.log` | 独立6例22断言通过，0.060秒 |
| `strict-v2-command.json` / `strict-v2.log` | 包含独立test的strict TypeScript exit0，0.929秒 |
| `source-before-v2.json` / `source-after-v2.json` / `FINAL.json` | 1386源/公开资产0漂移，5目标同固定v2 |

完整argv/cwd/显式env/退出码已保存；受管Python/runtime、独立HOME/TMP/MPL/jit缓存，无dotenv或宿主凭据。新HTTP测试实际读取公开CSV48/50、合成Excel确认前409/后ready、同sheet文本参数改动使旧job409；原输入写入由真实repro权限拒绝，假上游计数始终0。动态轮询次数使断言数可与作者不同，不代表删测试。

## 三类独立对抗

1. **迟到源或投影失效冒充执行已结束。** 独立等长改写同名CSV，旧jobId立即stale；新job已失败且源删除后，旧exec Promise未返时hasPending仍true，释放后才false，旧结果不能ready。作者同组HTTP验证workspace删除409与不复建；active Set独立于latest投影，prepare阶段也计入。
2. **抽样、定点或确认线索升级成全量/认证。** 独立真实Python生成21001行、仅抽20000行，两个重复键明确安排在样本外；全表独立Set少1，但观测唯一仍fullTableUnique=null。另一真实两列表含10万级无关值，选safe列后全局warnings正文省略且未选原值不出现，范围/来源恒unverified。原reader/资料不授研究或处理权限。
3. **坏输出或路径绕过结构边界。** 两数组指纹原红关闭；实际坏UTF8和1e999被拒。新片另涵盖manifest路径/hash/字节、目录与symlink、2MB上限、坏确认/错query/name0计算、timeout/失败不自动重试；固定argv含引号/shell片段的真实文件名不执行片段。stderr不原样进Web，完成不发files.changed，避免刷新重算环。

已完整读新manager、Worker/HTTP最小diff、旧输入确认/repro与新tests。请求开始/完成都核源SHA、确认字节和计算器来源；pending快路径仅用纳秒stat，而ready前完整复核；刷新重开不直接沿用旧ready。只导出只读投影，不新建研究线程、模型循环或权限。

## 另行报告与边界

有限观察另发现既有reader的大整数问题：CSV编号9007199254740992与9007199254740993在read_table阶段已都变为前值，画像因而误报重复。原生观察日志与命令在 `evidence/bigints-observation*`；已单独告Root，不归因或顺手修改本Gateway候选。数据行序号的fixture说明不反推原文件坐标。

初版全Gateway日志为599/38失败/1error，多处缺license/docs/依赖夹具，另一个协议扫描问题已由Root独占修复；作者已记录并进行修正后的全Gate。本文不将那些失败算作本新module缺陷，也不以定向通过冒充全门禁通过。真实Web组件、375px/键盘/浅深axe与Gateway主树接入仍由Root后验；来源绑定不认证数据真实性或研究识别。

使用skills：requesting-code-review、verification-before-completion。subagent：s03a_gateway_review（本独立审查）；未调用MCP或再派agent，未读取token/真实owner/私有Excel、未发真实Provider、未安装/commit/push。
