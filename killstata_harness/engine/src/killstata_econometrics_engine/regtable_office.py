"""同一论文表的Office字节渲染；不估计、不写文件、不认证来源。"""
from __future__ import annotations

from datetime import datetime
import io
import json
import math
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from .regtable import REPORT_PRESETS, _AR_F_TABLE_SCHEMA, _filter_rows_for_indices, _need, _validate_sections

__all__ = ["render_regression_table_office"]
_FIXED_TIME = datetime(2000, 1, 1)
_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_NUMBER = re.compile(r"[+-]?\d+(?:\.\d+)?")
_ZH_PRESETS = ("ej_zh", "glsj_zh")
_NOTICE = "Source references do not certify provenance or scientific validity."
_NUMERIC_NOTE = (
    "Regression numeric cells retain the value with a display number format; Excel may round beyond 15 digits. "
    "Sources.value_json retains the original JSON value. Starred/uncertainty/unknown cells are literal text. "
    "Sources pointer (root) denotes the empty RFC6901 pointer."
)
_AR_F_NUMERIC_NOTE = (
    "The table displays interval notation. Sources.value_json retains exact bounds, endpoint inclusion and statistics. "
    "Sources pointer (root) denotes the empty RFC6901 pointer."
)


def _text(value, field):
    _need(isinstance(value, str), field, "Office文本必须是字符串。")
    _need(not _BAD_XML.search(value), field, "Office文本含非法XML字符。")
    _need(len(value.encode("utf-16-le")) // 2 <= 32767, field, "Office单元格文本不能超过32767个UTF-16单位。")
    return value


def _json(value, field):
    try:
        return _text(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False), field)
    except (ValueError, TypeError, OverflowError, RecursionError) as error:
        _need(False, field, f"Office原值无法无损表示为JSON：{error.__class__.__name__}。")


def _journal_footnote(preset, uncertainty, stars):
    if preset in _ZH_PRESETS:
        unc_text = {"t": "括号内为 t 值", "se": "括号内为标准误", "ci": "方括号内为置信区间"}[uncertainty]
        if stars:
            return f"注：{unc_text}；***、**、* 分别表示在 1%、5%、10% 水平上显著。"
        return f"注：{unc_text}。"
    unc_text = {"t": "t-statistics in parentheses", "se": "Standard errors in parentheses", "ci": "Confidence intervals in brackets"}[uncertainty]
    if stars:
        return f"Notes: {unc_text}. *** p < 0.01, ** p < 0.05, * p < 0.10."
    return f"Notes: {unc_text}."


def _validated(table):
    _need(isinstance(table, dict) and table.get("schema") in ("killstata_regression_table", _AR_F_TABLE_SCHEMA)
          and type(table.get("version")) is int and table["version"] == 1, "table", "需要version 1论文表。")
    ar_f = table["schema"] == _AR_F_TABLE_SCHEMA
    options, models, rows = (table.get(key) for key in ("options", "models", "rows"))
    _need(isinstance(options, dict) and type(options.get("precision")) is int and 0 <= options["precision"] <= 12
          and options.get("uncertainty") in ("se", "ci", "t") and type(options.get("stars")) is bool,
          "table/options", "论文表显示选项无效。")
    preset = options.get("preset", "default")
    _need(isinstance(preset, str) and preset in REPORT_PRESETS, "table/options/preset", "不支持的期刊体例预设。")
    _need(isinstance(models, list) and 0 < len(models) < 16384, "table/models", "模型数必须在1至16383之间。")
    _need(isinstance(rows, list) and len(rows) < 1048576, "table/rows", "论文表行数超过Office支持范围。")
    term_heading = "AR-F result" if ar_f else ("变量" if preset in _ZH_PRESETS else ("Variable" if preset != "default" else "Term"))
    headings, ids = [term_heading], set()
    model_rows = []
    for i, model in enumerate(models):
        field = f"table/models/{i}"
        _need(isinstance(model, dict), field, "模型元数据必须是对象。")
        identifier, label = (_text(model.get(key), field + "/" + key) for key in ("id", "label"))
        _need(bool(identifier.strip()) and identifier not in ids and bool(label.strip()), field, "模型ID必须唯一且ID/标签非空。")
        _need(model.get("role") in ("main", "robustness", "exploratory"), field + "/role", "模型角色不受支持。")
        _need(isinstance(model.get("content_sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", model["content_sha256"]),
              field + "/content_sha256", "模型需要实际结果SHA256。")
        ids.add(identifier)
        if preset == "default":
            headings.append(_text(f"{label} ({model['role']}; {identifier})", field + "/label"))
        else:
            headings.append(_text(label, field + "/label"))
        model_rows.append([identifier, label, model["role"], model["content_sha256"]])
    if table.get("sections") is not None:
        _validate_sections(table["sections"], ids)
    grid, source_rows = [headings], []
    for i, row in enumerate(rows):
        field = f"table/rows/{i}"
        _need(isinstance(row, dict) and isinstance(row.get("cells"), list) and len(row["cells"]) == len(models),
              field, "论文表行必须与模型列对齐。")
        grid.append([_text(row.get("label"), field + "/label")])
        for j, cell in enumerate(row["cells"]):
            field = f"table/rows/{i}/cells/{j}"
            _need(isinstance(cell, dict) and cell.get("state") in ("known", "unknown", "absent", "not_applicable")
                  and "value" in cell, field, "论文表单元格缺少状态或原值。")
            grid[-1].append(_text(cell.get("display"), field + "/display"))
            original = _json(cell["value"], field + "/value")
            _need(isinstance(cell.get("sources"), list) and bool(cell["sources"]), field + "/sources", "每个单元格必须保留结果字段来源。")
            for source in cell["sources"]:
                _need(isinstance(source, dict) and set(source) == {"result_id", "content_sha256", "pointer"}
                      and source["result_id"] == models[j]["id"] and source["content_sha256"] == models[j]["content_sha256"],
                      field + "/sources", "单元格来源必须与该模型的ID和实际SHA相符。")
                pointer = _text(source["pointer"], field + "/sources/pointer")
                _need((not pointer or pointer.startswith("/")) and not re.search(r"~(?![01])", pointer),
                      field + "/sources/pointer", "来源字段必须是RFC6901指针。")
                source_rows.append([i + 1, j + 1, cell["state"], original, source["result_id"], source["content_sha256"], pointer or "(root)"])
            _text(f"R{i + 1}C{j + 1} {cell['state']} value_json={original} sources={_json(cell['sources'], field + '/sources')}", field)
    _need(len(source_rows) < 1048576, "table/sources", "来源记录超过Excel支持范围。")
    if preset == "default":
        notes = [_NOTICE, _AR_F_NUMERIC_NOTE] if ar_f else [_NOTICE, _NUMERIC_NOTE, "unknown=?, absent=—, not_applicable=n/a"]
        notes.extend(["options=" + _json(options, "table/options"), "notes=" + _json(table.get("notes"), "table/notes")])
    else:
        notes = [_journal_footnote(preset, options["uncertainty"], options["stars"])]
    for note in notes:
        _text(note, "table/notes")
    return grid, source_rows, model_rows, notes, preset


def _fixed_zip(raw):
    """固定容器元数据；不修改文件内部的结果/单元格内容。"""
    output = io.BytesIO()
    with ZipFile(io.BytesIO(raw)) as source, ZipFile(output, "w", compression=ZIP_DEFLATED) as target:
        for name in sorted(source.namelist()):
            info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o600 << 16
            target.writestr(info, source.read(name))
    return output.getvalue()


def _set_rfonts(rpr, ascii_font, east_asia_font):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    for child in list(rpr):
        if child.tag == qn("w:rFonts"):
            rpr.remove(child)
    el = OxmlElement("w:rFonts")
    el.set(qn("w:ascii"), ascii_font)
    el.set(qn("w:hAnsi"), ascii_font)
    el.set(qn("w:cs"), ascii_font)
    el.set(qn("w:eastAsia"), east_asia_font)
    rpr.insert(0, el)


def _apply_three_line_borders(docx_table, stat_start_row=None):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    tbl = docx_table._tbl
    tbl_pr = tbl.tblPr
    for child in list(tbl_pr):
        if child.tag in (qn("w:tblStyle"), qn("w:tblBorders")):
            tbl_pr.remove(child)

    tbl_borders = OxmlElement("w:tblBorders")
    for side, val, sz in (
        ("top", "single", "12"),
        ("bottom", "single", "12"),
        ("left", "none", "0"),
        ("right", "none", "0"),
        ("insideH", "none", "0"),
        ("insideV", "none", "0"),
    ):
        b = OxmlElement(f"w:{side}")
        b.set(qn("w:val"), val)
        b.set(qn("w:sz"), sz)
        b.set(qn("w:space"), "0")
        b.set(qn("w:color"), "000000" if val == "single" else "auto")
        tbl_borders.append(b)
    tbl_pr.append(tbl_borders)

    def set_row_borders(row_idx, *, top=None, bottom=None):
        if row_idx < 0 or row_idx >= len(docx_table.rows):
            return
        for cell in docx_table.rows[row_idx].cells:
            tc_pr = cell._tc.get_or_add_tcPr()
            for child in list(tc_pr):
                if child.tag == qn("w:tcBorders"):
                    tc_pr.remove(child)
            tc_borders = OxmlElement("w:tcBorders")
            for side, spec in (("top", top), ("bottom", bottom), ("left", ("none", "0")), ("right", ("none", "0"))):
                if spec is None:
                    continue
                val, sz = spec
                b = OxmlElement(f"w:{side}")
                b.set(qn("w:val"), val)
                b.set(qn("w:sz"), sz)
                b.set(qn("w:space"), "0")
                b.set(qn("w:color"), "000000" if val == "single" else "auto")
                tc_borders.append(b)
            tc_pr.append(tc_borders)

    # 顶线 1.5pt (sz=12), 表头下横线 0.75pt (sz=6), 末行底线 1.5pt (sz=12)
    last_idx = len(docx_table.rows) - 1
    set_row_borders(0, top=("single", "12"), bottom=("single", "6"))
    has_stat_midline = stat_start_row is not None and 1 < stat_start_row <= last_idx
    if has_stat_midline and stat_start_row < last_idx:
        set_row_borders(stat_start_row, top=("single", "6"))
    if last_idx > 0:
        set_row_borders(
            last_idx,
            top=("single", "6") if (has_stat_midline and stat_start_row == last_idx) else None,
            bottom=("single", "12"),
        )


def _write_journal_docx_table(document, grid_rows, rows_meta, ascii_font, east_asia_font):
    body = document.add_table(rows=1, cols=len(grid_rows[0]))
    for i, values in enumerate(grid_rows):
        cells = body.rows[0].cells if i == 0 else body.add_row().cells
        for cell, value in zip(cells, values):
            cell.text = ""
            p = cell.paragraphs[0]
            run = p.add_run(value)
            if i == 0:
                run.bold = True
            _set_rfonts(run._r.get_or_add_rPr(), ascii_font, east_asia_font)
    stat_start = next((idx + 1 for idx, r in enumerate(rows_meta) if r.get("kind") == "statistic"), None)
    _apply_three_line_borders(body, stat_start_row=stat_start)
    return body


def render_regression_table_office(table, format):
    """返回DOCX/XLSX bytes；调用方负责受控路径、冻结与交付。"""
    _need(isinstance(format, str) and format in ("docx", "xlsx"), "format", "只支持docx/xlsx。")
    grid, source_rows, model_rows, notes, preset = _validated(table)
    ar_f = table["schema"] == _AR_F_TABLE_SCHEMA
    is_zh = preset in _ZH_PRESETS
    title = "AR-F confidence set" if ar_f else ("实证回归结果" if is_zh else "Regression table")
    output = io.BytesIO()
    if format == "docx":
        from docx import Document
        from docx.shared import Pt

        document = Document()
        properties = document.core_properties
        properties.created = properties.modified = _FIXED_TIME
        properties.author = properties.last_modified_by = "Kausal"
        properties.title = title
        properties.revision = 1
        document.styles["Normal"].font.size = Pt(9 if preset == "default" else 10.5)

        if preset == "default" and table.get("sections") is None:
            document.add_heading(title, level=1)
            body = document.add_table(rows=1, cols=len(grid[0]))
            body.style = "Table Grid"
            for i, values in enumerate(grid):
                cells = body.rows[0].cells if i == 0 else body.add_row().cells
                for cell, value in zip(cells, values):
                    cell.text = value
            for note in notes:
                document.add_paragraph(note)
            document.add_heading("Models and source results", level=2)
            for identifier, label, role, digest in model_rows:
                document.add_paragraph(f"{identifier} | {label} | {role} | SHA256 {digest}")
            document.add_heading("Cell source references", level=2)
            for i, row in enumerate(table["rows"], 1):
                for j, cell in enumerate(row["cells"], 1):
                    document.add_paragraph(f"R{i}C{j} {cell['state']} value_json={_json(cell['value'], 'table/value')} sources={_json(cell['sources'], 'table/sources')}")
        else:
            ascii_font = "Times New Roman"
            east_asia_font = "SimSun" if is_zh else "Times New Roman"
            _set_rfonts(document.styles["Normal"]._element.get_or_add_rPr(), ascii_font, east_asia_font)
            document.styles["Normal"].font.name = ascii_font

            p_title = document.add_paragraph()
            r_title = p_title.add_run(title)
            r_title.bold = True
            _set_rfonts(r_title._r.get_or_add_rPr(), ascii_font, east_asia_font)

            sections = table.get("sections")
            if sections is None:
                _write_journal_docx_table(document, grid, table["rows"], ascii_font, east_asia_font)
            else:
                model_index = {m["id"]: idx for idx, m in enumerate(table["models"])}
                for sec in sections:
                    p_sec = document.add_paragraph()
                    r_sec = p_sec.add_run(_text(sec["title"], "sections/title"))
                    r_sec.bold = True
                    _set_rfonts(r_sec._r.get_or_add_rPr(), ascii_font, east_asia_font)

                    col_indices = [model_index[mid] for mid in sec["modelIds"]]
                    sec_rows = _filter_rows_for_indices(table["rows"], col_indices)
                    sec_headings = [grid[0][0], *[grid[0][idx + 1] for idx in col_indices]]
                    sec_grid = [sec_headings, *[[r["label"], *[c["display"] for c in r["cells"]]] for r in sec_rows]]
                    _write_journal_docx_table(document, sec_grid, sec_rows, ascii_font, east_asia_font)

            for note in notes:
                p_note = document.add_paragraph()
                r_note = p_note.add_run(note)
                _set_rfonts(r_note._r.get_or_add_rPr(), ascii_font, east_asia_font)
        document.save(output)
    else:
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Font
        from openpyxl.writer.excel import ExcelWriter

        workbook = Workbook()
        workbook.properties.created = workbook.properties.modified = _FIXED_TIME
        workbook.properties.creator = workbook.properties.lastModifiedBy = "Kausal"
        workbook.properties.title = title
        sheet = workbook.active
        sheet.title = "AR-F" if ar_f else "Regression"

        def _write_xlsx_block(block_grid: list[list[str]], block_rows: list[dict], header_row_idx: int) -> None:
            for values in block_grid:
                sheet.append(values)
                for cell in sheet[sheet.max_row]:
                    cell.data_type = "s"
                    cell.alignment = Alignment(wrap_text=True, vertical="top")
            for i, row in enumerate(block_rows, header_row_idx + 1):
                for j, source in enumerate(row["cells"], 2):
                    value = source["value"]
                    display = source["display"]
                    if source["state"] == "known" and type(value) in (int, float) and abs(value) < 1e15 and math.isfinite(value):
                        if type(value) is int and f"{value:,}" == display and "," in display:
                            cell = sheet.cell(i, j, value)
                            cell.data_type = "n"
                            cell.number_format = "#,##0"
                        elif _NUMBER.fullmatch(display):
                            decimals = len(display.split(".", 1)[1]) if "." in display else 0
                            if f"{value:.{decimals}f}" == display and not (value == 0 and display.startswith("-")):
                                cell = sheet.cell(i, j, value)
                                cell.data_type = "n"
                                cell.number_format = "0." + "0" * decimals if decimals else "0"
            for cell in sheet[header_row_idx]:
                cell.font = Font(bold=True)

        sections = table.get("sections")
        if sections is None:
            sheet.freeze_panes = "B2"
            _write_xlsx_block(grid, table["rows"], header_row_idx=1)
        else:
            model_index = {m["id"]: idx for idx, m in enumerate(table["models"])}
            for s_idx, sec in enumerate(sections):
                if s_idx > 0:
                    sheet.append([])
                sheet.append([_text(sec["title"], "sections/title")])
                title_cell = sheet[sheet.max_row][0]
                title_cell.data_type = "s"
                title_cell.font = Font(bold=True)
                col_indices = [model_index[mid] for mid in sec["modelIds"]]
                sec_rows = _filter_rows_for_indices(table["rows"], col_indices)
                sec_headings = [grid[0][0], *[grid[0][idx + 1] for idx in col_indices]]
                sec_grid = [sec_headings, *[[r["label"], *[c["display"] for c in r["cells"]]] for r in sec_rows]]
                _write_xlsx_block(sec_grid, sec_rows, header_row_idx=sheet.max_row + 1)
        sheet.column_dimensions["A"].width = 30
        sheets = [
            ("Sources", [["row", "model_column", "state", "value_json", "result_id", "content_sha256", "pointer"], *source_rows]),
            ("Models", [["id", "label", "role", "content_sha256"], *model_rows]),
            ("Notes", [[note] for note in notes]),
        ]
        for name, rows in sheets:
            sheet = workbook.create_sheet(name)
            for values in rows:
                sheet.append(values)
                for cell in sheet[sheet.max_row]:
                    if type(cell.value) is str:
                        cell.data_type = "s"
            sheet.freeze_panes = "A2"
        # Workbook.save会覆盖modified为当前时间；固定属性后直接使用同库writer。
        archive = ZipFile(output, "w", ZIP_DEFLATED, allowZip64=True)
        ExcelWriter(workbook, archive).save()
        workbook.close()
    return _fixed_zip(output.getvalue())
