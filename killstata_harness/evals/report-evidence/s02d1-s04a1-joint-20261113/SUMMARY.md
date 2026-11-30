# S02d1＋S04a1 本地联合验收

2026-11-13冻结点；Goal仍active，真实Provider0、真实10M owner/批准grant未建，未commit/push/发布。后续源码不得直接沿用本次结果。

## 实际完整门禁

- TS **572/0**，67文件，239.31s；原三项ready测试仍是三项，21个业务断言在真实Node fixture执行。
- 公开Python **375/24warnings/673subtests**，25.12s；原私有Excel基线NOT_RUN。新增警告来自刻意的重复/空标签秩亏正例。
- eval-runner **55/0、242断言**；Web类型检查0，后端定向strict检查0。
- **1278源文件0漂移**；采集已包含新Node fixture的.mjs。full-source-before.json、full-gate-result.json、FINAL.json、run-gate.py.txt可核实际命令、hash和退出码。

## 本片实际改变

S02d1将服务声明和运行选择分开：未知窗口/图片为null，图片仅手动开启；catalog明确null/text且精确slug，实验绑定不借普通配置。声明/开关的私有来源摘要阻止env移除后挪用；手工模型、迟到列表、清空自定义地址、坏输入400已接HTTP/Web。有限声明不是已验证模型能力，完整capability archive/selfcheck仍待d2。

S04a1只改3文件：新增严格v2 reader与测试，load_result委托。v1原data/字段/字节只读兼容；同Buffer有界hash，结构/CI/df/hash约束、FD不误关闭，envelope始终未认证。producer仍schema1，三库数值与行身份、managed来源未迁。

定向与独审：d1 51/0/312，新旧设置页8/0＋10/0，375浅深/axe各10/0并人工看截图；a1真实树39/0/34subtests，原11不变。各自证据见s02-capabilities-defaults-20261113与s04a1-result-schema-20261113。

## 必须保留的失败与归因边界

原默认联合门禁571/1在预算用例4.27s GET/state拒连，账14、上游1；完整诊断替代572/0不当修复证据，原记录在before-node-host-gate。更早60s超时留在s02-provider-usage-20261113/timeout-gate；两次项目原失败未证明同因。

无项目控制证实Bun1.3.14旧extra-FD3 child/channel回收会关闭同号新监听：强引用3/3活→释放且WeakRef/Registry证回收3/3丢OS监听，旧连接池仍200、新连接与独立Node拒连；无child同FD/GC3/3活，Node父6/6活。不是FileSink双end（12例直接复用正常），也未定位native具体close行；Node桥未确认直接FD复用，不算该canary通过。脚本、失败、控制、pin在runtime-fd-repro。

只将FD3测试消费者移到产品实际的Node宿主，Bun父只stdio012；名称/10秒/原21断言不变，错误Bun宿主实测exit1。未改生产或加重试/增超时。该触发路径及宿主迁移独审已关，当前默认门禁通过；不据此改写两份项目原失败为“已证同因且修好”。

## 三类对抗复核

1. 坏输入/资源：URL错误400保原字节、FD路径拒绝且caller FD仍开、Node错误宿主启动前拒绝。
2. 错来源/等级：env来源变化、迟到列表、实验model不借声明；文件自称managed仍不能覆盖envelope false。
3. 旧记录/生命周期：旧v1真实空/重复标签不改；ready认证一次性、坏FD/占端口原断言保留，旧child回收有独立正反例。

这不是DeepSeek真实能力、科研识别、Provider账单或其他平台验收。下一步为pyfixest真实聚类数导出的隔离修复和d2只读规格。

协作：s01_release_readiness、s02_budget_design、usage_lifecycle_review、catalog_metadata。技能：test-driven-development、systematic-debugging、verification-before-completion、requesting-code-review、playwright；GitHub MCP仅用于查固定Bun运行时源码/问题背景，不把issue报告当本项目根因。
