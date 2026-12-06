"""从不可变结果字节派生表、报告与系数图；不估计、不写文件或认证结论。"""
from __future__ import annotations

import hashlib
import html
import json
import math
import re
import textwrap

from .regtable import REPORT_PRESETS, _need, build_regression_table, render_regression_table
from .regtable_office import _journal_footnote, render_regression_table_office

__all__ = ["build_matrix_report", "build_report"]
_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_COLORS = ("#0072B2", "#D55E00", "#009E73", "#CC79A7", "#946200", "#564C9C", "#333333", "#008B8B")
_NOTICE = "Source references do not certify provenance or scientific validity."
_ZH_PRESETS = ("ej_zh", "glsj_zh")


def _text(value, field, maximum, *, nonempty=False):
    _need(isinstance(value, str) and len(value) <= maximum and not _BAD_XML.search(value)
          and (not nonempty or bool(value.strip())), field, "报告文本类型、长度或XML字符无效。")
    return value


def _json(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def _markdown(value):
    escaped = re.sub(r"([\\`*_{}\[\]()#!|>~])", r"\\\1", html.escape(value, quote=False))
    escaped = re.sub(r"^([ \t]*)([-+])([ \t]+)", r"\1\\\2\3", escaped, flags=re.MULTILINE)
    escaped = re.sub(r"^([ \t]*)-(?=-*[ \t]*$)", r"\1\\-", escaped, flags=re.MULTILINE)
    return re.sub(r"^([ \t]*\d+)\.([ \t]+)", r"\1\\.\2", escaped, flags=re.MULTILINE)


def _known(cell):
    return cell["state"] == "known" and type(cell["value"]) in (int, float) and math.isfinite(cell["value"])


def _coefficient_plot(table, intervals, title, *, preset="default"):
    estimates = [row for row in table["rows"] if row["kind"] == "estimate"]
    cis = {row["name"]: row for row in intervals["rows"] if row["kind"] == "uncertainty"}
    points, bounds = [], []
    for row in estimates:
        for i, model in enumerate(table["models"]):
            estimate, ci = row["cells"][i], cis[row["name"]]["cells"][i]
            if ci["state"] == "known":
                low, high = ci["value"]
                _need(low <= high, "coefficients/ci", "置信区间下界不能大于上界。")
            point = {"term": row["name"], "model_id": model["id"], "role": model["role"], "estimate": estimate, "ci": ci}
            points.append(point)
            if _known(estimate):
                bounds.append(estimate["value"])
                if ci["state"] == "known":
                    bounds.extend(ci["value"])
    metadata = {"schema": "killstata_coefficient_plot", "version": 1, "models": table["models"], "points": points,
                "note": _NOTICE, "intervals": "Actual stored CI only; no interval inferred from SE or df.",
                "display": "Plot labels use 6 significant digits; table.json retains original values and chosen precision."}
    wrapped_title = textwrap.wrap(title, 80) or [title]
    cursor = 42 + 20 * len(wrapped_title) + 42
    positions = []
    for point in points:
        model = next(model for model in table["models"] if model["id"] == point["model_id"])
        label = f"{point['term']} · {model['label']}" if preset != "default" else f"{point['term']} · {model['label']} ({model['role']}; {model['id']})"
        lines = textwrap.wrap(label, 52) or [label]
        height = max(30, len(lines) * 17 + 10)
        positions.append((cursor + height / 2, lines))
        cursor += height
    bottom, height = cursor + 18, cursor + 80
    escape = html.escape
    lines = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 {height}" role="img" aria-labelledby="plot-title plot-desc">',
             f'<title id="plot-title">{escape(title)}</title>',
             '<desc id="plot-desc">Coefficient estimates by model and role. Lines show actual stored confidence intervals. Unknown estimates or intervals are not inferred.</desc>',
             '<metadata>' + escape(_json(metadata).decode().strip()) + '</metadata>',
             f'<rect width="1000" height="{height}" fill="#ffffff"/>']
    for i, line in enumerate(wrapped_title):
        lines.append(f'<text x="24" y="{35 + i * 20}" fill="#17202a" font-family="sans-serif" font-size="18">{escape(line)}</text>')
    if preset in _ZH_PRESETS:
        notice = "展示模型系数估计与置信区间；缺失区间不予推算。" if bounds else "暂无可绘制的已知估计值。"
    else:
        notice = "Stored confidence intervals; unknown intervals omitted. Labels: 6 significant digits." if bounds else "No known estimates to plot. Unknown estimates are not inferred."
    lines.append(f'<text x="24" y="{60 + 20 * len(wrapped_title)}" fill="#555555" font-family="sans-serif" font-size="12">{notice}</text>')
    if bounds:
        low, high = min(0, *bounds), max(0, *bounds)
        magnitude = max(abs(low), abs(high)) or 1
        lower, upper = low / magnitude, high / magnitude
        if lower == upper:
            lower, upper = -1, 1

        def x(value):
            return 470 + (value / magnitude - lower) / (upper - lower) * 350

        lines.append(f'<line x1="{x(0):.3f}" x2="{x(0):.3f}" y1="{positions[0][0] - 15:.3f}" y2="{bottom}" stroke="#cccccc" stroke-dasharray="4 4"/>')
        lines.append(f'<line x1="470" x2="820" y1="{bottom}" y2="{bottom}" stroke="#555555"/>')
        for fraction in (0, .25, .5, .75, 1):
            tick = (lower + (upper - lower) * fraction) * magnitude
            lines.append(f'<text x="{470 + 350 * fraction:.3f}" y="{bottom + 24}" text-anchor="middle" fill="#333333" font-family="sans-serif" font-size="12">{tick:.6g}</text>')
    indices = {model["id"]: i for i, model in enumerate(table["models"])}
    for index, (point, (y, labels)) in enumerate(zip(points, positions)):
        color = _COLORS[indices[point["model_id"]] % len(_COLORS)]
        lines.append(f'<g data-point-index="{index}">')
        label_y = y - (len(labels) - 1) * 8.5
        for offset, label in enumerate(labels):
            lines.append(f'<text x="24" y="{label_y + 17 * offset:.3f}" fill="#17202a" font-family="sans-serif" font-size="13">{escape(label)}</text>')
        estimate, ci = point["estimate"], point["ci"]
        if _known(estimate):
            if ci["state"] == "known":
                lines.append(f'<line class="interval" x1="{x(ci["value"][0]):.3f}" x2="{x(ci["value"][1]):.3f}" y1="{y:.3f}" y2="{y:.3f}" stroke="{color}" stroke-width="2"/>')
            lines.append(f'<circle cx="{x(estimate["value"]):.3f}" cy="{y:.3f}" r="4" fill="{color}"/>')
            value = f'{estimate["value"]:.6g}' + (" (CI ?)" if ci["state"] != "known" else "")
        else:
            value = estimate["display"]
        lines.append(f'<text x="850" y="{y:.3f}" fill="#333333" font-family="sans-serif" font-size="12">{escape(value)}</text></g>')
    lines.append('</svg>\n')
    return "\n".join(lines).encode("utf-8")


def _build_report_impl(
    models,
    *,
    title="Regression results",
    interpretation="",
    limitations="",
    precision=3,
    uncertainty="se",
    stars=True,
    preset="default",
    sections=None,
    model_meta=None,
    max_models=8,
    max_terms=80,
    max_cells=240,
):
    _text(title, "title", 500, nonempty=True)
    _text(interpretation, "interpretation", 100_000)
    _text(limitations, "limitations", 100_000)
    _need(isinstance(preset, str) and preset in REPORT_PRESETS, "preset", "不支持的期刊体例预设。")
    _need(isinstance(models, list) and 1 <= len(models) <= max_models, "models", f"报告需要1至{max_models}个模型。")
    table = build_regression_table(models, precision=precision, uncertainty=uncertainty, stars=stars, preset=preset, sections=sections)
    for i, model in enumerate(table["models"]):
        for key in ("id", "label"):
            _text(model[key], f"models/{i}/{key}", 500, nonempty=True)
    terms = [row for row in table["rows"] if row["kind"] == "estimate"]
    _need(len(terms) <= max_terms and len(terms) * len(models) <= max_cells, "coefficients",
          f"报告最多{max_terms}个不同系数、{max_cells}个模型系数单元格；不能静默截断。")
    for row in terms:
        _text(row["name"], "coefficients/names", 500, nonempty=True)
    intervals = table if uncertainty == "ci" else build_regression_table(models, precision=precision, uncertainty="ci", stars=stars, preset=preset, sections=sections)
    files = {"table.json": _json(table)}
    for fmt in ("md", "csv", "tex"):
        files["table." + fmt] = render_regression_table(table, fmt).encode("utf-8")
    files["coefficients.svg"] = _coefficient_plot(table, intervals, title, preset=preset)
    for fmt in ("docx", "xlsx"):
        files["table." + fmt] = render_regression_table_office(table, fmt)

    if preset == "default" and sections is None:
        report = f"# {_markdown(title)}\n\n{_NOTICE}\n\n## Results\n\n" + files["table.md"].decode()
        report += "\n? = unknown; — = absent; n/a = not applicable. Model IDs, labels and roles are caller supplied.\n\n"
        report += "![Coefficient estimates](coefficients.svg)\n\n"
        for heading, content in (("Interpretation", interpretation), ("Limitations", limitations)):
            report += f"## {heading} (caller supplied; not independently verified)\n\n" + (_markdown(content) if content else "Not provided.") + "\n\n"
        report += "## Sources\n\nExact per-cell result ID, SHA256 and RFC6901 pointers are in table.json and coefficients.svg metadata; file hashes are in derivation.json.\n"
    elif preset in _ZH_PRESETS:
        footnote = _journal_footnote(preset, uncertainty, stars)
        report = f"# {_markdown(title)}\n\n" + files["table.md"].decode() + f"\n{footnote}\n\n"
        report += "![系数估计图](coefficients.svg)\n"
        if interpretation.strip():
            report += f"\n## 实证结果分析\n\n{_markdown(interpretation)}\n"
        if limitations.strip():
            report += f"\n## 研究局限\n\n{_markdown(limitations)}\n"
    else:
        footnote = _journal_footnote(preset, uncertainty, stars)
        report = f"# {_markdown(title)}\n\n" + files["table.md"].decode() + f"\n{footnote}\n\n"
        report += "![Coefficient estimates](coefficients.svg)\n"
        if interpretation.strip():
            report += f"\n## Discussion\n\n{_markdown(interpretation)}\n"
        if limitations.strip():
            report += f"\n## Limitations\n\n{_markdown(limitations)}\n"

    files["report.md"] = report.encode("utf-8")
    manifest = {
        "schema": "killstata_report_derivation",
        "version": 1,
        "renderer": {"id": "killstata-report", "version": 1},
        "title": title,
        "options": table["options"],
        "models": model_meta if model_meta is not None else table["models"],
        "note": _NOTICE,
        "scope": "Derived report files only; not a complete executable reproduction bundle. No estimation or model request is performed.",
        "files": [{"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)} for name, raw in sorted(files.items())],
    }
    if sections is not None:
        manifest["sections"] = table["sections"]
    files["derivation.json"] = _json(manifest)
    return files


def build_report(models, *, title="Regression results", interpretation="", limitations="", precision=3, uncertainty="se", stars=True, preset="default"):
    """返回九个派生文件bytes；来源与角色仍须由调用方的冻结选择边界核对。"""
    return _build_report_impl(
        models,
        title=title,
        interpretation=interpretation,
        limitations=limitations,
        precision=precision,
        uncertainty=uncertainty,
        stars=stars,
        preset=preset,
        sections=None,
        max_models=8,
        max_terms=80,
        max_cells=240,
    )


def build_matrix_report(models, *, sections, title="实证研究全篇证据矩阵", interpretation="", limitations="", precision=3, uncertainty="se", stars=True, preset="default", model_meta=None):
    """整篇论文跨交付证据矩阵派生九文件，支持最多 100 个模型与分板块排版。"""
    return _build_report_impl(
        models,
        title=title,
        interpretation=interpretation,
        limitations=limitations,
        precision=precision,
        uncertainty=uncertainty,
        stars=stars,
        preset=preset,
        sections=sections,
        model_meta=model_meta,
        max_models=100,
        max_terms=200,
        max_cells=5000,
    )
