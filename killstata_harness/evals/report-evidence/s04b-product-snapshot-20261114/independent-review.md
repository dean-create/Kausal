# S04b1a 独立审查

结论：最终纯存储候选没有剩余阻断项，可交 Root 精确接入。只证明本片，未证明产品 boot 已采用快照。

- 已完整阅读根 AGENTS/PLAN/PROGRESS、Harness AGENTS、execution-snapshot 第一片规格、165 行模块及两目标完整新增 diff。
- patch SHA256：`e630e7155889412264dd982fcc28acc73ea39f39a3664e34bebf4fbbfa1f17ac`。
- module SHA256：`ac008d7791f32b2184720b151afdbf89493d72a101336148a927fc5bba43ddeb`。
- test SHA256：`647b78743b7d2d927ffb251a17d07c497313e655a352e94fb1e110c3ca848a23`。
- 从作者 `.evidence/frozen` 按 SHA 复制到自有 `source/`；验证后两目标均零漂移。作者副本和主树未写入。

## 必要验证

唯一一轮：原 12 tests + 独立 4 tests，**16 pass / 0 fail / 107 expect**，1.267 秒，exit 0。命令、结果和目标复核在 `result.json`；完整输出 `targeted.log`；独立夹具 `independent.test.ts`。未运行整套门禁、Provider、真实 Codex、Web 或其他平台；strict 仅作者报告，不冒称独审结果。

发现并关闭的实害：capture 原未限制最终 manifest，合法长路径可生成大于 read 的 256KiB 上限的清单，导致成功捕获后无法读回。作者同一边界的实际原红保存在 `manifest-limit-author-original-red.log`（撤回单一判别后 capture 未抛错）；最终只增加发布前相同限额拒绝，未扩大 read 阈值。独审另用 505 个允许的源文件、150/200/204 字节路径片段，实际得到 `snapshot_limit`，目标目录未创建。

## 三种失败方式及核验

1. **旧目标被覆盖、目标链接越界或根协作规则被装载。** 原测试和独立 oracle 实际拒绝旧目标及目标 symlink；manifest 原字节不变，根 AGENTS/CLAUDE 未进入清单，只有有普通 SKILL.md 的目录入选。
2. **manifest 自洽但复制字节、helper 执行位或源清单不一致。** 独立 oracle 按源 Buffer 手算 SHA/bytes/normalized mode 与带域分隔 digest；二进制原字节和实际执行位一致。原测试实际拒绝同长度篡改/缺失/新增文件/模式变化；独立复制间新增 selected helper 触发硬错且没有 manifest。
3. **失败被当成 legacy 或发布不可读快照。** 缺目录才 null；已有不完整目录与坏 manifest 真正抛有限错误。独立注入最终 manifest 写入失败，得到 snapshot_io，失败目录保留、manifest 不存在、再次读仍抛错且不泄露底层错误 canary；长清单在占目标前拒绝。

无生产代码修改。使用 skills：`requesting-code-review`、`verification-before-completion`。本审查由 `s04b_snapshot_store_review` 执行，未再委派。
