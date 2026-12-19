"""附录表 A1（样本构建与多表合并流转表）确定性导出引擎：支持 Markdown / LaTeX / Word (.docx) 与 6 套顶刊体例。"""
from __future__ import annotations

import base64
from datetime import datetime
import io
import json
import re
import sys
from typing import Any

__all__ = ["APPENDIX_FORMATS", "REPORT_PRESETS", "build_appendix_a1_data", "export_appendix_a1"]

APPENDIX_FORMATS = ("md", "tex", "docx")
REPORT_PRESETS = ("default", "ej_zh", "glsj_zh", "aer", "qje", "jpe")
_ZH_PRESETS = frozenset({"default", "ej_zh", "glsj_zh"})
_MIME_TYPES: dict[str, str] = {
    "md": "text/markdown; charset=utf-8",
    "tex": "application/x-tex; charset=utf-8",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}
_FIXED_TIME = datetime(2000, 1, 1)
_MAX_STEPS = 500
_MAX_CELL_LEN = 1000
_BAD_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_-]+")
_TEX_ESCAPES: dict[str, str] = {
    "\\": r"\textbackslash{}",
    "&": r"\&",
    "%": r"\%",
    "$": r"\$",
    "#": r"\#",
    "_": r"\_",
    "{": r"\{",
    "}": r"\}",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
    "\n": " ",
    "\r": " ",
}
_KIND_LABELS_ZH: dict[str, str] = {
    "sample_filter": "样本筛选",
    "variable_construction": "变量构造",
    "missing_handling": "缺失处理",
    "outliers": "极端值处理",
    "treatment_definition": "处理定义",
    "main_spec": "主规格",
    "inference": "推断方式",
    "estimation": "模型估计",
    "other": "其他",
}
_KIND_LABELS_EN: dict[str, str] = {
    "sample_filter": "Sample Filter",
    "variable_construction": "Variable Construction",
    "missing_handling": "Missing Handling",
    "outliers": "Outliers",
    "treatment_definition": "Treatment Definition",
    "main_spec": "Main Spec",
    "inference": "Inference",
    "estimation": "Model Estimation",
    "other": "Other",
}
_REL_LABELS_ZH: dict[str, str] = {
    "one_to_one": "1:1",
    "many_to_one": "m:1",
    "one_to_many": "1:m",
    "many_to_many": "m:m",
}
_PRESET_TITLES: dict[str, str] = {
    "default": "附录表 A1：样本构建与多表合并流转表",
    "ej_zh": "附表 A1　样本构建与多表合并流转表",
    "glsj_zh": "附表 A1　样本构建与多表合并流转表",
    "aer": "Appendix Table A1: Sample Construction and Multi-Table Merge Flow",
    "qje": "ONLINE APPENDIX TABLE A1: SAMPLE CONSTRUCTION AND MERGE FLOW",
    "jpe": "Appendix Table A1. Sample Construction and Multi-Table Merge Flow",
}


def _err(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "code": code, "message": message}


def _clean_cell(value: Any, max_len: int = _MAX_CELL_LEN) -> str:
    text = _BAD_XML_RE.sub("", str(value if value is not None else ""))
    text = " ".join(text.replace("\r", " ").replace("\n", " ").split())
    return text[:max_len]


def _fmt_int(value: int) -> str:
    return f"{int(value):,}"


def _fmt_pct(num: int, den: int) -> str:
    if den <= 0:
        return "—"
    return f"{(num / den) * 100.0:.2f}%"


def _fmt_net_change(before: int, after: int) -> str:
    delta = after - before
    if delta == 0:
        return "0 (0.00%)"
    if delta < 0:
        dropped = -delta
        return f"-{_fmt_int(dropped)} ({_fmt_pct(dropped, before)})"
    pct = _fmt_pct(delta, before)
    return f"+{_fmt_int(delta)} (+{pct})" if pct != "—" else f"+{_fmt_int(delta)} (—)"


def _merge_match_rate(merge: dict[str, Any]) -> tuple[str, bool]:
    left_rows = int(merge["leftRows"])
    matched = int(merge["matched"])
    left_only = int(merge["leftOnly"])
    rel = str(merge["relationship"])
    if left_rows <= 0:
        return "—", False
    if rel in ("one_to_one", "many_to_one"):
        return _fmt_pct(matched, left_rows), False
    covered = max(0, left_rows - left_only)
    return _fmt_pct(covered, left_rows), True


def _fmt_null_keys(merge: dict[str, Any]) -> str:
    nulls = merge.get("nullKeyRows")
    if not isinstance(nulls, dict) or not nulls:
        return "—"
    total = sum(int(v) for v in nulls.values())
    if total == 0:
        return "0"
    parts = [f"{_clean_cell(k, 40)}: {_fmt_int(int(v))}" for k, v in sorted(nulls.items()) if int(v) > 0]
    return "; ".join(parts) if parts else "0"


def _fmt_metrics_brief(metrics: Any) -> str:
    if not isinstance(metrics, dict) or not metrics:
        return ""
    parts: list[str] = []
    for k in sorted(metrics.keys())[:6]:
        v = metrics[k]
        if type(v) is int:
            val_s = _fmt_int(v)
        elif type(v) is float:
            val_s = f"{v:.4g}"
        else:
            val_s = _clean_cell(v, 40)
        parts.append(f"{_clean_cell(k, 32)}={val_s}")
    return "; ".join(parts)


def _fmt_right_flow_brief(rf: Any, is_zh: bool) -> str:
    if not isinstance(rf, dict):
        return ""
    sr, fr, rr = rf.get("startRows"), rf.get("finalRows"), rf.get("sourceRawRows")
    if type(sr) is not int or type(fr) is not int:
        return ""
    if sr == fr and type(rr) is not int:
        return ""
    chain = f"{_fmt_int(rr)}→{_fmt_int(sr)}→{_fmt_int(fr)}" if (type(rr) is int and rr != sr) else f"{_fmt_int(sr)}→{_fmt_int(fr)}"
    return f"；右表前置 {chain}" if is_zh else f"; right flow {chain}"


def _fmt_merge_cell(merge: dict[str, Any], is_zh: bool) -> str:
    right_name = _clean_cell(merge.get("rightName") or ("右表" if is_zh else "Right Table"), 80)
    keys = ", ".join(_clean_cell(k, 40) for k in merge["on"])
    how = str(merge["how"])
    rel = _REL_LABELS_ZH.get(str(merge["relationship"]), str(merge["relationship"]))
    rate, is_cov = _merge_match_rate(merge)
    matched = _fmt_int(int(merge["matched"]))
    rf_note = _fmt_right_flow_brief(merge.get("rightFlow"), is_zh)
    if is_zh:
        if is_cov:
            return f"{right_name}（键：{keys}；{rel}/{how}；匹配 {matched} 行，左覆盖 {rate}{rf_note}）"
        return f"{right_name}（键：{keys}；{rel}/{how}；匹配率 {rate}{rf_note}）"
    if is_cov:
        return f"{right_name} [on: {keys}; {rel}/{how}; {matched} matched, left cov. {rate}{rf_note}]"
    return f"{right_name} [on: {keys}; {rel}/{how}; match {rate}{rf_note}]"


def _escape_md(value: str) -> str:
    cleaned = _clean_cell(value)
    return (
        cleaned.replace("\\", "\\\\")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("|", "\\|")
    )


def _escape_tex(value: str) -> str:
    cleaned = _clean_cell(value)
    out = "".join(_TEX_ESCAPES.get(ch, ch) for ch in cleaned)
    return out.replace("R²", r"$R^2$").replace("²", r"$^2$").replace("→", r"$\rightarrow$")


def _protect_tex_row_start(line: str) -> str:
    return re.sub(r"^(\s*)\[", r"\1{[}", line, count=1) if line.lstrip().startswith("[") else line


def build_appendix_a1_data(
    sample_flow: dict[str, Any],
    *,
    data_checks: dict[str, Any] | None = None,
    preset: str = "default",
    title: str | None = None,
) -> dict[str, Any]:
    """从已校验的 sample_flow 与可选 data_checks 构造标准化附录表 A1 行列数据。"""
    is_zh = preset in _ZH_PRESETS
    table_title = _clean_cell(title, 200) if (isinstance(title, str) and title.strip()) else _PRESET_TITLES[preset]
    dataset_name = _clean_cell(sample_flow.get("name") or ("原始数据" if is_zh else "Raw Dataset"), 120)
    start_rows = int(sample_flow["startRows"])
    final_rows = int(sample_flow["finalRows"])
    steps: list[dict[str, Any]] = sample_flow["steps"]
    kind_map = _KIND_LABELS_ZH if is_zh else _KIND_LABELS_EN

    if is_zh:
        main_headers = ["序号", "阶段与操作说明", "步骤类型", "合并来源与键/匹配率", "处理前样本量", "净变动（删失率）", "留存样本量", "总留存率"]
        merge_headers = ["步骤", "合并来源表", "合并键", "方式与关系", "左表行数", "右表行数", "匹配行数", "仅左 / 仅右", "空键行数", "匹配率"]
        merge_title = "附表 A1-B　多表合并血缘明细" if preset != "default" else "附录表 A1-B：多表合并血缘明细"
    else:
        main_headers = ["Step", "Stage / Operation", "Step Type", "Merge Source, Keys & Match Rate", "Obs. Before", "Net Change (Attrition)", "Obs. After", "Retention"]
        merge_headers = ["Step", "Right Table", "Merge Keys", "How / Rel.", "Left Obs.", "Right Obs.", "Matched", "Left / Right Only", "Null Keys", "Match Rate"]
        merge_title = "Panel B: Multi-Table Merge Lineage Details"

    main_rows: list[list[str]] = [
        [
            "0",
            f"初始数据集：{dataset_name}" if is_zh else f"Initial dataset: {dataset_name}",
            "初始样本" if is_zh else "Initial Sample",
            "—",
            "—",
            "—",
            _fmt_int(start_rows),
            "100.00%" if start_rows > 0 else "—",
        ]
    ]
    merge_rows: list[list[str]] = []

    for idx, step in enumerate(steps, 1):
        before = int(step["before"])
        after = int(step["after"])
        raw_kind = _clean_cell(step.get("kind") or "other", 40)
        kind_label = kind_map.get(raw_kind, raw_kind)
        mg = step.get("merge")
        if isinstance(mg, dict):
            kind_label = f"{kind_label}（合并）" if is_zh else f"{kind_label} (Merge)"
            merge_cell = _fmt_merge_cell(mg, is_zh)
            rate, is_cov = _merge_match_rate(mg)
            rate_display = (f"{rate}（左覆盖）" if is_zh else f"{rate} (cov.)") if is_cov and rate != "—" else rate
            rel_short = _REL_LABELS_ZH.get(str(mg["relationship"]), str(mg["relationship"]))
            merge_rows.append([
                str(idx),
                _clean_cell(mg.get("rightName") or ("右表" if is_zh else "Right Table"), 80),
                ", ".join(_clean_cell(k, 40) for k in mg["on"]),
                f"{mg['how']} / {rel_short}",
                _fmt_int(int(mg["leftRows"])),
                _fmt_int(int(mg["rightRows"])),
                _fmt_int(int(mg["matched"])),
                f"{_fmt_int(int(mg['leftOnly']))} / {_fmt_int(int(mg['rightOnly']))}",
                _fmt_null_keys(mg),
                rate_display,
            ])
        else:
            merge_cell = "—"

        reason_cell = _clean_cell(step.get("reason") or "—", 240)
        metrics_brief = _fmt_metrics_brief(step.get("metrics"))
        if metrics_brief:
            reason_cell = _clean_cell(f"{reason_cell} ({metrics_brief})", 280)
        main_rows.append([
            str(idx),
            reason_cell,
            kind_label,
            merge_cell,
            _fmt_int(before),
            _fmt_net_change(before, after),
            _fmt_int(after),
            _fmt_pct(after, start_rows),
        ])

    merge_count = len(merge_rows)
    main_rows.append([
        "合计" if is_zh else "Total",
        "最终分析样本（相对初始样本累计净变动）" if is_zh else "Final analytical sample (net change vs. initial)",
        "最终样本" if is_zh else "Final Sample",
        (f"共 {merge_count} 次多表合并" if is_zh else f"{merge_count} merge(s)") if merge_count > 0 else "—",
        _fmt_int(start_rows),
        _fmt_net_change(start_rows, final_rows),
        _fmt_int(final_rows),
        _fmt_pct(final_rows, start_rows),
    ])

    notes: list[str] = []
    if is_zh:
        notes.append(
            "注：本表由冻结的 sample_flow.json 确定性生成；“净变动（删失率）”以该步处理前样本量为分母，“总留存率”以初始样本量为分母。样本流转核验仅证明记录衔接自洽，不替代识别策略有效性审查。"
        )
    else:
        notes.append(
            "Notes: Deterministically generated from frozen sample_flow.json. Net Change (Attrition) is measured relative to observations before each step; Retention is measured relative to the initial sample. Accounting consistency does not certify causal identification."
        )

    source_raw = sample_flow.get("sourceRawRows")
    if type(source_raw) is int and source_raw > 0 and source_raw != start_rows:
        if is_zh:
            notes.append(f"原始数据文件物理行数：{_fmt_int(source_raw)} 行（裁剪表头/表尾后初始样本为 {_fmt_int(start_rows)} 行）。")
        else:
            notes.append(f"Raw source rows: {_fmt_int(source_raw)} ({_fmt_int(start_rows)} rows after header/footer trimming).")

    key_check = sample_flow.get("keyCheck")
    if isinstance(key_check, dict) and isinstance(key_check.get("key"), list):
        kcols = ", ".join(_clean_cell(k, 40) for k in key_check["key"] if isinstance(k, str) and k.strip())
        raw_dup = key_check.get("duplicated_rows")
        raw_nulls = key_check.get("null_key_rows")
        dup = raw_dup if type(raw_dup) is int and raw_dup >= 0 else 0
        nulls = raw_nulls if type(raw_nulls) is int and raw_nulls >= 0 else 0
        if kcols:
            if is_zh:
                notes.append(f"初始主键检查（{kcols}）：重复键行 {_fmt_int(dup)} 行，空键行 {_fmt_int(nulls)} 行。")
            else:
                notes.append(f"Initial key check ({kcols}): {_fmt_int(dup)} duplicate-key rows, {_fmt_int(nulls)} null-key rows.")

    if isinstance(data_checks, dict):
        mc = len(data_checks.get("merges") or [])
        vc = len(data_checks.get("variables") or [])
        pc = len(data_checks.get("periods") or [])
        if is_zh:
            notes.append(f"随附数据校验（data_checks.json）：已核对 {mc} 次合并记录、{vc} 项变量范围校验、{pc} 项报告期构成校验。")
        else:
            notes.append(f"Companion data_checks.json verified: {mc} merge check(s), {vc} variable check(s), {pc} period-mix check(s).")

    return {
        "title": table_title,
        "preset": preset,
        "isZh": is_zh,
        "mainHeaders": main_headers,
        "mainRows": main_rows,
        "mergeTitle": merge_title,
        "mergeHeaders": merge_headers,
        "mergeRows": merge_rows,
        "notes": notes,
    }


def _render_md_table(headers: list[str], rows: list[list[str]], align_right_from: int) -> str:
    lines = [
        "| " + " | ".join(_escape_md(h) for h in headers) + " |",
        "| " + " | ".join("---:" if idx >= align_right_from else "---" for idx in range(len(headers))) + " |",
    ]
    for row in rows:
        lines.append("| " + " | ".join(_escape_md(cell) for cell in row) + " |")
    return "\n".join(lines)


def _render_md(data: dict[str, Any]) -> bytes:
    parts = [f"# {_escape_md(data['title'])}", "", _render_md_table(data["mainHeaders"], data["mainRows"], align_right_from=4)]
    if data["mergeRows"]:
        parts.extend(["", f"## {_escape_md(data['mergeTitle'])}", "", _render_md_table(data["mergeHeaders"], data["mergeRows"], align_right_from=4)])
    parts.append("")
    for note in data["notes"]:
        parts.append(f"> {_escape_md(note)}")
    return ("\n".join(parts) + "\n").encode("utf-8")


def _render_tex_tabular(headers: list[str], rows: list[list[str]], col_spec: str, *, summary_last_row: bool = False) -> list[str]:
    header_line = _protect_tex_row_start(" & ".join(_escape_tex(h) for h in headers) + r" \\")
    body_lines = [_protect_tex_row_start(" & ".join(_escape_tex(c) for c in row) + r" \\") for row in rows]
    lines = [f"\\begin{{tabular}}{{{col_spec}}}", r"\toprule", header_line, r"\midrule"]
    if summary_last_row and len(body_lines) >= 2:
        lines.extend(body_lines[:-1])
        lines.append(r"\midrule")
        lines.append(body_lines[-1])
    else:
        lines.extend(body_lines)
    lines.extend([r"\bottomrule", r"\end{tabular}"])
    return lines


def _render_tex(data: dict[str, Any]) -> bytes:
    title_tex = _escape_tex(data["title"])
    safe_comment = _clean_cell(data["title"], 160).replace("%", "pct")
    lines = [
        f"% {safe_comment}",
        r"\begin{table}[htbp]",
        r"\centering",
        f"\\caption{{{title_tex}}}",
        r"\label{tab:appendix_a1}",
        r"\footnotesize",
        *_render_tex_tabular(data["mainHeaders"], data["mainRows"], "clllrrrr", summary_last_row=True),
    ]
    if data["mergeRows"]:
        lines.extend([
            r"\vspace{0.8em}",
            f"\\noindent\\textbf{{{_escape_tex(data['mergeTitle'])}}}\\\\[0.3em]",
            *_render_tex_tabular(data["mergeHeaders"], data["mergeRows"], "clllrrrrlr", summary_last_row=False),
        ])
    notes_tex = " ".join(_escape_tex(n) for n in data["notes"])
    lines.extend([
        r"\vspace{0.4em}",
        r"\begin{minipage}{\linewidth}",
        r"\footnotesize",
        notes_tex,
        r"\end{minipage}",
        r"\end{table}",
    ])
    return ("\n".join(lines) + "\n").encode("utf-8")


def _write_docx_three_line_table(
    document: Any,
    headers: list[str],
    rows: list[list[str]],
    ascii_font: str,
    east_asia_font: str,
    *,
    summary_last_row: bool = False,
) -> None:
    from .regtable_office import _apply_three_line_borders, _set_rfonts

    grid = [headers, *rows]
    tbl = document.add_table(rows=1, cols=len(headers))
    for i, values in enumerate(grid):
        cells = tbl.rows[0].cells if i == 0 else tbl.add_row().cells
        is_bold = i == 0 or (summary_last_row and i == len(grid) - 1)
        for cell, val in zip(cells, values):
            cell.text = ""
            p = cell.paragraphs[0]
            run = p.add_run(_clean_cell(val))
            if is_bold:
                run.bold = True
            _set_rfonts(run._r.get_or_add_rPr(), ascii_font, east_asia_font)
    stat_start = len(grid) - 1 if (summary_last_row and len(grid) >= 3) else None
    _apply_three_line_borders(tbl, stat_start_row=stat_start)


def _render_docx(data: dict[str, Any]) -> bytes:
    from docx import Document
    from docx.shared import Pt
    from .regtable_office import _fixed_zip, _set_rfonts

    is_zh = bool(data["isZh"])
    ascii_font = "Times New Roman"
    east_asia_font = "SimSun" if is_zh else "Times New Roman"

    document = Document()
    props = document.core_properties
    props.created = props.modified = _FIXED_TIME
    props.author = props.last_modified_by = "Kausal"
    props.title = _clean_cell(data["title"], 200)
    props.revision = 1

    normal = document.styles["Normal"]
    normal.font.size = Pt(9)
    normal.font.name = ascii_font
    _set_rfonts(normal._element.get_or_add_rPr(), ascii_font, east_asia_font)

    p_title = document.add_paragraph()
    r_title = p_title.add_run(_clean_cell(data["title"], 200))
    r_title.bold = True
    r_title.font.size = Pt(10.5)
    _set_rfonts(r_title._r.get_or_add_rPr(), ascii_font, east_asia_font)

    _write_docx_three_line_table(
        document,
        data["mainHeaders"],
        data["mainRows"],
        ascii_font,
        east_asia_font,
        summary_last_row=True,
    )

    if data["mergeRows"]:
        p_sub = document.add_paragraph()
        r_sub = p_sub.add_run(_clean_cell(data["mergeTitle"], 200))
        r_sub.bold = True
        r_sub.font.size = Pt(10)
        _set_rfonts(r_sub._r.get_or_add_rPr(), ascii_font, east_asia_font)
        _write_docx_three_line_table(
            document,
            data["mergeHeaders"],
            data["mergeRows"],
            ascii_font,
            east_asia_font,
            summary_last_row=False,
        )

    for note in data["notes"]:
        p_note = document.add_paragraph()
        r_note = p_note.add_run(_clean_cell(note, 1200))
        r_note.font.size = Pt(8.5)
        _set_rfonts(r_note._r.get_or_add_rPr(), ascii_font, east_asia_font)

    buf = io.BytesIO()
    document.save(buf)
    return _fixed_zip(buf.getvalue())


def _build_filename(fmt: str, preset: str, delivery_id: Any) -> str:
    stem = "appendix-a1"
    if isinstance(delivery_id, str) and delivery_id.strip():
        clean_id = _SAFE_ID_RE.sub("", delivery_id.strip())[:8]
        if clean_id:
            stem = f"{stem}-{clean_id}"
    if preset != "default":
        stem = f"{stem}-{preset}"
    return f"{stem}.{fmt}"


def export_appendix_a1(params: Any) -> dict[str, Any]:
    """校验 sample_flow.json（及可选 data_checks.json）并渲染附录表 A1。"""
    if not isinstance(params, dict):
        return _err("INVALID_ARGUMENT", "请求参数必须是 JSON 对象。")
    fmt = params.get("format", "md")
    if not isinstance(fmt, str) or fmt not in APPENDIX_FORMATS:
        return _err("INVALID_ARGUMENT", f"format 必须是 {', '.join(APPENDIX_FORMATS)} 之一。")
    preset = params.get("preset", "default")
    if preset is None:
        preset = "default"
    if not isinstance(preset, str) or preset not in REPORT_PRESETS:
        return _err("INVALID_ARGUMENT", f"preset 必须是 {', '.join(REPORT_PRESETS)} 之一。")
    sample_flow = params.get("sampleFlow") if "sampleFlow" in params else params.get("sample_flow")
    if sample_flow is None:
        return _err("INVALID_ARGUMENT", "缺少 sampleFlow（sample_flow.json）数据。")

    from .dataprep import check_data_checks
    from .ledger import check_sample_flow

    problems = check_sample_flow(sample_flow)
    if problems:
        return _err("INVALID_SAMPLE_FLOW", "样本流转表校验失败：" + "；".join(problems))
    if len(sample_flow["steps"]) > _MAX_STEPS:
        return _err("INVALID_SAMPLE_FLOW", f"样本流转步骤超过上限（{_MAX_STEPS}）。")

    data_checks = params.get("dataChecks") if "dataChecks" in params else params.get("data_checks")
    if data_checks is not None:
        dc_problems = check_data_checks(data_checks)
        if dc_problems:
            return _err("INVALID_DATA_CHECKS", "数据校验文件无效：" + "；".join(dc_problems))

    title = params.get("title")
    if title is not None and not isinstance(title, str):
        return _err("INVALID_ARGUMENT", "title 必须是字符串。")

    data = build_appendix_a1_data(sample_flow, data_checks=data_checks, preset=preset, title=title)
    try:
        if fmt == "md":
            raw = _render_md(data)
        elif fmt == "tex":
            raw = _render_tex(data)
        else:
            raw = _render_docx(data)
    except Exception as exc:  # noqa: BLE001
        return _err("APPENDIX_RENDER_ERROR", f"附录表 A1 渲染失败：{exc}")

    return {
        "ok": True,
        "contentBase64": base64.b64encode(raw).decode("ascii"),
        "mimeType": _MIME_TYPES[fmt],
        "filename": _build_filename(fmt, preset, params.get("deliveryId")),
        "byteLength": len(raw),
    }


def _reject_constant(token: str) -> Any:
    raise ValueError(f"非法 JSON 数值常量：{token}")


def _main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        print(json.dumps(_err("INVALID_ARGUMENT", "stdin 输入为空。"), ensure_ascii=False))
        return 0
    try:
        req = json.loads(raw, parse_constant=_reject_constant)
    except ValueError as exc:
        print(json.dumps(_err("INVALID_ARGUMENT", f"JSON 解析失败：{exc}"), ensure_ascii=False))
        return 0
    if not isinstance(req, dict) or req.get("op") != "export_appendix_a1":
        print(json.dumps(_err("UNKNOWN_OP", "仅支持 export_appendix_a1 操作。"), ensure_ascii=False))
        return 0
    result = export_appendix_a1(req.get("params"))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
