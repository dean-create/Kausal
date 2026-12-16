"""声明式顶刊绘图快照协议（kausal_plot_spec@1）与离群断轴检测。

顶层仅依赖 Python 标准库（严守 Guard 4 惰性导入约束），所有构造与校验均纯确定性、
拒绝 NaN/Inf/控制字符注入，并可直接附加到 save_result 结果 JSON 的 extra.plot_spec。
"""
from __future__ import annotations

from collections.abc import Sequence
import json
import math
import os
from pathlib import Path
import re
import tempfile
from typing import Any

__all__ = [
    "PLOT_SPEC_SCHEMA",
    "PLOT_SPEC_VERSION",
    "PLOT_SPEC_KINDS",
    "build_event_study_spec",
    "build_placebo_density_spec",
    "build_rdd_binscatter_spec",
    "build_scm_trajectory_spec",
    "validate_plot_spec",
    "attach_plot_spec",
    "save_plot_spec",
]

PLOT_SPEC_SCHEMA = "kausal_plot_spec"
PLOT_SPEC_VERSION = 1
PLOT_SPEC_KINDS = frozenset({"event_study", "placebo_density", "rdd_binscatter", "scm_trajectory"})

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_MAX_POINTS = 500
_MAX_DRAWS_SNAPSHOT = 200
_MAX_DRAWS_RAW = 200_000
_MAX_BINS = 200
_MAX_KDE_POINTS = 300


def _is_finite_num(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(float(value))


def _is_nonneg_int(value: Any) -> bool:
    return type(value) is int and value >= 0


def _to_finite_float(val: Any, field: str) -> float:
    if isinstance(val, bool) or type(val).__name__ == "bool_":
        raise ValueError(f"{field} 不能是布尔值。")
    try:
        fval = float(val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field} 必须是有限数值。") from exc
    if not math.isfinite(fval):
        raise ValueError(f"{field} 必须是有限数值。")
    return fval


def _clean_text(value: Any, field: str, max_len: int, *, required: bool = False) -> tuple[str | None, str | None]:
    if value is None:
        return (None, f"{field} 不能为空。") if required else (None, None)
    if not isinstance(value, str):
        return None, f"{field} 必须是字符串。"
    cleaned = _CONTROL_RE.sub(" ", value).strip()
    if not cleaned:
        return (None, f"{field} 不能为空字符串。") if required else (None, None)
    return cleaned[:max_len], None


def _opt_meta(raw: dict[str, Any], prefix: str = "") -> tuple[dict[str, str], str | None]:
    out: dict[str, str] = {}
    for key, limit in (("title", 160), ("subtitle", 200), ("xLabel", 120), ("yLabel", 120), ("note", 400)):
        val = raw.get(key)
        if val is None:
            continue
        cleaned, err = _clean_text(val, f"{prefix}{key}", limit)
        if err:
            return {}, err
        if cleaned:
            out[key] = cleaned
    return out, None


def _must_meta(title: str | None, subtitle: str | None, x_label: str | None, y_label: str | None, note: str | None) -> dict[str, str]:
    meta, err = _opt_meta({"title": title, "subtitle": subtitle, "xLabel": x_label, "yLabel": y_label, "note": note})
    if err:
        raise ValueError(err)
    return meta


def _quantile_sorted(sorted_vals: Sequence[float], q: float) -> float:
    n = len(sorted_vals)
    if n == 0:
        return 0.0
    if n == 1:
        return float(sorted_vals[0])
    pos = max(0.0, min(1.0, q)) * (n - 1)
    lo, hi = int(math.floor(pos)), int(math.ceil(pos))
    if lo == hi:
        return float(sorted_vals[lo])
    return float(sorted_vals[lo]) + (float(sorted_vals[hi]) - float(sorted_vals[lo])) * (pos - lo)


def _median(vals: Sequence[float]) -> float:
    return _quantile_sorted(sorted(vals), 0.5) if vals else 0.0


def _check_event_points(raw: Any, *, allow_snake: bool, sort_periods: bool) -> tuple[list[dict[str, Any]] | None, str | None]:
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)) or not (1 <= len(raw) <= _MAX_POINTS):
        return None, f"points 必须是非空序列，且点数在 1 至 {_MAX_POINTS} 之间。"
    pts: list[dict[str, Any]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            return None, f"points[{idx}] 必须是对象。"
        label, err = _clean_text(item.get("label"), f"points[{idx}].label", 80, required=True)
        if err or label is None:
            return None, err or f"points[{idx}].label 无效。"
        est, se = item.get("estimate"), item.get("se")
        if not _is_finite_num(est):
            return None, f"points[{idx}].estimate 必须是有限数值。"
        if not _is_finite_num(se) or float(se) < 0.0:
            return None, f"points[{idx}].se 必须是非负有限数值。"
        is_ref = item.get("isRef", item.get("is_ref", False) if allow_snake else False)
        if type(is_ref) is not bool:
            return None, f"points[{idx}].isRef 必须是布尔值。"
        row: dict[str, Any] = {"label": label, "estimate": float(est), "se": float(se)}
        if is_ref:
            row["isRef"] = True
        if item.get("period") is not None:
            if not _is_finite_num(item["period"]):
                return None, f"points[{idx}].period 必须是有限数值。"
            row["period"] = float(item["period"])
        pts.append(row)
    if sort_periods and all("period" in p for p in pts):
        pts.sort(key=lambda p: p["period"])
    return pts, None


def _check_fit_curve(raw: Any, field: str, *, allow_snake: bool, sort_x: bool) -> tuple[list[dict[str, float]] | None, str | None]:
    if raw is None:
        return None, None
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)) or not (2 <= len(raw) <= _MAX_POINTS):
        return None, f"{field} 必须是长度为 2 至 {_MAX_POINTS} 的序列。"
    out: list[dict[str, float]] = []
    for idx, pt in enumerate(raw):
        if not isinstance(pt, dict):
            return None, f"{field}[{idx}] 必须是对象。"
        x, y = pt.get("x"), pt.get("y")
        if not _is_finite_num(x) or not _is_finite_num(y):
            return None, f"{field}[{idx}] 的 x/y 必须是有限数值。"
        row: dict[str, float] = {"x": float(x), "y": float(y)}
        lo = pt.get("ciLow", pt.get("ci_low") if allow_snake else None)
        hi = pt.get("ciHigh", pt.get("ci_high") if allow_snake else None)
        if lo is not None or hi is not None:
            if not _is_finite_num(lo) or not _is_finite_num(hi) or float(lo) > float(hi):
                return None, f"{field}[{idx}] 的 ciLow/ciHigh 无效。"
            row["ciLow"], row["ciHigh"] = float(lo), float(hi)
        out.append(row)
    if sort_x:
        out.sort(key=lambda p: p["x"])
    return out, None


def _check_rd_bins(raw: Any, cutoff: float | None, *, infer_side: bool, sort_x: bool) -> tuple[list[dict[str, Any]] | None, str | None]:
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)) or not (1 <= len(raw) <= _MAX_POINTS):
        return None, f"rdBins 需提供 1 至 {_MAX_POINTS} 个分箱点。"
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            return None, f"rdBins[{idx}] 必须是对象。"
        x, y = item.get("x"), item.get("y")
        if not _is_finite_num(x) or not _is_finite_num(y):
            return None, f"rdBins[{idx}] 的 x/y 必须是有限数值。"
        xf, yf = float(x), float(y)
        side = item.get("side")
        if side is None and infer_side and cutoff is not None:
            side = "left" if xf < cutoff else "right"
        if side not in ("left", "right"):
            return None, f"rdBins[{idx}].side 必须是 'left' 或 'right'。"
        row: dict[str, Any] = {"x": xf, "y": yf, "side": side}
        if item.get("se") is not None:
            if not _is_finite_num(item["se"]) or float(item["se"]) < 0.0:
                return None, f"rdBins[{idx}].se 必须是非负有限数值。"
            row["se"] = float(item["se"])
        if item.get("n") is not None:
            if not _is_nonneg_int(item["n"]):
                return None, f"rdBins[{idx}].n 必须是非负整数。"
            row["n"] = int(item["n"])
        out.append(row)
    if sort_x:
        out.sort(key=lambda b: b["x"])
    return out, None


def _compute_kde(sorted_draws: list[float], grid: list[float], bw: float) -> list[dict[str, float]]:
    n = len(sorted_draws)
    inv_norm = 1.0 / (n * bw * math.sqrt(2.0 * math.pi))
    try:
        import numpy as np  # 延迟导入，避免顶层加载重型库

        arr = np.asarray(sorted_draws, dtype=np.float64)
        g = np.asarray(grid, dtype=np.float64)
        u = (g[:, None] - arr[None, :]) / bw
        dens = np.exp(-0.5 * u * u).sum(axis=1) * inv_norm
        return [{"x": float(gx), "y": float(gy)} for gx, gy in zip(g.tolist(), dens.tolist())]
    except Exception:
        inv_bw = 1.0 / bw
        return [
            {"x": float(gx), "y": float(sum(math.exp(-0.5 * ((gx - dx) * inv_bw) ** 2) for dx in sorted_draws) * inv_norm)}
            for gx in grid
        ]


def _downsample_draws(sorted_draws: list[float], max_len: int = _MAX_DRAWS_SNAPSHOT) -> list[float]:
    n = len(sorted_draws)
    if n <= max_len:
        return [float(x) for x in sorted_draws]
    denom = max_len - 1
    return [float(sorted_draws[int(round(i * (n - 1) / denom))]) for i in range(max_len)]


def build_event_study_spec(
    points: Sequence[dict[str, Any]],
    *,
    title: str | None = None,
    subtitle: str | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    """构造事件研究/系数图 kausal_plot_spec@1 快照。"""
    pts, err = _check_event_points(points, allow_snake=True, sort_periods=True)
    if err or pts is None:
        raise ValueError(err or "无效的 points。")
    meta = _must_meta(title, subtitle, x_label, y_label, note)
    return {"schema": PLOT_SPEC_SCHEMA, "version": PLOT_SPEC_VERSION, "kind": "event_study", **meta, "points": pts}


def build_placebo_density_spec(
    draws: Sequence[float],
    actual_effect: float,
    *,
    p_value: float | None = None,
    bins: int = 24,
    kde_points: int = 80,
    title: str | None = None,
    subtitle: str | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    """构造安慰剂检验直方图 + Silverman 高斯核密度 + 真实估计垂线快照。"""
    if isinstance(draws, (str, bytes)):
        raise ValueError("draws 必须是数值序列。")
    try:
        raw_list = list(draws)
    except TypeError as exc:
        raise ValueError("draws 必须是数值序列。") from exc
    n = len(raw_list)
    if n < 5 or n > _MAX_DRAWS_RAW:
        raise ValueError(f"draws 长度必须在 5 至 {_MAX_DRAWS_RAW} 之间。")
    clean_draws = [_to_finite_float(val, f"draws[{idx}]") for idx, val in enumerate(raw_list)]
    actual = _to_finite_float(actual_effect, "actual_effect")
    if p_value is not None:
        emp_p = _to_finite_float(p_value, "p_value")
        if not (0.0 <= emp_p <= 1.0):
            raise ValueError("p_value 必须是 [0, 1] 内的有限数值。")
    else:
        emp_p = sum(1 for x in clean_draws if abs(x) >= abs(actual)) / n
    if type(bins) is not int or not (4 <= bins <= 120):
        raise ValueError("bins 必须是 4 至 120 之间的整数。")
    if type(kde_points) is not int or not (10 <= kde_points <= 200):
        raise ValueError("kde_points 必须是 10 至 200 之间的整数。")
    meta = _must_meta(title, subtitle, x_label, y_label, note)

    sorted_draws = sorted(clean_draws)
    lo, hi = sorted_draws[0], sorted_draws[-1]
    if hi <= lo:
        pad = max(1e-3, abs(lo) * 0.1) if lo != 0.0 else 0.5
        lo, hi = lo - pad, hi + pad
    width = (hi - lo) / bins
    counts = [0] * bins
    for val in sorted_draws:
        counts[min(bins - 1, max(0, int((val - lo) / width)))] += 1
    bin_list = [
        {"x0": float(lo + i * width), "x1": float(lo + (i + 1) * width), "density": float(counts[i] / (n * width)), "count": int(counts[i])}
        for i in range(bins)
    ]

    mean = sum(sorted_draws) / n
    sd = math.sqrt(max(0.0, sum((x - mean) ** 2 for x in sorted_draws) / max(1, n - 1)))
    iqr_scale = (_quantile_sorted(sorted_draws, 0.75) - _quantile_sorted(sorted_draws, 0.25)) / 1.34898
    sigma = min(sd, iqr_scale) if (sd > 0.0 and iqr_scale > 0.0) else max(sd, iqr_scale)
    bw = max(0.9 * sigma * (n ** (-0.2)) if sigma > 0.0 else max(1e-3, (hi - lo) * 0.08), (hi - lo) * 1e-4, 1e-9)
    grid_lo, grid_hi = lo - 1.5 * bw, hi + 1.5 * bw
    step = (grid_hi - grid_lo) / (kde_points - 1)
    kde_list = _compute_kde(sorted_draws, [grid_lo + i * step for i in range(kde_points)], bw)
    return {
        "schema": PLOT_SPEC_SCHEMA, "version": PLOT_SPEC_VERSION, "kind": "placebo_density", **meta,
        "actualEffect": actual, "pValue": emp_p, "draws": _downsample_draws(sorted_draws), "bins": bin_list, "kde": kde_list,
    }


def build_rdd_binscatter_spec(
    rd_bins: Sequence[dict[str, Any]],
    cutoff: float = 0.0,
    *,
    fit_left: Sequence[dict[str, Any]] | None = None,
    fit_right: Sequence[dict[str, Any]] | None = None,
    bandwidth: float | None = None,
    tau: float | None = None,
    tau_se: float | None = None,
    title: str | None = None,
    subtitle: str | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    """构造断点回归分箱散点 + 局部多项式拟合线与置信带快照。"""
    cut = _to_finite_float(cutoff, "cutoff")
    rb, err = _check_rd_bins(rd_bins, cut, infer_side=True, sort_x=True)
    if err or rb is None:
        raise ValueError(err or "rd_bins 无效。")
    spec: dict[str, Any] = {
        "schema": PLOT_SPEC_SCHEMA, "version": PLOT_SPEC_VERSION, "kind": "rdd_binscatter",
        **_must_meta(title, subtitle, x_label, y_label, note), "cutoff": cut, "rdBins": rb,
    }
    for key, raw in (("fitLeft", fit_left), ("fitRight", fit_right)):
        curve, cerr = _check_fit_curve(raw, key, allow_snake=True, sort_x=True)
        if cerr:
            raise ValueError(cerr)
        if curve is not None:
            spec[key] = curve
    for key, val, cond, msg in (
        ("bandwidth", bandwidth, lambda v: v > 0.0, "正有限数值"),
        ("tau", tau, lambda _v: True, "有限数值"),
        ("tauSe", tau_se, lambda v: v >= 0.0, "非负有限数值"),
    ):
        if val is not None:
            fval = _to_finite_float(val, key)
            if not cond(fval):
                raise ValueError(f"{key} 必须是{msg}。")
            spec[key] = fval
    return spec


def build_scm_trajectory_spec(
    periods: Sequence[float],
    treated: Sequence[float],
    synthetic: Sequence[float],
    treat_period: float,
    *,
    treated_label: str = "处理组",
    synthetic_label: str = "合成控制",
    title: str | None = None,
    subtitle: str | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    """构造合成控制法双轨迹对比快照，自动计算政策前 RMSPE 与政策后平均效应。"""
    for name, seq in (("periods", periods), ("treated", treated), ("synthetic", synthetic)):
        if isinstance(seq, (str, bytes)) or not isinstance(seq, Sequence):
            raise ValueError(f"{name} 必须是数值序列。")
    n = len(periods)
    if not (2 <= n <= _MAX_POINTS) or len(treated) != n or len(synthetic) != n:
        raise ValueError(f"periods/treated/synthetic 长度必须相等且在 2 至 {_MAX_POINTS} 之间。")
    t_period = _to_finite_float(treat_period, "treat_period")
    triples = sorted(
        (_to_finite_float(p, f"periods[{i}]"), _to_finite_float(tr, f"treated[{i}]"), _to_finite_float(sy, f"synthetic[{i}]"))
        for i, (p, tr, sy) in enumerate(zip(periods, treated, synthetic))
    )
    t_label, err = _clean_text(treated_label, "treated_label", 80, required=True)
    if err or not t_label:
        raise ValueError(err or "treated_label 无效。")
    s_label, err = _clean_text(synthetic_label, "synthetic_label", 80, required=True)
    if err or not s_label:
        raise ValueError(err or "synthetic_label 无效。")

    pre_gaps = [tr - sy for p, tr, sy in triples if p < t_period]
    post_gaps = [tr - sy for p, tr, sy in triples if p >= t_period]
    spec: dict[str, Any] = {
        "schema": PLOT_SPEC_SCHEMA, "version": PLOT_SPEC_VERSION, "kind": "scm_trajectory",
        **_must_meta(title, subtitle, x_label, y_label, note),
        "periods": [r[0] for r in triples], "treated": [r[1] for r in triples], "synthetic": [r[2] for r in triples],
        "treatPeriod": t_period, "treatedLabel": t_label, "syntheticLabel": s_label,
    }
    if pre_gaps:
        spec["preRmspe"] = math.sqrt(sum(g * g for g in pre_gaps) / len(pre_gaps))
    if post_gaps:
        spec["postGapMean"] = sum(post_gaps) / len(post_gaps)
    return spec


def validate_plot_spec(spec: Any) -> tuple[dict[str, Any] | None, str | None]:
    """严格校验并清洗 kausal_plot_spec@1 字典，返回 (clean_spec, None) 或 (None, error)。"""
    if not isinstance(spec, dict):
        return None, "plotSpec 必须是 JSON 对象。"
    if spec.get("schema") != PLOT_SPEC_SCHEMA:
        return None, f"plotSpec.schema 必须为 {PLOT_SPEC_SCHEMA!r}。"
    if type(spec.get("version")) is not int or spec.get("version") != PLOT_SPEC_VERSION:
        return None, f"plotSpec.version 必须为整数 {PLOT_SPEC_VERSION}。"
    kind = spec.get("kind")
    if not isinstance(kind, str) or kind not in PLOT_SPEC_KINDS:
        return None, f"不支持的 plotSpec.kind：{kind!r}。"

    meta, merr = _opt_meta(spec, "plotSpec.")
    if merr:
        return None, merr
    out: dict[str, Any] = {"schema": PLOT_SPEC_SCHEMA, "version": PLOT_SPEC_VERSION, "kind": kind, **meta}

    if kind == "event_study":
        raw_pts = spec.get("points")
        if not isinstance(raw_pts, list):
            return None, "event_study.points 必须是数组。"
        pts, err = _check_event_points(raw_pts, allow_snake=False, sort_periods=False)
        if err or pts is None:
            return None, err
        out["points"] = pts
        return out, None

    if kind == "placebo_density":
        actual = spec.get("actualEffect")
        if not _is_finite_num(actual):
            return None, "placebo_density.actualEffect 必须是有限数值。"
        out["actualEffect"] = float(actual)
        if spec.get("pValue") is not None:
            pv = spec["pValue"]
            if not _is_finite_num(pv) or not (0.0 <= float(pv) <= 1.0):
                return None, "placebo_density.pValue 必须在 [0, 1] 之间。"
            out["pValue"] = float(pv)
        if spec.get("draws") is not None:
            raw_d = spec["draws"]
            if not isinstance(raw_d, list) or len(raw_d) > _MAX_POINTS or not all(_is_finite_num(v) for v in raw_d):
                return None, f"placebo_density.draws 必须是长度不超过 {_MAX_POINTS} 的有限数值数组。"
            out["draws"] = [float(v) for v in raw_d]
        if spec.get("bins") is not None:
            raw_b = spec["bins"]
            if not isinstance(raw_b, list) or not (1 <= len(raw_b) <= _MAX_BINS):
                return None, f"placebo_density.bins 必须是 1 至 {_MAX_BINS} 个分箱。"
            bins_out: list[dict[str, Any]] = []
            for idx, b in enumerate(raw_b):
                if not isinstance(b, dict):
                    return None, f"placebo_density.bins[{idx}] 必须是对象。"
                x0, x1, dens, cnt = b.get("x0"), b.get("x1"), b.get("density"), b.get("count")
                if not (_is_finite_num(x0) and _is_finite_num(x1) and float(x0) < float(x1) and _is_finite_num(dens) and float(dens) >= 0.0 and _is_nonneg_int(cnt)):
                    return None, f"placebo_density.bins[{idx}] 数值无效。"
                bins_out.append({"x0": float(x0), "x1": float(x1), "density": float(dens), "count": int(cnt)})
            out["bins"] = bins_out
        if spec.get("kde") is not None:
            raw_k = spec["kde"]
            if not isinstance(raw_k, list) or not (2 <= len(raw_k) <= _MAX_KDE_POINTS):
                return None, f"placebo_density.kde 必须是 2 至 {_MAX_KDE_POINTS} 个点。"
            kde_out: list[dict[str, float]] = []
            for idx, kp in enumerate(raw_k):
                if not isinstance(kp, dict) or not (_is_finite_num(kp.get("x")) and _is_finite_num(kp.get("y")) and float(kp["y"]) >= 0.0):
                    return None, f"placebo_density.kde[{idx}] 坐标无效。"
                kde_out.append({"x": float(kp["x"]), "y": float(kp["y"])})
            out["kde"] = kde_out
        if "bins" not in out and "kde" not in out:
            return None, "placebo_density 至少需要提供有效的 bins 或 kde。"
        return out, None

    if kind == "rdd_binscatter":
        cut = spec.get("cutoff")
        if not _is_finite_num(cut):
            return None, "rdd_binscatter.cutoff 必须是有限数值。"
        if not isinstance(spec.get("rdBins"), list):
            return None, "rdd_binscatter.rdBins 必须是数组。"
        rb, err = _check_rd_bins(spec["rdBins"], float(cut), infer_side=False, sort_x=False)
        if err or rb is None:
            return None, err
        out["cutoff"], out["rdBins"] = float(cut), rb
        for fk in ("fitLeft", "fitRight"):
            raw_f = spec.get(fk)
            if raw_f is not None and not isinstance(raw_f, list):
                return None, f"rdd_binscatter.{fk} 必须是数组。"
            curve, err = _check_fit_curve(raw_f, f"rdd_binscatter.{fk}", allow_snake=False, sort_x=False)
            if err:
                return None, err
            if curve is not None:
                out[fk] = curve
        for k, cond, msg in (
            ("bandwidth", lambda v: v > 0.0, "正有限数值"),
            ("tau", lambda _v: True, "有限数值"),
            ("tauSe", lambda v: v >= 0.0, "非负有限数值"),
        ):
            if spec.get(k) is not None:
                if not _is_finite_num(spec[k]) or not cond(float(spec[k])):
                    return None, f"rdd_binscatter.{k} 必须是{msg}。"
                out[k] = float(spec[k])
        return out, None

    raw_p, raw_t, raw_s = spec.get("periods"), spec.get("treated"), spec.get("synthetic")
    if not (isinstance(raw_p, list) and isinstance(raw_t, list) and isinstance(raw_s, list)):
        return None, "scm_trajectory 需提供 periods、treated 与 synthetic 数组。"
    n = len(raw_p)
    if not (2 <= n <= _MAX_POINTS) or len(raw_t) != n or len(raw_s) != n:
        return None, f"scm_trajectory 序列长度必须一致且在 2 至 {_MAX_POINTS} 之间。"
    if not (all(_is_finite_num(v) for v in raw_p) and all(_is_finite_num(v) for v in raw_t) and all(_is_finite_num(v) for v in raw_s)):
        return None, "scm_trajectory 序列含非有限数值或布尔值。"
    if not _is_finite_num(spec.get("treatPeriod")):
        return None, "scm_trajectory.treatPeriod 必须是有限数值。"
    out.update({
        "periods": [float(v) for v in raw_p],
        "treated": [float(v) for v in raw_t],
        "synthetic": [float(v) for v in raw_s],
        "treatPeriod": float(spec["treatPeriod"]),
    })
    for lk in ("treatedLabel", "syntheticLabel"):
        if spec.get(lk) is not None:
            cleaned, err = _clean_text(spec[lk], f"scm_trajectory.{lk}", 80, required=True)
            if err or not cleaned:
                return None, err or f"scm_trajectory.{lk} 无效。"
            out[lk] = cleaned
    for k, cond, msg in (("preRmspe", lambda v: v >= 0.0, "非负有限数值"), ("postGapMean", lambda _v: True, "有限数值")):
        if spec.get(k) is not None:
            if not _is_finite_num(spec[k]) or not cond(float(spec[k])):
                return None, f"scm_trajectory.{k} 必须是{msg}。"
            out[k] = float(spec[k])
    return out, None


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> Path:
    if path.is_symlink():
        raise ValueError(f"拒绝写入符号链接目标：{path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".ks-plot-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return path


def _set_extra_plot_spec(doc: dict[str, Any], clean: dict[str, Any]) -> dict[str, Any]:
    extra = doc.get("extra")
    if extra is None:
        doc["extra"] = {"plot_spec": clean}
    elif isinstance(extra, dict):
        extra["plot_spec"] = clean
    else:
        raise ValueError("结果的 extra 字段必须是字典。")
    return doc


def save_plot_spec(plot_spec: dict[str, Any], path: str | os.PathLike[str]) -> Path:
    """校验并以确定性原子写方式将 kausal_plot_spec@1 落盘。"""
    clean, err = validate_plot_spec(plot_spec)
    if err or clean is None:
        raise ValueError(err or "无效的 plot_spec。")
    return _atomic_write_json(Path(path), clean)


def attach_plot_spec(result_doc_or_path: dict[str, Any] | str | os.PathLike[str], plot_spec: dict[str, Any]) -> dict[str, Any]:
    """将校验后的 plot_spec 附加到 save_result 字典或结果 JSON 文件的 extra.plot_spec。"""
    clean, err = validate_plot_spec(plot_spec)
    if err or clean is None:
        raise ValueError(err or "无效的 plot_spec。")
    if isinstance(result_doc_or_path, dict):
        return _set_extra_plot_spec(result_doc_or_path, clean)
    target = Path(result_doc_or_path)
    if target.is_symlink():
        raise ValueError(f"拒绝修改符号链接结果文件：{target}")
    raw = json.loads(target.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("结果 JSON 文件顶层必须是对象。")
    _set_extra_plot_spec(raw, clean)
    _atomic_write_json(target, raw)
    return raw
