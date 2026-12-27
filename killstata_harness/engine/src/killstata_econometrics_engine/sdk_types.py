"""高层计量 SDK 返回容器与通用数值健全性检查；零科学计算顶层导入。"""
from __future__ import annotations

import csv
from dataclasses import dataclass, field
import importlib
import json
import math
import numbers
import os
from pathlib import Path
from typing import Any

from .errors import EngineError

__all__ = ["EconometricResult", "check_result_sanity"]


def _is_real_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _finite_scalar(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if hasattr(value, "item") and not isinstance(value, (str, bytes, dict, list, tuple)):
        try:
            value = value.item()
        except Exception:
            return None
    if _is_real_number(value):
        num = float(value)
        if math.isfinite(num):
            return num
    return None


def _format_diag_stat(val: float, kind: str) -> str:
    if kind == "pval":
        if 0.0 <= val < 0.0001:
            return "<0.0001"
        return f"{val:.4f}"
    return f"{val:.4g}"


def _extract_diagnostic_key_stats(diagnostics: dict[str, Any]) -> list[dict[str, Any]]:
    """将常见标量核心检验统计量提升为对齐 save_result/regtable 契约的 key_stats 列表。"""
    if not isinstance(diagnostics, dict) or not diagnostics:
        return []
    out: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    def _add(key: str, label: str, raw: Any, kind: str = "float") -> None:
        if key in seen_keys:
            return
        num = _finite_scalar(raw)
        if num is None:
            return
        seen_keys.add(key)
        out.append({"key": key, "label": label, "value": _format_diag_stat(num, kind), "numeric": num})

    fs = diagnostics.get("first_stage")
    if isinstance(fs, dict):
        _add("first_stage_f", "第一阶段 F", fs.get("f_stat"))
        _add("kp_rk_wald_f", "KP rk Wald F", fs.get("kp_rk_wald_f"))
        sub_entries = [(str(k), v) for k, v in fs.items() if isinstance(v, dict)]
        multi = len(sub_entries) > 1
        for col, entry in sub_entries:
            suffix = f" ({col})" if multi else ""
            f_key = f"first_stage_f_{col}" if multi and "first_stage_f" in seen_keys else "first_stage_f"
            _add(f_key, f"第一阶段 F{suffix}", entry.get("f_stat"))
            kp_key = f"kp_rk_wald_f_{col}" if multi and "kp_rk_wald_f" in seen_keys else "kp_rk_wald_f"
            _add(kp_key, f"KP rk Wald F{suffix}", entry.get("kp_rk_wald_f"))

    for block_key, stat_key, stat_label, p_key, p_label in (
        ("endogeneity", "endogeneity_stat", "内生性检验", "endogeneity_p", "内生性检验 p"),
        ("overidentification", "overidentification_stat", "过度识别检验", "overidentification_p", "过度识别 p"),
        ("hausman", "hausman_stat", "Hausman χ²", "hausman_p", "Hausman p"),
    ):
        blk = diagnostics.get(block_key)
        if isinstance(blk, dict) and blk.get("applicable") is not False:
            _add(stat_key, stat_label, blk.get("statistic"))
            _add(p_key, p_label, blk.get("p_value"), "pval")

    pt = diagnostics.get("pretrend_wald")
    if isinstance(pt, dict) and pt.get("applicable") is not False:
        _add("pretrend_wald_f", "平行趋势 F", pt.get("f_stat", pt.get("statistic")))
        _add("pretrend_wald_p", "平行趋势 p", pt.get("p_value", pt.get("f_pval")), "pval")

    return out


def _merge_key_stats(existing: Any, auto_items: list[dict[str, Any]]) -> Any:
    if not auto_items:
        return existing
    if existing is None:
        return auto_items
    if isinstance(existing, list):
        merged = list(existing)
        seen_labels = {
            str(item.get("label")).strip()
            for item in merged
            if isinstance(item, dict) and isinstance(item.get("label"), str) and item["label"].strip()
        }
        seen_keys = {
            str(item.get("key")).strip()
            for item in merged
            if isinstance(item, dict) and isinstance(item.get("key"), str) and item["key"].strip()
        }
        for item in auto_items:
            if item["label"] in seen_labels or item["key"] in seen_keys:
                continue
            merged.append(item)
            seen_labels.add(item["label"])
            seen_keys.add(item["key"])
        return merged
    if isinstance(existing, dict):
        merged_d = dict(existing)
        for item in auto_items:
            if item["key"] not in merged_d:
                merged_d[item["key"]] = item["numeric"]
        return merged_d
    return existing


def _extract_linearmodels_panel(lm_fit: Any) -> dict[str, int] | None:
    """从 linearmodels 面板拟合结果提取安全正整数实体数（对齐 save_result/result_schema panel.entities 契约）。"""
    info = getattr(lm_fit, "entity_info", None)
    if info is None:
        return None
    try:
        raw = info["total"]
    except (KeyError, TypeError, IndexError):
        return None
    if isinstance(raw, bool):
        return None
    if hasattr(raw, "item") and not isinstance(raw, (str, bytes, dict, list, tuple)):
        try:
            raw = raw.item()
        except Exception:
            return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    fval = float(raw)
    if not math.isfinite(fval) or not fval.is_integer():
        return None
    n = int(fval)
    if not (1 <= n <= 2**53 - 1):
        return None
    return {"entities": n}


def _compute_hausman_test(diff_b: Any, fe_cov: Any, re_cov: Any) -> dict[str, Any]:
    """经典 Hausman 检验：近零浮点负特征值按满秩广义逆保留完整自由度，仅真正非正定时退化 PSD 投影。"""
    import numpy as np
    from scipy.stats import chi2

    d = np.asarray(diff_b, dtype=np.float64)
    v_fe = np.asarray(fe_cov, dtype=np.float64)
    v_re = np.asarray(re_cov, dtype=np.float64)
    if d.size == 0 or not (np.all(np.isfinite(d)) and np.all(np.isfinite(v_fe)) and np.all(np.isfinite(v_re))):
        return {"applicable": False, "statistic": None, "df": 0, "p_value": None, "reason": "V_FE - V_RE 非有限或为空"}
    v_diff = 0.5 * ((v_fe - v_re) + (v_fe - v_re).T)
    raw_eigs = np.linalg.eigvalsh(v_diff)
    raw_min_eig = float(raw_eigs[0]) if raw_eigs.size else 0.0

    scale = np.sqrt(np.maximum.reduce([np.abs(np.diag(v_fe)), np.abs(np.diag(v_re)), np.abs(np.diag(v_diff))]))
    scale = np.where(scale > 0.0, scale, 1.0)
    v_norm = v_diff / np.outer(scale, scale)
    d_norm = d / scale
    eigvals, eigvecs = np.linalg.eigh(v_norm)
    norm_min_eig = float(eigvals[0]) if eigvals.size else 0.0
    norm_max_eig = float(eigvals[-1]) if eigvals.size else 0.0
    norm_abs_max = float(np.max(np.abs(eigvals))) if eigvals.size else 0.0
    zero_tol = 1e-12 * max(1.0, norm_abs_max)

    pos = eigvals > zero_tol
    if not bool(pos.any()):
        return {
            "applicable": False,
            "statistic": None,
            "df": 0,
            "p_value": None,
            "min_eigenvalue": raw_min_eig,
            "reason": "V_FE - V_RE 非正定",
        }

    # 1. 严格正定：满秩经典统计量与 PSD 投影完全等价
    if bool(pos.all()):
        proj = eigvecs[:, pos].T @ d_norm
        h_stat = float(np.sum((proj * proj) / eigvals[pos]))
        h_df = int(pos.sum())
        return {
            "applicable": True,
            "statistic": h_stat,
            "df": h_df,
            "p_value": float(1.0 - chi2.cdf(h_stat, h_df)),
            "min_eigenvalue": raw_min_eig,
            "psd_projected": False,
        }

    # 2. 近零负特征值（严格无量纲比例判据，对 y 与各 x_j 单位缩放完全不变）：
    # pos.any() 已保证 norm_max_eig > zero_tol > 0，仅当 |norm_min_eig| < 1% * norm_max_eig 且 H >= 0 时按满秩经典广义逆报告
    if norm_min_eig > -1e-2 * norm_max_eig:
        nonzero = np.abs(eigvals) > zero_tol
        proj_full = eigvecs[:, nonzero].T @ d_norm
        h_classic = float(np.sum((proj_full * proj_full) / eigvals[nonzero]))
        h_df_full = int(nonzero.sum())
        if math.isfinite(h_classic) and h_classic >= 0.0 and h_df_full > 0:
            return {
                "applicable": True,
                "statistic": h_classic,
                "df": h_df_full,
                "p_value": float(1.0 - chi2.cdf(h_classic, h_df_full)),
                "min_eigenvalue": raw_min_eig,
                "psd_projected": False,
                "note": f"V_FE - V_RE 存在极小负特征值（min_eigenvalue={raw_min_eig:.3e}），按完整维度经典广义逆报告 Hausman 统计量。",
            }

    # 3. 真正非正定或经典二次型为负：退化为正特征子空间 PSD 投影并提示
    proj = eigvecs[:, pos].T @ d_norm
    h_psd = float(np.sum((proj * proj) / eigvals[pos]))
    h_df_psd = int(pos.sum())
    return {
        "applicable": True,
        "statistic": h_psd,
        "df": h_df_psd,
        "p_value": float(1.0 - chi2.cdf(h_psd, h_df_psd)),
        "min_eigenvalue": raw_min_eig,
        "psd_projected": True,
        "note": f"V_FE - V_RE 非正定（min_eigenvalue={raw_min_eig:.3e}），已退化为正特征子空间 PSD 投影（df={h_df_psd}/{len(d)}）。",
    }


def check_result_sanity(
    *,
    terms: list[str],
    estimates: list[float],
    std_errors: list[float | None],
    p_values: list[float | None],
    ci_low: list[float | None],
    ci_high: list[float | None],
    nobs: int,
    converged: bool = True,
    max_rows: int | None = None,
) -> dict[str, Any]:
    """通用数学健全性门禁（M1 内置，供 L1/L2/L3 与 dual_verify 复用）。"""
    issues: list[str] = []
    k = len(terms)
    if k == 0:
        issues.append("terms 不能为空")
    for label, vec in (
        ("estimates", estimates),
        ("std_errors", std_errors),
        ("p_values", p_values),
        ("ci_low", ci_low),
        ("ci_high", ci_high),
    ):
        if len(vec) != k:
            issues.append(f"{label} 长度({len(vec)})与 terms({k}) 不一致")
    if type(nobs) is not int or nobs <= 0:
        issues.append("nobs 必须是正整数")
    elif max_rows is not None and nobs > max_rows:
        issues.append(f"nobs({nobs}) 超过有效输入样本行数({max_rows})")
    if not converged:
        issues.append("模型优化器未收敛 (converged=False)")

    if not issues:
        has_positive_se = any(
            s is not None and _is_real_number(s) and math.isfinite(float(s)) and float(s) > 0.0
            for s in std_errors
        )
        for i, term in enumerate(terms):
            est = estimates[i]
            se = std_errors[i]
            pv = p_values[i]
            lo = ci_low[i]
            hi = ci_high[i]
            est_ok = _is_real_number(est) and math.isfinite(float(est))
            if not est_ok:
                issues.append(f"{term}: estimate 非有限")
            # 事件研究基准期归一化项（estimate==0 且 se==0）允许在存在其他正 SE 估计项时通过
            is_normalized_ref = (
                est_ok
                and float(est) == 0.0
                and se is not None
                and _is_real_number(se)
                and float(se) == 0.0
                and has_positive_se
                and (lo is None or (_is_real_number(lo) and float(lo) == 0.0))
                and (hi is None or (_is_real_number(hi) and float(hi) == 0.0))
            )
            if se is not None and not is_normalized_ref:
                if not _is_real_number(se) or not math.isfinite(float(se)) or float(se) <= 0.0:
                    issues.append(f"{term}: std_error 必须严格大于 0 且有限 (实际={se})")
            if pv is not None:
                if not _is_real_number(pv) or not math.isfinite(float(pv)) or not (0.0 <= float(pv) <= 1.0):
                    issues.append(f"{term}: p_value 超出 [0, 1] (实际={pv})")
            if lo is not None and hi is not None and est_ok:
                if not (_is_real_number(lo) and _is_real_number(hi)):
                    issues.append(f"{term}: 置信区间边界非数值")
                else:
                    lo_f, hi_f, est_f = float(lo), float(hi), float(est)
                    if not (math.isfinite(lo_f) and math.isfinite(hi_f) and lo_f <= est_f <= hi_f):
                        issues.append(f"{term}: 置信区间 [{lo_f}, {hi_f}] 未包含点估计 {est_f}")
    return {"passed": len(issues) == 0, "issues": issues}


@dataclass
class EconometricResult:
    """高内聚计量估计结果容器；兼容原生模型保存与结构化交叉核验。"""

    method: str
    estimand: str
    library: str
    library_version: str
    model_class: str
    dependent: str | None
    terms: list[str]
    estimates: list[float]
    std_errors: list[float | None]
    t_stats: list[float | None]
    p_values: list[float | None]
    ci_low: list[float | None]
    ci_high: list[float | None]
    nobs: int
    sample_mask: list[bool] | None = field(repr=False)
    converged: bool = True
    fixed_effects: list[str] = field(default_factory=list)
    clusters: dict[str, Any] = field(
        default_factory=lambda: {"variables": [], "counts": {}, "note": "非聚类标准误"}
    )
    vcov_matrix: list[list[float | None]] | None = field(default=None, repr=False)
    vcov_type: str | None = None
    df: dict[str, float | int | None] = field(default_factory=dict)
    r2: float | None = None
    r2_within: float | None = None
    diagnostics: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    model: Any = None
    extra: dict[str, Any] = field(default_factory=dict)
    panel: dict[str, Any] | None = None
    cross_check_report: dict[str, Any] | None = None
    _verify_context: dict[str, Any] = field(default_factory=dict, repr=False)

    @property
    def n_clusters(self) -> int | None:
        """返回有效聚类数（单聚类为聚类组数，多维聚类取最小聚类数，非聚类返回 None）；保留 clusters 字典结构不变。"""
        if not isinstance(self.clusters, dict):
            return None
        counts = self.clusters.get("counts")
        if not isinstance(counts, dict) or not counts:
            return None
        vals: list[int] = []
        for raw in counts.values():
            if isinstance(raw, bool):
                continue
            if isinstance(raw, numbers.Integral):
                iv = int(raw)
                if iv > 0:
                    vals.append(iv)
            elif isinstance(raw, numbers.Real):
                fv = float(raw)
                if math.isfinite(fv) and fv.is_integer() and fv > 0:
                    vals.append(int(fv))
        return min(vals) if vals else None

    def tidy(self):
        import pandas as pd

        return pd.DataFrame(
            {
                "term": list(self.terms),
                "estimate": list(self.estimates),
                "std_error": list(self.std_errors),
                "t_stat": list(self.t_stats),
                "p_value": list(self.p_values),
                "ci_low": list(self.ci_low),
                "ci_high": list(self.ci_high),
            }
        )

    def sanity(self, *, max_rows: int | None = None) -> dict[str, Any]:
        return check_result_sanity(
            terms=self.terms,
            estimates=self.estimates,
            std_errors=self.std_errors,
            p_values=self.p_values,
            ci_low=self.ci_low,
            ci_high=self.ci_high,
            nobs=self.nobs,
            converged=self.converged,
            max_rows=max_rows,
        )

    def to_structured_kwargs(self) -> dict[str, Any]:
        c_dict = dict(self.clusters) if isinstance(self.clusters, dict) else {}
        c_vars = list(c_dict.get("variables") or [])
        c_counts = dict(c_dict.get("counts") or {})
        c_note = c_dict.get("note")
        valid_mask = (
            [bool(v) for v in self.sample_mask]
            if self.sample_mask is not None and sum(bool(v) for v in self.sample_mask) == int(self.nobs)
            else None
        )
        extra_out: dict[str, Any] = {
            "diagnostics": self.diagnostics,
            "warnings": list(self.warnings),
            **self.extra,
        }
        auto_ks = _extract_diagnostic_key_stats(self.diagnostics)
        if auto_ks:
            merged_ks = _merge_key_stats(extra_out.get("key_stats"), auto_ks)
            if merged_ks is not None:
                extra_out["key_stats"] = merged_ks
        out: dict[str, Any] = {
            "terms": list(self.terms),
            "estimates": list(self.estimates),
            "std_errors": list(self.std_errors),
            "t_stats": list(self.t_stats),
            "ci_low": list(self.ci_low),
            "ci_high": list(self.ci_high),
            "p_values": list(self.p_values),
            "nobs": int(self.nobs),
            "sample_mask": valid_mask,
            "converged": bool(self.converged),
            "library": self.library,
            "library_version": self.library_version,
            "model_class": self.model_class,
            "method": self.method,
            "estimand": self.estimand,
            "dependent": self.dependent,
            "fixed_effects": list(self.fixed_effects),
            "clusters": {
                "variables": c_vars,
                "counts": c_counts,
                "note": c_note,
            },
            "vcov_type": self.vcov_type,
            "vcov_matrix": self.vcov_matrix,
            "df": dict(self.df),
            "r2": self.r2,
            "r2_within": self.r2_within,
            "extra": extra_out,
        }
        if self.panel:
            out["panel"] = dict(self.panel)
        return out

    def save(
        self,
        path: str | os.PathLike[str],
        *,
        data: Any = None,
        label: str | None = None,
        csv_table: bool = True,
    ) -> dict[str, Any]:
        _sr = importlib.import_module(".save_result", package=__package__)
        kwargs = self.to_structured_kwargs()
        if data is not None:
            mask = kwargs.get("sample_mask")
            if mask is None or len(mask) != len(data):
                kwargs["sample_mask"] = None
        return _sr.save_structured_result(
            path=path,
            label=label,
            csv_table=csv_table,
            **kwargs,
        )

    def save_summary(
        self,
        path: str | os.PathLike[str],
        *,
        label: str | None = None,
        csv_table: bool = True,
    ) -> dict[str, Any]:
        check = self.sanity()
        if not check["passed"]:
            raise EngineError(
                "INVALID_RESULT_FILE",
                "结果未通过数值健全性门禁：" + "；".join(check["issues"]),
                field="result",
            )
        payload: dict[str, Any] = {
            "schema": "killstata_sdk_summary",
            "version": 1,
            "method": self.method,
            "estimand": self.estimand,
            "library": self.library,
            "library_version": self.library_version,
            "model_class": self.model_class,
            "dependent": self.dependent,
            "label": label,
            "nobs": int(self.nobs),
            "sample_mask": None if self.sample_mask is None else list(self.sample_mask),
            "converged": bool(self.converged),
            "fixed_effects": list(self.fixed_effects),
            "clusters": dict(self.clusters),
            "vcov_type": self.vcov_type,
            "df": dict(self.df),
            "r2": self.r2,
            "r2_within": self.r2_within,
            "coefficients": {
                "names": list(self.terms),
                "estimate": list(self.estimates),
                "std_error": list(self.std_errors),
                "t": list(self.t_stats),
                "p": list(self.p_values),
                "ci_low": list(self.ci_low),
                "ci_high": list(self.ci_high),
            },
            "diagnostics": self.diagnostics,
            "warnings": list(self.warnings),
            "extra": self.extra,
        }
        try:
            raw = (json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False, sort_keys=True) + "\n").encode("utf-8")
        except (TypeError, ValueError, UnicodeEncodeError) as error:
            raise EngineError("INVALID_RESULT_FILE", "摘要不能序列化为有限 UTF-8 JSON。", field="json") from error
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_name(out.name + ".tmp")
        tmp.write_bytes(raw)
        os.replace(tmp, out)
        if csv_table:
            with open(out.with_suffix(".csv"), "w", newline="", encoding="utf-8") as fh:
                writer = csv.writer(fh, lineterminator="\n")
                writer.writerow(["term", "estimate", "std_error", "t", "p", "ci_low", "ci_high"])
                for i, name in enumerate(self.terms):
                    row = [name]
                    for vec in (self.estimates, self.std_errors, self.t_stats, self.p_values, self.ci_low, self.ci_high):
                        val = vec[i]
                        row.append("" if val is None else repr(val))
                    writer.writerow(row)
        return payload

    def cross_check(self, data: Any = None, *, tol: float = 1e-6) -> dict[str, Any]:
        from .sdk_econometrics import dual_verify

        return dual_verify(self, data=data, tol=tol)
