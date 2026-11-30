"""从冻结 AR-F 结果字节派生完整置信集的表、图和报告。"""
from __future__ import annotations

import hashlib
import html
import textwrap

from .ar_f_result import read_ar_f_result_bytes
from .regtable import _AR_F_TABLE_SCHEMA, _need, render_regression_table
from .regtable_office import render_regression_table_office
from .report import _json, _markdown, _NOTICE, _text

__all__ = ["build_ar_f_report"]
_CONFIDENCE_PATH = "/confidenceSet/intervals"
_ENDPOINT_FIELDS = ("lower", "upper", "lowerClosed", "upperClosed")
_STATISTICS = (("nobs", "N (statistical)"), ("alpha", "Alpha"),
               ("dfn", "F numerator df"), ("dfd", "F denominator df"))
_EMPTY_SET = "∅ (empty set)"
_ALL_REAL = "(-∞, +∞) (all real numbers)"
_PRECISION_NOTE = ("Table endpoint labels can be rounded. Single points and bounds that would collapse or "
                   "round to zero retain their original precision.")
_PLOT_NOTE = "Schematic. Positions show endpoint order only. Filled circles mark included endpoints. Arrows mark unbounded tails."


def _finite_bounds(intervals):
    return sorted({item[key] for item in intervals for key in ("lower", "upper") if item[key] is not None})


def _exact_label(value):
    label = str(value)
    # 超大且可无损转为float64的整数用可往返的短标签，原整数保留在来源数据中。
    return label if len(label) <= 24 else repr(float(value))


def _set_label(intervals, precision):
    if not intervals:
        return _EMPTY_SET
    bounds = _finite_bounds(intervals)
    if not bounds:
        return _ALL_REAL
    if len(intervals) == 1 and intervals[0]["lower"] == intervals[0]["upper"]:
        return "{" + _exact_label(bounds[0]) + "}"
    labels = {value: f"{value:.{precision}f}" if abs(value) < 1e12 else _exact_label(value) for value in bounds}
    rounded = {value: float(label) for value, label in labels.items()}
    if len(set(rounded.values())) < len(labels) or any(value != 0 and shown == 0 for value, shown in rounded.items()):
        labels = {value: _exact_label(value) for value in bounds}
    parts = []
    for item in intervals:
        left = "[" if item["lowerClosed"] else "("
        right = "]" if item["upperClosed"] else ")"
        parts.append(left + labels.get(item["lower"], "-∞") + ", " + labels.get(item["upper"], "+∞") + right)
    return " ∪ ".join(parts)


def _table(model, document, precision):
    data = document.data
    metadata = {key: model[key] for key in ("id", "label", "role")} | {
        "content_sha256": document.content_sha256, "schema_version": data["version"], "provenance_verified": False}

    def row(kind, name, label, display, pointers):
        cell = {"state": "known", "value": data[name], "display": display,
                "sources": [{"result_id": model["id"], "content_sha256": document.content_sha256, "pointer": pointer}
                            for pointer in pointers]}
        return {"kind": kind, "name": name, "label": label, "cells": [cell]}

    intervals = data["confidenceSet"]["intervals"]
    paths = ["/confidenceSet", _CONFIDENCE_PATH]
    paths.extend(f"{_CONFIDENCE_PATH}/{index}/{field}" for index in range(len(intervals)) for field in _ENDPOINT_FIELDS)
    rows = [row("confidence_set", "confidenceSet", "Confidence set", _set_label(intervals, precision), paths)]
    for field, label in _STATISTICS:
        display = str(data[field]) if field == "alpha" else str(int(data[field]))
        rows.append(row("statistic", field, label, display, ["/" + field]))
    return {"schema": _AR_F_TABLE_SCHEMA, "version": 1, "models": [metadata], "rows": rows,
            "options": {"precision": precision, "uncertainty": "ci", "stars": False},
            "notes": {"source_references": _NOTICE, "model_metadata": "Model ID and label are caller supplied.",
                      "confidence_set": "An endpoint with value null represents an open, unbounded tail.",
                      "precision": _PRECISION_NOTE}}


def _confidence_plot(table, title):
    cell = table["rows"][0]["cells"][0]
    intervals = cell["value"]["intervals"]
    bounds = _finite_bounds(intervals)
    positions = dict(zip(bounds, (360,) if len(bounds) == 1 else (235, 485)))
    left, right = 45, 675
    title_lines = textwrap.wrap(title, 36)
    plot_y = 96 + 20 * len(title_lines)
    height = plot_y + 48
    metadata = {"schema": "killstata_ar_f_confidence_plot", "version": 1, "models": table["models"],
                "rows": table["rows"], "note": _NOTICE, "display": _PLOT_NOTE}
    escape = html.escape
    color = "#0072b2"
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 {height}" role="img" aria-labelledby="plot-title plot-desc">',
        f'<title id="plot-title">{escape(title)}</title>',
        f'<desc id="plot-desc">{escape(_PLOT_NOTE + " " + cell["display"])}</desc>',
        '<metadata>' + escape(_json(metadata).decode().strip()) + '</metadata>',
        f'<rect width="720" height="{height}" fill="#ffffff"/>',
    ]
    for i, line in enumerate(title_lines):
        lines.append(f'<text x="24" y="{30 + i * 20}" font-family="sans-serif" font-size="18" fill="#17202a">{escape(line)}</text>')
    lines.append(f'<text x="24" y="{34 + 20 * len(title_lines)}" font-family="sans-serif" font-size="13" fill="#46515c">Schematic (endpoint order only).</text>')
    if intervals:
        lines.append(f'<line x1="{left}" x2="{right}" y1="{plot_y}" y2="{plot_y}" stroke="#949faa"/>')
    for item in intervals:
        lower, upper = item["lower"], item["upper"]
        start, end = positions.get(lower, left), positions.get(upper, right)
        if start != end:
            lines.append(f'<line class="interval" x1="{start}" x2="{end}" y1="{plot_y}" y2="{plot_y}" stroke="{color}" stroke-width="4"/>')
        for value, x, direction in ((lower, start, 1), (upper, end, -1)):
            if value is None:
                inside = x + 10 * direction
                lines.append(f'<path class="unbounded" d="M {inside} {plot_y - 6} L {x} {plot_y} L {inside} {plot_y + 6}" fill="none" stroke="{color}" stroke-width="3"/>')
    for value, x in positions.items():
        lines.append(f'<circle cx="{x}" cy="{plot_y}" r="5" fill="{color}"/>')
        lines.append(f'<text x="{x}" y="{plot_y + 26}" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#17202a">{escape(_exact_label(value))}</text>')
    if not bounds:
        lines.append(f'<text x="360" y="{plot_y + 26}" text-anchor="middle" font-family="sans-serif" font-size="15" fill="#17202a">{escape(cell["display"])}</text>')
    lines.append("</svg>\n")
    return "\n".join(lines).encode("utf-8")


def build_ar_f_report(models, *, title="AR-F confidence set", interpretation="", limitations="",
                      precision=3, uncertainty="ci", stars=False):
    """仅排版单一主结果，返回九个派生文件的bytes。"""
    _text(title, "title", 500, nonempty=True)
    _text(interpretation, "interpretation", 100_000)
    _text(limitations, "limitations", 100_000)
    _need(type(precision) is int and 0 <= precision <= 12, "precision", "precision必须是0至12的整数。")
    _need(type(uncertainty) is str and uncertainty == "ci", "uncertainty", "AR-F报告只支持ci。")
    _need(stars is False, "stars", "AR-F报告要求stars为false。")
    _need(isinstance(models, list) and len(models) == 1, "models", "AR-F报告只支持一个主结果。")
    model = models[0]
    _need(isinstance(model, dict) and set(model) == {"id", "label", "role", "raw"}, "models/0", "模型需要且仅接受id/label/role/raw。")
    _need(type(model["role"]) is str and model["role"] == "main", "models/0/role", "AR-F报告要求主结果角色。")
    for key in ("id", "label"):
        _text(model[key], f"models/0/{key}", 500, nonempty=True)

    table = _table(model, read_ar_f_result_bytes(model["raw"]), precision)
    files = {"table.json": _json(table)}
    for format in ("md", "csv", "tex"):
        files["table." + format] = render_regression_table(table, format).encode("utf-8")
    for format in ("docx", "xlsx"):
        files["table." + format] = render_regression_table_office(table, format)
    files["confidence-set.svg"] = _confidence_plot(table, title)
    report = f"# {_markdown(title)}\n\n{_NOTICE}\n\n## AR-F confidence set\n\n" + files["table.md"].decode()
    report += f"\n{_PRECISION_NOTE}\n\n![AR-F confidence set](confidence-set.svg)\n\n"
    for heading, content in (("Interpretation", interpretation), ("Limitations", limitations)):
        report += f"## {heading} (caller supplied)\n\n" + (_markdown(content) if content else "Not provided.") + "\n\n"
    report += "## Sources\n\nExact values, endpoint inclusion, result ID, SHA256 and RFC6901 pointers are in table.json and SVG metadata. File hashes are in derivation.json.\n"
    files["report.md"] = report.encode("utf-8")
    manifest = {"schema": "killstata_report_derivation", "version": 1,
                "renderer": {"id": "killstata-ar-f-report", "version": 1},
                "title": title, "options": table["options"], "models": table["models"], "note": _NOTICE,
                "scope": "Derived report files from one frozen AR-F result.",
                "files": [{"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
                          for name, raw in sorted(files.items())]}
    files["derivation.json"] = _json(manifest)
    return files
