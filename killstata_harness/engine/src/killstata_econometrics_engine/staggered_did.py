"""交错双重差分（Staggered DID）双核验辅助函数：Sun-Abraham 饱和事件研究与聚类 Wald F 检验。

解决 pyfixest SaturatedEventStudy 忽略控制变量或接口差异的问题，并避免将 chi2 统计量误标为 F。
"""
from __future__ import annotations

import csv
import math
from pathlib import Path
from typing import TYPE_CHECKING, Any, Sequence

from .errors import EngineError
from .sdk_features import _coerce_categorical_fe_cluster_dtypes, _validate_categorical_fe_cluster_cols

if TYPE_CHECKING:
    import numpy as np
    import pandas as pd

__all__ = ["sun_abraham_es", "cluster_wald_f"]


def _need(condition: bool, message: str, field: str | None = None) -> None:
    if not condition:
        raise EngineError("INVALID_ARGUMENT", message, field=field)


def _is_never_treated_value(val: Any) -> bool:
    import numpy as np
    import pandas as pd

    if val is None:
        return True
    try:
        if pd.isna(val):
            return True
    except (TypeError, ValueError):
        pass
    if isinstance(val, (bool, np.bool_)):
        return not bool(val)
    if isinstance(val, (int, float, np.integer, np.floating)):
        fval = float(val)
        return (not math.isfinite(fval)) or fval == 0.0
    return False


def _wald_from_parts(
    beta: np.ndarray,
    vcov: np.ndarray,
    *,
    df_denom: int | float,
    terms: list[str],
    n_clusters: int | None,
) -> dict[str, Any]:
    import numpy as np
    from scipy import stats

    q = int(len(beta))
    _need(q >= 1, "待检验项不能为空。", "terms")
    _need(vcov.shape == (q, q), "子协方差矩阵维度不匹配。", "terms")
    _need(bool(np.all(np.isfinite(beta))) and bool(np.all(np.isfinite(vcov))), "待检验系数或协方差含非有限值。", "terms")
    _need(df_denom > 0 and math.isfinite(float(df_denom)), "分母自由度必须为正有限值。", "n_clusters")

    v_sym = 0.5 * (vcov + vcov.T)
    eigvals = np.linalg.eigvalsh(v_sym)
    max_eig = float(np.max(eigvals)) if len(eigvals) else 0.0
    if max_eig <= 0.0 or float(np.min(eigvals)) <= 1e-12 * max_eig:
        raise EngineError("INVALID_ARGUMENT", "子协方差矩阵奇异或非正定，无法计算 Wald 检验。", field="terms")

    w_stat = float(beta @ np.linalg.solve(v_sym, beta))
    if -1e-12 < w_stat < 0.0:
        w_stat = 0.0
    _need(w_stat >= 0.0 and math.isfinite(w_stat), "Wald 二次型计算结果非正或非有限。", "terms")

    f_stat = w_stat / q
    p_f = float(stats.f.sf(f_stat, q, df_denom))
    p_chi2 = float(stats.chi2.sf(w_stat, q))
    denom_out: int | float = int(df_denom) if float(df_denom).is_integer() else float(df_denom)
    return {
        "f_stat": f_stat,
        "df_num": q,
        "df_denom": denom_out,
        "p_f": p_f,
        "chi2_stat": w_stat,
        "df_chi2": q,
        "p_chi2": p_chi2,
        "terms": list(terms),
        "n_clusters": n_clusters,
    }


def cluster_wald_f(
    model: Any,
    terms: Sequence[str],
    n_clusters: int | None = None,
) -> dict[str, Any]:
    """从 pf.feols（或兼容对象）提取子系数与子协方差阵，精确计算聚类 Wald F(q, G-1) 与 chi2(q)。"""
    import numpy as np

    _need(
        isinstance(terms, Sequence) and not isinstance(terms, (str, bytes)) and len(terms) >= 1,
        "terms 必须是非空系数名序列。",
        "terms",
    )
    term_list = list(terms)
    _need(all(isinstance(t, str) and bool(t) for t in term_list), "terms 只能包含非空字符串。", "terms")
    _need(len(set(term_list)) == len(term_list), "terms 不能包含重复系数名。", "terms")

    coef_fn = getattr(model, "coef", None)
    _need(callable(coef_fn), "model 必须提供 coef() 方法（如 pyfixest.feols 返回对象）。", "model")
    coef_series = coef_fn()
    collin = getattr(model, "collinearity", None)
    raw_coefnames = getattr(collin, "coefnames", None)
    if raw_coefnames is None:
        raw_coefnames = getattr(model, "_coefnames", list(coef_series.index))
    coef_names = [str(name) for name in raw_coefnames]
    coef_vals = np.asarray(coef_series, dtype=np.float64).ravel()
    vcov_obj = getattr(model, "variance_covariance", None)
    raw_vcov = getattr(vcov_obj, "vcov", None) if vcov_obj is not None else getattr(model, "_vcov", None)
    _need(raw_vcov is not None, "model 缺少协方差矩阵。", "model")
    vcov_mat = np.asarray(raw_vcov, dtype=np.float64)
    _need(
        len(coef_names) == len(coef_vals) and vcov_mat.shape == (len(coef_names), len(coef_names)),
        "model 的系数名、系数向量与协方差阵维度不一致。",
        "model",
    )

    name_to_idx = {name: i for i, name in enumerate(coef_names)}
    missing = [t for t in term_list if t not in name_to_idx]
    if missing:
        raise EngineError("INVALID_ARGUMENT", f"模型中不存在待检验系数：{'、'.join(missing)}", field="terms")

    idx = [name_to_idx[t] for t in term_list]
    beta_s = coef_vals[idx]
    v_ss = vcov_mat[np.ix_(idx, idx)]

    resolved_g: int | None = None
    if n_clusters is not None:
        _need(
            type(n_clusters) is int and n_clusters >= 2,
            "n_clusters 必须是大于等于 2 的整数。",
            "n_clusters",
        )
        resolved_g = n_clusters
        df_denom: int | float = resolved_g - 1
    else:
        raw_g = getattr(vcov_obj, "G", None) if vcov_obj is not None else getattr(model, "_G", None)
        if isinstance(raw_g, (list, tuple)):
            valid_g = [int(g) for g in raw_g if g is not None and not isinstance(g, bool) and int(g) >= 2]
            if valid_g:
                resolved_g = min(valid_g)
        elif isinstance(raw_g, (int, float, np.integer, np.floating)) and not isinstance(raw_g, (bool, np.bool_)):
            if math.isfinite(float(raw_g)) and int(raw_g) >= 2:
                resolved_g = int(raw_g)

        if resolved_g is not None:
            df_denom = resolved_g - 1
        else:
            raw_df = getattr(vcov_obj, "df_t", None) if vcov_obj is not None else getattr(model, "_df_t", None)
            _need(
                raw_df is not None and not isinstance(raw_df, (bool, np.bool_)) and float(raw_df) > 0,
                "无法从模型自动获取聚类数 G 或残差自由度，请显式传入 n_clusters。",
                "n_clusters",
            )
            df_denom = float(raw_df)

    return _wald_from_parts(beta_s, v_ss, df_denom=df_denom, terms=term_list, n_clusters=resolved_g)


def _linear_combo_stats(
    weights: np.ndarray,
    beta: np.ndarray,
    vcov: np.ndarray,
    df_t: float,
) -> dict[str, float]:
    from scipy import stats

    est = float(weights @ beta)
    var = float(weights @ vcov @ weights)
    if -1e-15 < var < 0.0:
        var = 0.0
    se = math.sqrt(max(0.0, var))
    if se > 0.0:
        t_stat = est / se
        p_val = float(stats.t.sf(abs(t_stat), df=df_t) * 2.0)
        crit = float(stats.t.ppf(0.975, df=df_t))
        ci_low = est - crit * se
        ci_high = est + crit * se
    else:
        t_stat = float("nan")
        p_val = float("nan")
        ci_low = est
        ci_high = est
    return {
        "estimate": est,
        "std_error": se,
        "t_stat": t_stat,
        "p_value": p_val,
        "ci_low": ci_low,
        "ci_high": ci_high,
    }


def _write_sa_csv(
    csv_path: str | Path,
    event_study: pd.DataFrame,
    att: dict[str, Any] | None,
    control_estimates: dict[str, dict[str, float]],
) -> str:
    target = Path(csv_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(["term", "estimate", "std_error", "t", "p", "ci_low", "ci_high"])
        if att is not None:
            writer.writerow([
                "ATT",
                att["estimate"],
                att["std_error"],
                att["t_stat"],
                att["p_value"],
                att["ci_low"],
                att["ci_high"],
            ])
        for row in event_study.itertuples(index=False):
            writer.writerow([
                f"rel_time={row.rel_time}",
                row.estimate,
                row.std_error,
                row.t_stat,
                row.p_value,
                row.ci_low,
                row.ci_high,
            ])
        for ctrl_name, stats_dict in control_estimates.items():
            writer.writerow([
                ctrl_name,
                stats_dict["estimate"],
                stats_dict["std_error"],
                stats_dict["t_stat"],
                stats_dict["p_value"],
                stats_dict["ci_low"],
                stats_dict["ci_high"],
            ])
    return str(target)


def sun_abraham_es(
    df: pd.DataFrame,
    yname: str,
    idname: str,
    tname: str,
    gname: str,
    controls: Sequence[str] | None = None,
    cluster: str | None = None,
    ref_period: int = -1,
    csv_path: str | Path | None = None,
) -> dict[str, Any]:
    """Sun & Abraham (2021) 交互加权饱和事件研究估计（支持显式时变控制变量与完整聚类协方差聚合）。"""
    import numpy as np
    import pandas as pd
    import pyfixest as pf

    _need(isinstance(df, pd.DataFrame) and len(df) > 0, "df 必须是非空 DataFrame。", "df")
    for field, col in (("yname", yname), ("idname", idname), ("tname", tname), ("gname", gname)):
        _need(isinstance(col, str) and bool(col) and col in df.columns, f"{field} 列不存在：{col}", field)
    _need(type(ref_period) is int, "ref_period 必须是整数。", "ref_period")

    cluster_col = idname if cluster is None else cluster
    _need(isinstance(cluster_col, str) and bool(cluster_col) and cluster_col in df.columns, f"cluster 列不存在：{cluster_col}", "cluster")

    control_list: list[str] = []
    if controls is not None:
        _need(
            isinstance(controls, Sequence) and not isinstance(controls, (str, bytes)),
            "controls 必须是控制变量列名列表。",
            "controls",
        )
        control_list = list(controls)
        _need(all(isinstance(c, str) and bool(c) for c in control_list), "controls 只能包含非空列名。", "controls")
        _need(len(set(control_list)) == len(control_list), "controls 不能包含重复列名。", "controls")
        missing_ctrl = [c for c in control_list if c not in df.columns]
        _need(not missing_ctrl, f"controls 列不存在：{'、'.join(missing_ctrl)}", "controls")
        overlap = [c for c in control_list if c in {yname, idname, tname, gname}]
        _need(not overlap, f"controls 不能与因变量/实体/时间/队列列重复：{'、'.join(overlap)}", "controls")

    fmap = {idname: "idname"}
    if cluster is not None and cluster_col != idname:
        fmap[cluster_col] = "cluster"
    _validate_categorical_fe_cluster_cols(df, [idname, cluster_col], field_map=fmap)

    # 构造内部安全 ASCII 列名的数据帧，避免中文或特殊字符触发公式解析问题
    work = pd.DataFrame(index=df.index)
    work["_ks_orig_pos"] = np.arange(len(df), dtype=np.int64)
    work["_ks_y"] = pd.to_numeric(df[yname], errors="coerce")
    work["_ks_id"] = df[idname]
    work["_ks_t"] = pd.to_numeric(df[tname], errors="coerce")
    work["_ks_cl"] = df[cluster_col]

    ctrl_internal: list[tuple[str, str]] = []
    for i, c in enumerate(control_list):
        internal = f"_ks_c{i}"
        work[internal] = pd.to_numeric(df[c], errors="coerce")
        ctrl_internal.append((c, internal))

    raw_g = df[gname].tolist()
    never_flags = [_is_never_treated_value(v) for v in raw_g]
    g_numeric = [np.nan if is_nv else float(v) for is_nv, v in zip(never_flags, raw_g)]
    work["_ks_never"] = never_flags
    work["_ks_g"] = g_numeric

    # 剔除因变量、实体、时间、聚类或控制变量缺失/非有限的行（保留从未处理组的 g=NaN/0）
    required_non_na = ["_ks_y", "_ks_id", "_ks_t", "_ks_cl", *[ic for _, ic in ctrl_internal]]
    valid_mask = pd.Series(True, index=work.index)
    for col in required_non_na:
        s = work[col]
        if pd.api.types.is_numeric_dtype(s):
            valid_mask &= np.isfinite(s.to_numpy(dtype=np.float64, na_value=np.nan))
        else:
            valid_mask &= s.notna()
    work = work.loc[valid_mask].copy().reset_index(drop=True)
    _need(len(work) >= 4, "有效估计样本行数不足，无法拟合 Sun-Abraham 事件研究。", "df")

    t_vals = work["_ks_t"].to_numpy(dtype=np.float64)
    _need(bool(np.all(np.equal(np.mod(t_vals, 1.0), 0.0))), "tname 必须为整数时间期。", "tname")
    work["_ks_t"] = t_vals.astype(np.int64)

    if work.duplicated(subset=["_ks_id", "_ks_t"]).any():
        raise EngineError("DATA_PANEL_KEY_NOT_UNIQUE", f"面板键 ({idname}, {tname}) 存在重复观测。", field="idname")

    treated_mask = ~work["_ks_never"].to_numpy(dtype=bool)
    _need(bool(np.any(treated_mask)), "样本中不存在任何受处理观测。", "gname")
    g_treated = work.loc[treated_mask, "_ks_g"].to_numpy(dtype=np.float64)
    _need(bool(np.all(np.equal(np.mod(g_treated, 1.0), 0.0))), "处理队列年份 gname 必须为整数（从未处理记 0 或缺失）。", "gname")

    if (work.groupby("_ks_id", sort=False)["_ks_never"].nunique() > 1).any() or (
        work.loc[treated_mask].groupby("_ks_id", sort=False)["_ks_g"].nunique() > 1
    ).any():
        raise EngineError("INVALID_ARGUMENT", f"处理队列列 {gname} 在同一实体 {idname} 内必须保持恒定。", field="gname")

    all_cohorts = sorted({int(v) for v in g_treated})
    has_never_treated = bool(np.any(~treated_mask))
    t_min = int(work["_ks_t"].min())

    # 排除始终处理队列（g <= t_min，无处理前基期）
    always_treated_cohorts = [g for g in all_cohorts if g <= t_min]
    if always_treated_cohorts:
        keep_not_always = work["_ks_never"] | (~work["_ks_g"].isin(always_treated_cohorts))
        work = work.loc[keep_not_always].copy().reset_index(drop=True)
        treated_mask = ~work["_ks_never"].to_numpy(dtype=bool)
        all_cohorts = [g for g in all_cohorts if g > t_min]

    if has_never_treated:
        control_group = "never_treated"
        treated_cohorts = all_cohorts
    else:
        _need(len(all_cohorts) >= 2, "无从未处理组时，至少需要两个不同处理时点队列（以最晚队列作为尚未处理对照）。", "gname")
        last_cohort = all_cohorts[-1]
        control_group = f"not_yet_treated_last_cohort({last_cohort})"
        work = work.loc[work["_ks_t"] < last_cohort].copy().reset_index(drop=True)
        work.loc[work["_ks_g"] == last_cohort, "_ks_never"] = True
        treated_cohorts = all_cohorts[:-1]

    _need(len(treated_cohorts) >= 1, "排除始终处理/对照队列后无可用处理队列。", "gname")

    # 为每个 (g, rel_time) 构造显式饱和交互哑变量（省略每个队列的 ref_period）
    dummy_meta: list[tuple[str, int, int]] = []
    excluded_no_ref_cohorts: list[int] = []
    for ci, g in enumerate(treated_cohorts):
        g_rows = (~work["_ks_never"].to_numpy(dtype=bool)) & (work["_ks_g"].to_numpy(dtype=np.float64) == float(g))
        rel_series = work.loc[g_rows, "_ks_t"].to_numpy(dtype=np.int64) - g
        observed_rels = sorted({int(r) for r in rel_series})
        if ref_period not in observed_rels:
            excluded_no_ref_cohorts.append(g)
            continue
        for rel in observed_rels:
            if rel == ref_period:
                continue
            sign = "m" if rel < 0 else "p"
            col_name = f"_ks_sa_c{ci}_{sign}{abs(rel)}"
            work[col_name] = (g_rows & ((work["_ks_t"].to_numpy(dtype=np.int64) - g) == rel)).astype(np.float64)
            dummy_meta.append((col_name, g, rel))

    if excluded_no_ref_cohorts:
        keep_ref = work["_ks_never"] | (~work["_ks_g"].isin(excluded_no_ref_cohorts))
        work = work.loc[keep_ref].copy().reset_index(drop=True)

    _need(len(dummy_meta) >= 1, f"没有任何处理队列在参考期 ref_period={ref_period} 之外存在可识别的相对期。", "ref_period")

    _coerce_categorical_fe_cluster_dtypes(work, ["_ks_id", "_ks_cl"])
    rhs_terms = [name for name, _, _ in dummy_meta] + [ic for _, ic in ctrl_internal]
    formula = f"_ks_y ~ {' + '.join(rhs_terms)} | _ks_id + _ks_t"
    mod = pf.feols(formula, work, vcov={"CRV1": "_ks_cl"})

    est_names = [str(n) for n in mod.collinearity.coefnames]
    name_to_idx = {n: i for i, n in enumerate(est_names)}
    beta = np.asarray(mod.coef(), dtype=np.float64).ravel()
    vcov = np.asarray(mod.variance_covariance.vcov, dtype=np.float64)
    df_t = float(mod.variance_covariance.df_t)
    raw_g_list = mod.variance_covariance.G
    if isinstance(raw_g_list, (list, tuple)) and raw_g_list:
        n_clusters = int(min(int(v) for v in raw_g_list if v is not None))
    else:
        n_clusters = int(round(df_t)) + 1

    # 实际进入估计的样本（扣除 pyfixest 可能剔除的单例固定效应）
    na_idx = mod.sample_info.dropped_row_index
    if na_idx:
        est_sample = work.drop(index=list(na_idx), errors="ignore")
    else:
        est_sample = work

    # 按相对期聚合队列份额权重 w_{g, l}
    by_rel: dict[int, list[tuple[str, int, int]]] = {}
    dropped_terms: list[str] = []
    for col_name, g, rel in dummy_meta:
        if col_name not in name_to_idx:
            dropped_terms.append(f"g={g},rel={rel}")
            continue
        cell_n = int(np.sum(est_sample[col_name].to_numpy(dtype=np.float64) > 0.5))
        if cell_n <= 0:
            dropped_terms.append(f"g={g},rel={rel}")
            continue
        by_rel.setdefault(rel, []).append((col_name, g, cell_n))

    k_params = len(est_names)
    event_rows: list[dict[str, Any]] = []
    cohort_rows: list[dict[str, Any]] = []
    rel_weight_vectors: dict[int, np.ndarray] = {}

    for rel in sorted(by_rel.keys()):
        cells = by_rel[rel]
        total_n_rel = sum(cell_n for _, _, cell_n in cells)
        w_vec = np.zeros(k_params, dtype=np.float64)
        for col_name, g, cell_n in cells:
            idx = name_to_idx[col_name]
            weight = cell_n / total_n_rel
            w_vec[idx] = weight
            se_cell = math.sqrt(max(0.0, float(vcov[idx, idx])))
            cohort_rows.append({
                "cohort": g,
                "rel_time": rel,
                "term": col_name,
                "estimate": float(beta[idx]),
                "std_error": se_cell,
                "weight_in_period": float(weight),
                "n_obs": cell_n,
            })
        rel_weight_vectors[rel] = w_vec
        s_rel = _linear_combo_stats(w_vec, beta, vcov, df_t)
        event_rows.append({
            "rel_time": rel,
            **s_rel,
            "n_obs": total_n_rel,
            "n_cohorts": len(cells),
        })

    event_study_df = pd.DataFrame(event_rows)
    cohort_effects_df = pd.DataFrame(cohort_rows)

    # 总体事后 ATT（所有 rel_time >= 0 的已估计处理单元按样本份额加权）
    post_cells = [
        (col_name, g, rel, cell_n)
        for rel, cells in by_rel.items()
        if rel >= 0
        for col_name, g, cell_n in cells
    ]
    att_result: dict[str, Any] | None = None
    if post_cells:
        total_post_n = sum(cell_n for _, _, _, cell_n in post_cells)
        w_att = np.zeros(k_params, dtype=np.float64)
        for col_name, _, _, cell_n in post_cells:
            w_att[name_to_idx[col_name]] = cell_n / total_post_n
        att_result = {
            **_linear_combo_stats(w_att, beta, vcov, df_t),
            "n_obs": total_post_n,
            "n_cells": len(post_cells),
        }

    # 聚合后的事前动态效应联合 Wald 检验（所有 rel_time < 0 且 != ref_period）
    pre_rels = [rel for rel in sorted(rel_weight_vectors.keys()) if rel < 0]
    pretrend_wald: dict[str, Any] | None = None
    if pre_rels:
        w_pre = np.vstack([rel_weight_vectors[rel] for rel in pre_rels])
        beta_pre = w_pre @ beta
        v_pre = w_pre @ vcov @ w_pre.T
        pretrend_wald = _wald_from_parts(
            beta_pre,
            v_pre,
            df_denom=n_clusters - 1,
            terms=[f"rel_time={rel}" for rel in pre_rels],
            n_clusters=n_clusters,
        )

    control_estimates: dict[str, dict[str, float]] = {}
    for orig_name, internal_name in ctrl_internal:
        if internal_name in name_to_idx:
            w_c = np.zeros(k_params, dtype=np.float64)
            w_c[name_to_idx[internal_name]] = 1.0
            control_estimates[orig_name] = _linear_combo_stats(w_c, beta, vcov, df_t)
        else:
            dropped_terms.append(orig_name)

    written_csv: str | None = None
    if csv_path is not None:
        written_csv = _write_sa_csv(csv_path, event_study_df, att_result, control_estimates)

    return {
        "estimator": "sun_abraham_saturated_iw",
        "event_study": event_study_df,
        "att": att_result,
        "pretrend_wald": pretrend_wald,
        "cohort_effects": cohort_effects_df,
        "controls": list(control_list),
        "control_estimates": control_estimates,
        "cohorts": sorted({g for cells in by_rel.values() for _, g, _ in cells}),
        "excluded_always_treated_cohorts": always_treated_cohorts,
        "excluded_no_ref_cohorts": excluded_no_ref_cohorts,
        "control_group": control_group,
        "ref_period": ref_period,
        "cluster": cluster_col,
        "nobs": int(mod._N),
        "n_clusters": n_clusters,
        "df_t": df_t,
        "dropped_terms": dropped_terms,
        "used_positions": [int(v) for v in est_sample["_ks_orig_pos"].tolist()],
        "dropped_missing_rows": int(len(df) - int(valid_mask.sum())),
        "csv_path": written_csv,
        "model": mod,
    }
