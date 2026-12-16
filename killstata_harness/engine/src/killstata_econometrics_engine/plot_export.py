"""确定性矢量顶刊图表 PDF 导出（无头 Agg 后端，无 pyplot 全局状态）。

100% 向后兼容旧版 {title, points, style}，同时支持 kausal_plot_spec@1 四类顶刊图与离群断轴箭头。
"""
from __future__ import annotations

import base64
import io
import json
import math
import re
import sys
from typing import Any

from .plot_export_kinds import (
    DEFAULT_KIND_TITLES,
    figure_size_for_kind,
    render_event_study_axes,
    render_placebo_density_axes,
    render_rdd_binscatter_axes,
    render_scm_trajectory_axes,
)
from .plot_spec import validate_plot_spec

__all__ = ["export_plot_pdf"]

_MAX_POINTS = 500
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_FILENAME_RE = re.compile(r"[^A-Za-z0-9_-]+")
_CI_Z_SCORES: dict[int, float] = {
    90: 1.644854,
    95: 1.959964,
    99: 2.575829,
}
_REF_LINE_STYLES: dict[str, str | None] = {
    "dashed": "--",
    "solid": "-",
    "none": None,
}
_PALETTES: dict[str, dict[str, str]] = {
    "aer": {
        "primary": "#111827",
        "ci": "#374151",
        "ref": "#6b7280",
        "zero": "#111827",
        "bg": "#ffffff",
        "grid": "#e5e7eb",
        "text": "#111827",
        "muted": "#4b5563",
    },
    "economic_research": {
        "primary": "#8b1e24",
        "ci": "#a83238",
        "ref": "#6b7280",
        "zero": "#1f2937",
        "bg": "#ffffff",
        "grid": "#ece7e2",
        "text": "#1a1a1a",
        "muted": "#525252",
    },
    "slate_blue": {
        "primary": "#1e3a5f",
        "ci": "#3b6b9c",
        "ref": "#64748b",
        "zero": "#334155",
        "bg": "#ffffff",
        "grid": "#e2e8f0",
        "text": "#0f172a",
        "muted": "#475569",
    },
    "indigo": {
        "primary": "#3730a3",
        "ci": "#4f46e5",
        "ref": "#64748b",
        "zero": "#1e293b",
        "bg": "#ffffff",
        "grid": "#e2e8f0",
        "text": "#0f172a",
        "muted": "#475569",
    },
    "mono_print": {
        "primary": "#000000",
        "ci": "#262626",
        "ref": "#525252",
        "zero": "#000000",
        "bg": "#ffffff",
        "grid": "#d4d4d4",
        "text": "#000000",
        "muted": "#404040",
    },
}
_SERIF_FONTS = [
    "Songti SC",
    "STSong",
    "SimSun",
    "Noto Serif CJK SC",
    "Source Han Serif SC",
    "PingFang SC",
    "Microsoft YaHei",
    "Times New Roman",
    "DejaVu Serif",
]


def _err(message: str) -> dict[str, Any]:
    return {"ok": False, "code": "INVALID_PLOT_INPUT", "message": message}


def _is_finite_num(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(float(value))


def _clean_text(value: Any, field: str, max_len: int, *, required: bool = False) -> tuple[str | None, str | None]:
    if value is None:
        return (None, f"{field} 不能为空。") if required else ("", None)
    if not isinstance(value, str):
        return None, f"{field} 必须是字符串。"
    cleaned = _CONTROL_RE.sub(" ", value).strip()
    if required and not cleaned:
        return None, f"{field} 不能为空字符串。"
    return cleaned[:max_len], None


def _safe_filename(title: str) -> str:
    stem = _FILENAME_RE.sub("_", title.strip()).strip("_")[:64]
    return f"{stem or 'coefficient_plot'}.pdf"


def _validate_style(raw_style: Any) -> tuple[dict[str, Any] | None, str | None]:
    if raw_style is None:
        raw_style = {}
    if not isinstance(raw_style, dict):
        return None, "style 必须是对象。"
    palette_name = raw_style.get("palette", "aer")
    if not isinstance(palette_name, str) or palette_name not in _PALETTES:
        return None, f"不支持的配色 palette：{palette_name!r}。"
    ci_level = raw_style.get("ciLevel", 95)
    if type(ci_level) is not int or ci_level not in _CI_Z_SCORES:
        return None, f"ciLevel 仅支持 90、95 或 99，收到：{ci_level!r}。"
    ref_line = raw_style.get("refLine", "dashed")
    if not isinstance(ref_line, str) or ref_line not in _REF_LINE_STYLES:
        return None, f"refLine 仅支持 dashed、solid 或 none，收到：{ref_line!r}。"
    ref_value = raw_style.get("refValue", 0.0)
    if not _is_finite_num(ref_value):
        return None, "refValue 必须是有限数值。"
    show_values = raw_style.get("showValues", False)
    if type(show_values) is not bool:
        return None, "showValues 必须是布尔值。"
    return {
        "palette": _PALETTES[palette_name],
        "ciLevel": ci_level,
        "z": _CI_Z_SCORES[ci_level],
        "refLineName": ref_line,
        "refLineStyle": _REF_LINE_STYLES[ref_line],
        "refValue": float(ref_value),
        "showValues": show_values,
    }, None


def _validate_plot_params(params: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(params, dict):
        return None, "绘图参数必须是 JSON 对象。"
    clip_outliers = params.get("clipOutliers", True)
    if type(clip_outliers) is not bool:
        return None, "clipOutliers 必须是布尔值。"
    style, err = _validate_style(params.get("style"))
    if err or style is None:
        return None, err

    raw_plot_spec = params.get("plotSpec")
    if raw_plot_spec is not None:
        plot_spec, err = validate_plot_spec(raw_plot_spec)
        if err or plot_spec is None:
            return None, err
        title, err = _clean_text(params.get("title"), "title", 160)
        if err:
            return None, err
        subtitle, err = _clean_text(params.get("subtitle"), "subtitle", 200)
        if err:
            return None, err
        x_label, err = _clean_text(params.get("xLabel"), "xLabel", 120)
        if err:
            return None, err
        y_label, err = _clean_text(params.get("yLabel"), "yLabel", 120)
        if err:
            return None, err
        kind = str(plot_spec["kind"])
        return {
            "kind": kind,
            "plotSpec": plot_spec,
            "points": plot_spec.get("points") or [],
            "title": title or str(plot_spec.get("title") or DEFAULT_KIND_TITLES.get(kind, "图表")),
            "subtitle": subtitle or str(plot_spec.get("subtitle") or ""),
            "xLabel": x_label or str(plot_spec.get("xLabel") or ""),
            "yLabel": y_label or str(plot_spec.get("yLabel") or ""),
            "clipOutliers": clip_outliers,
            **style,
        }, None

    title, err = _clean_text(params.get("title"), "title", 160, required=True)
    if err:
        return None, err
    subtitle, err = _clean_text(params.get("subtitle"), "subtitle", 200)
    if err:
        return None, err
    x_label, err = _clean_text(params.get("xLabel"), "xLabel", 120)
    if err:
        return None, err
    y_label, err = _clean_text(params.get("yLabel"), "yLabel", 120)
    if err:
        return None, err

    raw_points = params.get("points")
    if not isinstance(raw_points, list) or not (1 <= len(raw_points) <= _MAX_POINTS):
        return None, f"points 必须是非空数组，且点数在 1 至 {_MAX_POINTS} 之间。"

    points: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_points):
        if not isinstance(item, dict):
            return None, f"points[{idx}] 必须是对象。"
        label, err = _clean_text(item.get("label"), f"points[{idx}].label", 80, required=True)
        if err:
            return None, err
        est = item.get("estimate")
        if not _is_finite_num(est):
            return None, f"points[{idx}].estimate 必须是有限数值。"
        se = item.get("se")
        if not _is_finite_num(se) or float(se) < 0.0:
            return None, f"points[{idx}].se 必须是非负有限数值。"
        is_ref = item.get("isRef", False)
        if type(is_ref) is not bool:
            return None, f"points[{idx}].isRef 必须是布尔值。"
        period = item.get("period")
        if period is not None:
            if _is_finite_num(period):
                period = float(period)
            elif isinstance(period, str):
                period = _CONTROL_RE.sub(" ", period).strip()[:32]
            else:
                return None, f"points[{idx}].period 必须是有限数值或字符串。"
        points.append({
            "label": label,
            "estimate": float(est),
            "se": float(se),
            "isRef": is_ref,
            "period": period,
        })

    return {
        "kind": "event_study",
        "plotSpec": None,
        "title": title,
        "subtitle": subtitle,
        "xLabel": x_label,
        "yLabel": y_label,
        "points": points,
        "clipOutliers": clip_outliers,
        **style,
    }, None


def _render_figure_pdf(spec: dict[str, Any]) -> bytes:
    import matplotlib

    matplotlib.use("Agg")
    from matplotlib.backends.backend_pdf import FigureCanvasPdf
    from matplotlib.figure import Figure

    kind = spec["kind"]
    points = spec["points"]
    plot_spec = spec["plotSpec"]
    pal = spec["palette"]
    z = spec["z"]
    ref_ls = spec["refLineStyle"]
    ref_val = spec["refValue"]
    is_event = kind == "event_study" and bool(points) and all(p.get("period") is not None for p in points)
    n = len(points)

    rc = {
        "font.family": "serif",
        "font.serif": _SERIF_FONTS,
        "axes.unicode_minus": False,
        "pdf.fonttype": 42,
        "ps.fonttype": 42,
    }
    with matplotlib.rc_context(rc):
        width, height = figure_size_for_kind(kind, plot_spec or spec, is_event=is_event)
        fig = Figure(figsize=(width, height), facecolor=pal["bg"])
        canvas = FigureCanvasPdf(fig)
        ax = fig.add_subplot(111)
        ax.set_facecolor(pal["bg"])

        footer_note = ""
        if kind == "placebo_density" and plot_spec is not None:
            footer_note = render_placebo_density_axes(ax, plot_spec, pal, ref_ls=ref_ls, ref_val=ref_val)
        elif kind == "rdd_binscatter" and plot_spec is not None:
            footer_note = render_rdd_binscatter_axes(ax, plot_spec, pal, z=z, ref_ls=ref_ls)
        elif kind == "scm_trajectory" and plot_spec is not None:
            footer_note = render_scm_trajectory_axes(ax, plot_spec, pal, ref_ls=ref_ls)
        elif is_event:
            extra = render_event_study_axes(
                ax, points, pal, z=z, ref_ls=ref_ls, ref_line_name=spec["refLineName"],
                ref_val=ref_val, show_values=spec["showValues"], clip_outliers=spec["clipOutliers"],
            )
            footer_note = f"{spec['ciLevel']}% CI" + (f" · {extra}" if extra else "")
        else:
            ys = list(range(n - 1, -1, -1))
            if ref_ls is not None:
                ax.axvline(ref_val, color=pal["zero"], linestyle=ref_ls, linewidth=0.95, zorder=1)
            for y, p in zip(ys, points):
                half = z * p["se"]
                if half > 0.0:
                    ax.errorbar(
                        p["estimate"], y, xerr=half, fmt="none",
                        ecolor=pal["ci"], elinewidth=1.25, capsize=3.0, capthick=1.1, zorder=2,
                    )
                ax.scatter(
                    [p["estimate"]], [y], s=36, zorder=3,
                    facecolor=pal["bg"] if p.get("isRef") else pal["primary"],
                    edgecolor=pal["primary"], linewidth=1.35,
                )
                if spec["showValues"]:
                    ax.annotate(
                        f"{p['estimate']:.3f}", (p["estimate"] + half, y),
                        textcoords="offset points", xytext=(5, 0),
                        ha="left", va="center", fontsize=7.5, color=pal["text"],
                    )
            ax.set_yticks(ys)
            ax.set_yticklabels([p["label"] for p in points], fontsize=8.8, color=pal["text"])
            ax.grid(axis="x", color=pal["grid"], linewidth=0.6, zorder=0)
            footer_note = f"{spec['ciLevel']}% CI"

        ax.spines["top"].set_visible(False)
        ax.spines["right"].set_visible(False)
        ax.spines["left"].set_color(pal["muted"])
        ax.spines["bottom"].set_color(pal["muted"])
        ax.tick_params(colors=pal["text"], labelsize=8.5)

        if spec["xLabel"]:
            ax.set_xlabel(spec["xLabel"], fontsize=9.5, color=pal["text"], labelpad=6)
        if spec["yLabel"]:
            ax.set_ylabel(spec["yLabel"], fontsize=9.5, color=pal["text"], labelpad=6)
        if spec["subtitle"]:
            ax.set_title(spec["subtitle"], fontsize=9.0, color=pal["muted"], pad=8)
            fig.suptitle(spec["title"], fontsize=11.5, fontweight="bold", color=pal["text"], y=0.98)
            rect = (0.0, 0.04, 1.0, 0.93)
        else:
            ax.set_title(spec["title"], fontsize=11.5, fontweight="bold", color=pal["text"], pad=11)
            rect = (0.0, 0.04, 1.0, 1.0)

        spec_note = str(plot_spec.get("note") or "") if plot_spec else ""
        final_footer = " · ".join(p for p in (footer_note, spec_note) if p)
        if final_footer:
            fig.text(0.5, 0.012, final_footer[:180], ha="center", va="bottom", fontsize=7.5, color=pal["muted"])
        fig.tight_layout(rect=rect)

        buf = io.BytesIO()
        canvas.print_pdf(buf, metadata={"Creator": "Kausal", "Title": spec["title"]})
        return buf.getvalue()


def export_plot_pdf(params: dict[str, Any]) -> dict[str, Any]:
    """校验参数并渲染矢量 PDF，返回 base64 编码字节。"""
    spec, err = _validate_plot_params(params)
    if err or spec is None:
        return _err(err or "无效绘图参数。")
    try:
        pdf_bytes = _render_figure_pdf(spec)
    except Exception as exc:
        return {"ok": False, "code": "PLOT_RENDER_ERROR", "message": f"图表 PDF 渲染失败：{exc}"}
    return {
        "ok": True,
        "pdfBase64": base64.b64encode(pdf_bytes).decode("ascii"),
        "byteLength": len(pdf_bytes),
        "filename": _safe_filename(spec["title"]),
    }


def _reject_constant(token: str) -> Any:
    raise ValueError(f"非法 JSON 数值常量：{token}")


def _main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        print(json.dumps(_err("stdin 输入为空。"), ensure_ascii=False))
        return 0
    try:
        req = json.loads(raw, parse_constant=_reject_constant)
    except ValueError as exc:
        print(json.dumps(_err(f"JSON 解析失败：{exc}"), ensure_ascii=False))
        return 0
    if not isinstance(req, dict) or req.get("op") != "export_plot_pdf":
        print(json.dumps({"ok": False, "code": "UNKNOWN_OP", "message": "仅支持 export_plot_pdf 操作。"}, ensure_ascii=False))
        return 0
    result = export_plot_pdf(req.get("params"))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
