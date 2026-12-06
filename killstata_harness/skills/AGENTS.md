# Skills
写成短配方：何时用、调用什么、必须检查什么。不堆警告，不授予权限，不代替确定性校验。现役 9 项内置核心技能：`research-workflow`（含自由模式单脚本紧凑收敛、`estimand`、`save_structured_result`、`smoke_check`、`wild_cluster_bootstrap`、`research_spec` SVD 共线拦截与 AST/样本删失硬红线规范）、`data-check`、`panel-fe`（含离线纯 NumPy `wild_cluster_bootstrap`）、`did`（含多队列动态必做 `heterogeneity_robust_estimator`）、`iv`、`rdd`（已接入 `rdrobust` + `save_result`）、`psm`、`discrete-count`（含二元/高零占比 `ame_or_ppml_check`/`marginal_effect_scale`/`zero_share_check`）、`limited-robust`；另含 5 项精选开源技能（`curated`，受 `engine/tests/test_curated_skills.py` 回归保护）：`causal-mixtape`、`econ-writing`、`referee-audit`、`reporting`、`stata-to-python`。

每个 Python 代码块必须自带 import、能在合成数据上直接运行（engine/tests/test_skill_snippets.py 会执行它们）；不要用 `...` 占位；用行内代码写示例等于没被检查。

`skills/AGENTS.md` 仅为开发规则，不进入产品执行快照（`execution-snapshot.ts` 仅收集含 `SKILL.md` 的一级目录并显式排除规则文件）。5 项精选开源技能与 2 项显式斜杠指令技能（`COMMAND_SKILLS`：`grill-me`、`learn`）物理分仓存放于 `config/extra-skills/`，由 `skills-registry.ts` 统一加载并保护不可覆盖/删除，避免污染核心 9 项方法技能的 IDF 检索。
