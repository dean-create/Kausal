"""四类顶刊图矢量 PDF 渲染子模块（event_study 断轴箭头 / placebo_density / rdd_binscatter / scm_trajectory）。

顶层仅导入 Python 标准库与 plot_spec，Matplotlib 严格在渲染函数内延迟导入。
"""
from __future__ import annotations

from collections.abc import Sequence
import math
from typing import Any

from .plot_spec import _median, _quantile_sorted

__all__ = [
    "DEFAULT_KIND_TITLES",
    "compute_outlier_break_domain",
    "figure_size_for_kind",
    "render_event_study_axes",
    "render_placebo_density_axes",
    "render_rdd_binscatter_axes",
    "render_scm_trajectory_axes",
]

_OUTLIER_THRESHOLD = 3.5

DEFAULT_KIND_TITLES: dict[str, str] = {
    "event_study": "事件研究动态效应",
    "placebo_density": "安慰剂检验分布",
    "rdd_binscatter": "断点回归分箱图",
    "scm_trajectory": "合成控制轨迹对比",
}


def _padded_bounds(values: list[float], pad_ratio: float = 0.14) -> tuple[float, float]:
    lo, hi = (min(values), max(values)) if values else (-1.0, 1.0)
    span = hi - lo
    pad = 1.0 if not math.isfinite(span) or span < 1e-12 else span * pad_ratio
    return lo - pad, hi + pad


def compute_outlier_break_domain(
    points: Sequence[dict[str, Any]],
    z: float,
    ref_line: str | None = "dashed",
    ref_value: float = 0.0,
) -> dict[str, Any]:
    """基于中位数 + 稳健 IQR/MAD 尺度（>3.5× 且正常点 >= 3）识别事件研究离群点与断轴区间。"""
    n = len(points)
    all_vals: list[float] = [0.0]
    if ref_line is not None and ref_line != "none" and math.isfinite(ref_value):
        all_vals.append(float(ref_value))
    ests, halfs = [], []
    for p in points:
        est, se, is_ref = float(p["estimate"]), float(p["se"]), bool(p.get("isRef", False))
        half = 0.0 if is_ref else se * z
        ests.append(est)
        halfs.append(half)
        all_vals.append(est)
        if not is_ref and math.isfinite(est - half) and math.isfinite(est + half):
            all_vals.extend((est - half, est + half))

    full_min, full_max = _padded_bounds(all_vals)
    default_states = [{"pointClip": None, "ciClipHigh": False, "ciClipLow": False} for _ in range(n)]
    no_break = {
        "hasOutliers": False, "fullMin": full_min, "fullMax": full_max,
        "displayMin": full_min, "displayMax": full_max,
        "hasTopBreak": False, "hasBottomBreak": False, "pointStates": default_states,
    }
    if n < 4:
        return no_break

    sorted_ests = sorted(ests)
    med = _quantile_sorted(sorted_ests, 0.5)
    iqr = _quantile_sorted(sorted_ests, 0.75) - _quantile_sorted(sorted_ests, 0.25)
    mad_scale = 1.4826 * _median([abs(e - med) for e in ests])
    non_ref_halfs = [h for p, h in zip(points, halfs) if not bool(p.get("isRef", False)) and h > 0.0]
    robust_scale = max(iqr, mad_scale, _median(non_ref_halfs) if non_ref_halfs else 0.0)
    if not math.isfinite(robust_scale) or robust_scale <= 1e-12:
        return no_break

    thresh = _OUTLIER_THRESHOLD * robust_scale
    normal_idx = [
        i for i, (p, est, half) in enumerate(zip(points, ests, halfs))
        if not (abs(est - med) > thresh or (not bool(p.get("isRef", False)) and half > thresh))
    ]
    if len(normal_idx) < 3 or len(normal_idx) == n:
        return no_break

    norm_vals: list[float] = [0.0]
    if ref_line is not None and ref_line != "none" and math.isfinite(ref_value):
        norm_vals.append(float(ref_value))
    for i in normal_idx:
        est, half = ests[i], halfs[i]
        norm_vals.append(est)
        if not bool(points[i].get("isRef", False)) and math.isfinite(est - half) and math.isfinite(est + half):
            norm_vals.extend((est - half, est + half))

    disp_min, disp_max = _padded_bounds(norm_vals, 0.16)
    states: list[dict[str, Any]] = []
    has_top = has_bottom = False
    for p, est, half in zip(points, ests, halfs):
        is_ref = bool(p.get("isRef", False))
        p_clip = "up" if est > disp_max else ("down" if est < disp_min else None)
        ci_hi = (not is_ref) and (est + half > disp_max)
        ci_lo = (not is_ref) and (est - half < disp_min)
        has_top = has_top or p_clip == "up" or ci_hi
        has_bottom = has_bottom or p_clip == "down" or ci_lo
        states.append({"pointClip": p_clip, "ciClipHigh": ci_hi, "ciClipLow": ci_lo})

    if not (has_top or has_bottom):
        return no_break
    return {
        "hasOutliers": True, "fullMin": full_min, "fullMax": full_max,
        "displayMin": disp_min, "displayMax": disp_max,
        "hasTopBreak": has_top, "hasBottomBreak": has_bottom, "pointStates": states,
    }


def _fmt_short(val: float) -> str:
    if not math.isfinite(val):
        return "—"
    abs_v = abs(val)
    if abs_v != 0.0 and (abs_v < 1e-3 or abs_v >= 1e4):
        return f"{val:.2e}"
    return f"{val:.2f}"


def _fmt_p(val: float) -> str:
    if val < 0.001:
        return "p < 0.001"
    return f"p = {val:.3f}"


def figure_size_for_kind(kind: str, payload: dict[str, Any], is_event: bool = True) -> tuple[float, float]:
    if kind == "event_study":
        n = len(payload.get("points", []))
        if is_event:
            return min(14.0, max(6.8, 0.52 * n + 2.4)), 4.7
        return 7.0, min(22.0, max(3.6, 0.44 * n + 1.8))
    if kind == "placebo_density":
        return 7.2, 4.6
    if kind == "rdd_binscatter":
        return 7.4, 4.8
    return 7.4, 4.6


def _draw_axis_break_marks(ax: Any, pal: dict[str, str], *, top: bool, bottom: bool) -> None:
    """在纵轴上下端绘制清晰的断轴双斜线标记。"""
    kw = {"transform": ax.transAxes, "color": pal["muted"], "clip_on": False, "linewidth": 1.1}
    d = 0.014
    if top:
        for y0 in (0.955, 0.980):
            ax.plot((-d, d), (y0 - 0.012, y0 + 0.012), **kw)
    if bottom:
        for y0 in (0.020, 0.045):
            ax.plot((-d, d), (y0 - 0.012, y0 + 0.012), **kw)


def render_event_study_axes(
    ax: Any,
    points: list[dict[str, Any]],
    pal: dict[str, str],
    *,
    z: float,
    ref_ls: str | None,
    ref_line_name: str,
    ref_val: float,
    show_values: bool,
    clip_outliers: bool,
) -> str:
    """渲染纵向事件研究图，当启用 clip_outliers 且存在极端离群点/宽 CI 时绘制断轴箭头与真实值标注。"""
    n = len(points)
    all_num_period = all(type(p.get("period")) is float for p in points)
    xs = [float(p["period"]) for p in points] if all_num_period else list(range(n))

    break_info = compute_outlier_break_domain(points, z, ref_line_name, ref_val) if clip_outliers else None
    use_break = bool(break_info and break_info["hasOutliers"])
    y_lo = float(break_info["displayMin"]) if use_break and break_info else 0.0
    y_hi = float(break_info["displayMax"]) if use_break and break_info else 0.0
    y_span = max(1e-9, y_hi - y_lo) if use_break else 1.0
    states = break_info["pointStates"] if use_break and break_info else [{"pointClip": None, "ciClipHigh": False, "ciClipLow": False} for _ in range(n)]

    if ref_ls is not None:
        ax.axhline(ref_val, color=pal["zero"], linestyle=ref_ls, linewidth=0.95, zorder=1)

    # 仅连接未被截断的相邻点，避免连线冲出坐标区
    seg_x: list[float] = []
    seg_y: list[float] = []
    for x, p, st in zip(xs, points, states):
        if st["pointClip"] is None:
            seg_x.append(x)
            seg_y.append(float(p["estimate"]))
        else:
            if len(seg_x) >= 2:
                ax.plot(seg_x, seg_y, color=pal["primary"], linewidth=1.2, alpha=0.65, zorder=2)
            seg_x, seg_y = [], []
    if len(seg_x) >= 2:
        ax.plot(seg_x, seg_y, color=pal["primary"], linewidth=1.2, alpha=0.65, zorder=2)

    for x, p, st in zip(xs, points, states):
        if p.get("isRef"):
            ax.axvline(x, color=pal["ref"], linestyle=":", linewidth=0.85, zorder=1)
        est = float(p["estimate"])
        half = 0.0 if p.get("isRef") else z * float(p["se"])
        p_clip = st["pointClip"]

        if use_break and p_clip is not None:
            if p_clip == "up":
                y_anchor = y_hi - 0.025 * y_span
                ax.annotate(
                    f"↑ {_fmt_short(est)}",
                    xy=(x, y_hi - 0.005 * y_span),
                    xytext=(x, y_anchor - 0.065 * y_span),
                    ha="center",
                    va="top",
                    fontsize=7.6,
                    fontweight="bold",
                    color=pal["primary"],
                    bbox={"boxstyle": "round,pad=0.18", "facecolor": pal["bg"], "edgecolor": pal["primary"], "linewidth": 0.8},
                    arrowprops={"arrowstyle": "-|>", "color": pal["primary"], "lw": 1.15},
                    zorder=5,
                )
            else:
                y_anchor = y_lo + 0.025 * y_span
                ax.annotate(
                    f"↓ {_fmt_short(est)}",
                    xy=(x, y_lo + 0.005 * y_span),
                    xytext=(x, y_anchor + 0.065 * y_span),
                    ha="center",
                    va="bottom",
                    fontsize=7.6,
                    fontweight="bold",
                    color=pal["primary"],
                    bbox={"boxstyle": "round,pad=0.18", "facecolor": pal["bg"], "edgecolor": pal["primary"], "linewidth": 0.8},
                    arrowprops={"arrowstyle": "-|>", "color": pal["primary"], "lw": 1.15},
                    zorder=5,
                )
            continue

        if half > 0.0:
            if use_break and (st["ciClipHigh"] or st["ciClipLow"]):
                draw_lo = max(y_lo + 0.015 * y_span, est - half)
                draw_hi = min(y_hi - 0.015 * y_span, est + half)
                ax.plot([x, x], [draw_lo, draw_hi], color=pal["ci"], linewidth=1.25, zorder=2)
                cap = 0.012 * max(1.0, (max(xs) - min(xs)) if len(xs) > 1 else 1.0)
                if not st["ciClipHigh"]:
                    ax.plot([x - cap, x + cap], [draw_hi, draw_hi], color=pal["ci"], linewidth=1.1, zorder=2)
                else:
                    ax.annotate(
                        f"↑ {_fmt_short(est + half)}",
                        xy=(x, y_hi - 0.005 * y_span),
                        xytext=(x, y_hi - 0.08 * y_span),
                        ha="center",
                        va="top",
                        fontsize=7.2,
                        color=pal["ci"],
                        arrowprops={"arrowstyle": "-|>", "color": pal["ci"], "lw": 1.0},
                        zorder=4,
                    )
                if not st["ciClipLow"]:
                    ax.plot([x - cap, x + cap], [draw_lo, draw_lo], color=pal["ci"], linewidth=1.1, zorder=2)
                else:
                    ax.annotate(
                        f"↓ {_fmt_short(est - half)}",
                        xy=(x, y_lo + 0.005 * y_span),
                        xytext=(x, y_lo + 0.08 * y_span),
                        ha="center",
                        va="bottom",
                        fontsize=7.2,
                        color=pal["ci"],
                        arrowprops={"arrowstyle": "-|>", "color": pal["ci"], "lw": 1.0},
                        zorder=4,
                    )
            else:
                ax.errorbar(
                    x, est, yerr=half, fmt="none",
                    ecolor=pal["ci"], elinewidth=1.25, capsize=3.0, capthick=1.1, zorder=2,
                )

        ax.scatter(
            [x], [est], s=36, zorder=3,
            facecolor=pal["bg"] if p.get("isRef") else pal["primary"],
            edgecolor=pal["primary"], linewidth=1.35,
        )
        if show_values and not (use_break and st["ciClipHigh"]):
            ax.annotate(
                f"{est:.3f}", (x, est + half),
                textcoords="offset points", xytext=(0, 5),
                ha="center", va="bottom", fontsize=7.5, color=pal["text"],
            )

    if use_break and break_info:
        ax.set_ylim(y_lo, y_hi)
        _draw_axis_break_marks(ax, pal, top=bool(break_info["hasTopBreak"]), bottom=bool(break_info["hasBottomBreak"]))

    ax.set_xticks(xs)
    rotation = 35 if n > 10 or any(len(str(p["label"])) > 8 for p in points) else 0
    ax.set_xticklabels(
        [str(p["label"]) for p in points],
        fontsize=8.5, color=pal["text"], rotation=rotation,
        ha="right" if rotation else "center",
    )
    ax.grid(axis="y", color=pal["grid"], linewidth=0.6, zorder=0)
    return "含离群断轴标注" if use_break else ""


def render_placebo_density_axes(
    ax: Any,
    plot_spec: dict[str, Any],
    pal: dict[str, str],
    *,
    ref_ls: str | None,
    ref_val: float,
) -> str:
    """渲染安慰剂检验直方图 + 核密度曲线 + 真实效应垂线与 p 值标注。"""
    bins = plot_spec.get("bins") or []
    kde = plot_spec.get("kde") or []
    actual = float(plot_spec["actualEffect"])
    p_val = plot_spec.get("pValue")

    if bins:
        lefts = [float(b["x0"]) for b in bins]
        widths = [float(b["x1"]) - float(b["x0"]) for b in bins]
        heights = [float(b["density"]) for b in bins]
        ax.bar(
            lefts, heights, width=widths, align="edge",
            color=pal["ci"], alpha=0.28, edgecolor=pal["ci"], linewidth=0.65, zorder=2,
            label="安慰剂分布",
        )
    if kde:
        kx = [float(pt["x"]) for pt in kde]
        ky = [float(pt["y"]) for pt in kde]
        ax.plot(kx, ky, color=pal["primary"], linewidth=1.85, zorder=3, label="核密度 (KDE)")

    if ref_ls is not None:
        ax.axvline(ref_val, color=pal["ref"], linestyle=ref_ls, linewidth=0.95, zorder=1)

    accent = pal["primary"] if pal["primary"] == "#000000" else "#b91c1c"
    ax.axvline(actual, color=accent, linestyle="--", linewidth=1.6, zorder=4, label=f"真实效应 ({actual:.3f})")

    y_top = max(
        [float(b["density"]) for b in bins] + [float(pt["y"]) for pt in kde] + [1e-6]
    )
    ax.set_ylim(0.0, y_top * 1.18)

    x_samples = [float(b["x0"]) for b in bins] + [float(b["x1"]) for b in bins] + [float(pt["x"]) for pt in kde]
    x_mid = 0.5 * (min(x_samples) + max(x_samples)) if x_samples else actual
    place_left = actual >= x_mid
    label_parts = [f"真实效应 = {actual:.3f}"]
    if p_val is not None:
        label_parts.append(_fmt_p(float(p_val)))
    ax.annotate(
        "\n".join(label_parts),
        xy=(actual, y_top * 1.02),
        xytext=(-6 if place_left else 6, -2),
        textcoords="offset points",
        ha="right" if place_left else "left",
        va="top",
        fontsize=8.0,
        fontweight="bold",
        color=accent,
        bbox={"boxstyle": "round,pad=0.25", "facecolor": pal["bg"], "edgecolor": accent, "alpha": 0.92, "linewidth": 0.8},
        zorder=5,
    )
    ax.legend(frameon=False, fontsize=8.0, loc="upper left")
    ax.grid(axis="y", color=pal["grid"], linewidth=0.6, zorder=0)
    return " · ".join(label_parts)


def render_rdd_binscatter_axes(
    ax: Any,
    plot_spec: dict[str, Any],
    pal: dict[str, str],
    *,
    z: float,
    ref_ls: str | None,
) -> str:
    """渲染断点回归左右分箱散点 + 局部多项式拟合线 + 置信带 + 断点虚线。"""
    cutoff = float(plot_spec["cutoff"])
    rd_bins = plot_spec.get("rdBins") or []
    fit_left = plot_spec.get("fitLeft") or []
    fit_right = plot_spec.get("fitRight") or []
    tau = plot_spec.get("tau")
    tau_se = plot_spec.get("tauSe")
    bandwidth = plot_spec.get("bandwidth")

    if bandwidth is not None:
        bw = float(bandwidth)
        ax.axvspan(cutoff - bw, cutoff + bw, color=pal["grid"], alpha=0.35, zorder=0)

    if ref_ls is not None:
        ax.axvline(cutoff, color=pal["zero"], linestyle=ref_ls, linewidth=1.15, zorder=2)

    for side, marker, color in (("left", "o", pal["ci"]), ("right", "o", pal["primary"])):
        pts = [b for b in rd_bins if b["side"] == side]
        if not pts:
            continue
        xs = [float(b["x"]) for b in pts]
        ys = [float(b["y"]) for b in pts]
        for b in pts:
            if b.get("se") is not None and float(b["se"]) > 0.0:
                ax.errorbar(
                    float(b["x"]), float(b["y"]), yerr=z * float(b["se"]),
                    fmt="none", ecolor=color, elinewidth=0.95, alpha=0.55, capsize=2.0, zorder=2,
                )
        ax.scatter(
            xs, ys, s=30, marker=marker, zorder=3,
            facecolor=pal["bg"] if side == "left" else color,
            edgecolor=color, linewidth=1.2,
            label="断点左侧" if side == "left" else "断点右侧",
        )

    for curve, color in ((fit_left, pal["ci"]), (fit_right, pal["primary"])):
        if len(curve) < 2:
            continue
        cx = [float(p["x"]) for p in curve]
        cy = [float(p["y"]) for p in curve]
        ax.plot(cx, cy, color=color, linewidth=1.9, zorder=4)
        if all("ciLow" in p and "ciHigh" in p for p in curve):
            lo = [float(p["ciLow"]) for p in curve]
            hi = [float(p["ciHigh"]) for p in curve]
            ax.fill_between(cx, lo, hi, color=color, alpha=0.16, linewidth=0.0, zorder=1)

    footer_parts = [f"断点 c = {_fmt_short(cutoff)}"]
    if tau is not None:
        tau_text = f"τ = {float(tau):.3f}"
        if tau_se is not None:
            tau_text += f" (SE = {float(tau_se):.3f})"
        footer_parts.append(tau_text)
        ax.text(
            0.98, 0.95, tau_text, transform=ax.transAxes,
            ha="right", va="top", fontsize=8.2, fontweight="bold", color=pal["primary"],
            bbox={"boxstyle": "round,pad=0.25", "facecolor": pal["bg"], "edgecolor": pal["muted"], "linewidth": 0.75},
            zorder=5,
        )
    if bandwidth is not None:
        footer_parts.append(f"带宽 h = {_fmt_short(float(bandwidth))}")

    ax.legend(frameon=False, fontsize=8.0, loc="upper left")
    ax.grid(axis="y", color=pal["grid"], linewidth=0.6, zorder=0)
    return " · ".join(footer_parts)


def render_scm_trajectory_axes(
    ax: Any,
    plot_spec: dict[str, Any],
    pal: dict[str, str],
    *,
    ref_ls: str | None,
) -> str:
    """渲染合成控制双轨迹对比（处理组实线 vs 合成控制虚线 + 干预时点垂线）。"""
    periods = [float(v) for v in plot_spec["periods"]]
    treated = [float(v) for v in plot_spec["treated"]]
    synthetic = [float(v) for v in plot_spec["synthetic"]]
    treat_period = float(plot_spec["treatPeriod"])
    t_label = str(plot_spec.get("treatedLabel") or "处理组")
    s_label = str(plot_spec.get("syntheticLabel") or "合成控制")

    if ref_ls is not None:
        ax.axvline(treat_period, color=pal["ref"], linestyle=ref_ls, linewidth=1.15, zorder=1)

    ax.plot(
        periods, treated, color=pal["primary"], linestyle="-", linewidth=2.0,
        marker="o", markersize=3.8, label=t_label, zorder=3,
    )
    ax.plot(
        periods, synthetic, color=pal["ci"], linestyle="--", linewidth=1.8,
        marker="s", markersize=3.2, markerfacecolor=pal["bg"], label=s_label, zorder=2,
    )

    ax.legend(frameon=False, fontsize=8.5, loc="upper left")
    ax.grid(axis="y", color=pal["grid"], linewidth=0.6, zorder=0)

    footer_parts = [f"干预时点 = {int(treat_period) if treat_period.is_integer() else _fmt_short(treat_period)}"]
    if plot_spec.get("preRmspe") is not None:
        footer_parts.append(f"政策前 RMSPE = {float(plot_spec['preRmspe']):.3f}")
    if plot_spec.get("postGapMean") is not None:
        footer_parts.append(f"政策后均值差 = {float(plot_spec['postGapMean']):.3f}")
    return " · ".join(footer_parts)
