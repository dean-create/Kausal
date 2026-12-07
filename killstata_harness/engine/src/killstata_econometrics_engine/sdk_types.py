"""高层计量 SDK 返回容器与通用数值健全性检查；零科学计算顶层导入。"""
from __future__ import annotations

import csv
from dataclasses import dataclass, field
import importlib
import json
import math
import os
from pathlib import Path
from typing import Any

from .errors import EngineError

__all__ = ["EconometricResult", "check_result_sanity"]


def _is_real_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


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
    sample_mask: list[bool] | None
    converged: bool = True
    fixed_effects: list[str] = field(default_factory=list)
    clusters: dict[str, Any] = field(
        default_factory=lambda: {"variables": [], "counts": {}, "note": "非聚类标准误"}
    )
    vcov_matrix: list[list[float | None]] | None = None
    vcov_type: str | None = None
    df: dict[str, float | int | None] = field(default_factory=dict)
    r2: float | None = None
    r2_within: float | None = None
    diagnostics: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    model: Any = None
    extra: dict[str, Any] = field(default_factory=dict)
    cross_check_report: dict[str, Any] | None = None
    _verify_context: dict[str, Any] = field(default_factory=dict, repr=False)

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
        return {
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
            "extra": {
                "diagnostics": self.diagnostics,
                "warnings": list(self.warnings),
                **self.extra,
            },
        }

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
