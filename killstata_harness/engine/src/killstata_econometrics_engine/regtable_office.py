"""同一论文表的Office字节渲染；不估计、不写文件、不认证来源。"""
from __future__ import annotations

from datetime import datetime
import io
import json
import math
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from .regtable import _AR_F_TABLE_SCHEMA, _need

__all__ = ["render_regression_table_office"]
_FIXED_TIME = datetime(2000, 1, 1)
_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_NUMBER = re.compile(r"[+-]?\d+(?:\.\d+)?")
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


def _validated(table):
    _need(isinstance(table, dict) and table.get("schema") in ("killstata_regression_table", _AR_F_TABLE_SCHEMA)
          and type(table.get("version")) is int and table["version"] == 1, "table", "需要version 1论文表。")
    ar_f = table["schema"] == _AR_F_TABLE_SCHEMA
    options, models, rows = (table.get(key) for key in ("options", "models", "rows"))
    _need(isinstance(options, dict) and type(options.get("precision")) is int and 0 <= options["precision"] <= 12
          and options.get("uncertainty") in ("se", "ci") and type(options.get("stars")) is bool,
          "table/options", "论文表显示选项无效。")
    _need(isinstance(models, list) and 0 < len(models) < 16384, "table/models", "模型数必须在1至16383之间。")
    _need(isinstance(rows, list) and len(rows) < 1048576, "table/rows", "论文表行数超过Office支持范围。")
    headings, ids = ["AR-F result" if ar_f else "Term"], set()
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
        headings.append(_text(f"{label} ({model['role']}; {identifier})", field + "/label"))
        model_rows.append([identifier, label, model["role"], model["content_sha256"]])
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
    notes = [_NOTICE, _AR_F_NUMERIC_NOTE] if ar_f else [_NOTICE, _NUMERIC_NOTE, "unknown=?, absent=—, not_applicable=n/a"]
    notes.extend(["options=" + _json(options, "table/options"), "notes=" + _json(table.get("notes"), "table/notes")])
    for note in notes:
        _text(note, "table/notes")
    return grid, source_rows, model_rows, notes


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


def render_regression_table_office(table, format):
    """返回DOCX/XLSX bytes；调用方负责受控路径、冻结与交付。"""
    _need(isinstance(format, str) and format in ("docx", "xlsx"), "format", "只支持docx/xlsx。")
    grid, source_rows, model_rows, notes = _validated(table)
    ar_f = table["schema"] == _AR_F_TABLE_SCHEMA
    title = "AR-F confidence set" if ar_f else "Regression table"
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
        document.styles["Normal"].font.size = Pt(9)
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
        sheet.freeze_panes = "B2"
        for values in grid:
            sheet.append(values)
            for cell in sheet[sheet.max_row]:
                cell.data_type = "s"
                cell.alignment = Alignment(wrap_text=True, vertical="top")
        for i, row in enumerate(table["rows"], 2):
            for j, source in enumerate(row["cells"], 2):
                value = source["value"]
                if source["state"] == "known" and type(value) in (int, float) and abs(value) < 1e15 and math.isfinite(value) and _NUMBER.fullmatch(source["display"]):
                    decimals = len(source["display"].split(".", 1)[1]) if "." in source["display"] else 0
                    if f"{value:.{decimals}f}" == source["display"] and not (value == 0 and source["display"].startswith("-")):
                        cell = sheet.cell(i, j, value)
                        cell.data_type = "n"
                        cell.number_format = "0." + "0" * decimals if decimals else "0"
        sheet.column_dimensions["A"].width = 30
        for cell in sheet[1]:
            cell.font = Font(bold=True)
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
