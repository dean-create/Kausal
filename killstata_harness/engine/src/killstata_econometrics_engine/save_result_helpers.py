"""save_result 辅助提取与校验模块（纯标准库顶层导入）。

承载 StatsPAI 关键统计量、Fama-MacBeth 面板维度与全精度统计、Bacon 分解具名展开，
以及结构化结果的 panel 校验，保持 save_result.py 在架构行数棘轮之内。
"""
from __future__ import annotations

from collections.abc import Mapping
import math
import re
from typing import Any

from .errors import EngineError

_MAX_SAFE_INT = 2**53 - 1

_STATSPAI_KEY_STATS_SPEC: tuple[tuple[tuple[str, ...], str, str], ...] = (
    (("threshold", "gamma", "threshold_hat"), "门槛值", "float"),
    (("linearity_p", "linearity_pvalue", "lr_p", "lr_pvalue", "boot_p", "f_pvalue", "threshold_p"), "线性/门槛检验 p", "pval"),
    (("prop_mediated", "proportion_mediated", "mediated_share"), "中介占比", "float"),
    (("first_stage_f", "kp_f", "f_stat"), "第一阶段 F", "float"),
    (("ar1_p", "ar1_pvalue"), "AR(1) p", "pval"),
    (("ar2_p", "ar2_pvalue"), "AR(2) p", "pval"),
    (("hansen_j_p", "hansen_p", "sargan_p"), "Hansen/Sargan p", "pval"),
    (("mills_lambda", "imr_lambda", "lambda_imr"), "逆米尔斯比 λ", "float"),
    (("spatial_rho",), "空间滞后 ρ", "float"),
    (("rho",), "相关系数 ρ", "float"),
    (("lambda_", "spatial_lambda"), "空间误差 λ", "float"),
    (("moran_i", "morans_i"), "Moran's I", "float"),
    (("moran_p", "morans_p"), "Moran p", "pval"),
    (("pseudo_r2", "prsquared"), "Pseudo R²", "float"),
    (("n_treated",), "处理单元", "int"),
    (("n_control", "n_donors"), "对照单元", "int"),
    (("pre_rmspe", "rmspe_pre", "rmspe"), "前处理 RMSPE", "float"),
    (("post_rmspe", "rmspe_post"), "后处理 RMSPE", "float"),
    (("max_abs_diff", "max_smd"), "最大平衡差", "float"),
    (("n_instruments",), "工具变量数", "int"),
    (("n_units", "n_entities", "n_groups"), "个体数", "int"),
    (("n_periods", "n_time"), "时期数", "int"),
)

_BACON_TYPE_SLUGS: dict[str, tuple[int, str]] = {
    "treated vs untreated": (0, "treated_vs_untreated"),
    "treated vs never treated": (0, "treated_vs_untreated"),
    "treated vs never-treated": (0, "treated_vs_untreated"),
    "earlier vs later treated": (1, "earlier_vs_later"),
    "earlier vs later": (1, "earlier_vs_later"),
    "earlier treated vs later control": (1, "earlier_vs_later"),
    "later vs earlier treated": (2, "later_vs_earlier"),
    "later vs earlier": (2, "later_vs_earlier"),
    "later treated vs earlier control": (2, "later_vs_earlier"),
    "treated vs already treated": (3, "treated_vs_already_treated"),
    "treated vs always treated": (3, "treated_vs_already_treated"),
    "always treated": (3, "treated_vs_already_treated"),
}


def _finite_num(v: Any) -> float | None:
    if isinstance(v, bool) or getattr(type(v), "__name__", "") == "bool_":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _safe_nonneg_int(v: Any) -> int | None:
    if v is None or isinstance(v, bool) or getattr(type(v), "__name__", "") == "bool_":
        return None
    if hasattr(v, "item") and not isinstance(v, (str, bytes, dict, list, tuple)):
        try:
            v = v.item()
        except Exception:
            return None
    if isinstance(v, bool):
        return None
    if type(v) is int:
        return v if 0 <= v <= _MAX_SAFE_INT else None
    if type(v) is float and math.isfinite(v) and v.is_integer():
        iv = int(v)
        return iv if 0 <= iv <= _MAX_SAFE_INT else None
    return None


def _strict_pos_int(value: Any, field: str) -> int:
    if isinstance(value, bool):
        raise EngineError("INVALID_RESULT_FILE", f"{field} 不能是布尔值。", field=field)
    if hasattr(value, "item") and not isinstance(value, (str, bytes)):
        value = value.item()
    if type(value) is not int:
        raise EngineError("INVALID_RESULT_FILE", f"{field} 必须是整数。", field=field)
    if not 1 <= value <= _MAX_SAFE_INT:
        raise EngineError("INVALID_RESULT_FILE", f"{field} 必须是正安全整数。", field=field)
    return value


def _validate_structured_panel(panel: Any, nobs: int) -> dict[str, int] | None:
    if panel is None:
        return None
    if not isinstance(panel, Mapping) or not panel or not set(panel.keys()).issubset({"entities", "periods"}):
        raise EngineError("INVALID_ARGUMENT", "panel 必须是仅包含正整数键 entities/periods 的非空映射。", field="panel")
    out: dict[str, int] = {}
    if "entities" in panel:
        ent_n = _strict_pos_int(panel["entities"], "panel.entities")
        if ent_n > nobs:
            raise EngineError("INVALID_RESULT_FILE", f"panel.entities({ent_n}) 不能超过模型样本数 nobs({nobs})。", field="panel")
        out["entities"] = ent_n
    if "periods" in panel:
        out["periods"] = _strict_pos_int(panel["periods"], "panel.periods")
    return out


def _format_key_stat(val: float, kind: str) -> str:
    if kind == "int" and float(val).is_integer():
        return str(int(val))
    if kind == "pval":
        if 0.0 <= val < 0.0001:
            return "<0.0001"
        return f"{val:.4f}"
    return f"{val:.4g}"


def _extract_statspai_key_stats(r: Any, info: dict[str, Any]) -> list[dict[str, Any]]:
    diag = getattr(r, "diagnostics", None)
    diag_dict = diag if isinstance(diag, dict) else {}
    out: list[dict[str, Any]] = []
    seen_labels: set[str] = set()
    sp_param = str(info.get("spatial_param") or getattr(r, "spatial_param", None) or "").strip().lower()
    sp_val = _finite_num(info.get("spatial_param_value", getattr(r, "spatial_param_value", None)))
    if sp_val is not None and sp_param in ("rho", "lambda"):
        sp_label = "空间滞后 ρ" if sp_param == "rho" else "空间误差 λ"
        out.append({"label": sp_label, "value": _format_key_stat(sp_val, "float")})
        seen_labels.add(sp_label)
    for keys, label, kind in _STATSPAI_KEY_STATS_SPEC:
        if len(out) >= 6:
            break
        if label in seen_labels:
            continue
        raw: Any = None
        for k in keys:
            if k in info and info[k] is not None:
                raw = info[k]
                break
            if k in diag_dict and diag_dict[k] is not None:
                raw = diag_dict[k]
                break
            attr_v = getattr(r, k, None)
            if attr_v is not None:
                raw = attr_v
                break
        if raw is None or isinstance(raw, bool):
            continue
        num = _finite_num(raw)
        if num is None:
            continue
        out.append({"label": label, "value": _format_key_stat(num, kind)})
        seen_labels.add(label)
    if len(out) < 6 and "对数似然" not in seen_labels:
        ll_raw = diag_dict.get("Log-Likelihood", info.get("loglik", getattr(r, "log_likelihood", getattr(r, "llf", None))))
        ll_num = _finite_num(ll_raw) if not isinstance(ll_raw, bool) else None
        if ll_num is not None:
            out.append({"label": "对数似然", "value": _format_key_stat(ll_num, "float")})
    return out


def _is_fama_macbeth(r: Any, info: dict[str, Any]) -> bool:
    tokens = " ".join(
        str(v).lower()
        for v in (info.get("model_type"), info.get("method"), info.get("vcov_type"), getattr(r, "method", None))
        if isinstance(v, str)
    )
    return "fama-macbeth" in tokens or "fama_macbeth" in tokens or "fama macbeth" in tokens


def _extract_fama_macbeth_extras(
    r: Any,
    info: dict[str, Any],
    dinfo: dict[str, Any],
    nobs: int | None,
) -> tuple[dict[str, int] | None, list[dict[str, Any]]]:
    """为 StatsPAI Fama-MacBeth 提取 panel（periods/entities）与全精度 extra.key_stats。"""
    if not _is_fama_macbeth(r, info):
        return None, []
    period_coefs = info.get("period_coefs")
    n_periods = _safe_nonneg_int(info.get("n_periods"))
    if (n_periods is None or n_periods <= 0) and period_coefs is not None and hasattr(period_coefs, "__len__"):
        try:
            cand_p = _safe_nonneg_int(len(period_coefs))
            if cand_p and cand_p > 0:
                n_periods = cand_p
        except Exception:
            n_periods = None

    cs_n: int | None = None
    for src in (info, dinfo):
        for key in ("n_entities", "n_units", "cross_section_n"):
            cand = _safe_nonneg_int(src.get(key))
            if cand and cand > 0 and (nobs is None or cand <= nobs):
                cs_n = cand
                break
        if cs_n is not None:
            break
    if cs_n is None and period_coefs is not None:
        raw_nobs_col: Any = None
        if hasattr(period_coefs, "columns") and "nobs" in period_coefs.columns:
            raw_nobs_col = period_coefs["nobs"]
        elif isinstance(period_coefs, Mapping) and "nobs" in period_coefs:
            raw_nobs_col = period_coefs["nobs"]
        if raw_nobs_col is not None:
            try:
                vals = raw_nobs_col.tolist() if hasattr(raw_nobs_col, "tolist") else list(raw_nobs_col)
                counts = [c for c in (_safe_nonneg_int(v) for v in vals) if c is not None and c > 0]
                if counts:
                    cand_cs = max(counts)
                    if nobs is None or cand_cs <= nobs:
                        cs_n = cand_cs
            except Exception:
                cs_n = None

    panel: dict[str, int] = {}
    if cs_n is not None and cs_n > 0:
        panel["entities"] = cs_n
    if n_periods is not None and n_periods > 0:
        panel["periods"] = n_periods

    fm_stats: list[dict[str, Any]] = []
    if n_periods is not None and n_periods > 0:
        fm_stats.append({"key": "n_periods", "label": "时期数", "value": str(n_periods), "numeric": int(n_periods)})
    if cs_n is not None and cs_n > 0:
        fm_stats.append({"key": "n_entities", "label": "截面数", "value": str(cs_n), "numeric": int(cs_n)})
    avg_r2 = _finite_num(info.get("avg_r2"))
    if avg_r2 is not None:
        fm_stats.append({"key": "avg_r2", "label": "平均 R²", "value": f"{avg_r2:.4f}", "numeric": avg_r2})
    lags = _safe_nonneg_int(info.get("lags"))
    if lags is not None:
        fm_stats.append({"key": "newey_west_lags", "label": "Newey-West 滞后阶", "value": str(lags), "numeric": int(lags)})
    return (panel or None), fm_stats


def _bacon_group_slug(raw_type: str, idx: int) -> tuple[int, str]:
    norm = " ".join(raw_type.strip().lower().split())
    if norm in _BACON_TYPE_SLUGS:
        return _BACON_TYPE_SLUGS[norm]
    slug = re.sub(r"[^a-z0-9]+", "_", norm).strip("_") or f"group_{idx}"
    return (10, slug)


def _records_from_table_or_list(obj: Any) -> list[dict[str, Any]]:
    if obj is None or callable(obj):
        return []
    if hasattr(obj, "to_dict") and hasattr(obj, "columns"):
        try:
            recs = obj.to_dict(orient="records")
            return [dict(row) for row in recs if isinstance(row, Mapping)]
        except Exception:
            return []
    if isinstance(obj, list):
        return [dict(row) for row in obj if isinstance(row, Mapping)]
    return []


def _is_bacon_result(r: Any, to_dict_val: dict[str, Any] | None) -> bool:
    if type(r).__name__ == "BaconDecompositionResult":
        return True
    beta = _finite_num(getattr(r, "beta_twfe", None))
    if beta is None and isinstance(to_dict_val, dict):
        beta = _finite_num(to_dict_val.get("beta_twfe"))
    if beta is None:
        return False
    has_groups = (
        getattr(r, "by_type", None) is not None
        or getattr(r, "decomposition", None) is not None
        or (isinstance(to_dict_val, dict) and ("by_type" in to_dict_val or "decomposition" in to_dict_val))
    )
    return has_groups


def _extract_bacon_decomposition(
    r: Any,
    to_dict_val: dict[str, Any] | None,
) -> tuple[
    tuple[list[str], list[Any], list[Any], list[Any], list[Any], list[Any], list[Any]],
    dict[str, Any],
    list[dict[str, Any]],
    int | None,
] | None:
    """将 BaconDecompositionResult 展开为具名项（beta_twfe + 各比较组估计与权重）。"""
    if not _is_bacon_result(r, to_dict_val):
        return None
    td = to_dict_val if isinstance(to_dict_val, dict) else {}
    beta_twfe = _finite_num(getattr(r, "beta_twfe", td.get("beta_twfe", getattr(r, "estimate", td.get("estimate")))))
    if beta_twfe is None:
        return None

    by_type_rows = _records_from_table_or_list(getattr(r, "by_type", None))
    if not by_type_rows:
        by_type_rows = _records_from_table_or_list(td.get("by_type"))
    if not by_type_rows:
        by_type_rows = _records_from_table_or_list(td.get("summary"))
    decomp_rows = _records_from_table_or_list(getattr(r, "decomposition", None)) or _records_from_table_or_list(td.get("decomposition"))

    grouped: list[tuple[int, str, dict[str, Any]]] = []
    for idx, row in enumerate(by_type_rows):
        raw_type = str(row.get("type") or row.get("comparison_type") or f"group_{idx}")
        prio, slug = _bacon_group_slug(raw_type, idx)
        grouped.append((prio, slug, row))
    grouped.sort(key=lambda item: (item[0], item[1]))

    names: list[str] = ["beta_twfe"]
    est: list[Any] = [beta_twfe]
    seen: set[str] = {"beta_twfe"}
    for _, slug, row in grouped:
        g_est = _finite_num(row.get("estimate"))
        g_w = _finite_num(row.get("weight"))
        for suffix, val in (("estimate", g_est), ("weight", g_w)):
            if val is None:
                continue
            term = f"{slug}_{suffix}"
            if term in seen:
                cnt = 2
                while f"{term}#{cnt}" in seen:
                    cnt += 1
                term = f"{term}#{cnt}"
            seen.add(term)
            names.append(term)
            est.append(val)

    k = len(names)
    nulls = [None] * k
    extracted = (names, est, list(nulls), list(nulls), list(nulls), list(nulls), list(nulls))

    weighted_sum = _finite_num(getattr(r, "weighted_sum", td.get("weighted_sum")))
    n_comparisons = _safe_nonneg_int(getattr(r, "n_comparisons", td.get("n_comparisons")))
    n_units = _safe_nonneg_int(getattr(r, "n_units", td.get("n_units")))
    neg_share = _finite_num(getattr(r, "negative_weight_share", td.get("negative_weight_share")))
    already_share = _finite_num(getattr(r, "already_treated_control_weight_share", td.get("already_treated_control_weight_share")))

    def _clean_rows(rows: list[dict[str, Any]], cap: int) -> list[dict[str, Any]]:
        cleaned: list[dict[str, Any]] = []
        for row in rows[:cap]:
            entry: dict[str, Any] = {}
            for rk, rv in row.items():
                if not isinstance(rk, str):
                    continue
                if rv is None or type(rv) is bool or type(rv) is str:
                    entry[rk] = rv
                elif (iv := _safe_nonneg_int(rv)) is not None and type(rv) is int:
                    entry[rk] = iv
                elif (fv := _finite_num(rv)) is not None:
                    entry[rk] = fv
                else:
                    entry[rk] = str(rv)
            cleaned.append(entry)
        return cleaned

    extra_bacon: dict[str, Any] = {
        "beta_twfe": beta_twfe,
        "weighted_sum": weighted_sum,
        "n_comparisons": n_comparisons,
        "n_units": n_units,
        "negative_weight_share": neg_share,
        "already_treated_control_weight_share": already_share,
        "by_type": _clean_rows(by_type_rows, 32),
        "decomposition": _clean_rows(decomp_rows, 200),
    }

    bacon_stats: list[dict[str, Any]] = []
    if weighted_sum is not None:
        bacon_stats.append({"key": "weighted_sum", "label": "加权分解和", "value": f"{weighted_sum:.4g}", "numeric": weighted_sum})
    if n_comparisons is not None:
        bacon_stats.append({"key": "n_comparisons", "label": "2×2 比较组数", "value": str(n_comparisons), "numeric": int(n_comparisons)})
    if already_share is not None:
        bacon_stats.append({"key": "already_treated_control_weight_share", "label": "禁忌比较权重", "value": f"{already_share:.4f}", "numeric": already_share})
    if neg_share is not None:
        bacon_stats.append({"key": "negative_weight_share", "label": "负权重占比", "value": f"{neg_share:.4f}", "numeric": neg_share})
    if n_units is not None and n_units > 0:
        bacon_stats.append({"key": "n_units", "label": "个体数", "value": str(n_units), "numeric": int(n_units)})

    return extracted, extra_bacon, bacon_stats, (n_units if n_units and n_units > 0 else None)
