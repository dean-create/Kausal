"""Independent runtime statistical oracles for non-FEOLS & free-script methods.

Zero imports of target estimator libraries (pyfixest, linearmodels, rdrobust,
did2s, econometric_algorithm, engine/python/*). Pure numpy/scipy is used for
free_ols and psm_matching so statsmodels is never imported when it can be the
target library.
"""
from __future__ import annotations

from collections.abc import Callable
from hashlib import sha256
from importlib.metadata import version
import json
import math
from pathlib import Path
import re
from typing import Any

import numpy as np
import pandas as pd
import scipy
from scipy import linalg as la, optimize, sparse, special, stats
from scipy.sparse import csgraph, linalg as spla

from .did2s_contract import did2s_timing_diagnostics
from .errors import EngineError
from .research_identity import _canonical_json
from .result_schema import read_result_bytes

_CHECKS = ("row_permutation", "entity_relabel", "irrelevant_column", "ols_scale")
_MAX_REPORT = 2 * 1024 * 1024
_UNIT_SCALE = 2.0
_MAX_COLUMNS = 512
_MAX_MATRIX_BYTES = 128 * 1024 * 1024
_UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")

_ORACLE_POLICIES: dict[str, dict[str, Any]] = {
    "builtin-did-static-v1": {
        "id": "builtin-did-static-v1",
        "version": 1,
        "verifierName": "numpy_scipy_oracle",
        "verifierVersion": 1,
        "atol": 1e-10,
        "rtol": 1e-8,
        "maxCondition": 1e12,
    },
    "builtin-did2s-v1": {
        "id": "builtin-did2s-v1",
        "version": 1,
        "verifierName": "numpy_scipy_oracle",
        "verifierVersion": 1,
        "atol": 1e-7,
        "rtol": 1e-5,
        "maxCondition": 1e12,
    },
    "builtin-iv-2sls-v1": {
        "id": "builtin-iv-2sls-v1",
        "version": 1,
        "verifierName": "statsmodels_numpy_oracle",
        "verifierVersion": 1,
        "atol": 1e-7,
        "rtol": 1e-5,
        "maxCondition": 1e12,
    },
    "builtin-rdd-sharp-v1": {
        "id": "builtin-rdd-sharp-v1",
        "version": 1,
        "verifierName": "statsmodels_scipy_oracle",
        "verifierVersion": 1,
        "atol": 1e-4,
        "rtol": 1e-3,
        "maxCondition": 1e12,
    },
    "builtin-psm-matching-v1": {
        "id": "builtin-psm-matching-v1",
        "version": 1,
        "verifierName": "scipy_numpy_oracle",
        "verifierVersion": 1,
        "atol": 1e-6,
        "rtol": 1e-5,
        "maxSmd": 0.10,
    },
    "builtin-free-ols-v1": {
        "id": "builtin-free-ols-v1",
        "version": 1,
        "verifierName": "numpy_scipy_oracle",
        "verifierVersion": 1,
        "atol": 1e-10,
        "rtol": 1e-8,
        "maxCondition": 1e12,
        "fwlTol": 1e-12,
    },
}

_METHOD_TO_ORACLE = {
    "did_static": "builtin-did-static-v1",
    "did2s": "builtin-did2s-v1",
    "iv_2sls": "builtin-iv-2sls-v1",
    "iv_test": "builtin-iv-2sls-v1",
    "rdd_sharp": "builtin-rdd-sharp-v1",
    "psm_matching": "builtin-psm-matching-v1",
    "free_ols": "builtin-free-ols-v1",
}

ORACLE_POLICY_HASHES: dict[str, str] = {
    oid: sha256(_canonical_json(policy)).hexdigest()
    for oid, policy in _ORACLE_POLICIES.items()
}


def oracle_policy_for_method(method: str) -> tuple[dict[str, Any], str]:
    oid = _METHOD_TO_ORACLE.get(method)
    if oid is None:
        raise EngineError("VERIFICATION_NOT_APPLICABLE", "不支持的运行时独立核验方法。", field="method")
    return _ORACLE_POLICIES[oid], ORACLE_POLICY_HASHES[oid]


def _invalid(field: str) -> None:
    raise EngineError("INVALID_ARGUMENT", "独立核验参数或原结果身份无效。", field=field)


def _request(verification_id: str, checks: Any) -> tuple[str, ...]:
    if type(verification_id) is not str or not _UUID.fullmatch(verification_id):
        _invalid("verification_id")
    if (type(checks) not in (tuple, list) or len(checks) > len(_CHECKS)
            or any(type(c) is not str or c not in _CHECKS for c in checks) or len(set(checks)) != len(checks)):
        _invalid("checks")
    return tuple(checks)


def _finite(value: Any) -> bool:
    return (type(value) in (int, float) or isinstance(value, (np.floating, np.integer))) and math.isfinite(float(value))


def _dict(value: Any, field: str) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        _invalid(field)
    return value


def _finite_number(value: Any, field: str) -> float:
    if type(value) not in (int, float) and not isinstance(value, (np.floating, np.integer)):
        _invalid(field)
    num = float(value)
    if not math.isfinite(num):
        _invalid(field)
    return num


def _str_list(spec: dict[str, Any], key: str, field: str, *, required: bool = False, min_len: int = 0) -> list[str]:
    if key not in spec:
        if required:
            _invalid(field)
        return []
    raw = spec[key]
    if type(raw) is not list or len(raw) < min_len or any(type(c) is not str or not c.strip() for c in raw):
        _invalid(field)
    return list(raw)


def _scalar(value: Any) -> tuple[Any, bool]:
    if value is None:
        return None, True
    if type(value) is bool or isinstance(value, np.bool_):
        return bool(value), True
    if type(value) in (int, float) or isinstance(value, (np.floating, np.integer)):
        if not math.isfinite(float(value)):
            return None, False
        if isinstance(value, np.integer):
            return int(value), True
        if isinstance(value, np.floating):
            return float(value), True
        return value, True
    if type(value) is str:
        if not value.strip() or "\x00" in value:
            return None, False
        try:
            encoded = value.encode("utf-8", errors="strict")
        except UnicodeEncodeError:
            return None, False
        if len(encoded) > 2048:
            return None, False
        return value, True
    return None, False


def _has_surrogate(value: str) -> bool:
    return any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)


def _valid_report_text(value: Any, *, max_bytes: int = 2048) -> bool:
    if type(value) is not str or not value.strip() or "\x00" in value or _has_surrogate(value):
        return False
    try:
        return len(value.encode("utf-8", errors="strict")) <= max_bytes
    except UnicodeEncodeError:
        return False


def _bound_report_name(name: Any, *, max_bytes: int = 2048) -> str:
    if type(name) is not str or not name.strip():
        _invalid("report.name")
    needs_hash = "\x00" in name or _has_surrogate(name)
    cleaned = name
    if needs_hash:
        cleaned = cleaned.encode("utf-8", errors="replace").decode("utf-8").replace("\x00", "\ufffd")
    encoded = cleaned.encode("utf-8")
    if len(encoded) <= max_bytes and not needs_hash:
        return cleaned
    digest = sha256(name.encode("utf-8", errors="surrogatepass")).hexdigest()[:8]
    suffix = f"~{digest}"
    budget = max_bytes - len(suffix.encode("utf-8"))
    if budget <= 0:
        return suffix[:max_bytes]
    chars: list[str] = []
    used = 0
    for ch in cleaned:
        ch_len = len(ch.encode("utf-8"))
        if used + ch_len > budget:
            break
        chars.append(ch)
        used += ch_len
    bounded = "".join(chars).rstrip() + suffix
    if not bounded.strip():
        return suffix
    return bounded


def _item(
    name: str,
    scope: str,
    expected: Any,
    observed: Any,
    policy: dict[str, Any],
    *,
    comparable: bool = True,
    reason: str | None = None,
    status: str | None = None,
) -> dict[str, Any]:
    name = _bound_report_name(name)
    exp_val, exp_ok = _scalar(expected)
    obs_val, obs_ok = _scalar(observed)
    numeric = exp_ok and obs_ok and _finite(exp_val) and _finite(obs_val)
    error = None
    if numeric:
        expected_f, observed_f = float(exp_val), float(obs_val)
        absolute = abs(observed_f - expected_f)
        relative = absolute / abs(expected_f) if expected_f else None
        error = {
            "absolute": absolute if math.isfinite(absolute) else None,
            "relative": relative if relative is None or math.isfinite(relative) else None,
        }
        expected_out: Any = int(exp_val) if type(exp_val) is int and scope == "identity" else expected_f
        observed_out: Any = int(obs_val) if type(obs_val) is int and scope == "identity" else observed_f
    else:
        expected_out = exp_val if exp_ok else None
        observed_out = obs_val if obs_ok else None
    invalid_observed = observed is not None and not obs_ok and not (isinstance(observed, (float, np.floating)) and not _finite(observed))
    if status is None:
        if not comparable:
            status = "not_comparable"
            reason = reason or "not_comparable"
        elif invalid_observed:
            status = "unknown"
            reason = reason or "observed_value_invalid"
        elif expected_out is None or observed_out is None:
            status, reason = "unknown", reason or "statistic_unavailable"
        else:
            matches = (
                (observed_out == expected_out if scope == "identity"
                 else abs(observed_out - expected_out) <= policy["atol"] + policy["rtol"] * abs(expected_out))
                if numeric else type(expected_out) is type(observed_out) and expected_out == observed_out
            )
            status = "matched" if matches else "different"
    elif status in ("not_comparable", "not_applicable", "unknown") and not reason:
        reason = "observed_value_invalid" if invalid_observed else status
    return {
        "name": name,
        "scope": scope,
        "applicable": status != "not_applicable",
        "status": status,
        "expected": expected_out,
        "observed": observed_out,
        "error": error,
        "tolerance": {"atol": policy["atol"], "rtol": policy["rtol"]} if numeric and comparable and scope != "identity" else None,
        "reason": reason,
    }


def _diagnostic(
    *,
    run_id: str,
    sample_set_hash: str,
    name: str,
    statistic: float | None,
    df: float | None,
    p: float | None,
    applicable: bool,
    status: str,
    reason: str | None,
    numeric_terms: int,
    rank_d: int | None = None,
    rank_dx: int | None = None,
    condition: float | None = None,
    threshold: float | None = None,
) -> dict[str, Any]:
    stat_val = float(statistic) if _finite(statistic) else None
    df_val = float(df) if _finite(df) and float(df) >= 0 else None
    p_val = float(p) if _finite(p) and 0.0 <= float(p) <= 1.0 else None
    cond_val = float(condition) if _finite(condition) and float(condition) >= 0 else None
    thresh_val = float(threshold) if _finite(threshold) and float(threshold) >= 0 else None
    if status in ("not_comparable", "not_applicable", "unknown") and not reason:
        reason = status
    return {
        "modelId": run_id,
        "runId": run_id,
        "sampleSetHash": sample_set_hash,
        "name": _bound_report_name(name),
        "statistic": stat_val,
        "df": df_val,
        "p": p_val,
        "applicable": applicable,
        "status": status,
        "reason": reason,
        "details": {
            "rankD": rank_d,
            "rankDX": rank_dx,
            "numericTerms": int(numeric_terms),
            "condition": cond_val,
            "threshold": thresh_val,
        },
    }


def _report(
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    policy: dict[str, Any],
    policy_sha: str,
) -> dict[str, Any]:
    try:
        sm_ver = version("statsmodels")
    except Exception:
        sm_ver = "unavailable"
    return {
        "schema": "killstata_verification",
        "version": 1,
        "verificationId": verification_id,
        "workspaceId": source_meta["workspaceId"],
        "threadId": source_meta["threadId"],
        "runId": source_meta["runId"],
        "resultSHA256": source_meta["resultSHA256"],
        "specSHA256": source_meta["specSHA256"],
        "sampleProof": sample_proof,
        "verifier": {
            "name": policy["verifierName"],
            "version": policy["verifierVersion"],
            "codeSHA256": sha256(Path(__file__).read_bytes()).hexdigest(),
            "libraries": {
                "statsmodels": sm_ver,
                "numpy": np.__version__,
                "pandas": pd.__version__,
                "scipy": scipy.__version__,
            },
        },
        "oracle": {"id": policy["id"], "version": policy["version"], "sha256": policy_sha},
        "items": [],
        "diagnostics": [],
        "executionOutcome": "completed",
    }


def _finish(report: dict[str, Any]) -> dict[str, Any]:
    raw = json.dumps(report, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > _MAX_REPORT:
        raise EngineError("VERIFICATION_RESOURCE_LIMIT", "核验报告超过固定大小上限。", field="report")
    return report


def _dyadic_scale_vec(vec: np.ndarray) -> tuple[np.ndarray, int]:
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


def _scale_ratio_ldexp(num: float, e_num: int, d1: float, d2: float, d3: float = 1.0) -> float:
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


def _col_norms(matrix: np.ndarray) -> np.ndarray:
    if matrix.shape[1] == 0:
        return np.empty(0, dtype=float)
    return np.array([_fnorm(matrix[:, j]) for j in range(matrix.shape[1])], dtype=float)


def _normalize_cols_factored(matrix: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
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


def _normalize_cols(matrix: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    scaled, m_scales, u_norms = _normalize_cols_factored(matrix)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        safe = np.where(~np.isfinite(u_norms), 1.0, m_scales * u_norms)
    return scaled, safe


def _rank(matrix: np.ndarray) -> tuple[int, float, np.ndarray]:
    if matrix.size == 0 or matrix.shape[1] == 0 or not np.isfinite(matrix).all():
        return 0, 0.0, np.empty(0)
    scaled, _, _ = _normalize_cols_factored(matrix)
    singular = np.linalg.svd(scaled, compute_uv=False)
    threshold = float(np.finfo(np.float64).eps * max(matrix.shape) * (singular[0] if singular.size else 0.0))
    return int(np.count_nonzero(singular > threshold)), threshold if math.isfinite(threshold) else 0.0, singular


def _absorption_rel_norms(
    orig: np.ndarray,
    resid_u: np.ndarray,
    resid_scales: np.ndarray,
    dof_scale: int,
) -> tuple[np.ndarray, np.ndarray]:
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


def _numeric_array(frame: pd.DataFrame, columns: list[str]) -> np.ndarray:
    for col in columns:
        if col not in frame.columns:
            _invalid(f"sample.missing_column:{col}")
        if not pd.api.types.is_numeric_dtype(frame[col].dtype) or pd.api.types.is_bool_dtype(frame[col].dtype):
            _invalid(f"sample.numeric:{col}")
    arr = frame[columns].to_numpy(dtype=float, na_value=np.nan)
    if not np.isfinite(arr).all():
        _invalid("sample.nonfinite")
    return arr


def _fwl_demean_scaled(values: np.ndarray, groups: list[np.ndarray], levels: list[int]) -> tuple[np.ndarray, np.ndarray, int, int, bool]:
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

    def zero_null(vec: np.ndarray) -> np.ndarray:
        cmeans = np.bincount(comp_small, weights=vec, minlength=n_components) / np.maximum(comp_counts, 1.0)
        return vec - cmeans[comp_small]

    c_big = np.bincount(g_big, minlength=l_big).astype(float)
    c_small = np.bincount(g_small, minlength=l_small).astype(float)
    n_bs = sparse.csr_matrix((np.ones(n_obs, dtype=float), (g_big, g_small)), shape=(l_big, l_small))
    diag_a = c_small - np.asarray(n_bs.power(2).T @ (1.0 / c_big)).ravel()
    inv_diag = np.where(diag_a > 1e-12, 1.0 / np.maximum(diag_a, 1e-12), 0.0)

    def matvec(u: np.ndarray) -> np.ndarray:
        u0 = zero_null(u)
        return zero_null(c_small * u0 - n_bs.T @ ((n_bs @ u0) / c_big))

    def psolve(r: np.ndarray) -> np.ndarray:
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


def _fwl_demean(values: np.ndarray, groups: list[np.ndarray], levels: list[int]) -> tuple[np.ndarray, int, int, bool]:
    demeaned_u, col_scales, rank_d, n_components, ortho_ok = _fwl_demean_scaled(values, groups, levels)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        demeaned = demeaned_u * col_scales
    return demeaned, rank_d, n_components, ortho_ok


def _is_nested(fe_g: np.ndarray, l_fe: int, cl_g: np.ndarray) -> bool:
    min_cl = np.full(l_fe, np.iinfo(np.int64).max, dtype=np.int64)
    max_cl = np.full(l_fe, np.iinfo(np.int64).min, dtype=np.int64)
    np.minimum.at(min_cl, fe_g, cl_g)
    np.maximum.at(max_cl, fe_g, cl_g)
    return bool(np.all(min_cl == max_cl))


def _unmapped_checks(report: dict[str, Any], checks: tuple[str, ...], policy: dict[str, Any], reason: str) -> None:
    for check in checks:
        report["items"].append(_item(check, "invariant", None, None, policy, status="not_applicable", reason=reason))


def _observed_coef_map(observed: dict[str, Any]) -> dict[str, dict[str, Any]]:
    coefs = observed.get("coefficients")
    if isinstance(coefs, list):
        return {str(entry["term"]): entry for entry in coefs if isinstance(entry, dict) and "term" in entry}
    if isinstance(coefs, dict):
        names = coefs.get("names")
        if isinstance(names, list):
            est = coefs.get("estimate") or []
            se = coefs.get("std_error") or []
            t_vals = coefs.get("t") or []
            p_vals = coefs.get("p") or []
            lo_vals = coefs.get("ci_low") or []
            hi_vals = coefs.get("ci_high") or []
            out: dict[str, dict[str, Any]] = {}
            for idx, name in enumerate(names):
                key = str(name)
                out[key] = {
                    "term": key,
                    "estimate": est[idx] if idx < len(est) else None,
                    "stdError": se[idx] if idx < len(se) else None,
                    "statistic": t_vals[idx] if idx < len(t_vals) else None,
                    "pValue": p_vals[idx] if idx < len(p_vals) else None,
                    "confLow": lo_vals[idx] if idx < len(lo_vals) else None,
                    "confHigh": hi_vals[idx] if idx < len(hi_vals) else None,
                }
            return out
    return {}


def _close(a: Any, b: Any, policy: dict[str, Any]) -> bool:
    arr_a = np.asarray(a, dtype=float)
    arr_b = np.asarray(b, dtype=float)
    return (
        arr_a.shape == arr_b.shape
        and bool(np.isfinite(arr_a).all())
        and bool(np.isfinite(arr_b).all())
        and bool(np.allclose(arr_a, arr_b, atol=policy["atol"], rtol=policy["rtol"]))
    )


def _reverse_rows(frame: pd.DataFrame) -> pd.DataFrame:
    return frame.iloc[::-1].reset_index(drop=True)


def _add_irrelevant_column(frame: pd.DataFrame) -> pd.DataFrame:
    private = frame.copy(deep=True)
    col = "__ks_verification_irrelevant"
    while col in private.columns:
        col += "_"
    private[col] = np.arange(len(private))
    return private


def _relabel_columns(frame: pd.DataFrame, columns: list[str]) -> pd.DataFrame:
    private = frame.copy(deep=True)
    for col in columns:
        codes, uniques = pd.factorize(private[col], sort=False)
        n_u = len(uniques)
        private[col] = pd.Series([f"group:{n_u - 1 - int(code)}" for code in codes], index=private.index, dtype="string")
    return private


def _scale_column(frame: pd.DataFrame, column: str, scale: float = _UNIT_SCALE) -> pd.DataFrame | None:
    private = frame.copy(deep=True)
    values = private[column].to_numpy(dtype=float, na_value=np.nan)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        scaled = values * scale
    if not np.isfinite(scaled).all() or np.any((values != 0) & (scaled == 0)):
        return None
    private[column] = scaled
    return private


def _run_invariant_loop(
    report: dict[str, Any],
    checks: tuple[str, ...],
    policy: dict[str, Any],
    evaluator: Callable[[str], dict[str, Any]],
) -> bool:
    for pos, check in enumerate(checks):
        try:
            item = evaluator(check)
        except (ValueError, ArithmeticError, np.linalg.LinAlgError):
            report["executionOutcome"] = "failed"
            report["items"].append(_item(check, "invariant", None, None, policy, status="unknown", reason="variant_reference_execution_failed"))
            _unmapped_checks(report, checks[pos + 1:], policy, "previous_variant_failed")
            return False
        report["items"].append(item)
    return True


def _fit_did_static(
    frame: pd.DataFrame,
    dep: str,
    group_var: str,
    post_var: str,
    covs: list[str],
    cov_type: str,
    policy: dict[str, Any],
) -> dict[str, Any]:
    import statsmodels.api as sm

    mat = _numeric_array(frame, [dep, group_var, post_var, *covs])
    y, g, p = mat[:, 0], mat[:, 1], mat[:, 2]
    g_vals = set(np.unique(g).tolist())
    p_vals = set(np.unique(p).tolist())
    cells = {(int(gi), int(pi)) for gi, pi in zip(g, p)} if g_vals.issubset({0.0, 1.0}) and p_vals.issubset({0.0, 1.0}) else set()
    cells_ok = g_vals == {0.0, 1.0} and p_vals == {0.0, 1.0} and len(cells) == 4
    if not cells_ok:
        return {"cells_ok": False, "n_cells": len(cells), "stable": False}

    x_mat = np.column_stack([np.ones(len(frame)), g, p, g * p, *(mat[:, 3 + i] for i in range(len(covs)))])
    terms = ["Intercept", group_var, post_var, f"{group_var}:{post_var}", *covs]
    n_obs, k = x_mat.shape
    rk, thresh, singular = _rank(x_mat)
    cond = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
    identified = rk == k
    stable = identified and cond is not None and cond <= policy["maxCondition"]
    if not stable:
        return {
            "cells_ok": True, "n_cells": 4, "n_obs": n_obs, "k": k, "terms": terms,
            "rk": rk, "thresh": thresh, "cond": cond, "identified": identified, "stable": False,
        }

    x_u, x_m, x_unorm = _normalize_cols_factored(x_mat)
    y_u, e_y = _dyadic_scale_vec(y)
    scale_vec = np.array([_scale_ratio_ldexp(1.0, e_y, float(x_m[j]), float(x_unorm[j])) for j in range(k)], dtype=float)
    if n_obs <= k:
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            params = np.linalg.lstsq(x_u, y_u, rcond=None)[0] * scale_vec
        if cov_type in ("iid", "HC1"):
            cov: np.ndarray | None = np.zeros((k, k), dtype=float)
            se: np.ndarray | None = np.zeros(k, dtype=float)
            t_vals: np.ndarray | None = np.full(k, np.nan, dtype=float)
            p_vals: np.ndarray | None = np.full(k, np.nan, dtype=float)
            ci_low: np.ndarray | None = np.full(k, np.nan, dtype=float)
            ci_high: np.ndarray | None = np.full(k, np.nan, dtype=float)
            cov_ok, cov_reason = True, None
        elif cov_type in ("HC2", "HC3"):
            cov = np.zeros((k, k), dtype=float)
            se = np.zeros(k, dtype=float)
            t_vals = np.full(k, np.nan, dtype=float)
            p_vals = np.full(k, np.nan, dtype=float)
            ci_low = np.full(k, np.nan, dtype=float)
            ci_high = np.full(k, np.nan, dtype=float)
            cov_ok, cov_reason = False, "hc2_hc3_ssc_scaling_convention_not_comparable"
        else:
            cov = se = t_vals = p_vals = ci_low = ci_high = None
            cov_ok, cov_reason = False, "unsupported_covariance"
        return {
            "cells_ok": True,
            "n_cells": 4,
            "n_obs": n_obs,
            "k": k,
            "terms": terms,
            "rk": rk,
            "thresh": thresh,
            "cond": cond,
            "identified": identified,
            "stable": True,
            "params": params,
            "cov": cov,
            "se": se,
            "t_vals": t_vals,
            "p_vals": p_vals,
            "ci_low": ci_low,
            "ci_high": ci_high,
            "cov_ok": cov_ok,
            "cov_reason": cov_reason,
        }

    base = sm.OLS(y_u, x_u).fit()
    if cov_type == "iid":
        fitted = base
        cov_ok, cov_reason = True, None
    elif cov_type == "HC1":
        fitted = base.get_robustcov_results(cov_type="HC1", use_t=True)
        cov_ok, cov_reason = True, None
    elif cov_type in ("HC2", "HC3"):
        fitted = base.get_robustcov_results(cov_type=cov_type, use_t=True)
        cov_ok, cov_reason = False, "hc2_hc3_ssc_scaling_convention_not_comparable"
    else:
        fitted = None
        cov_ok, cov_reason = False, "unsupported_covariance"
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        params = np.asarray(base.params, dtype=float) * scale_vec
        cov_out = None if fitted is None else (np.asarray(fitted.cov_params(), dtype=float) * scale_vec[:, None]) * scale_vec[None, :]
        se_out = None if fitted is None else np.asarray(fitted.bse, dtype=float) * scale_vec
        ci = None if fitted is None else np.asarray(fitted.conf_int(), dtype=float) * scale_vec[:, None]
    if cov_out is not None and not np.isfinite(cov_out).all():
        cov_out = None
    return {
        "cells_ok": True,
        "n_cells": 4,
        "n_obs": n_obs,
        "k": k,
        "terms": terms,
        "rk": rk,
        "thresh": thresh,
        "cond": cond,
        "identified": identified,
        "stable": True,
        "params": params,
        "cov": cov_out,
        "se": se_out,
        "t_vals": None if fitted is None else np.asarray(fitted.tvalues, dtype=float),
        "p_vals": None if fitted is None else np.asarray(fitted.pvalues, dtype=float),
        "ci_low": None if ci is None else ci[:, 0],
        "ci_high": None if ci is None else ci[:, 1],
        "cov_ok": cov_ok,
        "cov_reason": cov_reason,
    }


def verify_did_static(
    frame: pd.DataFrame,
    spec: dict[str, Any],
    observed: dict[str, Any],
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
) -> dict[str, Any]:
    checks = _request(verification_id, checks)
    if not isinstance(spec, dict):
        _invalid("spec")
    policy, policy_sha = oracle_policy_for_method("did_static")
    report = _report(verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, policy=policy, policy_sha=policy_sha)
    dep = spec.get("dependentVar")
    group_var = spec.get("groupVar")
    post_var = spec.get("postVar")
    is_v2 = isinstance(observed, dict) and observed.get("schema_version") == 2
    if "covariance" in spec:
        cov_type = str(spec["covariance"])
    elif "covariance" in observed:
        cov_type = str(observed["covariance"])
    elif is_v2:
        raw_vcov = str((observed.get("vcov") or {}).get("type") or "HC1").strip().lower()
        if raw_vcov in ("iid", "unadjusted", "nonrobust"):
            cov_type = "iid"
        elif raw_vcov in ("hc2",):
            cov_type = "HC2"
        elif raw_vcov in ("hc3",):
            cov_type = "HC3"
        else:
            cov_type = "HC1"
    else:
        cov_type = "HC1"
    if not all(type(v) is str and bool(v.strip()) for v in (dep, group_var, post_var)):
        _invalid("spec.did_static")
    covs = _str_list(spec, "covariates", "spec.did_static.covariates")

    obs_rows = observed.get("nobs") if is_v2 else observed.get("rowsUsed")
    role_cols = list(dict.fromkeys([dep, group_var, post_var, *covs]))
    if len(frame) != obs_rows and type(obs_rows) is int and obs_rows > 0:
        fit_frame = frame.dropna(subset=role_cols).reset_index(drop=True)
    else:
        fit_frame = frame

    base_fit = _fit_did_static(fit_frame, dep, group_var, post_var, covs, cov_type, policy)
    report["items"].append(_item("physical_count", "identity", len(fit_frame), obs_rows, policy))
    report["items"].append(_item("did_four_cells", "identity", 4, base_fit["n_cells"], policy))
    if not base_fit["cells_ok"]:
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_check",
            statistic=None, df=None, p=None, applicable=False, status="not_applicable",
            reason="did_four_cells_incomplete", numeric_terms=3 + len(covs),
        ))
        _unmapped_checks(report, checks, policy, "did_four_cells_incomplete")
        return _finish(report)

    terms = base_fit["terms"]
    rk = base_fit["rk"]
    identified = base_fit["identified"]
    stable = base_fit["stable"]
    report["diagnostics"].append(_diagnostic(
        run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="fe_rank",
        statistic=float(rk - 1), df=None, p=None, applicable=True,
        status="matched" if stable else "different" if not identified else "unknown",
        reason=None if stable else "rank_deficient" if not identified else "ill_conditioned",
        numeric_terms=len(terms) - 1, rank_d=1, rank_dx=rk, condition=base_fit["cond"], threshold=base_fit["thresh"],
    ))
    report["diagnostics"].append(_diagnostic(
        run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_check",
        statistic=None, df=None, p=None, applicable=False, status="not_applicable",
        reason="static_did_single_post_indicator", numeric_terms=len(terms) - 1,
    ))
    if not stable:
        _unmapped_checks(report, checks, policy, "rank_deficient" if not identified else "ill_conditioned")
        return _finish(report)

    se = base_fit["se"]
    t_vals = base_fit["t_vals"]
    p_vals = base_fit["p_vals"]
    ci_low = base_fit["ci_low"]
    ci_high = base_fit["ci_high"]
    cov_ok = base_fit["cov_ok"]
    cov_reason = base_fit["cov_reason"]
    df_reason = "insufficient_residual_df" if base_fit["n_obs"] <= base_fit["k"] else None
    obs_map = _observed_coef_map(observed)
    for idx, term in enumerate(terms):
        obs_entry = obs_map.get(term)
        if obs_entry is None and term == "Intercept":
            obs_entry = obs_map.get("const")
        entry = obs_entry if isinstance(obs_entry, dict) else {}
        miss_reason = "observed_coefficient_missing" if obs_entry is None else None
        t_val = None if t_vals is None else float(t_vals[idx])
        p_val = None if p_vals is None else float(p_vals[idx])
        lo_val = None if ci_low is None else float(ci_low[idx])
        hi_val = None if ci_high is None else float(ci_high[idx])
        report["items"].append(_item(f"coefficient:{term}", "coefficient", float(base_fit["params"][idx]), entry.get("estimate"), policy, reason=miss_reason))
        report["items"].append(_item(f"std_error:{term}", "inference", None if se is None else float(se[idx]), entry.get("stdError"), policy, comparable=cov_ok, reason=cov_reason or miss_reason))
        report["items"].append(_item(f"t:{term}", "inference", t_val, entry.get("statistic"), policy, comparable=cov_ok, reason=cov_reason or (df_reason if t_val is not None and not math.isfinite(t_val) else None) or miss_reason))
        report["items"].append(_item(f"p:{term}", "inference", p_val, entry.get("pValue"), policy, comparable=cov_ok, reason=cov_reason or (df_reason if p_val is not None and not math.isfinite(p_val) else None) or miss_reason))
        report["items"].append(_item(f"ci_low:{term}", "inference", lo_val, entry.get("confLow"), policy, comparable=cov_ok, reason=cov_reason or (df_reason if lo_val is not None and not math.isfinite(lo_val) else None) or miss_reason))
        report["items"].append(_item(f"ci_high:{term}", "inference", hi_val, entry.get("confHigh"), policy, comparable=cov_ok, reason=cov_reason or (df_reason if hi_val is not None and not math.isfinite(hi_val) else None) or miss_reason))

    def _eval_invariant(check: str) -> dict[str, Any]:
        if check == "row_permutation":
            private = _reverse_rows(fit_frame)
        elif check == "irrelevant_column":
            private = _add_irrelevant_column(fit_frame)
        else:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="invariant_not_applicable_for_did_static")
        var = _fit_did_static(private, dep, group_var, post_var, covs, cov_type, policy)
        if not var["stable"]:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        if not np.isfinite(base_fit["params"]).all() or not np.isfinite(var["params"]).all():
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        if (base_fit["se"] is None) != (var["se"] is None):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        if (
            (base_fit["cov"] is None or var["cov"] is None)
            and base_fit["se"] is not None
            and var["se"] is not None
            and (not np.isfinite(base_fit["se"]).all() or not np.isfinite(var["se"]).all())
        ):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        cov_match = True
        if base_fit["cov"] is not None and var["cov"] is not None:
            cov_match = _close(base_fit["cov"], var["cov"], policy)
        se_match = True
        if (base_fit["cov"] is None or var["cov"] is None) and base_fit["se"] is not None and var["se"] is not None:
            se_match = _close(base_fit["se"], var["se"], policy)
        ok = _close(base_fit["params"], var["params"], policy) and cov_match and se_match
        return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

    _run_invariant_loop(report, checks, policy, _eval_invariant)
    return _finish(report)


def _estimate_did2s(
    frame: pd.DataFrame,
    dep: str,
    treat: str,
    entity: str,
    time_col: str,
    rel_col: str,
    cluster_col: str,
    covs: list[str],
    ref_period: float,
    policy: dict[str, Any],
) -> dict[str, Any]:
    if len(frame) == 0:
        _invalid("sample.empty")
    timing = did2s_timing_diagnostics(
        frame, treatment_var=treat, entity_var=entity, time_var=time_col, relative_time_var=rel_col,
    )
    timing_ok = (
        timing["invalidTreatmentRows"] == 0
        and timing["treatmentLevels"] == [0, 1]
        and timing["treatmentReversalRows"] == 0
        and timing["missingEntityRows"] == 0
        and timing["invalidTimeRows"] == 0
        and timing["invalidRelativeTimeRows"] == 0
        and timing["treatedRelativeTimeMismatchRows"] == 0
        and timing["neverTreatedRelativeTimeMismatchRows"] == 0
        and not frame.duplicated([entity, time_col]).any()
    )
    y = _numeric_array(frame, [dep])[:, 0]
    cov_arr = _numeric_array(frame, covs) if covs else np.empty((len(frame), 0))
    if covs:
        cov_arr, _ = _normalize_cols(cov_arr)
    cl_codes, _ = pd.factorize(frame[cluster_col], sort=False)
    if (cl_codes < 0).any():
        _invalid("sample.cluster")
    n_clusters = int(cl_codes.max()) + 1
    if not timing_ok or n_clusters < 2:
        return {"status": "timing_invalid", "n_clusters": n_clusters}

    t_arr = frame[treat].to_numpy(dtype=float)
    rel_arr = frame[rel_col].to_numpy(dtype=float)
    if ref_period not in set(rel_arr.tolist()):
        return {"status": "timing_invalid", "n_clusters": n_clusters}

    untreated = t_arr == 0.0
    ent_codes, _ = pd.factorize(frame[entity], sort=False)
    time_codes, _ = pd.factorize(frame[time_col], sort=False)
    n_ent = int(ent_codes.max()) + 1
    n_time = int(time_codes.max()) + 1
    untreated_ents = set(ent_codes[untreated].tolist())
    untreated_times = set(time_codes[untreated].tolist())
    all_ents = set(ent_codes.tolist())
    all_times = set(time_codes.tolist())
    if not all_ents.issubset(untreated_ents) or not all_times.issubset(untreated_times):
        return {"status": "support_invalid", "n_clusters": n_clusters}

    n_obs = len(frame)
    n_u = int(untreated.sum())
    ent_u = ent_codes[untreated]
    time_u = time_codes[untreated]
    rows_e = np.arange(n_obs)
    x1_ent = sparse.csc_matrix((np.ones(n_obs), (rows_e, ent_codes)), shape=(n_obs, n_ent))
    if n_time > 1:
        keep_t = time_codes > 0
        x1_time = sparse.csc_matrix((np.ones(int(keep_t.sum())), (rows_e[keep_t], time_codes[keep_t] - 1)), shape=(n_obs, n_time - 1))
        d_full = sparse.hstack([x1_ent, x1_time], format="csc")
        fe_groups_u, fe_levels_u = [ent_u, time_u], [n_ent, n_time]
    else:
        d_full = x1_ent
        fe_groups_u, fe_levels_u = [ent_u], [n_ent]

    if covs:
        cov_u = cov_arr[untreated]
        stacked_u = np.column_stack([y[untreated], cov_u])
        demeaned_u, fwl_scales, rank_d, n_comp, ortho_ok = _fwl_demean_scaled(stacked_u, fe_groups_u, fe_levels_u)
        y_tilde_u, cov_tilde_u = demeaned_u[:, 0], demeaned_u[:, 1:]
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            y_tilde = y_tilde_u * float(fwl_scales[0])
        absorbed, rel_norms = _absorption_rel_norms(cov_u, cov_tilde_u, fwl_scales[1:], max(n_u, rank_d))
        x_clean_u = np.where(absorbed[None, :], 0.0, cov_tilde_u)
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            x_clean = x_clean_u * fwl_scales[1:]
        rk_x, _, singular = _rank(x_clean_u)
        cov_identified = (rk_x == len(covs)) and not bool(np.any(absorbed))
        cond_svd = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
        min_rel = float(np.min(rel_norms)) if rel_norms.size else 1.0
        cond_abs = (1.0 / min_rel) if min_rel > 0 else None
        cond = max(cond_svd, cond_abs) if (cond_svd is not None and cond_abs is not None) else None
        stage1_ok = bool(
            n_comp == 1
            and ortho_ok
            and cov_identified
            and cond is not None
            and math.isfinite(cond)
            and cond <= policy["maxCondition"]
        )
        rank_dx = rank_d + rk_x
    else:
        if n_time > 1:
            adj_fe = sparse.csr_matrix(
                (np.ones(n_u, dtype=float), (ent_u, n_ent + time_u)),
                shape=(n_ent + n_time, n_ent + n_time),
            )
            n_comp, _ = csgraph.connected_components(adj_fe + adj_fe.T, directed=False)
            rank_d = n_ent + n_time - int(n_comp)
        else:
            n_comp, rank_d = 1, n_ent
        rank_dx, cond = rank_d, None
        stage1_ok = n_comp == 1

    if not stage1_ok:
        return {
            "status": "stage1_unidentified", "n_clusters": n_clusters,
            "rank_d": rank_d, "rank_dx": rank_dx, "cond": cond,
        }

    x1 = sparse.hstack([d_full, sparse.csc_matrix(cov_arr)], format="csc") if covs else d_full
    x10 = sparse.diags(untreated.astype(float), format="csc") @ x1
    d0 = sparse.diags(untreated.astype(float), format="csc") @ d_full if covs else x10
    g_d = (d0.T @ d0).tocsc()
    try:
        lu_d = spla.splu(g_d)
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            if covs:
                q_c, r_c = la.qr(x_clean, mode="economic")
                beta_cov = la.solve_triangular(r_c, q_c.T @ y_tilde, lower=False)
                alpha_fe = lu_d.solve(np.asarray(d0.T @ (y - cov_arr @ beta_cov), dtype=float))
                gamma1 = np.concatenate([alpha_fe, beta_cov])
            else:
                gamma1 = lu_d.solve(np.asarray(d0.T @ y, dtype=float))
    except (RuntimeError, la.LinAlgError, ValueError):
        gamma1 = np.full(x1.shape[1], np.nan)
    if not np.isfinite(gamma1).all():
        return {"status": "stage1_failed", "n_clusters": n_clusters}
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        u1 = y - x1 @ gamma1

    # Stage 2 event-time dummies (including -inf for never-treated, excluding referencePeriod)
    unique_rel = sorted({float(v) for v in rel_arr}, key=lambda v: (np.isneginf(v), v))
    included_rel = [v for v in unique_rel if not (math.isfinite(v) and math.isclose(v, ref_period, rel_tol=0.0, abs_tol=1e-12))]
    if not included_rel:
        _invalid("spec.did2s.event_times")
    x2 = np.column_stack([(np.isneginf(rel_arr) if np.isneginf(v) else np.isclose(rel_arr, v, rtol=0.0, atol=1e-12)).astype(float) for v in included_rel])
    x2_counts = np.sum(x2, axis=0)
    if np.any(x2_counts <= 0):
        _invalid("spec.did2s.empty_event_time")
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        delta = (x2.T @ u1) / x2_counts
        u2 = u1 - x2 @ delta

    # Gardner GMM cluster-robust covariance without N x K1 dense allocation
    try:
        b_d = np.asarray(d_full.T @ x2, dtype=float)
        if covs:
            b_x = cov_arr.T @ x2
            c_mat = np.asarray(d0.T @ cov_arr, dtype=float)
            h_d = lu_d.solve(c_mat)
            a_0 = lu_d.solve(b_d)
            r_x = b_x - h_d.T @ b_d
            z_x = la.solve_triangular(r_c.T, r_x, lower=True)
            a_x = la.solve_triangular(r_c, z_x, lower=False)
            a_d = a_0 - h_d @ a_x
            adj = np.vstack([a_d, a_x]).T
        else:
            adj = lu_d.solve(b_d).T
        if adj.ndim == 1:
            adj = adj.reshape(1, -1)
    except (RuntimeError, la.LinAlgError, ValueError):
        adj = np.full((len(included_rel), x1.shape[1]), np.nan)
    if not np.isfinite(adj).all():
        return {"status": "stage1_failed", "n_clusters": n_clusters}

    u1_max = float(np.max(np.abs(u1))) if u1.size else 0.0
    if not np.isfinite(u1).all() or not np.isfinite(u2).all() or not math.isfinite(u1_max):
        return {"status": "stage1_failed", "n_clusters": n_clusters}
    if u1_max > 0.0:
        u1_u = u1 / u1_max
        u2_u = u2 / u1_max
    else:
        u1_u = u1
        u2_u = u2
    x10_t_u1_mat = sparse.csc_matrix(x10.multiply(u1_u[:, None]))
    cl_mat = sparse.csc_matrix((np.ones(n_obs), (np.arange(n_obs), cl_codes)), shape=(n_obs, n_clusters))
    term2_all_u = cl_mat.T @ (x2 * u2_u[:, None])
    term1_proj_u = np.asarray((cl_mat.T @ x10_t_u1_mat) @ adj.T, dtype=float)
    scores_rel = (term2_all_u - term1_proj_u) / x2_counts[None, :]
    if not np.isfinite(scores_rel).all():
        return {"status": "stage1_failed", "n_clusters": n_clusters}
    rel_scale = float(np.max(np.abs(scores_rel))) if scores_rel.size else 0.0
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        score_scale = u1_max * rel_scale
    if not math.isfinite(rel_scale) or not math.isfinite(score_scale):
        return {"status": "stage1_failed", "n_clusters": n_clusters}
    if score_scale > 0.0:
        scores_u = scores_rel / rel_scale
        v_gmm_u = scores_u.T @ scores_u
        se = score_scale * np.array([_fnorm(scores_u[:, j]) for j in range(scores_u.shape[1])], dtype=float)
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            v_gmm = (v_gmm_u * score_scale) * score_scale
    else:
        v_gmm_u = np.zeros((scores_rel.shape[1], scores_rel.shape[1]), dtype=float)
        v_gmm = v_gmm_u.copy()
        se = np.zeros(scores_rel.shape[1], dtype=float)
    v_gmm_out: np.ndarray | None = v_gmm if np.isfinite(v_gmm).all() else None
    y_scale = float(np.max(np.abs(y))) if y.size else 0.0
    df_t = float(n_clusters - 1)
    with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
        t_vals = delta / np.where(se > 0, se, np.nan)
        p_vals = 2.0 * stats.t.sf(np.abs(t_vals), df_t)
        crit = float(stats.t.ppf(0.975, df_t))
        ci_low = delta - crit * se
        ci_high = delta + crit * se
    return {
        "status": "ok",
        "n_clusters": n_clusters,
        "included_rel": included_rel,
        "delta": delta,
        "v_gmm": v_gmm_out,
        "v_gmm_u": v_gmm_u,
        "score_scale": score_scale,
        "y_scale": y_scale,
        "se": se,
        "t_vals": t_vals,
        "p_vals": p_vals,
        "ci_low": ci_low,
        "ci_high": ci_high,
    }


def _parse_did2s_tau(raw_term: str) -> float | None:
    cleaned = raw_term.strip()
    if len(cleaned) >= 2 and cleaned[0] == '"' and cleaned[-1] == '"':
        try:
            unquoted = json.loads(cleaned)
            if isinstance(unquoted, str):
                cleaned = unquoted.strip()
        except ValueError:
            pass
    if "::" in cleaned:
        suffix = cleaned.split("::")[-1].strip()
    elif "[T." in cleaned and cleaned.endswith("]"):
        suffix = cleaned.split("[T.", 1)[1][:-1].strip()
    elif "=" in cleaned:
        suffix = cleaned.split("=")[-1].strip()
    else:
        return None
    try:
        return float(suffix)
    except ValueError:
        return None


def verify_did2s(
    frame: pd.DataFrame,
    spec: dict[str, Any],
    observed: dict[str, Any],
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
) -> dict[str, Any]:
    checks = _request(verification_id, checks)
    if not isinstance(spec, dict):
        _invalid("spec")
    policy, policy_sha = oracle_policy_for_method("did2s")
    report = _report(verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, policy=policy, policy_sha=policy_sha)
    dep = spec.get("dependentVar")
    treat = spec.get("treatmentVar")
    entity = spec.get("entityVar")
    time_col = spec.get("timeVar")
    rel_col = spec.get("relativeTimeVar")
    cluster_col = spec.get("clusterVar")
    if not all(type(v) is str and bool(v.strip()) for v in (dep, treat, entity, time_col, rel_col, cluster_col)) or "referencePeriod" not in spec:
        _invalid("spec.did2s")
    covs = _str_list(spec, "covariates", "spec.did2s.covariates")
    ref_period = _finite_number(spec["referencePeriod"], "spec.did2s.referencePeriod")
    for col in (dep, treat, entity, time_col, rel_col, cluster_col, *covs):
        if col not in frame.columns:
            _invalid(f"sample.missing_column:{col}")

    is_v2 = isinstance(observed, dict) and observed.get("schema_version") == 2
    obs_rows = observed.get("nobs") if is_v2 else observed.get("rowsUsed")
    role_cols = list(dict.fromkeys([dep, treat, entity, time_col, rel_col, cluster_col, *covs]))
    if len(frame) != obs_rows and type(obs_rows) is int and obs_rows > 0:
        fit_frame = frame.loc[frame[role_cols].notna().all(axis=1)].reset_index(drop=True)
    else:
        fit_frame = frame

    report["items"].append(_item("physical_count", "identity", len(fit_frame), obs_rows, policy))
    if is_v2 and "referencePeriod" not in observed:
        report["items"].append(_item("referencePeriod", "identity", ref_period, None, policy, comparable=False, reason="observed_reference_period_not_recorded"))
    else:
        report["items"].append(_item("referencePeriod", "identity", ref_period, observed.get("referencePeriod"), policy))

    base = _estimate_did2s(fit_frame, dep, treat, entity, time_col, rel_col, cluster_col, covs, ref_period, policy)
    if is_v2:
        clusters_obj = _dict(observed.get("clusters"), "observed.clusters")
        obs_cluster_counts = _dict(clusters_obj.get("counts"), "observed.clusters.counts")
        obs_cl_count = obs_cluster_counts.get(cluster_col)
        if obs_cl_count is None and len(obs_cluster_counts) == 1 and "(clusters)" in obs_cluster_counts:
            obs_cl_count = obs_cluster_counts.get("(clusters)")
    else:
        obs_cluster_counts = _dict(observed.get("clusterCounts"), "observed.clusterCounts")
        obs_cl_count = obs_cluster_counts.get(cluster_col)
    report["items"].append(_item("cluster_count", "identity", base["n_clusters"], obs_cl_count, policy))

    if base["status"] == "timing_invalid":
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_wald",
            statistic=None, df=None, p=None, applicable=False, status="not_applicable",
            reason="did2s_timing_or_cluster_invalid", numeric_terms=len(covs),
        ))
        report["items"].append(_item("did2s_timing_contract", "identity", True, False, policy))
        _unmapped_checks(report, checks, policy, "did2s_timing_or_cluster_invalid")
        return _finish(report)

    if base["status"] == "support_invalid":
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_wald",
            statistic=None, df=None, p=None, applicable=False, status="unknown",
            reason="stage1_unidentified_fixed_effects", numeric_terms=len(covs),
        ))
        report["items"].append(_item("stage1_support", "rank", True, False, policy))
        _unmapped_checks(report, checks, policy, "stage1_unidentified_fixed_effects")
        return _finish(report)

    if base["status"] == "stage1_unidentified":
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_wald",
            statistic=None, df=None, p=None, applicable=False, status="unknown",
            reason="stage1_unidentified_fixed_effects", numeric_terms=len(covs),
            rank_d=base["rank_d"], rank_dx=base["rank_dx"], condition=base["cond"],
        ))
        _unmapped_checks(report, checks, policy, "stage1_unidentified_fixed_effects")
        return _finish(report)

    if base["status"] == "stage1_failed":
        report["executionOutcome"] = "failed"
        report["items"].append(_item("stage1_fit", "rank", None, None, policy, status="unknown", reason="stage1_unidentified_fixed_effects"))
        _unmapped_checks(report, checks, policy, "stage1_unidentified_fixed_effects")
        return _finish(report)

    included_rel = base["included_rel"]
    delta = base["delta"]
    v_gmm = base["v_gmm"]
    v_gmm_u = base["v_gmm_u"]
    score_scale = base["score_scale"]
    se = base["se"]
    t_vals = base["t_vals"]
    p_vals = base["p_vals"]
    ci_low = base["ci_low"]
    ci_high = base["ci_high"]

    # Pre-trend joint Wald test over finite negative relative times only (never -inf!)
    pre_idx = [j for j, tau in enumerate(included_rel) if math.isfinite(tau) and tau < 0.0]
    if pre_idx:
        try:
            if score_scale <= 0.0 or not math.isfinite(score_scale):
                raise np.linalg.LinAlgError("pretrend_vcov_singular")
            d_pre = delta[pre_idx] / score_scale
            v_raw = v_gmm_u[np.ix_(pre_idx, pre_idx)]
            v_pre = 0.5 * (v_raw + v_raw.T)
            eigs = np.linalg.eigvalsh(v_pre)
            max_eig = float(np.max(eigs)) if eigs.size else 0.0
            min_eig = float(np.min(eigs)) if eigs.size else 0.0
            rk_pre, _, _ = _rank(v_pre)
            eig_tol = max(
                float(np.finfo(np.float64).eps) * max(v_pre.shape) * max_eig,
                max_eig / float(policy["maxCondition"]),
            )
            if (not np.isfinite(eigs).all() or max_eig <= 0.0 or min_eig <= eig_tol
                    or rk_pre < len(pre_idx) or base["n_clusters"] < len(pre_idx)):
                raise np.linalg.LinAlgError("pretrend_vcov_singular")
            chi2_pre = float(d_pre @ np.linalg.solve(v_pre, d_pre))
            if not math.isfinite(chi2_pre) or chi2_pre < 0.0:
                raise np.linalg.LinAlgError("pretrend_vcov_singular")
            p_pre = float(stats.chi2.sf(chi2_pre, len(pre_idx)))
            report["diagnostics"].append(_diagnostic(
                run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_wald",
                statistic=chi2_pre, df=float(len(pre_idx)), p=p_pre, applicable=True,
                status="matched", reason=None, numeric_terms=len(pre_idx),
            ))
        except np.linalg.LinAlgError:
            report["diagnostics"].append(_diagnostic(
                run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_wald",
                statistic=None, df=float(len(pre_idx)), p=None, applicable=True,
                status="unknown", reason="pretrend_vcov_singular", numeric_terms=len(pre_idx),
            ))
    else:
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="pretrend_wald",
            statistic=None, df=0.0, p=None, applicable=False, status="not_applicable",
            reason="no_finite_pretrend_leads", numeric_terms=0,
        ))

    obs_coefs = observed.get("coefficients")
    if isinstance(obs_coefs, list):
        obs_list = obs_coefs
    elif is_v2 and isinstance(obs_coefs, dict) and isinstance(obs_coefs.get("names"), list):
        names = obs_coefs.get("names") or []
        est_arr = obs_coefs.get("estimate") if isinstance(obs_coefs.get("estimate"), list) else []
        se_arr = obs_coefs.get("std_error") if isinstance(obs_coefs.get("std_error"), list) else []
        t_arr = obs_coefs.get("t") if isinstance(obs_coefs.get("t"), list) else []
        p_arr = obs_coefs.get("p") if isinstance(obs_coefs.get("p"), list) else []
        lo_arr = obs_coefs.get("ci_low") if isinstance(obs_coefs.get("ci_low"), list) else []
        hi_arr = obs_coefs.get("ci_high") if isinstance(obs_coefs.get("ci_high"), list) else []
        obs_list = [
            {
                "term": names[idx],
                "estimate": est_arr[idx] if idx < len(est_arr) else None,
                "stdError": se_arr[idx] if idx < len(se_arr) else None,
                "statistic": t_arr[idx] if idx < len(t_arr) else None,
                "pValue": p_arr[idx] if idx < len(p_arr) else None,
                "confLow": lo_arr[idx] if idx < len(lo_arr) else None,
                "confHigh": hi_arr[idx] if idx < len(hi_arr) else None,
            }
            for idx in range(len(names))
        ]
    else:
        obs_list = []

    def _match_obs_coef(tau: float) -> dict[str, Any] | None:
        for entry in obs_list:
            if not isinstance(entry, dict):
                continue
            raw_term = entry.get("term", "")
            if type(raw_term) is not str or not raw_term.strip() or "\x00" in raw_term or _has_surrogate(raw_term):
                continue
            val = _parse_did2s_tau(raw_term)
            if val is None:
                continue
            if (np.isneginf(tau) and np.isneginf(val)) or (math.isfinite(tau) and math.isfinite(val) and math.isclose(tau, val, abs_tol=1e-9)):
                return entry
        return None

    inf_v2 = observed.get("inference") if is_v2 and isinstance(observed.get("inference"), dict) else {}
    df_t_did2s = float(base["n_clusters"] - 1)
    infer_ok_v2 = (
        is_v2
        and inf_v2.get("distribution") == "t"
        and inf_v2.get("df") == df_t_did2s
        and _finite(inf_v2.get("ci_level"))
    )

    for j, tau in enumerate(included_rel):
        obs_entry = _match_obs_coef(tau)
        entry = obs_entry if isinstance(obs_entry, dict) else {}
        miss_reason = "observed_coefficient_missing" if obs_entry is None else None
        canonical_label = f"{rel_col}::-inf" if np.isneginf(tau) else f"{rel_col}::{tau:g}"
        raw_term = obs_entry.get("term") if obs_entry is not None else None
        label = (
            raw_term
            if _valid_report_text(raw_term, max_bytes=2048 - len("coefficient:"))
            else canonical_label
        )
        sentinel_coef_skip = (
            is_v2
            and not math.isfinite(tau)
            and obs_entry is not None
            and _finite(entry.get("estimate"))
            and abs(float(entry["estimate"])) <= 1e-5
        )
        report["items"].append(_item(
            f"coefficient:{label}", "coefficient", float(delta[j]), entry.get("estimate"), policy,
            comparable=not sentinel_coef_skip,
            reason="degenerate_zero_variance_sentinel_term" if sentinel_coef_skip else miss_reason,
        ))
        report["items"].append(_item(f"std_error:{label}", "inference", float(se[j]), entry.get("stdError"), policy, reason=miss_reason))
        degenerate_sentinel = (not math.isfinite(tau)) or float(se[j]) <= 1e-12 * score_scale
        if is_v2 and not infer_ok_v2:
            inf_comp = False
            inf_item_reason = "degenerate_zero_variance_sentinel_term" if degenerate_sentinel else (miss_reason or "distribution_or_df_not_equivalent")
            ci_comp = False
            ci_item_reason = "degenerate_zero_variance_sentinel_term" if sentinel_coef_skip else (miss_reason or "distribution_or_df_not_equivalent")
        else:
            inf_comp = not degenerate_sentinel
            inf_item_reason = "degenerate_zero_variance_sentinel_term" if degenerate_sentinel else miss_reason
            ci_comp = True
            ci_item_reason = miss_reason
        report["items"].append(_item(
            f"t:{label}", "inference",
            None if degenerate_sentinel else float(t_vals[j]), entry.get("statistic"), policy,
            comparable=inf_comp,
            reason=inf_item_reason,
        ))
        report["items"].append(_item(
            f"p:{label}", "inference",
            None if degenerate_sentinel else float(p_vals[j]), entry.get("pValue"), policy,
            comparable=inf_comp,
            reason=inf_item_reason,
        ))
        report["items"].append(_item(f"ci_low:{label}", "inference", float(ci_low[j]), entry.get("confLow"), policy, comparable=ci_comp, reason=ci_item_reason))
        report["items"].append(_item(f"ci_high:{label}", "inference", float(ci_high[j]), entry.get("confHigh"), policy, comparable=ci_comp, reason=ci_item_reason))

    zero_matches = [j for j, tau in enumerate(included_rel) if math.isfinite(tau) and math.isclose(tau, 0.0, abs_tol=1e-12)]
    primary = observed.get("primary")
    if is_v2 and primary is None:
        zero_obs = _match_obs_coef(0.0)
        if isinstance(zero_obs, dict) and "estimate" in zero_obs:
            primary = {"estimate": zero_obs.get("estimate"), "stdError": zero_obs.get("stdError")}
    if zero_matches:
        zj = zero_matches[0]
        p_dict = primary if isinstance(primary, dict) else {}
        p_reason = None if (isinstance(primary, dict) and "estimate" in primary) else "observed_coefficient_missing"
        report["items"].append(_item("coefficient:att_event_0", "coefficient", float(delta[zj]), p_dict.get("estimate"), policy, reason=p_reason))
        report["items"].append(_item("std_error:att_event_0", "inference", float(se[zj]), p_dict.get("stdError"), policy, reason=p_reason))

    def _eval_invariant(check: str) -> dict[str, Any]:
        if check == "row_permutation":
            private = _reverse_rows(fit_frame)
        elif check == "entity_relabel":
            labels = list(dict.fromkeys([entity, cluster_col]))
            if set(labels) & {dep, treat, time_col, rel_col, *covs}:
                return _item(check, "invariant", None, None, policy, status="not_applicable", reason="no_disjoint_group_labels")
            private = _relabel_columns(fit_frame, labels)
        elif check == "irrelevant_column":
            private = _add_irrelevant_column(fit_frame)
        else:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="ols_scale_not_applicable_for_did2s")
        var = _estimate_did2s(private, dep, treat, entity, time_col, rel_col, cluster_col, covs, ref_period, policy)
        if var["status"] != "ok":
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        y_floor = max(policy["atol"], 1e-11 * base["y_scale"])
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            v_floor_raw = y_floor * y_floor
        v_floor = max(policy["atol"], v_floor_raw) if math.isfinite(v_floor_raw) else math.inf
        if (
            not np.isfinite(delta).all()
            or not np.isfinite(var["delta"]).all()
            or not np.isfinite(se).all()
            or not np.isfinite(var["se"]).all()
        ):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        v_match = True
        if v_gmm is not None and var["v_gmm"] is not None:
            rel_arr = np.asarray(included_rel, dtype=float)
            degen = (~np.isfinite(rel_arr)) | (se <= np.maximum(y_floor, 1e-12 * score_scale))
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                v_floor_degen = policy["atol"] + y_floor * (se[:, None] + se[None, :] + y_floor)
            v_floor_degen_safe = np.where(np.isfinite(v_floor_degen), v_floor_degen, math.inf)
            v_floor_mat = np.where(degen[:, None] | degen[None, :], v_floor_degen_safe, v_floor)
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                v_match = bool(
                    np.isfinite(v_gmm).all()
                    and np.isfinite(var["v_gmm"]).all()
                    and np.allclose(v_gmm, var["v_gmm"], atol=v_floor_mat, rtol=policy["rtol"])
                )
        ok = (
            var["included_rel"] == included_rel
            and bool(np.allclose(delta, var["delta"], atol=y_floor, rtol=policy["rtol"]))
            and v_match
            and bool(np.allclose(se, var["se"], atol=y_floor, rtol=policy["rtol"]))
        )
        return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

    _run_invariant_loop(report, checks, policy, _eval_invariant)
    return _finish(report)


def _fdot(a: np.ndarray, b: np.ndarray) -> float:
    if a.size == 0 or b.size == 0:
        return 0.0
    ma = float(np.max(np.abs(a)))
    mb = float(np.max(np.abs(b)))
    if ma == 0.0 or mb == 0.0:
        return 0.0
    if not math.isfinite(ma) or not math.isfinite(mb):
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            return float(np.sum(a * b))
    s = math.fsum(((a / ma) * (b / mb)).tolist())
    if s == 0.0:
        return 0.0
    m_a, e_a = math.frexp(ma)
    m_b, e_b = math.frexp(mb)
    try:
        return math.ldexp(m_a * m_b * s, e_a + e_b)
    except OverflowError:
        return math.copysign(math.inf, s)


def _fnorm(a: np.ndarray) -> float:
    if a.size == 0:
        return 0.0
    scale = float(np.max(np.abs(a)))
    if scale == 0.0:
        return 0.0
    if not math.isfinite(scale):
        return scale
    scaled = a / scale
    return scale * math.sqrt(max(0.0, math.fsum((scaled * scaled).tolist())))


def _fmean(a: np.ndarray) -> float:
    if a.size == 0:
        return 0.0
    m = float(np.max(np.abs(a)))
    if m == 0.0:
        return 0.0
    if not math.isfinite(m):
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            return float(np.mean(a))
    s = math.fsum((a / m).tolist())
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        return (s / float(a.shape[0])) * m


def _mgs2_fsum(mat: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    n_rows, n_cols = mat.shape
    q = np.zeros((n_rows, n_cols), dtype=float)
    r = np.zeros((n_cols, n_cols), dtype=float)
    for j in range(n_cols):
        v = mat[:, j].astype(float, copy=True)
        for _ in range(2):
            for i in range(j):
                h = _fdot(q[:, i], v)
                r[i, j] += h
                v = v - h * q[:, i]
        nrm = _fnorm(v)
        r[j, j] = nrm
        if nrm > 0.0:
            q[:, j] = v / nrm
    return q, r


def _proj_centered_fsum(q_c: np.ndarray, v: np.ndarray) -> np.ndarray:
    res = v - _fmean(v)
    for _ in range(2):
        for j in range(q_c.shape[1]):
            col = q_c[:, j]
            res = res - _fdot(col, res) * col
        res = res - _fmean(res)
    return res


def _fit_iv_2sls(
    frame: pd.DataFrame,
    dep: str,
    treat: str,
    covs: list[str],
    instrs: list[str],
    cov_type: str,
    policy: dict[str, Any],
) -> dict[str, Any]:
    mat = _numeric_array(frame, [dep, treat, *covs, *instrs])
    n_obs = len(frame)
    y = mat[:, 0]
    d = mat[:, 1]
    c_mat = mat[:, 2:2 + len(covs)]
    z_excl = mat[:, 2 + len(covs):]
    w_mat = np.column_stack([np.ones(n_obs), c_mat]) if covs else np.ones((n_obs, 1))
    x_mat = np.column_stack([w_mat, d])
    z_mat = np.column_stack([w_mat, z_excl])
    q = len(instrs)
    k_w = w_mat.shape[1]
    k = x_mat.shape[1]
    m = z_mat.shape[1]
    eps = float(np.finfo(np.float64).eps)

    x_u, _ = _normalize_cols(x_mat)
    z_u, _ = _normalize_cols(z_mat)

    rk_w, _, _ = _rank(w_mat)
    u_z, s_z, _ = np.linalg.svd(z_u, full_matrices=False)
    thresh_z = float(eps * max(z_u.shape) * (s_z[0] if s_z.size else 0.0))
    rk_z = int(np.count_nonzero(s_z > thresh_z))
    u_z_eff = u_z[:, s_z > thresh_z]
    proj_zx = u_z_eff.T @ x_u if u_z_eff.size else np.empty((0, k))
    if proj_zx.size:
        s_zx = np.linalg.svd(proj_zx, compute_uv=False)
        thresh_zx = float(eps * max(n_obs, k) * (s_zx[0] if s_zx.size else 0.0))
        rk_zx = int(np.count_nonzero(s_zx > thresh_zx))
    else:
        s_zx = np.empty(0)
        rk_zx = 0
    cond_z = float(s_z[0] / s_z[-1]) if s_z.size and s_z[-1] > 0 else None
    cond_zx = float(s_zx[0] / s_zx[-1]) if s_zx.size and s_zx[-1] > 0 else None
    identified = rk_w == k_w and rk_z == m and rk_zx == k
    cond_init = cond_z if cond_zx is None else (cond_zx if cond_z is None else max(cond_z, cond_zx))
    stable_init = (
        identified
        and cond_z is not None and math.isfinite(cond_z) and cond_z <= policy["maxCondition"]
        and cond_zx is not None and math.isfinite(cond_zx) and cond_zx <= policy["maxCondition"]
    )
    if not stable_init:
        return {
            "n_obs": n_obs, "k": k, "rk_w": rk_w, "rk_zx": rk_zx,
            "cond_z": cond_init, "thresh_z": thresh_z, "identified": identified, "stable": False,
        }

    # Centered FWL orthonormal basis of W = [1, C] via Shewchuk math.fsum MGS2
    sqrt_n = math.sqrt(float(n_obs))
    q_0 = np.full(n_obs, 1.0 / sqrt_n, dtype=float)
    y_u, e_y = _dyadic_scale_vec(y)
    d_u, e_d = _dyadic_scale_vec(d)
    z_m = np.array([max(float(np.max(np.abs(z_excl[:, j]))), 1.0) if z_excl.shape[0] else 1.0 for j in range(q)], dtype=float)
    z_excl_u = z_excl / z_m if q else z_excl
    if covs:
        c_m = np.empty(len(covs), dtype=float)
        c_mean_u = np.empty(len(covs), dtype=float)
        c_unorm = np.empty(len(covs), dtype=float)
        c_cu = np.empty((n_obs, len(covs)), dtype=float)
        for j in range(len(covs)):
            cm_j = float(np.max(np.abs(c_mat[:, j]))) if n_obs else 0.0
            cm_safe = cm_j if cm_j > 0.0 else 1.0
            c_m[j] = cm_safe
            col_u = c_mat[:, j] / cm_safe
            mu_j = _fmean(col_u)
            c_mean_u[j] = mu_j
            cc_u = col_u - mu_j
            un_j = _fnorm(cc_u)
            if un_j > 0.0:
                c_unorm[j] = un_j
                c_cu[:, j] = cc_u / un_j
            else:
                c_unorm[j] = 1.0
                c_cu[:, j] = 0.0
        q_c, r_c = _mgs2_fsum(c_cu)
        for j in range(q_c.shape[1]):
            q_c[:, j] = q_c[:, j] - _fmean(q_c[:, j])
        q_c, r_qc = _mgs2_fsum(q_c)
        r_c = r_qc @ r_c
        q_w = np.column_stack([q_0, q_c])
        w_m = np.concatenate(([1.0], c_m))
        w_unorm = np.concatenate(([sqrt_n], c_unorm))
        r_w = np.zeros((k_w, k_w), dtype=float)
        r_w[0, 0] = 1.0
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            r_w[0, 1:] = (c_mean_u / c_unorm) * sqrt_n
        r_w[1:, 1:] = r_c
    else:
        q_c = np.empty((n_obs, 0), dtype=float)
        q_w = q_0[:, None]
        w_m = np.array([1.0], dtype=float)
        w_unorm = np.array([sqrt_n], dtype=float)
        r_w = np.array([[1.0]], dtype=float)

    # FWL projections & excluded-instrument orthonormal basis Q_{z_perp}
    d_perp_u = _proj_centered_fsum(q_c, d_u)
    y_perp_u = _proj_centered_fsum(q_c, y_u)
    z_perp = np.column_stack([_proj_centered_fsum(q_c, z_excl_u[:, j]) for j in range(q)])
    z_perp_u, _ = _normalize_cols(z_perp)
    rk_zp, _, s_zp = _rank(z_perp_u)
    cond_zp = float(s_zp[0] / s_zp[-1]) if s_zp.size and s_zp[-1] > 0 else None

    q_zp, _ = _mgs2_fsum(z_perp_u)
    for j in range(q_zp.shape[1]):
        q_zp[:, j] = _proj_centered_fsum(q_c, q_zp[:, j])
    q_zp, _ = _mgs2_fsum(q_zp)

    theta_u = np.array([_fdot(q_zp[:, j], d_perp_u) for j in range(q)], dtype=float)
    d_hat_perp_u = _proj_centered_fsum(q_c, q_zp @ theta_u)
    d_perp_norm_u = _fnorm(d_hat_perp_u)
    v_hat_u = d_perp_u - d_hat_perp_u

    d_norm_u = _fnorm(d_u)
    c_d_u = np.array([_fdot(q_w[:, j], d_u) for j in range(k_w)], dtype=float)
    d_hat_u = q_w @ c_d_u + d_hat_perp_u
    x_hat = np.column_stack([w_mat, d_hat_u])
    x_hat_u, _ = _normalize_cols(x_hat)
    s_xhat = np.linalg.svd(x_hat_u, compute_uv=False)
    cond_xhat = float(s_xhat[0] / s_xhat[-1]) if s_xhat.size and s_xhat[-1] > 0 else None

    conds = [cond_z, cond_zx, cond_zp, cond_xhat]
    cond_valid = all(c is not None and math.isfinite(c) for c in conds)
    cond_report = max(c for c in conds if c is not None and math.isfinite(c)) if any(c is not None and math.isfinite(c) for c in conds) else None
    d_hat_ok = d_perp_norm_u > eps * max(n_obs, k) * max(d_norm_u, 1e-300)
    if rk_zp < q or not d_hat_ok or not cond_valid or (cond_report is not None and cond_report > policy["maxCondition"]):
        ident_after = rk_zp == q and d_hat_ok
        return {
            "n_obs": n_obs, "k": k, "rk_w": rk_w, "rk_zx": rk_zx,
            "cond_z": cond_report, "thresh_z": thresh_z, "identified": ident_after, "stable": False,
        }

    # First stage Wald & partial R^2 in centered FWL Q_{z_perp} coordinates
    v_hat_norm_u = _fnorm(v_hat_u)
    d_perp_total_norm_u = _fnorm(d_perp_u)
    v_hat_tol_u = eps * max(z_mat.shape) * d_norm_u
    aug_zd = np.column_stack([z_mat, d])
    v_hat_nonzero = d_norm_u > 0.0 and v_hat_norm_u > v_hat_tol_u and _rank(aug_zd)[0] > m
    fs_stat: float | None = None
    fs_p: float | None = None
    fs_dist: str | None = None
    if n_obs > m and v_hat_nonzero:
        if cov_type == "robust":
            a_fs = q_zp * v_hat_u[:, None]
            _, s_a, vt_a = np.linalg.svd(a_fs, full_matrices=False)
            v_hat_max_u = float(np.max(np.abs(v_hat_u))) if v_hat_u.size else 0.0
            tol_a = eps * max(n_obs, q) * max(s_a[0] if s_a.size else 0.0, v_hat_max_u, d_perp_total_norm_u)
            if s_a.size == q and s_a[-1] > tol_a:
                proj_a = vt_a @ theta_u
                scaled_a = proj_a / s_a
                fs_stat_val = float(math.fsum((scaled_a * scaled_a).tolist()))
                fs_p_val = float(stats.chi2.sf(fs_stat_val, q))
                if math.isfinite(fs_stat_val) and math.isfinite(fs_p_val):
                    fs_stat, fs_p, fs_dist = fs_stat_val, fs_p_val, f"chi2({q})"
        else:
            theta_norm_u = _fnorm(theta_u)
            if v_hat_norm_u > 0.0:
                ratio_tv = theta_norm_u / v_hat_norm_u
                fs_stat_val = (ratio_tv * ratio_tv) * (float(n_obs) / float(q))
                fs_p_val = float(stats.f.sf(fs_stat_val, q, n_obs - m))
                if math.isfinite(fs_stat_val) and math.isfinite(fs_p_val):
                    fs_stat, fs_p, fs_dist = fs_stat_val, fs_p_val, f"F({q},{n_obs - m})"
    if d_perp_total_norm_u > 0.0:
        ratio_dp = d_perp_norm_u / d_perp_total_norm_u
        partial_r2_val = min(1.0, ratio_dp * ratio_dp)
        partial_r2: float | None = partial_r2_val if math.isfinite(partial_r2_val) else None
    else:
        partial_r2 = None

    # 2SLS second stage via Block QR & FWL residual identity (u = y_perp - d_perp * beta_d)
    q_d = d_hat_perp_u / d_perp_norm_u
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        beta_d_u = _fdot(q_d, y_perp_u) / d_perp_norm_u
        beta_d = _scale_ratio_ldexp(float(beta_d_u), e_y - e_d, 1.0, 1.0)
        c_y_u = np.array([_fdot(q_w[:, j], y_u) for j in range(k_w)], dtype=float)
        rhs_w_u = c_y_u - c_d_u * beta_d_u
    if not math.isfinite(beta_d_u) or not np.isfinite(rhs_w_u).all() or not np.isfinite(r_w).all():
        beta_w = np.full(k_w, np.nan, dtype=float)
    else:
        try:
            beta_wu_u = la.solve_triangular(r_w, rhs_w_u, lower=False)
        except la.LinAlgError:
            beta_wu_u = np.linalg.lstsq(r_w, rhs_w_u, rcond=None)[0]
        beta_w = np.array(
            [_scale_ratio_ldexp(float(beta_wu_u[j]), e_y, float(w_m[j]), float(w_unorm[j])) for j in range(k_w)],
            dtype=float,
        )
    beta = np.concatenate((beta_w, [beta_d]))

    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        u_u = y_perp_u - d_perp_u * beta_d_u
    u_finite = bool(np.isfinite(u_u).all())
    y_norm_u = _fnorm(y_u)
    u_tol_u = eps * max(n_obs, k) * y_norm_u
    aug_xy = np.column_stack([x_mat, y])
    u_zero = u_finite and (y_norm_u == 0.0 or _fnorm(u_u) <= u_tol_u or _rank(aug_xy)[0] <= k)
    if not u_finite:
        cov: np.ndarray | None = None
        cov_ok = False
        se = np.full(k, np.nan, dtype=float)
        z_stat = np.full(k, np.nan, dtype=float)
        p_val = np.full(k, np.nan, dtype=float)
    elif n_obs <= k or u_zero:
        cov = np.zeros((k, k), dtype=float)
        cov_ok = True
        se = np.zeros(k, dtype=float)
        z_stat = np.full(k, np.nan, dtype=float)
        p_val = np.full(k, np.nan, dtype=float)
    else:
        row_scale_vec = np.array(
            [*[_scale_ratio_ldexp(1.0, e_y, float(w_m[i]), float(w_unorm[i])) for i in range(k_w)], _scale_ratio_ldexp(1.0, e_y - e_d, 1.0, 1.0)],
            dtype=float,
        )
        if cov_type == "robust":
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                a_d_u = q_d * (u_u / d_perp_norm_u)
                qwu_u = (q_w * u_u[:, None]).T
                rhs_aw_u = qwu_u - np.outer(c_d_u, a_d_u)
            if not np.isfinite(rhs_aw_u).all() or not np.isfinite(r_w).all():
                cov = None
                se = np.full(k, np.nan, dtype=float)
            else:
                try:
                    a_w_u = la.solve_triangular(r_w, rhs_aw_u, lower=False)
                except la.LinAlgError:
                    a_w_u = np.linalg.lstsq(r_w, rhs_aw_u, rcond=None)[0]
                a_mat_u = np.vstack((a_w_u, a_d_u[None, :]))
                with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                    a_scaled = a_mat_u * row_scale_vec[:, None]
                cov_arr = np.empty((k, k), dtype=float)
                for i in range(k):
                    for j in range(i, k):
                        val_ij = _fdot(a_scaled[i], a_scaled[j])
                        cov_arr[i, j] = val_ij
                        cov_arr[j, i] = val_ij
                cov = cov_arr
                se = np.array([_fnorm(a_scaled[i]) for i in range(k)], dtype=float)
        else:
            r_block = np.zeros((k, k), dtype=float)
            r_block[:k_w, :k_w] = r_w
            r_block[:k_w, k_w] = c_d_u
            r_block[k_w, k_w] = d_perp_norm_u
            u_sigma_u = _fnorm(u_u) / math.sqrt(float(n_obs))
            if not math.isfinite(u_sigma_u) or not np.isfinite(r_block).all():
                cov = None
                se = np.full(k, np.nan, dtype=float)
            else:
                try:
                    r_inv_scaled_u = la.solve_triangular(r_block, u_sigma_u * np.eye(k), lower=False)
                except la.LinAlgError:
                    r_scale = float(np.max(np.abs(r_block))) if r_block.size else 0.0
                    if r_scale > 0.0:
                        r_inv_scaled_u = np.linalg.pinv(r_block / r_scale) * (u_sigma_u / r_scale)
                    else:
                        r_inv_scaled_u = np.zeros((k, k), dtype=float)
                with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                    a_unadj = r_inv_scaled_u * row_scale_vec[:, None]
                cov_arr = np.empty((k, k), dtype=float)
                for i in range(k):
                    for j in range(i, k):
                        val_ij = _fdot(a_unadj[i], a_unadj[j])
                        cov_arr[i, j] = val_ij
                        cov_arr[j, i] = val_ij
                cov = cov_arr
                se = np.array([_fnorm(a_unadj[i]) for i in range(k)], dtype=float)
        cov_ok = cov is not None and bool(np.isfinite(cov).all())
        if not cov_ok:
            cov = None
        with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
            se_valid = np.isfinite(se) & (se > 0)
            z_stat = beta / np.where(se_valid, se, np.nan)
            p_val = 2.0 * stats.norm.sf(np.abs(z_stat))
    crit = float(stats.norm.ppf(0.975))
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        ci_low = beta - crit * se
        ci_high = beta + crit * se

    # Endogeneity (DWH) & over-identification (Sargan) via FWL
    struct_x = np.column_stack([w_mat, d_u, v_hat_u])
    struct_k = struct_x.shape[1]
    dwh_resid_tol_u = eps * max(n_obs, struct_k) * y_norm_u
    wooldridge_stat: float | None = None
    wooldridge_p: float | None = None
    durbin_stat: float | None = None
    durbin_p: float | None = None
    if (
        n_obs > max(m, struct_k)
        and not u_zero
        and v_hat_nonzero
        and _rank(struct_x)[0] == struct_k
        and _rank(np.column_stack([struct_x, y_u]))[0] > struct_k
    ):
        v_orth_u = _proj_centered_fsum(q_c, v_hat_u)
        v_orth_u = v_orth_u - _fdot(q_d, v_orth_u) * q_d
        v_orth_u = _proj_centered_fsum(q_c, v_orth_u)
        v_orth_norm_u = _fnorm(v_orth_u)
        if v_orth_norm_u > eps * max(n_obs, struct_k) * max(v_hat_norm_u, 1e-300):
            q_v = v_orth_u / v_orth_norm_u
            e_res_u = y_perp_u - _fdot(q_d, y_perp_u) * q_d - _fdot(q_v, y_perp_u) * q_v
            if _fnorm(e_res_u) > dwh_resid_tol_u:
                s_delta_u = q_v / v_orth_norm_u - q_d / d_perp_norm_u
                s_delta_norm_u = _fnorm(s_delta_u)
                e_norm_u = _fnorm(e_res_u)
                denom_dwh = float(n_obs - struct_k)
                if denom_dwh > 0.0 and s_delta_norm_u > 0.0 and e_norm_u > 0.0:
                    q_s = s_delta_u / s_delta_norm_u
                    u_e = e_res_u / e_norm_u
                    ratio_dwh = _fdot(q_s, y_perp_u) / e_norm_u
                    durbin_val = denom_dwh * (ratio_dwh * ratio_dwh)
                    durbin_p_val = 2.0 * float(stats.t.sf(math.sqrt(max(0.0, durbin_val)), int(denom_dwh)))
                    if math.isfinite(durbin_val) and math.isfinite(durbin_p_val):
                        durbin_stat, durbin_p = durbin_val, durbin_p_val
                    if cov_type == "robust":
                        es_u = u_e * q_s
                        hc0_var_u = math.fsum((es_u * es_u).tolist())
                        if hc0_var_u > 0.0:
                            w_stat = (ratio_dwh * ratio_dwh) / hc0_var_u
                            w_p = float(stats.chi2.sf(w_stat, 1))
                            if math.isfinite(w_stat) and math.isfinite(w_p):
                                wooldridge_stat, wooldridge_p = w_stat, w_p
                    else:
                        w_stat = durbin_val * (float(n_obs) / denom_dwh)
                        w_p = float(stats.chi2.sf(w_stat, 1))
                        if math.isfinite(w_stat) and math.isfinite(w_p):
                            wooldridge_stat, wooldridge_p = w_stat, w_p

    overid_df = q - 1
    if overid_df > 0 and not u_zero and u_finite:
        u_norm_u = _fnorm(u_u)
        if math.isfinite(u_norm_u) and u_norm_u > 0.0:
            u_unit = u_u / u_norm_u
            q_zp_u = np.array([_fdot(q_zp[:, j], u_unit) for j in range(q)], dtype=float)
            sargan_val = float(n_obs) * math.fsum((q_zp_u * q_zp_u).tolist())
            sargan_p_val = float(stats.chi2.sf(sargan_val, overid_df))
            if math.isfinite(sargan_val) and math.isfinite(sargan_p_val):
                sargan_stat: float | None = sargan_val
                sargan_p: float | None = sargan_p_val
            else:
                sargan_stat, sargan_p = None, None
        else:
            sargan_stat, sargan_p = None, None
    else:
        sargan_stat, sargan_p = None, None
        sargan_stat, sargan_p = None, None

    return {
        "n_obs": n_obs, "q": q, "k": k, "m": m, "struct_k": struct_k,
        "rk_w": rk_w, "rk_zx": rk_zx,
        "cond_z": cond_report, "thresh_z": thresh_z, "identified": identified, "stable": True,
        "fs_stat": fs_stat, "fs_p": fs_p, "fs_dist": fs_dist, "partial_r2": partial_r2,
        "beta": beta, "cov": cov, "cov_ok": cov_ok, "se": se, "z_stat": z_stat, "p_val": p_val,
        "ci_low": ci_low, "ci_high": ci_high,
        "wooldridge_stat": wooldridge_stat, "wooldridge_p": wooldridge_p,
        "durbin_stat": durbin_stat, "durbin_p": durbin_p,
        "overid_df": overid_df, "sargan_stat": sargan_stat, "sargan_p": sargan_p,
    }


def verify_iv_2sls(
    frame: pd.DataFrame,
    spec: dict[str, Any],
    observed: dict[str, Any],
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
    is_test: bool = False,
) -> dict[str, Any]:
    checks = _request(verification_id, checks)
    if not isinstance(spec, dict):
        _invalid("spec")
    policy, policy_sha = oracle_policy_for_method("iv_test" if is_test else "iv_2sls")
    report = _report(verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, policy=policy, policy_sha=policy_sha)
    dep = spec.get("dependentVar")
    treat = spec.get("treatmentVar")
    if not all(type(v) is str and bool(v.strip()) for v in (dep, treat)):
        _invalid("spec.iv")
    covs = _str_list(spec, "covariates", "spec.iv.covariates")
    instrs = _str_list(spec, "instrumentVars", "spec.iv.instrumentVars", required=True, min_len=1)
    is_v2 = isinstance(observed, dict) and observed.get("schema_version") == 2
    if "covariance" in spec:
        cov_type = spec["covariance"]
    elif "covariance" in observed:
        cov_type = observed["covariance"]
    elif is_v2:
        raw_vcov = str((observed.get("vcov") or {}).get("type") or "robust").strip().lower()
        if raw_vcov in ("unadjusted", "iid", "nonrobust"):
            cov_type = "unadjusted"
        elif raw_vcov in ("robust", "hc0", "hc1", "hc2", "hc3", "hetero"):
            cov_type = "robust"
        else:
            cov_type = "robust"
    else:
        cov_type = "robust"
    if type(cov_type) is not str or cov_type not in ("robust", "unadjusted"):
        _invalid("spec.iv.covariance")

    obs_rows = observed.get("nobs") if is_v2 else observed.get("rowsUsed")
    role_cols = list(dict.fromkeys([dep, treat, *covs, *instrs]))
    if len(frame) != obs_rows and type(obs_rows) is int and obs_rows > 0:
        fit_frame = frame.dropna(subset=role_cols).reset_index(drop=True)
    else:
        fit_frame = frame

    base = _fit_iv_2sls(fit_frame, dep, treat, covs, instrs, cov_type, policy)
    report["items"].append(_item("physical_count", "identity", base["n_obs"], obs_rows, policy))
    report["diagnostics"].append(_diagnostic(
        run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="iv_rank",
        statistic=float(base["rk_zx"]), df=float(base["k"]), p=None, applicable=True,
        status="matched" if base["stable"] else "different" if not base["identified"] else "unknown",
        reason=None if base["stable"] else "rank_deficient" if not base["identified"] else "ill_conditioned",
        numeric_terms=base["k"] - 1, rank_d=base["rk_w"], rank_dx=base["rk_zx"],
        condition=base["cond_z"], threshold=base["thresh_z"],
    ))
    if not base["stable"]:
        _unmapped_checks(report, checks, policy, "rank_deficient" if not base["identified"] else "ill_conditioned")
        return _finish(report)

    q = base["q"]
    fs_stat = base["fs_stat"]
    fs_p = base["fs_p"]
    fs_dist = base["fs_dist"]
    partial_r2 = base["partial_r2"]
    beta = base["beta"]
    se = base["se"]
    z_stat = base["z_stat"]
    p_val = base["p_val"]
    ci_low = base["ci_low"]
    ci_high = base["ci_high"]
    wooldridge_stat = base["wooldridge_stat"]
    wooldridge_p = base["wooldridge_p"]
    durbin_stat = base["durbin_stat"]
    durbin_p = base["durbin_p"]
    overid_df = base["overid_df"]
    sargan_stat = base["sargan_stat"]
    sargan_p = base["sargan_p"]

    fs_ok = fs_stat is not None and fs_p is not None
    fs_reason = None if fs_ok else ("insufficient_residual_df" if base["n_obs"] <= base["m"] else "statistic_unavailable")
    report["diagnostics"].append(_diagnostic(
        run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="weak_instrument",
        statistic=fs_stat, df=float(q), p=fs_p, applicable=True,
        status="matched" if fs_ok else "unknown", reason=fs_reason, numeric_terms=q,
    ))

    if is_test:
        weak = _dict(observed.get("weakInstrument"), "observed.weakInstrument")
        endo = _dict(observed.get("endogeneity"), "observed.endogeneity")
        overid = _dict(observed.get("overIdentification"), "observed.overIdentification")
        report["items"].append(_item("first_stage_stat", "inference", fs_stat, weak.get("firstStageStatistic"), policy, reason=fs_reason))
        report["items"].append(_item("first_stage_p", "inference", fs_p, weak.get("firstStagePValue"), policy, reason=fs_reason))
        report["items"].append(_item("first_stage_partial_r2", "inference", partial_r2, weak.get("partialRSquared"), policy))
        report["items"].append(_item("first_stage_dist", "identity", fs_dist, weak.get("firstStageStatisticDistribution"), policy, reason=fs_reason))
        wr_obs = _dict(endo.get("wooldridgeRegression"), "observed.endogeneity.wooldridgeRegression").get("stat")
        wr_ok = wooldridge_stat is not None and wooldridge_p is not None
        wr_reason = None if wr_ok else ("insufficient_residual_df" if base["n_obs"] <= max(base["m"], base["struct_k"]) else "statistic_unavailable")
        report["items"].append(_item("endogeneity_wooldridge_stat", "inference", wooldridge_stat, wr_obs, policy, reason=wr_reason))
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="endogeneity_wooldridge",
            statistic=wooldridge_stat, df=1.0, p=wooldridge_p, applicable=True,
            status="matched" if wr_ok else "unknown", reason=wr_reason, numeric_terms=1,
        ))
        if overid_df > 0:
            sargan_obs = _dict(overid.get("sargan"), "observed.overIdentification.sargan").get("stat")
            sargan_ok = sargan_stat is not None and sargan_p is not None
            sargan_reason = None if sargan_ok else "statistic_unavailable"
            report["items"].append(_item("overid_sargan_stat", "inference", sargan_stat, sargan_obs, policy, reason=sargan_reason))
            report["diagnostics"].append(_diagnostic(
                run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="overid_sargan",
                statistic=sargan_stat, df=float(overid_df), p=sargan_p, applicable=True,
                status="matched" if sargan_ok else "unknown", reason=sargan_reason, numeric_terms=overid_df,
            ))
        else:
            report["items"].append(_item("overid_sargan_stat", "inference", None, None, policy, status="not_applicable", reason="just_identified"))
            report["diagnostics"].append(_diagnostic(
                run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="overid_sargan",
                statistic=None, df=0.0, p=None, applicable=False, status="not_applicable", reason="just_identified", numeric_terms=0,
            ))
    else:
        terms = ["const", *covs, treat]
        obs_map = _observed_coef_map(observed)
        for idx, term in enumerate(terms):
            obs_entry = obs_map.get(term)
            if obs_entry is None and term == "const":
                obs_entry = obs_map.get("Intercept")
            entry = obs_entry if isinstance(obs_entry, dict) else {}
            miss_reason = "observed_coefficient_missing" if obs_entry is None else None
            stat_reason = miss_reason or ("insufficient_residual_df" if base["n_obs"] <= base["k"] else "statistic_unavailable")
            report["items"].append(_item(f"coefficient:{term}", "coefficient", float(beta[idx]), entry.get("estimate"), policy, reason=miss_reason))
            report["items"].append(_item(f"std_error:{term}", "inference", float(se[idx]), entry.get("stdError"), policy, reason=miss_reason))
            report["items"].append(_item(f"t:{term}", "inference", float(z_stat[idx]), entry.get("statistic"), policy, reason=stat_reason if not math.isfinite(float(z_stat[idx])) else miss_reason))
            report["items"].append(_item(f"p:{term}", "inference", float(p_val[idx]), entry.get("pValue"), policy, reason=stat_reason if not math.isfinite(float(p_val[idx])) else miss_reason))
            report["items"].append(_item(f"ci_low:{term}", "inference", float(ci_low[idx]), entry.get("confLow"), policy, reason=miss_reason))
            report["items"].append(_item(f"ci_high:{term}", "inference", float(ci_high[idx]), entry.get("confHigh"), policy, reason=miss_reason))
        if is_v2 and "firstStageStatistic" not in observed:
            report["items"].append(_item("first_stage_stat", "inference", fs_stat, None, policy, status="not_applicable", comparable=False, reason="observed_first_stage_not_in_main_result"))
            report["items"].append(_item("first_stage_p", "inference", fs_p, None, policy, status="not_applicable", comparable=False, reason="observed_first_stage_not_in_main_result"))
            report["items"].append(_item("first_stage_partial_r2", "inference", partial_r2, None, policy, status="not_applicable", comparable=False, reason="observed_first_stage_not_in_main_result"))
            report["items"].append(_item("first_stage_dist", "identity", fs_dist, None, policy, status="not_applicable", comparable=False, reason="observed_first_stage_not_in_main_result"))
        else:
            report["items"].append(_item("first_stage_stat", "inference", fs_stat, observed.get("firstStageStatistic"), policy, reason=fs_reason))
            report["items"].append(_item("first_stage_p", "inference", fs_p, observed.get("firstStagePValue"), policy, reason=fs_reason))
            report["items"].append(_item("first_stage_partial_r2", "inference", partial_r2, observed.get("firstStagePartialRSquared"), policy))
            report["items"].append(_item("first_stage_dist", "identity", fs_dist, observed.get("firstStageStatisticDistribution"), policy, reason=fs_reason))
        durbin_ok = durbin_stat is not None and durbin_p is not None
        durbin_reason = None if durbin_ok else ("insufficient_residual_df" if base["n_obs"] <= max(base["m"], base["struct_k"]) else "statistic_unavailable")
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="endogeneity_durbin",
            statistic=durbin_stat, df=1.0, p=durbin_p, applicable=True,
            status="matched" if durbin_ok else "unknown", reason=durbin_reason, numeric_terms=1,
        ))

    def _eval_invariant(check: str) -> dict[str, Any]:
        factor = None
        if check == "row_permutation":
            private = _reverse_rows(fit_frame)
        elif check == "irrelevant_column":
            private = _add_irrelevant_column(fit_frame)
        elif check == "ols_scale":
            private = _scale_column(fit_frame, treat, _UNIT_SCALE)
            if private is None:
                return _item(check, "invariant", None, None, policy, status="not_applicable", reason="scale_not_finite_or_degenerate")
            factor = np.ones(len(beta), dtype=float)
            factor[-1] /= _UNIT_SCALE
        else:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="no_disjoint_group_labels")

        var = _fit_iv_2sls(private, dep, treat, covs, instrs, cov_type, policy)
        if not var["stable"]:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            expected_beta = beta if factor is None else beta * factor
            expected_se = None if se is None else (se if factor is None else se * np.abs(factor))
        if not np.isfinite(expected_beta).all() or not np.isfinite(var["beta"]).all():
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        if (se is None) != (var["se"] is None):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        if (
            (base["cov"] is None or var["cov"] is None)
            and expected_se is not None
            and var["se"] is not None
            and (not np.isfinite(expected_se).all() or not np.isfinite(var["se"]).all())
        ):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        cov_match = True
        if base["cov"] is not None and var["cov"] is not None:
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                expected_cov = base["cov"] if factor is None else base["cov"] * np.outer(factor, factor)
            if np.isfinite(expected_cov).all():
                cov_match = _close(expected_cov, var["cov"], policy)
            elif expected_se is not None and var["se"] is not None:
                cov_match = _close(expected_se, var["se"], policy)
            else:
                return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        se_match = True
        if (base["cov"] is None or var["cov"] is None) and expected_se is not None and var["se"] is not None:
            se_match = _close(expected_se, var["se"], policy)
        if not (_close(expected_beta, var["beta"], policy) and cov_match and se_match):
            return _item(check, "invariant", True, False, policy, reason="reference_implementation_only")
        z_fin = np.isfinite(z_stat)
        var_z_fin = np.isfinite(var["z_stat"])
        p_fin = np.isfinite(p_val)
        var_p_fin = np.isfinite(var["p_val"])
        if check == "ols_scale" and (
            (not z_fin.any() and not var_z_fin.any())
            or (not p_fin.any() and not var_p_fin.any())
        ):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        ok = (
            bool((z_fin == var_z_fin).all())
            and (not z_fin.any() or _close(z_stat[z_fin], var["z_stat"][z_fin], policy))
            and bool((p_fin == var_p_fin).all())
            and (not p_fin.any() or _close(p_val[p_fin], var["p_val"][p_fin], policy))
            and ((fs_stat is None) == (var["fs_stat"] is None))
            and (fs_stat is None or _close(fs_stat, var["fs_stat"], policy))
            and ((partial_r2 is None) == (var["partial_r2"] is None))
            and (partial_r2 is None or _close(partial_r2, var["partial_r2"], policy))
            and ((wooldridge_stat is None) == (var["wooldridge_stat"] is None))
            and (wooldridge_stat is None or _close(wooldridge_stat, var["wooldridge_stat"], policy))
            and ((durbin_stat is None) == (var["durbin_stat"] is None))
            and (durbin_stat is None or _close(durbin_stat, var["durbin_stat"], policy))
            and (overid_df <= 0 or (((sargan_stat is None) == (var["sargan_stat"] is None)) and (sargan_stat is None or _close(sargan_stat, var["sargan_stat"], policy))))
        )
        return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

    _run_invariant_loop(report, checks, policy, _eval_invariant)
    return _finish(report)


def _pilot_ik_bandwidth(x: np.ndarray, y: np.ndarray, cutoff: float) -> float | None:
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        xc = x - cutoff
    if not np.isfinite(xc).all():
        return None
    left = xc < 0
    right = xc >= 0
    if int(left.sum()) < 10 or int(right.sum()) < 10:
        return None
    n = len(xc)
    _, sd_x = _col_std_scaled(xc, ddof=1)
    if not math.isfinite(sd_x) or sd_x <= 0:
        return None
    h1 = 1.84 * sd_x * (n ** (-1.0 / 5.0))
    if not math.isfinite(h1) or h1 <= 0:
        return None
    in_l = (xc >= -h1) & (xc < 0)
    in_r = (xc >= 0) & (xc <= h1)
    if int(in_l.sum()) < 3 or int(in_r.sum()) < 3:
        return None
    f_c_u = (int(in_l.sum()) + int(in_r.sum())) / (2.0 * n)
    _, sd_yl = _col_std_scaled(y[in_l], ddof=1)
    _, sd_yr = _col_std_scaled(y[in_r], ddof=1)
    y_scale = max(sd_yl, sd_yr)
    if not math.isfinite(y_scale) or y_scale <= 0.0 or f_c_u <= 0.0:
        return None
    sd_yl_u = sd_yl / y_scale
    sd_yr_u = sd_yr / y_scale
    # Global cubic polynomial on each side in normalized coordinates for second derivative estimate
    def deriv2(mask: np.ndarray) -> float | None:
        ys_raw = y[mask]
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            xs = xc[mask] / h1
            ys_scaled = ys_raw / y_scale
            ys = ys_scaled - _fmean(ys_scaled)
            poly = np.column_stack([np.ones_like(xs), xs, xs**2, xs**3])
        if not np.isfinite(xs).all() or not np.isfinite(ys).all() or not np.isfinite(poly).all():
            return None
        if _rank(poly)[0] < 4:
            return None
        coef = np.linalg.lstsq(poly, ys, rcond=None)[0]
        return float(2.0 * coef[2])
    m2_l = deriv2(left)
    m2_r = deriv2(right)
    if m2_l is None or m2_r is None:
        return None
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        diff_m2 = np.float64(m2_r) - np.float64(m2_l)
        denom_u = float(diff_m2 * diff_m2)
    if not math.isfinite(denom_u) or denom_u <= 1e-12:
        return None
    ck = 3.4375  # triangular kernel MSE constant
    with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
        ratio_u = np.float64((sd_yl_u * sd_yl_u + sd_yr_u * sd_yr_u) / f_c_u) / np.float64(denom_u)
        h_ik = float(np.float64(ck) * np.float64(h1) * np.power(ratio_u, np.float64(1.0 / 5.0)) * np.float64(n ** (-1.0 / 5.0)))
    return h_ik if math.isfinite(h_ik) and h_ik > 0 else None


def _rdd_local_linear(
    xc_arr: np.ndarray,
    y_arr: np.ndarray,
    cov_arr: np.ndarray,
    h_val: float,
    max_condition: float,
) -> tuple[float | None, float | None, int, int, str | None]:
    import statsmodels.api as sm

    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        w_all = np.maximum(1.0 - np.abs(xc_arr) / h_val, 0.0)
    mask = np.isfinite(w_all) & (w_all > 0.0)
    xs = xc_arr[mask]
    ys = y_arr[mask]
    w = w_all[mask]
    n_l = int((xs < 0).sum())
    n_r = int((xs >= 0).sum())
    if n_l < 5 or n_r < 5:
        return None, None, n_l, n_r, None
    d_ind = (xs >= 0).astype(float)
    cols = [np.ones_like(xs), xs, d_ind, d_ind * xs]
    if cov_arr.shape[1]:
        cols.extend(cov_arr[mask, j] for j in range(cov_arr.shape[1]))
    x_w = np.column_stack(cols)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        x_weighted = x_w * np.sqrt(w)[:, None]
    rk, _, singular = _rank(x_weighted)
    if rk < x_w.shape[1]:
        return None, None, n_l, n_r, "rank_deficient"
    cond = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
    if cond is None or not math.isfinite(cond) or cond > max_condition:
        return None, None, n_l, n_r, "ill_conditioned"
    _, w_m, w_unorm = _normalize_cols_factored(x_weighted)
    with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
        x_w_u = (x_w / w_m) / w_unorm
    ys_u, e_y = _dyadic_scale_vec(ys)
    if not np.isfinite(x_w_u).all() or not np.isfinite(ys_u).all():
        return None, None, n_l, n_r, "statistic_unavailable"
    coef_scale = _scale_ratio_ldexp(1.0, e_y, float(w_m[2]), float(w_unorm[2]))
    if len(xs) <= x_w.shape[1]:
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            sqrt_w = np.sqrt(w)
            beta = np.linalg.lstsq(x_w_u * sqrt_w[:, None], ys_u * sqrt_w, rcond=None)[0]
            est = float(beta[2]) * coef_scale
        se = 0.0
    else:
        fit = sm.WLS(ys_u, x_w_u, weights=w).fit()
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            est = float(fit.params[2]) * coef_scale
            se = float(fit.bse[2]) * coef_scale
    if not math.isfinite(est) or not math.isfinite(se):
        return None, None, n_l, n_r, "statistic_unavailable"
    return est, se, n_l, n_r, None


def verify_rdd_sharp(
    frame: pd.DataFrame,
    spec: dict[str, Any],
    observed: dict[str, Any],
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
) -> dict[str, Any]:
    checks = _request(verification_id, checks)
    if not isinstance(spec, dict):
        _invalid("spec")
    policy, policy_sha = oracle_policy_for_method("rdd_sharp")
    report = _report(verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, policy=policy, policy_sha=policy_sha)
    dep = spec.get("dependentVar")
    run_var = spec.get("runningVar")
    if not all(type(v) is str and bool(v.strip()) for v in (dep, run_var)) or "cutoff" not in spec:
        _invalid("spec.rdd_sharp")
    covs = _str_list(spec, "covariates", "spec.rdd_sharp.covariates")
    cutoff = _finite_number(spec["cutoff"], "spec.rdd_sharp.cutoff")
    mat = _numeric_array(frame, [dep, run_var, *covs])
    y, x = mat[:, 0], mat[:, 1]
    cov_arr = mat[:, 2:]
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        xc = x - cutoff
    report["items"].append(_item("physical_count", "identity", len(frame), observed.get("rowsUsed"), policy))
    if int((xc < 0).sum()) == 0 or int((xc >= 0).sum()) == 0:
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_density_continuity",
            statistic=None, df=None, p=None, applicable=False, status="not_applicable",
            reason="rdd_missing_side_support", numeric_terms=1 + len(covs),
        ))
        _unmapped_checks(report, checks, policy, "rdd_missing_side_support")
        return _finish(report)

    bw = _dict(observed.get("bandwidth"), "observed.bandwidth")
    h_obs = bw.get("h")
    if not _finite(h_obs) or float(h_obs) <= 0:
        _invalid("observed.bandwidth.h")
    h_obs = float(h_obs)

    tau_conv, se_conv, n_l, n_r, conv_reason = _rdd_local_linear(xc, y, cov_arr, h_obs, policy["maxCondition"])
    n_eff_obs = _dict(observed.get("nEffective"), "observed.nEffective")
    report["items"].append(_item("nEffective_left", "identity", n_l, n_eff_obs.get("left"), policy))
    report["items"].append(_item("nEffective_right", "identity", n_r, n_eff_obs.get("right"), policy))
    conv_obs = _dict(observed.get("conventional"), "observed.conventional").get("estimate")
    comparable_conv = len(covs) == 0
    report["items"].append(_item(
        "coefficient:conventional", "coefficient", tau_conv, conv_obs, policy,
        comparable=comparable_conv,
        reason=conv_reason if comparable_conv else "rdrobust_covariate_residualization_not_equivalent",
    ))
    robust_obs = _dict(observed.get("robust"), "observed.robust").get("stdError")
    report["items"].append(_item(
        "std_error:robust", "inference", None, robust_obs, policy,
        status="not_comparable", reason="rdrobust_nnmatch_variance_convention",
    ))

    # Diagnostics: pilot IK bandwidth plausibility, bandwidth sensitivity, density continuity
    h_ik = _pilot_ik_bandwidth(x, y, cutoff)
    if h_ik is not None:
        ratio = h_obs / h_ik
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_ik_bandwidth",
            statistic=ratio, df=None, p=None, applicable=True,
            status="matched" if 0.25 <= ratio <= 4.0 else "different",
            reason=None if 0.25 <= ratio <= 4.0 else "bandwidth_far_from_ik_pilot", numeric_terms=1,
        ))
    else:
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_ik_bandwidth",
            statistic=None, df=None, p=None, applicable=False, status="not_applicable",
            reason="ik_pilot_unavailable", numeric_terms=1,
        ))

    est_half, _, _, _, reason_half = _rdd_local_linear(xc, y, cov_arr, 0.5 * h_obs, policy["maxCondition"])
    est_one5, _, _, _, reason_one5 = _rdd_local_linear(xc, y, cov_arr, 1.5 * h_obs, policy["maxCondition"])
    sens_vals = [v for v in (est_half, tau_conv, est_one5) if v is not None]
    if tau_conv is not None and len(sens_vals) == 3:
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            spread = max(abs(est_half - tau_conv), abs(est_one5 - tau_conv))
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_bandwidth_sensitivity",
            statistic=spread, df=None, p=None, applicable=True, status="matched", reason=None, numeric_terms=3,
        ))
    else:
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_bandwidth_sensitivity",
            statistic=None, df=None, p=None, applicable=False, status="not_applicable",
            reason=conv_reason or reason_half or reason_one5 or "insufficient_local_observations", numeric_terms=1,
        ))

    _, sd_xc = _col_std_scaled(xc, ddof=1)
    win = min(h_obs, sd_xc / 2.0) if math.isfinite(sd_xc) and sd_xc > 0 else h_obs
    n_win_l = int(((xc >= -win) & (xc < 0)).sum())
    n_win_r = int(((xc >= 0) & (xc <= win)).sum())
    n_win = n_win_l + n_win_r
    if n_win >= 10:
        z_dens = (n_win_r - 0.5 * n_win) / math.sqrt(0.25 * n_win)
        p_dens = float(2.0 * stats.norm.sf(abs(z_dens)))
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_density_continuity",
            statistic=z_dens, df=None, p=p_dens, applicable=True,
            status="matched" if p_dens >= 0.01 else "different",
            reason=None if p_dens >= 0.01 else "running_var_density_discontinuity", numeric_terms=1,
        ))
    else:
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="rdd_density_continuity",
            statistic=None, df=None, p=None, applicable=False, status="not_applicable",
            reason="insufficient_local_observations", numeric_terms=1,
        ))

    def _eval_invariant(check: str) -> dict[str, Any]:
        if check != "row_permutation":
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="invariant_not_applicable_for_rdd")
        if tau_conv is None or se_conv is None or not _finite(tau_conv) or not _finite(se_conv):
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        private = _reverse_rows(frame)
        p_mat = _numeric_array(private, [dep, run_var, *covs])
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            p_xc = p_mat[:, 1] - cutoff
        p_tau, p_se, p_nl, p_nr, _ = _rdd_local_linear(p_xc, p_mat[:, 0], p_mat[:, 2:], h_obs, policy["maxCondition"])
        if p_tau is None or p_se is None:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        ok = (
            p_nl == n_l
            and p_nr == n_r
            and _close(tau_conv, p_tau, policy)
            and _close(se_conv, p_se, policy)
        )
        return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

    _run_invariant_loop(report, checks, policy, _eval_invariant)
    return _finish(report)


def _col_std_unit(col: np.ndarray, *, ddof: int = 0) -> tuple[float, float, float]:
    if col.size <= ddof:
        return 0.0, 0.0, 1.0
    m_col = float(np.max(np.abs(col)))
    if m_col == 0.0:
        return 0.0, 0.0, 1.0
    if not math.isfinite(m_col):
        mean = _fmean(col)
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            return mean, float(np.std(col, ddof=ddof)), 1.0
    col_u = col / m_col
    mean_u = _fmean(col_u)
    centered_u = col_u - mean_u
    m_c_u = float(np.max(np.abs(centered_u)))
    if m_c_u == 0.0:
        return mean_u, 0.0, m_col
    u = centered_u / m_c_u
    std_u = m_c_u * math.sqrt(max(0.0, math.fsum((u * u).tolist())) / float(col.size - ddof))
    return mean_u, std_u, m_col


def _col_std_scaled(col: np.ndarray, *, ddof: int = 0) -> tuple[float, float]:
    if col.size <= ddof:
        return 0.0, 0.0
    mean_u, std_u, m_col = _col_std_unit(col, ddof=ddof)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        return float(mean_u * m_col), float(std_u * m_col)


def _fit_psm_matching(
    frame: pd.DataFrame,
    dep: str,
    treat: str,
    covs: list[str],
    unit_var: Any,
    policy: dict[str, Any],
) -> dict[str, Any]:
    if unit_var is not None:
        if unit_var not in frame.columns or frame[unit_var].duplicated().any():
            _invalid("sample.analysisUnitVar")
    mat = _numeric_array(frame, [dep, treat, *covs])
    y, t = mat[:, 0], mat[:, 1]
    x_raw = mat[:, 2:]
    if not set(np.unique(t).tolist()) == {0.0, 1.0}:
        _invalid("sample.treatment_binary")
    x_std = np.empty_like(x_raw, dtype=float)
    for j in range(x_raw.shape[1]):
        mean_u, std_u, m_col = _col_std_unit(x_raw[:, j], ddof=0)
        if not (math.isfinite(mean_u) and math.isfinite(std_u) and math.isfinite(m_col)) or std_u <= 0.0:
            _invalid("sample.constant_covariate")
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            x_std[:, j] = ((x_raw[:, j] / m_col) - mean_u) / std_u
    if not np.isfinite(x_std).all():
        _invalid("sample.constant_covariate")
    design = np.column_stack([np.ones(len(frame)), x_std])
    rk, _, _ = _rank(design)
    if rk < design.shape[1]:
        return {"status": "rank_deficient", "rk": rk}

    def objective(beta: np.ndarray) -> float:
        eta = design @ beta
        return float(np.logaddexp(0.0, eta).sum() - t @ eta)

    def gradient(beta: np.ndarray) -> np.ndarray:
        return design.T @ (special.expit(design @ beta) - t)

    fit = optimize.minimize(
        objective, np.zeros(design.shape[1]), jac=gradient, method="L-BFGS-B",
        options={"ftol": 1e-15, "gtol": 1e-12, "maxiter": 10000, "maxls": 100},
    )
    scores = special.expit(design @ fit.x)
    if not fit.success or not np.all((scores > 0.0) & (scores < 1.0)):
        return {"status": "logit_did_not_converge"}

    logits = np.log(scores / (1.0 - scores))
    caliper = float(0.2 * np.std(logits, ddof=1))
    ctrl_idx = np.flatnonzero(t == 0.0)
    trt_idx = np.flatnonzero(t == 1.0)
    ctrl_logits = logits[ctrl_idx]
    ctrl_weights = np.zeros(len(ctrl_idx), dtype=float)
    matched_trt: list[int] = []
    effects: list[float] = []
    distances: list[float] = []
    for i in trt_idx:
        dists = np.abs(ctrl_logits - logits[i])
        nearest = float(np.min(dists))
        if nearest > caliper:
            continue
        tie_pos = np.flatnonzero(np.isclose(dists, nearest, rtol=0.0, atol=1e-12))
        ctrl_weights[tie_pos] += 1.0 / len(tie_pos)
        matched_trt.append(int(i))
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            effects.append(float(y[i]) - float(_fmean(y[ctrl_idx[tie_pos]])))
        distances.append(nearest)

    treated_count = int(len(trt_idx))
    control_count = int(len(ctrl_idx))
    matched_count = int(len(matched_trt))
    unmatched_count = treated_count - matched_count
    reused_count = int(np.sum(ctrl_weights > 1.0))

    if not matched_trt:
        return {
            "status": "no_matches",
            "treated_count": treated_count, "control_count": control_count,
            "matched_count": matched_count, "unmatched_count": unmatched_count,
            "reused_count": reused_count,
        }

    att = _fmean(np.asarray(effects, dtype=float))
    max_dist = float(np.max(distances))
    if len(trt_idx) < 2 or len(ctrl_idx) < 2:
        return {
            "status": "ok",
            "treated_count": treated_count, "control_count": control_count,
            "matched_count": matched_count, "unmatched_count": unmatched_count,
            "reused_count": reused_count,
            "att": att, "caliper": caliper, "max_dist": max_dist,
            "smd_available": False, "pre_max": None, "post_max": None, "post_smd": {},
        }

    pre_smd: dict[str, float] = {}
    post_smd: dict[str, float] = {}
    for j, col in enumerate(covs):
        col_all = x_raw[:, j]
        s_col = float(np.max(np.abs(col_all))) if col_all.size else 1.0
        s_col = s_col if (s_col > 0.0 and math.isfinite(s_col)) else 1.0
        t_vals = x_raw[trt_idx, j] / s_col
        c_vals = x_raw[ctrl_idx, j] / s_col
        t_mean, t_sd = _col_std_scaled(t_vals, ddof=1)
        c_mean, c_sd = _col_std_scaled(c_vals, ddof=1)
        pooled = math.hypot(t_sd, c_sd) / math.sqrt(2.0)
        if not math.isfinite(pooled) or pooled <= 0:
            _invalid(f"sample.zero_pooled_sd:{col}")
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            pre_smd[col] = float((t_mean - c_mean) / pooled)
            m_mean = _fmean(x_raw[matched_trt, j] / s_col)
            w_c_mean = float(np.average(c_vals, weights=ctrl_weights))
            post_smd[col] = float((m_mean - w_c_mean) / pooled)

    pre_max = float(max(abs(v) for v in pre_smd.values()))
    post_max = float(max(abs(v) for v in post_smd.values()))
    return {
        "status": "ok",
        "treated_count": treated_count, "control_count": control_count,
        "matched_count": matched_count, "unmatched_count": unmatched_count,
        "reused_count": reused_count,
        "att": att, "caliper": caliper, "max_dist": max_dist,
        "smd_available": True, "pre_max": pre_max, "post_max": post_max, "post_smd": post_smd,
    }


def verify_psm_matching(
    frame: pd.DataFrame,
    spec: dict[str, Any],
    observed: dict[str, Any],
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Pure numpy/scipy PSM matching oracle (NEVER imports statsmodels or econometric_algorithm)."""
    checks = _request(verification_id, checks)
    if not isinstance(spec, dict):
        _invalid("spec")
    policy, policy_sha = oracle_policy_for_method("psm_matching")
    report = _report(verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, policy=policy, policy_sha=policy_sha)
    if "unitVar" in spec:
        _invalid("spec.psm_matching.unitVar")
    dep = spec.get("dependentVar")
    treat = spec.get("treatmentVar")
    unit_var = spec.get("analysisUnitVar")
    if unit_var is not None and (type(unit_var) is not str or not unit_var.strip()):
        _invalid("spec.psm_matching.analysisUnitVar")
    if not all(type(v) is str and bool(v.strip()) for v in (dep, treat)):
        _invalid("spec.psm_matching")
    covs = _str_list(spec, "covariates", "spec.psm_matching.covariates", required=True, min_len=1)

    report["items"].append(_item("physical_count", "identity", len(frame), observed.get("rowsUsed"), policy))
    base = _fit_psm_matching(frame, dep, treat, covs, unit_var, policy)

    if base["status"] == "rank_deficient":
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="psm_balance_smd",
            statistic=None, df=None, p=None, applicable=False, status="unknown",
            reason="rank_deficient", numeric_terms=len(covs), rank_dx=base["rk"],
        ))
        _unmapped_checks(report, checks, policy, "rank_deficient")
        return _finish(report)

    if base["status"] == "logit_did_not_converge":
        report["executionOutcome"] = "failed"
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="psm_balance_smd",
            statistic=None, df=None, p=None, applicable=False, status="unknown",
            reason="logit_did_not_converge", numeric_terms=len(covs),
        ))
        _unmapped_checks(report, checks, policy, "logit_did_not_converge")
        return _finish(report)

    report["items"].append(_item("treatedCount", "identity", base["treated_count"], observed.get("treatedCount"), policy))
    report["items"].append(_item("controlCount", "identity", base["control_count"], observed.get("controlCount"), policy))
    report["items"].append(_item("matchedTreatedCount", "identity", base["matched_count"], observed.get("matchedTreatedCount"), policy))
    report["items"].append(_item("unmatchedTreatedCount", "identity", base["unmatched_count"], observed.get("unmatchedTreatedCount"), policy))
    report["items"].append(_item("reusedControlCount", "identity", base["reused_count"], observed.get("reusedControlCount"), policy))
    if base["status"] == "no_matches":
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="psm_balance_smd",
            statistic=None, df=None, p=None, applicable=False, status="unknown",
            reason="no_matches_within_caliper", numeric_terms=len(covs),
        ))
        _unmapped_checks(report, checks, policy, "no_matches_within_caliper")
        return _finish(report)

    report["items"].append(_item("att", "coefficient", base["att"], observed.get("att"), policy))
    report["items"].append(_item("caliper", "inference", base["caliper"], observed.get("caliper"), policy))
    report["items"].append(_item("maxMatchDistance", "inference", base["max_dist"], observed.get("maxMatchDistance"), policy))
    obs_post_smd = observed.get("postMatchSmd") if isinstance(observed.get("postMatchSmd"), dict) else {}

    if not base["smd_available"]:
        smd_reason = "insufficient_group_size_for_smd"
        report["items"].append(_item("preMatchMaxAbsSmd", "inference", None, observed.get("preMatchMaxAbsSmd"), policy, status="unknown", reason=smd_reason))
        report["items"].append(_item("postMatchMaxAbsSmd", "inference", None, observed.get("postMatchMaxAbsSmd"), policy, status="unknown", reason=smd_reason))
        for col in covs:
            if col in obs_post_smd:
                report["items"].append(_item(f"postMatchSmd:{col}", "inference", None, obs_post_smd.get(col), policy, status="unknown", reason=smd_reason))
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="psm_balance_smd",
            statistic=None, df=None, p=None, applicable=False,
            status="unknown", reason=smd_reason, numeric_terms=len(covs),
        ))
    else:
        balanced = base["post_max"] <= policy["maxSmd"]
        report["items"].append(_item("preMatchMaxAbsSmd", "inference", base["pre_max"], observed.get("preMatchMaxAbsSmd"), policy))
        report["items"].append(_item("postMatchMaxAbsSmd", "inference", base["post_max"], observed.get("postMatchMaxAbsSmd"), policy))
        for col in covs:
            if col in obs_post_smd:
                report["items"].append(_item(f"postMatchSmd:{col}", "inference", base["post_smd"][col], obs_post_smd.get(col), policy))
        report["diagnostics"].append(_diagnostic(
            run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="psm_balance_smd",
            statistic=base["post_max"], df=None, p=None, applicable=True,
            status="matched" if balanced else "different",
            reason=None if balanced else "post_match_smd_exceeds_threshold", numeric_terms=len(covs),
        ))

    def _eval_invariant(check: str) -> dict[str, Any]:
        if check == "row_permutation":
            private = _reverse_rows(frame)
        elif check == "irrelevant_column":
            private = _add_irrelevant_column(frame)
        else:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="invariant_not_applicable_for_psm")
        var = _fit_psm_matching(private, dep, treat, covs, unit_var, policy)
        if var["status"] == "logit_did_not_converge":
            return _item(check, "invariant", None, None, policy, status="unknown", reason="variant_reference_execution_failed")
        if var["status"] != "ok":
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        if (
            not _finite(base["att"])
            or not _finite(var["att"])
            or not _finite(base["caliper"])
            or not _finite(var["caliper"])
            or (base["smd_available"] and (not _finite(base["post_max"]) or not _finite(var["post_max"])))
        ):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        ok = (
            var["matched_count"] == base["matched_count"]
            and var["reused_count"] == base["reused_count"]
            and _close(base["att"], var["att"], policy)
            and _close(base["caliper"], var["caliper"], policy)
            and (base["smd_available"] == var["smd_available"])
            and (not base["smd_available"] or _close(base["post_max"], var["post_max"], policy))
        )
        return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

    _run_invariant_loop(report, checks, policy, _eval_invariant)
    return _finish(report)


def _strip_term_label(raw_name: str, frame_columns: set[str]) -> tuple[str | None, bool]:
    if raw_name in ("Intercept", "const"):
        return None, True
    if raw_name in frame_columns:
        return raw_name, False
    if raw_name.startswith('"') and raw_name.endswith('"'):
        try:
            decoded = json.loads(raw_name)
            if isinstance(decoded, str) and decoded in frame_columns:
                return decoded, False
        except ValueError:
            pass
    return raw_name, False


def _fit_free_ols(
    frame: pd.DataFrame,
    dep: str,
    regressors: list[str],
    coef_names: list[str],
    has_intercept: bool,
    fe_cols: list[str],
    cluster_cols: list[str],
    record: dict[str, Any],
    policy: dict[str, Any],
) -> dict[str, Any] | None:
    if len(cluster_cols) > 2:
        _invalid("sample.count_or_roles")
    frame_cols = set(frame.columns)
    k_explicit = len(regressors) + (0 if fe_cols else int(has_intercept))
    if k_explicit > _MAX_COLUMNS:
        return None
    if fe_cols:
        if len(frame) * (len(regressors) + 4) * 8 * 3 > _MAX_MATRIX_BYTES:
            return None
    elif len(frame) * max(k_explicit, 1) * 8 * 3 > _MAX_MATRIX_BYTES:
        return None

    mat = _numeric_array(frame, [dep, *regressors])
    y_raw, x_raw = mat[:, 0], mat[:, 1:]
    fe_groups = [pd.factorize(frame[c], sort=False)[0] for c in fe_cols]
    if any((g < 0).any() for g in fe_groups):
        _invalid("sample.fe_missing")
    fe_levels = [int(g.max()) + 1 for g in fe_groups]

    if fe_cols:
        if has_intercept:
            _invalid("free_ols.intercept_with_fe")
        demeaned_u, fwl_scales, rank_d, n_comp, ortho_ok = _fwl_demean_scaled(np.column_stack([y_raw, x_raw]), fe_groups, fe_levels)
        y_vec_u0, x_mat_u = demeaned_u[:, 0], demeaned_u[:, 1:]
        y_scale_fwl, x_scales = float(fwl_scales[0]), fwl_scales[1:]
        absorbed, rel_norms = _absorption_rel_norms(x_raw, x_mat_u, x_scales, max(len(frame), rank_d))
        x_clean = np.where(absorbed[None, :], 0.0, x_mat_u)
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            y_vec = y_vec_u0 * y_scale_fwl
        rk_x, thresh, singular = _rank(x_clean)
        rank_dx = rank_d + rk_x
        identified = rk_x == len(regressors) and not bool(np.any(absorbed))
        cond_svd = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
        min_rel = float(np.min(rel_norms)) if rel_norms.size else 1.0
        cond_abs = (1.0 / min_rel) if min_rel > 0 else None
        cond = max(cond_svd, cond_abs) if (cond_svd is not None and cond_abs is not None) else None
        stable = bool(ortho_ok and identified and cond is not None and math.isfinite(cond) and cond <= policy["maxCondition"])
    else:
        n_comp = 1
        rank_d = 1 if has_intercept else 0
        x_clean = np.column_stack([np.ones(len(frame)), x_raw]) if has_intercept else x_raw
        # Order matching coef_names
        if has_intercept and coef_names[0] not in ("Intercept", "const"):
            col_pos = {name: idx for idx, name in enumerate(regressors)}
            cols_ordered = []
            for raw_name in coef_names:
                col, is_icpt = _strip_term_label(raw_name, frame_cols)
                cols_ordered.append(np.ones(len(frame)) if is_icpt else x_raw[:, col_pos[col]])
            x_clean = np.column_stack(cols_ordered)
        x_scales = np.ones(x_clean.shape[1], dtype=float)
        rk_x, thresh, singular = _rank(x_clean)
        rank_dx = rk_x
        identified = rk_x == x_clean.shape[1]
        cond = float(singular[0] / singular[-1]) if singular.size and singular[-1] > 0 else None
        stable = bool(identified and cond is not None and math.isfinite(cond) and cond <= policy["maxCondition"])
        y_vec = y_raw

    if not stable:
        return {
            "stable": False, "identified": identified,
            "rank_d": rank_d, "rank_dx": rank_dx, "cond": cond, "thresh": thresh,
        }

    # Pure numpy/scipy column-normalized QR solve & QR-score sandwich
    n_obs = len(frame)
    k_eff = x_clean.shape[1]
    x_u, x_m, x_unorm = _normalize_cols_factored(x_clean)
    inv_x_scale = np.array(
        [_scale_ratio_ldexp(1.0, 0, float(x_scales[i]), float(x_m[i]), float(x_unorm[i])) for i in range(k_eff)],
        dtype=float,
    )
    if k_eff <= 256:
        q_mat, r_mat = _mgs2_fsum(x_u)
        qty = np.array([_fdot(q_mat[:, j], y_vec) for j in range(k_eff)], dtype=float)
    else:
        q_mat, r_mat = la.qr(x_u, mode="economic")
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            qty = q_mat.T @ y_vec
    if not np.isfinite(r_mat).all() or not np.isfinite(qty).all():
        beta = np.full(k_eff, np.nan, dtype=float)
        fit_vec = np.full(n_obs, np.nan, dtype=float)
        resid = np.full(n_obs, np.nan, dtype=float)
    else:
        try:
            beta_u = la.solve_triangular(r_mat, qty, lower=False)
        except la.LinAlgError:
            beta_u = np.linalg.lstsq(r_mat, qty, rcond=None)[0]
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            beta = beta_u * inv_x_scale
            fit_vec = q_mat @ qty
            resid = y_vec - fit_vec

    def _solve_r_scaled(rhs: np.ndarray) -> np.ndarray:
        if not np.isfinite(r_mat).all() or not np.isfinite(rhs).all():
            return np.full(rhs.shape, np.nan, dtype=float)
        try:
            sol_u = la.solve_triangular(r_mat, rhs, lower=False)
        except la.LinAlgError:
            sol_u = np.linalg.lstsq(r_mat, rhs, rcond=None)[0]
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            return sol_u * (inv_x_scale[:, None] if rhs.ndim == 2 else inv_x_scale)

    def _gram_from_scores(a_mat: np.ndarray) -> np.ndarray:
        if k_eff <= 256:
            cov_out = np.empty((k_eff, k_eff), dtype=float)
            for i in range(k_eff):
                for j in range(i, k_eff):
                    val_ij = _fdot(a_mat[i], a_mat[j])
                    cov_out[i, j] = val_ij
                    cov_out[j, i] = val_ij
            return cov_out
        if a_mat.size == 0:
            return np.zeros((k_eff, k_eff), dtype=float)
        m_max = float(np.max(np.abs(a_mat)))
        if m_max == 0.0:
            return np.zeros((k_eff, k_eff), dtype=float)
        if not math.isfinite(m_max):
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                return a_mat @ a_mat.T
        a_scaled = a_mat / m_max
        gram_u = a_scaled @ a_scaled.T
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            return (gram_u * m_max) * m_max

    # Inference comparability & covariance mapping
    inf = record["inference"]
    lib = record.get("library")
    cfg = inf.get("library_config")
    dist = inf.get("distribution")
    vcov_type_str = str((record.get("vcov") or {}).get("type") or "")
    vcov_detail_str = str((record.get("vcov") or {}).get("detail") or "")

    cov = None
    se_direct: np.ndarray | None = None
    df_t: float | None = None
    cov_ok = False
    infer_ok = False
    inf_reason: str | None = None

    if dist == "unknown" or not isinstance(cfg, dict):
        inf_reason = "free_ols_inference_metadata_unknown"
    elif lib == "statsmodels" and not fe_cols:
        sm_cov = str(cfg.get("cov_type") or vcov_type_str)
        use_t = cfg.get("use_t")
        if n_obs <= k_eff:
            inf_reason = "insufficient_residual_df"
        elif sm_cov == "nonrobust":
            sigma = _fnorm(resid) / math.sqrt(float(n_obs - k_eff))
            if not math.isfinite(sigma):
                inf_reason = "statistic_unavailable"
            else:
                a_nr = _solve_r_scaled(sigma * np.eye(k_eff, dtype=float))
                cov = _gram_from_scores(a_nr)
                se_direct = np.array([_fnorm(a_nr[i]) for i in range(k_eff)], dtype=float)
                df_t = float(n_obs - k_eff) if use_t else None
                cov_ok = True
        elif sm_cov == "HC0":
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                a_hc = _solve_r_scaled((q_mat * resid[:, None]).T)
            cov = _gram_from_scores(a_hc)
            se_direct = np.array([_fnorm(a_hc[i]) for i in range(k_eff)], dtype=float)
            df_t = float(n_obs - k_eff) if use_t else None
            cov_ok = True
        elif sm_cov == "HC1":
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                a_hc = _solve_r_scaled((q_mat * resid[:, None]).T)
            hc1_fac = float(n_obs) / float(n_obs - k_eff)
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                cov = hc1_fac * _gram_from_scores(a_hc)
                se_direct = math.sqrt(hc1_fac) * np.array([_fnorm(a_hc[i]) for i in range(k_eff)], dtype=float)
            df_t = float(n_obs - k_eff) if use_t else None
            cov_ok = True
        elif sm_cov in ("HC2", "HC3"):
            lev = np.sum(q_mat * q_mat, axis=1)
            denom = np.sqrt(np.maximum(1.0 - lev, 0.0)) if sm_cov == "HC2" else (1.0 - lev)
            if np.all(denom > 1e-12):
                with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                    a_hc = _solve_r_scaled((q_mat * (resid / denom)[:, None]).T)
                cov = _gram_from_scores(a_hc)
                se_direct = np.array([_fnorm(a_hc[i]) for i in range(k_eff)], dtype=float)
                df_t = float(n_obs - k_eff) if use_t else None
                cov_ok = True
            else:
                inf_reason = "leverage_near_one"
        else:
            inf_reason = "free_ols_unsupported_statsmodels_cov"
    elif lib == "pyfixest" and cfg.get("method") == "feols" and cfg.get("is_iv") is False:
        ssc = cfg.get("ssc")
        detail = cfg.get("vcov_detail") or vcov_detail_str
        if not isinstance(ssc, dict) or not all(k in ssc for k in ("k_adj", "k_fixef", "G_adj", "G_df")):
            inf_reason = "free_ols_inference_metadata_unknown"
        elif cluster_cols:
            if detail != "CRV1":
                inf_reason = "cluster_ssc_not_equivalent"
            else:
                cl_arrs = [pd.factorize(frame[c], sort=False)[0] for c in cluster_cols]
                if any((g < 0).any() for g in cl_arrs):
                    _invalid("sample.cluster")
                if len(cl_arrs) == 2:
                    lc1 = int(cl_arrs[1].max()) + 1
                    _, cl01 = np.unique(cl_arrs[0].astype(np.int64) * lc1 + cl_arrs[1].astype(np.int64), return_inverse=True)
                    ev_cl = [(cl_arrs[0], 1.0), (cl_arrs[1], 1.0), (cl01, -1.0)]
                elif len(cl_arrs) == 1:
                    ev_cl = [(cl_arrs[0], 1.0)]
                else:
                    _invalid("sample.count_or_roles")
                g_counts = [int(g.max()) + 1 for g, _ in ev_cl]
                c_min = min(g_counts[:len(cluster_cols)])
                if c_min < 2:
                    inf_reason = "cluster_count_below_two"
                else:
                    df_k = k_eff
                    if fe_cols and ssc["k_fixef"] != "none":
                        if ssc["k_fixef"] == "full":
                            df_k = k_eff + rank_d
                        else:
                            cl_all = [g for g, _ in ev_cl]
                            n_flags = [any(_is_nested(fe_groups[j], fe_levels[j], cg) for cg in cl_all) for j in range(len(fe_cols))]
                            n_nest = sum(1 for fl in n_flags if fl)
                            nest_lv = sum(fe_levels[j] for j, fl in enumerate(n_flags) if fl)
                            if n_nest == len(fe_cols):
                                df_k = k_eff + 1
                            elif n_nest == 0:
                                df_k = k_eff + rank_d
                            else:
                                df_k = k_eff + (fe_levels[0] + fe_levels[1] - 1) - nest_lv + 1
                    if n_comp > 1 and ssc["k_adj"] and ssc["k_fixef"] != "none":
                        inf_reason = "disconnected_fe_dof_not_equivalent"
                    elif not ssc["k_adj"] or n_obs > df_k:
                        k_fac = ((n_obs - 1.0) / (n_obs - df_k)) if ssc["k_adj"] else 1.0
                        g_min = min(g_counts)
                        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                            scores_q = q_mat * resid[:, None]
                        cl_terms: list[tuple[float, float, np.ndarray]] = []
                        for (g_arr, sgn), gi in zip(ev_cl, g_counts):
                            g_eff = g_min if ssc["G_df"] == "min" else gi
                            g_fac = (g_eff / (g_eff - 1.0)) if ssc["G_adj"] else 1.0
                            cluster_sums = np.zeros((gi, k_eff), dtype=float)
                            if k_eff <= 256:
                                order = np.argsort(g_arr, kind="mergesort")
                                g_sorted = g_arr[order]
                                sq_sorted = scores_q[order]
                                bounds = np.flatnonzero(np.diff(g_sorted)) + 1
                                starts = np.concatenate(([0], bounds))
                                ends = np.concatenate((bounds, [n_obs]))
                                for idx_g, g_id in enumerate(g_sorted[starts]):
                                    s_i, e_i = int(starts[idx_g]), int(ends[idx_g])
                                    for j in range(k_eff):
                                        sl = sq_sorted[s_i:e_i, j]
                                        m_sl = float(np.max(np.abs(sl))) if sl.size else 0.0
                                        if m_sl == 0.0:
                                            cluster_sums[int(g_id), j] = 0.0
                                        elif not math.isfinite(m_sl):
                                            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                                                cluster_sums[int(g_id), j] = float(np.sum(sl))
                                        else:
                                            s_scaled = math.fsum((sl / m_sl).tolist())
                                            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                                                val = float(np.float64(s_scaled) * np.float64(m_sl))
                                            cluster_sums[int(g_id), j] = val if math.isfinite(val) else math.nan
                            else:
                                with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                                    np.add.at(cluster_sums, g_arr, scores_q)
                            a_cl = _solve_r_scaled(cluster_sums.T)
                            cl_terms.append((sgn, g_fac, a_cl))

                        row_scales = np.zeros(k_eff, dtype=float)
                        all_finite = True
                        for _, _, a_cl in cl_terms:
                            if not np.isfinite(a_cl).all():
                                all_finite = False
                                break
                            if a_cl.size:
                                row_scales = np.maximum(row_scales, np.max(np.abs(a_cl), axis=1))
                        if not all_finite:
                            cov = None
                            se_direct = None
                            cov_ok = False
                            inf_reason = "statistic_unavailable"
                        else:
                            safe_scales = np.where(row_scales > 0.0, row_scales, 1.0)
                            cov_scaled = np.zeros((k_eff, k_eff), dtype=float)
                            for sgn, g_fac, a_cl in cl_terms:
                                a_cl_u = a_cl / safe_scales[:, None]
                                cov_scaled += (sgn * k_fac * g_fac) * _gram_from_scores(a_cl_u)
                            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                                cov = (cov_scaled * safe_scales[:, None]) * safe_scales[None, :]
                                if len(ev_cl) == 1:
                                    _, g_fac0, a_cl0 = cl_terms[0]
                                    se_direct = math.sqrt(k_fac * g_fac0) * np.array([_fnorm(a_cl0[i]) for i in range(k_eff)], dtype=float)
                                else:
                                    diag_scaled = np.diagonal(cov_scaled)
                                    se_direct = np.where(
                                        np.isfinite(diag_scaled) & (diag_scaled > 0.0),
                                        safe_scales * np.sqrt(np.maximum(diag_scaled, 0.0)),
                                        np.nan,
                                    )
                            df_t = float(c_min - 1)
                            cov_ok = True
                    else:
                        inf_reason = "insufficient_residual_df"
        else:
            df_k = k_eff + (rank_d if fe_cols and ssc["k_fixef"] != "none" else 0)
            if n_comp > 1 and fe_cols and ssc["k_fixef"] != "none":
                inf_reason = "disconnected_fe_dof_not_equivalent"
            elif n_obs > df_k and detail in ("iid", "HC1", "hetero"):
                df_t = float(n_obs - df_k)
                if detail == "iid":
                    denom = float(n_obs - df_k) if ssc["k_adj"] else float(n_obs - 1)
                    sigma = _fnorm(resid) / math.sqrt(denom)
                    if not math.isfinite(sigma):
                        inf_reason = "statistic_unavailable"
                    else:
                        a_iid = _solve_r_scaled(sigma * np.eye(k_eff, dtype=float))
                        cov = _gram_from_scores(a_iid)
                        se_direct = np.array([_fnorm(a_iid[i]) for i in range(k_eff)], dtype=float)
                        cov_ok = True
                else:
                    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                        a_hc = _solve_r_scaled((q_mat * resid[:, None]).T)
                    k_fac = (float(n_obs) / float(n_obs - df_k)) if ssc["k_adj"] else 1.0
                    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                        cov = k_fac * _gram_from_scores(a_hc)
                        se_direct = math.sqrt(k_fac) * np.array([_fnorm(a_hc[i]) for i in range(k_eff)], dtype=float)
                    cov_ok = True
            else:
                inf_reason = "fixed_effect_or_ssc_not_equivalent"
    else:
        inf_reason = "free_ols_inference_metadata_unknown"

    if cov_ok and (cov is None or not np.isfinite(cov).all()):
        cov_ok = False
        cov = None
        if se_direct is None or not np.isfinite(se_direct).any():
            se_direct = None
            inf_reason = inf_reason or "statistic_unavailable"

    se = t_vals = p_vals = ci_low = ci_high = None
    if (cov is not None and cov_ok and np.isfinite(cov).all()) or (se_direct is not None and bool(np.isfinite(se_direct).any())):
        if se_direct is not None:
            valid_diag = np.isfinite(se_direct) & (se_direct > 0)
            se = np.where(valid_diag, se_direct, np.nan)
        else:
            diag = np.diagonal(cov)
            valid_diag = np.isfinite(diag) & (diag > 0)
            se = np.where(valid_diag, np.sqrt(np.where(valid_diag, diag, 1.0)), np.nan)
        with np.errstate(divide="ignore", over="ignore", under="ignore", invalid="ignore"):
            t_vals = np.where(valid_diag, beta / np.where(valid_diag, se, 1.0), np.nan)
        if dist == "t" and df_t is not None and df_t > 0 and inf.get("df") == df_t and _finite(inf.get("ci_level")):
            p_vals = np.where(valid_diag, 2.0 * stats.t.sf(np.abs(t_vals), df_t), np.nan)
            crit = float(stats.t.ppf(0.5 + float(inf["ci_level"]) / 2.0, df_t))
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                ci_low = beta - crit * se
                ci_high = beta + crit * se
            infer_ok = True
        elif dist == "normal" and df_t is None and inf.get("df") is None and _finite(inf.get("ci_level")):
            p_vals = np.where(valid_diag, 2.0 * stats.norm.sf(np.abs(t_vals)), np.nan)
            crit = float(stats.norm.ppf(0.5 + float(inf["ci_level"]) / 2.0))
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                ci_low = beta - crit * se
                ci_high = beta + crit * se
            infer_ok = True
        else:
            inf_reason = inf_reason or "distribution_or_df_not_equivalent"

    return {
        "stable": True, "identified": identified,
        "rank_d": rank_d, "rank_dx": rank_dx, "cond": cond, "thresh": thresh,
        "beta": beta, "fit": fit_vec, "cov": cov if cov_ok else None,
        "se": se, "t": t_vals, "p": p_vals, "ci_low": ci_low, "ci_high": ci_high,
        "cov_ok": cov_ok, "infer_ok": infer_ok, "inf_reason": inf_reason,
    }


def _drop_fe_singletons(frame: pd.DataFrame, fe_cols: list[str]) -> pd.DataFrame:
    if not fe_cols or len(frame) == 0:
        return frame
    keep = np.ones(len(frame), dtype=bool)
    while True:
        cur_keep = keep.copy()
        for col in fe_cols:
            active_idx = np.flatnonzero(cur_keep)
            if active_idx.size == 0:
                break
            codes = pd.factorize(frame[col].to_numpy()[active_idx], sort=False)[0]
            counts = np.bincount(codes[codes >= 0])
            singles = np.zeros(len(counts), dtype=bool)
            singles[counts == 1] = True
            drop_local = (codes < 0) | singles[np.maximum(codes, 0)]
            if bool(drop_local.any()):
                cur_keep[active_idx[drop_local]] = False
        if np.array_equal(cur_keep, keep):
            break
        keep = cur_keep
    return frame if bool(keep.all()) else frame.iloc[np.flatnonzero(keep)].reset_index(drop=True)


def verify_free_ols(
    frame: pd.DataFrame,
    spec: dict[str, Any],
    result_raw: bytes,
    *,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Pure numpy/scipy QR + sandwich verifier for save_result v2 OLS/FE outputs (NO statsmodels)."""
    checks = _request(verification_id, checks)
    if not isinstance(spec, dict):
        _invalid("spec")
    if "unitVar" in spec:
        _invalid("spec.free_ols.unitVar")
    if "dependent" in spec:
        spec_dep = spec["dependent"]
        if type(spec_dep) is not str or not spec_dep.strip():
            _invalid("spec.free_ols.dependent")
    else:
        spec_dep = None
    if "dependentVar" in spec:
        spec_dep_var = spec["dependentVar"]
        if type(spec_dep_var) is not str or not spec_dep_var.strip():
            _invalid("spec.free_ols.dependentVar")
    else:
        spec_dep_var = None
    if spec_dep is None and spec_dep_var is None:
        _invalid("spec.free_ols.dependent")
    if spec_dep is not None and spec_dep_var is not None and spec_dep != spec_dep_var:
        _invalid("spec.free_ols.dependent")
    _str_list(spec, "explanatory", "spec.free_ols.explanatory")
    _str_list(spec, "covariates", "spec.free_ols.covariates")
    fe_cols = _str_list(spec, "fixedEffects", "spec.free_ols.fixedEffects")
    cluster_cols = _str_list(spec, "clusterBy", "spec.free_ols.clusterBy")
    policy, policy_sha = oracle_policy_for_method("free_ols")
    report = _report(verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, policy=policy, policy_sha=policy_sha)
    record = read_result_bytes(result_raw).data
    if record.get("schema_version") != 2:
        _invalid("result.schema_version")

    lib = record.get("library")
    inf_cfg = (record.get("inference") or {}).get("library_config")
    weighted_sm = lib == "statsmodels" and record.get("model_class") != "OLS"
    weighted_pf = lib == "pyfixest" and isinstance(inf_cfg, dict) and inf_cfg.get("has_weights") is True
    if weighted_sm or weighted_pf:
        report["executionOutcome"] = "not_applicable"
        report["items"].append(_item(
            "free_ols_weights", "rank", None, None, policy,
            status="not_applicable", reason="unsupported_weighted_free_ols",
        ))
        _unmapped_checks(report, checks, policy, "unsupported_weighted_free_ols")
        return _finish(report)

    dep = spec_dep or spec_dep_var
    if "fixedEffects" not in spec:
        fe_cols = list(record.get("fixed_effects") or [])
    if "clusterBy" not in spec:
        cluster_cols = list((record.get("clusters") or {}).get("variables") or [])
    coef_names = list(record["coefficients"]["names"])
    if len(set(coef_names)) != len(coef_names):
        _invalid("result.duplicate_coef_names")
    frame_cols = set(frame.columns)

    has_intercept = False
    regressors: list[str] = []
    for raw_name in coef_names:
        col, is_icpt = _strip_term_label(raw_name, frame_cols)
        if is_icpt:
            if has_intercept:
                _invalid("result.duplicate_coef_names")
            has_intercept = True
        elif col is not None and col in frame_cols:
            regressors.append(col)
        else:
            report["executionOutcome"] = "not_applicable"
            report["items"].append(_item(
                "free_ols_terms", "rank", None, None, policy,
                status="not_applicable", reason="free_ols_derived_formula_terms_require_materialized_columns",
            ))
            _unmapped_checks(report, checks, policy, "free_ols_derived_formula_terms_require_materialized_columns")
            return _finish(report)

    if len(set(regressors)) != len(regressors):
        _invalid("result.duplicate_coef_names")

    if not isinstance(dep, str) or dep not in frame_cols or not regressors:
        report["executionOutcome"] = "not_applicable"
        report["items"].append(_item("free_ols_terms", "rank", None, None, policy, status="not_applicable", reason="free_ols_missing_role_columns"))
        _unmapped_checks(report, checks, policy, "free_ols_missing_role_columns")
        return _finish(report)

    if len(fe_cols) > 2 or len(cluster_cols) > 2 or any(c not in frame_cols for c in (*fe_cols, *cluster_cols)):
        _invalid("sample.count_or_roles")
    role_cols = list(dict.fromkeys([dep, *regressors, *fe_cols, *cluster_cols]))
    sample_obj = record.get("sample") if isinstance(record.get("sample"), dict) else {}
    raw_mask = sample_obj.get("mask")
    if isinstance(raw_mask, list) and len(raw_mask) == len(frame) and all(type(v) is bool for v in raw_mask):
        fit_frame = frame.iloc[[i for i, keep in enumerate(raw_mask) if keep]].reset_index(drop=True)
    elif len(frame) == record["nobs"]:
        fit_frame = frame
    else:
        fit_frame = frame.dropna(subset=role_cols).reset_index(drop=True)
        if len(fit_frame) != record["nobs"] and fe_cols:
            no_sing = _drop_fe_singletons(fit_frame, fe_cols)
            if len(no_sing) == record["nobs"]:
                fit_frame = no_sing
    if len(fit_frame) != record["nobs"] and raw_mask is None and "已省略逐行掩码" in str(sample_obj.get("mask_note") or ""):
        report["executionOutcome"] = "not_applicable"
        report["items"].append(_item("physical_count", "identity", None, None, policy, status="not_applicable", reason="free_ols_omitted_large_sample_mask"))
        _unmapped_checks(report, checks, policy, "free_ols_omitted_large_sample_mask")
        return _finish(report)
    report["items"].append(_item("physical_count", "identity", len(fit_frame), record["nobs"], policy))
    if len(fit_frame) != record["nobs"]:
        _invalid("sample.count_or_roles")

    base = _fit_free_ols(fit_frame, dep, regressors, coef_names, has_intercept, fe_cols, cluster_cols, record, policy)
    if base is None:
        report["executionOutcome"] = "resource_limit"
        report["items"].append(_item("reference", "rank", None, None, policy, status="not_applicable", reason="fixed_matrix_resource_limit"))
        _unmapped_checks(report, checks, policy, "fixed_matrix_resource_limit")
        return _finish(report)

    identified = base["identified"]
    stable = base["stable"]
    report["diagnostics"].append(_diagnostic(
        run_id=source_meta["runId"], sample_set_hash=sample_proof["setHash"], name="fe_rank",
        statistic=float(base["rank_dx"] - base["rank_d"]), df=None, p=None, applicable=True,
        status="matched" if stable else "different" if not identified else "unknown",
        reason=None if stable else "rank_deficient" if not identified else "ill_conditioned",
        numeric_terms=len(regressors), rank_d=base["rank_d"], rank_dx=base["rank_dx"],
        condition=base["cond"], threshold=base["thresh"],
    ))
    if not stable:
        _unmapped_checks(report, checks, policy, "rank_deficient" if not identified else "ill_conditioned")
        return _finish(report)

    beta = base["beta"]
    se = base["se"]
    t_vals = base["t"]
    p_vals = base["p"]
    ci_low = base["ci_low"]
    ci_high = base["ci_high"]
    cov_ok = base["cov_ok"]
    infer_ok = base["infer_ok"]
    inf_reason = base["inf_reason"]

    # Match beta ordering when FE is absent vs present
    se_comp = cov_ok or (se is not None)
    for i, name in enumerate(coef_names):
        report["items"].append(_item(f"coefficient:{name}", "coefficient", float(beta[i]), record["coefficients"]["estimate"][i], policy))
        se_val = None if se is None or not _finite(se[i]) else float(se[i])
        t_val = None if t_vals is None or not _finite(t_vals[i]) else float(t_vals[i])
        p_val = None if p_vals is None or not _finite(p_vals[i]) else float(p_vals[i])
        lo_val = None if ci_low is None or not _finite(ci_low[i]) else float(ci_low[i])
        hi_val = None if ci_high is None or not _finite(ci_high[i]) else float(ci_high[i])
        report["items"].append(_item(f"std_error:{name}", "inference", se_val, record["coefficients"]["std_error"][i], policy, comparable=se_comp, reason=None if se_comp else inf_reason))
        report["items"].append(_item(f"t:{name}", "inference", t_val, record["coefficients"]["t"][i], policy, comparable=infer_ok, reason=None if infer_ok else inf_reason))
        report["items"].append(_item(f"p:{name}", "inference", p_val, record["coefficients"]["p"][i], policy, comparable=infer_ok, reason=None if infer_ok else inf_reason))
        report["items"].append(_item(f"ci_low:{name}", "inference", lo_val, record["coefficients"]["ci_low"][i], policy, comparable=infer_ok, reason=None if infer_ok else inf_reason))
        report["items"].append(_item(f"ci_high:{name}", "inference", hi_val, record["coefficients"]["ci_high"][i], policy, comparable=infer_ok, reason=None if infer_ok else inf_reason))

    def _eval_invariant(check: str) -> dict[str, Any]:
        factor = None
        if check == "row_permutation":
            private = _reverse_rows(fit_frame)
        elif check == "irrelevant_column":
            private = _add_irrelevant_column(fit_frame)
        elif check == "entity_relabel":
            labels = list(dict.fromkeys([*fe_cols, *cluster_cols]))
            if not labels or set(labels) & {dep, *regressors}:
                return _item(check, "invariant", None, None, policy, status="not_applicable", reason="no_disjoint_group_labels")
            private = _relabel_columns(fit_frame, labels)
        else:
            if fe_cols or cluster_cols:
                return _item(check, "invariant", None, None, policy, status="not_applicable", reason="scale_requires_direct_ols_regressor")
            target_col = regressors[0]
            private = _scale_column(fit_frame, target_col, _UNIT_SCALE)
            if private is None:
                return _item(check, "invariant", None, None, policy, status="not_applicable", reason="scale_not_finite_or_degenerate")
            factor = np.ones(len(coef_names), dtype=float)
            for i, raw_name in enumerate(coef_names):
                col, is_icpt = _strip_term_label(raw_name, frame_cols)
                if not is_icpt and col == target_col:
                    factor[i] /= _UNIT_SCALE

        var = _fit_free_ols(private, dep, regressors, coef_names, has_intercept, fe_cols, cluster_cols, record, policy)
        if var is None:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="fixed_matrix_resource_limit")
        if not var["stable"]:
            return _item(check, "invariant", None, None, policy, status="not_applicable", reason="variant_design_not_stable")
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            expected_beta = beta if factor is None else beta * factor
            expected_se = None if se is None else (se if factor is None else se * np.abs(factor))
        if not np.isfinite(expected_beta).all() or not np.isfinite(var["beta"]).all():
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        if (se is None) != (var["se"] is None) or base["inf_reason"] == "statistic_unavailable" or var["inf_reason"] == "statistic_unavailable":
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        if (
            (base["cov"] is None or var["cov"] is None)
            and expected_se is not None
            and var["se"] is not None
            and (not np.isfinite(expected_se).all() or not np.isfinite(var["se"]).all())
        ):
            return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        cov_match = True
        if base["cov"] is not None and var["cov"] is not None:
            with np.errstate(over="ignore", under="ignore", invalid="ignore"):
                expected_cov = base["cov"] if factor is None else base["cov"] * np.outer(factor, factor)
            if np.isfinite(expected_cov).all():
                cov_match = _close(expected_cov, var["cov"], policy)
            elif expected_se is not None and var["se"] is not None:
                cov_match = _close(expected_se, var["se"], policy)
            else:
                return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
        se_match = True
        if (base["cov"] is None or var["cov"] is None) and expected_se is not None and var["se"] is not None:
            se_match = _close(expected_se, var["se"], policy)
        if check == "ols_scale":
            if any(val[k] is None or not np.isfinite(val[k]).all() for val in (base, var) for k in ("t", "p")):
                return _item(check, "invariant", None, None, policy, status="unknown", reason="reference_test_statistics_unavailable")
            ok = (
                _close(expected_beta, var["beta"], policy)
                and cov_match
                and se_match
                and _close(base["fit"], var["fit"], policy)
                and _close(t_vals, var["t"], policy)
                and _close(p_vals, var["p"], policy)
            )
            return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

        ok = _close(expected_beta, var["beta"], policy) and cov_match and se_match
        return _item(check, "invariant", True, bool(ok), policy, reason="reference_implementation_only")

    _run_invariant_loop(report, checks, policy, _eval_invariant)
    return _finish(report)


def verify_oracle(
    *,
    method: str,
    frame: pd.DataFrame,
    spec: dict[str, Any],
    result_raw: bytes,
    verification_id: str,
    source_meta: dict[str, Any],
    sample_proof: dict[str, Any],
    checks: tuple[str, ...] = (),
) -> dict[str, Any]:
    if not isinstance(spec, dict):
        _invalid("spec")
    if method == "free_ols":
        return verify_free_ols(
            frame, spec, result_raw,
            verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks,
        )
    try:
        observed = json.loads(result_raw.decode("utf-8"))
    except (UnicodeError, ValueError) as error:
        raise EngineError("INVALID_RESULT_FILE", "结果JSON无效。", field="result") from error
    if not isinstance(observed, dict):
        _invalid("result")
    if method == "did_static":
        return verify_did_static(frame, spec, observed, verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks)
    if method == "did2s":
        return verify_did2s(frame, spec, observed, verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks)
    if method == "iv_2sls":
        return verify_iv_2sls(frame, spec, observed, verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks, is_test=False)
    if method == "iv_test":
        return verify_iv_2sls(frame, spec, observed, verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks, is_test=True)
    if method == "rdd_sharp":
        return verify_rdd_sharp(frame, spec, observed, verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks)
    if method == "psm_matching":
        return verify_psm_matching(frame, spec, observed, verification_id=verification_id, source_meta=source_meta, sample_proof=sample_proof, checks=checks)
    raise EngineError("VERIFICATION_NOT_APPLICABLE", "不支持的运行时独立核验方法。", field="method")
