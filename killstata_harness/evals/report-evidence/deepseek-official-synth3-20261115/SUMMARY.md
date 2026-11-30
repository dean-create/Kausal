# 官方DeepSeek Snapshot-02三题实测

用户当前答复“允许此批有限准入（推荐）”后，Root按原manifest `617124a726aa8b52367b4136436a3a033e197691aa7cb69ee9f7481801185772`执行一次；不换端点/模型/owner、不重跑旧失败批次、不应用候选。

| 项 | 实际结果 |
| --- | --- |
| 端点/模型 | 官方 `https://api.deepseek.com/v1` / `deepseek-flash` |
| table_facts | 严格结构化合成表事实正确，1请求，4141 token |
| causal_boundary | 明确缺处理时间/对照组，未估计，1请求，4003 token |
| tool_readback | 真工具completed/exit0读取固定文件nonce，最终原文匹配，2请求，8058 token |
| 总计 | 三题通过，4请求，**16202 token**（input15753/output449）；约12秒 |

cached input6912、reasoning output241分别是输入/输出子集，不重复加总。输出未触4096上限；整批6请求上限未耗尽，没有新unknown/pending/402或重试，三case均worker退出/adapter关闭并确认。

## 授权、来源与原账

- 执行前239冻结文件、30宿主依赖、固定解释器/配置与OS工具、原ledger SHA/10477B/seq25全部匹配；后复核239文件仍匹配。使用冻结Snapshot-02模块，没有混入后续S09 live改动。
- 原控制目录同owner `harness-local-web-2026-11-13`、limit=null：wx/0600保存scope绑定approval→factory.verify→同writer锁内readmit seq26/grant seq27→close→approved driver。旧9请求及其结算不改。
- 执行后seq35、13总请求、累计known **34520**；原4unknown逐字段完全相同、原4016384预留全保、旧raw10477B前缀SHA相同，无pending/锁遗留。Owner没有重建或换名。
- 官方first-entry凭据仅Root内存与临时子进程env；Native不继承上游key。stdout/stderr流式脱敏，输出目录事后未发现该凭据。token.md没有进入snapshot、设置、产物或Git。
- 使用原冻结脚本与原评分器，首评不重跑挑结果；首次获批运行即三题通过。

## 证据边界

仅有限合成事实/缺信息边界/工具链协议，不是数值研究正确性、完整模型能力、Web、取消恢复或当前S09代码验收。DeepSeek主链真实CSV/Excel研究仍待后续。此前GLM三题与本次source pin不同，不据此宣称速度、价格或效果优劣。

原件H `.cache/deepseek-official-ready-20261115/`：`REVIEW-02.md`、`OPERATOR-SEQUENCE-02.md`、`USER-APPROVAL-02.json`、`OPERATOR-PREFLIGHT-APPROVED.json`、`OPERATOR-ADMITTED-02.json`、`RUN-EXIT-02.json`、`OPERATOR-CLOSEOUT-02.json`及`results-snapshot02-once/{batch-result.json,各case/result.json,events.json}`。Snapshot-01/02及旧402首评保持。新用户“测试的时候可以狠狠使用GLM-5.3-Flash”授权将用于后续有限冻结工程批次，仍与DeepSeek分列记账、不自动应用候选。

三类风险核对：错源码/路由/过期→执行前hash与factory校验；未知账被抹掉→旧prefix与四项完整snapshot对比相同；假工具/未退出/虚报研究成功→评分要求真实工具/known usage/confirmed cleanup且明确NOT_EVALUATED研究范围。未新增第二轮真实调用。

使用skill：verification-before-completion。本次实际operator未派subagent/调用MCP；离线准备与readmission独审在此前索引。
