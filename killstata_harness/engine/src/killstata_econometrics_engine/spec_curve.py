"""一键实证规格曲线（Specification Curve）与自动敏感性矩阵（纯标准库顶层导入）。"""
from __future__ import annotations

import argparse
from collections.abc import Sequence
import hashlib
import itertools
import json
import math
from pathlib import Path
import statistics
import sys
import time
from typing import Any

from .errors import EngineError
from .parallel_fork import run_parallel_readonly
from .progress import emit_progress

MAX_ALLOWED_SPECS = 64
ALLOWED_ESTIMATORS = frozenset({"feols", "ols"})
ALLOWED_SUBSAMPLE_OPS = frozenset({"==", "!=", ">", ">=", "<", "<=", "in", "notin"})


def _validate_nonempty_str(val: Any, field: str) -> str:
    if not isinstance(val, str) or not val.strip():
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是非空字符串。", field=field)
    return val.strip()


def _validate_subsample_rule(rule: Any) -> dict[str, Any] | None:
    if rule is None:
        return None
    if not isinstance(rule, dict):
        raise EngineError("INVALID_ARGUMENT", "subsample 规则必须是对象或 null。", field="subsamples")
    label = _validate_nonempty_str(rule.get("label"), "subsamples.label")
    column = _validate_nonempty_str(rule.get("column"), "subsamples.column")
    op = rule.get("op")
    if not isinstance(op, str) or op not in ALLOWED_SUBSAMPLE_OPS:
        raise EngineError(
            "INVALID_ARGUMENT",
            f"不支持的子样本操作符 {op!r}，仅允许 {sorted(ALLOWED_SUBSAMPLE_OPS)}。",
            field="subsamples.op",
        )
    if "value" not in rule:
        raise EngineError("INVALID_ARGUMENT", "subsample 规则缺少 value 字段。", field="subsamples.value")
    val = rule["value"]
    if op in ("in", "notin"):
        if not isinstance(val, list) or len(val) == 0 or not all(
            isinstance(x, (str, int, float)) and not isinstance(x, bool) for x in val
        ):
            raise EngineError("INVALID_ARGUMENT", f"操作符 {op} 要求 value 为非空字符串/数值数组。", field="subsamples.value")
    else:
        if isinstance(val, bool) or not isinstance(val, (str, int, float)):
            raise EngineError("INVALID_ARGUMENT", f"操作符 {op} 要求 value 为字符串或数值。", field="subsamples.value")
        if isinstance(val, float) and not math.isfinite(val):
            raise EngineError("INVALID_ARGUMENT", "subsample.value 必须是有限数。", field="subsamples.value")
    return {"label": label, "column": column, "op": op, "value": val}


def _apply_subsample_mask(df: Any, rule: dict[str, Any]) -> Any:
    import numpy as np
    import pandas as pd

    col = rule["column"]
    if col not in df.columns:
        raise EngineError("INVALID_ARGUMENT", f"子样本筛选列不存在：{col}", field="subsamples")
    s = df[col]
    not_na = s.notna()
    op = rule["op"]
    val = rule["value"]
    if op in ("in", "notin"):
        mask = s.isin(val)
        return (not_na & ~mask).fillna(False) if op == "notin" else (not_na & mask).fillna(False)
    if op in (">", ">=", "<", "<="):
        num_s = pd.to_numeric(s, errors="coerce").astype("float64")
        num_s = num_s.where(np.isfinite(num_s), np.nan)
        num_v = float(val)
        if op == ">":
            return (num_s > num_v).fillna(False)
        if op == ">=":
            return (num_s >= num_v).fillna(False)
        if op == "<":
            return (num_s < num_v).fillna(False)
        return (num_s <= num_v).fillna(False)
    if op == "==":
        return (not_na & (s == val)).fillna(False)
    return (not_na & (s != val)).fillna(False)


def _normalize_spec_inputs(
    *,
    y: str,
    treatment: str,
    controls: Sequence[str] | None,
    fe_sets: Sequence[Sequence[str]] | None,
    cluster_vars: Sequence[str | None] | None,
    winsor_levels: Sequence[float] | None,
    subsamples: Sequence[dict[str, Any] | None] | None,
    estimators: Sequence[str] | None,
    max_specs: int,
) -> tuple[str, str, list[str], list[list[str]], list[str | None], list[float], list[dict[str, Any] | None], list[str], int]:
    y_col = _validate_nonempty_str(y, "y")
    t_col = _validate_nonempty_str(treatment, "treatment")
    if y_col == t_col:
        raise EngineError("INVALID_ARGUMENT", "因变量 y 与处理变量 treatment 不能相同。", field="treatment")

    if isinstance(max_specs, bool) or not isinstance(max_specs, int) or not (1 <= max_specs <= MAX_ALLOWED_SPECS):
        raise EngineError("INVALID_ARGUMENT", f"maxSpecs 必须是 1 到 {MAX_ALLOWED_SPECS} 之间的整数。", field="maxSpecs")

    ctrl_list = [c.strip() for c in (controls or []) if isinstance(c, str) and c.strip()]
    fe_list: list[list[str]] = [[]] if not fe_sets else [
        [c.strip() for c in fe if isinstance(c, str) and c.strip()] for fe in fe_sets
    ]
    cl_list: list[str | None] = [None] if not cluster_vars else [
        (c.strip() if isinstance(c, str) and c.strip() else None) for c in cluster_vars
    ]

    w_list: list[float] = [0.0] if not winsor_levels else []
    for raw_w in winsor_levels or []:
        if isinstance(raw_w, bool) or not isinstance(raw_w, (int, float)):
            raise EngineError("INVALID_ARGUMENT", "winsorLevels 元素必须是数值。", field="winsorLevels")
        fw = float(raw_w)
        if not math.isfinite(fw) or not (0.0 <= fw < 0.5):
            raise EngineError("INVALID_ARGUMENT", "winsorLevels 必须在 [0, 0.5) 范围内。", field="winsorLevels")
        w_list.append(fw)

    sub_list: list[dict[str, Any] | None] = [None] if not subsamples else [_validate_subsample_rule(r) for r in subsamples]

    est_list: list[str] = ["feols"] if not estimators else []
    for raw_e in estimators or []:
        if not isinstance(raw_e, str) or raw_e not in ALLOWED_ESTIMATORS:
            raise EngineError(
                "INVALID_ARGUMENT",
                f"不支持的估计量 {raw_e!r}，仅允许 {sorted(ALLOWED_ESTIMATORS)}。",
                field="estimators",
            )
        est_list.append(raw_e)

    total = len(fe_list) * len(cl_list) * len(w_list) * len(sub_list) * len(est_list)
    if total > max_specs:
        raise EngineError(
            "SPEC_LIMIT_EXCEEDED",
            f"规格组合总数 {total} 超过上限 {max_specs}（硬上限 {MAX_ALLOWED_SPECS}），请精简维度组合。",
            field="maxSpecs",
        )
    return y_col, t_col, ctrl_list, fe_list, cl_list, w_list, sub_list, est_list, total


def _winsor_series_linear(s: Any, level: float) -> Any:
    import numpy as np
    import pandas as pd

    num = pd.to_numeric(s, errors="coerce").astype("float64")
    num = num.where(np.isfinite(num), np.nan)
    if level <= 0.0 or num.dropna().empty:
        return num
    lo = num.quantile(level, interpolation="linear")
    hi = num.quantile(1.0 - level, interpolation="linear")
    return num.clip(lower=lo, upper=hi).astype("float64")


def _should_winsorize_series(s: Any) -> bool:
    """仅对连续数值变量做缩尾，绝不截断二元/虚拟变量或常数列。"""
    uniq = s.dropna().unique()
    if len(uniq) <= 2:
        return False
    return not set(uniq.tolist()).issubset({0.0, 1.0})


def _fit_single_spec(
    base_df: Any,
    *,
    y_col: str,
    t_col: str,
    controls: list[str],
    fe: list[str],
    cluster: str | None,
    winsor: float,
    subsample: dict[str, Any] | None,
    estimator: str,
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd
    import pyfixest as pf

    from .sdk_features import _coerce_categorical_fe_cluster_dtypes

    work = base_df
    if subsample is not None:
        mask = _apply_subsample_mask(work, subsample)
        work = work.loc[mask.fillna(False)].copy()
    else:
        work = work.copy()

    needed_cols = list(dict.fromkeys([y_col, t_col, *controls, *fe, *([cluster] if cluster else [])]))
    missing = [c for c in needed_cols if c not in work.columns]
    if missing:
        raise EngineError("INVALID_ARGUMENT", f"数据中缺少列：{', '.join(missing)}")

    # 安全内部别名映射，彻底避免中文/空格/特殊字符导致的公式解析失败或注入
    alias_map = {col: f"v{idx}" for idx, col in enumerate(needed_cols)}
    sub_df = pd.DataFrame(index=work.index)
    num_cols = {y_col, t_col, *controls}
    cat_cols = set(fe) | ({cluster} if cluster else set())

    for col in needed_cols:
        alias = alias_map[col]
        if col in num_cols and col not in cat_cols:
            num_s = pd.to_numeric(work[col], errors="coerce").astype("float64")
            sub_df[alias] = num_s.where(np.isfinite(num_s), np.nan)
        else:
            sub_df[alias] = work[col]

    sub_df = sub_df.dropna(subset=[alias_map[c] for c in needed_cols]).reset_index(drop=True)
    if len(sub_df) < 5:
        raise ValueError(f"有效样本量不足（N={len(sub_df)}）")

    if winsor > 0.0:
        for col in needed_cols:
            if col in num_cols and col not in cat_cols:
                alias = alias_map[col]
                if _should_winsorize_series(sub_df[alias]):
                    sub_df[alias] = _winsor_series_linear(sub_df[alias], winsor)

    fe_aliases = [alias_map[c] for c in fe]
    cl_alias = alias_map[cluster] if cluster else None
    cat_aliases = list(dict.fromkeys([*fe_aliases, *([cl_alias] if cl_alias else [])]))
    if cat_aliases:
        _coerce_categorical_fe_cluster_dtypes(sub_df, cat_aliases)

    y_a = alias_map[y_col]
    t_a = alias_map[t_col]
    rhs_terms = [t_a, *(alias_map[c] for c in controls)]
    rhs = " + ".join(rhs_terms)

    if fe_aliases:
        # 无论 estimator 为 feols 还是 ols，含固定效应时均通过 | FE 吸收（正确处理嵌套 FE 自由度），
        # 避免 + C(fe) 在聚类推断下把嵌套哑变量计入 K 导致聚类 SE 虚增。
        formula = f"{y_a} ~ {rhs} | {' + '.join(fe_aliases)}"
    else:
        formula = f"{y_a} ~ {rhs}"

    vcov: Any = {"CRV1": cl_alias} if cl_alias else "HC1"
    fit = pf.feols(formula, data=sub_df, vcov=vcov)

    coef_s = fit.coef()
    se_s = fit.se()
    pv_s = fit.pvalue()
    ci_df = fit.confint(alpha=0.05)

    if t_a not in coef_s.index:
        raise ValueError(f"处理变量 {t_col} 被共线性吸收，无法估计。")

    est = float(coef_s.loc[t_a])
    se = float(se_s.loc[t_a])
    pv = float(pv_s.loc[t_a])
    ci_lo = float(ci_df.loc[t_a].iloc[0])
    ci_hi = float(ci_df.loc[t_a].iloc[1])
    nobs = int(getattr(fit, "_N", len(sub_df)))
    raw_r2 = getattr(fit, "_r2", None)
    r2 = float(raw_r2) if raw_r2 is not None and np.isfinite(float(raw_r2)) else None

    for name_lbl, v in (("estimate", est), ("stdError", se), ("ciLow", ci_lo), ("ciHigh", ci_hi), ("pValue", pv)):
        if not math.isfinite(v):
            raise ValueError(f"估计结果 {name_lbl} 非有限数。")
    if se <= 0.0:
        raise ValueError("标准误必须为正。")

    return {
        "estimate": est,
        "stdError": se,
        "ciLow": ci_lo,
        "ciHigh": ci_hi,
        "pValue": pv,
        "nobs": nobs,
        "r2": r2,
    }


def _build_spec_label(dims: dict[str, Any]) -> str:
    parts = [dims["estimator"].upper()]
    if dims["fe"]:
        parts.append(f"FE:{'+'.join(dims['fe'])}")
    if dims["cluster"]:
        parts.append(f"CL:{dims['cluster']}")
    if dims["winsor"] > 0:
        parts.append(f"W:{dims['winsor'] * 100:.1f}%")
    if dims["subsample"]:
        parts.append(str(dims["subsample"]))
    return " · ".join(parts)


def run_spec_curve(
    data_path: str | Path,
    *,
    y: str,
    treatment: str,
    input_name: str | None = None,
    sheet: str | None = None,
    controls: Sequence[str] | None = None,
    fe_sets: Sequence[Sequence[str]] | None = None,
    cluster_vars: Sequence[str | None] | None = None,
    winsor_levels: Sequence[float] | None = None,
    subsamples: Sequence[dict[str, Any] | None] | None = None,
    estimators: Sequence[str] | None = None,
    max_specs: int = MAX_ALLOWED_SPECS,
) -> dict[str, Any]:
    """执行只读多维实证规格曲线，返回严格匹配 SpecCurveResult 的结构化 JSON 字典。"""
    from .tables import read_table

    path = Path(data_path)
    if not path.is_file():
        raise EngineError("INPUT_NOT_FOUND", f"找不到输入数据文件：{path}")

    y_col, t_col, ctrl_list, fe_list, cl_list, w_list, sub_list, est_list, total = _normalize_spec_inputs(
        y=y,
        treatment=treatment,
        controls=controls,
        fe_sets=fe_sets,
        cluster_vars=cluster_vars,
        winsor_levels=winsor_levels,
        subsamples=subsamples,
        estimators=estimators,
        max_specs=max_specs,
    )

    read_kwargs: dict[str, Any] = {"cache": False, "verbose": False}
    if sheet:
        read_kwargs["sheet"] = sheet
    base_df = read_table(path, **read_kwargs)

    combos = list(enumerate(itertools.product(fe_list, cl_list, w_list, sub_list, est_list), start=1))
    started_at = time.monotonic()

    def _eval_combo(entry: tuple[int, tuple[list[str], str | None, float, dict[str, Any] | None, str]]) -> dict[str, Any]:
        idx, (fe, cluster, winsor, subsample, estimator) = entry
        dims: dict[str, Any] = {
            "fe": list(fe),
            "cluster": cluster,
            "winsor": float(winsor),
            "subsample": subsample["label"] if subsample is not None else None,
            "estimator": estimator,
        }
        point: dict[str, Any] = {
            "id": f"spec_{idx:02d}",
            "label": _build_spec_label(dims),
            "estimate": None,
            "stdError": None,
            "ciLow": None,
            "ciHigh": None,
            "pValue": None,
            "nobs": None,
            "r2": None,
            "isBaseline": idx == 1,
            "dimensions": dims,
            "status": "ok",
        }
        try:
            fitted = _fit_single_spec(
                base_df,
                y_col=y_col,
                t_col=t_col,
                controls=ctrl_list,
                fe=fe,
                cluster=cluster,
                winsor=float(winsor),
                subsample=subsample,
                estimator=estimator,
            )
            point.update(fitted)
        except Exception as exc:
            point["status"] = "failed"
            point["error"] = f"{type(exc).__name__}: {str(exc)[:240]}"
        return point

    # 单个规格耗时较短且进程内已加载 numpy/pandas/pyfixest/statsmodels 原生数值库：
    # macOS 与 Linux 在原生多线程池初始化后 os.fork() 均存在 SIGSEGV/互斥锁死锁风险，统一顺序执行。
    points = run_parallel_readonly(
        combos,
        _eval_combo,
        max_workers=1,
        on_progress=lambda done, n: emit_progress("spec_curve", f"规格曲线估计 ({done}/{n})", done, n, started_at=started_at),
    )

    # 按 estimate 升序排列，失败规格排在末尾
    points.sort(key=lambda p: (p["estimate"] is None, p["estimate"] if p["estimate"] is not None else 0.0, p["id"]))

    ok_points = [p for p in points if p["status"] == "ok" and p["estimate"] is not None]
    ests = [float(p["estimate"]) for p in ok_points]
    baseline_pt = next((p for p in points if p["isBaseline"]), None)
    baseline_est = float(baseline_pt["estimate"]) if baseline_pt and baseline_pt["estimate"] is not None else None

    if ests:
        med = float(statistics.median(ests))
        min_e = min(ests)
        max_e = max(ests)
        ref_sign_val = baseline_est if baseline_est is not None else med
        if ref_sign_val > 0:
            same_sign = sum(1 for e in ests if e > 0) / len(ests)
        elif ref_sign_val < 0:
            same_sign = sum(1 for e in ests if e < 0) / len(ests)
        else:
            same_sign = 1.0
        sig_05 = sum(1 for p in ok_points if p["pValue"] is not None and float(p["pValue"]) < 0.05) / len(ok_points)
    else:
        med = min_e = max_e = same_sign = sig_05 = None

    summary: dict[str, Any] = {
        "totalSpecs": total,
        "convergedSpecs": len(ok_points),
        "medianEstimate": med,
        "minEstimate": min_e,
        "maxEstimate": max_e,
        "shareSameSign": same_sign,
        "shareSignificant05": sig_05,
        "baselineEstimate": baseline_est,
    }

    resolved_input_name = input_name or path.name
    canonical_for_hash = {
        "schema": "killstata_spec_curve",
        "version": 1,
        "inputName": resolved_input_name,
        "y": y_col,
        "treatment": t_col,
        "controls": ctrl_list,
        "summary": summary,
        "points": points,
    }
    spec_sha256 = hashlib.sha256(
        json.dumps(canonical_for_hash, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()

    return {
        "schema": "killstata_spec_curve",
        "version": 1,
        "inputName": resolved_input_name,
        "y": y_col,
        "treatment": t_col,
        "specSha256": spec_sha256,
        "generatedAt": int(time.time() * 1000),
        "summary": summary,
        "points": points,
    }


def run_spec_curve_from_dict(req: dict[str, Any]) -> dict[str, Any]:
    """从驼峰或下划线键的 JSON 请求字典执行规格曲线（供 CLI 与 readonly_worker 共用）。"""
    data_path = req.get("dataPath") or req.get("data_path") or req.get("file")
    if not isinstance(data_path, str) or not data_path.strip():
        raise EngineError("INVALID_ARGUMENT", "spec_curve 需要提供 dataPath / file 路径。", field="dataPath")
    return run_spec_curve(
        data_path,
        y=req.get("y", ""),
        treatment=req.get("treatment", ""),
        input_name=req.get("inputName", req.get("input_name")),
        sheet=req.get("sheet"),
        controls=req.get("controls"),
        fe_sets=req.get("feSets", req.get("fe_sets")),
        cluster_vars=req.get("clusterVars", req.get("cluster_vars")),
        winsor_levels=req.get("winsorLevels", req.get("winsor_levels")),
        subsamples=req.get("subsamples"),
        estimators=req.get("estimators"),
        max_specs=int(req.get("maxSpecs", req.get("max_specs", MAX_ALLOWED_SPECS))),
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="spec_curve")
    parser.add_argument("--request-json", default=None)
    parser.add_argument("--request-file", default=None)
    ns = parser.parse_args(argv)
    if ns.request_json:
        req = json.loads(ns.request_json)
    elif ns.request_file:
        req = json.loads(Path(ns.request_file).read_text(encoding="utf-8"))
    else:
        raw = sys.stdin.read().strip()
        if not raw:
            raise EngineError("INVALID_ARGUMENT", "请通过 --request-json、--request-file 或 stdin 提供 JSON 请求。")
        req = json.loads(raw)
    if not isinstance(req, dict):
        raise EngineError("INVALID_ARGUMENT", "请求必须是 JSON 对象。")
    res = run_spec_curve_from_dict(req)
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
