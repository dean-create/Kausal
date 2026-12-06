"""固定样本的第二库比较；来源封包、逐项一致均不授研究识别认证。"""
from __future__ import annotations

from hashlib import sha256
from importlib.metadata import version
import json
import math
from pathlib import Path
import re

import numpy as np
import pandas as pd
import scipy
from scipy import sparse, stats
from scipy.sparse import csgraph, linalg as spla
import statsmodels.api as sm
import statsmodels.stats.sandwich_covariance as sw

from .errors import EngineError
from .managed_fit import _specification, _version_at_least
from .research_identity import _canonical_json
from .result_schema import read_result_bytes

_CHECKS = ("row_permutation", "entity_relabel", "irrelevant_column", "ols_scale")
_POLICY = {"id": "builtin-ols-fe-v1", "version": 1, "atol": 1e-10, "rtol": 1e-8,
           "maxColumns": 512, "maxMatrixBytes": 128 * 1024 * 1024, "maxCondition": 1e12,
           "rank": "eps64*max(N,K)*sigma_max", "unitScale": 2.0}
_MAX_REPORT = 2 * 1024 * 1024
_UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")


def _invalid(field):
    raise EngineError("INVALID_ARGUMENT", "独立核验参数或原结果身份无效。", field=field)


def _request(verification_id, checks):
    if type(verification_id) is not str or not _UUID.fullmatch(verification_id):
        _invalid("verification_id")
    if (type(checks) not in (tuple, list) or len(checks) > len(_CHECKS)
            or any(type(c) is not str or c not in _CHECKS for c in checks) or len(set(checks)) != len(checks)):
        _invalid("checks")
    return tuple(checks)


def _finite(value):
    return (type(value) in (int, float) or isinstance(value, np.floating)) and math.isfinite(value)


def _item(name, scope, expected, observed, *, comparable=True, reason=None, status=None):
    numeric = _finite(expected) and _finite(observed)
    error = None
    if numeric:
        expected, observed = float(expected), float(observed)
        absolute = abs(observed - expected)
        relative = absolute / abs(expected) if expected else None
        error = {"absolute": absolute if math.isfinite(absolute) else None,
                 "relative": relative if relative is None or math.isfinite(relative) else None}
    if status is None:
        if not comparable:
            status = "not_comparable"
        elif expected is None or observed is None or isinstance(expected, (float, np.floating)) and not _finite(expected) or isinstance(observed, (float, np.floating)) and not _finite(observed):
            status, reason = "unknown", reason or "statistic_unavailable"
        else:
            matches = (observed == expected if scope == "identity" else abs(observed - expected) <= _POLICY["atol"] + _POLICY["rtol"] * abs(expected)) if numeric else type(expected) is type(observed) and expected == observed
            status = "matched" if matches else "different"
    return {"name": name, "scope": scope, "applicable": status != "not_applicable", "status": status,
            "expected": expected if not isinstance(expected, (float, np.floating)) or _finite(expected) else None,
            "observed": observed if not isinstance(observed, (float, np.floating)) or _finite(observed) else None,
            "error": error, "tolerance": {"atol": _POLICY["atol"], "rtol": _POLICY["rtol"]} if numeric and comparable and scope != "identity" else None,
            "reason": reason}


def _report(metadata, verification_id):
    source, proof = metadata["source"], metadata["sampleProof"]
    lineage = proof["lineage"]
    return {"schema": "killstata_verification", "version": 1, "verificationId": verification_id,
            **{key: source[key] for key in ("workspaceId", "threadId", "runId", "resultSHA256", "specSHA256")},
            "sampleProof": {"physicalCount": metadata["fit"]["physical_count"], "statisticalNobs": metadata["fit"]["statistical_nobs"],
                            "orderedHash": lineage["ordered_hash"], "setHash": lineage["set_hash"], "matrixHash": proof["contentHash"]},
            "verifier": {"name": "statsmodels_explicit_design", "version": 1,
                         "codeSHA256": sha256(Path(__file__).read_bytes()).hexdigest(),
                         "libraries": {"statsmodels": version("statsmodels"), "numpy": np.__version__, "pandas": pd.__version__, "scipy": scipy.__version__}},
            "oracle": {"id": "builtin-ols-fe-v1", "version": 1, "sha256": sha256(_canonical_json(_POLICY)).hexdigest()},
            "items": [], "diagnostics": [], "executionOutcome": "completed"}


def _finish(report):
    raw = json.dumps(report, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > _MAX_REPORT:
        raise EngineError("VERIFICATION_RESOURCE_LIMIT", "核验报告超过固定大小上限。", field="report")
    return report


def _not_run(report, checks, reason):
    report["items"].extend(_item(c, "invariant", None, None, status="not_applicable", reason=reason) for c in checks)
    return _finish(report)


def _fnorm(a):
    if a.size == 0:
        return 0.0
    scale = float(np.max(np.abs(a)))
    if scale == 0.0:
        return 0.0
    if not math.isfinite(scale):
        return scale
    scaled = a / scale
    return scale * math.sqrt(max(0.0, math.fsum((scaled * scaled).tolist())))


def _dyadic_scale(vec):
    if vec.size == 0:
        return vec, 0
    m = float(np.max(np.abs(vec)))
    if m == 0.0 or not math.isfinite(m):
        return vec, 0
    if m < 1e-100 or m > 1e100:
        _, exp_v = math.frexp(m)
        exp_shift = max(-1023, min(exp_v, 1023))
        return vec * math.ldexp(1.0, -exp_shift), exp_shift
    return vec, 0


def _scale_ratio_ldexp(num, e_num, d1, d2, d3=1.0):
    if num == 0.0:
        return 0.0
    if not (math.isfinite(num) and math.isfinite(d1) and math.isfinite(d2) and math.isfinite(d3)) or d1 == 0.0 or d2 == 0.0 or d3 == 0.0:
        with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
            scale = math.ldexp(1.0, e_num) if -1023 <= e_num <= 1023 else (math.inf if e_num > 1023 else 0.0)
            return float((np.float64(num) * np.float64(scale)) / (np.float64(d1) * np.float64(d2) * np.float64(d3)))
    m_n, e_n = math.frexp(num)
    m_1, e_1 = math.frexp(d1)
    m_2, e_2 = math.frexp(d2)
    m_3, e_3 = math.frexp(d3)
    try:
        return math.ldexp(m_n / (m_1 * m_2 * m_3), e_n + e_num - e_1 - e_2 - e_3)
    except OverflowError:
        return math.copysign(math.inf, m_n * m_1 * m_2 * m_3)


def _col_norms(matrix):
    if not matrix.shape[1]:
        return np.empty(0, dtype=float)
    return np.array([_fnorm(matrix[:, j]) for j in range(matrix.shape[1])], dtype=float)


def _normalize_cols_factored(matrix):
    n_cols = matrix.shape[1]
    if n_cols == 0:
        return matrix.astype(float, copy=True), np.empty(0, dtype=float), np.empty(0, dtype=float)
    scaled = np.empty_like(matrix, dtype=float)
    m_scales = np.ones(n_cols, dtype=float)
    u_norms = np.ones(n_cols, dtype=float)
    for j in range(n_cols):
        col = matrix[:, j]
        m_j = float(np.max(np.abs(col))) if col.size else 0.0
        if m_j == 0.0:
            scaled[:, j] = 0.0
        elif not math.isfinite(m_j):
            scaled[:, j] = col
            u_norms[j] = m_j
        else:
            v = col / m_j
            u_norm_j = math.sqrt(max(0.0, math.fsum((v * v).tolist())))
            if u_norm_j == 0.0:
                scaled[:, j] = 0.0
            else:
                scaled[:, j] = v / u_norm_j
                m_scales[j] = m_j
                u_norms[j] = u_norm_j
    return scaled, m_scales, u_norms


def _rank(matrix):
    if not matrix.shape[1] or not np.isfinite(matrix).all():
        return 0, 0.0, np.empty(0)
    scaled, _, _ = _normalize_cols_factored(matrix)
    singular = np.linalg.svd(scaled, compute_uv=False)
    threshold = float(np.finfo(np.float64).eps * max(matrix.shape) * (singular[0] if singular.size else 0))
    return int(np.count_nonzero(singular > threshold)), threshold if math.isfinite(threshold) else 0.0, singular


def _absorption_rel_norms(orig, resid_u, resid_scales, dof_scale):
    n_cols = orig.shape[1]
    absorbed = np.zeros(n_cols, dtype=bool)
    rel_norms = np.zeros(n_cols, dtype=float)
    eps64 = float(np.finfo(np.float64).eps)
    for j in range(n_cols):
        o = orig[:, j]
        r_u = resid_u[:, j]
        s_j = float(resid_scales[j])
        if not math.isfinite(s_j) or s_j <= 0.0 or not np.isfinite(r_u).all():
            absorbed[j] = True
            rel_norms[j] = 0.0
            continue
        o_u = o / s_j
        o_norm_u = _fnorm(o_u)
        if not math.isfinite(o_norm_u):
            # If resid_scales[j] == 1.0 and o still overflows _fnorm, re-scale both by max(|o|)
            o_max = float(np.max(np.abs(o_u))) if o_u.size else 0.0
            if o_max == 0.0 or not math.isfinite(o_max):
                absorbed[j] = True
                rel_norms[j] = 0.0
                continue
            o_norm_u = _fnorm(o_u / o_max)
            r_norm_u = _fnorm(r_u / o_max)
        else:
            r_norm_u = _fnorm(r_u)
        if o_norm_u == 0.0 or not math.isfinite(r_norm_u):
            absorbed[j] = True
            rel_norms[j] = 0.0
            continue
        rel = r_norm_u / o_norm_u
        rel_norms[j] = rel if math.isfinite(rel) else 0.0
        absorbed[j] = r_norm_u <= eps64 * dof_scale * o_norm_u
    return absorbed, rel_norms


def _fwl_demean_scaled(values, groups, levels):
    n_obs = values.shape[0]
    demeaned_u = np.empty_like(values, dtype=float)
    col_scales = np.ones(values.shape[1], dtype=float)
    if len(groups) == 1:
        g0, l0 = groups[0], levels[0]
        counts = np.bincount(g0, minlength=l0).astype(float)
        for j in range(values.shape[1]):
            col = values[:, j]
            col_max = float(np.max(np.abs(col))) if col.size else 0.0
            if col_max == 0.0 or not math.isfinite(col_max):
                demeaned_u[:, j] = 0.0 if col_max == 0.0 else col
                continue
            if col_max < 1e-100 or col_max > 1e100:
                _, exp_c = math.frexp(col_max)
                exp_shift = max(-1023, min(exp_c, 1023))
                col_u = col * math.ldexp(1.0, -exp_shift)
                col_scale = math.ldexp(1.0, exp_shift)
            else:
                col_u = col
                col_scale = 1.0
            means = np.bincount(g0, weights=col_u, minlength=l0) / counts
            demeaned_u[:, j] = col_u - means[g0]
            col_scales[j] = col_scale
        return demeaned_u, col_scales, l0, 1, True
    if levels[0] >= levels[1]:
        g_big, l_big, g_small, l_small = groups[0], levels[0], groups[1], levels[1]
    else:
        g_big, l_big, g_small, l_small = groups[1], levels[1], groups[0], levels[0]
    adj = sparse.csr_matrix(
        (np.ones(n_obs, dtype=float), (g_big, l_big + g_small)),
        shape=(l_big + l_small, l_big + l_small),
    )
    n_components, comp_labels = csgraph.connected_components(adj + adj.T, directed=False)
    rank_d = l_big + l_small - int(n_components)
    comp_small = comp_labels[l_big:]
    comp_counts = np.bincount(comp_small, minlength=n_components).astype(float)

    def zero_null(vec):
        cmeans = np.bincount(comp_small, weights=vec, minlength=n_components) / np.maximum(comp_counts, 1.0)
        return vec - cmeans[comp_small]

    c_big = np.bincount(g_big, minlength=l_big).astype(float)
    c_small = np.bincount(g_small, minlength=l_small).astype(float)
    n_bs = sparse.csr_matrix((np.ones(n_obs, dtype=float), (g_big, g_small)), shape=(l_big, l_small))
    diag_a = c_small - np.asarray(n_bs.power(2).T @ (1.0 / c_big)).ravel()
    inv_diag = np.where(diag_a > 1e-12, 1.0 / np.maximum(diag_a, 1e-12), 0.0)

    def matvec(u):
        u0 = zero_null(u)
        return zero_null(c_small * u0 - n_bs.T @ ((n_bs @ u0) / c_big))

    def psolve(r):
        return zero_null(inv_diag * zero_null(r))

    linop = spla.LinearOperator((l_small, l_small), matvec=matvec, dtype=float)
    precond = spla.LinearOperator((l_small, l_small), matvec=psolve, dtype=float)
    ortho_ok = True
    for j in range(values.shape[1]):
        col = values[:, j]
        col_max = float(np.max(np.abs(col))) if col.size else 0.0
        if col_max == 0.0 or not math.isfinite(col_max):
            if col_max != 0.0:
                ortho_ok = False
            demeaned_u[:, j] = 0.0 if col_max == 0.0 else col
            continue
        if col_max < 1e-100 or col_max > 1e100:
            _, exp_c = math.frexp(col_max)
            exp_shift = max(-1023, min(exp_c, 1023))
            col_u = col * math.ldexp(1.0, -exp_shift)
            col_scale = math.ldexp(1.0, exp_shift)
        else:
            col_u = col
            col_scale = 1.0
        mean_big = np.bincount(g_big, weights=col_u, minlength=l_big) / c_big
        col_m0 = col_u - mean_big[g_big]
        rhs = zero_null(np.bincount(g_small, weights=col_m0, minlength=l_small))
        if np.all(rhs == 0.0):
            u, info = np.zeros(l_small, dtype=float), 0
        else:
            u, info = spla.cg(linop, rhs, M=precond, rtol=1e-13, atol=0.0, maxiter=max(2000, l_small * 2))
        res1 = col_u - u[g_small]
        mean_big_res = np.bincount(g_big, weights=res1, minlength=l_big) / c_big
        col_tilde_u = res1 - mean_big_res[g_big]
        err_big = float(np.max(np.abs(np.bincount(g_big, weights=col_tilde_u, minlength=l_big) / c_big)))
        err_small = float(np.max(np.abs(np.bincount(g_small, weights=col_tilde_u, minlength=l_small) / c_small)))
        scale_u = max(1.0, _fnorm(col_u))
        if info != 0 or not np.isfinite(col_tilde_u).all() or max(err_big, err_small) > 1e-10 * scale_u:
            ortho_ok = False
        demeaned_u[:, j] = col_tilde_u
        col_scales[j] = col_scale
    return demeaned_u, col_scales, rank_d, int(n_components), ortho_ok


def _fwl_demean(values, groups, levels):
    demeaned_u, col_scales, rank_d, n_components, ortho_ok = _fwl_demean_scaled(values, groups, levels)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        demeaned = demeaned_u * col_scales
    return demeaned, rank_d, n_components, ortho_ok


def _is_nested(fe_g, l_fe, cl_g):
    min_cl = np.full(l_fe, np.iinfo(np.int64).max, dtype=np.int64)
    max_cl = np.full(l_fe, np.iinfo(np.int64).min, dtype=np.int64)
    np.minimum.at(min_cl, fe_g, cl_g)
    np.maximum.at(max_cl, fe_g, cl_g)
    return bool(np.all(min_cl == max_cl))


def _design(frame, roles, model):
    numeric = roles["explanatory"] + roles["controls"]
    effects = roles["fixedEffects"]
    groups = [pd.factorize(frame[c], sort=False)[0] for c in effects]
    levels = [int(g.max()) + 1 for g in groups]
    k_explicit = len(numeric) + (0 if effects else int(model["intercept"]))
    if k_explicit > _POLICY["maxColumns"]:
        return None
    if effects:
        if len(frame) * (len(numeric) + 4) * 8 * 3 > _POLICY["maxMatrixBytes"]:
            return None
    elif len(frame) * max(k_explicit, 1) * 8 * 3 > _POLICY["maxMatrixBytes"]:
        return None
    for c in [roles["dependent"], *numeric]:
        if not pd.api.types.is_numeric_dtype(frame[c].dtype) or pd.api.types.is_bool_dtype(frame[c].dtype):
            _invalid("sample.numeric")
    y = frame[roles["dependent"]].to_numpy(dtype=float, na_value=np.nan)
    x = frame[numeric].to_numpy(dtype=float, na_value=np.nan)
    if not np.isfinite(y).all() or not np.isfinite(x).all() or any((g < 0).any() for g in groups):
        _invalid("sample.missing")
    if not effects:
        dummy = np.ones((len(frame), 1)) if model["intercept"] else np.empty((len(frame), 0))
        a = np.column_stack([x, dummy])
        rank_d, _, _ = _rank(dummy)
        rank_dx, threshold, _ = _rank(a)
        # 这里只诊断目标项在FE空间外的秩；估计与协方差均由Statsmodels完成。
        if dummy.shape[1]:
            x_col_max = np.max(np.abs(x), axis=0) if x.size else np.empty(0, dtype=float)
            x_safe_m = np.where(x_col_max > 0.0, x_col_max, 1.0)
            x_u_res = x / x_safe_m
            residual_u = x_u_res - dummy @ np.linalg.lstsq(dummy, x_u_res, rcond=None)[0]
        else:
            residual_u = x
        rank_x, _, singular = _rank(residual_u)
        condition = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
        identified = rank_dx - rank_d == len(numeric) and rank_x == len(numeric)
        stable = identified and condition is not None and math.isfinite(condition) and condition <= _POLICY["maxCondition"]
        return {"y": y, "a": a, "groups": groups, "levels": levels, "nComponents": 1, "numeric": numeric,
                "rankD": rank_d, "rankDX": rank_dx,
                "condition": condition if condition is not None and math.isfinite(condition) else None,
                "threshold": threshold, "identified": identified, "stable": stable}
    stacked = np.column_stack([y, x])
    demeaned_u, fwl_scales, rank_d, n_components, ortho_ok = _fwl_demean_scaled(stacked, groups, levels)
    y_tilde_u, x_tilde_u = demeaned_u[:, 0], demeaned_u[:, 1:]
    y_scale_fwl, x_scales = float(fwl_scales[0]), fwl_scales[1:]
    absorbed, rel_norms = _absorption_rel_norms(x, x_tilde_u, x_scales, max(len(frame), rank_d))
    x_clean_u = np.where(absorbed[None, :], 0.0, x_tilde_u)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        y_tilde = y_tilde_u * y_scale_fwl
        x_clean = x_clean_u * x_scales
    rank_x, threshold, singular = _rank(x_clean_u)
    rank_dx = rank_d + rank_x
    cond_svd = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
    min_rel = float(np.min(rel_norms)) if rel_norms.size else 1.0
    cond_absorb = (1.0 / min_rel) if min_rel > 0 else None
    condition = max(cond_svd, cond_absorb) if (cond_svd is not None and cond_absorb is not None) else None
    identified = rank_x == len(numeric) and not bool(np.any(absorbed))
    stable = bool(ortho_ok and identified and condition is not None and math.isfinite(condition) and condition <= _POLICY["maxCondition"])
    return {"y": y_tilde, "y_u": y_tilde_u, "y_scale": y_scale_fwl,
            "a": x_clean, "a_u": x_clean_u, "x_scales": x_scales,
            "groups": groups, "levels": levels, "nComponents": n_components,
            "numeric": numeric, "rankD": rank_d, "rankDX": rank_dx,
            "condition": condition if condition is not None and math.isfinite(condition) else None,
            "threshold": threshold, "identified": identified, "stable": stable}


def _targets(metadata, record, roles, model):
    mapping = metadata["fit"]["term_map"]
    names, targets = [], []
    permitted = roles["explanatory"] + roles["controls"]
    for term in mapping:
        column = term["column"]
        if column is not None and column not in permitted:
            _invalid("term_map")
        if column is None and (term["term"] != "Intercept" or roles["fixedEffects"] or not model["intercept"]):
            _invalid("term_map")
        label = "Intercept" if column is None else json.dumps(column, ensure_ascii=False)
        names.append(label); targets.append(column)
    if (names != record["coefficients"]["names"] or names != record["vcov"]["names"] or len(set(names)) != len(names)
            or record["dependent"] != roles["dependent"] or record["fixed_effects"] != roles["fixedEffects"]
            or record["clusters"]["variables"] != roles["clusterBy"]):
        _invalid("result.roles")
    return names, targets


def _reference(frame, roles, model, design):
    n_obs = len(design["y"])
    has_const = bool(not roles["fixedEffects"] and model["intercept"])
    if "a_u" in design and "x_scales" in design:
        a_u, a_m, a_unorm = _normalize_cols_factored(design["a_u"])
        x_scales = design["x_scales"]
    else:
        a_u, a_m, a_unorm = _normalize_cols_factored(design["a"])
        x_scales = np.ones(a_u.shape[1], dtype=float)
    if "y_u" in design and "y_scale" in design:
        y_u, exp_y_rem = _dyadic_scale(design["y_u"])
        y_scale_0 = float(design["y_scale"])
    else:
        y_u, exp_y_rem = _dyadic_scale(design["y"])
        y_scale_0 = 1.0
    base = sm.OLS(y_u, a_u, missing="raise", hasconst=has_const).fit()
    scale_vec = np.array(
        [_scale_ratio_ldexp(y_scale_0, exp_y_rem, float(x_scales[j]), float(a_m[j]), float(a_unorm[j])) for j in range(a_u.shape[1])],
        dtype=float,
    )
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        y_scale = float(y_scale_0 * math.ldexp(1.0, exp_y_rem)) if exp_y_rem <= 1023 else math.inf
        beta = np.asarray(base.params, dtype=float) * scale_vec
    p_tilde = a_u.shape[1]
    k = len(design["numeric"]) + (1 if has_const else 0)
    vcov = model["vcov"]
    ssc = model["ssc"]
    n_fe = len(roles["fixedEffects"])
    cluster_count = None
    eval_clusters = []
    g_counts = []
    if roles["clusterBy"]:
        cl_cols = [pd.factorize(frame[c], sort=False)[0] for c in roles["clusterBy"]]
        if any((g < 0).any() for g in cl_cols):
            _invalid("sample.cluster")
        if len(cl_cols) == 2:
            l_c1 = int(cl_cols[1].max()) + 1
            pair = cl_cols[0].astype(np.int64) * l_c1 + cl_cols[1].astype(np.int64)
            _, cl_01 = np.unique(pair, return_inverse=True)
            eval_clusters = [(cl_cols[0], 1.0), (cl_cols[1], 1.0), (cl_01, -1.0)]
        else:
            eval_clusters = [(cl_cols[0], 1.0)]
        g_counts = [int(g.max()) + 1 for g, _ in eval_clusters]
        cluster_count = min(g_counts[:len(roles["clusterBy"])])

    df_k_used = (not roles["clusterBy"]) or bool(ssc["k_adj"])
    if n_fe == 0 or ssc["k_fixef"] == "none":
        df_k = k
        disconnected_dof_mismatch = False
    elif ssc["k_fixef"] == "full" or not roles["clusterBy"]:
        df_k = k + design["rankD"]
        disconnected_dof_mismatch = bool(df_k_used and design["nComponents"] > 1)
    else:
        cluster_arrays = [g for g, _ in eval_clusters]
        nested_flags = [
            any(_is_nested(design["groups"][j], design["levels"][j], cg) for cg in cluster_arrays)
            for j in range(n_fe)
        ]
        n_nested = sum(1 for flag in nested_flags if flag)
        nested_levels = sum(design["levels"][j] for j, flag in enumerate(nested_flags) if flag)
        if n_nested == n_fe:
            df_k = k + 1
            disconnected_dof_mismatch = False
        elif n_nested == 0:
            df_k = k + design["rankD"]
            disconnected_dof_mismatch = bool(df_k_used and design["nComponents"] > 1)
        else:
            df_k = k + (design["levels"][0] + design["levels"][1] - 1) - nested_levels + 1
            disconnected_dof_mismatch = bool(df_k_used and design["nComponents"] > 1)

    cov = None
    df_t = None
    cov_type = None
    if roles["clusterBy"]:
        if cluster_count is not None and cluster_count >= 2:
            df_t = float(cluster_count - 1)
            if vcov == "CRV1" and (not ssc["k_adj"] or n_obs > df_k):
                k_fac = ((n_obs - 1.0) / (n_obs - df_k)) if ssc["k_adj"] else 1.0
                cov = np.zeros((p_tilde, p_tilde), dtype=float)
                g_min = min(g_counts)
                for (g_arr, sgn), g_i in zip(eval_clusters, g_counts):
                    g_eff = g_min if ssc["G_df"] == "min" else g_i
                    g_fac = (g_eff / (g_eff - 1.0)) if ssc["G_adj"] else 1.0
                    v_cr0 = np.asarray(sw.cov_cluster(base, g_arr, use_correction=False), dtype=float)
                    cov = cov + (sgn * k_fac * g_fac) * v_cr0
                cov_type = "cluster_CR0" if (not ssc["k_adj"] and not ssc["G_adj"]) else "cluster_CRV1"
    else:
        if n_obs > df_k:
            df_t = float(n_obs - df_k)
            if vcov == "iid":
                denom = float(n_obs - df_k) if ssc["k_adj"] else float(n_obs - 1)
                cov = np.asarray(base.cov_params(), dtype=float) * ((n_obs - p_tilde) / denom)
                cov_type = "iid"
            elif vcov in ("HC1", "hetero"):
                hc0 = np.asarray(base.get_robustcov_results(cov_type="HC0").cov_params(), dtype=float)
                k_fac = (n_obs / float(n_obs - df_k)) if ssc["k_adj"] else 1.0
                cov = hc0 * k_fac
                cov_type = "HC1"
            elif vcov in ("HC2", "HC3") and not roles["fixedEffects"]:
                fitted = base.get_robustcov_results(cov_type=vcov, use_t=True)
                cov = np.asarray(fitted.cov_params(), dtype=float)
                cov_type = vcov

    cov_u = cov
    if cov_u is not None and not np.isfinite(cov_u).all():
        cov_u = None
    if cov_u is not None:
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            cov = (cov_u * scale_vec[:, None]) * scale_vec[None, :]
        if not np.isfinite(cov).all():
            cov = None

    se = None
    t_vals = None
    p_vals = None
    if cov_u is not None and df_t is not None and df_t > 0:
        diag_u = np.diagonal(cov_u)
        valid_diag = np.isfinite(diag_u) & (diag_u > 0)
        with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
            se_raw = np.where(valid_diag, np.sqrt(np.where(valid_diag, diag_u, 1.0)) * scale_vec, np.nan)
            se = np.where(np.isfinite(se_raw), se_raw, np.nan)
            t_vals = np.where(np.isfinite(se) & (se > 0), beta / np.where(se > 0, se, 1.0), np.nan)
        p_vals = np.where(np.isfinite(t_vals), 2.0 * stats.t.sf(np.abs(t_vals), df_t), np.nan)

    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        fit_out = np.asarray(base.fittedvalues, dtype=float) * y_scale
    return {"beta": beta, "cov": cov, "se": se, "t": t_vals, "p": p_vals,
            "fit": fit_out, "df": df_t,
            "df_k": df_k, "cluster_count": cluster_count,
            "disconnected_dof_mismatch": disconnected_dof_mismatch, "covType": cov_type}


def _comparable(record, roles, model, reference):
    config = record["inference"]["library_config"]
    ssc = model["ssc"]
    if (type(config) is not dict or config.get("method") != "feols" or config.get("is_iv") is not False
            or config.get("ssc") != ssc or config.get("vcov_detail") != model["vcov"]
            or config.get("vcov_type") != ("CRV" if roles["clusterBy"] else "iid" if model["vcov"] == "iid" else "hetero")):
        return False, False, "inference_metadata_unknown"
    if reference["disconnected_dof_mismatch"]:
        return False, False, "disconnected_fe_dof_not_equivalent"
    se_ok = reference["cov"] is not None or (reference["se"] is not None and bool(np.isfinite(reference["se"]).any()))
    if roles["clusterBy"]:
        cov_ok = (model["vcov"] == "CRV1" and reference["cluster_count"] is not None
                  and reference["cluster_count"] >= 2 and se_ok)
        reason = None if cov_ok else "cluster_ssc_not_equivalent"
    else:
        cov_ok = model["vcov"] in ("iid", "HC1", "hetero") and se_ok
        reason = None if cov_ok else "fixed_effect_or_ssc_not_equivalent"
    inference = record["inference"]
    infer_ok = cov_ok and inference["distribution"] == "t" and _finite(inference["df"]) and inference["df"] == reference["df"] and _finite(inference["ci_level"])
    return cov_ok, infer_ok, reason or (None if infer_ok else "distribution_or_df_not_equivalent")


def _close(a, b):
    return np.shape(a) == np.shape(b) and np.isfinite(a).all() and np.isfinite(b).all() and np.allclose(a, b, atol=_POLICY["atol"], rtol=_POLICY["rtol"])


def _invariant(name, frame, roles, model, base, design):
    private = frame.copy(deep=True)
    factor = None
    if name == "row_permutation":
        private = private.iloc[::-1].reset_index(drop=True)
    elif name == "entity_relabel":
        labels = list(dict.fromkeys(roles["fixedEffects"] + roles["clusterBy"]))
        if not labels or set(labels) & {roles["dependent"], *roles["explanatory"], *roles["controls"]}:
            return _item(name, "invariant", None, None, status="not_applicable", reason="no_disjoint_group_labels")
        for column in labels:
            codes, _ = pd.factorize(private[column], sort=False)
            private[column] = pd.Series(["group:" + str(int(code)) for code in codes], index=private.index, dtype="string")
    elif name == "irrelevant_column":
        column = "__ks_verification_irrelevant"
        while column in private:
            column += "_"
        private[column] = np.arange(len(private))
    else:
        column = roles["explanatory"][0]
        if roles["fixedEffects"] or column in roles["clusterBy"]:
            return _item(name, "invariant", None, None, status="not_applicable", reason="scale_requires_direct_ols_regressor")
        values = private[column].to_numpy(dtype=float, na_value=np.nan)
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            scaled = values * _POLICY["unitScale"]
        if not np.isfinite(scaled).all() or np.any((values != 0) & (scaled == 0)):
            return _item(name, "invariant", None, None, status="not_applicable", reason="scale_not_finite_or_degenerate")
        private[column] = scaled
        factor = np.ones(design["a"].shape[1]); factor[design["numeric"].index(column)] /= _POLICY["unitScale"]
    changed_design = _design(private, roles, model)
    if changed_design is None or not changed_design["stable"]:
        return _item(name, "invariant", None, None, status="not_applicable", reason="variant_design_not_stable")
    changed = _reference(private, roles, model, changed_design)
    # FE nuisance基准依标签排序可变，只核原具名目标；原行重排的fitted不逐行硬比。
    targets = list(range(len(design["numeric"])))
    if not roles["fixedEffects"] and model["intercept"]:
        targets.append(len(design["numeric"]))
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        expected_beta = base["beta"] if factor is None else base["beta"] * factor
        expected_se = None if base["se"] is None else (base["se"] if factor is None else base["se"] * np.abs(factor))
    if not np.isfinite(expected_beta[targets]).all() or not np.isfinite(changed["beta"][targets]).all():
        return _item(name, "invariant", None, None, status="unknown", reason="reference_test_statistics_unavailable")
    if (base["se"] is None) != (changed["se"] is None):
        return _item(name, "invariant", None, None, status="unknown", reason="reference_test_statistics_unavailable")
    if (
        (base["cov"] is None or changed["cov"] is None)
        and expected_se is not None
        and changed["se"] is not None
        and (not np.isfinite(expected_se[targets]).all() or not np.isfinite(changed["se"][targets]).all())
    ):
        return _item(name, "invariant", None, None, status="unknown", reason="reference_test_statistics_unavailable")
    ok = _close(expected_beta[targets], changed["beta"][targets])
    if base["cov"] is not None and changed["cov"] is not None:
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            expected_cov = base["cov"] if factor is None else base["cov"] * np.outer(factor, factor)
        if np.isfinite(expected_cov[np.ix_(targets, targets)]).all():
            ok = ok and _close(expected_cov[np.ix_(targets, targets)], changed["cov"][np.ix_(targets, targets)])
        elif expected_se is not None and changed["se"] is not None:
            ok = ok and _close(expected_se[targets], changed["se"][targets])
        else:
            return _item(name, "invariant", None, None, status="unknown", reason="reference_test_statistics_unavailable")
    if (base["cov"] is None or changed["cov"] is None) and expected_se is not None and changed["se"] is not None:
        ok = ok and _close(expected_se[targets], changed["se"][targets])
    if name == "ols_scale":
        statistics = [value[key] for value in (base, changed) for key in ("t", "p")]
        if any(value is None or not np.isfinite(value[targets]).all() for value in statistics):
            return _item(name, "invariant", None, None, status="unknown", reason="reference_test_statistics_unavailable")
        ok = ok and _close(base["fit"], changed["fit"])
        if (base["t"] is None) != (changed["t"] is None):
            ok = False
        if base["t"] is not None and changed["t"] is not None:
            ok = ok and _close(base["t"][targets], changed["t"][targets]) and _close(base["p"][targets], changed["p"][targets])
    return _item(name, "invariant", True, bool(ok), reason="reference_implementation_only")


def _verify_frame(frame, metadata, record, *, verification_id, checks):
    checks = _request(verification_id, checks)
    report = _report(metadata, verification_id)
    roles, model = _specification(metadata["spec"])
    if (metadata["fit"]["library"] != "pyfixest" or not _version_at_least(metadata["fit"]["library_version"], (0, 60, 0))
            or model["weights"] is not None or len(roles["fixedEffects"]) > 2 or not _version_at_least(version("statsmodels"), (0, 15, 0))):
        report["executionOutcome"] = "not_applicable"
        report["items"].append(_item("reference", "identity", None, None, status="not_applicable", reason="unsupported_model_or_reference_version"))
        return _not_run(report, checks, "unsupported_model_or_reference_version")
    names, targets = _targets(metadata, record, roles, model)
    if len(frame) != metadata["fit"]["physical_count"] or len(frame) != record["nobs"] or record["nobs"] != metadata["fit"]["statistical_nobs"]:
        _invalid("sample.count")
    for c in roles["clusterBy"]:
        if record["clusters"]["counts"].get(c) != int(frame[c].nunique(dropna=False)):
            _invalid("result.cluster_partition")
    report["items"].append(_item("physical_count", "identity", len(frame), record["nobs"]))
    design = _design(frame, roles, model)
    if design is None:
        report["executionOutcome"] = "resource_limit"
        report["items"].append(_item("reference", "rank", None, None, status="not_applicable", reason="fixed_matrix_resource_limit"))
        return _not_run(report, checks, "fixed_matrix_resource_limit")
    reason = None if design["stable"] else "rank_deficient" if not design["identified"] else "ill_conditioned"
    report["diagnostics"].append({"modelId": metadata["source"]["runId"], "runId": metadata["source"]["runId"],
        "sampleSetHash": metadata["sampleProof"]["lineage"]["set_hash"], "name": "fe_rank", "statistic": float(design["rankDX"] - design["rankD"]),
        "df": None, "p": None, "applicable": True, "status": "matched" if design["stable"] else "different" if not design["identified"] else "unknown", "reason": reason,
        "details": {"rankD": design["rankD"], "rankDX": design["rankDX"], "numericTerms": len(design["numeric"]), "condition": design["condition"], "threshold": design["threshold"] if _finite(design["threshold"]) else None}})
    if not design["stable"] or metadata["fit"]["dropped_terms"]:
        report["items"] += [_item("coefficient:" + name, "coefficient", None, value, status="unknown", reason=reason or "original_dropped_terms") for name, value in zip(names, record["coefficients"]["estimate"])]
        return _not_run(report, checks, reason or "original_dropped_terms")
    try:
        reference = _reference(frame, roles, model, design)
    except (ValueError, ArithmeticError, np.linalg.LinAlgError):
        report["executionOutcome"] = "failed"
        report["items"].append(_item("reference", "coefficient", None, None, status="unknown", reason="reference_execution_failed"))
        return _not_run(report, checks, "reference_execution_failed")
    indexes = [len(design["numeric"]) if column is None else design["numeric"].index(column) for column in targets]
    covariance_ok, inference_ok, inference_reason = _comparable(record, roles, model, reference)
    ssc = model["ssc"]
    expected_covariance = ("cluster_CR0" if (not ssc["k_adj"] and not ssc["G_adj"]) else "cluster_CRV1") if roles["clusterBy"] else "iid" if model["vcov"] == "iid" else "HC1"
    report["items"].append(_item("reference_covariance", "inference", reference["covType"], expected_covariance if covariance_ok else model["vcov"], comparable=covariance_ok, reason=None if covariance_ok else inference_reason))
    ci_level = record["inference"]["ci_level"]
    ci_crit = float(stats.t.ppf(0.5 + float(ci_level) / 2.0, reference["df"])) if (ci_level is not None and _finite(ci_level) and 0 < ci_level < 1 and reference["df"] is not None and reference["df"] > 0) else None
    for i, (name, index) in enumerate(zip(names, indexes)):
        report["items"].append(_item("coefficient:" + name, "coefficient", reference["beta"][index], record["coefficients"]["estimate"][i]))
        for key, ref in (("std_error", "se"), ("t", "t"), ("p", "p")):
            raw_val = None if reference[ref] is None else reference[ref][index]
            value = float(raw_val) if _finite(raw_val) else None
            is_comp = covariance_ok if key == "std_error" else inference_ok
            report["items"].append(_item(key + ":" + name, "inference", value, record["coefficients"][key][i],
                comparable=is_comp, reason=None if is_comp else inference_reason))
        se_val = None if reference["se"] is None else reference["se"][index]
        ci = (float(reference["beta"][index] - ci_crit * se_val), float(reference["beta"][index] + ci_crit * se_val)) if (ci_crit is not None and _finite(se_val)) else None
        for j, key in enumerate(("ci_low", "ci_high")):
            report["items"].append(_item(key + ":" + name, "inference", None if ci is None else ci[j], record["coefficients"][key][i], comparable=inference_ok, reason=None if inference_ok else inference_reason))
        vcov_comp = covariance_ok and reference["cov"] is not None
        vcov_reason = inference_reason if not covariance_ok else ("statistic_unavailable" if reference["cov"] is None else None)
        for j, other in enumerate(indexes):
            original = None if record["vcov"]["matrix"] is None else record["vcov"]["matrix"][i][j]
            raw_cov = None if reference["cov"] is None else reference["cov"][index, other]
            value = float(raw_cov) if _finite(raw_cov) else None
            report["items"].append(_item("vcov:" + name + ":" + names[j], "inference", value, original, comparable=vcov_comp, reason=vcov_reason))
    report["items"].append(_item("inference_df", "inference", reference["df"], record["inference"]["df"], comparable=inference_ok, reason=None if inference_ok else inference_reason))
    for position, check in enumerate(checks):
        try:
            item = _invariant(check, frame, roles, model, reference, design)
        except (ValueError, ArithmeticError, np.linalg.LinAlgError):
            report["executionOutcome"] = "failed"
            report["items"].append(_item(check, "invariant", None, None, status="unknown", reason="variant_reference_execution_failed"))
            return _not_run(report, checks[position + 1:], "previous_variant_failed")
        report["items"].append(item)
    return _finish(report)


def verify_sample(sample_raw, result_raw, *, expected_sample_sha256, verification_id, checks=()):
    """只核已固定样本，不改原结果；policy摘要不是包外真值数据认证。"""
    _request(verification_id, checks)
    from .verification_sample import read_verification_sample

    frame, metadata = read_verification_sample(sample_raw, result_raw, expected_sha256=expected_sample_sha256)
    record = read_result_bytes(result_raw).data
    return _verify_frame(frame, metadata, record, verification_id=verification_id, checks=checks)
