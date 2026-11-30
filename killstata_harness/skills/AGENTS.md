# Skills
写成短配方：何时用、调用什么、必须检查什么。不堆警告，不授予权限，不代替确定性校验。现役 9 项内置技能：`research-workflow`（含自由模式单脚本紧凑收敛规范）、`data-check`、`panel-fe`、`did`、`iv`、`rdd`、`psm`、`discrete-count`、`limited-robust`。

每个 Python 代码块必须自带 import、能在合成数据上直接运行（engine/tests/test_skill_snippets.py 会执行它们）；不要用 `...` 占位；用行内代码写示例等于没被检查。

`skills/AGENTS.md` 仅为开发规则，不进入产品执行快照（`execution-snapshot.ts` 仅收集含 `SKILL.md` 的一级目录并显式排除规则文件）。
