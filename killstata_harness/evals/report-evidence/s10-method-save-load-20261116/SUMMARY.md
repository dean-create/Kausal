# S10 A/B：保存、启用与只读加载

本片真实接入；完整 S10 与完整 Goal 仍未完成。

- Web“我的方法”：从当前 outputs 的显式草稿与 SHA 预览，保存不可变版本，用户明确选择确切 hash 启用/禁用或回滚。无需 Git；原有包不能覆盖 builtin tools/skills。
- Gateway：草稿/资产实读 SHA、严格 JSON/闭字段、有界文件、链接与路径拒绝；版本/选择 CAS。包不能导入资格，保存/启用/加载均不执行。
- 模型：新 thread 的实际 dynamicTools 注册 research_methods；只允许已启用版本 search/read/materialize，最多三条索引，读取按需。Plan 允许只读加载，原 RPC/thread/turn/cancel/resolved 绑定；probe 不注册。
- 资格目前 candidate/not_run/unverified。下一片接独占合成检查与后端独立收据，不能用本片静态元数据替代科学核验。

## 当前主树验证

- 相关组合：47 pass / 856 assertions，combined.log；Gateway/Web strict 均 exit0，Web build exit0。
- DEV 新增七模块及 contract 的缺失/改写：原8 fail已保留，加入身份范围后8 pass / 32 assertions。仅有限磁盘身份，不证明全部已执行代码。
- 独审11 tests / 132 assertions，见 [独审](../../../.cache/s10-method-review-20261116/SUMMARY.md)；无待修复发现。没有重复全套 Gate。
- HTTP作者首次一次保存400未再复现；保留 `.cache/s10-method-http-20261116/http-first.log`，未声称定位或修复。规范排序及非法revision0夹具更正另有原红。

## Native 与 Web 实际链

`RESULT.json`：176 源 pin，drift=[]；一条真实 Native thread/turn，4 个本机假上游请求，search/read/materialize 三次真实回传均成功，后续模型请求实际收到 tool 输出。远端 Provider0，研究 Python0，无包执行。

Ego TaskSpace59 实际点击：预览→保存→选择版本→启用→发送只读加载→禁用→整页刷新，禁用状态保留。四资源实际 SHA 匹配且模式0444；原草稿/资源未变。假 usage420 仅为夹具，不记真实模型消耗。

375px 浅色已看图：page375/dialog375/card340，无页面横溢。深色首次截图处于 drawer opacity0 未接受；后续 viewport remount/选择条件超时，保留原图和诊断在 `.cache/s10-method-actual-20261116/`，未归因为产品缺陷、未修改产品掩盖，深色稳定图留后验。首次导览/错误selector等待亦仅仪表失败，不称产品bug。

Native PID35024 exit0且实际PID消失，Bun server session76595 exit0；SSE/监听停止，Ego59 finish keep[]。

## 三类可能失败方式及验证

1. 包伪造 passed/权限或导入执行：闭字段负控真拒，毒丸不触发；实际加载0444/grantsExecution=false。
2. 来源、旧 CAS 或副本被改：登记窗口负控撤回新修订并保旧head/selection；旧hash幂等不回滚head；坏copy不覆盖。
3. 取消、旧RPC或UI迟到串scope：换turn/RPC/workspace/demo/unmount负控均拒发布；真实禁用刷新保持，旧副本保留不冒称历史抹除。

## 后续仍必需

自检查实际执行；包外固定 oracle / 未知验证器保持未核验；新数据复用、包/实际依赖变化 stale；决定引用/重新确认与忘记；分享预览/主动导出；c16 留出对照；375 深色稳定图及阶段同源完整 Gate。真实 DeepSeek 科研主链仍未由本机假上游替代。

下一准备：`.cache/s10-method-check-prepare-20261116/HANDOFF.md`（只读源码准备）。本片无新真实调用，未写真实账。后续C1新增检查类型使共享contract变化；本证据只覆盖执行时冻结pin，不代表C1已验收。
