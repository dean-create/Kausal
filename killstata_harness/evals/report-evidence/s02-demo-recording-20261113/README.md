# S02a 公开演示录制

范围仅 `scripts/record-demo.ts`、`scripts/record-demo.test.ts` 和 `apps/web/public/demos/synthetic-panel-v1/`。未改 Web/store/API/contract/发行器；未请求真实 Provider、读取 `.env` 或原 Excel，未发布。

## 实际结果

- 正式素材：15 文件，54,978 字节，23 条白名单 UI 事件；完整文件集合等于 manifest + recording + manifest.files。README 也绑定在 files 中。
- 上传固定原字节的公开 CSV（989/1115 字节）；实际 `checked_merge` 得 48 匹配行、右侧 2 未匹配、8 实体、2015–2020。
- 真实 Gateway → 锁定 Codex → Python/pyfixest，先检查、完整比对并预设确认一次主规格，再估计 FE、save_result/SampleFlow、research_deliver。
- FE 斜率从真实 `main_result.json` 读取为 2.5；7 个结果文件经 Gateway 干净目录重跑逐字节一致。正式录制假上游 5 请求、真实 Provider 0；另有实际 6 请求记录覆盖异步 write_stdin。
- 默认仅 FE，未运行 OLS、完整诊断或稳健性。素材明确 scripted-offline/合成/预设回答；不声称真实模型能力或研究识别成立。生成器无随机数，seed 不适用，使用精确有理数 DGP；来源 hash 在公开 source-pins.json。

## 红绿与独审

1. `red-guards.log`、`red-recording.log`：最初 0/3、0/4。`green-binding.log` 最终 5/0、34 断言；`types-final.log` 类型检查 exit0。
2. 首次真实链虽复现成功，公开导出仍因 Matplotlib 默认 HOME 不可写而出现的临时目录日志拒绝（attempt1/3–6）。定位后，演示程序仅设自有 `.matplotlib` 缓存，未知路径与密钥守卫保留。
3. `green-attempt2.log` 保存了异步工具末尾块为空的失败：累计同一命令的前序输出，并等最终 exit0 后才进入交付。没有靠提前出现的成功 marker 抢跑。
4. 独审 `recording_review` 用隔离脚本读取 wrapper 复现：第三次读取更改 CSV 头，真实复现仍成功却公开错输入。共享 CSV/源码未变异。`red-input-binding.json`/`red-binding-test.log` 保存红；改为一次核验的同一 Buffer 供上传与公开后，读取数 3→1、SHA 相同，`green-input-binding-independent.json` 独立复核无源码漂移。
5. 正式素材经过共享 `validateDemoManifest/Recording`；`public-loader.json` 由实际 `loadDemo` 读取并校验全部 15 资产，固定目录请求均正确。

三类对抗验证：错误输入/系数/样本拒绝；输入中途变动不能换掉已核字节；未知 RPC/条目剔除、密钥命中拒绝，公开产物逐文件 SHA/字节及完整目录集合核对通过。

## 证据入口

- `final-recording/run.json`：正式录制来源、facts、请求数、确认数、复现与源码 pin。
- `source-pin.json`：录制器、测试、正式 manifest/recording 及所有公开文件 SHA。
- `final-recording.log`：正式无环境文件运行输出。只读独审 probe 仍留在 `.cache`，红 probe 的文本副本保留于本目录。

未验证：原生浏览器播放交互由主任务集成；SIGINT、其他平台、真实 Provider 未验证。这里的复现只证明确定程序重跑，不能证明科学结论。

使用技能：test-driven-development、systematic-debugging、verification-before-completion。独立子代理：recording_review。
