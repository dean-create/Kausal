---
name: code-map
description: 为 killstata_harness 构建与维护极简文件级代码知识图谱（输出单文件离线 HTML：killstata_harness/code-map.html）。当需要全局概览文件关系、增删重命名核心源码文件后同步更新图谱时使用。
---

# Code Map（极简代码知识图谱）

用于生成并维护 `killstata_harness` 核心业务源码的文件级关系图谱。只关注**文件与文件之间的引用/调用边界**，不细化到函数、类或符号级别，产物为单个完全离线的 `killstata_harness/code-map.html`。

## 构建与更新命令

在仓库根目录执行（依赖 Bun，无第三方依赖，耗时通常 < 1 秒）：

```bash
bun .agents/skills/code-map/scripts/build-map.ts
```

该命令会全量重新扫描核心源码并覆盖生成 `killstata_harness/code-map.html`（不产生中间缓存文件，不修改 `.git/`）。

## 扫描范围

- **包含**：`killstata_harness` 下核心业务源码（`apps/`、`packages/`、`engine/src/`、`scripts/` 中的 `.ts`、`.tsx`、`.py`）。
- **排除**：`node_modules/`、`dist/`、`generated/`、`test/`、`e2e/`、`*.test.*`。

## 边类型说明

- **实线**：TS/TSX 静态 `import` / `export ... from`、动态相对 `import()`，以及 Python `import` / `from ... import` 模块引用。
- **虚线（跨语言边界）**：Gateway 或脚本中通过 CLI/模块名调用 `killstata_econometrics_engine.<module>` 或引用 `src/killstata_econometrics_engine/<file>.py` 的连接。

## 何时更新

- 新增、删除、重命名或移动 `killstata_harness` 核心源码文件后。
- 调整模块跨层引用或 Gateway ↔ Engine 跨语言入口后。
- 通过比对 HTML 顶部显示的 `commit` 与当前 `git rev-parse --short HEAD` 判断图谱是否过期。
