"""高内聚、双验证的计量经济学 Python SDK（支持原生对象保存、结构化导出与独立 Oracle 复算）。"""
from __future__ import annotations

import contextlib
from dataclasses import replace as _dc_replace
from importlib.metadata import version as _pkg_version
import io
import math
import re
from typing import TYPE_CHECKING, Any, Literal, Sequence

from .errors import EngineError
from .sdk_features import (
    _coerce_categorical_fe_cluster_dtypes,
    _normalize_cols,
    _require_numeric_finite,
    _validate_categorical_fe_cluster_cols,
    _validate_col_name,
    _validate_df,
)
from .sdk_types import EconometricResult

if TYPE_CHECKING:
    import numpy as np
    import pandas as pd

__all__ = [
    "fit_ols",
    "fit_fe",
    "fit_iv_2sls",
    "fit_did_twfe",
    "fit_staggered_did",
    "fit_rdd",
    "fit_psm_aipw",
    "fit_discrete_count",
    "fit_panel",
    "cluster_wald_f",
    "wild_cluster_bootstrap",
    "dual_verify",
]


def _fresh_internal_col(frame: pd.DataFrame, prefix: str) -> str:
    name = prefix
    while name in frame.columns:
        name += "_"
    return name


def _classify_panel_time_col(s: pd.Series, time_col: str) -> str | None:
    import datetime as _dt
    import numpy as np
    import pandas as pd

    dtype = s.dtype
    if pd.api.types.is_bool_dtype(dtype) or isinstance(dtype, (pd.StringDtype, pd.CategoricalDtype)) or pd.api.types.is_complex_dtype(dtype):
        raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time_col} 必须是数值或日期时间类型（不支持 {dtype}）。", field="time")
    if pd.api.types.is_object_dtype(dtype):
        for val in s.tolist():
            if val is None or val is pd.NA or val is pd.NaT:
                continue
            if isinstance(val, (bool, np.bool_)):
                raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time_col} 必须是数值或日期时间类型（不支持布尔值）。", field="time")
            if isinstance(val, str):
                raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time_col} 必须是数值或日期时间类型（不支持字符串）。", field="time")
            if isinstance(val, (int, np.integer)):
                return "numeric"
            if isinstance(val, (float, np.floating)):
                fval = float(val)
                if math.isnan(fval):
                    continue
                if not math.isfinite(fval):
                    raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time_col} 包含 ±inf 非有限数值。", field="time")
                return "numeric"
            if isinstance(val, (_dt.date, np.datetime64)):
                try:
                    na_dt = pd.isna(val)
                    if isinstance(na_dt, (bool, np.bool_)) and bool(na_dt):
                        continue
                except (TypeError, ValueError):
                    pass
                return "date"
        return None
    if pd.api.types.is_numeric_dtype(dtype):
        arr = pd.to_numeric(s, errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
        non_na = arr[~np.isnan(arr)]
        if len(non_na) > 0 and not bool(np.isfinite(non_na).all()):
            raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time_col} 包含 ±inf 非有限数值。", field="time")
        return None
    if pd.api.types.is_datetime64_any_dtype(dtype):
        return None
    raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time_col} 必须是数值或日期时间类型（不支持 {dtype}）。", field="time")


def _check_flow(df: pd.DataFrame, flow: Any) -> None:
    if flow is not None and int(len(df)) != int(flow.rows):
        raise EngineError("SAMPLE_FLOW_BROKEN", f"样本流转与当前数据行数不一致：SampleFlow 记录 {flow.rows} 行，实际传入 {len(df)} 行。", field="flow")


def _norm_opt_cols(df: pd.DataFrame, cols: Sequence[str] | str | None, *, field: str) -> list[str]:
    if cols is None or (isinstance(cols, Sequence) and not isinstance(cols, (str, bytes)) and len(cols) == 0):
        return []
    return _normalize_cols(df, cols, field=field)


def _check_disjoint(groups: Sequence[tuple[str, Sequence[str]]]) -> None:
    seen: dict[str, str] = {}
    for role, cols in groups:
        for col in cols:
            if col in seen:
                raise EngineError("INVALID_ARGUMENT", f"变量 {col} 不能同时出现在 {seen[col]} 与 {role} 中。", field=role)
            seen[col] = role


def _sample_mask_from_positions(total_rows: int, used_positions: Sequence[int]) -> list[bool]:
    mask = [False] * total_rows
    for pos in used_positions:
        if 0 <= pos < total_rows:
            mask[pos] = True
    return mask


def _complete_case(df: pd.DataFrame, cols: Sequence[str]) -> tuple[pd.DataFrame, list[bool], int]:
    import numpy as np
    import pandas as pd

    valid = pd.Series(True, index=df.index)
    for col in cols:
        s = df[col]
        if pd.api.types.is_numeric_dtype(s) and not pd.api.types.is_bool_dtype(s):
            arr = pd.to_numeric(s, errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
            valid &= np.isfinite(arr)
        else:
            valid &= s.notna()
    mask = [bool(v) for v in valid.tolist()]
    dropped = int(len(df) - sum(mask))
    work = df.loc[valid].copy(deep=True)
    if len(work) == 0:
        raise EngineError("INVALID_ARGUMENT", "剔除缺失或非有限观测后没有剩余样本。", field="df")
    return work, mask, dropped


def _build_aliases(cols: Sequence[str]) -> tuple[dict[str, str], dict[str, str]]:
    ordered = list(dict.fromkeys(cols))
    aliases = {col: f"ksv{i}" for i, col in enumerate(ordered)}
    inverse = {alias: col for col, alias in aliases.items()}
    return aliases, inverse


def _restore_term(name: str, inverse: dict[str, str]) -> str:
    if name in inverse:
        return inverse[name]
    pattern = re.compile(r"\bksv[0-9]+\b")
    return pattern.sub(lambda m: inverse.get(m.group(0), m.group(0)), name)


def _check_design_full_rank(x_mat: np.ndarray, *, label: str = "设计矩阵") -> None:
    import numpy as np

    if x_mat.shape[0] <= x_mat.shape[1]:
        raise EngineError(
            "INVALID_ARGUMENT",
            f"{label}观测数({x_mat.shape[0]})必须严格大于参数个数({x_mat.shape[1]})。",
            field="x",
        )
    if int(np.linalg.matrix_rank(x_mat)) < x_mat.shape[1]:
        raise EngineError("INVALID_ARGUMENT", f"{label}存在完全多重共线性（矩阵秩亏）。", field="x")


def _non_singleton_indices(frame: Any, fe_cols: Sequence[str]) -> Any:
    import numpy as np
    import pandas as pd

    sub = np.arange(len(frame), dtype=np.int64)
    if not fe_cols:
        return sub
    fe_codes = [pd.factorize(frame[c], sort=False)[0] for c in fe_cols]
    while sub.size > 0:
        drop = np.zeros(sub.size, dtype=bool)
        for fc in fe_codes:
            drop |= np.bincount(fc[sub])[fc[sub]] <= 1
        if not bool(drop.any()):
            break
        sub = sub[~drop]
    return sub


def _check_min_clusters(frame: Any, cl_cols: Sequence[str], fe_cols: Sequence[str] = (), *, drop_singletons: bool = True, use_value_error: bool = False) -> None:
    if not cl_cols:
        return
    sub = _non_singleton_indices(frame, fe_cols) if (drop_singletons and fe_cols) else None
    for c in cl_cols:
        n_g = 0 if (sub is not None and sub.size == 0) else int((frame[c] if sub is None else frame[c].iloc[sub]).nunique(dropna=True))
        if n_g < 2:
            msg = f"聚类变量 {c} 有效簇数不足（G={n_g} < 2），无法计算聚类标准误。"
            raise ValueError(msg) if use_value_error else EngineError("INVALID_ARGUMENT", msg, field="cluster")


def _is_rank_or_collinearity_value_error(exc: ValueError) -> bool:
    msg = str(exc).lower()
    return any(tok in msg for tok in ("full column rank", "absorbed", "collinear", "singular", "rank"))


def _sync_dropped_collinear_metadata(res: EconometricResult, all_dropped: list[str]) -> None:
    res.diagnostics["dropped_collinear"] = all_dropped
    if not all_dropped:
        return
    msg = f"共线性剔除变量：{', '.join(all_dropped)}"
    for idx, w in enumerate(res.warnings):
        if w.startswith("共线性剔除变量："):
            res.warnings[idx] = msg
            return
    res.warnings.append(msg)


def _psd_truncate_vcov(vcov_mat: Any) -> tuple[Any, bool, float]:
    """Cameron-Gelbach-Miller (2011) 特征值半正定截断：仅当存在负特征值时将负特征值截为 0。"""
    import numpy as np

    mat = np.asarray(vcov_mat, dtype=np.float64)
    if mat.ndim != 2 or mat.shape[0] != mat.shape[1] or mat.shape[0] == 0 or not bool(np.all(np.isfinite(mat))):
        return mat, False, 0.0
    sym = 0.5 * (mat + mat.T)
    eigvals, eigvecs = np.linalg.eigh(sym)
    min_eig = float(eigvals[0])
    if min_eig >= 0.0:
        return mat, False, min_eig
    psd = (eigvecs * np.maximum(eigvals, 0.0)[None, :]) @ eigvecs.T
    return 0.5 * (psd + psd.T), True, min_eig


def _inference_from_vcov(
    estimates: Any, vcov_mat: Any, df_t: float | None, alpha: float = 0.05
) -> tuple[list[float], list[float], list[float], list[float], list[float]]:
    import numpy as np
    from scipy import stats

    est = np.asarray(estimates, dtype=np.float64).ravel()
    se = np.sqrt(np.maximum(np.diagonal(np.asarray(vcov_mat, dtype=np.float64)), 0.0))
    t_arr = np.where(se > 0.0, est / se, np.nan)
    use_t = df_t is not None and math.isfinite(float(df_t)) and float(df_t) > 0.0
    if use_t:
        p_arr = np.where(np.isfinite(t_arr), 2.0 * stats.t.sf(np.abs(t_arr), float(df_t)), np.nan)
        crit = float(stats.t.ppf(1.0 - alpha / 2.0, float(df_t)))
    else:
        p_arr = np.where(np.isfinite(t_arr), 2.0 * stats.norm.sf(np.abs(t_arr)), np.nan)
        crit = float(stats.norm.ppf(1.0 - alpha / 2.0))
    return (
        [float(v) for v in se],
        [float(v) for v in t_arr],
        [float(v) for v in p_arr],
        [float(v) for v in (est - crit * se)],
        [float(v) for v in (est + crit * se)],
    )


def _apply_twoway_psd(
    est_l: list[float],
    se_l: list[float],
    t_l: list[float],
    p_l: list[float],
    lo_l: list[float],
    hi_l: list[float],
    vcov_mat: Any,
    df_t: float | None,
    diag: dict[str, Any],
    warns: list[str],
) -> tuple[Any, list[float], list[float], list[float], list[float], list[float]]:
    psd_v, psd_adj, min_eig = _psd_truncate_vcov(vcov_mat)
    if not psd_adj:
        return vcov_mat, se_l, t_l, p_l, lo_l, hi_l
    se_l, t_l, p_l, lo_l, hi_l = _inference_from_vcov(est_l, psd_v, df_t)
    diag["vcov_psd_adjusted"] = True
    diag["vcov_min_eigenvalue_raw"] = min_eig
    warns.append(f"二维聚类 CGM 协方差矩阵非半正定（min_eig={min_eig:.3e}），已执行特征值 PSD 截断。")
    return psd_v, se_l, t_l, p_l, lo_l, hi_l


def _maybe_cross_check(res: EconometricResult, df: pd.DataFrame, cross_check: bool, fn_name: str) -> EconometricResult:
    if cross_check:
        report = dual_verify(res, data=df)
        if not report["verified"] or not report["sanity"]["passed"]:
            raise EngineError("METHOD_EXECUTION_FAILED", f"{fn_name} 双重核验未通过。", field="model", details=report)
    return res


def _build_linearmodels_result(
    lm_fit: Any,
    *,
    method: str,
    estimand: str,
    dependent: str,
    sample_mask: list[bool],
    fixed_effects: list[str],
    cluster_cols: list[str],
    cluster_counts: dict[str, int],
    diagnostics: dict[str, Any],
    vcov_override: Any = None,
    vcov_type_override: str | None = None,
    include_r2_within: bool = False,
) -> EconometricResult:
    import numpy as np

    ci = lm_fit.conf_int()
    terms = [str(n) for n in lm_fit.params.index]
    est_l = [float(v) for v in lm_fit.params.values]
    se_l = [float(v) for v in lm_fit.std_errors.values]
    t_l = [float(v) for v in lm_fit.tstats.values]
    p_l = [float(v) for v in lm_fit.pvalues.values]
    lo_l = [float(v) for v in ci.iloc[:, 0]]
    hi_l = [float(v) for v in ci.iloc[:, 1]]
    vcov_mat = np.asarray(lm_fit.cov.values if vcov_override is None else vcov_override, dtype=float)
    warns: list[str] = []
    if vcov_override is not None:
        if len(cluster_cols) >= 2:
            vcov_mat, _, _, _, _, _ = _apply_twoway_psd(est_l, se_l, t_l, p_l, lo_l, hi_l, vcov_mat, float(lm_fit.df_resid), diagnostics, warns)
        se_l, t_l, p_l, lo_l, hi_l = _inference_from_vcov(est_l, vcov_mat, float(lm_fit.df_resid))
    elif len(cluster_cols) >= 2:
        vcov_mat, se_l, t_l, p_l, lo_l, hi_l = _apply_twoway_psd(est_l, se_l, t_l, p_l, lo_l, hi_l, vcov_mat, float(lm_fit.df_resid), diagnostics, warns)
    raw_r2w = float(getattr(lm_fit, "rsquared_within", float("nan"))) if include_r2_within else float("nan")
    return EconometricResult(
        method=method, estimand=estimand, library="linearmodels", library_version=_pkg_version("linearmodels"),
        model_class=type(lm_fit).__name__, dependent=dependent, terms=terms,
        estimates=est_l, std_errors=se_l, t_stats=t_l, p_values=p_l, ci_low=lo_l, ci_high=hi_l,
        nobs=int(lm_fit.nobs), sample_mask=sample_mask, converged=True, fixed_effects=list(fixed_effects),
        clusters={"variables": list(cluster_cols), "counts": dict(cluster_counts), "note": None} if cluster_cols else {"variables": [], "counts": {}, "note": "非聚类标准误"},
        vcov_matrix=vcov_mat.tolist(), vcov_type=vcov_type_override or str(lm_fit._cov_type),
        df={"resid": float(lm_fit.df_resid), "model": float(lm_fit.df_model)},
        r2=float(lm_fit.rsquared), r2_within=raw_r2w if math.isfinite(raw_r2w) else None,
        diagnostics=diagnostics, warnings=warns, model=lm_fit,
    )


def _build_re_time_dummies(time_series: Any, existing_cols: Sequence[str], *, time_col: str, drop_first: bool) -> Any:
    import numpy as np
    import pandas as pd

    t_dum = pd.get_dummies(time_series, prefix=time_col, prefix_sep="::", drop_first=drop_first, dtype=np.float64)
    if t_dum.shape[1] == 0:
        return t_dum
    existing = set(existing_cols)
    rename_map: dict[str, str] = {}
    for col in t_dum.columns:
        cand = str(col)
        while cand in existing:
            cand += "_"
        existing.add(cand)
        if cand != col:
            rename_map[col] = cand
    return t_dum.rename(columns=rename_map) if rename_map else t_dum


def _extract_pyfixest_result(
    model: Any,
    *,
    method: str,
    estimand: str,
    dependent: str,
    inverse: dict[str, str],
    sample_mask: list[bool],
    fixed_effects: list[str],
    cluster_cols: list[str],
    dropped_missing_rows: int,
    warnings_list: list[str] | None = None,
    diagnostics: dict[str, Any] | None = None,
    extra: dict[str, Any] | None = None,
) -> EconometricResult:
    import numpy as np

    collin = model.collinearity
    vcov_obj = model.variance_covariance
    vcov_spec = vcov_obj.spec
    coeftable = model.coeftable
    fitstat = model.fitstat
    sample_info = model.sample_info
    ci = model.confint()

    raw_terms = [str(n) for n in collin.coefnames]
    terms = [_restore_term(t, inverse) for t in raw_terms]
    dropped_collinear = [_restore_term(str(t), inverse) for t in collin.dropped_coef_names]

    n_rows = int(sample_info.n_rows)
    fit_df = getattr(model, "_data", None)
    cluster_counts: dict[str, int | None] = {}
    if cluster_cols:
        for col in cluster_cols:
            alias = next((k for k, v in inverse.items() if v == col), col)
            if fit_df is not None and alias in fit_df.columns and len(fit_df) == n_rows:
                cluster_counts[col] = int(fit_df[alias].nunique(dropna=True))
            else:
                cluster_counts[col] = None
        clusters_dict = {
            "variables": list(cluster_cols),
            "counts": cluster_counts,
            "note": None if all(v is not None for v in cluster_counts.values()) else "部分聚类分组计数未知。",
        }
    else:
        clusters_dict = {"variables": [], "counts": {}, "note": "非聚类标准误"}

    diag = dict(diagnostics or {})
    diag.setdefault("dropped_missing_rows", dropped_missing_rows)
    diag.setdefault("dropped_collinear", dropped_collinear)
    diag.setdefault("dropped_singletons", int(getattr(sample_info.dropped_by_stage, "singleton", 0)))

    warn_out = list(warnings_list or [])
    if dropped_collinear:
        warn_out.append(f"共线性剔除变量：{', '.join(dropped_collinear)}")
    if cluster_cols:
        small_g = [f"{c}={v}" for c, v in cluster_counts.items() if v is not None and v < 30]
        if small_g:
            warn_out.append(f"聚类簇数 G < 30（{', '.join(small_g)}），大样本聚类渐近推断可能偏小。")

    raw_vcov = np.asarray(vcov_obj.vcov, dtype=float)
    est_list = [float(v) for v in np.asarray(coeftable.estimate, dtype=float).ravel()]
    se_list = [float(v) for v in np.asarray(coeftable.se, dtype=float).ravel()]
    t_list = [float(v) for v in np.asarray(coeftable.tstat, dtype=float).ravel()]
    p_list = [float(v) for v in np.asarray(coeftable.pvalue, dtype=float).ravel()]
    lo_list = [float(v) for v in np.asarray(ci.iloc[:, 0], dtype=float).ravel()]
    hi_list = [float(v) for v in np.asarray(ci.iloc[:, 1], dtype=float).ravel()]
    if len(cluster_cols) >= 2:
        raw_vcov, se_list, t_list, p_list, lo_list, hi_list = _apply_twoway_psd(
            est_list, se_list, t_list, p_list, lo_list, hi_list, raw_vcov, float(vcov_obj.df_t), diag, warn_out
        )

    return EconometricResult(
        method=method,
        estimand=estimand,
        library="pyfixest",
        library_version=_pkg_version("pyfixest"),
        model_class=type(model).__name__,
        dependent=dependent,
        terms=terms,
        estimates=est_list,
        std_errors=se_list,
        t_stats=t_list,
        p_values=p_list,
        ci_low=lo_list,
        ci_high=hi_list,
        nobs=int(sample_info.n_obs),
        sample_mask=sample_mask,
        converged=True,
        fixed_effects=list(fixed_effects),
        clusters=clusters_dict,
        vcov_matrix=raw_vcov.tolist(),
        vcov_type=str(vcov_spec.vcov_type_detail or vcov_spec.vcov_type),
        df={"t_dist": float(vcov_obj.df_t), "k": int(vcov_obj.df_k)},
        r2=float(fitstat.r2) if math.isfinite(float(fitstat.r2)) else None,
        r2_within=float(fitstat.r2_within) if math.isfinite(float(fitstat.r2_within)) else None,
        diagnostics=diag,
        warnings=warn_out,
        model=model,
        extra=dict(extra or {}),
    )


def _extract_statsmodels_result(
    fit: Any,
    *,
    method: str,
    estimand: str,
    dependent: str,
    terms: list[str],
    sample_mask: list[bool],
    cluster_cols: list[str],
    cluster_counts: dict[str, int],
    vcov_type: str,
    dropped_missing_rows: int,
    diagnostics: dict[str, Any] | None = None,
    warnings_list: list[str] | None = None,
    extra: dict[str, Any] | None = None,
    converged: bool = True,
) -> EconometricResult:
    import numpy as np

    raw_params = np.asarray(fit.params, dtype=float)
    if raw_params.ndim == 2:
        params = raw_params.T.ravel()
        bse = np.asarray(fit.bse, dtype=float).T.ravel()
        tvals = np.asarray(fit.tvalues, dtype=float).T.ravel()
        pvals = np.asarray(fit.pvalues, dtype=float).T.ravel()
    else:
        params = raw_params.ravel()
        bse = np.asarray(fit.bse, dtype=float).ravel()
        tvals = np.asarray(fit.tvalues, dtype=float).ravel()
        pvals = np.asarray(fit.pvalues, dtype=float).ravel()
    ci = np.asarray(fit.conf_int(), dtype=float)
    if ci.ndim == 3:
        ci = ci.reshape(-1, 2)
    cov_mat = np.asarray(fit.cov_params(), dtype=float)
    clusters_dict = (
        {"variables": list(cluster_cols), "counts": dict(cluster_counts), "note": None}
        if cluster_cols
        else {"variables": [], "counts": {}, "note": "非聚类标准误"}
    )
    diag = dict(diagnostics or {})
    diag.setdefault("dropped_missing_rows", dropped_missing_rows)
    r2_raw = getattr(fit, "rsquared", None)
    r2_val = float(r2_raw) if r2_raw is not None and math.isfinite(float(r2_raw)) else None
    df_resid = getattr(fit, "df_resid", None)
    df_model = getattr(fit, "df_model", None)
    return EconometricResult(
        method=method,
        estimand=estimand,
        library="statsmodels",
        library_version=_pkg_version("statsmodels"),
        model_class=type(fit.model).__name__,
        dependent=dependent,
        terms=list(terms),
        estimates=[float(v) for v in params],
        std_errors=[float(v) for v in bse],
        t_stats=[float(v) for v in tvals],
        p_values=[float(v) for v in pvals],
        ci_low=[float(v) for v in ci[:, 0]],
        ci_high=[float(v) for v in ci[:, 1]],
        nobs=int(fit.nobs),
        sample_mask=sample_mask,
        converged=converged,
        fixed_effects=[],
        clusters=clusters_dict,
        vcov_matrix=cov_mat.tolist(),
        vcov_type=vcov_type,
        df={
            "resid": float(df_resid) if df_resid is not None else None,
            "model": float(df_model) if df_model is not None else None,
        },
        r2=r2_val,
        r2_within=None,
        diagnostics=diag,
        warnings=list(warnings_list or []),
        model=fit,
        extra=dict(extra or {}),
    )


def fit_ols(
    df: pd.DataFrame,
    y: str,
    x: str | Sequence[str],
    *,
    controls: Sequence[str] | None = None,
    weights: str | None = None,
    vcov: Literal["iid", "nonrobust", "HC1", "HC2", "HC3", "CRV1"] = "HC1",
    cluster: str | Sequence[str] | None = None,
    intercept: bool = True,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """线性回归 OLS/WLS（支持 iid/HC1/HC2/HC3 与一维/二维聚类标准误）。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _normalize_cols(df, [y], field="y")
    x_cols = _normalize_cols(df, x, field="x")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    w_cols = _norm_opt_cols(df, weights, field="weights")
    cl_cols = _norm_opt_cols(df, cluster, field="cluster")
    if type(intercept) is not bool:
        raise EngineError("INVALID_ARGUMENT", "intercept 必须是布尔值。", field="intercept")
    if vcov not in ("iid", "nonrobust", "HC1", "HC2", "HC3", "CRV1"):
        raise EngineError("INVALID_ARGUMENT", f"不支持的 vcov 口径：{vcov}", field="vcov")
    if len(cl_cols) > 2:
        raise EngineError("INVALID_ARGUMENT", "cluster 最多支持 2 个聚类维度。", field="cluster")
    if vcov == "CRV1" and not cl_cols:
        raise EngineError("INVALID_ARGUMENT", "vcov='CRV1' 时必须传入 cluster。", field="cluster")
    if vcov != "CRV1" and cl_cols:
        raise EngineError("INVALID_ARGUMENT", f"传入 cluster 时请设置 vcov='CRV1'（当前={vcov}）。", field="vcov")

    _check_disjoint([("y", [y]), ("x", x_cols), ("controls", ctrl_cols), ("weights", w_cols)])
    regressors = [*x_cols, *ctrl_cols]
    numeric_cols = [y, *regressors, *w_cols]
    _require_numeric_finite(df, numeric_cols)
    _validate_categorical_fe_cluster_cols(df, cl_cols, field_map={c: "cluster" for c in cl_cols})

    all_cols = list(dict.fromkeys([*numeric_cols, *cl_cols]))
    work, mask, dropped_missing = _complete_case(df, all_cols)

    if w_cols:
        w_vals = work[w_cols[0]].to_numpy(dtype=np.float64)
        if not bool((w_vals > 0.0).all()):
            raise EngineError("INVALID_ARGUMENT", "weights 必须严格大于 0。", field="weights")
    else:
        w_vals = None

    x_raw = work[regressors].to_numpy(dtype=np.float64)
    x_mat = np.column_stack([np.ones(len(work), dtype=np.float64), x_raw]) if intercept else x_raw
    _check_design_full_rank(x_mat, label="OLS 设计矩阵")

    if len(cl_cols) == 2:
        import pyfixest as pf

        aliases, inverse = _build_aliases(all_cols)
        pwork = work[all_cols].reset_index(drop=True).rename(columns=aliases)
        _coerce_categorical_fe_cluster_dtypes(pwork, [aliases[c] for c in cl_cols])
        fml = aliases[y] + " ~ " + " + ".join(aliases[c] for c in regressors)
        vcov_arg = {"CRV1": " + ".join(aliases[c] for c in cl_cols)}
        mod = pf.feols(
            fml,
            pwork,
            vcov=vcov_arg,
            weights=aliases[w_cols[0]] if w_cols else None,
            drop_intercept=not intercept,
            copy_data=True,
            store_data=True,
            lean=False,
        )
        res = _extract_pyfixest_result(
            mod,
            method="ols",
            estimand="Coefficient",
            dependent=y,
            inverse=inverse,
            sample_mask=mask,
            fixed_effects=[],
            cluster_cols=cl_cols,
            dropped_missing_rows=dropped_missing,
        )
    else:
        import statsmodels.api as sm

        design_df = work[regressors].astype(np.float64)
        if intercept:
            design_df = sm.add_constant(design_df, has_constant="add")
        y_s = work[y].astype(np.float64)
        sm_mod = sm.WLS(y_s, design_df, weights=w_vals) if w_vals is not None else sm.OLS(y_s, design_df)
        if vcov in ("iid", "nonrobust"):
            fit = sm_mod.fit(cov_type="nonrobust", use_t=True)
            cov_label = "iid"
            cl_counts: dict[str, int] = {}
        elif vcov == "CRV1":
            grp = pd.factorize(work[cl_cols[0]], sort=False)[0]
            n_g = int(grp.max()) + 1
            if n_g < 2:
                raise EngineError("INVALID_ARGUMENT", "聚类标准误至少需要 2 个簇。", field="cluster")
            fit = sm_mod.fit(cov_type="cluster", cov_kwds={"groups": grp}, use_t=True)
            cov_label = "CRV1"
            cl_counts = {cl_cols[0]: n_g}
        else:
            fit = sm_mod.fit(cov_type=vcov, use_t=True)
            cov_label = vcov
            cl_counts = {}
        terms = (["const"] if intercept else []) + regressors
        warn_list = []
        if cl_counts and cl_counts[cl_cols[0]] < 30:
            warn_list.append(f"聚类簇数 G < 30（{cl_cols[0]}={cl_counts[cl_cols[0]]}），大样本聚类渐近推断可能偏小。")
        res = _extract_statsmodels_result(
            fit,
            method="ols",
            estimand="Coefficient",
            dependent=y,
            terms=terms,
            sample_mask=mask,
            cluster_cols=cl_cols,
            cluster_counts=cl_counts,
            vcov_type=cov_label,
            dropped_missing_rows=dropped_missing,
            warnings_list=warn_list,
        )

    res._verify_context = {"y": y, "regressors": regressors, "intercept": intercept, "weights": w_cols[0] if w_cols else None, "vcov": "iid" if vcov == "nonrobust" else vcov, "fe": [], "cluster": cl_cols, "used_mask": mask}
    return _maybe_cross_check(res, df, cross_check, "fit_ols")


def fit_fe(
    df: pd.DataFrame,
    y: str,
    x: str | Sequence[str],
    *,
    controls: Sequence[str] | None = None,
    fe: str | Sequence[str],
    cluster: str | Sequence[str] | None = None,
    vcov: Literal["iid", "hetero", "HC1", "CRV1"] = "CRV1",
    weights: str | None = None,
    fixef_rm: Literal["singleton", "none"] = "singleton",
    collin_tol: float = 1e-6,
    backend: Literal["pyfixest", "linearmodels"] = "pyfixest",
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """高维固定效应（PyFixest 多维吸收 / Linearmodels PanelOLS）。"""
    import numpy as np

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _normalize_cols(df, [y], field="y")
    x_cols = _normalize_cols(df, x, field="x")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    fe_cols = _normalize_cols(df, fe, field="fe")
    cl_cols = _norm_opt_cols(df, cluster, field="cluster")
    w_cols = _norm_opt_cols(df, weights, field="weights")
    if vcov not in ("iid", "hetero", "HC1", "CRV1"):
        raise EngineError("INVALID_ARGUMENT", f"不支持的 vcov：{vcov}", field="vcov")
    if vcov == "CRV1" and not cl_cols:
        raise EngineError("INVALID_ARGUMENT", "vcov='CRV1' 时必须传入 cluster。", field="cluster")
    if vcov != "CRV1" and cl_cols:
        raise EngineError("INVALID_ARGUMENT", "非 CRV1 口径不允许传入 cluster。", field="vcov")
    if len(cl_cols) > 2:
        raise EngineError("INVALID_ARGUMENT", "cluster 最多支持 2 个维度。", field="cluster")
    if fixef_rm not in ("singleton", "none"):
        raise EngineError("INVALID_ARGUMENT", "fixef_rm 必须是 'singleton' 或 'none'。", field="fixef_rm")
    if backend not in ("pyfixest", "linearmodels"):
        raise EngineError("INVALID_ARGUMENT", "backend 必须是 'pyfixest' 或 'linearmodels'。", field="backend")
    if backend == "linearmodels" and len(fe_cols) > 2:
        raise EngineError("INVALID_ARGUMENT", "linearmodels 后端最多支持 2 维固定效应，请改用 backend='pyfixest'。", field="fe")

    _check_disjoint([("y", [y]), ("x", x_cols), ("controls", ctrl_cols), ("fe", fe_cols), ("weights", w_cols)])
    regressors = [*x_cols, *ctrl_cols]
    _require_numeric_finite(df, [y, *regressors, *w_cols])
    _validate_categorical_fe_cluster_cols(
        df,
        [*fe_cols, *cl_cols],
        field_map={**{c: "cluster" for c in cl_cols}, **{c: "fe" for c in fe_cols}},
    )

    all_cols = list(dict.fromkeys([y, *regressors, *fe_cols, *cl_cols, *w_cols]))
    work, mask, dropped_missing = _complete_case(df, all_cols)
    if w_cols and not bool((work[w_cols[0]].to_numpy(dtype=np.float64) > 0.0).all()):
        raise EngineError("INVALID_ARGUMENT", "weights 必须严格大于 0。", field="weights")
    for fcol in fe_cols:
        if work[fcol].nunique() < 2:
            raise EngineError("INVALID_ARGUMENT", f"固定效应列 {fcol} 至少需要 2 个不同取值。", field="fe")
    _check_min_clusters(work, cl_cols, fe_cols, drop_singletons=(fixef_rm == "singleton"))

    if backend == "pyfixest":
        import pyfixest as pf

        w_name = w_cols[0] if w_cols else None
        fe_absorbed, fe_kept_cols = _detect_fe_absorbed_cols(work, regressors, fe_cols, w_col=w_name)
        if not fe_kept_cols:
            raise EngineError(
                "DATA_COLLINEARITY",
                "固定效应模型中所有自变量均被固定效应完全吸收（无有效组内变异）。",
                field="x",
            )

        aliases, inverse = _build_aliases(all_cols)
        pwork = work[all_cols].copy(deep=True)
        pwork["_ks_orig_pos"] = np.flatnonzero(mask)
        pwork = pwork.reset_index(drop=True).rename(columns=aliases)
        _coerce_categorical_fe_cluster_dtypes(pwork, [aliases[c] for c in (*fe_cols, *cl_cols)])
        fml = f"{aliases[y]} ~ {' + '.join(aliases[c] for c in fe_kept_cols)} | {' + '.join(aliases[c] for c in fe_cols)}"
        vcov_arg: Any = {"CRV1": " + ".join(aliases[c] for c in cl_cols)} if cl_cols else vcov
        try:
            mod = pf.feols(
                fml,
                pwork,
                vcov=vcov_arg,
                weights=aliases[w_cols[0]] if w_cols else None,
                fixef_rm=fixef_rm,
                collin_tol=collin_tol,
                copy_data=True,
                store_data=True,
                lean=False,
            )
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError(
                    "DATA_COLLINEARITY",
                    f"固定效应模型存在完全共线性或变量被固定效应完全吸收：{exc}",
                    field="x",
                ) from exc
            raise
        used_positions = mod._data["_ks_orig_pos"].tolist()
        eff_mask = _sample_mask_from_positions(len(df), used_positions)
        res = _extract_pyfixest_result(
            mod,
            method="fe",
            estimand="Coefficient",
            dependent=y,
            inverse=inverse,
            sample_mask=eff_mask,
            fixed_effects=fe_cols,
            cluster_cols=cl_cols,
            dropped_missing_rows=dropped_missing,
        )
        if not res.terms:
            raise EngineError(
                "DATA_COLLINEARITY",
                "固定效应模型中所有自变量均被固定效应完全吸收或完全共线。",
                field="x",
            )
        if fe_absorbed:
            _sync_dropped_collinear_metadata(res, [r for r in regressors if r not in res.terms])
        else:
            res.diagnostics["dropped_collinear"] = [r for r in regressors if r not in res.terms]
    else:
        import pandas as pd
        from linearmodels.panel import PanelOLS

        pwork = work.copy(deep=True)
        fe0_idx_col = _fresh_internal_col(pwork, "_ks_fe0_idx")
        orig_pos_col = _fresh_internal_col(pwork, "_ks_orig_pos")
        pwork[fe0_idx_col] = pd.factorize(pwork[fe_cols[0]], sort=False)[0].astype(np.int64)
        pwork[orig_pos_col] = np.flatnonzero(mask)
        if len(fe_cols) == 1:
            sub_idx_col = _fresh_internal_col(pwork, "_ks_sub_idx")
            pwork[sub_idx_col] = np.arange(len(pwork), dtype=np.int64)
            indexed = pwork.set_index([fe0_idx_col, sub_idx_col], drop=False)
            ent_eff, time_eff = True, False
        else:
            if bool(work.duplicated(subset=fe_cols).any()):
                raise EngineError("DATA_PANEL_KEY_NOT_UNIQUE", f"双固定效应键 {fe_cols} 存在重复组合，请改用 backend='pyfixest'。", field="fe")
            fe1_idx_col = _fresh_internal_col(pwork, "_ks_fe1_idx")
            pwork[fe1_idx_col] = pd.factorize(pwork[fe_cols[1]], sort=False)[0].astype(np.int64)
            indexed = pwork.set_index([fe0_idx_col, fe1_idx_col], drop=False)
            ent_eff, time_eff = True, True
        w_name = w_cols[0] if w_cols else None
        _, fe_kept_cols = _detect_fe_absorbed_cols(indexed, regressors, fe_cols, w_col=w_name)
        if not fe_kept_cols:
            raise EngineError(
                "DATA_COLLINEARITY",
                "固定效应模型中所有自变量均被固定效应完全吸收（无有效组内变异）。",
                field="x",
            )
        try:
            lm_mod = PanelOLS(
                indexed[y].astype(np.float64),
                indexed[fe_kept_cols].astype(np.float64),
                weights=None if not w_cols else indexed[w_cols[0]].astype(np.float64),
                entity_effects=ent_eff,
                time_effects=time_eff,
                singletons=(fixef_rm == "none"),
                drop_absorbed=True,
                check_rank=True,
            )
            if vcov == "CRV1":
                cl_df = pd.DataFrame({c: pd.factorize(indexed[c], sort=False)[0].astype(np.int64) for c in cl_cols}, index=indexed.index)
                lm_fit = lm_mod.fit(cov_type="clustered", clusters=cl_df if len(cl_cols) == 2 else cl_df[cl_cols[0]])
            elif vcov in ("hetero", "HC1"):
                lm_fit = lm_mod.fit(cov_type="robust")
            else:
                lm_fit = lm_mod.fit(cov_type="unadjusted")
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError("DATA_COLLINEARITY", f"固定效应模型存在完全共线性或设计矩阵秩亏：{exc}", field="x") from exc
            raise
        if len(lm_fit.params) == 0:
            raise EngineError("DATA_COLLINEARITY", "固定效应模型中所有自变量均被固定效应完全吸收。", field="x")
        kept_frame = indexed.loc[lm_fit.model.dependent.index]
        eff_mask = _sample_mask_from_positions(len(df), [int(v) for v in kept_frame[orig_pos_col].tolist()])
        terms = [str(n) for n in lm_fit.params.index]
        cl_counts = {c: int(kept_frame[c].nunique()) for c in cl_cols}
        lm_diag: dict[str, Any] = {"dropped_missing_rows": dropped_missing, "dropped_collinear": [r for r in regressors if r not in terms], "dropped_singletons": int(len(indexed) - int(lm_fit.nobs))}
        res = _build_linearmodels_result(
            lm_fit, method="fe", estimand="Coefficient", dependent=y, sample_mask=eff_mask,
            fixed_effects=fe_cols, cluster_cols=cl_cols, cluster_counts=cl_counts, diagnostics=lm_diag, include_r2_within=True,
        )

    res._verify_context = {"y": y, "regressors": regressors, "intercept": False, "weights": w_cols[0] if w_cols else None, "vcov": vcov, "fe": fe_cols, "cluster": cl_cols, "used_mask": eff_mask, "backend": backend}
    return _maybe_cross_check(res, df, cross_check, "fit_fe")


def fit_iv_2sls(
    df: pd.DataFrame,
    y: str,
    endog: str | Sequence[str],
    instruments: str | Sequence[str],
    *,
    controls: Sequence[str] | None = None,
    fe: str | Sequence[str] | None = None,
    cluster: str | Sequence[str] | None = None,
    vcov: Literal["robust", "unadjusted", "clustered"] = "robust",
    include_ar_f: bool = False,
    alpha: float = 0.05,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """两阶段最小二乘 2SLS（支持无 FE / 高维 FE / 聚类 / 同方差精确 AR-F 诊断）。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _normalize_cols(df, [y], field="y")
    endog_cols = _normalize_cols(df, endog, field="endog")
    instr_cols = _normalize_cols(df, instruments, field="instruments")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    fe_cols = _norm_opt_cols(df, fe, field="fe")
    cl_cols = _norm_opt_cols(df, cluster, field="cluster")
    if len(instr_cols) < len(endog_cols):
        raise EngineError("INVALID_ARGUMENT", f"工具变量个数({len(instr_cols)})不能少于内生变量个数({len(endog_cols)})。", field="instruments")
    if vcov not in ("robust", "unadjusted", "clustered"):
        raise EngineError("INVALID_ARGUMENT", "vcov 必须是 'robust'、'unadjusted' 或 'clustered'。", field="vcov")
    if vcov == "clustered" and not cl_cols:
        raise EngineError("INVALID_ARGUMENT", "vcov='clustered' 时必须提供 cluster。", field="cluster")
    if vcov != "clustered" and cl_cols:
        raise EngineError("INVALID_ARGUMENT", "传入 cluster 时请设置 vcov='clustered'。", field="vcov")
    if len(cl_cols) > 2:
        raise EngineError("INVALID_ARGUMENT", "cluster 最多支持 2 个维度。", field="cluster")
    if fe_cols and len(endog_cols) > 1:
        raise EngineError("INVALID_ARGUMENT", "含固定效应的 2SLS 当前仅支持单个内生变量。", field="endog")

    _check_disjoint([("y", [y]), ("endog", endog_cols), ("instruments", instr_cols), ("controls", ctrl_cols), ("fe", fe_cols)])
    numeric_cols = [y, *endog_cols, *instr_cols, *ctrl_cols]
    _require_numeric_finite(df, numeric_cols)
    _validate_categorical_fe_cluster_cols(
        df,
        [*fe_cols, *cl_cols],
        field_map={**{c: "cluster" for c in cl_cols}, **{c: "fe" for c in fe_cols}},
    )
    all_cols = list(dict.fromkeys([*numeric_cols, *fe_cols, *cl_cols]))
    work, mask, dropped_missing = _complete_case(df, all_cols)

    exog_design = np.column_stack([np.ones(len(work)), work[ctrl_cols].to_numpy(dtype=np.float64)]) if ctrl_cols else np.ones((len(work), 1))
    _check_design_full_rank(exog_design, label="控制变量矩阵")
    z_design = np.column_stack([exog_design, work[instr_cols].to_numpy(dtype=np.float64)])
    _check_design_full_rank(z_design, label="工具变量矩阵")

    diag: dict[str, Any] = {"dropped_missing_rows": dropped_missing}
    if vcov == "clustered":
        _check_min_clusters(work, cl_cols, fe_cols, drop_singletons=bool(fe_cols), use_value_error=True)
    if not fe_cols:
        import statsmodels.api as sm
        from linearmodels.iv import IV2SLS

        exog_df = sm.add_constant(work[ctrl_cols].astype(np.float64), has_constant="add") if ctrl_cols else pd.DataFrame({"const": np.ones(len(work))}, index=work.index)
        iv_mod = IV2SLS(work[y].astype(np.float64), exog_df, work[endog_cols].astype(np.float64), work[instr_cols].astype(np.float64))
        if vcov == "clustered":
            cl_arg = work[cl_cols[0]] if len(cl_cols) == 1 else work[cl_cols]
            fit = iv_mod.fit(cov_type="clustered", clusters=cl_arg, debiased=True)
            cl_counts = {c: int(work[c].nunique()) for c in cl_cols}
        else:
            fit = iv_mod.fit(cov_type=vcov, debiased=True)
            cl_counts = {}
        fs_diag = fit.first_stage.diagnostics
        first_stage = {}
        for col in endog_cols:
            if col in fs_diag.index:
                row = fs_diag.loc[col]
                first_stage[col] = {"f_stat": float(row["f.stat"]), "f_pval": float(row["f.pval"]), "partial_rsquared": float(row["partial.rsquared"]), "f_dist": row["f.dist"]}
        diag["first_stage"] = first_stage
        diag["overidentification"] = (
            {"applicable": False, "reason": "恰好识别（工具数等于内生变量数）"}
            if len(instr_cols) == len(endog_cols)
            else {"statistic": float(fit.wooldridge_overid.stat), "p_value": float(fit.wooldridge_overid.pval)}
        )
        diag["endogeneity"] = {"statistic": float(fit.wooldridge_regression.stat), "p_value": float(fit.wooldridge_regression.pval)}
        res = _build_linearmodels_result(
            fit, method="iv_2sls", estimand="LATE", dependent=y, sample_mask=mask,
            fixed_effects=[], cluster_cols=cl_cols, cluster_counts=cl_counts, diagnostics=diag, include_r2_within=False,
        )
    else:
        import pyfixest as pf

        abs_iv, _ = _detect_fe_absorbed_cols(work, [*endog_cols, *instr_cols, *ctrl_cols], fe_cols)
        abs_endog = [c for c in endog_cols if c in abs_iv]
        if abs_endog:
            raise EngineError("DATA_COLLINEARITY", f"内生变量 {', '.join(abs_endog)} 被固定效应完全吸收。", field="endog")
        abs_instr = [c for c in instr_cols if c in abs_iv]
        if abs_instr:
            raise EngineError("DATA_COLLINEARITY", f"工具变量 {', '.join(abs_instr)} 被固定效应完全吸收。", field="instruments")
        abs_ctrl = [c for c in ctrl_cols if c in abs_iv]
        if abs_ctrl:
            raise EngineError("DATA_COLLINEARITY", f"控制变量 {', '.join(abs_ctrl)} 被固定效应完全吸收。", field="controls")

        aliases, inverse = _build_aliases(all_cols)
        pwork = work[all_cols].copy(deep=True)
        pwork["_ks_orig_pos"] = np.flatnonzero(mask)
        pwork = pwork.reset_index(drop=True).rename(columns=aliases)
        _coerce_categorical_fe_cluster_dtypes(pwork, [aliases[c] for c in (*fe_cols, *cl_cols)])
        ctrl_rhs = " + ".join(aliases[c] for c in ctrl_cols) if ctrl_cols else "1"
        iv_part = f"[{aliases[endog_cols[0]]} ~ {' + '.join(aliases[c] for c in instr_cols)}]"
        fe_part = " + ".join(aliases[c] for c in fe_cols)
        fml = f"{aliases[y]} ~ {ctrl_rhs} + {iv_part} | {fe_part}"
        vcov_arg: Any = {"CRV1": " + ".join(aliases[c] for c in cl_cols)} if cl_cols else ("HC1" if vcov == "robust" else "iid")
        try:
            mod = pf.feols(fml, pwork, vcov=vcov_arg, copy_data=True, store_data=True, lean=False)
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError("DATA_COLLINEARITY", f"固定效应 2SLS 模型存在完全共线性或秩亏：{exc}", field="endog") from exc
            raise
        used_positions = mod._data["_ks_orig_pos"].tolist()
        eff_mask = _sample_mask_from_positions(len(df), used_positions)
        f1 = getattr(mod, "_f_stat_1st_stage", None)
        diag["first_stage"] = {endog_cols[0]: {"f_stat": float(f1) if f1 is not None else None}}
        res = _extract_pyfixest_result(
            mod,
            method="iv_2sls",
            estimand="LATE",
            dependent=y,
            inverse=inverse,
            sample_mask=eff_mask,
            fixed_effects=fe_cols,
            cluster_cols=cl_cols,
            dropped_missing_rows=dropped_missing,
            diagnostics=diag,
        )

    if include_ar_f:
        if len(endog_cols) == 1 and len(instr_cols) == 1 and len(ctrl_cols) == 1 and not fe_cols and vcov == "unadjusted":
            from .ar_f import ar_f_confidence_set

            res.diagnostics["ar_f"] = ar_f_confidence_set(
                work[y].to_numpy(dtype=np.float64),
                work[endog_cols[0]].to_numpy(dtype=np.float64),
                work[instr_cols[0]].to_numpy(dtype=np.float64),
                work[ctrl_cols[0]].to_numpy(dtype=np.float64),
                alpha=alpha,
            )
        else:
            res.diagnostics["ar_f"] = {
                "applicable": False,
                "reason": "精确 AR-F 仅适用于无固定效应、单内生、单工具、单控制且同方差（vcov='unadjusted'）设定。",
            }

    res._verify_context = {"y": y, "endog": endog_cols, "instruments": instr_cols, "controls": ctrl_cols, "fe": fe_cols, "vcov": vcov, "cluster": cl_cols, "debiased": not bool(fe_cols), "used_mask": res.sample_mask}
    return _maybe_cross_check(res, df, cross_check, "fit_iv_2sls")


def fit_did_twfe(
    df: pd.DataFrame,
    y: str,
    treat: str,
    post: str | None = None,
    *,
    controls: Sequence[str] | None = None,
    entity: str | None = None,
    time: str | None = None,
    fe: str | Sequence[str] | None = None,
    cluster: str | Sequence[str] | None = None,
    vcov: Literal["CRV1", "HC1", "hetero", "iid"] = "CRV1",
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """传统 2×2 DID 与静态 TWFE（自动识别交错处理负权重风险并提示改用 fit_staggered_did）。"""
    import numpy as np
    import pyfixest as pf

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _validate_col_name(treat, "treat")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    fe_cols = _norm_opt_cols(df, fe, field="fe")
    cl_cols = _norm_opt_cols(df, cluster, field="cluster")
    if vcov not in ("CRV1", "HC1", "hetero", "iid"):
        raise EngineError("INVALID_ARGUMENT", f"不支持的 vcov：{vcov}", field="vcov")
    if vcov == "CRV1" and not cl_cols:
        raise EngineError("INVALID_ARGUMENT", "vcov='CRV1' 时必须传入 cluster。", field="cluster")
    if vcov != "CRV1" and cl_cols:
        raise EngineError("INVALID_ARGUMENT", "非 CRV1 口径不允许传入 cluster。", field="vcov")

    if not fe_cols and entity is not None and time is not None:
        _validate_col_name(entity, "entity")
        _validate_col_name(time, "time")
        fe_cols = [entity, time]

    post_cols = [post] if post is not None else []
    if post is None and not fe_cols:
        raise EngineError("INVALID_ARGUMENT", "未传入 post 时必须提供 fe 或 (entity, time)。", field="fe")

    _check_disjoint([("y", [y]), ("treat", [treat]), ("post", post_cols), ("controls", ctrl_cols), ("fe", fe_cols)])
    numeric_cols = [y, treat, *post_cols, *ctrl_cols]
    _require_numeric_finite(df, numeric_cols)
    extra_panel = [c for c in (entity, time) if c is not None]
    did_fmap: dict[str, str] = {
        **{c: "cluster" for c in cl_cols},
        **{c: "fe" for c in fe_cols},
    }
    if entity is not None and entity not in did_fmap:
        did_fmap[entity] = "entity"
    if time is not None and time not in did_fmap:
        did_fmap[time] = "time"
    _validate_categorical_fe_cluster_cols(df, [*fe_cols, *cl_cols, *extra_panel], field_map=did_fmap)
    all_cols = list(dict.fromkeys([*numeric_cols, *fe_cols, *cl_cols, *extra_panel]))
    work, mask, dropped_missing = _complete_case(df, all_cols)

    t_vals = work[treat].to_numpy(dtype=np.float64)
    if not set(np.unique(t_vals).tolist()).issubset({0.0, 1.0}) or len(np.unique(t_vals)) != 2:
        raise EngineError("INVALID_ARGUMENT", f"处理变量 {treat} 必须是同时包含 0 和 1 的二元列。", field="treat")

    warn_list: list[str] = []
    aliases, inverse = _build_aliases(all_cols)
    pwork = work[all_cols].copy(deep=True)
    pwork["_ks_orig_pos"] = np.flatnonzero(mask)
    pwork = pwork.reset_index(drop=True).rename(columns=aliases)
    _coerce_categorical_fe_cluster_dtypes(pwork, [aliases[c] for c in (*fe_cols, *cl_cols)])
    vcov_arg: Any = {"CRV1": " + ".join(aliases[c] for c in cl_cols)} if cl_cols else vcov

    pre_absorbed_ctrls: list[str] = []
    if post is not None:
        p_vals = work[post].to_numpy(dtype=np.float64)
        if not set(np.unique(p_vals).tolist()).issubset({0.0, 1.0}) or len(np.unique(p_vals)) != 2:
            raise EngineError("INVALID_ARGUMENT", f"时期变量 {post} 必须是同时包含 0 和 1 的二元列。", field="post")
        cells = {(int(ti), int(pi)) for ti, pi in zip(t_vals, p_vals)}
        if len(cells) != 4:
            raise EngineError("INVALID_ARGUMENT", "2×2 DID 必须同时包含处理组/对照组与政策前/政策后 4 个非空单元。", field="post")
        if fe_cols:
            inter_col = "_ks_did_inter"
            pwork[inter_col] = pwork[aliases[treat]].astype(float) * pwork[aliases[post]].astype(float)
            inverse[inter_col] = f"{treat}:{post}"
            abs_aliases, kept_aliases = _detect_fe_absorbed_cols(
                pwork,
                [inter_col, *(aliases[c] for c in ctrl_cols)],
                [aliases[c] for c in fe_cols],
                w_col=None,
            )
            if inter_col in abs_aliases:
                raise EngineError("DATA_COLLINEARITY", f"交互项 {treat}:{post} 被固定效应完全吸收（无有效组内变异）。", field="treat")
            pre_absorbed_ctrls = [c for c in ctrl_cols if aliases[c] in abs_aliases]
            kept_ctrls = [c for c in ctrl_cols if aliases[c] in kept_aliases]
            rhs = " + ".join([inter_col, *(aliases[c] for c in kept_ctrls)])
            fml = f"{aliases[y]} ~ {rhs} | {' + '.join(aliases[c] for c in fe_cols)}"
        else:
            rhs = f"{aliases[treat]} * {aliases[post]}"
            if ctrl_cols:
                rhs += " + " + " + ".join(aliases[c] for c in ctrl_cols)
            fml = f"{aliases[y]} ~ {rhs}"
        try:
            mod = pf.feols(fml, pwork, vcov=vcov_arg, copy_data=True, store_data=True, lean=False)
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError("DATA_COLLINEARITY", f"2×2 DID 模型存在完全共线性或核心处理项被固定效应吸收：{exc}", field="treat") from exc
            raise
        mode_tag = "static_2x2"
    else:
        if entity is not None and time is not None:
            treated_rows = work.loc[work[treat].astype(float) == 1.0]
            first_times = treated_rows.groupby(entity, sort=False)[time].min()
            if int(first_times.nunique()) > 1:
                warn_list.append("检测到交错处理时点，静态 TWFE 存在异质性处理效应负权重偏误风险，建议改用 fit_staggered_did。")
        abs_twfe, kept_twfe = _detect_fe_absorbed_cols(work, [treat, *ctrl_cols], fe_cols, w_col=None)
        if treat in abs_twfe:
            raise EngineError("DATA_COLLINEARITY", f"处理变量 {treat} 被固定效应完全吸收（无有效组内变异）。", field="treat")
        pre_absorbed_ctrls = [c for c in ctrl_cols if c in abs_twfe]
        kept_ctrls = [c for c in ctrl_cols if c in kept_twfe]
        rhs = " + ".join([aliases[treat], *(aliases[c] for c in kept_ctrls)])
        fml = f"{aliases[y]} ~ {rhs} | {' + '.join(aliases[c] for c in fe_cols)}"
        try:
            mod = pf.feols(fml, pwork, vcov=vcov_arg, copy_data=True, store_data=True, lean=False)
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError("DATA_COLLINEARITY", f"TWFE 模型存在完全共线性或处理变量被固定效应吸收：{exc}", field="treat") from exc
            raise
        mode_tag = "twfe"

    used_positions = mod._data["_ks_orig_pos"].tolist()
    eff_mask = _sample_mask_from_positions(len(df), used_positions)
    res = _extract_pyfixest_result(
        mod, method="did_twfe", estimand="ATT", dependent=y, inverse=inverse, sample_mask=eff_mask,
        fixed_effects=fe_cols, cluster_cols=cl_cols, dropped_missing_rows=dropped_missing, warnings_list=warn_list,
    )
    if mode_tag == "twfe":
        if treat not in res.terms:
            raise EngineError("DATA_COLLINEARITY", f"处理变量 {treat} 被固定效应吸收或与控制变量完全共线。", field="treat")
        all_dropped = [c for c in [treat, *ctrl_cols] if c not in res.terms]
        if pre_absorbed_ctrls:
            _sync_dropped_collinear_metadata(res, all_dropped)
        else:
            res.diagnostics["dropped_collinear"] = all_dropped
    elif fe_cols:
        inter_label = f"{treat}:{post}"
        if inter_label not in res.terms:
            raise EngineError("DATA_COLLINEARITY", f"交互项 {inter_label} 被固定效应吸收或与控制变量完全共线。", field="treat")
        all_dropped = [c for c in ctrl_cols if c not in res.terms]
        if pre_absorbed_ctrls:
            _sync_dropped_collinear_metadata(res, all_dropped)
        else:
            res.diagnostics["dropped_collinear"] = all_dropped
    res._verify_context = {"mode": mode_tag, "y": y, "treat": treat, "post": post, "controls": ctrl_cols, "fe": fe_cols, "vcov": vcov, "cluster": cl_cols, "used_mask": eff_mask}
    return _maybe_cross_check(res, df, cross_check, "fit_did_twfe")


def fit_staggered_did(
    df: pd.DataFrame,
    y: str,
    entity: str,
    time: str,
    *,
    estimator: Literal["did2s", "sun_abraham", "event_study"] = "did2s",
    treatment: str | None = None,
    cohort: str | None = None,
    rel_time: str | None = None,
    controls: Sequence[str] | None = None,
    cluster: str | None = None,
    ref_period: int = -1,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """现代交错 DID（Gardner DID2S 与 Sun & Abraham 饱和事件研究）。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _validate_col_name(entity, "entity")
    _validate_col_name(time, "time")
    if estimator not in ("did2s", "sun_abraham", "event_study"):
        raise EngineError("INVALID_ARGUMENT", "estimator 必须是 'did2s'、'sun_abraham' 或 'event_study'。", field="estimator")
    if type(ref_period) is not int:
        raise EngineError("INVALID_ARGUMENT", "ref_period 必须是整数。", field="ref_period")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    cl_col = entity if cluster is None else _validate_col_name(cluster, "cluster")
    _normalize_cols(df, list(dict.fromkeys([y, entity, time, cl_col])), field="df")

    if estimator == "sun_abraham" or (estimator == "event_study" and cohort is not None and treatment is None):
        if cohort is None:
            raise EngineError("INVALID_ARGUMENT", "Sun-Abraham 估计必须提供 cohort 列。", field="cohort")
        _validate_col_name(cohort, "cohort")
        _normalize_cols(df, [cohort], field="cohort")
        from .staggered_did import sun_abraham_es

        sa = sun_abraham_es(
            df,
            yname=y,
            idname=entity,
            tname=time,
            gname=cohort,
            controls=ctrl_cols or None,
            cluster=cl_col,
            ref_period=ref_period,
        )
        es_df = sa["event_study"]
        terms: list[str] = []
        est_l: list[float] = []
        se_l: list[float | None] = []
        t_l: list[float | None] = []
        p_l: list[float | None] = []
        lo_l: list[float | None] = []
        hi_l: list[float | None] = []
        if sa["att"] is not None:
            att = sa["att"]
            terms.append("ATT")
            est_l.append(float(att["estimate"]))
            se_l.append(float(att["std_error"]))
            t_l.append(float(att["t_stat"]))
            p_l.append(float(att["p_value"]))
            lo_l.append(float(att["ci_low"]))
            hi_l.append(float(att["ci_high"]))
        for row in es_df.itertuples(index=False):
            terms.append(f"rel_time={row.rel_time}")
            est_l.append(float(row.estimate))
            se_l.append(float(row.std_error))
            t_l.append(float(row.t_stat))
            p_l.append(float(row.p_value))
            lo_l.append(float(row.ci_low))
            hi_l.append(float(row.ci_high))

        eff_mask = _sample_mask_from_positions(len(df), sa["used_positions"])
        dropped_missing = int(sa["dropped_missing_rows"])
        res = EconometricResult(
            method="staggered_did_sa",
            estimand="ATT",
            library="pyfixest",
            library_version=_pkg_version("pyfixest"),
            model_class="SunAbrahamIW",
            dependent=y,
            terms=terms,
            estimates=est_l,
            std_errors=se_l,
            t_stats=t_l,
            p_values=p_l,
            ci_low=lo_l,
            ci_high=hi_l,
            nobs=int(sa["nobs"]),
            sample_mask=eff_mask,
            converged=True,
            fixed_effects=[entity, time],
            clusters={"variables": [cl_col], "counts": {cl_col: int(sa["n_clusters"])}, "note": None},
            vcov_type="CRV1",
            df={"t_dist": float(sa["df_t"]), "k": len(terms)},
            diagnostics={
                "dropped_missing_rows": dropped_missing,
                "dropped_singletons": int(getattr(sa["model"].sample_info.dropped_by_stage, "singleton", 0)),
                "pretrend_wald": sa["pretrend_wald"],
                "control_group": sa["control_group"],
                "cohorts": sa["cohorts"],
            },
            model=sa["model"],
            extra={
                "event_study": es_df.to_dict("records"),
                "cohort_effects": sa["cohort_effects"].to_dict("records"),
                "control_estimates": sa["control_estimates"],
                "att": sa["att"],
            },
        )
        res._verify_context = {"estimator": "sun_abraham", "y": y, "entity": entity, "time": time, "cohort": cohort, "controls": ctrl_cols, "cluster": cl_col, "ref_period": ref_period, "used_mask": eff_mask}
    else:
        if treatment is None:
            raise EngineError("INVALID_ARGUMENT", "DID2S 估计必须提供二元 treatment 列。", field="treatment")
        _validate_col_name(treatment, "treatment")
        req_cols = [y, entity, time, treatment, cl_col, *ctrl_cols]
        if rel_time is not None:
            _validate_col_name(rel_time, "rel_time")
            req_cols.append(rel_time)
        _normalize_cols(df, list(dict.fromkeys(req_cols)), field="df")
        _check_disjoint([("y", [y]), ("treatment", [treatment]), ("entity", [entity]), ("time", [time]), ("controls", ctrl_cols)])
        _require_numeric_finite(df, [y, time, treatment, *ctrl_cols])
        d2s_fmap = {entity: "entity", time: "time"}
        if cl_col != entity:
            d2s_fmap[cl_col] = "cluster"
        _validate_categorical_fe_cluster_cols(df, [entity, time, cl_col], field_map=d2s_fmap)

        all_cols = list(dict.fromkeys(req_cols))
        non_rel_cols = [c for c in all_cols if c != rel_time]
        work, mask, dropped_missing = _complete_case(df, non_rel_cols)
        if work.duplicated(subset=[entity, time]).any():
            raise EngineError("DATA_PANEL_KEY_NOT_UNIQUE", f"面板键 ({entity}, {time}) 存在重复观测。", field="entity")
        if work[cl_col].nunique() < 2:
            raise EngineError("INVALID_ARGUMENT", "聚类变量至少需要 2 个簇。", field="cluster")

        from .did2s_contract import did2s_timing_diagnostics

        timing = did2s_timing_diagnostics(
            work, treatment_var=treatment, entity_var=entity, time_var=time, relative_time_var=rel_time
        )
        if timing["invalidTreatmentRows"] or timing["treatmentLevels"] != [0, 1]:
            raise EngineError("INVALID_ARGUMENT", "treatment 必须是完整的 0/1 二元列。", field="treatment")
        if timing["treatmentReversalRows"]:
            raise EngineError("INVALID_ARGUMENT", "DID2S 不允许处理状态从 1 反转回 0。", field="treatment")
        if rel_time is not None:
            if timing["treatedRelativeTimeMismatchRows"] or timing["neverTreatedRelativeTimeMismatchRows"]:
                raise EngineError("INVALID_ARGUMENT", "rel_time 与 treatment 首次处理时点不一致。", field="rel_time")
            if float(ref_period) not in set(work[rel_time].to_numpy(dtype=float).tolist()):
                raise EngineError("INVALID_ARGUMENT", f"rel_time 中不存在参考期 {ref_period}。", field="ref_time")

        import pyfixest as pf
        from pyfixest.did.did2s import _did2s_covariance, _did2s_vcov

        aliases, inverse = _build_aliases(all_cols)
        pwork = work[all_cols].copy(deep=True).reset_index(drop=True).rename(columns=aliases)
        _coerce_categorical_fe_cluster_dtypes(pwork, [aliases[entity], aliases[time], aliases[cl_col]])
        fs_rhs = " + ".join(aliases[c] for c in ctrl_cols) if ctrl_cols else "0"
        first_stage = f"~ {fs_rhs} | {aliases[entity]} + {aliases[time]}"
        if rel_time is not None:
            second_stage = f"~ i({aliases[rel_time]}, ref={float(ref_period)})"
        else:
            second_stage = f"~ i({aliases[treatment]})"

        dep_a = aliases[y]
        tr_a = aliases[treatment]
        cl_a = aliases[cl_col]
        if ctrl_cols:
            not_yet_orig = work.loc[~work[treatment].astype(bool)]
            if len(not_yet_orig) > 0:
                abs_d2s, _ = _detect_fe_absorbed_cols(not_yet_orig, ctrl_cols, [entity, time])
                if abs_d2s:
                    raise EngineError(
                        "DATA_COLLINEARITY",
                        f"DID2S 第一阶段控制变量被固定效应完全吸收：{', '.join(abs_d2s)}。",
                        field="controls",
                    )
        not_yet = pwork.loc[~pwork[tr_a].astype(bool)].copy()
        first_fit = pf.feols(f"{dep_a} {first_stage}", data=not_yet, vcov="iid", fixef_rm="none")
        first_fit.fixef()
        fitted = np.asarray(first_fit.predict(newdata=pwork)).reshape(-1)
        if len(fitted) != len(pwork) or not np.isfinite(fitted).all():
            raise EngineError("METHOD_EXECUTION_FAILED", "DID2S 第一阶段无法为全部观测生成有限反事实预测。", field="fe")

        stage2 = pwork.copy()
        stage2["__did2s_resid"] = stage2[dep_a].to_numpy(dtype=float) - fitted
        second_fit = pf.feols(
            f"__did2s_resid {second_stage}",
            data=stage2,
            vcov="iid",
            drop_intercept=True,
            fixef_rm="none",
        )
        stage2["__did2s_cl_code"] = pd.factorize(stage2[cl_a])[0].astype(np.int64)
        cov, g_cnt = _did2s_vcov(
            first_stage=first_fit,
            second_stage=second_fit,
            data=stage2,
            treatment=tr_a,
            cluster="__did2s_cl_code",
        )
        second_fit.variance_covariance = _did2s_covariance(
            fit=second_fit, vcov=cov, G=g_cnt, cluster=cl_a
        )
        second_fit.get_inference()
        second_fit.model = _dc_replace(second_fit.model, method="did2s")

        diag: dict[str, Any] = {"dropped_missing_rows": dropped_missing}
        if rel_time is not None:
            raw_names = [str(n) for n in second_fit.collinearity.coefnames]
            pre_raw: list[str] = []
            for rn in raw_names:
                m = re.search(r"::(-?\d+(?:\.\d+)?)$", rn)
                if m and float(m.group(1)) < 0.0:
                    pre_raw.append(rn)
            if pre_raw:
                from .staggered_did import cluster_wald_f

                diag["pretrend_wald"] = cluster_wald_f(second_fit, pre_raw, n_clusters=int(g_cnt))

        res = _extract_pyfixest_result(
            second_fit,
            method="staggered_did_did2s",
            estimand="ATT",
            dependent=y,
            inverse=inverse,
            sample_mask=mask,
            fixed_effects=[entity, time],
            cluster_cols=[cl_col],
            dropped_missing_rows=dropped_missing,
            diagnostics=diag,
        )
        res._verify_context = {"estimator": "did2s", "y": y, "treatment": treatment, "entity": entity, "time": time, "rel_time": rel_time, "controls": ctrl_cols, "cluster": cl_col, "ref_period": ref_period, "used_mask": mask}

    return _maybe_cross_check(res, df, cross_check, "fit_staggered_did")


def fit_rdd(
    df: pd.DataFrame,
    y: str,
    running: str,
    cutoff: float = 0.0,
    *,
    fuzzy: str | None = None,
    covariates: Sequence[str] | None = None,
    cluster: str | None = None,
    p: int = 1,
    kernel: Literal["triangular", "epanechnikov", "uniform"] = "triangular",
    bwselect: str = "mserd",
    h: float | tuple[float, float] | None = None,
    bw_multipliers: Sequence[float] = (0.75, 1.0, 1.25),
    density_check: bool = True,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """断点回归 Sharp/Fuzzy RDD（局部多项式 + 稳健偏差校正推断 + 带宽敏感性 + 密度检验）。"""
    import numpy as np
    import rdrobust
    from scipy import stats

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _validate_col_name(running, "running")
    if isinstance(cutoff, bool) or not isinstance(cutoff, (int, float)) or not math.isfinite(float(cutoff)):
        raise EngineError("INVALID_ARGUMENT", "cutoff 必须是有限数值。", field="cutoff")
    if type(p) is not int or p < 0 or p > 4:
        raise EngineError("INVALID_ARGUMENT", "局部多项式阶数 p 必须是 0..4 的整数。", field="p")
    if kernel not in ("triangular", "epanechnikov", "uniform"):
        raise EngineError("INVALID_ARGUMENT", "kernel 必须是 'triangular'、'epanechnikov' 或 'uniform'。", field="kernel")

    cov_cols = _norm_opt_cols(df, covariates, field="covariates")
    fuzzy_cols = [fuzzy] if fuzzy is not None else []
    cl_cols = [cluster] if cluster is not None else []
    _normalize_cols(df, [y, running, *fuzzy_cols, *cl_cols], field="df")
    _check_disjoint([("y", [y]), ("running", [running]), ("fuzzy", fuzzy_cols), ("covariates", cov_cols)])
    numeric_cols = [y, running, *fuzzy_cols, *cov_cols]
    _require_numeric_finite(df, numeric_cols)
    _validate_categorical_fe_cluster_cols(df, cl_cols, field_map={c: "cluster" for c in cl_cols})

    all_cols = list(dict.fromkeys([*numeric_cols, *cl_cols]))
    work, mask, dropped_missing = _complete_case(df, all_cols)
    x_arr = work[running].to_numpy(dtype=np.float64)
    c_val = float(cutoff)
    if int((x_arr < c_val).sum()) == 0 or int((x_arr >= c_val).sum()) == 0:
        raise EngineError("INVALID_ARGUMENT", f"驱动变量 {running} 在断点 {c_val} 两侧必须均有观测。", field="running")
    if cl_cols and work[cl_cols[0]].nunique() < 2:
        raise EngineError("INVALID_ARGUMENT", "聚类变量至少需要 2 个簇。", field="cluster")

    y_s = work[y].astype(np.float64)
    x_s = work[running].astype(np.float64)
    covs_df = work[cov_cols].astype(np.float64) if cov_cols else None
    fuzzy_s = work[fuzzy].astype(np.float64) if fuzzy is not None else None

    rd_kwargs: dict[str, Any] = {
        "y": y_s,
        "x": x_s,
        "c": c_val,
        "p": p,
        "kernel": kernel,
        "bwselect": bwselect,
    }
    if h is not None:
        rd_kwargs["h"] = h
    if covs_df is not None:
        rd_kwargs["covs"] = covs_df
    if fuzzy_s is not None:
        rd_kwargs["fuzzy"] = fuzzy_s
    if cl_cols:
        rd_kwargs["cluster"] = work[cl_cols[0]]
        rd_kwargs["vce"] = "cr1"

    with contextlib.redirect_stdout(io.StringIO()):
        out = rdrobust.rdrobust(**rd_kwargs)

    # rdrobust: Robust 行使用 Bias-Corrected 点估计配稳健 SE/p/CI
    rows_meta: list[tuple[str, float, float, float, float, float, float]] = []
    for label in ("Conventional", "Bias-Corrected", "Robust"):
        est = float(out.coef.loc[label].iloc[0])
        se = float(out.se.loc[label].iloc[0])
        pv = float(out.pv.loc[label].iloc[0])
        z = float(out.z.loc[label].iloc[0]) if hasattr(out, "z") else (est / se if se > 0 else float("nan"))
        lo = float(out.ci.loc[label].iloc[0])
        hi = float(out.ci.loc[label].iloc[1])
        rows_meta.append((label, est, se, z, pv, lo, hi))

    h_left = float(out.bws.loc["h"].iloc[0])
    h_right = float(out.bws.loc["h"].iloc[1])
    b_left = float(out.bws.loc["b"].iloc[0])
    b_right = float(out.bws.loc["b"].iloc[1])
    n_h = getattr(out, "N_h", None)
    n_left = int(n_h[0]) if n_h is not None else None
    n_right = int(n_h[1]) if n_h is not None else None

    bw_sens: list[dict[str, Any]] = []
    for mult in bw_multipliers:
        m_f = float(mult)
        if m_f <= 0.0:
            continue
        sens_kwargs = dict(rd_kwargs)
        sens_kwargs["h"] = (h_left * m_f, h_right * m_f)
        sens_kwargs["b"] = (b_left * m_f, b_right * m_f)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                s_out = rdrobust.rdrobust(**sens_kwargs)
            bw_sens.append({
                "multiplier": m_f,
                "h_left": h_left * m_f,
                "h_right": h_right * m_f,
                "b_left": b_left * m_f,
                "b_right": b_right * m_f,
                "robust_estimate": float(s_out.coef.loc["Robust"].iloc[0]),
                "robust_se": float(s_out.se.loc["Robust"].iloc[0]),
                "robust_p": float(s_out.pv.loc["Robust"].iloc[0]),
            })
        except Exception as err:  # noqa: BLE001
            bw_sens.append({"multiplier": m_f, "error": str(err)})

    dens_info: dict[str, Any] | None = None
    if density_check:
        in_win = np.abs(x_arr - c_val) <= max(h_left, h_right)
        n_l_win = int(np.sum((x_arr < c_val) & in_win))
        n_r_win = int(np.sum((x_arr >= c_val) & in_win))
        try:
            import statspai as _sp

            with contextlib.redirect_stdout(io.StringIO()):
                d_res = _sp.rddensity(work[[running]], running, c=c_val)
            t_stat = float(getattr(d_res, "estimate", float("nan")))
            p_val = float(getattr(d_res, "pvalue", float("nan")))
            if not (math.isfinite(t_stat) and math.isfinite(p_val)):
                raise ValueError("rddensity returned non-finite statistic or p-value")
            mi = getattr(d_res, "model_info", None) or {}
            dens_info = {
                "method": "cjm_local_polynomial",
                "test": str(mi.get("test", "Cattaneo-Jansson-Ma (2020)")),
                "statistic": t_stat,
                "p_value": p_val,
                "n_left": int(mi.get("n_eff_left", n_l_win)),
                "n_right": int(mi.get("n_eff_right", n_r_win)),
                "density_left": float(mi["density_left"]) if mi.get("density_left") is not None else None,
                "density_right": float(mi["density_right"]) if mi.get("density_right") is not None else None,
                "density_diff": float(mi["density_diff"]) if mi.get("density_diff") is not None else None,
                "density_diff_se": float(mi["density_diff_se"]) if mi.get("density_diff_se") is not None else None,
                "bandwidth_left": float(mi["bandwidth_left"]) if mi.get("bandwidth_left") is not None else None,
                "bandwidth_right": float(mi["bandwidth_right"]) if mi.get("bandwidth_right") is not None else None,
            }
        except Exception as dens_err:  # noqa: BLE001
            tot_win = n_l_win + n_r_win
            btest = stats.binomtest(n_r_win, tot_win, p=0.5) if tot_win > 0 else None
            dens_info = {
                "method": "binomial_fallback",
                "fallback_reason": str(dens_err),
                "n_left": n_l_win,
                "n_right": n_r_win,
                "p_value": float(btest.pvalue) if btest is not None else None,
            }

    diag: dict[str, Any] = {
        "dropped_missing_rows": dropped_missing,
        "cutoff": c_val,
        "bandwidth": {"h_left": h_left, "h_right": h_right, "b_left": b_left, "b_right": b_right, "n_left": n_left, "n_right": n_right},
        "bandwidth_sensitivity": bw_sens,
        "density_test": dens_info,
    }
    if fuzzy is not None:
        tau_t = getattr(out, "tau_T", None)
        se_t = getattr(out, "se_T", None)
        pv_t = getattr(out, "pv_T", None)
        diag["first_stage"] = {
            "jump_estimate": float(tau_t.loc["Conventional"].iloc[0]) if tau_t is not None else None,
            "se": float(se_t.loc["Conventional"].iloc[0]) if se_t is not None else None,
            "p_value": float(pv_t.loc["Conventional"].iloc[0]) if pv_t is not None else None,
        }

    method_id = "rdd_fuzzy" if fuzzy is not None else "rdd_sharp"
    cl_counts = {cl_cols[0]: int(work[cl_cols[0]].nunique())} if cl_cols else {}
    res = EconometricResult(
        method=method_id,
        estimand="RD_Robust",
        library="rdrobust",
        library_version=_pkg_version("rdrobust"),
        model_class=type(out).__name__,
        dependent=y,
        terms=[r[0] for r in rows_meta],
        estimates=[r[1] for r in rows_meta],
        std_errors=[r[2] for r in rows_meta],
        t_stats=[r[3] for r in rows_meta],
        p_values=[r[4] for r in rows_meta],
        ci_low=[r[5] for r in rows_meta],
        ci_high=[r[6] for r in rows_meta],
        nobs=int(len(work)),
        sample_mask=mask,
        converged=True,
        fixed_effects=[],
        clusters=(
            {"variables": list(cl_cols), "counts": cl_counts, "note": None}
            if cl_cols
            else {"variables": [], "counts": {}, "note": "非聚类标准误"}
        ),
        vcov_type="CR1" if cl_cols else "HC_rdrobust",
        diagnostics=diag,
        model=out,
    )
    res._verify_context = {"y": y, "running": running, "cutoff": c_val, "fuzzy": fuzzy, "covariates": cov_cols, "cluster": cluster, "p": p, "kernel": kernel, "h_left": h_left, "h_right": h_right, "b_left": b_left, "b_right": b_right, "used_mask": mask}
    return _maybe_cross_check(res, df, cross_check, "fit_rdd")


def fit_psm_aipw(
    df: pd.DataFrame,
    y: str,
    treat: str,
    covariates: Sequence[str],
    *,
    estimator: Literal["aipw", "ipw", "ra", "nn_matching"] = "aipw",
    estimand: Literal["ATE", "ATT"] = "ATE",
    unit: str | None = None,
    overlap_bounds: tuple[float, float] = (0.05, 0.95),
    caliper_sd: float = 0.2,
    n_boot: int = 0,
    seed: int = 20240601,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """倾向得分匹配 / Hájek IPW / 回归调整 / 双重稳健 AIPW。"""
    import numpy as np
    import statsmodels.api as sm
    from scipy import stats

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _validate_col_name(treat, "treat")
    cov_cols = _normalize_cols(df, covariates, field="covariates")
    if estimator not in ("aipw", "ipw", "ra", "nn_matching"):
        raise EngineError("INVALID_ARGUMENT", "estimator 必须是 'aipw'、'ipw'、'ra' 或 'nn_matching'。", field="estimator")
    if estimand not in ("ATE", "ATT"):
        raise EngineError("INVALID_ARGUMENT", "estimand 必须是 'ATE' 或 'ATT'。", field="estimand")
    if estimator == "nn_matching" and estimand != "ATT":
        raise EngineError("INVALID_ARGUMENT", "nn_matching 仅支持 estimand='ATT'。", field="estimand")
    if estimator == "aipw" and estimand != "ATE":
        raise EngineError("INVALID_ARGUMENT", "aipw 仅支持 estimand='ATE'。", field="estimand")
    if type(n_boot) is not int or n_boot < 0:
        raise EngineError("INVALID_ARGUMENT", "n_boot 必须是非负整数。", field="n_boot")
    lo_b, hi_b = float(overlap_bounds[0]), float(overlap_bounds[1])
    if not (0.0 <= lo_b < hi_b <= 1.0):
        raise EngineError("INVALID_ARGUMENT", "overlap_bounds 必须满足 0 <= low < high <= 1。", field="overlap_bounds")

    unit_cols = [unit] if unit is not None else []
    _normalize_cols(df, [y, treat, *unit_cols], field="df")
    _check_disjoint([("y", [y]), ("treat", [treat]), ("covariates", cov_cols), ("unit", unit_cols)])
    _require_numeric_finite(df, [y, treat, *cov_cols])
    _validate_categorical_fe_cluster_cols(df, unit_cols, field_map={c: "unit" for c in unit_cols})
    all_cols = list(dict.fromkeys([y, treat, *cov_cols, *unit_cols]))
    work, mask, dropped_missing = _complete_case(df, all_cols)

    if unit is not None and bool(work[unit].duplicated().any()):
        raise EngineError(
            "DATA_PANEL_KEY_NOT_UNIQUE",
            f"分析单位列 {unit} 存在重复行（可能尚未将面板聚合或选定基期成横截面）。",
            field="unit",
        )

    t_arr = work[treat].to_numpy(dtype=np.float64)
    if set(np.unique(t_arr).tolist()) != {0.0, 1.0}:
        raise EngineError("INVALID_ARGUMENT", f"处理变量 {treat} 必须同时包含 0 和 1。", field="treat")
    y_arr = work[y].to_numpy(dtype=np.float64)
    x_raw = work[cov_cols].to_numpy(dtype=np.float64)
    x_design = sm.add_constant(x_raw, has_constant="add")
    _check_design_full_rank(x_design, label="协变量矩阵")

    logit_fit = sm.Logit(t_arr, x_design).fit(disp=False, maxiter=500)
    converged = bool(getattr(logit_fit, "mle_retvals", {}).get("converged", True))
    ps = np.asarray(logit_fit.predict(x_design), dtype=np.float64)
    if not converged or not bool(np.all((ps > 0.0) & (ps < 1.0))):
        raise EngineError("METHOD_EXECUTION_FAILED", "倾向得分 Logit 未收敛或出现边界 0/1 概率（完全分离）。", field="covariates")

    ps_clipped = np.clip(ps, max(lo_b, 1e-6), min(hi_b, 1.0 - 1e-6))
    outside_support = int(np.sum((ps < lo_b) | (ps > hi_b)))
    trt_mask = t_arr == 1.0
    ctrl_mask = t_arr == 0.0

    # 预处理前平衡性
    pre_smd: dict[str, float] = {}
    for j, col in enumerate(cov_cols):
        t_v, c_v = x_raw[trt_mask, j], x_raw[ctrl_mask, j]
        pooled = math.hypot(float(np.std(t_v, ddof=1)), float(np.std(c_v, ddof=1))) / math.sqrt(2.0)
        pre_smd[col] = float((np.mean(t_v) - np.mean(c_v)) / pooled) if pooled > 0 else 0.0
    pre_max_smd = float(max(abs(v) for v in pre_smd.values())) if pre_smd else 0.0

    warn_list: list[str] = []
    if outside_support > 0:
        warn_list.append(f"有 {outside_support} 条观测的倾向得分超出重叠区间 [{lo_b}, {hi_b}]。")

    def _run_nn_matching(y_v: np.ndarray, t_v: np.ndarray, ps_v: np.ndarray) -> tuple[float, float, float | None, dict[str, Any]]:
        logits = np.log(ps_v / (1.0 - ps_v))
        caliper = float(caliper_sd) * float(np.std(logits, ddof=1))
        ctrl_i = np.flatnonzero(t_v == 0.0)
        trt_i = np.flatnonzero(t_v == 1.0)
        c_logs = logits[ctrl_i]
        c_w = np.zeros(len(ctrl_i), dtype=float)
        c_w2 = np.zeros(len(ctrl_i), dtype=float)
        effs: list[float] = []
        matched_t: list[int] = []
        for idx in trt_i:
            dists = np.abs(c_logs - logits[idx])
            nearest = float(np.min(dists))
            if nearest > caliper:
                continue
            ties = np.flatnonzero(np.isclose(dists, nearest, rtol=0.0, atol=1e-12))
            w_tie = 1.0 / len(ties)
            c_w[ties] += w_tie
            c_w2[ties] += w_tie * w_tie
            matched_t.append(int(idx))
            effs.append(float(y_v[idx]) - float(np.mean(y_v[ctrl_i[ties]])))
        if not effs:
            raise EngineError("METHOD_EXECUTION_FAILED", "卡尺内没有任何成功匹配的处理组观测。", field="caliper_sd")
        eff_arr = np.asarray(effs, dtype=np.float64)
        est_att = float(np.mean(eff_arr))
        n_m = len(eff_arr)
        # Abadie-Imbens (2006) 解析方差：处理效应方差 + 对照组重复使用方差修正，退化时回退保守 Neyman 方差
        v_het = float(np.sum((eff_arr - est_att) ** 2)) / (n_m * n_m) if n_m >= 2 else 0.0
        reuse = np.maximum(c_w * c_w - c_w2, 0.0)
        v_reuse = 0.0
        if len(ctrl_i) >= 2 and bool(np.any(reuse > 0.0)):
            ord_c = np.argsort(c_logs, kind="mergesort")
            s_logs, s_y = c_logs[ord_c], y_v[ctrl_i[ord_c]]
            nb_idx = np.empty(len(ord_c), dtype=np.int64)
            nb_idx[0], nb_idx[-1] = 1, len(ord_c) - 2
            if len(ord_c) > 2:
                d_prev = np.abs(s_logs[1:-1] - s_logs[:-2])
                d_next = np.abs(s_logs[2:] - s_logs[1:-1])
                nb_idx[1:-1] = np.where(d_prev <= d_next, np.arange(0, len(ord_c) - 2), np.arange(2, len(ord_c)))
            sigma2_c = np.empty(len(ord_c), dtype=np.float64)
            sigma2_c[ord_c] = 0.5 * (s_y - s_y[nb_idx]) ** 2
            v_reuse = float(np.sum(reuse * sigma2_c)) / (n_m * n_m)
        ai_var = v_het + v_reuse
        if ai_var <= 0.0 and len(trt_i) >= 2 and len(ctrl_i) >= 2:
            ai_var = float(np.var(y_v[trt_i], ddof=1) / len(trt_i) + np.var(y_v[ctrl_i], ddof=1) / len(ctrl_i))
        ai_se = float(math.sqrt(ai_var)) if ai_var > 0.0 else None
        post_smd: dict[str, float] = {}
        for j, col in enumerate(cov_cols):
            t_col, c_col = x_raw[trt_mask, j], x_raw[ctrl_mask, j]
            pooled = math.hypot(float(np.std(t_col, ddof=1)), float(np.std(c_col, ddof=1))) / math.sqrt(2.0)
            m_mean = float(np.mean(x_raw[matched_t, j]))
            wc_mean = float(np.average(x_raw[ctrl_i, j], weights=c_w))
            post_smd[col] = float((m_mean - wc_mean) / pooled) if pooled > 0 else 0.0
        post_max = float(max(abs(v) for v in post_smd.values())) if post_smd else 0.0
        return est_att, post_max, ai_se, {
            "matched_treated": len(matched_t),
            "unmatched_treated": int(len(trt_i) - len(matched_t)),
            "caliper": caliper,
        }

    post_max_smd: float | None = None
    extra_diag: dict[str, Any] = {}
    se_val: float | None = None
    t_stat: float | None = None
    p_val: float | None = None
    ci_lo: float | None = None
    ci_hi: float | None = None
    nn_vcov_label = "Abadie-Imbens"

    if estimator == "nn_matching":
        est_val, post_max_smd, ai_se, extra_diag = _run_nn_matching(y_arr, t_arr, ps)
        if n_boot >= 50:
            rng = np.random.default_rng(seed)
            boot_ests: list[float] = []
            n_w = len(y_arr)
            for _ in range(n_boot):
                b_idx = rng.integers(0, n_w, size=n_w)
                bt = t_arr[b_idx]
                if len(np.unique(bt)) < 2:
                    continue
                try:
                    b_logit = sm.Logit(bt, x_design[b_idx]).fit(disp=False, maxiter=200)
                    b_ps = np.asarray(b_logit.predict(x_design[b_idx]), dtype=np.float64)
                    if not np.all((b_ps > 0.0) & (b_ps < 1.0)):
                        continue
                    b_eff, _, _, _ = _run_nn_matching(y_arr[b_idx], bt, b_ps)
                    boot_ests.append(b_eff)
                except Exception:  # noqa: BLE001
                    continue
            if len(boot_ests) >= 20:
                se_val = float(np.std(boot_ests, ddof=1))
                nn_vcov_label = "Bootstrap"
        if se_val is None and ai_se is not None:
            se_val = ai_se
        if se_val is not None and se_val > 0.0:
            t_stat = est_val / se_val
            p_val = float(2.0 * stats.norm.sf(abs(t_stat)))
            crit = float(stats.norm.ppf(0.975))
            ci_lo, ci_hi = est_val - crit * se_val, est_val + crit * se_val
    elif estimator == "ipw":
        if estimand == "ATE":
            ipw_w = np.where(trt_mask, 1.0 / ps_clipped, 1.0 / (1.0 - ps_clipped))
        else:
            ipw_w = np.where(trt_mask, 1.0, ps_clipped / (1.0 - ps_clipped))
        wls_fit = sm.WLS(y_arr, sm.add_constant(t_arr, has_constant="add"), weights=ipw_w).fit(cov_type="HC1")
        est_val = float(wls_fit.params[1])
        se_val = float(wls_fit.bse[1])
        t_stat = float(wls_fit.tvalues[1])
        p_val = float(wls_fit.pvalues[1])
        ci = np.asarray(wls_fit.conf_int(), dtype=float)
        ci_lo, ci_hi = float(ci[1, 0]), float(ci[1, 1])
        post_smd = {}
        for j, col in enumerate(cov_cols):
            t_col, c_col = x_raw[trt_mask, j], x_raw[ctrl_mask, j]
            pooled = math.hypot(float(np.std(t_col, ddof=1)), float(np.std(c_col, ddof=1))) / math.sqrt(2.0)
            wt_m = float(np.average(t_col, weights=ipw_w[trt_mask]))
            wc_m = float(np.average(c_col, weights=ipw_w[ctrl_mask]))
            post_smd[col] = float((wt_m - wc_m) / pooled) if pooled > 0 else 0.0
        post_max_smd = float(max(abs(v) for v in post_smd.values())) if post_smd else 0.0
    elif estimator == "ra":
        m1_fit = sm.OLS(y_arr[trt_mask], x_design[trt_mask]).fit(cov_type="HC1")
        m0_fit = sm.OLS(y_arr[ctrl_mask], x_design[ctrl_mask]).fit(cov_type="HC1")
        mu1 = x_design @ np.asarray(m1_fit.params, dtype=np.float64)
        mu0 = x_design @ np.asarray(m0_fit.params, dtype=np.float64)
        if estimand == "ATE":
            diff_hat = mu1 - mu0
            est_val = float(np.mean(diff_hat))
            # 影响函数近似标准误（含回归参数不确定性）
            xbar = np.mean(x_design, axis=0)
            v_param = float(xbar @ (m1_fit.cov_params() + m0_fit.cov_params()) @ xbar)
            v_emp = float(np.var(diff_hat, ddof=1) / len(y_arr))
            se_val = math.sqrt(max(v_param + v_emp, 1e-16))
        else:
            diff_t = (mu1 - mu0)[trt_mask]
            est_val = float(np.mean(diff_t))
            xbar_t = np.mean(x_design[trt_mask], axis=0)
            v_param = float(xbar_t @ (m1_fit.cov_params() + m0_fit.cov_params()) @ xbar_t)
            v_emp = float(np.var(diff_t, ddof=1) / int(trt_mask.sum()))
            se_val = math.sqrt(max(v_param + v_emp, 1e-16))
        t_stat = est_val / se_val
        p_val = float(2.0 * stats.norm.sf(abs(t_stat)))
        crit = float(stats.norm.ppf(0.975))
        ci_lo, ci_hi = est_val - crit * se_val, est_val + crit * se_val
    else:  # aipw (ATE)
        m1_fit = sm.OLS(y_arr[trt_mask], x_design[trt_mask]).fit()
        m0_fit = sm.OLS(y_arr[ctrl_mask], x_design[ctrl_mask]).fit()
        mu1 = x_design @ np.asarray(m1_fit.params, dtype=np.float64)
        mu0 = x_design @ np.asarray(m0_fit.params, dtype=np.float64)
        psi = (
            (mu1 - mu0)
            + (t_arr / ps_clipped) * (y_arr - mu1)
            - ((1.0 - t_arr) / (1.0 - ps_clipped)) * (y_arr - mu0)
        )
        n_w = len(psi)
        est_val = float(np.mean(psi))
        se_val = float(math.sqrt(float(np.sum((psi - est_val) ** 2)) / (n_w * (n_w - 1))))
        t_stat = est_val / se_val if se_val > 0 else float("nan")
        p_val = float(2.0 * stats.norm.sf(abs(t_stat))) if se_val > 0 else float("nan")
        crit = float(stats.norm.ppf(0.975))
        ci_lo, ci_hi = est_val - crit * se_val, est_val + crit * se_val

    diag = {
        "dropped_missing_rows": dropped_missing,
        "common_support": {
            "ps_min": float(np.min(ps)),
            "ps_max": float(np.max(ps)),
            "outside_bounds": outside_support,
            "overlap_bounds": [lo_b, hi_b],
        },
        "balance": {
            "pre_max_abs_smd": pre_max_smd,
            "post_max_abs_smd": post_max_smd,
            "pre_smd": pre_smd,
        },
        **extra_diag,
    }
    res = EconometricResult(
        method=f"psm_{estimator}" if estimator != "nn_matching" else "psm_nn",
        estimand=estimand,
        library="statsmodels",
        library_version=_pkg_version("statsmodels"),
        model_class=f"PS_{estimator}",
        dependent=y,
        terms=[f"{estimand}({treat})"],
        estimates=[est_val],
        std_errors=[se_val],
        t_stats=[t_stat],
        p_values=[p_val],
        ci_low=[ci_lo],
        ci_high=[ci_hi],
        nobs=int(len(work)),
        sample_mask=mask,
        converged=converged,
        vcov_type=nn_vcov_label if estimator == "nn_matching" else ("Influence" if estimator == "aipw" else "HC1"),
        diagnostics=diag,
        warnings=warn_list,
        model=None,
    )
    res._verify_context = {"y": y, "treat": treat, "covariates": cov_cols, "estimator": estimator, "estimand": estimand, "unit": unit, "overlap_bounds": (lo_b, hi_b), "caliper_sd": caliper_sd, "used_mask": mask}
    return _maybe_cross_check(res, df, cross_check, "fit_psm_aipw")


def fit_discrete_count(
    df: pd.DataFrame,
    y: str,
    x: str | Sequence[str],
    *,
    controls: Sequence[str] | None = None,
    model_type: Literal["logit", "probit", "poisson", "ppml", "nb2", "mnlogit", "ordered_logit"] = "logit",
    fe: str | Sequence[str] | None = None,
    cluster: str | Sequence[str] | None = None,
    vcov: Literal["HC1", "nonrobust", "CRV1"] | None = None,
    compute_margeff: bool = True,
    maxiter: int = 200,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """离散选择与计数模型（Logit/Probit/Poisson/PPML/NB2/MNLogit/OrderedLogit）。"""
    import numpy as np
    import pandas as pd
    import statsmodels.api as sm

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _normalize_cols(df, [y], field="y")
    x_cols = _normalize_cols(df, x, field="x")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    fe_cols = _norm_opt_cols(df, fe, field="fe")
    cl_cols = _norm_opt_cols(df, cluster, field="cluster")
    if model_type not in ("logit", "probit", "poisson", "ppml", "nb2", "mnlogit", "ordered_logit"):
        raise EngineError("INVALID_ARGUMENT", f"不支持的 model_type：{model_type}", field="model_type")
    vcov_eff = ("nonrobust" if model_type == "ordered_logit" else "HC1") if vcov is None else vcov
    if vcov_eff not in ("HC1", "nonrobust", "CRV1"):
        raise EngineError("INVALID_ARGUMENT", "vcov 必须是 'HC1'、'nonrobust' 或 'CRV1'。", field="vcov")
    if vcov_eff == "CRV1" and not cl_cols:
        raise EngineError("INVALID_ARGUMENT", "vcov='CRV1' 时必须提供 cluster。", field="cluster")
    if vcov_eff != "CRV1" and cl_cols:
        raise EngineError("INVALID_ARGUMENT", "非 CRV1 口径不允许传入 cluster。", field="vcov")
    if fe_cols and model_type not in ("poisson", "ppml"):
        raise EngineError("INVALID_ARGUMENT", f"仅 poisson/ppml 支持高维固定效应吸收（当前={model_type}）。", field="fe")
    if not fe_cols and len(cl_cols) > 1:
        raise EngineError("INVALID_ARGUMENT", f"无固定效应的 {model_type} 仅支持单维 cluster。", field="cluster")
    if model_type == "ordered_logit" and (vcov_eff != "nonrobust" or cl_cols):
        raise EngineError("INVALID_ARGUMENT", "ordered_logit 当前仅支持 vcov='nonrobust'（不支持 HC1 或 CRV1 聚类）。", field="vcov")

    _check_disjoint([("y", [y]), ("x", x_cols), ("controls", ctrl_cols), ("fe", fe_cols)])
    regressors = [*x_cols, *ctrl_cols]
    _require_numeric_finite(df, regressors)
    if model_type != "mnlogit":
        _require_numeric_finite(df, [y])
    dc_fmap: dict[str, str] = {**{c: "cluster" for c in cl_cols}, **{c: "fe" for c in fe_cols}}
    dc_check_cols = [*fe_cols, *cl_cols]
    if model_type == "mnlogit":
        dc_fmap[y] = "y"
        dc_check_cols.append(y)
    _validate_categorical_fe_cluster_cols(df, dc_check_cols, field_map=dc_fmap)

    all_cols = list(dict.fromkeys([y, *regressors, *fe_cols, *cl_cols]))
    work, mask, dropped_missing = _complete_case(df, all_cols)
    diag: dict[str, Any] = {"dropped_missing_rows": dropped_missing}

    if fe_cols:
        import pyfixest as pf

        y_arr = work[y].to_numpy(dtype=np.float64)
        if bool((y_arr < 0.0).any()) or float(np.max(y_arr)) <= 0.0 or work[y].nunique() < 2:
            raise EngineError("INVALID_ARGUMENT", "Poisson/PPML 要求非负且存在正变异的因变量。", field="y")
        abs_dc, kept_dc = _detect_fe_absorbed_cols(work, regressors, fe_cols)
        if not kept_dc:
            raise EngineError(
                "DATA_COLLINEARITY",
                "固定效应计数模型中所有自变量均被固定效应完全吸收（无有效组内变异）。",
                field="x",
            )
        if abs_dc:
            raise EngineError(
                "DATA_COLLINEARITY",
                f"固定效应计数模型存在被固定效应完全吸收的自变量：{', '.join(abs_dc)}。",
                field="x",
            )
        aliases, inverse = _build_aliases(all_cols)
        pwork = work[all_cols].copy(deep=True)
        pwork["_ks_orig_pos"] = np.flatnonzero(mask)
        pwork = pwork.reset_index(drop=True).rename(columns=aliases)
        _coerce_categorical_fe_cluster_dtypes(pwork, [aliases[c] for c in (*fe_cols, *cl_cols)])
        fml = f"{aliases[y]} ~ {' + '.join(aliases[c] for c in regressors)} | {' + '.join(aliases[c] for c in fe_cols)}"
        vcov_arg: Any = {"CRV1": " + ".join(aliases[c] for c in cl_cols)} if cl_cols else ("hetero" if vcov_eff == "HC1" else "iid")
        try:
            mod = pf.fepois(fml, pwork, vcov=vcov_arg, copy_data=True, store_data=True, lean=False)
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError(
                    "DATA_COLLINEARITY",
                    f"固定效应计数模型存在完全共线性或秩亏：{exc}",
                    field="x",
                ) from exc
            raise
        used_positions = mod._data["_ks_orig_pos"].tolist()
        eff_mask = _sample_mask_from_positions(len(df), used_positions)
        diag["zero_share"] = float(np.mean(y_arr == 0.0))
        diag["scale"] = "log_rate"
        res = _extract_pyfixest_result(
            mod,
            method=model_type,
            estimand="Coefficient",
            dependent=y,
            inverse=inverse,
            sample_mask=eff_mask,
            fixed_effects=fe_cols,
            cluster_cols=cl_cols,
            dropped_missing_rows=dropped_missing,
            diagnostics=diag,
        )
        res.diagnostics["irr"] = {t: (float(math.exp(b)) if abs(b) < 700.0 else float("inf")) for t, b in zip(res.terms, res.estimates)}
        res.diagnostics["irr_ci"] = {
            t: [float(math.exp(lo)), float(math.exp(hi))]
            for t, lo, hi in zip(res.terms, res.ci_low, res.ci_high)
            if lo is not None and hi is not None and abs(lo) < 700.0 and abs(hi) < 700.0
        }
    else:
        exog_df = sm.add_constant(work[regressors].astype(np.float64), has_constant="add")
        if model_type != "ordered_logit":
            _check_design_full_rank(exog_df.to_numpy(dtype=np.float64), label="离散/计数设计矩阵")
        else:
            _check_design_full_rank(work[regressors].to_numpy(dtype=np.float64), label="有序选择设计矩阵")

        cov_kw: dict[str, Any] = {}
        if vcov_eff == "CRV1":
            grp = pd.factorize(work[cl_cols[0]], sort=False)[0]
            if int(grp.max()) + 1 < 2:
                raise EngineError("INVALID_ARGUMENT", "聚类变量至少需要 2 个簇。", field="cluster")
            fit_cov = "cluster"
            cov_kw = {"groups": grp}
            cl_counts = {cl_cols[0]: int(grp.max()) + 1}
        else:
            fit_cov = vcov_eff
            cl_counts = {}

        fit_kw: dict[str, Any] = {"maxiter": maxiter, "cov_type": fit_cov}
        if cov_kw:
            fit_kw["cov_kwds"] = cov_kw

        if model_type in ("logit", "probit"):
            y_arr = work[y].to_numpy(dtype=np.float64)
            if set(np.unique(y_arr).tolist()) != {0.0, 1.0}:
                raise EngineError("INVALID_ARGUMENT", f"{model_type} 要求因变量严格取值为 0/1 且两类均存在。", field="y")
            sm_cls = sm.Logit if model_type == "logit" else sm.Probit
            fit = sm_cls(y_arr, exog_df).fit(disp=False, **fit_kw)
            converged = bool(getattr(fit, "mle_retvals", {}).get("converged", True))
            if compute_margeff:
                mfx = fit.get_margeff(at="overall")
                diag["ame"] = {
                    str(n): {"dy_dx": float(e), "se": float(s), "p_value": float(p)}
                    for n, e, s, p in zip(regressors, mfx.margeff, mfx.margeff_se, mfx.pvalues)
                }
            diag["scale"] = "log_odds" if model_type == "logit" else "probit_index"
            res = _extract_statsmodels_result(
                fit,
                method=model_type,
                estimand="Coefficient",
                dependent=y,
                terms=["const", *regressors],
                sample_mask=mask,
                cluster_cols=cl_cols,
                cluster_counts=cl_counts,
                vcov_type=vcov_eff,
                dropped_missing_rows=dropped_missing,
                diagnostics=diag,
                converged=converged,
            )
        elif model_type in ("poisson", "ppml"):
            y_arr = work[y].to_numpy(dtype=np.float64)
            if bool((y_arr < 0.0).any()) or float(np.max(y_arr)) <= 0.0 or work[y].nunique() < 2:
                raise EngineError("INVALID_ARGUMENT", "Poisson/PPML 要求非负且存在正变异的因变量。", field="y")
            fit = sm.GLM(y_arr, exog_df, family=sm.families.Poisson()).fit(**fit_kw)
            converged = bool(getattr(fit, "converged", True))
            diag["zero_share"] = float(np.mean(y_arr == 0.0))
            diag["scale"] = "log_rate"
            diag["irr"] = {str(n): float(math.exp(float(b))) for n, b in zip(["const", *regressors], fit.params)}
            res = _extract_statsmodels_result(
                fit,
                method=model_type,
                estimand="Coefficient",
                dependent=y,
                terms=["const", *regressors],
                sample_mask=mask,
                cluster_cols=cl_cols,
                cluster_counts=cl_counts,
                vcov_type=vcov_eff,
                dropped_missing_rows=dropped_missing,
                diagnostics=diag,
                converged=converged,
            )
        elif model_type == "nb2":
            y_arr = work[y].to_numpy(dtype=np.float64)
            if bool((y_arr < 0.0).any()) or not bool(np.all(np.mod(y_arr, 1.0) == 0.0)):
                raise EngineError("INVALID_ARGUMENT", "NB2 要求非负整数计数因变量。", field="y")
            if set(np.unique(y_arr).tolist()).issubset({0.0, 1.0}):
                raise EngineError("INVALID_ARGUMENT", "因变量仅有 0/1 取值，不适用 NB2 计数模型。", field="y")
            fit = sm.NegativeBinomial(y_arr, exog_df, loglike_method="nb2").fit(disp=False, gtol=2e-6, **fit_kw)
            converged = bool(getattr(fit, "mle_retvals", {}).get("converged", True))
            terms_nb = list(exog_df.columns)
            alpha_val = float(fit.params["alpha"]) if "alpha" in fit.params.index else float(fit.params.iloc[-1])
            diag["alpha"] = alpha_val
            diag["scale"] = "log_rate"
            diag["irr"] = {str(n): float(math.exp(float(fit.params[n]))) for n in terms_nb}
            # 提取与 exog 同维的主系数（不含 alpha）
            bse = np.asarray(fit.bse[terms_nb], dtype=float)
            est = np.asarray(fit.params[terms_nb], dtype=float)
            tv = np.asarray(fit.tvalues[terms_nb], dtype=float)
            pv = np.asarray(fit.pvalues[terms_nb], dtype=float)
            ci_df = fit.conf_int().loc[terms_nb]
            res = EconometricResult(
                method="nb2",
                estimand="Coefficient",
                library="statsmodels",
                library_version=_pkg_version("statsmodels"),
                model_class=type(fit.model).__name__,
                dependent=y,
                terms=terms_nb,
                estimates=[float(v) for v in est],
                std_errors=[float(v) for v in bse],
                t_stats=[float(v) for v in tv],
                p_values=[float(v) for v in pv],
                ci_low=[float(v) for v in ci_df.iloc[:, 0]],
                ci_high=[float(v) for v in ci_df.iloc[:, 1]],
                nobs=int(fit.nobs),
                sample_mask=mask,
                converged=converged,
                clusters={"variables": list(cl_cols), "counts": cl_counts, "note": None} if cl_cols else {"variables": [], "counts": {}, "note": "非聚类标准误"},
                vcov_matrix=np.asarray(fit.cov_params().loc[terms_nb, terms_nb], dtype=float).tolist(),
                vcov_type=vcov_eff,
                diagnostics=diag,
                model=fit,
            )
        elif model_type == "mnlogit":
            y_s = work[y]
            if isinstance(y_s.dtype, pd.CategoricalDtype):
                y_s = y_s.cat.remove_unused_categories()
                n_cats = len(y_s.cat.categories)
            else:
                if pd.api.types.is_float_dtype(y_s.dtype):
                    arr_f = y_s.to_numpy(dtype=np.float64)
                    if not bool(np.all(np.mod(arr_f, 1.0) == 0.0)):
                        raise EngineError("INVALID_ARGUMENT", "MNLogit 要求离散类别因变量，不支持非整数连续浮点。", field="y")
                n_cats = int(y_s.nunique())
            if not (2 <= n_cats <= 20):
                raise EngineError("INVALID_ARGUMENT", f"MNLogit 要求 2..20 个离散类别（当前={n_cats}）。", field="y")
            fit = sm.MNLogit(y_s, exog_df).fit(disp=False, **fit_kw)
            converged = bool(getattr(fit, "mle_retvals", {}).get("converged", True))
            from .save_result import _statsmodels_2d_labels

            p_arr = np.asarray(fit.params, dtype=float)
            k_exog, n_eq = p_arr.shape
            terms_2d, _ = _statsmodels_2d_labels(fit, k_exog, n_eq)
            diag["scale"] = "log_relative_risk"
            diag["rrr"] = {t: float(math.exp(float(b))) for t, b in zip(terms_2d, p_arr.T.ravel())}
            res = _extract_statsmodels_result(
                fit,
                method="mnlogit",
                estimand="Coefficient",
                dependent=y,
                terms=terms_2d,
                sample_mask=mask,
                cluster_cols=cl_cols,
                cluster_counts=cl_counts,
                vcov_type=vcov_eff,
                dropped_missing_rows=dropped_missing,
                diagnostics=diag,
                converged=converged,
            )
        else:  # ordered_logit
            from statsmodels.miscmodels.ordinal_model import OrderedModel

            y_arr = work[y].to_numpy(dtype=np.float64)
            if not bool(np.all(np.mod(y_arr, 1.0) == 0.0)) or int(work[y].nunique()) < 3:
                raise EngineError("INVALID_ARGUMENT", "ordered_logit 要求至少 3 个有序整数类别。", field="y")
            fit = OrderedModel(work[y].astype(np.int64), work[regressors].astype(np.float64), distr="logit").fit(
                method="bfgs", disp=False, maxiter=maxiter, gtol=1e-7
            )
            converged = bool(getattr(fit, "mle_retvals", {}).get("converged", True))
            terms_ord = [str(n) for n in fit.params.index]
            diag["scale"] = "ordered_log_odds"
            res = _extract_statsmodels_result(
                fit,
                method="ordered_logit",
                estimand="Coefficient",
                dependent=y,
                terms=terms_ord,
                sample_mask=mask,
                cluster_cols=[],
                cluster_counts={},
                vcov_type=vcov_eff,
                dropped_missing_rows=dropped_missing,
                diagnostics=diag,
                converged=converged,
            )

    res._verify_context = {"y": y, "regressors": regressors, "model_type": model_type, "fe": fe_cols, "vcov": vcov_eff, "cluster": cl_cols, "used_mask": res.sample_mask}
    return _maybe_cross_check(res, df, cross_check, "fit_discrete_count")


def fit_panel(
    df: pd.DataFrame,
    y: str,
    x: str | Sequence[str],
    *,
    entity: str,
    time: str,
    controls: Sequence[str] | None = None,
    model_type: Literal["fe", "re", "fd"] = "fe",
    entity_effects: bool = True,
    time_effects: bool = False,
    cov_type: Literal["clustered", "robust", "unadjusted"] = "clustered",
    cluster_entity: bool = True,
    cluster_time: bool = False,
    add_constant: bool | None = None,
    hausman: bool = False,
    flow: Any = None,
    cross_check: bool = False,
) -> EconometricResult:
    """经典面板模型（FE / 随机效应 RE / 一阶差分 FD + 稳健正定投影 Hausman 检验）。"""
    import numpy as np
    import pandas as pd
    import statsmodels.api as sm
    from linearmodels.panel import FirstDifferenceOLS, PanelOLS, RandomEffects
    from scipy.stats import chi2

    _validate_df(df)
    _check_flow(df, flow)
    _validate_col_name(y, "y")
    _validate_col_name(entity, "entity")
    _validate_col_name(time, "time")
    x_cols = _normalize_cols(df, x, field="x")
    ctrl_cols = _norm_opt_cols(df, controls, field="controls")
    if model_type not in ("fe", "re", "fd"):
        raise EngineError("INVALID_ARGUMENT", "model_type 必须是 'fe'、're' 或 'fd'。", field="model_type")
    if add_constant is not None and type(add_constant) is not bool:
        raise EngineError("INVALID_ARGUMENT", "add_constant 必须是布尔值或 None。", field="add_constant")
    if model_type == "fd" and add_constant is True:
        raise EngineError("INVALID_ARGUMENT", "一阶差分模型（model_type='fd'）不支持常数项（add_constant=True）。", field="add_constant")
    if hausman and model_type == "fd":
        raise EngineError("INVALID_ARGUMENT", "Hausman 检验仅对比 FE 与 RE，不支持 model_type='fd'。", field="hausman")
    if cov_type not in ("clustered", "robust", "unadjusted"):
        raise EngineError("INVALID_ARGUMENT", "cov_type 必须是 'clustered'、'robust' 或 'unadjusted'。", field="cov_type")

    _check_disjoint([("y", [y]), ("x", x_cols), ("controls", ctrl_cols), ("entity", [entity]), ("time", [time])])
    regressors = [*x_cols, *ctrl_cols]
    _require_numeric_finite(df, [y, *regressors])
    _validate_categorical_fe_cluster_cols(df, [entity, time], field_map={entity: "entity", time: "time"})
    time_coerce_kind = _classify_panel_time_col(df[time], time)
    all_cols = list(dict.fromkeys([y, *regressors, entity, time]))
    work, mask, dropped_missing = _complete_case(df, all_cols)
    if time_coerce_kind == "numeric":
        try:
            work[time] = pd.to_numeric(work[time], errors="raise")
        except (TypeError, ValueError) as exc:
            raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time} 无法转换为数值类型：{exc}", field="time") from exc
        if not pd.api.types.is_numeric_dtype(work[time].dtype) or pd.api.types.is_bool_dtype(work[time].dtype):
            raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time} 无法转换为有效数值类型。", field="time")
    elif time_coerce_kind == "date":
        try:
            work[time] = pd.to_datetime(work[time], errors="raise")
        except (TypeError, ValueError) as exc:
            raise EngineError("INVALID_ARGUMENT", f"面板时间列 {time} 无法转换为日期时间类型：{exc}", field="time") from exc

    if bool(work.duplicated(subset=[entity, time]).any()):
        raise EngineError("DATA_PANEL_KEY_NOT_UNIQUE", f"面板索引 ({entity}, {time}) 存在重复观测。", field="entity")
    if work[entity].nunique() < 2:
        raise EngineError("INVALID_ARGUMENT", "面板实体数至少需要 2 个。", field="entity")
    if model_type in ("fe", "fd") and work[time].nunique() < 2:
        raise EngineError("INVALID_ARGUMENT", "FE/FD 模型至少需要 2 个时期。", field="time")

    swork = work.copy(deep=True)
    orig_pos_col = _fresh_internal_col(swork, "_ks_orig_pos")
    swork[orig_pos_col] = np.flatnonzero(mask)
    swork = swork.sort_values([entity, time], kind="mergesort")
    ent_idx_col = _fresh_internal_col(swork, "_ks_ent_idx")
    swork[ent_idx_col] = pd.factorize(swork[entity], sort=False)[0].astype(np.int64)
    pwork = swork.sort_values([time, ent_idx_col], kind="mergesort").set_index([ent_idx_col, time], drop=False)
    y_s = pwork[y].astype(np.float64)
    fit_regs = list(regressors)
    if model_type == "fe":
        fe_main_cols = ([entity] if entity_effects else []) + ([time] if time_effects else [])
        _, fit_regs = _detect_fe_absorbed_cols(swork, regressors, fe_main_cols)
        if not fit_regs:
            raise EngineError("DATA_COLLINEARITY", "面板固定效应模型中所有自变量均被固定效应完全吸收（无有效组内变异）。", field="x")
    elif model_type == "re" and time_effects:
        _, fit_regs = _detect_fe_absorbed_cols(swork, regressors, [time])
        if not fit_regs:
            raise EngineError("DATA_COLLINEARITY", "面板随机效应模型中所有自变量均被时间固定效应完全吸收（无有效组内变异）。", field="x")
    x_df = pwork[fit_regs].astype(np.float64)
    use_const = (model_type == "re") if add_constant is None else bool(add_constant)
    if use_const:
        x_df = sm.add_constant(x_df, has_constant="add")
    if model_type == "re" and time_effects:
        t_dum_main = _build_re_time_dummies(pwork[time], list(x_df.columns), time_col=time, drop_first=use_const)
        if t_dum_main.shape[1] > 0:
            x_df = pd.concat([x_df, t_dum_main], axis=1)

    if model_type == "fd":
        time_rank = swork[time].rank(method="dense").astype(np.float64)
        n_consec_pairs = int((time_rank.groupby(swork[entity], sort=False, observed=True).diff() == 1.0).fillna(False).sum())
        if n_consec_pairs == 0:
            raise EngineError("INVALID_ARGUMENT", "一阶差分模型（model_type='fd'）在相邻时期上没有任何有效连续观测对（连续差分样本数为 0）。", field="time")
        if n_consec_pairs <= len(fit_regs):
            raise EngineError("INVALID_ARGUMENT", f"一阶差分模型（model_type='fd'）有效连续差分观测数({n_consec_pairs})必须严格大于自变量个数({len(fit_regs)})。", field="time")

    cluster_entity_eff = bool(cluster_entity)
    cluster_time_eff = bool(cluster_time)
    if cov_type == "clustered" and not cluster_entity_eff and not cluster_time_eff:
        raise EngineError("INVALID_ARGUMENT", "cov_type='clustered' 时必须至少启用 cluster_entity 或 cluster_time。", field="cluster_entity")
    if cov_type == "clustered" and cluster_time_eff and model_type != "fd" and work[time].nunique() < 2:
        raise EngineError("INVALID_ARGUMENT", "面板时间聚类簇数不足（<2），无法按时间聚类。", field="cluster_time")
    fit_kw: dict[str, Any] = {"cov_type": cov_type}
    fd_custom_cluster = model_type == "fd" and cov_type == "clustered" and cluster_time_eff
    if cov_type == "clustered":
        if fd_custom_cluster:
            fit_kw = {"cov_type": "unadjusted"}
        else:
            fit_kw["cluster_entity"] = cluster_entity_eff
            if model_type != "fd":
                fit_kw["cluster_time"] = cluster_time_eff

    try:
        if model_type == "fe":
            mod = PanelOLS(y_s, x_df, entity_effects=entity_effects, time_effects=time_effects, drop_absorbed=True, check_rank=True)
        elif model_type == "re":
            mod = RandomEffects(y_s, x_df)
            n_ent_re, n_k_re = int(work[entity].nunique()), int(x_df.shape[1])
            if n_ent_re <= n_k_re or len(pwork) - n_ent_re - n_k_re + 1 <= 0:
                raise EngineError("INVALID_ARGUMENT", f"随机效应模型自由度不足（实体数 N={n_ent_re}，含截距与时间效应列数={n_k_re}，观测数={len(pwork)}），请改用 model_type='fe' 或设置 time_effects=False。", field="entity")
        else:
            mod = FirstDifferenceOLS(y_s, x_df)
            if cov_type == "clustered":
                y_fd_chk = mod.dependent.first_difference()
                if cluster_entity_eff and int(np.unique(y_fd_chk.entity_ids).size) < 2:
                    raise EngineError("INVALID_ARGUMENT", "一阶差分后有效实体聚类簇数不足（<2），无法按实体聚类。", field="cluster_entity")
                if cluster_time_eff and int(np.unique(y_fd_chk.time_ids).size) < 2:
                    raise EngineError("INVALID_ARGUMENT", "一阶差分后有效时间聚类簇数不足（<2），无法按时间聚类。", field="cluster_time")

        lm_fit = mod.fit(**fit_kw)
        lm_fit.conf_int()
    except (ValueError, np.linalg.LinAlgError) as exc:
        if isinstance(exc, np.linalg.LinAlgError) or _is_rank_or_collinearity_value_error(exc):
            raise EngineError("DATA_COLLINEARITY", f"面板模型存在完全共线性或设计矩阵秩亏：{exc}", field="x") from exc
        raise
    if model_type == "fe" and not [t for t in lm_fit.params.index if t not in ("Intercept", "const")]:
        raise EngineError("DATA_COLLINEARITY", "面板固定效应模型中所有解释变量均被固定效应完全吸收。", field="x")
    diag: dict[str, Any] = {"dropped_missing_rows": dropped_missing}

    if hausman:
        fe_h_cols = [entity] + ([time] if time_effects else [])
        _, fe_h_kept = _detect_fe_absorbed_cols(swork, regressors, fe_h_cols)
        if not fe_h_kept:
            raise EngineError("DATA_COLLINEARITY", "面板模型 Hausman 检验存在完全共线性或所有自变量均被固定效应完全吸收。", field="x")
        try:
            fe_h = PanelOLS(y_s, pwork[fe_h_kept].astype(np.float64), entity_effects=True, time_effects=time_effects, drop_absorbed=True, check_rank=True).fit(cov_type="unadjusted")
            if not [t for t in fe_h.params.index if t not in ("Intercept", "const")]:
                raise EngineError("DATA_COLLINEARITY", "面板模型 Hausman 检验中所有解释变量均被固定效应完全吸收。", field="x")
            re_cols = regressors
            if time_effects:
                _, re_cols = _detect_fe_absorbed_cols(swork, regressors, [time])
            re_x = sm.add_constant(pwork[re_cols].astype(np.float64), has_constant="add")
            if time_effects:
                t_dum = _build_re_time_dummies(pwork[time], list(re_x.columns), time_col=time, drop_first=True)
                if t_dum.shape[1] > 0:
                    re_x = pd.concat([re_x, t_dum], axis=1)
            n_ent_h, n_k_h = int(work[entity].nunique()), int(re_x.shape[1])
            re_h = None if (n_ent_h <= n_k_h or len(pwork) - n_ent_h - n_k_h + 1 <= 0) else RandomEffects(y_s, re_x).fit(cov_type="unadjusted")
        except ValueError as exc:
            if _is_rank_or_collinearity_value_error(exc):
                raise EngineError("DATA_COLLINEARITY", f"面板模型 Hausman 检验存在完全共线性或变量被完全吸收：{exc}", field="x") from exc
            raise
        common = [c for c in regressors if re_h is not None and c in fe_h.params.index and c in re_h.params.index]
        if common:
            diff_b = (fe_h.params[common] - re_h.params[common]).to_numpy(dtype=np.float64)
            fe_cov = fe_h.cov.loc[common, common].to_numpy(dtype=np.float64)
            re_cov = re_h.cov.loc[common, common].to_numpy(dtype=np.float64)
            v_diff = 0.5 * ((fe_cov - re_cov) + (fe_cov - re_cov).T)
            scale = np.sqrt(np.maximum.reduce([np.abs(np.diag(fe_cov)), np.abs(np.diag(re_cov)), np.abs(np.diag(v_diff))]))
            scale = np.where(scale > 0.0, scale, 1.0)
            v_norm = v_diff / np.outer(scale, scale)
            d_norm = diff_b / scale
            eigvals, eigvecs = np.linalg.eigh(v_norm)
            max_eig = float(np.max(eigvals)) if eigvals.size else 0.0
            pos = eigvals > 1e-12 * max(1.0, max_eig)
            if bool(pos.any()):
                proj = eigvecs[:, pos].T @ d_norm
                h_stat = float(np.sum((proj * proj) / eigvals[pos]))
                h_df = int(pos.sum())
                diag["hausman"] = {"applicable": True, "statistic": h_stat, "df": h_df, "p_value": float(1.0 - chi2.cdf(h_stat, h_df))}
            else:
                diag["hausman"] = {"applicable": False, "statistic": None, "df": 0, "p_value": None, "reason": "V_FE - V_RE 非正定"}
        else:
            diag["hausman"] = {"applicable": False, "statistic": None, "df": 0, "p_value": None, "reason": "实体数不足以估计 RE 组间方差" if re_h is None else "FE 与 RE 无共同可比斜率"}

    terms = [str(n) for n in lm_fit.params.index]
    if model_type == "fe" or (model_type == "re" and time_effects):
        dropped_p = [r for r in regressors if r not in terms]
        if model_type == "fe" or dropped_p:
            diag["dropped_collinear"] = dropped_p
    fe_list = ([entity] if (model_type == "fe" and entity_effects) else []) + ([time] if (model_type in ("fe", "re") and time_effects) else [])
    cl_vars = [entity] if cov_type == "clustered" and cluster_entity_eff else []
    if cov_type == "clustered" and cluster_time_eff:
        cl_vars.append(time)
    if model_type == "fd":
        fd_kept = pwork.loc[lm_fit.resids.index]
        eff_mask = _sample_mask_from_positions(len(df), [int(v) for v in fd_kept[orig_pos_col].tolist()])
        cl_counts = {c: int(fd_kept[c].nunique()) for c in cl_vars}
    else:
        eff_mask = mask
        cl_counts = {c: int(work[c].nunique()) for c in cl_vars}

    vcov_ov: Any = None
    vcov_type_ov: str | None = None
    if fd_custom_cluster:
        from linearmodels.panel.covariance import ClusteredCovariance as _PanelClusteredCov

        y_fd = mod.dependent.first_difference()
        x_fd = mod.exog.first_difference()
        cl_arr = np.column_stack([y_fd.entity_ids, y_fd.time_ids]) if cluster_entity_eff else y_fd.time_ids
        vcov_ov = np.asarray(
            _PanelClusteredCov(y_fd.values2d, x_fd.values2d, lm_fit.params.to_numpy(dtype=np.float64)[:, None], y_fd.entity_ids, y_fd.time_ids, debiased=True, clusters=cl_arr).cov,
            dtype=np.float64,
        )
        vcov_type_ov = "Clustered"
    res = _build_linearmodels_result(
        lm_fit, method=f"panel_{model_type}", estimand="Coefficient", dependent=y, sample_mask=eff_mask,
        fixed_effects=fe_list, cluster_cols=cl_vars, cluster_counts=cl_counts, diagnostics=diag,
        vcov_override=vcov_ov, vcov_type_override=vcov_type_ov, include_r2_within=True,
    )
    res._verify_context = {"y": y, "regressors": regressors, "entity": entity, "time": time, "time_coerce_kind": time_coerce_kind, "model_type": model_type, "entity_effects": entity_effects, "time_effects": time_effects, "cov_type": cov_type, "add_constant": use_const, "used_mask": mask}
    return _maybe_cross_check(res, df, cross_check, "fit_panel")


def cluster_wald_f(
    model: Any,
    terms: Sequence[str],
    n_clusters: int | None = None,
) -> dict[str, Any]:
    """兼容原生 pf.feols 与 EconometricResult 的聚类联合 Wald F(q, G-1) 与 chi2(q) 检验。"""
    if isinstance(model, EconometricResult):
        import numpy as np
        from .staggered_did import _need, _wald_from_parts

        _need(
            isinstance(terms, Sequence) and not isinstance(terms, (str, bytes)) and len(terms) >= 1,
            "terms 必须是非空系数名序列。",
            "terms",
        )
        term_list = list(terms)
        _need(all(isinstance(t, str) and bool(t) for t in term_list), "terms 只能包含非空字符串。", "terms")
        _need(len(set(term_list)) == len(term_list), "terms 不能包含重复系数名。", "terms")
        if model.vcov_matrix is None:
            raise EngineError("INVALID_ARGUMENT", "EconometricResult 缺少 vcov_matrix。", field="model")
        name_to_idx = {n: i for i, n in enumerate(model.terms)}
        missing = [t for t in term_list if t not in name_to_idx]
        if missing:
            raise EngineError("INVALID_ARGUMENT", f"结果中不存在待检验系数：{'、'.join(missing)}", field="terms")
        idx = [name_to_idx[t] for t in term_list]
        beta_s = np.asarray([model.estimates[i] for i in idx], dtype=np.float64)
        v_mat = np.asarray(model.vcov_matrix, dtype=np.float64)
        v_ss = v_mat[np.ix_(idx, idx)]
        resolved_g: int | None = None
        if n_clusters is not None:
            _need(type(n_clusters) is int and n_clusters >= 2, "n_clusters 必须是大于等于 2 的整数。", "n_clusters")
            resolved_g = n_clusters
            df_denom: float | int = resolved_g - 1
        else:
            counts = [int(v) for v in (model.clusters.get("counts") or {}).values() if v is not None and int(v) >= 2]
            if counts:
                resolved_g = min(counts)
                df_denom = resolved_g - 1
            else:
                raw_df = model.df.get("t_dist") or model.df.get("resid")
                _need(raw_df is not None and float(raw_df) > 0.0, "无法获取聚类数 G 或自由度，请传入 n_clusters。", "n_clusters")
                df_denom = float(raw_df)
        return _wald_from_parts(beta_s, v_ss, df_denom=df_denom, terms=term_list, n_clusters=resolved_g)

    from .staggered_did import cluster_wald_f as _base_cluster_wald_f

    return _base_cluster_wald_f(model, terms, n_clusters=n_clusters)


def _sa_is_never_treated(val: Any) -> bool:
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


def _format_mnlogit_alt_label(val: Any) -> str:
    import numpy as np

    if isinstance(val, (bool, np.bool_)):
        return str(int(val))
    if isinstance(val, (int, float, np.integer, np.floating)):
        f_val = float(val)
        if math.isfinite(f_val) and f_val.is_integer():
            return str(int(f_val))
    return str(val)


def _weighted_fe_project(
    mat: np.ndarray,
    frame: Any,
    fe_cols: list[str],
    w_v: np.ndarray,
) -> tuple[np.ndarray, int, int, bool]:
    import numpy as np
    import pandas as pd
    from scipy import sparse
    from scipy.sparse import csgraph, linalg as spla

    n_obs = len(frame)
    fe_groups = [pd.factorize(frame[c], sort=False)[0] for c in fe_cols]
    if any(int(g.min()) < 0 for g in fe_groups):
        return mat, 0, 1, False
    fe_levels = [int(g.max()) + 1 for g in fe_groups]

    if len(fe_cols) == 1:
        g0, l0 = fe_groups[0], fe_levels[0]
        w_sum = np.bincount(g0, weights=w_v, minlength=l0).astype(np.float64)
        if not bool((w_sum > 0.0).all()):
            return mat, 0, 1, False
        out = mat.copy()
        for j in range(mat.shape[1]):
            g_mean = np.bincount(g0, weights=w_v * mat[:, j], minlength=l0) / w_sum
            out[:, j] = mat[:, j] - g_mean[g0]
        return out, l0, 1, True

    sw = np.sqrt(w_v)
    if len(fe_cols) == 2:
        g0, g1 = fe_groups[0], fe_groups[1]
        l0, l1 = fe_levels[0], fe_levels[1]
        adj = sparse.csr_matrix(
            (np.ones(n_obs, dtype=np.float64), (g0, l0 + g1)),
            shape=(l0 + l1, l0 + l1),
        )
        n_comp, comp = csgraph.connected_components(adj + adj.T, directed=False)
        drop_nodes: set[int] = set()
        seen_comp: set[int] = set()
        for node_idx, cid in enumerate(comp):
            c_int = int(cid)
            if c_int not in seen_comp:
                seen_comp.add(c_int)
                drop_nodes.add(int(node_idx))
        keep_nodes = np.array([i for i in range(l0 + l1) if i not in drop_nodes], dtype=np.int64)
        rows_idx = np.concatenate([np.arange(n_obs, dtype=np.int64), np.arange(n_obs, dtype=np.int64)])
        cols_idx = np.concatenate([g0.astype(np.int64), l0 + g1.astype(np.int64)])
        d_all = sparse.csc_matrix((np.ones(2 * n_obs, dtype=np.float64), (rows_idx, cols_idx)), shape=(n_obs, l0 + l1))
        d_red = d_all[:, keep_nodes]
        wd = d_red.multiply(sw[:, None]).tocsc()
        try:
            lu = spla.splu((wd.T @ wd).tocsc())
            alpha = lu.solve(np.asarray(wd.T @ (mat * sw[:, None]), dtype=np.float64))
        except (RuntimeError, ValueError):
            return mat, 0, int(n_comp), False
        out = mat - d_red @ alpha
        rank_d = int(l0 + l1 - n_comp)
        return np.asarray(out, dtype=np.float64), rank_d, int(n_comp), bool(np.isfinite(out).all())

    # >= 3 维 FE：稀疏带权 LSQR 投影
    blocks = []
    for g, lvl in zip(fe_groups, fe_levels):
        blocks.append(sparse.csc_matrix((np.ones(n_obs, dtype=np.float64), (np.arange(n_obs), g)), shape=(n_obs, lvl)))
    d_full = sparse.hstack(blocks, format="csc")
    wd = d_full.multiply(sw[:, None]).tocsc()
    out = np.empty_like(mat, dtype=np.float64)
    for j in range(mat.shape[1]):
        alpha_j = spla.lsqr(wd, mat[:, j] * sw, atol=1e-13, btol=1e-13, iter_lim=max(5000, n_obs * 2))[0]
        out[:, j] = mat[:, j] - d_full @ alpha_j
    rank_d = sum(fe_levels) - len(fe_levels) + 1
    return out, int(rank_d), 1, bool(np.isfinite(out).all())


def _detect_fe_absorbed_cols(
    frame: Any,
    regressors: list[str],
    fe_cols: list[str],
    *,
    w_col: str | None = None,
    rel_tol: float = 1e-10,
) -> tuple[list[str], list[str]]:
    """通过列尺度归一化后的固定效应正交投影，精确识别被完全吸收的回归列（防 1-ULP 残差误放行）。"""
    import numpy as np

    if not fe_cols or not regressors:
        return [], list(regressors)
    n_obs = len(frame)
    x_mat = frame[regressors].to_numpy(dtype=np.float64)
    w_v = frame[w_col].to_numpy(dtype=np.float64) if w_col else np.ones(n_obs, dtype=np.float64)
    sw = np.sqrt(w_v)
    col_max = np.max(np.abs(x_mat), axis=0)
    safe_scale = np.where(col_max > 0.0, col_max, 1.0)
    x_scaled = x_mat / safe_scale
    x_proj_s, _, _, ok = _weighted_fe_project(x_scaled, frame, fe_cols, w_v)
    if not ok:
        raise EngineError(
            "DATA_COLLINEARITY",
            "固定效应投影失败（存在奇异权重或无效分组）。",
            field="x",
        )
    absorbed: list[str] = []
    kept: list[str] = []
    for j, col in enumerate(regressors):
        raw_norm = float(np.linalg.norm(x_scaled[:, j] * sw))
        if raw_norm == 0.0:
            absorbed.append(col)
            continue
        proj_norm = float(np.linalg.norm(x_proj_s[:, j] * sw))
        if (not math.isfinite(proj_norm)) or (proj_norm / raw_norm <= rel_tol):
            absorbed.append(col)
        else:
            kept.append(col)
    return absorbed, kept


def _cgm_cluster_se(
    frame: Any,
    cl_cols: list[str],
    scores_q: Any,
    r_mat: Any,
    *,
    n_obs: int,
    df_k: int,
    mode: str,
) -> Any:
    import numpy as np
    import pandas as pd
    from scipy import linalg as la

    k_eff = scores_q.shape[1]
    cl_arrs = [pd.factorize(frame[c], sort=False)[0] for c in cl_cols]
    if len(cl_arrs) == 2:
        lc1 = int(cl_arrs[1].max()) + 1
        _, cl01 = np.unique(cl_arrs[0].astype(np.int64) * lc1 + cl_arrs[1].astype(np.int64), return_inverse=True)
        ev_cl = [(cl_arrs[0], 1.0), (cl_arrs[1], 1.0), (cl01, -1.0)]
    else:
        ev_cl = [(cl_arrs[0], 1.0)]
    g_counts = [int(g.max()) + 1 for g, _ in ev_cl]
    if min(g_counts[: len(cl_cols)]) < 2 or n_obs <= df_k:
        return None
    k_fac = (n_obs - 1.0) / (n_obs - df_k)
    g_min = min(g_counts)
    cov_mat = np.zeros((k_eff, k_eff), dtype=np.float64)
    for (g_arr, sgn), gi in zip(ev_cl, g_counts):
        if mode == "pyfixest":
            fac = sgn * k_fac * (g_min / (g_min - 1.0))
        elif mode == "linearmodels_debiased":
            fac = sgn * k_fac * (gi / max(1.0, gi - 1.0))
        else:
            fac = sgn
        csum = np.zeros((gi, k_eff), dtype=np.float64)
        np.add.at(csum, g_arr, scores_q)
        a_cl = la.solve_triangular(r_mat, csum.T, lower=False)
        cov_mat += fac * (a_cl @ a_cl.T)
    if len(cl_cols) >= 2:
        cov_mat, _, _ = _psd_truncate_vcov(cov_mat)
    diag_v = np.diagonal(cov_mat)
    if bool(np.all(np.isfinite(diag_v))) and bool(np.all(diag_v > 0.0)):
        return np.sqrt(diag_v)
    return None


def _nested_fe_df_k(k_eff: int, fe_cols: list[str], fe_groups: list[Any], fe_levels: list[int], rank_d: int, frame: Any, cl_cols: list[str], vo: Any) -> int:
    import numpy as np
    import pandas as pd

    if not fe_cols or len(fe_cols) > 2:
        return k_eff + (rank_d if fe_cols else 0)
    cl_arrs = [pd.factorize(frame[c], sort=False)[0] for c in cl_cols]
    cl_all = list(cl_arrs)
    if len(cl_arrs) == 2:
        lc1 = int(cl_arrs[1].max()) + 1
        _, cl01 = np.unique(cl_arrs[0].astype(np.int64) * lc1 + cl_arrs[1].astype(np.int64), return_inverse=True)
        cl_all.append(cl01)
    n_flags = [any(vo._is_nested(fe_groups[j], fe_levels[j], cg) for cg in cl_all) for j in range(len(fe_cols))]
    n_nest = sum(1 for fl in n_flags if fl)
    nest_lv = sum(fe_levels[j] for j, fl in enumerate(n_flags) if fl)
    if n_nest == len(fe_cols):
        return k_eff + 1
    if n_nest == 0:
        return k_eff + rank_d
    return k_eff + (fe_levels[0] + fe_levels[1] - 1) - nest_lv + 1


def _oracle_wls_fe_sandwich(
    frame: Any,
    y_col: str,
    regs: list[str],
    fe_cols: list[str],
    cl_cols: list[str],
    has_int: bool,
    w_col: str | None,
    vcov: str,
    library: str,
    terms: list[str],
    vo: Any,
) -> dict[str, Any] | None:
    import numpy as np
    import pandas as pd
    from scipy import linalg as la

    if not regs and not has_int:
        return None
    const_names = [t for t in terms if t in ("Intercept", "const")]
    if has_int:
        if len(const_names) != 1:
            return None
        ordered_names = [const_names[0], *regs]
    else:
        if const_names:
            return None
        ordered_names = list(regs)
    if (
        len(set(ordered_names)) != len(ordered_names)
        or len(set(terms)) != len(terms)
        or len(ordered_names) != len(terms)
        or set(ordered_names) != set(terms)
    ):
        return None
    name_to_idx = {n: i for i, n in enumerate(ordered_names)}
    perm = [name_to_idx[t] for t in terms]
    n_obs = len(frame)
    y_v = frame[y_col].to_numpy(dtype=np.float64)
    x_raw = frame[regs].to_numpy(dtype=np.float64) if regs else np.empty((n_obs, 0), dtype=np.float64)
    x_mat = np.column_stack([np.ones(n_obs, dtype=np.float64), x_raw]) if has_int else x_raw
    w_v = frame[w_col].to_numpy(dtype=np.float64) if w_col else np.ones(n_obs, dtype=np.float64)
    if not bool(np.all(np.isfinite(w_v))) or not bool(np.all(w_v > 0.0)):
        return None
    sw = np.sqrt(w_v)

    if fe_cols:
        if has_int:
            return None
        mat = np.column_stack([y_v, x_mat])
        mat_perp, rank_d, n_comp, ok = _weighted_fe_project(mat, frame, fe_cols, w_v)
        if not ok:
            return None
        y_perp, x_perp = mat_perp[:, 0], mat_perp[:, 1:]
        fe_groups = [pd.factorize(frame[c], sort=False)[0] for c in fe_cols]
        fe_levels = [int(g.max()) + 1 for g in fe_groups]
    else:
        y_perp, x_perp = y_v, x_mat
        rank_d, n_comp = 0, 1
        fe_groups, fe_levels = [], []

    k_eff = x_perp.shape[1]
    if k_eff != len(terms) or n_obs <= k_eff:
        return None
    x_w = x_perp * sw[:, None]
    y_w = y_perp * sw
    if int(np.linalg.matrix_rank(x_w)) < k_eff:
        return None

    q_mat, r_mat = la.qr(x_w, mode="economic")
    try:
        beta_np = la.solve_triangular(r_mat, q_mat.T @ y_w, lower=False)
    except la.LinAlgError:
        return None
    if not bool(np.all(np.isfinite(beta_np))):
        return None

    resid_w = y_w - q_mat @ (q_mat.T @ y_w)
    se_np: np.ndarray | None = None
    try:
        if not cl_cols:
            df_k = k_eff + (rank_d if (fe_cols and library == "pyfixest" and n_comp == 1) else 0)
            if library == "linearmodels" and fe_cols:
                df_k = k_eff + rank_d
            if vcov == "iid" and n_obs > df_k:
                sigma = float(np.linalg.norm(resid_w)) / math.sqrt(float(n_obs - df_k))
                a_nr = la.solve_triangular(r_mat, sigma * np.eye(k_eff, dtype=np.float64), lower=False)
                se_np = np.linalg.norm(a_nr, axis=1)
            elif vcov in ("HC1", "hetero") and n_obs > df_k and not (library == "linearmodels" and fe_cols):
                a_hc = la.solve_triangular(r_mat, (q_mat * resid_w[:, None]).T, lower=False)
                se_np = math.sqrt(float(n_obs) / float(n_obs - df_k)) * np.linalg.norm(a_hc, axis=1)
            elif vcov in ("HC2", "HC3") and not fe_cols:
                lev = np.sum(q_mat * q_mat, axis=1)
                denom = np.sqrt(np.maximum(1.0 - lev, 0.0)) if vcov == "HC2" else (1.0 - lev)
                if bool(np.all(denom > 1e-12)):
                    a_hc = la.solve_triangular(r_mat, (q_mat * (resid_w / denom)[:, None]).T, lower=False)
                    se_np = np.linalg.norm(a_hc, axis=1)
        elif library in ("pyfixest", "statsmodels") and not (fe_cols and (n_comp > 1 or len(fe_cols) >= 3)):
            df_k = _nested_fe_df_k(k_eff, fe_cols, fe_groups, fe_levels, rank_d, frame, cl_cols, vo)
            se_np = _cgm_cluster_se(frame, cl_cols, q_mat * resid_w[:, None], r_mat, n_obs=n_obs, df_k=df_k, mode="pyfixest")
    except la.LinAlgError:
        se_np = None

    return {"beta": beta_np[perm], "se": se_np[perm] if se_np is not None else None}


def _oracle_iv_2sls_numpy(
    frame: Any,
    result: EconometricResult,
    ctx: dict[str, Any],
    vo: Any,
) -> dict[str, Any] | None:
    import numpy as np
    import pandas as pd
    from scipy import linalg as la

    y_col = ctx["y"]
    endog_cols = list(ctx["endog"])
    instr_cols = list(ctx["instruments"])
    ctrl_cols = list(ctx.get("controls", []))
    fe_cols = list(ctx.get("fe", []))
    cl_cols = list(ctx.get("cluster", []))
    vcov = ctx["vcov"]
    n_obs = len(frame)

    y_v = frame[y_col].to_numpy(dtype=np.float64)
    d_mat = frame[endog_cols].to_numpy(dtype=np.float64)
    z_excl = frame[instr_cols].to_numpy(dtype=np.float64)
    c_mat = frame[ctrl_cols].to_numpy(dtype=np.float64) if ctrl_cols else np.empty((n_obs, 0), dtype=np.float64)

    fe_groups: list[np.ndarray] = []
    fe_levels: list[int] = []
    rank_d = 0
    n_comp = 1
    if fe_cols:
        mat = np.column_stack([y_v, d_mat, z_excl, c_mat])
        if len(fe_cols) <= 2:
            fe_groups = [pd.factorize(frame[c], sort=False)[0] for c in fe_cols]
            fe_levels = [int(g.max()) + 1 for g in fe_groups]
            demeaned_u, fwl_scales, rank_d, n_comp, ortho_ok = vo._fwl_demean_scaled(mat, fe_groups, fe_levels)
            if not ortho_ok:
                return None
            mat_p = demeaned_u * fwl_scales
        else:
            mat_p, rank_d, n_comp, ortho_ok = _weighted_fe_project(mat, frame, fe_cols, np.ones(n_obs, dtype=np.float64))
            if not ortho_ok:
                return None
        idx_d = 1 + len(endog_cols)
        idx_z = idx_d + len(instr_cols)
        y_p = mat_p[:, 0]
        d_p = mat_p[:, 1:idx_d]
        z_excl_p = mat_p[:, idx_d:idx_z]
        w_p = mat_p[:, idx_z:]
        terms_o = [*ctrl_cols, *endog_cols]
    else:
        y_p = y_v
        d_p = d_mat
        z_excl_p = z_excl
        w_p = np.column_stack([np.ones(n_obs, dtype=np.float64), c_mat])
        terms_o = ["const", *ctrl_cols, *endog_cols]

    if not _has_empty_or_absent_dropped_collinear(result) or len(set(result.terms)) != len(result.terms):
        return None

    x_all = np.column_stack([w_p, d_p])
    z_all = np.column_stack([w_p, z_excl_p])
    k_eff = x_all.shape[1]
    if k_eff != len(result.terms) or len(terms_o) != len(result.terms) or set(result.terms) != set(terms_o) or n_obs <= k_eff:
        return None
    if int(np.linalg.matrix_rank(z_all)) < z_all.shape[1]:
        return None

    q_z, _ = la.qr(z_all, mode="economic")
    x_hat = q_z @ (q_z.T @ x_all)
    if int(np.linalg.matrix_rank(x_hat)) < k_eff:
        return None
    q_x, r_x = la.qr(x_hat, mode="economic")
    try:
        beta_iv = la.solve_triangular(r_x, q_x.T @ y_p, lower=False)
    except la.LinAlgError:
        return None
    if not bool(np.all(np.isfinite(beta_iv))):
        return None

    term_to_idx = {t: i for i, t in enumerate(terms_o)}
    perm = [term_to_idx[t] for t in result.terms]
    beta_ordered = beta_iv[perm]

    resid = y_p - x_all @ beta_iv
    se_ordered: np.ndarray | None = None
    try:
        if result.library == "linearmodels" and not fe_cols:
            deb = bool(ctx.get("debiased", False))
            denom_df = float(n_obs - k_eff) if deb else float(n_obs)
            if vcov == "unadjusted" and denom_df > 0.0:
                sigma = float(np.linalg.norm(resid)) / math.sqrt(denom_df)
                a_un = la.solve_triangular(r_x, sigma * np.eye(k_eff, dtype=np.float64), lower=False)
                se_ordered = np.linalg.norm(a_un, axis=1)[perm]
            elif vcov == "robust" and denom_df > 0.0:
                a_rb = la.solve_triangular(r_x, (q_x * resid[:, None]).T, lower=False)
                se_ordered = (math.sqrt(float(n_obs) / denom_df) * np.linalg.norm(a_rb, axis=1))[perm]
            elif vcov == "clustered" and len(cl_cols) <= 2:
                se_c = _cgm_cluster_se(
                    frame, cl_cols, q_x * resid[:, None], r_x,
                    n_obs=n_obs, df_k=k_eff, mode="linearmodels_debiased" if deb else "linearmodels_raw",
                )
                if se_c is not None:
                    se_ordered = se_c[perm]
        elif result.library == "pyfixest" and fe_cols and n_comp == 1:
            if not cl_cols:
                df_k = k_eff + rank_d
                if n_obs > df_k:
                    if vcov == "unadjusted":
                        sigma = float(np.linalg.norm(resid)) / math.sqrt(float(n_obs - df_k))
                        a_un = la.solve_triangular(r_x, sigma * np.eye(k_eff, dtype=np.float64), lower=False)
                        se_ordered = np.linalg.norm(a_un, axis=1)[perm]
                    elif vcov == "robust":
                        a_rb = la.solve_triangular(r_x, (q_x * resid[:, None]).T, lower=False)
                        se_ordered = (math.sqrt(float(n_obs) / float(n_obs - df_k)) * np.linalg.norm(a_rb, axis=1))[perm]
            elif len(cl_cols) <= 2:
                df_k = _nested_fe_df_k(k_eff, fe_cols, fe_groups, fe_levels, rank_d, frame, cl_cols, vo)
                se_c = _cgm_cluster_se(frame, cl_cols, q_x * resid[:, None], r_x, n_obs=n_obs, df_k=df_k, mode="pyfixest")
                if se_c is not None:
                    se_ordered = se_c[perm]
    except la.LinAlgError:
        se_ordered = None

    return {"beta": beta_ordered, "se": se_ordered}


def _oracle_sun_abraham_numpy(
    data: Any,
    result: EconometricResult,
    ctx: dict[str, Any],
    vo: Any,
) -> tuple[float, float | None] | None:
    import numpy as np
    import pandas as pd
    from scipy import linalg as la

    y_col = ctx["y"]
    ent_col = ctx["entity"]
    time_col = ctx["time"]
    coh_col = ctx["cohort"]
    cl_col = ctx["cluster"]
    ctrl_cols = list(ctx.get("controls", []))
    ref_period = int(ctx["ref_period"])

    work = pd.DataFrame(index=data.index)
    work["_y"] = pd.to_numeric(data[y_col], errors="coerce")
    work["_id"] = data[ent_col]
    work["_t"] = pd.to_numeric(data[time_col], errors="coerce")
    work["_cl"] = data[cl_col]
    for i, c in enumerate(ctrl_cols):
        work[f"_c{i}"] = pd.to_numeric(data[c], errors="coerce")

    raw_g = data[coh_col].tolist()
    never_flags = [_sa_is_never_treated(v) for v in raw_g]
    work["_never"] = never_flags
    work["_g"] = [np.nan if is_nv else float(v) for is_nv, v in zip(never_flags, raw_g)]

    req_cols = ["_y", "_id", "_t", "_cl", *[f"_c{i}" for i in range(len(ctrl_cols))]]
    valid_mask = pd.Series(True, index=work.index)
    for col in req_cols:
        s = work[col]
        if pd.api.types.is_numeric_dtype(s):
            valid_mask &= np.isfinite(s.to_numpy(dtype=np.float64, na_value=np.nan))
        else:
            valid_mask &= s.notna()
    work = work.loc[valid_mask].copy().reset_index(drop=True)
    if len(work) < 4:
        return None
    work["_t"] = work["_t"].to_numpy(dtype=np.float64).astype(np.int64)
    treated_mask = ~work["_never"].to_numpy(dtype=bool)
    if not bool(np.any(treated_mask)):
        return None
    all_cohorts = sorted({int(v) for v in work.loc[treated_mask, "_g"].to_numpy(dtype=np.float64)})
    has_never = bool(np.any(~treated_mask))
    t_min = int(work["_t"].min())
    always_treated = [g for g in all_cohorts if g <= t_min]
    if always_treated:
        work = work.loc[work["_never"] | (~work["_g"].isin(always_treated))].copy().reset_index(drop=True)
        treated_mask = ~work["_never"].to_numpy(dtype=bool)
        all_cohorts = [g for g in all_cohorts if g > t_min]

    if has_never:
        treated_cohorts = all_cohorts
    else:
        if len(all_cohorts) < 2:
            return None
        last_cohort = all_cohorts[-1]
        work = work.loc[work["_t"] < last_cohort].copy().reset_index(drop=True)
        work.loc[work["_g"] == last_cohort, "_never"] = True
        treated_cohorts = all_cohorts[:-1]

    dummy_meta: list[tuple[str, int, int]] = []
    excluded_no_ref: list[int] = []
    for ci, g in enumerate(treated_cohorts):
        g_rows = (~work["_never"].to_numpy(dtype=bool)) & (work["_g"].to_numpy(dtype=np.float64) == float(g))
        observed_rels = sorted({int(r) for r in (work.loc[g_rows, "_t"].to_numpy(dtype=np.int64) - g)})
        if ref_period not in observed_rels:
            excluded_no_ref.append(g)
            continue
        for rel in observed_rels:
            if rel == ref_period:
                continue
            cname = f"_d_{ci}_{rel}"
            work[cname] = (g_rows & ((work["_t"].to_numpy(dtype=np.int64) - g) == rel)).astype(np.float64)
            dummy_meta.append((cname, g, rel))
    if excluded_no_ref:
        work = work.loc[work["_never"] | (~work["_g"].isin(excluded_no_ref))].copy().reset_index(drop=True)
    if not dummy_meta:
        return None

    # 迭代剔除 (entity, time) 单例固定效应行直至收敛
    while True:
        c_id = work["_id"].map(work["_id"].value_counts())
        c_t = work["_t"].map(work["_t"].value_counts())
        keep_fe = (c_id > 1) & (c_t > 1)
        if bool(keep_fe.all()):
            break
        work = work.loc[keep_fe].copy().reset_index(drop=True)
        if len(work) < 4:
            return None

    if len(work) != result.nobs:
        return None

    x_cols = [name for name, _, _ in dummy_meta] + [f"_c{i}" for i in range(len(ctrl_cols))]
    y_vec = work["_y"].to_numpy(dtype=np.float64)
    x_mat = work[x_cols].to_numpy(dtype=np.float64)
    ent_g = pd.factorize(work["_id"], sort=False)[0]
    time_g = pd.factorize(work["_t"], sort=False)[0]
    n_ent = int(ent_g.max()) + 1
    n_time = int(time_g.max()) + 1
    if n_ent < 2 or n_time < 2:
        return None

    mat = np.column_stack([y_vec, x_mat])
    demeaned_u, fwl_scales, rank_d, n_comp, ortho_ok = vo._fwl_demean_scaled(mat, [ent_g, time_g], [n_ent, n_time])
    if not ortho_ok:
        return None
    y_tilde = demeaned_u[:, 0] * float(fwl_scales[0])
    x_tilde = demeaned_u[:, 1:] * fwl_scales[1:]

    # 列主元 QR：稳健识别任何被 FE/设计吸收的共线列
    q_full, r_full, piv = la.qr(x_tilde, mode="economic", pivoting=True)
    if r_full.size == 0 or abs(float(r_full[0, 0])) == 0.0:
        return None
    tol_rk = float(np.finfo(np.float64).eps) * max(x_tilde.shape) * abs(float(r_full[0, 0]))
    rk = int(np.sum(np.abs(np.diagonal(r_full)) > tol_rk))
    if rk < 1:
        return None
    kept_idx = piv[:rk]
    q_r = q_full[:, :rk]
    r_r = r_full[:rk, :rk]
    try:
        beta_r = la.solve_triangular(r_r, q_r.T @ y_tilde, lower=False)
    except la.LinAlgError:
        return None
    if not bool(np.all(np.isfinite(beta_r))):
        return None
    resid = y_tilde - q_r @ (q_r.T @ y_tilde)

    cl_g = pd.factorize(work["_cl"], sort=False)[0]
    n_cl = int(cl_g.max()) + 1
    if n_cl < 2:
        return None
    n_obs = len(work)
    n_flags = [vo._is_nested(ent_g, n_ent, cl_g), vo._is_nested(time_g, n_time, cl_g)]
    n_nest = sum(1 for fl in n_flags if fl)
    nest_lv = (n_ent if n_flags[0] else 0) + (n_time if n_flags[1] else 0)
    if n_nest == 2:
        df_k = rk + 1
    elif n_nest == 0:
        df_k = rk + (n_ent + n_time - n_comp)
    else:
        df_k = rk + (n_ent + n_time - 1) - nest_lv + 1
    if n_obs <= df_k:
        return None

    k_fac = (n_obs - 1.0) / (n_obs - df_k)
    g_fac = n_cl / (n_cl - 1.0)
    scores_q = q_r * resid[:, None]
    cluster_sums = np.zeros((n_cl, rk), dtype=np.float64)
    np.add.at(cluster_sums, cl_g, scores_q)
    try:
        a_cl = la.solve_triangular(r_r, cluster_sums.T, lower=False)
    except la.LinAlgError:
        return None
    v_r = (k_fac * g_fac) * (a_cl @ a_cl.T)
    if not bool(np.all(np.isfinite(v_r))):
        return None

    orig_to_r = {int(orig_i): pos for pos, orig_i in enumerate(kept_idx)}
    col_to_orig = {c: i for i, c in enumerate(x_cols)}

    by_rel: dict[int, list[tuple[int, int]]] = {}
    for col_name, _, rel in dummy_meta:
        orig_i = col_to_orig[col_name]
        if orig_i not in orig_to_r:
            continue
        cell_n = int(np.sum(work[col_name].to_numpy(dtype=np.float64) > 0.5))
        if cell_n > 0:
            by_rel.setdefault(rel, []).append((orig_to_r[orig_i], cell_n))

    expected_est: dict[str, float] = {}
    expected_se: dict[str, float] = {}
    post_cells = [(r_i, cnt) for rel, cells in by_rel.items() if rel >= 0 for r_i, cnt in cells]
    if post_cells:
        tot_post = sum(cnt for _, cnt in post_cells)
        w_att = np.zeros(rk, dtype=np.float64)
        for r_i, cnt in post_cells:
            w_att[r_i] = cnt / tot_post
        expected_est["ATT"] = float(w_att @ beta_r)
        expected_se["ATT"] = math.sqrt(max(0.0, float(w_att @ v_r @ w_att)))
    for rel in sorted(by_rel.keys()):
        cells = by_rel[rel]
        tot_rel = sum(cnt for _, cnt in cells)
        w_rel = np.zeros(rk, dtype=np.float64)
        for r_i, cnt in cells:
            w_rel[r_i] = cnt / tot_rel
        key = f"rel_time={rel}"
        expected_est[key] = float(w_rel @ beta_r)
        expected_se[key] = math.sqrt(max(0.0, float(w_rel @ v_r @ w_rel)))

    if len(expected_est) != len(result.terms) or set(expected_est.keys()) != set(result.terms):
        return None

    est_diffs: list[float] = []
    ref_ses: list[float] = []
    obs_ses: list[float] = []
    for term, est_obs, se_obs in zip(result.terms, result.estimates, result.std_errors):
        est_diffs.append(abs(expected_est[term] - float(est_obs)))
        if se_obs is not None:
            ref_ses.append(expected_se[term])
            obs_ses.append(float(se_obs))
    return float(max(est_diffs)), ref_ses, obs_ses


def _rdd_kweight(x: np.ndarray, c: float, h: float, kernel: str) -> np.ndarray:
    import numpy as np

    u = (x - c) / h
    w = np.zeros_like(u, dtype=np.float64)
    in_bw = np.abs(u) <= 1.0
    if kernel == "triangular":
        w[in_bw] = (1.0 - np.abs(u[in_bw])) / h
    elif kernel == "epanechnikov":
        w[in_bw] = 0.75 * (1.0 - u[in_bw] ** 2) / h
    else:
        w[in_bw] = 0.5 / h
    return w


def _oracle_rdd_local_poly_numpy(
    frame: Any,
    ctx: dict[str, Any],
) -> dict[str, float] | None:
    import numpy as np
    from scipy import linalg as la

    x = frame[ctx["running"]].to_numpy(dtype=np.float64)
    y = frame[ctx["y"]].to_numpy(dtype=np.float64)
    c = float(ctx["cutoff"])
    p = int(ctx["p"])
    q = p + 1
    kernel = str(ctx["kernel"])
    h_l = float(ctx["h_left"])
    h_r = float(ctx["h_right"])
    b_l = float(ctx.get("b_left") or h_l)
    b_r = float(ctx.get("b_right") or h_r)
    if min(h_l, h_r, b_l, b_r) <= 0.0:
        return None

    fuzzy_col = ctx.get("fuzzy")
    fuzzy_arr = frame[fuzzy_col].to_numpy(dtype=np.float64) if fuzzy_col else None
    cov_cols = list(ctx.get("covariates", []))
    cov_arr = frame[cov_cols].to_numpy(dtype=np.float64) if cov_cols else np.empty((len(frame), 0), dtype=np.float64)
    ny = 2 if fuzzy_arr is not None else 1
    nc = cov_arr.shape[1]

    cols = [y] + ([fuzzy_arr] if fuzzy_arr is not None else [])
    if nc > 0:
        cols.extend(cov_arr[:, j] for j in range(nc))
    m_all = np.column_stack(cols)
    xc = x - c

    def _side_fit(side_mask: np.ndarray, bw: float, order: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
        w_all = _rdd_kweight(x[side_mask], c, bw, kernel)
        keep = w_all > 0.0
        if int(np.sum(keep)) <= order + 1:
            return None
        uh = xc[side_mask][keep] / bw
        wh = w_all[keep]
        m_sub = m_all[side_mask][keep]
        r_mat = np.column_stack([uh ** j for j in range(order + 1)])
        sw = np.sqrt(wh)
        rw = r_mat * sw[:, None]
        if int(np.linalg.matrix_rank(rw)) < order + 1:
            return None
        q_m, r_tri = la.qr(rw, mode="economic")
        mw = m_sub * sw[:, None]
        try:
            coef = la.solve_triangular(r_tri, q_m.T @ mw, lower=False)
        except la.LinAlgError:
            return None
        res_m = mw - q_m @ (q_m.T @ mw)
        return coef, res_m, uh, wh

    l_m = xc < 0.0
    r_m = xc >= 0.0
    fit_pl = _side_fit(l_m, h_l, p)
    fit_pr = _side_fit(r_m, h_r, p)
    fit_ql = _side_fit(l_m, b_l, q)
    fit_qr = _side_fit(r_m, b_r, q)
    if fit_pl is None or fit_pr is None or fit_ql is None or fit_qr is None:
        return None
    cp_l, res_pl, uh_l, wh_l = fit_pl
    cp_r, res_pr, uh_r, wh_r = fit_pr
    cq_l, _, _, _ = fit_ql
    cq_r, _, _, _ = fit_qr

    if nc > 0:
        z_l, z_r = res_pl[:, ny:], res_pr[:, ny:]
        y_l, y_r = res_pl[:, :ny], res_pr[:, :ny]
        gram_z = z_l.T @ z_l + z_r.T @ z_r
        if int(np.linalg.matrix_rank(gram_z)) < nc:
            return None
        gamma_p = np.linalg.solve(gram_z, z_l.T @ y_l + z_r.T @ y_r)
        tau_p = (cp_r[0, :ny] - cp_l[0, :ny]) - (cp_r[0, ny:] - cp_l[0, ny:]) @ gamma_p
        mu_ql = (cq_l[q, :ny] - cq_l[q, ny:] @ gamma_p) / (b_l ** q)
        mu_qr = (cq_r[q, :ny] - cq_r[q, ny:] @ gamma_p) / (b_r ** q)
    else:
        tau_p = cp_r[0, :ny] - cp_l[0, :ny]
        mu_ql = cq_l[q, :ny] / (b_l ** q)
        mu_qr = cq_r[q, :ny] / (b_r ** q)

    def _bias_factor(uh_side: np.ndarray, wh_side: np.ndarray, bw: float) -> float | None:
        r_mat = np.column_stack([uh_side ** j for j in range(p + 1)])
        sw = np.sqrt(wh_side)
        q_m, r_tri = la.qr(r_mat * sw[:, None], mode="economic")
        try:
            coef_b = la.solve_triangular(r_tri, q_m.T @ ((uh_side ** q) * sw), lower=False)
        except la.LinAlgError:
            return None
        return float(coef_b[0]) * (bw ** q)

    bf_l = _bias_factor(uh_l, wh_l, h_l)
    bf_r = _bias_factor(uh_r, wh_r, h_r)
    if bf_l is None or bf_r is None:
        return None

    bias_vec = bf_r * mu_qr - bf_l * mu_ql
    if fuzzy_arr is None:
        tau_conv = float(tau_p[0])
        tau_bc = float(tau_p[0] - bias_vec[0])
    else:
        tau_y, tau_t = float(tau_p[0]), float(tau_p[1])
        if abs(tau_t) < 1e-12:
            return None
        tau_conv = tau_y / tau_t
        tau_bc = tau_conv - (float(bias_vec[0]) / tau_t - (tau_y / (tau_t ** 2)) * float(bias_vec[1]))

    if not (math.isfinite(tau_conv) and math.isfinite(tau_bc)):
        return None
    return {"Conventional": tau_conv, "Bias-Corrected": tau_bc, "Robust": tau_bc}


def _oracle_poisson_fe_irls(
    frame: Any,
    y_col: str,
    regs: list[str],
    fe_cols: list[str],
) -> Any:
    import numpy as np
    from scipy import linalg as la

    y_v = frame[y_col].to_numpy(dtype=np.float64)
    x_mat = frame[regs].to_numpy(dtype=np.float64)
    n_obs = len(frame)
    k = x_mat.shape[1]
    if n_obs <= k or k == 0:
        return None

    import pandas as pd
    from scipy import sparse
    from scipy.sparse import csgraph, linalg as spla

    fe_groups = [pd.factorize(frame[c], sort=False)[0] for c in fe_cols]
    fe_levels = [int(g.max()) + 1 for g in fe_groups]

    if len(fe_cols) == 1:
        g0, l0 = fe_groups[0], fe_levels[0]
        mu = np.maximum(y_v, 0.1)
        eta = np.log(mu)
        beta = np.zeros(k, dtype=np.float64)
        for _ in range(80):
            w = np.clip(mu, 1e-10, 1e12)
            sw = np.sqrt(w)
            z = eta + (y_v - mu) / w
            w_sum = np.bincount(g0, weights=w, minlength=l0).astype(np.float64)
            if not bool((w_sum > 0.0).all()):
                return None
            z_m = np.bincount(g0, weights=w * z, minlength=l0) / w_sum
            z_p = z - z_m[g0]
            x_m = np.column_stack([np.bincount(g0, weights=w * x_mat[:, j], minlength=l0) / w_sum for j in range(k)])
            x_p = x_mat - x_m[g0]
            q_m, r_m = la.qr(x_p * sw[:, None], mode="economic")
            beta_new = la.solve_triangular(r_m, q_m.T @ (z_p * sw), lower=False)
            alpha = z_m - x_m @ beta_new
            eta = x_mat @ beta_new + alpha[g0]
            mu = np.exp(np.clip(eta, -30.0, 30.0))
            if float(np.max(np.abs(beta_new - beta))) < 1e-11:
                return beta_new
            beta = beta_new
        return None

    # >= 2 维 FE
    if len(fe_cols) == 2:
        g0, g1 = fe_groups[0], fe_groups[1]
        l0, l1 = fe_levels[0], fe_levels[1]
        adj = sparse.csr_matrix((np.ones(n_obs), (g0, l0 + g1)), shape=(l0 + l1, l0 + l1))
        _, comp = csgraph.connected_components(adj + adj.T, directed=False)
        drop_nodes: set[int] = set()
        seen_c: set[int] = set()
        for idx_n, cid in enumerate(comp):
            if int(cid) not in seen_c:
                seen_c.add(int(cid))
                drop_nodes.add(idx_n)
        keep_nodes = np.array([i for i in range(l0 + l1) if i not in drop_nodes], dtype=np.int64)
        rows_i = np.concatenate([np.arange(n_obs), np.arange(n_obs)])
        cols_i = np.concatenate([g0, l0 + g1])
        d_all = sparse.csc_matrix((np.ones(2 * n_obs), (rows_i, cols_i)), shape=(n_obs, l0 + l1))
        d_red = d_all[:, keep_nodes]
    else:
        blocks = [sparse.csc_matrix((np.ones(n_obs), (np.arange(n_obs), g)), shape=(n_obs, lvl)) for g, lvl in zip(fe_groups, fe_levels)]
        d_red = sparse.hstack(blocks, format="csc")

    mu = np.maximum(y_v, 0.1)
    eta = np.log(mu)
    beta = np.zeros(k, dtype=np.float64)
    for _ in range(80):
        w = np.clip(mu, 1e-10, 1e12)
        sw = np.sqrt(w)
        z = eta + (y_v - mu) / w
        wd = d_red.multiply(sw[:, None]).tocsc()
        mat = np.column_stack([z, x_mat])
        if len(fe_cols) == 2:
            try:
                lu = spla.splu((wd.T @ wd).tocsc())
                a_mat = lu.solve(np.asarray(wd.T @ (mat * sw[:, None]), dtype=np.float64))
            except (RuntimeError, ValueError):
                return None
        else:
            a_mat = np.column_stack([spla.lsqr(wd, mat[:, j] * sw, atol=1e-13, btol=1e-13)[0] for j in range(mat.shape[1])])
        mat_p = mat - d_red @ a_mat
        z_p, x_p = mat_p[:, 0], mat_p[:, 1:]
        q_m, r_m = la.qr(x_p * sw[:, None], mode="economic")
        beta_new = la.solve_triangular(r_m, q_m.T @ (z_p * sw), lower=False)
        alpha = a_mat[:, 0] - a_mat[:, 1:] @ beta_new
        eta = x_mat @ beta_new + d_red @ alpha
        mu = np.exp(np.clip(eta, -30.0, 30.0))
        if float(np.max(np.abs(beta_new - beta))) < 1e-11:
            return beta_new
        beta = beta_new
    return None


def _oracle_swamy_arora_re_numpy(
    frame: Any,
    result: EconometricResult,
    ctx: dict[str, Any],
) -> Any:
    import numpy as np
    import pandas as pd
    from scipy import linalg as la

    y_col = ctx["y"]
    ent_col = ctx["entity"]
    time_col = ctx["time"]
    regs = list(ctx["regressors"])
    use_const = bool(ctx.get("add_constant", True))
    use_time_eff = bool(ctx.get("time_effects", False))

    swork = frame.sort_values([ent_col, time_col], kind="mergesort")
    n_obs = len(swork)
    ent_g = pd.factorize(swork[ent_col], sort=False)[0]
    n_ent = int(ent_g.max()) + 1
    if use_time_eff:
        _, kept_regs = _detect_fe_absorbed_cols(swork, regs, [time_col])
        t_dum = _build_re_time_dummies(swork[time_col], (["const"] if use_const else []) + kept_regs, time_col=time_col, drop_first=use_const)
        x_mat = np.column_stack([swork[kept_regs].to_numpy(dtype=np.float64), t_dum.to_numpy(dtype=np.float64)]) if t_dum.shape[1] > 0 else swork[kept_regs].to_numpy(dtype=np.float64)
        eff_regs = [*kept_regs, *[str(c) for c in t_dum.columns]]
    else:
        x_mat = swork[regs].to_numpy(dtype=np.float64)
        eff_regs = regs
    p_x = len(eff_regs)
    df_e = n_obs - n_ent - p_x + (0 if use_const else 1)
    df_b = n_ent - p_x - (1 if use_const else 0)
    if n_ent < 2 or df_e <= 0 or df_b <= 0 or p_x == 0:
        return None

    y_v = swork[y_col].to_numpy(dtype=np.float64)
    t_counts = np.bincount(ent_g, minlength=n_ent).astype(np.float64)
    if not bool((t_counts > 0.0).all()):
        return None

    y_bar = np.bincount(ent_g, weights=y_v, minlength=n_ent) / t_counts
    x_bar = np.column_stack([np.bincount(ent_g, weights=x_mat[:, j], minlength=n_ent) / t_counts for j in range(p_x)])

    # Within OLS (过滤时间不变列及其 1-ULP 残差；列归一化 SVD 投影对齐 linearmodels.RandomEffects)
    y_w = y_v - y_bar[ent_g]
    x_w = x_mat - x_bar[ent_g]
    raw_norms = np.linalg.norm(x_mat, axis=0)
    w_norms = np.linalg.norm(x_w, axis=0)
    active_w = (raw_norms > 0.0) & (w_norms > 1e-10 * raw_norms)
    if bool(active_w.any()):
        x_wa_u = x_w[:, active_w] / w_norms[active_w]
        u_sw, s_w, _ = la.svd(x_wa_u, full_matrices=False)
        tol_w = float(np.finfo(np.float64).eps) * max(x_wa_u.shape) * float(s_w[0])
        rk_w = int(np.sum(s_w > tol_w))
        if rk_w > 0:
            q_w = u_sw[:, :rk_w]
            u_w = y_w - q_w @ (q_w.T @ y_w)
        else:
            u_w = y_w
    else:
        u_w = y_w
    sigma2_e = float(u_w @ u_w) / float(df_e)

    # Between OLS (intercept included iff use_const=True; 过滤纯组内变异列并用 SVD 投影)
    x_b_cols: list[np.ndarray] = [np.ones(n_ent, dtype=np.float64)] if use_const else []
    for j in range(p_x):
        b_vec = x_bar[:, j]
        if raw_norms[j] > 0.0 and float(np.linalg.norm(b_vec[ent_g])) > 1e-10 * raw_norms[j]:
            x_b_cols.append(b_vec)
    if x_b_cols:
        x_b = np.column_stack(x_b_cols)
        b_norms = np.linalg.norm(x_b, axis=0)
        x_b_u = x_b[:, b_norms > 0.0] / b_norms[b_norms > 0.0]
        if x_b_u.shape[1] > 0:
            u_sb, s_b, _ = la.svd(x_b_u, full_matrices=False)
            tol_b = float(np.finfo(np.float64).eps) * max(x_b_u.shape) * float(s_b[0])
            rk_b = int(np.sum(s_b > tol_b))
            if rk_b > 0:
                q_b = u_sb[:, :rk_b]
                u_b = y_bar - q_b @ (q_b.T @ y_bar)
            else:
                u_b = y_bar
        else:
            u_b = y_bar
    else:
        u_b = y_bar
    sigma2_b = float(u_b @ u_b) / float(df_b)

    t_bar_h = float(n_ent) / float(np.sum(1.0 / t_counts))
    sigma2_u = max(0.0, sigma2_b - sigma2_e / t_bar_h)
    denom = sigma2_e + t_counts * sigma2_u
    if not bool((denom > 0.0).all()):
        return None
    theta_i = 1.0 - np.sqrt(sigma2_e / denom)
    theta = theta_i[ent_g]

    y_star = y_v - theta * y_bar[ent_g]
    x_star_no_c = x_mat - theta[:, None] * x_bar[ent_g]
    x_star = np.column_stack([1.0 - theta, x_star_no_c]) if use_const else x_star_no_c
    expected_terms = (["const"] if use_const else []) + eff_regs
    if (
        len(set(result.terms)) != len(result.terms)
        or len(result.terms) != len(expected_terms)
        or set(result.terms) != set(expected_terms)
        or x_star.shape[1] != len(result.estimates)
        or int(np.linalg.matrix_rank(x_star)) < x_star.shape[1]
    ):
        return None
    q_s, r_s = la.qr(x_star, mode="economic")
    try:
        beta_re = la.solve_triangular(r_s, q_s.T @ y_star, lower=False)
    except la.LinAlgError:
        return None
    if not bool(np.all(np.isfinite(beta_re))):
        return None
    beta_map = dict(zip(expected_terms, beta_re))
    return np.array([beta_map[t] for t in result.terms], dtype=np.float64)


def _has_empty_or_absent_dropped_collinear(result: EconometricResult) -> bool:
    if not isinstance(result.diagnostics, dict):
        return False
    diag_dropped = result.diagnostics.get("dropped_collinear")
    return diag_dropped is None or (isinstance(diag_dropped, list) and len(diag_dropped) == 0)


def _check_dropped_collinear_genuine(
    frame: Any,
    expected_dropped: list[str],
    kept_regs: list[str],
    fe_cols: list[str],
    w_col: str | None,
    result: EconometricResult,
) -> bool:
    import numpy as np
    from scipy import linalg as la

    diag_dropped = result.diagnostics.get("dropped_collinear") if isinstance(result.diagnostics, dict) else None
    if not expected_dropped:
        if diag_dropped is None:
            return True
        return isinstance(diag_dropped, list) and len(diag_dropped) == 0

    if not fe_cols or result.method not in ("fe", "did_twfe", "panel_fe"):
        return False
    if not isinstance(diag_dropped, list) or len(diag_dropped) != len(expected_dropped) or set(diag_dropped) != set(expected_dropped):
        return False
    if not kept_regs:
        return False

    n_obs = len(frame)
    w_v = frame[w_col].to_numpy(dtype=np.float64) if w_col else np.ones(n_obs, dtype=np.float64)
    if not bool(np.all(np.isfinite(w_v))) or not bool(np.all(w_v > 0.0)):
        return False
    sw = np.sqrt(w_v)
    cols = [*kept_regs, *expected_dropped]
    mat = frame[cols].to_numpy(dtype=np.float64)
    mat_perp, _, _, ok = _weighted_fe_project(mat, frame, fe_cols, w_v)
    if not ok:
        return False
    kept_w = mat_perp[:, : len(kept_regs)] * sw[:, None]
    drop_w = mat_perp[:, len(kept_regs) :] * sw[:, None]
    if int(np.linalg.matrix_rank(kept_w)) < len(kept_regs):
        return False
    q_k, _ = la.qr(kept_w, mode="economic")
    for j, d_col in enumerate(expected_dropped):
        raw_norm = float(np.linalg.norm(frame[d_col].to_numpy(dtype=np.float64) * sw))
        resid_j = drop_w[:, j] - q_k @ (q_k.T @ drop_w[:, j])
        if float(np.linalg.norm(resid_j)) / max(raw_norm, 1e-12) > 1e-4:
            return False
    return True


def dual_verify(result: EconometricResult, data: pd.DataFrame | None = None, *, tol: float = 1e-6) -> dict[str, Any]:
    """对 EconometricResult 执行独立 Oracle / 纯 SciPy-NumPy 交叉复算与数学健全性门禁（fail-closed）。"""
    import numpy as np
    import pandas as pd

    sanity = result.sanity(max_rows=len(data) if data is not None else None)

    def _fail_report(oracle: str, details: dict[str, Any]) -> dict[str, Any]:
        rep = {
            "verified": False,
            "numeric_verified": False,
            "oracle": oracle,
            "tol": float(tol),
            "max_abs_diff": None,
            "se_max_abs_diff": None,
            "se_max_rel_diff": None,
            "sanity": sanity,
            "details": details,
        }
        result.cross_check_report = rep
        return rep

    if not sanity["passed"]:
        return _fail_report("sanity_only", {"issues": sanity["issues"]})
    if data is None:
        raise EngineError("INVALID_ARGUMENT", "执行 dual_verify 交叉复算需要传入原始 data DataFrame。", field="data")
    if len(set(result.terms)) != len(result.terms):
        return _fail_report("sanity_gate", {"reason": "duplicate_terms"})
    if result.method not in ("fe", "did_twfe", "panel_fe", "panel_re") and not _has_empty_or_absent_dropped_collinear(result):
        return _fail_report("sanity_gate", {"reason": "unexpected_dropped_collinear"})
    if result.method == "panel_re" and not result._verify_context.get("time_effects") and not _has_empty_or_absent_dropped_collinear(result):
        return _fail_report("sanity_gate", {"reason": "unexpected_dropped_collinear"})

    from . import verification_oracles as vo

    ctx = result._verify_context
    mask = ctx.get("used_mask") or result.sample_mask
    frame = (data.loc[mask] if mask is not None else data).copy(deep=True).reset_index(drop=True)
    if result.method in ("panel_fe", "panel_re", "panel_fd"):
        t_col = ctx.get("time")
        if isinstance(t_col, str) and t_col in frame.columns:
            t_kind = ctx.get("time_coerce_kind")
            if t_kind is None and pd.api.types.is_object_dtype(frame[t_col].dtype):
                t_kind = _classify_panel_time_col(frame[t_col], t_col)
            if t_kind == "numeric":
                frame[t_col] = pd.to_numeric(frame[t_col], errors="raise")
            elif t_kind == "date":
                frame[t_col] = pd.to_datetime(frame[t_col], errors="raise")
    policy = {"maxCondition": 1e12}

    oracle_name = "sanity_gate"
    max_diff: float | None = None
    se_diff: float | None = None
    se_rel_diff: float | None = None
    se_mismatch = False
    extra_details: dict[str, Any] = {}
    se_tol_abs = max(tol, 1e-5)
    se_tol_rel = max(tol * 100.0, 1e-3)

    def _compare_se(ref_se: Any, obs_se: Any) -> None:
        nonlocal se_diff, se_rel_diff, se_mismatch
        r_arr = np.asarray(ref_se, dtype=np.float64).ravel()
        o_arr = np.asarray(obs_se, dtype=np.float64).ravel()
        if r_arr.size == 0 or r_arr.size != o_arr.size:
            return
        if not bool(np.all(np.isfinite(r_arr))) or not bool(np.all(np.isfinite(o_arr))):
            se_mismatch = True
            return
        abs_d = np.abs(r_arr - o_arr)
        cur_abs = float(np.max(abs_d))
        se_diff = cur_abs if se_diff is None else max(se_diff, cur_abs)
        rel_mask = np.abs(r_arr) > 1e-9
        if bool(rel_mask.any()):
            rel_arr = abs_d[rel_mask] / np.abs(r_arr[rel_mask])
            cur_rel = float(np.max(rel_arr))
            se_rel_diff = cur_rel if se_rel_diff is None else max(se_rel_diff, cur_rel)
            if bool(np.any(rel_arr > se_tol_rel)):
                se_mismatch = True
        if bool(np.any((~rel_mask) & (abs_d > se_tol_abs))):
            se_mismatch = True

    def _compare_oracle_se(orac: dict[str, Any]) -> None:
        if all(s is not None for s in result.std_errors):
            if result.diagnostics.get("vcov_psd_adjusted") and orac.get("cov") is not None:
                _compare_se(np.sqrt(np.maximum(np.diagonal(_psd_truncate_vcov(orac["cov"])[0]), 0.0)), result.std_errors)
            elif orac.get("cov_ok") and orac.get("se") is not None:
                _compare_se(orac["se"], result.std_errors)

    if result.method in ("ols", "fe") or (result.method == "did_twfe" and ctx.get("mode") == "twfe"):
        declared_regs = list(ctx.get("regressors") or ([ctx["treat"], *ctx.get("controls", [])] if "treat" in ctx else []))
        fe_cols = list(ctx.get("fe", []))
        cl_cols = list(ctx.get("cluster", []))
        has_int = bool(ctx.get("intercept", False)) and not fe_cols
        w_col = ctx.get("weights")
        vcov_val = str(ctx.get("vcov", "HC1"))
        kept_regs = [t for t in result.terms if t not in ("Intercept", "const")]
        const_terms = [t for t in result.terms if t in ("Intercept", "const")]
        terms_ok = (
            len(set(result.terms)) == len(result.terms)
            and len(kept_regs) >= 1
            and all(t in declared_regs for t in kept_regs)
            and ((has_int and len(const_terms) == 1) or (not has_int and len(const_terms) == 0))
            and (result.method != "did_twfe" or ctx.get("treat") in kept_regs)
        )
        expected_dropped = [r for r in declared_regs if r not in kept_regs]
        collin_ok = _check_dropped_collinear_genuine(frame, expected_dropped, kept_regs, fe_cols, w_col, result) if terms_ok else False
        if not terms_ok or not collin_ok:
            extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
            extra_details["reason"] = "term_or_collinear_mismatch"
        elif w_col is None and vcov_val in ("iid", "hetero", "HC1", "CRV1") and len(fe_cols) <= 2:
            ssc_cfg = {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}
            lib_name = result.library
            if lib_name == "pyfixest":
                lib_cfg = {"method": "feols", "is_iv": False, "vcov_detail": vcov_val, "ssc": ssc_cfg}
            elif lib_name == "linearmodels":
                lib_cfg = {
                    "cov_type": "clustered" if cl_cols else ("robust" if vcov_val in ("HC1", "hetero") else "unadjusted")
                }
            else:
                lib_cfg = {"cov_type": "nonrobust" if vcov_val == "iid" else vcov_val, "use_t": True}
            rec_mock = {
                "library": lib_name,
                "vcov": {"type": result.vcov_type, "detail": vcov_val},
                "inference": {"distribution": "t", "library_config": lib_cfg},
            }
            orac = vo._fit_free_ols(
                frame, ctx["y"], kept_regs, result.terms, has_int, fe_cols, cl_cols, rec_mock, policy
            )
            if orac and orac.get("stable") and len(orac["beta"]) == len(result.estimates):
                oracle_name = "verification_oracles._fit_free_ols"
                max_diff = float(np.max(np.abs(np.asarray(orac["beta"], dtype=float) - np.asarray(result.estimates, dtype=float))))
                _compare_oracle_se(orac)
            else:
                extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
                extra_details["reason"] = "oracle_unstable_or_term_mismatch"
        else:
            orac_w = _oracle_wls_fe_sandwich(
                frame, ctx["y"], kept_regs, fe_cols, cl_cols, has_int, w_col, vcov_val, result.library, result.terms, vo
            )
            if orac_w is not None:
                oracle_name = "numpy_wls_sandwich"
                max_diff = float(np.max(np.abs(orac_w["beta"] - np.asarray(result.estimates, dtype=float))))
                if orac_w["se"] is not None and all(s is not None for s in result.std_errors):
                    _compare_se(orac_w["se"], result.std_errors)
            else:
                extra_details["failed_oracle"] = "numpy_wls_sandwich"
                extra_details["reason"] = "wls_fe_oracle_failed"
    elif result.method == "did_twfe" and ctx.get("mode") == "static_2x2":
        fe_cols = list(ctx.get("fe", []))
        cl_cols = list(ctx.get("cluster", []))
        vcov_val = str(ctx.get("vcov", "HC1"))
        if not fe_cols and vcov_val in ("iid", "HC1"):
            inter_label = f"{ctx['treat']}:{ctx['post']}"
            expected_2x2 = ["Intercept", ctx["treat"], ctx["post"], inter_label, *list(ctx.get("controls", []))]
            mapped_terms = ["Intercept" if t == "const" else t for t in result.terms]
            terms_2x2_ok = (
                len(set(result.terms)) == len(result.terms)
                and len(set(mapped_terms)) == len(mapped_terms)
                and len(mapped_terms) == len(expected_2x2)
                and set(mapped_terms) == set(expected_2x2)
            )
            collin_2x2_ok = _has_empty_or_absent_dropped_collinear(result)
            if not terms_2x2_ok or not collin_2x2_ok:
                extra_details["failed_oracle"] = "verification_oracles._fit_did_static"
                extra_details["reason"] = "did_2x2_term_or_collinear_mismatch"
            else:
                orac = vo._fit_did_static(
                    frame, ctx["y"], ctx["treat"], ctx["post"], ctx.get("controls", []), vcov_val, policy
                )
                if orac and orac.get("stable") and len(orac["terms"]) == len(result.terms):
                    term_idx = {t: i for i, t in enumerate(orac["terms"])}
                    diffs_2x2: list[float] = []
                    all_matched = True
                    for est_idx, mapped_t in enumerate(mapped_terms):
                        if mapped_t not in term_idx:
                            all_matched = False
                            break
                        j = term_idx[mapped_t]
                        diffs_2x2.append(abs(float(orac["params"][j]) - float(result.estimates[est_idx])))
                    if all_matched and diffs_2x2 and len(diffs_2x2) == len(orac["terms"]):
                        oracle_name = "verification_oracles._fit_did_static"
                        max_diff = float(max(diffs_2x2))
                        if orac.get("cov_ok") and orac.get("se") is not None and all(s is not None for s in result.std_errors):
                            _compare_se([float(orac["se"][term_idx[mt]]) for mt in mapped_terms], result.std_errors)
                    else:
                        extra_details["failed_oracle"] = "verification_oracles._fit_did_static"
                        extra_details["reason"] = "did_2x2_term_or_collinear_mismatch"
                else:
                    extra_details["failed_oracle"] = "verification_oracles._fit_did_static"
                    extra_details["reason"] = "oracle_unstable_or_term_mismatch"
        else:
            work_frame = frame.copy(deep=True)
            inter_col = "__ks_did_inter"
            while inter_col in work_frame.columns:
                inter_col += "_"
            work_frame[inter_col] = (
                work_frame[ctx["treat"]].to_numpy(dtype=np.float64)
                * work_frame[ctx["post"]].to_numpy(dtype=np.float64)
            )
            has_int = not bool(fe_cols)
            inter_label = f"{ctx['treat']}:{ctx['post']}"
            oracle_terms = [inter_col if t == inter_label else t for t in result.terms]
            regs = [t for t in oracle_terms if t not in ("Intercept", "const")]
            const_terms = [t for t in oracle_terms if t in ("Intercept", "const")]
            if fe_cols:
                declared_2x2 = [inter_col, *list(ctx.get("controls", []))]
                terms_2x2_ok = (
                    inter_label in result.terms
                    and inter_col not in result.terms
                    and len(set(oracle_terms)) == len(oracle_terms)
                    and inter_col in regs
                    and all(t in declared_2x2 for t in regs)
                    and not const_terms
                )
                expected_2x2_drop = [r for r in declared_2x2 if r not in regs]
                collin_2x2_ok = _check_dropped_collinear_genuine(work_frame, expected_2x2_drop, regs, fe_cols, None, result) if terms_2x2_ok else False
            else:
                declared_2x2 = [ctx["treat"], ctx["post"], inter_col, *list(ctx.get("controls", []))]
                terms_2x2_ok = (
                    inter_label in result.terms
                    and inter_col not in result.terms
                    and len(set(oracle_terms)) == len(oracle_terms)
                    and len(const_terms) == 1
                    and len(regs) == len(declared_2x2)
                    and set(regs) == set(declared_2x2)
                )
                collin_2x2_ok = _has_empty_or_absent_dropped_collinear(result)
            if not terms_2x2_ok or not collin_2x2_ok:
                extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
                extra_details["reason"] = "did_2x2_term_or_collinear_mismatch"
            elif len(fe_cols) <= 2:
                ssc_cfg = {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}
                rec_mock = {
                    "library": "pyfixest",
                    "vcov": {"type": result.vcov_type, "detail": vcov_val},
                    "inference": {"distribution": "t", "library_config": {"method": "feols", "is_iv": False, "vcov_detail": vcov_val, "ssc": ssc_cfg}},
                }
                orac = vo._fit_free_ols(work_frame, ctx["y"], regs, oracle_terms, has_int, fe_cols, cl_cols, rec_mock, policy)
                if orac and orac.get("stable") and len(orac["beta"]) == len(result.estimates):
                    oracle_name = "verification_oracles._fit_free_ols"
                    max_diff = float(np.max(np.abs(np.asarray(orac["beta"], dtype=float) - np.asarray(result.estimates, dtype=float))))
                    _compare_oracle_se(orac)
                else:
                    extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
                    extra_details["reason"] = "did_2x2_fe_oracle_unstable"
            else:
                orac_w = _oracle_wls_fe_sandwich(
                    work_frame, ctx["y"], regs, fe_cols, cl_cols, has_int, None, vcov_val, "pyfixest", oracle_terms, vo
                )
                if orac_w is not None:
                    oracle_name = "numpy_wls_sandwich"
                    max_diff = float(np.max(np.abs(orac_w["beta"] - np.asarray(result.estimates, dtype=float))))
                    if orac_w["se"] is not None and all(s is not None for s in result.std_errors):
                        _compare_se(orac_w["se"], result.std_errors)
                else:
                    extra_details["failed_oracle"] = "numpy_wls_sandwich"
                    extra_details["reason"] = "did_2x2_fe_oracle_failed"
    elif result.method == "iv_2sls":
        if not ctx.get("fe") and len(ctx.get("endog", [])) == 1 and ctx.get("vcov") in ("robust", "unadjusted"):
            iv_terms = ["const", *ctx.get("controls", []), ctx["endog"][0]]
            if (
                not _has_empty_or_absent_dropped_collinear(result)
                or len(set(result.terms)) != len(result.terms)
                or len(result.terms) != len(iv_terms)
                or set(result.terms) != set(iv_terms)
            ):
                extra_details["failed_oracle"] = "verification_oracles._fit_iv_2sls"
                extra_details["reason"] = "iv_term_or_collinear_mismatch"
            else:
                orac = vo._fit_iv_2sls(
                    frame, ctx["y"], ctx["endog"][0], ctx.get("controls", []), ctx["instruments"], ctx["vcov"], policy
                )
                if orac and orac.get("stable") and len(orac["beta"]) == len(result.estimates):
                    iv_idx = {t: i for i, t in enumerate(iv_terms)}
                    perm = [iv_idx[t] for t in result.terms]
                    oracle_name = "verification_oracles._fit_iv_2sls"
                    max_diff = float(np.max(np.abs(np.asarray(orac["beta"], dtype=float)[perm] - np.asarray(result.estimates, dtype=float))))
                    if orac.get("cov_ok") and orac.get("se") is not None and all(s is not None for s in result.std_errors):
                        se_ref_iv = np.asarray(orac["se"], dtype=float)[perm]
                        if ctx.get("debiased") and len(frame) > len(iv_terms):
                            se_ref_iv = se_ref_iv * math.sqrt(float(len(frame)) / float(len(frame) - len(iv_terms)))
                        _compare_se(se_ref_iv, result.std_errors)
                else:
                    extra_details["failed_oracle"] = "verification_oracles._fit_iv_2sls"
                    extra_details["reason"] = "iv_oracle_unstable"
        else:
            orac_iv = _oracle_iv_2sls_numpy(frame, result, ctx, vo)
            if orac_iv is not None:
                oracle_name = "numpy_fwl_2sls"
                max_diff = float(np.max(np.abs(orac_iv["beta"] - np.asarray(result.estimates, dtype=float))))
                if orac_iv["se"] is not None and all(s is not None for s in result.std_errors):
                    _compare_se(orac_iv["se"], result.std_errors)
            else:
                extra_details["failed_oracle"] = "numpy_fwl_2sls"
                extra_details["reason"] = "iv_fwl_oracle_failed"
    elif result.method == "staggered_did_did2s" and ctx.get("rel_time") is not None:
        rel_col = str(ctx["rel_time"])
        if (
            not _has_empty_or_absent_dropped_collinear(result)
            or len(set(result.terms)) != len(result.terms)
            or not all(t.startswith(f"{rel_col}::") for t in result.terms)
        ):
            extra_details["failed_oracle"] = "verification_oracles._estimate_did2s"
            extra_details["reason"] = "did2s_term_mismatch"
        else:
            orac = vo._estimate_did2s(
                frame,
                ctx["y"],
                ctx["treatment"],
                ctx["entity"],
                ctx["time"],
                rel_col,
                ctx["cluster"],
                ctx.get("controls", []),
                float(ctx["ref_period"]),
                policy,
            )
            if orac.get("status") == "ok" and len(result.terms) == len(orac["included_rel"]):
                diffs: list[float] = []
                ref_ses: list[float] = []
                obs_ses: list[float] = []
                matched_indices: set[int] = set()
                for rel_v, est_o, se_o in zip(orac["included_rel"], orac["delta"], orac["se"]):
                    cands = ["-inf"] if np.isneginf(rel_v) else [str(rel_v), str(float(rel_v))]
                    if not np.isneginf(rel_v) and float(rel_v).is_integer():
                        cands.append(str(int(rel_v)))
                    match_idx = next((i for i, t in enumerate(result.terms) if t in {f"{rel_col}::{s}" for s in cands}), None)
                    if match_idx is not None:
                        matched_indices.add(match_idx)
                        diffs.append(abs(float(est_o) - float(result.estimates[match_idx])))
                        if result.std_errors[match_idx] is not None:
                            ref_ses.append(float(se_o))
                            obs_ses.append(float(result.std_errors[match_idx]))
                if diffs and len(matched_indices) == len(result.terms) == len(orac["included_rel"]):
                    oracle_name = "verification_oracles._estimate_did2s"
                    max_diff = float(max(diffs))
                    if len(ref_ses) == len(diffs):
                        _compare_se(ref_ses, obs_ses)
                else:
                    extra_details["failed_oracle"] = "verification_oracles._estimate_did2s"
                    extra_details["reason"] = "did2s_term_mismatch"
            else:
                extra_details["failed_oracle"] = "verification_oracles._estimate_did2s"
                extra_details["reason"] = (
                    "did2s_term_mismatch"
                    if orac.get("status") == "ok"
                    else str(orac.get("status", "did2s_oracle_failed"))
                )
    elif result.method == "staggered_did_did2s":
        tr_col = str(ctx["treatment"])
        tr_prefix = f"{tr_col}::"
        lvl_ok = False
        if (
            _has_empty_or_absent_dropped_collinear(result)
            and len(result.terms) == 1
            and result.terms[0].startswith(tr_prefix)
        ):
            try:
                lvl = float(result.terms[0][len(tr_prefix):])
                lvl_ok = math.isfinite(lvl) and bool(np.isclose(lvl, 1.0))
            except ValueError:
                lvl_ok = False
        if not lvl_ok:
            extra_details["failed_oracle"] = "numpy_gardner_2stage"
            extra_details["reason"] = "did2s_term_mismatch"
        else:
            tr_vals = frame[tr_col].to_numpy(dtype=np.float64)
            not_yet = tr_vals == 0.0
            grp_mask = np.isclose(tr_vals, 1.0)
            if bool(not_yet.any()) and bool(grp_mask.any()):
                ent_dum = pd.get_dummies(frame[ctx["entity"]], drop_first=False, dtype=np.float64).to_numpy()
                time_dum = pd.get_dummies(frame[ctx["time"]], drop_first=True, dtype=np.float64).to_numpy()
                ctrl_mat = (
                    frame[ctx["controls"]].to_numpy(dtype=np.float64)
                    if ctx.get("controls")
                    else np.empty((len(frame), 0), dtype=np.float64)
                )
                design_fs = np.column_stack([ctrl_mat, ent_dum, time_dum])
                y_vec = frame[ctx["y"]].to_numpy(dtype=np.float64)
                gamma = np.linalg.lstsq(design_fs[not_yet], y_vec[not_yet], rcond=None)[0]
                y_res = y_vec - design_fs @ gamma
                att_hat = float(np.mean(y_res[grp_mask]))
                oracle_name = "numpy_gardner_2stage"
                max_diff = float(abs(att_hat - float(result.estimates[0])))
                if result.std_errors[0] is not None and ctx.get("cluster") in frame.columns:
                    x10 = design_fs[not_yet]
                    s_vec = np.linalg.lstsq(x10.T @ x10, design_fs[grp_mask].sum(axis=0), rcond=None)[0]
                    second_u = y_res - att_hat * grp_mask.astype(np.float64)
                    psi = (grp_mask.astype(np.float64) * second_u - not_yet.astype(np.float64) * (design_fs @ s_vec) * y_res) / float(np.sum(grp_mask))
                    cl_codes = pd.factorize(frame[ctx["cluster"]], sort=False)[0]
                    w_g = np.bincount(cl_codes, weights=psi)
                    se_o = math.sqrt(float(np.sum(w_g * w_g)))
                    _compare_se([se_o], [result.std_errors[0]])
            else:
                extra_details["failed_oracle"] = "numpy_gardner_2stage"
                extra_details["reason"] = "no_untreated_observations"
    elif result.method == "staggered_did_sa":
        sa_res = _oracle_sun_abraham_numpy(data, result, ctx, vo)
        if sa_res is not None:
            oracle_name = "numpy_qr_fwl_sa"
            max_diff, sa_ref_se, sa_obs_se = sa_res
            if sa_ref_se:
                _compare_se(sa_ref_se, sa_obs_se)
            extra_details["note"] = "已完成独立纯 NumPy FWL + 列主元 QR + CRV1 队列权重核验"
        else:
            extra_details["failed_oracle"] = "numpy_qr_fwl_sa"
            extra_details["reason"] = "sun_abraham_oracle_failed"
    elif result.method in ("rdd_sharp", "rdd_fuzzy"):
        rdd_terms_ok = (
            result.terms == ["Conventional", "Bias-Corrected", "Robust"]
            and len(result.estimates) == 3
        )
        use_fast_ll = (
            result.method == "rdd_sharp"
            and ctx.get("p") == 1
            and ctx.get("kernel") == "triangular"
            and ctx.get("cluster") is None
            and not ctx.get("covariates")
            and abs(float(ctx["h_left"]) - float(ctx["h_right"])) <= 1e-9
        )
        if not rdd_terms_ok:
            extra_details["failed_oracle"] = "verification_oracles._rdd_local_linear" if use_fast_ll else "numpy_local_poly_rdd"
            extra_details["reason"] = "rdd_term_mismatch"
        else:
            rdd_map = _oracle_rdd_local_poly_numpy(frame, ctx)
            if use_fast_ll:
                xc = frame[ctx["running"]].to_numpy(dtype=np.float64) - float(ctx["cutoff"])
                y_v = frame[ctx["y"]].to_numpy(dtype=np.float64)
                cov_m = np.empty((len(frame), 0), dtype=np.float64)
                est_o, _, _, _, err_r = vo._rdd_local_linear(xc, y_v, cov_m, float(ctx["h_left"]), policy["maxCondition"])
                if err_r is None and est_o is not None and rdd_map is not None:
                    diffs_rd = []
                    for term, est_obs in zip(result.terms, result.estimates):
                        ref_val = float(est_o) if term == "Conventional" else rdd_map[term]
                        diffs_rd.append(abs(ref_val - float(est_obs)))
                    oracle_name = "verification_oracles._rdd_local_linear"
                    max_diff = float(max(diffs_rd))
                else:
                    extra_details["failed_oracle"] = "verification_oracles._rdd_local_linear"
                    extra_details["reason"] = err_r or "rdd_oracle_failed"
            elif rdd_map is not None:
                oracle_name = "numpy_local_poly_rdd"
                max_diff = float(max(abs(rdd_map[t] - float(e)) for t, e in zip(result.terms, result.estimates)))
            else:
                extra_details["failed_oracle"] = "numpy_local_poly_rdd"
                extra_details["reason"] = "rdd_local_poly_oracle_failed"
    elif result.method == "psm_nn":
        expected_psm_term = f"{ctx['estimand']}({ctx['treat']})"
        if result.terms != [expected_psm_term]:
            extra_details["failed_oracle"] = "verification_oracles._fit_psm_matching"
            extra_details["reason"] = "psm_term_mismatch"
        else:
            orac = vo._fit_psm_matching(frame, ctx["y"], ctx["treat"], ctx["covariates"], ctx.get("unit"), policy)
            if orac.get("status") == "ok" and len(result.estimates) == 1:
                oracle_name = "verification_oracles._fit_psm_matching"
                max_diff = float(abs(float(orac["att"]) - float(result.estimates[0])))
            else:
                extra_details["failed_oracle"] = "verification_oracles._fit_psm_matching"
                extra_details["reason"] = str(orac.get("status", "psm_nn_oracle_failed"))
    elif result.method == "psm_ra":
        expected_psm_term = f"{ctx['estimand']}({ctx['treat']})"
        x_d = np.column_stack([np.ones(len(frame), dtype=np.float64), frame[ctx["covariates"]].to_numpy(dtype=np.float64)])
        t_v = frame[ctx["treat"]].to_numpy(dtype=np.float64)
        y_v = frame[ctx["y"]].to_numpy(dtype=np.float64)
        trt_m = t_v == 1.0
        ctrl_m = t_v == 0.0
        if (
            result.terms == [expected_psm_term]
            and int(trt_m.sum()) > x_d.shape[1]
            and int(ctrl_m.sum()) > x_d.shape[1]
            and int(np.linalg.matrix_rank(x_d[trt_m])) == x_d.shape[1]
            and int(np.linalg.matrix_rank(x_d[ctrl_m])) == x_d.shape[1]
            and len(result.estimates) == 1
        ):
            x1, y1 = x_d[trt_m], y_v[trt_m]
            x0, y0 = x_d[ctrl_m], y_v[ctrl_m]
            b1 = np.linalg.lstsq(x1, y1, rcond=None)[0]
            b0 = np.linalg.lstsq(x0, y0, rcond=None)[0]
            mu1, mu0 = x_d @ b1, x_d @ b0
            r1, r0 = y1 - x1 @ b1, y0 - x0 @ b0
            b1_inv, b0_inv = np.linalg.inv(x1.T @ x1), np.linalg.inv(x0.T @ x0)
            cov1 = (len(y1) / float(len(y1) - x_d.shape[1])) * (b1_inv @ (x1.T @ ((r1 * r1)[:, None] * x1)) @ b1_inv)
            cov0 = (len(y0) / float(len(y0) - x_d.shape[1])) * (b0_inv @ (x0.T @ ((r0 * r0)[:, None] * x0)) @ b0_inv)
            if ctx.get("estimand") == "ATE":
                diff_hat = mu1 - mu0
                est_o = float(np.mean(diff_hat))
                xbar = np.mean(x_d, axis=0)
                v_param = float(xbar @ (cov1 + cov0) @ xbar)
                v_emp = float(np.var(diff_hat, ddof=1) / len(y_v))
                se_o = math.sqrt(max(v_param + v_emp, 1e-16))
            else:
                diff_t = (mu1 - mu0)[trt_m]
                est_o = float(np.mean(diff_t))
                xbar_t = np.mean(x1, axis=0)
                v_param = float(xbar_t @ (cov1 + cov0) @ xbar_t)
                v_emp = float(np.var(diff_t, ddof=1) / int(trt_m.sum()))
                se_o = math.sqrt(max(v_param + v_emp, 1e-16))
            oracle_name = "numpy_ols_ra_check"
            max_diff = float(abs(est_o - float(result.estimates[0])))
            if result.std_errors[0] is not None:
                _compare_se([se_o], [result.std_errors[0]])
        else:
            extra_details["failed_oracle"] = "numpy_ols_ra_check"
            extra_details["reason"] = "psm_term_mismatch" if result.terms != [expected_psm_term] else "ra_rank_or_sample_insufficient"
    elif result.method in ("psm_ipw", "psm_aipw", "logit", "probit", "poisson", "ppml", "nb2", "mnlogit", "ordered_logit"):
        from scipy import optimize, special

        if result.method in ("poisson", "ppml") and ctx.get("fe"):
            regs = list(ctx["regressors"])
            terms_ok_fe_p = len(set(result.terms)) == len(result.terms) and len(result.terms) == len(regs) and set(result.terms) == set(regs)
            beta_fepois = _oracle_poisson_fe_irls(frame, ctx["y"], regs, list(ctx["fe"])) if terms_ok_fe_p else None
            if terms_ok_fe_p and beta_fepois is not None and len(beta_fepois) == len(result.estimates):
                beta_map = dict(zip(regs, beta_fepois))
                oracle_name = "scipy_fwl_irls_poisson"
                max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(result.terms, result.estimates)))
            else:
                extra_details["failed_oracle"] = "scipy_fwl_irls_poisson"
                extra_details["reason"] = "poisson_fe_term_mismatch" if not terms_ok_fe_p else "fepois_irls_did_not_converge"
        elif result.method in ("logit", "probit", "poisson", "ppml") and not ctx.get("fe"):
            regs = list(ctx["regressors"])
            expected_dc_terms = ["const", *regs]
            mapped_dc_terms = ["const" if t == "Intercept" else t for t in result.terms]
            dc_terms_ok = (
                len(set(result.terms)) == len(result.terms)
                and len(set(mapped_dc_terms)) == len(mapped_dc_terms)
                and len(mapped_dc_terms) == len(expected_dc_terms)
                and set(mapped_dc_terms) == set(expected_dc_terms)
            )
            x_d = np.column_stack([np.ones(len(frame), dtype=np.float64), frame[regs].to_numpy(dtype=np.float64)])
            y_v = frame[ctx["y"]].to_numpy(dtype=np.float64)
            if not dc_terms_ok:
                extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                extra_details["reason"] = f"{result.method}_term_mismatch"
            elif result.method == "logit":
                opt = optimize.minimize(
                    lambda b: float(np.sum(np.logaddexp(0.0, x_d @ b) - y_v * (x_d @ b))),
                    np.zeros(x_d.shape[1]),
                    jac=lambda b: x_d.T @ (special.expit(x_d @ b) - y_v),
                    method="L-BFGS-B",
                    options={"ftol": 1e-15, "gtol": 1e-11, "maxiter": 1000},
                )
                if opt.success and len(opt.x) == len(result.estimates):
                    beta_map = dict(zip(expected_dc_terms, opt.x))
                    oracle_name = "scipy_lbfgsb_mle_check"
                    max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(mapped_dc_terms, result.estimates)))
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "logit_mle_did_not_converge"
            elif result.method == "probit":
                log_sqrt_2pi = 0.5 * math.log(2.0 * math.pi)

                def _probit_nll_and_grad(b: np.ndarray) -> tuple[float, np.ndarray]:
                    eta = x_d @ b
                    lp1 = special.log_ndtr(eta)
                    lp0 = special.log_ndtr(-eta)
                    nll = float(-np.sum(np.where(y_v > 0.5, lp1, lp0)))
                    log_phi = -0.5 * eta * eta - log_sqrt_2pi
                    g_i = np.where(y_v > 0.5, -np.exp(log_phi - lp1), np.exp(log_phi - lp0))
                    return nll, x_d.T @ g_i

                opt = optimize.minimize(
                    lambda b: _probit_nll_and_grad(b)[0],
                    np.zeros(x_d.shape[1]),
                    jac=lambda b: _probit_nll_and_grad(b)[1],
                    method="L-BFGS-B",
                    options={"ftol": 1e-15, "gtol": 1e-11, "maxiter": 1000},
                )
                if opt.success and len(opt.x) == len(result.estimates):
                    beta_map = dict(zip(expected_dc_terms, opt.x))
                    oracle_name = "scipy_lbfgsb_mle_check"
                    max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(mapped_dc_terms, result.estimates)))
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "probit_mle_did_not_converge"
            else:  # poisson / ppml without FE
                def _nll_p(b: np.ndarray) -> float:
                    eta = np.clip(x_d @ b, -30.0, 30.0)
                    return float(np.sum(np.exp(eta) - y_v * eta))

                def _grad_p(b: np.ndarray) -> np.ndarray:
                    eta = np.clip(x_d @ b, -30.0, 30.0)
                    return x_d.T @ (np.exp(eta) - y_v)

                opt = optimize.minimize(_nll_p, np.zeros(x_d.shape[1]), jac=_grad_p, method="L-BFGS-B", options={"ftol": 1e-14, "gtol": 1e-10, "maxiter": 1000})
                if opt.success and len(opt.x) == len(result.estimates):
                    beta_map = dict(zip(expected_dc_terms, opt.x))
                    oracle_name = "scipy_lbfgsb_mle_check"
                    max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(mapped_dc_terms, result.estimates)))
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "poisson_mle_did_not_converge"
        elif result.method == "nb2":
            regs = list(ctx["regressors"])
            expected_nb_terms = ["const", *regs]
            mapped_nb_terms = ["const" if t == "Intercept" else t for t in result.terms]
            nb_terms_ok = (
                len(set(result.terms)) == len(result.terms)
                and len(set(mapped_nb_terms)) == len(mapped_nb_terms)
                and len(mapped_nb_terms) == len(expected_nb_terms)
                and set(mapped_nb_terms) == set(expected_nb_terms)
            )
            if not nb_terms_ok:
                extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                extra_details["reason"] = "nb2_term_mismatch"
            else:
                x_d = np.column_stack([np.ones(len(frame), dtype=np.float64), frame[regs].to_numpy(dtype=np.float64)])
                y_v = frame[ctx["y"]].to_numpy(dtype=np.float64)
                k_b = x_d.shape[1]
                b_pois = optimize.minimize(
                    lambda b: float(np.sum(np.exp(np.clip(x_d @ b, -20.0, 20.0)) - y_v * np.clip(x_d @ b, -20.0, 20.0))),
                    np.zeros(k_b),
                    jac=lambda b: x_d.T @ (np.exp(np.clip(x_d @ b, -20.0, 20.0)) - y_v),
                    method="L-BFGS-B",
                ).x
                y_max = int(np.max(y_v)) if len(y_v) else 0
                if y_max <= 2000:
                    nz_vals, nz_cnts = np.unique(y_v[y_v > 0].astype(np.int64), return_counts=True)
                    j_terms = [(np.arange(int(yv), dtype=np.float64), int(cnt)) for yv, cnt in zip(nz_vals, nz_cnts)]
                else:
                    j_terms = []

                def _nb2_nll_grad(params: np.ndarray) -> tuple[float, np.ndarray]:
                    b, alpha = params[:k_b], float(params[k_b])
                    eta = np.clip(x_d @ b, -25.0, 25.0)
                    mu = np.exp(eta)
                    amu = alpha * mu
                    inv_a = 1.0 / alpha
                    if j_terms and (y_max <= 2000 or alpha <= 1e-4):
                        ll_comb = sum(cnt * float(np.sum(np.log1p(alpha * js))) for js, cnt in j_terms)
                        da_comb = sum(cnt * float(np.sum(js / (1.0 + alpha * js))) for js, cnt in j_terms)
                    else:
                        ll_comb = float(np.sum(special.gammaln(y_v + inv_a) - special.gammaln(inv_a))) + float(np.sum(y_v)) * math.log(alpha)
                        da_comb = float(np.sum((special.digamma(inv_a) - special.digamma(y_v + inv_a)) / (alpha * alpha))) + float(np.sum(y_v)) / alpha
                    ll = ll_comb + float(np.sum(y_v * eta - (y_v + inv_a) * np.log1p(amu)))
                    g_b = -(x_d.T @ ((y_v - mu) / (1.0 + amu)))
                    if alpha <= 1e-4:
                        term_a = (mu * mu) * (0.5 - (2.0 / 3.0) * amu + 0.75 * (amu * amu))
                    else:
                        term_a = (np.log1p(amu) - amu / (1.0 + amu)) / (alpha * alpha)
                    da = da_comb + float(np.sum(term_a - y_v * mu / (1.0 + amu)))
                    return -ll, np.concatenate([g_b, [-da]])

                init_nb = np.concatenate([b_pois, [0.5]])
                bounds_nb = [(None, None)] * k_b + [(1e-12, 100.0)]
                opt = optimize.minimize(
                    lambda p: _nb2_nll_grad(p)[0],
                    init_nb,
                    jac=lambda p: _nb2_nll_grad(p)[1],
                    method="L-BFGS-B",
                    bounds=bounds_nb,
                    options={"ftol": 1e-15, "gtol": 1e-11, "maxiter": 1000},
                )
                if opt.success and len(result.estimates) == k_b:
                    alpha_o = float(opt.x[k_b])
                    alpha_res = result.diagnostics.get("alpha")
                    alpha_ok = (alpha_res is None) or (alpha_o <= 1e-4) or (abs(alpha_o - float(alpha_res)) <= max(tol, 1e-4))
                    if alpha_ok:
                        beta_map = dict(zip(expected_nb_terms, opt.x[:k_b]))
                        oracle_name = "scipy_lbfgsb_mle_check"
                        max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(mapped_nb_terms, result.estimates)))
                    else:
                        extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                        extra_details["reason"] = "nb2_alpha_mismatch"
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "nb2_mle_did_not_converge"
        elif result.method == "mnlogit":
            regs = list(ctx["regressors"])
            x_d = np.column_stack([np.ones(len(frame), dtype=np.float64), frame[regs].to_numpy(dtype=np.float64)])
            y_s = frame[ctx["y"]]
            if isinstance(y_s.dtype, pd.CategoricalDtype):
                y_s = y_s.cat.remove_unused_categories()
                y_codes = y_s.cat.codes.to_numpy(dtype=np.int64)
                cats_raw = list(y_s.cat.categories)
                n_cats = len(cats_raw)
            else:
                cats_arr, y_codes = np.unique(y_s.to_numpy(), return_inverse=True)
                cats_raw = cats_arr.tolist()
                n_cats = len(cats_raw)
            k_exog = x_d.shape[1]
            n_eq = n_cats - 1
            expected_exog = ["const", *regs]
            expected_alts = [_format_mnlogit_alt_label(c) for c in cats_raw[1:]] if n_eq >= 1 else []
            expected_terms = [f"{alt}:{exog}" for alt in expected_alts for exog in expected_exog]
            mnl_terms_ok = (
                n_eq >= 1
                and len(expected_alts) == n_eq
                and len(set(expected_alts)) == n_eq
                and len(set(expected_terms)) == len(expected_terms)
                and len(set(result.terms)) == len(result.terms)
                and result.terms == expected_terms
                and len(result.estimates) == len(expected_terms)
            )
            if len(y_codes) > 0 and int(y_codes.min()) >= 0 and n_eq >= 1 and mnl_terms_ok:
                y_ind = np.zeros((len(y_codes), n_eq), dtype=np.float64)
                for j in range(1, n_cats):
                    y_ind[y_codes == j, j - 1] = 1.0

                def _mnl_nll(flat: np.ndarray) -> float:
                    b_mat = flat.reshape(k_exog, n_eq)
                    eta = np.column_stack([np.zeros(len(x_d), dtype=np.float64), x_d @ b_mat])
                    lse = special.logsumexp(eta, axis=1)
                    eta_y = np.sum(y_ind * eta[:, 1:], axis=1)
                    return float(np.sum(lse - eta_y))

                def _mnl_grad(flat: np.ndarray) -> np.ndarray:
                    b_mat = flat.reshape(k_exog, n_eq)
                    eta = np.column_stack([np.zeros(len(x_d), dtype=np.float64), x_d @ b_mat])
                    lse = special.logsumexp(eta, axis=1, keepdims=True)
                    probs = np.exp(eta - lse)[:, 1:]
                    return (x_d.T @ (probs - y_ind)).ravel()

                opt = optimize.minimize(
                    _mnl_nll,
                    np.zeros(k_exog * n_eq, dtype=np.float64),
                    jac=_mnl_grad,
                    method="L-BFGS-B",
                    options={"ftol": 1e-15, "gtol": 1e-11, "maxiter": 1000},
                )
                if opt.success and len(opt.x) == k_exog * n_eq:
                    b_mat = opt.x.reshape(k_exog, n_eq)
                    pair_beta = {
                        (alt, exog): float(b_mat[j, eq_idx])
                        for eq_idx, alt in enumerate(expected_alts)
                        for j, exog in enumerate(expected_exog)
                    }
                    term_to_pair = {
                        f"{alt}:{exog}": (alt, exog)
                        for alt in expected_alts
                        for exog in expected_exog
                    }
                    oracle_name = "scipy_lbfgsb_mle_check"
                    max_diff = float(
                        max(abs(pair_beta[term_to_pair[t]] - float(e)) for t, e in zip(result.terms, result.estimates))
                    )
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "mnlogit_mle_did_not_converge"
            else:
                extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                extra_details["reason"] = "mnlogit_term_mismatch" if not mnl_terms_ok else "mnlogit_dimension_mismatch"
        elif result.method == "ordered_logit":
            regs = list(ctx["regressors"])
            x_d = frame[regs].to_numpy(dtype=np.float64)
            y_s = frame[ctx["y"]]
            y_valid_dtype = False
            y_codes = np.empty(0, dtype=np.int64)
            n_cats = 0
            expected_cuts: list[str] = []
            if isinstance(y_s.dtype, pd.CategoricalDtype):
                if y_s.cat.ordered:
                    y_s = y_s.cat.remove_unused_categories()
                    cats_ord = list(y_s.cat.categories)
                    y_codes = y_s.cat.codes.to_numpy(dtype=np.int64)
                    n_cats = len(cats_ord)
                    expected_cuts = [f"{cats_ord[j]}/{cats_ord[j + 1]}" for j in range(max(0, n_cats - 1))]
                    y_valid_dtype = True
            elif pd.api.types.is_numeric_dtype(y_s.dtype) and not pd.api.types.is_bool_dtype(y_s.dtype):
                y_v = y_s.to_numpy(dtype=np.float64)
                if bool(np.all(np.isfinite(y_v))) and bool(np.all(np.mod(y_v, 1.0) == 0.0)):
                    y_levels, y_codes = np.unique(y_v.astype(np.int64), return_inverse=True)
                    n_cats = len(y_levels)
                    expected_cuts = [f"{int(y_levels[j])}/{int(y_levels[j + 1])}" for j in range(max(0, n_cats - 1))]
                    y_valid_dtype = True
            k_x = x_d.shape[1]
            n_cuts = n_cats - 1
            expected_ord_terms = [*regs, *expected_cuts]
            ord_terms_ok = (
                y_valid_dtype
                and n_cuts >= 2
                and len(y_codes) > 0
                and int(y_codes.min()) >= 0
                and len(expected_cuts) == n_cuts
                and len(set(expected_ord_terms)) == len(expected_ord_terms)
                and len(set(result.terms)) == len(result.terms)
                and result.terms == expected_ord_terms
                and len(result.estimates) == len(expected_ord_terms)
            )
            if n_cuts >= 2 and ord_terms_ok:
                hi_mask = y_codes < (n_cats - 1)
                lo_mask = y_codes > 0

                def _ord_nll_grad(params: np.ndarray) -> tuple[float, np.ndarray]:
                    beta, t_raw = params[:k_x], params[k_x:]
                    deltas = np.exp(np.clip(t_raw[1:], -20.0, 20.0))
                    cuts = np.empty(n_cuts, dtype=np.float64)
                    cuts[0] = t_raw[0]
                    if n_cuts > 1:
                        cuts[1:] = t_raw[0] + np.cumsum(deltas)
                    xb = x_d @ beta
                    f_hi_cdf = np.ones(len(y_codes), dtype=np.float64)
                    f_lo_cdf = np.zeros(len(y_codes), dtype=np.float64)
                    f_hi_pdf = np.zeros(len(y_codes), dtype=np.float64)
                    f_lo_pdf = np.zeros(len(y_codes), dtype=np.float64)
                    if bool(hi_mask.any()):
                        v_hi = special.expit(cuts[y_codes[hi_mask]] - xb[hi_mask])
                        f_hi_cdf[hi_mask] = v_hi
                        f_hi_pdf[hi_mask] = v_hi * (1.0 - v_hi)
                    if bool(lo_mask.any()):
                        v_lo = special.expit(cuts[y_codes[lo_mask] - 1] - xb[lo_mask])
                        f_lo_cdf[lo_mask] = v_lo
                        f_lo_pdf[lo_mask] = v_lo * (1.0 - v_lo)
                    prob = np.maximum(f_hi_cdf - f_lo_cdf, 1e-300)
                    nll = float(-np.sum(np.log(prob)))
                    g_beta = x_d.T @ ((f_hi_pdf - f_lo_pdf) / prob)
                    g_cuts = np.zeros(n_cuts, dtype=np.float64)
                    np.add.at(g_cuts, y_codes[hi_mask], -f_hi_pdf[hi_mask] / prob[hi_mask])
                    np.add.at(g_cuts, y_codes[lo_mask] - 1, f_lo_pdf[lo_mask] / prob[lo_mask])
                    suffix = np.cumsum(g_cuts[::-1])[::-1]
                    g_t = np.empty(n_cuts, dtype=np.float64)
                    g_t[0] = suffix[0]
                    if n_cuts > 1:
                        g_t[1:] = suffix[1:] * deltas
                    return nll, np.concatenate([g_beta, g_t])

                init_ord = np.zeros(k_x + n_cuts, dtype=np.float64)
                init_ord[k_x] = -1.0
                opt = optimize.minimize(
                    lambda p: _ord_nll_grad(p)[0],
                    init_ord,
                    jac=lambda p: _ord_nll_grad(p)[1],
                    method="L-BFGS-B",
                    options={"ftol": 1e-15, "gtol": 1e-11, "maxiter": 1000},
                )
                if opt.success and len(opt.x) == len(expected_ord_terms):
                    beta_map = dict(zip(expected_ord_terms, opt.x))
                    oracle_name = "scipy_lbfgsb_mle_check"
                    max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(result.terms, result.estimates)))
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "ordered_logit_mle_did_not_converge"
            else:
                extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                extra_details["reason"] = "ordered_logit_term_mismatch" if not ord_terms_ok else "ordered_logit_dimension_mismatch"
        else:  # psm_ipw / psm_aipw
            expected_psm_term = f"{ctx['estimand']}({ctx['treat']})"
            if result.terms != [expected_psm_term]:
                extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                extra_details["reason"] = "psm_term_mismatch"
            else:
                x_d = np.column_stack([np.ones(len(frame), dtype=np.float64), frame[ctx["covariates"]].to_numpy(dtype=np.float64)])
                t_v = frame[ctx["treat"]].to_numpy(dtype=np.float64)
                y_v = frame[ctx["y"]].to_numpy(dtype=np.float64)
                opt = optimize.minimize(
                    lambda b: float(np.sum(np.logaddexp(0.0, x_d @ b) - t_v * (x_d @ b))),
                    np.zeros(x_d.shape[1]),
                    jac=lambda b: x_d.T @ (special.expit(x_d @ b) - t_v),
                    method="L-BFGS-B",
                    options={"ftol": 1e-15, "gtol": 1e-12},
                )
                if opt.success and len(result.estimates) == 1:
                    ps_o = special.expit(x_d @ opt.x)
                    lo_b, hi_b = ctx["overlap_bounds"]
                    ps_c = np.clip(ps_o, max(lo_b, 1e-6), min(hi_b, 1.0 - 1e-6))
                    if result.method == "psm_ipw":
                        w_o = np.where(t_v == 1.0, 1.0 / ps_c, 1.0 / (1.0 - ps_c)) if ctx["estimand"] == "ATE" else np.where(t_v == 1.0, 1.0, ps_c / (1.0 - ps_c))
                        est_o = float(np.average(y_v[t_v == 1.0], weights=w_o[t_v == 1.0]) - np.average(y_v[t_v == 0.0], weights=w_o[t_v == 0.0]))
                    else:
                        b1 = np.linalg.lstsq(x_d[t_v == 1.0], y_v[t_v == 1.0], rcond=None)[0]
                        b0 = np.linalg.lstsq(x_d[t_v == 0.0], y_v[t_v == 0.0], rcond=None)[0]
                        mu1, mu0 = x_d @ b1, x_d @ b0
                        psi_o = (mu1 - mu0) + (t_v / ps_c) * (y_v - mu1) - ((1.0 - t_v) / (1.0 - ps_c)) * (y_v - mu0)
                        est_o = float(np.mean(psi_o))
                    oracle_name = "scipy_lbfgsb_mle_check"
                    max_diff = float(abs(est_o - float(result.estimates[0])))
                else:
                    extra_details["failed_oracle"] = "scipy_lbfgsb_mle_check"
                    extra_details["reason"] = "ps_logit_did_not_converge"
    elif result.method == "panel_fd":
        if ctx.get("add_constant"):
            extra_details["failed_oracle"] = "numpy_first_difference_ols"
            extra_details["reason"] = "fd_constant_not_supported"
        else:
            regs = list(ctx["regressors"])
            fd_terms_ok = len(set(result.terms)) == len(result.terms) and len(result.terms) == len(regs) and set(result.terms) == set(regs)
            swork = frame.sort_values([ctx["entity"], ctx["time"]], kind="mergesort").reset_index(drop=True)
            time_rank = swork[ctx["time"]].rank(method="dense").astype(np.float64)
            consec_mask = (time_rank.groupby(swork[ctx["entity"]], sort=False, observed=True).diff() == 1.0).fillna(False).to_numpy(dtype=bool)
            dy_sub = swork.groupby(ctx["entity"], sort=False, observed=True)[ctx["y"]].diff().iloc[consec_mask]
            dx_sub = swork.groupby(ctx["entity"], sort=False, observed=True)[regs].diff().iloc[consec_mask]
            valid_fd = dy_sub.notna().to_numpy(dtype=bool) & dx_sub.notna().all(axis=1).to_numpy(dtype=bool)
            dy = dy_sub.to_numpy(dtype=np.float64)[valid_fd]
            dx_m = dx_sub.to_numpy(dtype=np.float64)[valid_fd]
            if (
                fd_terms_ok
                and len(dx_m) == int(result.nobs)
                and len(dx_m) > dx_m.shape[1]
                and dx_m.shape[1] == len(result.estimates)
                and int(np.linalg.matrix_rank(dx_m)) == dx_m.shape[1]
            ):
                beta_fd = np.linalg.lstsq(dx_m, dy, rcond=None)[0]
                beta_map = dict(zip(regs, beta_fd))
                oracle_name = "numpy_first_difference_ols"
                max_diff = float(max(abs(float(beta_map[t]) - float(e)) for t, e in zip(result.terms, result.estimates)))
            else:
                extra_details["failed_oracle"] = "numpy_first_difference_ols"
                if not fd_terms_ok:
                    extra_details["reason"] = "fd_term_mismatch"
                elif len(dx_m) != int(result.nobs):
                    extra_details["reason"] = "fd_nobs_mismatch"
                else:
                    extra_details["reason"] = "fd_rank_or_df_insufficient"
    elif result.method == "panel_fe":
        fe_list = ([ctx["entity"]] if ctx.get("entity_effects") else []) + ([ctx["time"]] if ctx.get("time_effects") else [])
        declared_regs = list(ctx["regressors"])
        use_const = bool(ctx.get("add_constant"))
        slope_terms = [t for t in result.terms if t not in ("Intercept", "const")]
        const_terms = [t for t in result.terms if t in ("Intercept", "const")]
        terms_ok = (
            len(set(result.terms)) == len(result.terms)
            and len(slope_terms) >= 1
            and all(t in declared_regs for t in slope_terms)
            and ((use_const and len(const_terms) == 1) or (not use_const and len(const_terms) == 0))
        )
        expected_dropped = [r for r in declared_regs if r not in slope_terms]
        collin_ok = _check_dropped_collinear_genuine(frame, expected_dropped, slope_terms, fe_list, None, result) if terms_ok else False
        if not terms_ok or not collin_ok:
            extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
            extra_details["reason"] = "panel_fe_term_or_collinear_mismatch"
        else:
            rec_mock = {"library": "linearmodels", "vcov": {"type": result.vcov_type, "detail": ""}, "inference": {"distribution": "t", "library_config": {"cov_type": ctx["cov_type"]}}}
            if not fe_list:
                orac = vo._fit_free_ols(frame, ctx["y"], slope_terms, result.terms, use_const, [], [], rec_mock, policy)
                if orac and orac.get("stable") and len(orac["beta"]) == len(result.estimates):
                    oracle_name = "verification_oracles._fit_free_ols"
                    max_diff = float(np.max(np.abs(np.asarray(orac["beta"], dtype=float) - np.asarray(result.estimates, dtype=float))))
                else:
                    extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
                    extra_details["reason"] = "panel_fe_oracle_unstable"
            else:
                orac = vo._fit_free_ols(frame, ctx["y"], slope_terms, slope_terms, False, fe_list, [], rec_mock, policy)
                if orac and orac.get("stable") and len(orac["beta"]) == len(slope_terms):
                    beta_slopes = np.asarray(orac["beta"], dtype=float)
                    if use_const:
                        y_v = frame[ctx["y"]].to_numpy(dtype=np.float64)
                        x_m = frame[slope_terms].to_numpy(dtype=np.float64)
                        const_hat = float(np.mean(y_v) - np.mean(x_m, axis=0) @ beta_slopes)
                        slope_map = dict(zip(slope_terms, beta_slopes))
                        beta_full = np.array([const_hat if t in ("Intercept", "const") else slope_map[t] for t in result.terms], dtype=np.float64)
                    else:
                        beta_full = beta_slopes
                    oracle_name = "verification_oracles._fit_free_ols"
                    max_diff = float(np.max(np.abs(beta_full - np.asarray(result.estimates, dtype=float))))
                else:
                    extra_details["failed_oracle"] = "verification_oracles._fit_free_ols"
                    extra_details["reason"] = "panel_fe_oracle_unstable"
    elif result.method == "panel_re":
        beta_re = _oracle_swamy_arora_re_numpy(frame, result, ctx)
        if beta_re is not None and len(beta_re) == len(result.estimates):
            oracle_name = "numpy_swamy_arora_re"
            max_diff = float(np.max(np.abs(beta_re - np.asarray(result.estimates, dtype=float))))
        else:
            extra_details["failed_oracle"] = "numpy_swamy_arora_re"
            extra_details["reason"] = "panel_re_oracle_failed"

    if (
        result.vcov_matrix is not None
        and all(s is not None for s in result.std_errors)
        and len(result.vcov_matrix) == len(result.std_errors)
    ):
        v_arr = np.asarray(result.vcov_matrix, dtype=np.float64)
        if v_arr.ndim == 2 and v_arr.shape == (len(result.std_errors), len(result.std_errors)) and bool(np.all(np.isfinite(v_arr))):
            v_diag = np.diagonal(v_arr)
            if bool(np.all(v_diag >= 0.0)):
                _compare_se(np.sqrt(v_diag), result.std_errors)
            else:
                se_mismatch = True

    passed_tol = (max_diff is not None) and math.isfinite(max_diff) and (max_diff <= tol)
    passed_se = (not se_mismatch) and (True if se_diff is None else (math.isfinite(se_diff) and (se_diff <= se_tol_abs or (se_rel_diff is not None and se_rel_diff <= se_tol_rel))))
    numeric_verified = bool(oracle_name != "sanity_gate" and passed_tol and passed_se)
    if not numeric_verified and oracle_name == "sanity_gate" and "reason" not in extra_details:
        extra_details["reason"] = "no_independent_numeric_oracle_verified"
    elif numeric_verified is False and passed_tol and not passed_se and "reason" not in extra_details:
        extra_details["reason"] = "se_mismatch"
    report = {
        "verified": bool(sanity["passed"] and numeric_verified),
        "numeric_verified": numeric_verified,
        "oracle": oracle_name,
        "tol": float(tol),
        "max_abs_diff": max_diff,
        "se_max_abs_diff": se_diff,
        "se_max_rel_diff": se_rel_diff,
        "sanity": sanity,
        "details": extra_details,
    }
    result.cross_check_report = report
    return report


def _demean_fe_alternating(
    values: np.ndarray,
    fe_codes_list: list[np.ndarray],
    fe_counts_list: list[np.ndarray],
    *,
    tol: float = 1e-11,
    max_iter: int = 1000,
) -> np.ndarray:
    import numpy as np

    out = np.asarray(values, dtype=np.float64).copy()
    if out.ndim == 1:
        out = out[:, None]
    if len(fe_codes_list) == 1:
        codes = fe_codes_list[0]
        counts = np.maximum(fe_counts_list[0], 1)[:, None]
        sums = np.zeros((counts.shape[0], out.shape[1]), dtype=np.float64)
        np.add.at(sums, codes, out)
        out -= (sums / counts)[codes]
        return out
    for _ in range(max_iter):
        max_delta = 0.0
        for codes, counts in zip(fe_codes_list, fe_counts_list):
            denom = np.maximum(counts, 1)[:, None]
            sums = np.zeros((denom.shape[0], out.shape[1]), dtype=np.float64)
            np.add.at(sums, codes, out)
            means = (sums / denom)[codes]
            step_max = float(np.max(np.abs(means)))
            if step_max > max_delta:
                max_delta = step_max
            out -= means
        if max_delta <= tol:
            break
    return out


def wild_cluster_bootstrap(
    data: Any,
    *,
    y: str,
    x: Sequence[str] | str,
    cluster: str,
    test_var: str | None = None,
    fixed_effects: Sequence[str] | str | None = None,
    add_constant: bool = True,
    weights_type: str = "rademacher",
    impose_null: bool = True,
    n_boot: int = 999,
    seed: int = 42,
    null_value: float = 0.0,
    small_sample_correction: bool = True,
) -> dict[str, Any]:
    """纯 NumPy 离线野聚类自助法（Cameron-Gelbach-Miller 2008 WCR-t / WCU-t）。"""
    import numpy as np
    import pandas as pd

    if not isinstance(data, pd.DataFrame):
        raise EngineError("INVALID_ARGUMENT", "data 必须是 pandas.DataFrame。", field="data")
    y_col = str(y or "").strip()
    if not y_col or y_col not in data.columns:
        raise EngineError("COLUMN_NOT_FOUND", f"找不到因变量列：{y_col or y}", field="y")
    cluster_col = str(cluster or "").strip()
    if not cluster_col or cluster_col not in data.columns:
        raise EngineError("COLUMN_NOT_FOUND", f"找不到聚类列：{cluster_col or cluster}", field="cluster")

    x_cols = [x] if isinstance(x, str) else [str(c) for c in x]
    if not x_cols or any(not c or c not in data.columns for c in x_cols):
        raise EngineError("COLUMN_NOT_FOUND", f"回归解释变量列缺失或无效：{x_cols}", field="x")
    if len(set(x_cols)) != len(x_cols):
        raise EngineError("INVALID_ARGUMENT", f"回归解释变量存在重复列：{x_cols}", field="x")

    fe_cols: list[str] = []
    if fixed_effects is not None:
        fe_cols = [fixed_effects] if isinstance(fixed_effects, str) else [str(c) for c in fixed_effects]
        if any(not c or c not in data.columns for c in fe_cols):
            raise EngineError("COLUMN_NOT_FOUND", f"固定效应列不存在：{fe_cols}", field="fixed_effects")
        if len(set(fe_cols)) != len(fe_cols):
            raise EngineError("INVALID_ARGUMENT", f"固定效应存在重复列：{fe_cols}", field="fixed_effects")

    target = str(test_var).strip() if test_var is not None else x_cols[0]
    if target not in x_cols:
        raise EngineError("INVALID_ARGUMENT", f"被检验变量 {target!r} 必须在 x 中。", field="test_var")
    if target in fe_cols or y_col in x_cols or y_col in fe_cols:
        raise EngineError("INVALID_ARGUMENT", "因变量、被检验变量与固定效应列之间存在非法重叠。", field="test_var")

    wtype = str(weights_type or "rademacher").strip().lower()
    if wtype not in ("rademacher", "webb", "mammen"):
        raise EngineError("INVALID_ARGUMENT", f"不支持的权重类型：{weights_type}", field="weights_type")
    try:
        n_boot_int = int(n_boot)
    except (TypeError, ValueError) as exc:
        raise EngineError("INVALID_ARGUMENT", f"n_boot 必须为整数：{n_boot}", field="n_boot") from exc
    if n_boot_int < 19:
        raise EngineError("INVALID_ARGUMENT", f"n_boot 必须 >= 19（当前为 {n_boot_int}）。", field="n_boot")
    null_val = float(null_value)
    if not math.isfinite(null_val):
        raise EngineError("INVALID_ARGUMENT", "null_value 必须为有限数值。", field="null_value")

    _validate_categorical_fe_cluster_cols(
        data,
        [cluster_col, *fe_cols],
        field_map={**{c: "fixed_effects" for c in fe_cols}, cluster_col: "cluster"},
    )

    used_cols: list[str] = []
    for c in [y_col, *x_cols, cluster_col, *fe_cols]:
        if c not in used_cols:
            used_cols.append(c)

    work = data[used_cols].copy()
    numeric_cols = [y_col, *x_cols]
    for col in numeric_cols:
        work[col] = pd.to_numeric(work[col], errors="coerce")
        work.loc[~np.isfinite(work[col].to_numpy(dtype=np.float64)), col] = np.nan
    total_rows = int(len(work))
    work = work.dropna(subset=used_cols).reset_index(drop=True)
    n_obs = int(len(work))
    dropped_missing = total_rows - n_obs
    if n_obs <= len(x_cols) + 2:
        raise EngineError("INSUFFICIENT_OBSERVATIONS", f"有效观测数({n_obs})过少，无法执行野聚类自助法。", field="data")

    _coerce_categorical_fe_cluster_dtypes(work, [cluster_col, *fe_cols])

    dropped_singletons = 0
    if fe_cols:
        keep_idx = _non_singleton_indices(work, fe_cols)
        dropped_singletons = int(len(work) - keep_idx.size)
        if dropped_singletons > 0:
            work = work.iloc[keep_idx].reset_index(drop=True)
            n_obs = int(len(work))
            if n_obs <= len(x_cols) + 2:
                raise EngineError("INSUFFICIENT_OBSERVATIONS", f"剔除固定效应单样本后有效观测数({n_obs})过少，无法执行野聚类自助法。", field="data")

    _, g_codes = np.unique(work[cluster_col].astype(str).to_numpy(), return_inverse=True)
    n_clusters = int(g_codes.max()) + 1 if n_obs > 0 else 0
    if n_clusters < 2:
        raise EngineError("INVALID_ARGUMENT", f"有效聚类簇数 G={n_clusters} < 2，无法执行野聚类自助法。", field="cluster")

    y_raw = work[y_col].to_numpy(dtype=np.float64)
    x_raw = work[x_cols].to_numpy(dtype=np.float64)

    fe_df_absorbed = 0
    if fe_cols:
        from .verification_oracles import _is_nested

        fe_codes_list: list[np.ndarray] = []
        fe_counts_list: list[np.ndarray] = []
        nonnested_levels: list[int] = []
        for fe_c in fe_cols:
            _, codes = np.unique(work[fe_c].astype(str).to_numpy(), return_inverse=True)
            counts = np.bincount(codes)
            fe_codes_list.append(codes)
            fe_counts_list.append(counts)
            if not _is_nested(codes, len(counts), g_codes):
                nonnested_levels.append(int(len(counts)))
        fe_df_absorbed = 1 + sum(lvl - 1 for lvl in nonnested_levels)
        combined = np.column_stack([y_raw, x_raw])
        demeaned = _demean_fe_alternating(combined, fe_codes_list, fe_counts_list, tol=1e-14, max_iter=5000)
        y_vec = demeaned[:, 0]
        x_mat = demeaned[:, 1:]
        col_names = list(x_cols)
    else:
        fe_codes_list = []
        fe_counts_list = []
        y_vec = y_raw
        if add_constant:
            x_mat = np.column_stack([np.ones(n_obs, dtype=np.float64), x_raw])
            col_names = ["Intercept", *x_cols]
        else:
            x_mat = x_raw
            col_names = list(x_cols)

    target_idx = col_names.index(target)
    if float(np.std(x_mat[:, target_idx])) <= 1e-12:
        raise EngineError("INVALID_ARGUMENT", f"被检验变量 {target!r} 在控制固定效应后无组内变异（被吸收）。", field="test_var")
    _check_design_full_rank(x_mat, label="Wild Cluster Bootstrap 设计矩阵")

    k = int(x_mat.shape[1])
    df_resid = max(1, n_obs - k - fe_df_absorbed)
    xtx = x_mat.T @ x_mat
    bread = np.linalg.pinv(xtx, rcond=1e-12)
    beta_hat = bread @ (x_mat.T @ y_vec)
    resid = y_vec - x_mat @ beta_hat

    # CR1 聚类三明治方差估计
    scores = np.zeros((n_clusters, k), dtype=np.float64)
    np.add.at(scores, g_codes, x_mat * resid[:, None])
    meat = scores.T @ scores
    scale = (
        (n_clusters / max(1, n_clusters - 1)) * ((n_obs - 1) / max(1, df_resid))
        if small_sample_correction
        else 1.0
    )
    vcov_cr = scale * (bread @ meat @ bread)
    var_j = float(vcov_cr[target_idx, target_idx])
    if not math.isfinite(var_j) or var_j <= 1e-18:
        raise EngineError("DEGENERATE_VARIANCE", f"聚类标准误接近零，无法检验 {target!r}。", field="cluster")
    se_j = float(math.sqrt(var_j))
    beta_hat_j = float(beta_hat[target_idx])
    t_obs = float((beta_hat_j - null_val) / se_j)

    b_j = bread[target_idx, :]  # shape (k,)
    bx_h = x_mat @ b_j  # shape (n,)
    p_mat = np.zeros((n_clusters, k), dtype=np.float64)
    np.add.at(p_mat, g_codes, x_mat * bx_h[:, None])

    rng = np.random.default_rng(int(seed))
    if wtype == "rademacher":
        weights = rng.choice(np.array([-1.0, 1.0]), size=(n_boot_int, n_clusters))
    elif wtype == "webb":
        webb_pts = np.array([-math.sqrt(1.5), -1.0, -math.sqrt(0.5), math.sqrt(0.5), 1.0, math.sqrt(1.5)])
        weights = rng.choice(webb_pts, size=(n_boot_int, n_clusters))
    else:
        p_m = (math.sqrt(5.0) + 1.0) / (2.0 * math.sqrt(5.0))
        mammen_pts = np.array([-(math.sqrt(5.0) - 1.0) / 2.0, (math.sqrt(5.0) + 1.0) / 2.0])
        weights = rng.choice(mammen_pts, size=(n_boot_int, n_clusters), p=[p_m, 1.0 - p_m])

    def _boot_parts(r_vec: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        z_mat = np.zeros((n_clusters, k), dtype=np.float64)
        np.add.at(z_mat, g_codes, x_mat * r_vec[:, None])
        a_vec = z_mat @ b_j
        pz_proj = (p_mat @ bread) @ z_mat.T
        if fe_cols:
            if len(fe_codes_list) == 1:
                f_codes = fe_codes_list[0]
                f_counts = np.maximum(fe_counts_list[0], 1).astype(np.float64)
                n_fe = len(f_counts)
                sr = np.zeros((n_fe, n_clusters), dtype=np.float64)
                sq = np.zeros((n_fe, n_clusters), dtype=np.float64)
                np.add.at(sr, (f_codes, g_codes), r_vec)
                np.add.at(sq, (f_codes, g_codes), bx_h)
                pf_proj = sq.T @ (sr / f_counts[:, None])
            else:
                pf_proj = np.zeros((n_clusters, n_clusters), dtype=np.float64)
                row_idx = np.arange(n_obs)
                for start in range(0, n_clusters, 64):
                    end = min(n_clusters, start + 64)
                    rg_chunk = np.zeros((n_obs, end - start), dtype=np.float64)
                    m_g = (g_codes >= start) & (g_codes < end)
                    rg_chunk[row_idx[m_g], g_codes[m_g] - start] = r_vec[m_g]
                    pf_rg = rg_chunk - _demean_fe_alternating(rg_chunk, fe_codes_list, fe_counts_list, tol=1e-14, max_iter=5000)
                    q_pf_chunk = np.zeros((n_clusters, end - start), dtype=np.float64)
                    np.add.at(q_pf_chunk, g_codes, bx_h[:, None] * pf_rg)
                    pf_proj[:, start:end] = q_pf_chunk
            proj_mat = pz_proj + pf_proj
        else:
            proj_mat = pz_proj
        return weights @ a_vec, weights * a_vec[None, :] - weights @ proj_mat.T

    b_delta_e, d_e = _boot_parts(resid)
    b_var_e = scale * np.sum(d_e * d_e, axis=1)
    valid_e = b_var_e > 1e-18
    if int(np.sum(valid_e)) < max(10, n_boot_int // 2):
        raise EngineError("DEGENERATE_VARIANCE", "自助抽样聚类方差过多退化，无法稳定估计 p 值。", field="n_boot")
    boot_t_u = b_delta_e[valid_e] / np.sqrt(b_var_e[valid_e])
    boot_se = float(np.std(b_delta_e, ddof=1)) if len(b_delta_e) > 1 else se_j

    warnings_list: list[str] = []
    if impose_null:
        other_idx = [i for i in range(k) if i != target_idx]
        if other_idx:
            gamma_x, *_ = np.linalg.lstsq(x_mat[:, other_idx], x_mat[:, target_idx], rcond=None)
            x_tilde = x_mat[:, target_idx] - x_mat[:, other_idx] @ gamma_x
        else:
            x_tilde = x_mat[:, target_idx]
        b_delta_x, d_x = _boot_parts(x_tilde)
        c0 = b_var_e
        c1 = scale * np.sum(d_e * d_x, axis=1)
        c2 = scale * np.sum(d_x * d_x, axis=1)

        def _wcr_pval(b0: float) -> float:
            d_v = beta_hat_j - b0
            t_v = abs(d_v / se_j)
            bv = c0 + (2.0 * d_v) * c1 + (d_v * d_v) * c2
            ok = bv > 1e-18
            n_ok = int(np.sum(ok))
            if n_ok < max(10, n_boot_int // 2):
                return float("nan")
            bt = np.abs(b_delta_e[ok] + d_v * b_delta_x[ok]) / np.sqrt(bv[ok])
            return float((1.0 + float(np.sum(bt >= t_v - 1e-12 * max(1.0, t_v)))) / (float(n_ok) + 1.0))

        boot_p = _wcr_pval(null_val)
        if not math.isfinite(boot_p):
            raise EngineError("DEGENERATE_VARIANCE", "自助抽样聚类方差过多退化，无法稳定估计 p 值。", field="n_boot")

        def _invert_wcr_bound(direction: float) -> float | None:
            in_b, out_b = beta_hat_j, None
            for mult in (0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 16.0, 24.0, 32.0, 64.0, 128.0, 256.0, 1024.0, 4096.0, 16384.0):
                cand = beta_hat_j + direction * mult * se_j
                pv = _wcr_pval(cand)
                if math.isfinite(pv) and pv <= 0.05:
                    out_b = cand
                    break
                if math.isfinite(pv) and pv > 0.05:
                    in_b = cand
            if out_b is None:
                return None
            lo_b, hi_b = in_b, out_b
            for _ in range(52):
                mid = 0.5 * (lo_b + hi_b)
                pv = _wcr_pval(mid)
                if math.isfinite(pv) and pv > 0.05:
                    lo_b = mid
                else:
                    hi_b = mid
            return 0.5 * (lo_b + hi_b)

        inv_lo, inv_hi = _invert_wcr_bound(-1.0), _invert_wcr_bound(1.0)
        wcr_ci_ok = inv_lo is not None and inv_hi is not None
        if wcr_ci_ok:
            ci_low, ci_high = float(inv_lo), float(inv_hi)
        else:
            q_low, q_high = np.quantile(boot_t_u, [0.025, 0.975])
            ci_low, ci_high = float(beta_hat_j - q_high * se_j), float(beta_hat_j - q_low * se_j)
            warnings_list.append("WCR-t 置信区间反演在当前簇数/权重下未收敛到有限边界，已回退为 WCU-t 百分位区间。")
    else:
        wcr_ci_ok = False
        tie_tol = 1e-12 * max(1.0, abs(t_obs))
        boot_p = float((1.0 + float(np.sum(np.abs(boot_t_u) >= abs(t_obs) - tie_tol))) / (float(len(boot_t_u)) + 1.0))
        q_low, q_high = np.quantile(boot_t_u, [0.025, 0.975])
        ci_low = float(beta_hat_j - q_high * se_j)
        ci_high = float(beta_hat_j - q_low * se_j)

    if n_clusters < 10:
        warnings_list.append(
            f"有效聚类簇数较少（G={n_clusters}），Rademacher 权重仅有 {2 ** min(n_clusters, 20)} 种组合；必要时可使用 weights_type='webb'。"
        )
    if impose_null:
        warnings_list.append(
            "已按 Cameron-Gelbach-Miller (2008) 施加原假设 H0 进行 WCR-t 自助检验"
            + ("与反演置信区间。" if wcr_ci_ok else "。")
        )

    return {
        "method": "wild_cluster_bootstrap",
        "weights_type": wtype,
        "impose_null": bool(impose_null),
        "dependent": y_col,
        "test_var": target,
        "regressors": list(x_cols),
        "fixed_effects": list(fe_cols),
        "cluster": cluster_col,
        "n_obs": int(n_obs),
        "n_clusters": int(n_clusters),
        "n_boot": int(n_boot_int),
        "seed": int(seed),
        "null_value": float(null_val),
        "estimate": beta_hat_j,
        "se": se_j,
        "t_stat": t_obs,
        "boot_p_value": boot_p,
        "p_value": boot_p,
        "boot_se": boot_se,
        "ci_low": ci_low,
        "ci_high": ci_high,
        "ci_level": 0.95,
        "dropped_missing_rows": int(dropped_missing),
        "dropped_singletons": int(dropped_singletons),
        "small_sample_correction": bool(small_sample_correction),
        "warnings": warnings_list,
    }
