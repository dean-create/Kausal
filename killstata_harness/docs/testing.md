# 公开测试与本机原数据基线

从仓库源码运行，先进入 killstata_harness/，按 README 的 setup/doctor 准备固定 Codex、Python 与 Web 依赖。公开源码不会附带开发者的 node_modules、.cache/npm-codex 或原始 Excel；setup 只准备运行依赖，不下载研究数据。

## 公开克隆

```sh
bun run setup
bun run doctor
bun run test:public
```

test:public 运行 TS（含测试入口自身的行为检查）和公开 Python 套件。TS入口使用显式 `./packages ./apps/gateway ./apps/web/test ./scripts` 目录，避免裸路径片段误收证据归档/变异副本；不排除这些主目录中的任何当前测试。只运行 Python 可用：

```sh
bun run test:py:public
```

公开 Python 套件显式排除 tests/test_harness_baseline.py，并打印 private-baseline: NOT_RUN；其他现有引擎测试仍由 pytest 正常发现。新加入的合成面板不是原数据数值验收的替代品。

固定的公开 CSV、benchmark manifest 与 oracle 脚本位于 engine/tests/fixtures/、engine/tests/oracles/。合成面板的构造与适用范围见[夹具说明](../engine/tests/fixtures/synthetic_panel.README.md)。生成器或公共夹具缺失应使对应测试失败，不能被当作可选数据而跳过。

## 本机原数据基线

原 tests/test_harness_baseline.py 的六项测试与数值断言保持不变，依赖 engine/tests/data/gf.xlsx 和 test_datasets.xlsx。该 data 目录被 Git 忽略，不能把原始文件加入发行包或自动用合成文件替换。

在本机确有授权原输入时，可单独运行：

```sh
bun run test:py:private
```

原有完整入口仍包含该基线：

```sh
bun run test:py
bun run test
```

完整或私有入口缺原文件会以退出码 2 明确失败，并提示公开入口；它们不会自动降级为公开套件。文件存在不代表内容正确，原测试仍核输入哈希和原数值。

## 发现清单和证据

pytest 参数继续透传，例如追加 --collect-only 可以核对发现清单。对同一源码，公开节点集合与私有六节点集合应无交集，合并后应等于完整节点集合；只比较最终测试数量不足以发现漏掉的用例。

离线验证使用不含 .env 的隔离源码副本，清除继承的真实 Provider 凭据，并使用假上游。--no-env-file 只能阻止该 Bun 进程自动读取 dotenv，不能清除已导出的密钥或约束其后续子进程；test:public 这个名称也不表示自动建立了 OS 隔离环境。

真实 Codex + 假模型的链路测试不等于真实 Provider 研究验收。浏览器测试需另外准备 Chromium 并运行 test:e2e；SKIPPED、零测试或进程退出 0 都不能单独作为验收通过。

FD3就绪测试使用真实Node消费者，Bun测试父进程仅持有stdio012；缺Node应明确失败，不跳过。原三个业务case与21项协议/认证/失败断言保留在Node fixture。Bun1.3.14旧extra管道对象回收误关复用监听已由无项目正反例复现，不能通过重试、增超时或放宽业务断言掩盖，证据见s02d1-s04a1-joint-20261113/runtime-fd-repro。
