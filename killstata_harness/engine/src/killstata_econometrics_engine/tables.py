"""研究数据表的读取层：按真实格式读取、上传后生成“读取说明”、按用户确认的方式读成数据框。

原则
- 按文件头识别格式，不信扩展名：xlsx（openpyxl）、真 xls（xlrd）、Excel 2003 XML 表格（自行解析）、CSV/TSV；
  伪装成 xls 的 HTML 表格明确报错。
- 不静默改数据：缺失符号、文本型数字、前导零代码、公式无缓存值、无法解析的单元格都要计数并写进读取回执。
- 读取方式（工作表、表头行、列名行、尾注行、按文本读的列）由用户在界面上确认，Gateway 把确认结果写到
  inputs/.ks-meta/<文件名>.read.json（沙箱内只读）；read_table 读到它就必须照办，与之冲突的参数直接报错。
- 原始文件到数据框的转换必须发生在入口脚本里，复现才会覆盖它；parquet 只是缓存，不是数据阶段。

命令行：python -m killstata_econometrics_engine.tables profile <文件>   → 打印读取说明 JSON
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import math
import os
import re
import sys
from importlib import metadata
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Iterable
from xml.etree import ElementTree as ET

from .errors import EngineError
from .source_snapshot import stable_source_copy

NA_MARKERS = ("", "—", "——", "-", "--", "…", "...", "..", "NA", "N/A", "n/a", "#N/A", "NULL", "null", "nan", "NaN")
EXCEL_FORMATS = {"xlsx", "xls", "spreadsheetml"}
PROFILE_SAMPLE_ROWS = 20000
PREVIEW_ROWS, PREVIEW_COLS = 15, 40
BIG_XLSX_BYTES = 30 * 1024 * 1024
_READ_RULES = {"rawCells": "typed-cells-v2", "names": "header-names-v1",
               "conversion": "table-conversion-v2", "emptyRows": "raw-empty-kind-only-v1"}
_NUM = re.compile(r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$", re.ASCII)
_LEADING_ZERO = re.compile(r"^0\d+$")
_CJK = re.compile(r"[一-鿿]")
_ASCII_ID = re.compile(r"^[A-Za-z_][A-Za-z0-9_\.]*$")
_UNIT_WORDS = ("没有单位", "单位", "元", "万元", "亿元", "%", "％", "个", "人", "年", "次", "股", "倍")
_FOOTER = re.compile(r"(数据来源|资料来源|来源[:：]|注[:：]|说明[:：]|^注\s|Source|Note)", re.I)

# 单元格：(值, 类型)。类型：empty / number / text / date / bool / formula（公式但没有缓存值）/ error
Cell = tuple[Any, str]


def _err(code: str, msg: str, **details: Any) -> EngineError:
    return EngineError(code, msg, details=details)


# ---------------------------------------------------------------- 格式识别

def sniff_format(path: str | os.PathLike[str]) -> str:
    p = Path(path)
    with open(p, "rb") as f:
        head = f.read(2048)
    if head.startswith(b"PK\x03\x04"):
        return "xlsx"
    if head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "xls"
    text = head.lstrip(b"\xef\xbb\xbf").lstrip().lower()
    if text.startswith(b"<?xml") and b"urn:schemas-microsoft-com:office:spreadsheet" in head.lower():
        return "spreadsheetml"
    if text.startswith(b"<?xml"):
        with open(p, "rb") as f:
            if b"urn:schemas-microsoft-com:office:spreadsheet" in f.read(65536).lower():
                return "spreadsheetml"
    if text.startswith((b"<html", b"<!doctype html", b"<table", b"<meta")) or b"<table" in text[:512]:
        return "html"
    ext = p.suffix.lower()
    if ext in {".csv", ".txt"}:
        return "csv"
    if ext == ".tsv":
        return "tsv"
    if ext in {".xlsx", ".xlsm", ".xls"}:
        return "unknown"
    return "csv" if _looks_texty(head) else "unknown"


def _looks_texty(b: bytes) -> bool:
    try:
        b.decode("utf-8")
        return True
    except UnicodeDecodeError:
        try:
            b.decode("gb18030")
            return True
        except UnicodeDecodeError:
            return False


def _unsupported(fmt: str, path: Path) -> EngineError:
    if fmt == "html":
        return _err("DATA_FORMAT_UNSUPPORTED", f"{path.name} 扩展名是表格，但内容其实是网页（HTML）表格。请在 Excel 里打开后“另存为 .xlsx”再上传。")
    return _err("DATA_FORMAT_UNSUPPORTED", f"无法识别 {path.name} 的格式。支持 .xlsx、.xls、Excel 2003 XML 表格、.csv、.tsv。")


# ---------------------------------------------------------------- 读取原始单元格

class Sheet:
    def __init__(self, name: str, hidden: bool, rows: list[list[Cell]], merged: list[str] | None, truncated: bool = False):
        self.name, self.hidden, self.rows, self.merged, self.truncated = name, hidden, rows, merged, truncated

    @property
    def ncols(self) -> int:
        return max((len(r) for r in self.rows), default=0)


def _kind(v: Any) -> str:
    if v is None:
        return "empty"
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, (int, float)):
        return "error" if isinstance(v, float) and math.isnan(v) else "number"
    if isinstance(v, (_dt.datetime, _dt.date, _dt.time)):
        return "date"
    if isinstance(v, str):
        return "empty" if v == "" else ("error" if v.startswith("#") and v.endswith(("!", "?", "/0!", "A")) and len(v) <= 8 else "text")
    return "text"


def _trim(rows: list[list[Cell]]) -> list[list[Cell]]:
    out = [list(r) for r in rows]
    for r in out:
        while r and r[-1][1] == "empty":
            r.pop()
    while out and not out[-1]:
        out.pop()
    return out


def _read_xlsx(path: Path, sheet: str | None, max_rows: int | None) -> list[Sheet]:
    import openpyxl

    big = path.stat().st_size > BIG_XLSX_BYTES
    wb_v = openpyxl.load_workbook(path, data_only=True, read_only=big)
    wb_f = openpyxl.load_workbook(path, data_only=False, read_only=True)
    out = []
    for ws in wb_v.worksheets:
        if sheet is not None and ws.title != sheet:
            continue
        hidden = getattr(ws, "sheet_state", "visible") != "visible"
        merged = None if big else [str(r) for r in ws.merged_cells.ranges]
        rows: list[list[Cell]] = []
        truncated = False
        fv = wb_f[ws.title].iter_rows(values_only=True)
        for i, vals in enumerate(ws.iter_rows(values_only=True)):
            if max_rows is not None and i >= max_rows:
                truncated = True
                break
            fvals = next(fv, ())
            row: list[Cell] = []
            for j, v in enumerate(vals):
                f = fvals[j] if j < len(fvals) else None
                if v is None and isinstance(f, str) and f.startswith("="):
                    row.append((f, "formula"))
                else:
                    row.append((v, _kind(v)))
            rows.append(row)
        out.append(Sheet(ws.title, hidden, _trim(rows), merged, truncated))
    wb_v.close()
    wb_f.close()
    return out


def _read_xls(path: Path, sheet: str | None, max_rows: int | None) -> list[Sheet]:
    import xlrd

    try:
        book = xlrd.open_workbook(path, formatting_info=True, on_demand=True)
        with_merged = True
    except Exception:
        book = xlrd.open_workbook(path, on_demand=True)
        with_merged = False
    out = []
    for sh in book.sheets():
        if sheet is not None and sh.name != sheet:
            continue
        rows: list[list[Cell]] = []
        n = sh.nrows if max_rows is None else min(sh.nrows, max_rows)
        for i in range(n):
            row: list[Cell] = []
            for j in range(sh.ncols):
                c = sh.cell(i, j)
                t = c.ctype
                if t == xlrd.XL_CELL_EMPTY or t == xlrd.XL_CELL_BLANK:
                    row.append((None, "empty"))
                elif t == xlrd.XL_CELL_NUMBER:
                    row.append((c.value, "number"))
                elif t == xlrd.XL_CELL_DATE:
                    try:
                        row.append((xlrd.xldate_as_datetime(c.value, book.datemode), "date"))
                    except Exception:
                        row.append((c.value, "number"))
                elif t == xlrd.XL_CELL_BOOLEAN:
                    row.append((bool(c.value), "bool"))
                elif t == xlrd.XL_CELL_ERROR:
                    row.append((xlrd.error_text_from_code.get(c.value, "#ERR"), "error"))
                else:
                    row.append((c.value, _kind(c.value)))
            rows.append(row)
        merged = None
        if with_merged:
            from openpyxl.utils import get_column_letter
            merged = [f"{get_column_letter(c0 + 1)}{r0 + 1}:{get_column_letter(c1)}{r1}" for r0, r1, c0, c1 in sh.merged_cells]
        out.append(Sheet(sh.name, sh.visibility != 0, _trim(rows), merged, max_rows is not None and sh.nrows > max_rows))
    return out


_SS = "{urn:schemas-microsoft-com:office:spreadsheet}"
_X = "{urn:schemas-microsoft-com:office:excel}"


def _read_spreadsheetml(path: Path, sheet: str | None, max_rows: int | None) -> list[Sheet]:
    root = ET.parse(path).getroot()
    out = []
    for ws in root.iter(f"{_SS}Worksheet"):
        name = ws.get(f"{_SS}Name") or "Sheet"
        if sheet is not None and name != sheet:
            continue
        opts = ws.find(f"{_X}WorksheetOptions")
        vis = opts.find(f"{_X}Visible") if opts is not None else None
        hidden = vis is not None and "hidden" in (vis.text or "").lower()
        rows: list[list[Cell]] = []
        merged: list[str] = []
        truncated = False
        table = ws.find(f"{_SS}Table")
        r_idx = 0
        for row_el in (table.findall(f"{_SS}Row") if table is not None else []):
            if row_el.get(f"{_SS}Index"):
                target = int(row_el.get(f"{_SS}Index")) - 1
                while r_idx < target:
                    rows.append([])
                    r_idx += 1
            if max_rows is not None and r_idx >= max_rows:
                truncated = True
                break
            row: list[Cell] = []
            for cell in row_el.findall(f"{_SS}Cell"):
                if cell.get(f"{_SS}Index"):
                    while len(row) < int(cell.get(f"{_SS}Index")) - 1:
                        row.append((None, "empty"))
                data = cell.find(f"{_SS}Data")
                if data is None:
                    v: Cell = ("=" + cell.get(f"{_SS}Formula", ""), "formula") if cell.get(f"{_SS}Formula") else (None, "empty")
                else:
                    t, s = data.get(f"{_SS}Type"), "".join(data.itertext())
                    if t == "Number":
                        v = (s if s.strip() else None, "number" if s.strip() else "empty")
                    elif t == "DateTime":
                        try:
                            v = (_dt.datetime.fromisoformat(s.strip()), "date")
                        except ValueError:
                            v = (s, "text")
                    elif t == "Boolean":
                        v = (s.strip() == "1", "bool")
                    elif t == "Error":
                        v = (s, "error")
                    else:
                        v = (s, _kind(s))
                across = int(cell.get(f"{_SS}MergeAcross", "0"))
                down = int(cell.get(f"{_SS}MergeDown", "0"))
                if across or down:
                    from openpyxl.utils import get_column_letter
                    c0 = len(row)
                    merged.append(f"{get_column_letter(c0 + 1)}{r_idx + 1}:{get_column_letter(c0 + across + 1)}{r_idx + down + 1}")
                row.append(v)
                row.extend([(None, "empty")] * across)
            rows.append(row)
            r_idx += 1
        out.append(Sheet(name, hidden, _trim(rows), merged, truncated))
    return out


def _decode(raw: bytes) -> tuple[str, str]:
    for enc in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc), enc
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1"), "latin-1"


def _read_delimited(path: Path, fmt: str, max_rows: int | None) -> tuple[list[Sheet], dict[str, Any]]:
    import csv
    import io

    text, enc = _decode(path.read_bytes())
    if fmt == "tsv":
        delim = "\t"
    else:
        sample = text[:20000]
        try:
            delim = csv.Sniffer().sniff(sample, delimiters=",;\t|").delimiter
        except csv.Error:
            delim = ","
    rows: list[list[Cell]] = []
    truncated = False
    for i, rec in enumerate(csv.reader(io.StringIO(text), delimiter=delim)):
        if max_rows is not None and i >= max_rows:
            truncated = True
            break
        rows.append([((v if v != "" else None), ("empty" if v == "" else "text")) for v in rec])
    return [Sheet(path.name, False, _trim(rows), [], truncated)], {"encoding": enc, "delimiter": delim}


def _load(path: Path, sheet: str | None = None, max_rows: int | None = None) -> tuple[str, list[Sheet], dict[str, Any]]:
    fmt = sniff_format(path)
    extra: dict[str, Any] = {}
    if fmt == "xlsx":
        sheets = _read_xlsx(path, sheet, max_rows)
    elif fmt == "xls":
        sheets = _read_xls(path, sheet, max_rows)
    elif fmt == "spreadsheetml":
        sheets = _read_spreadsheetml(path, sheet, max_rows)
    elif fmt in {"csv", "tsv"}:
        sheets, extra = _read_delimited(path, fmt, max_rows)
    else:
        raise _unsupported(fmt, path)
    if sheet is not None and fmt in EXCEL_FORMATS and not sheets:
        raise _err("DATA_SHEET_NOT_FOUND", f"{path.name} 中没有名为「{sheet}」的工作表。")
    return fmt, sheets, extra


# ---------------------------------------------------------------- 单元格判读

def _show(v: Any, kind: str) -> str:
    if kind == "empty" or v is None:
        return ""
    if kind == "number" and isinstance(v, float) and v.is_integer() and abs(v) < 1e15:
        return str(int(v))
    if kind == "date" and isinstance(v, _dt.datetime) and v.time() == _dt.time(0):
        return v.date().isoformat()
    if kind == "date":
        return v.isoformat()
    return str(v)


def _text_number(s: str) -> Decimal | float | None:
    t = s.strip().replace(",", "").replace("，", "").replace(" ", "")
    if not _NUM.match(t):
        return None
    try:
        number = Decimal(t)
    except InvalidOperation:
        return None
    # 保留既有科学计数溢出的非有限值计数；不展开巨大指数或构造巨型 int。
    return float(number) if "e" in t.lower() and not math.isfinite(float(number)) else number


def _row_is_data(row: list[Cell]) -> bool:
    filled = [c for c in row if c[1] != "empty"]
    if not filled:
        return False
    numeric = sum(1 for v, k in filled if k in {"number", "date"} or (k == "text" and _text_number(v) is not None and not _LEADING_ZERO.match(v.strip())))
    return numeric / len(filled) >= 0.3


def _is_year_header(row: list[Cell], below: list[Cell]) -> bool:
    """年鉴宽表的年份行：首格为空、下一行首格是文本、其余非空单元格都是 1900–2100 的整数年份。"""
    if not row or row[0][1] != "empty" or not below or below[0][1] != "text":
        return False
    vals = [v for v, k in row[1:] if k != "empty"]
    if len(vals) < 2:
        return False
    def year(v: Any) -> bool:
        try:
            f = float(str(v).strip())
        except ValueError:
            return False
        return f.is_integer() and 1900 <= f <= 2100
    return all(year(v) for v in vals)


def guess_layout(sheet: Sheet) -> dict[str, Any]:
    rows = sheet.rows
    first = next((i for i, r in enumerate(rows) if any(k != "empty" for _, k in r)), 0)
    data_start = next((i for i in range(first, min(len(rows), first + 12)) if _row_is_data(rows[i])), None)
    if data_start is None:
        return {"headerRows": 1 + first, "nameRow": 1 + first, "namesMode": "row", "footerRows": 0, "reason": "前 12 行没有找到以数值为主的行，暂按第一行是表头处理，请人工确认。", "confidence": "low"}
    year_header = False
    while data_start + 1 < len(rows) and data_start - first < 5 and _is_year_header(rows[data_start], rows[data_start + 1]):
        data_start += 1
        year_header = True
    header_rows = data_start
    reason = f"第 {data_start + 1} 行开始以数值为主，之前 {data_start} 行按表头处理。"
    if year_header:
        reason += " 其中有一行全是年份且首格为空，按“年份表头”（年鉴宽表常见）处理。"
    name_row, mode, confidence = first + 1, "row", "medium"
    hdr = [[_show(v, k) for v, k in rows[i]] for i in range(first, data_start)]
    if len(hdr) == 3 and all(_ASCII_ID.match(x) for x in hdr[0] if x) and any(_CJK.search(x) for x in hdr[1]) and any(any(w in x for w in _UNIT_WORDS) for x in hdr[2]):
        reason = "符合 CSMAR 导出格式：第 1 行字段代码、第 2 行中文名、第 3 行单位。建议用第 1 行做列名，中文名与单位保存为标签。"
        confidence = "high"
    elif len(hdr) >= 2:
        mode = "combine"
        reason += " 表头有多行，默认把各行合并为列名（合并单元格会向右补齐），也可以改为只用某一行。"
    elif len(hdr) == 1:
        confidence = "high"
    footer = 0
    for r in reversed(rows):
        filled = [(v, k) for v, k in r if k != "empty"]
        if len(filled) == 1 and filled[0][1] == "text" and (_FOOTER.search(str(filled[0][0])) or footer > 0):
            footer += 1
            continue
        break
    if footer:
        reason += f" 末尾 {footer} 行像是来源/注释，建议作为尾注排除。"
    return {"headerRows": header_rows, "nameRow": name_row, "namesMode": mode, "footerRows": footer, "reason": reason, "confidence": confidence}


def _column_stats(sheet: Sheet, header_rows: int, footer_rows: int) -> list[dict[str, Any]]:
    data = sheet.rows[header_rows: len(sheet.rows) - footer_rows if footer_rows else None]
    stats = []
    for j in range(sheet.ncols):
        s = {"index": j, "numbers": 0, "texts": 0, "dates": 0, "empty": 0, "textNumbers": 0, "leadingZero": 0, "naMarkers": 0, "formulas": 0, "errors": 0, "examples": []}
        for r in data:
            v, k = r[j] if j < len(r) else (None, "empty")
            if k == "text":
                t = str(v).strip()
                if t in NA_MARKERS:
                    s["naMarkers"] += 1
                elif _LEADING_ZERO.match(t):
                    s["leadingZero"] += 1
                    s["texts"] += 1
                elif _text_number(t) is not None:
                    s["textNumbers"] += 1
                else:
                    s["texts"] += 1
                    if len(s["examples"]) < 3 and t not in s["examples"]:
                        s["examples"].append(t[:40])
            elif k == "number":
                s["numbers"] += 1
            elif k == "date":
                s["dates"] += 1
            elif k == "formula":
                s["formulas"] += 1
            elif k == "error":
                s["errors"] += 1
            else:
                s["empty"] += 1
        stats.append(s)
    return stats


def profile_workbook(path: str | os.PathLike[str]) -> dict[str, Any]:
    """读取说明：给用户确认与给模型参考的事实，不做任何数据改写。"""
    p = Path(path)
    fmt = sniff_format(p)
    out: dict[str, Any] = {"file": p.name, "size": p.stat().st_size, "sha256": _sha256(p), "format": fmt, "needsConfirmation": fmt in EXCEL_FORMATS, "sheets": [], "warnings": []}
    if fmt not in EXCEL_FORMATS | {"csv", "tsv"}:
        out["error"] = str(_unsupported(fmt, p).message_zh)
        return out
    if fmt in EXCEL_FORMATS and p.suffix.lower() == ".xls" and fmt != "xls":
        out["warnings"].append(f"扩展名是 .xls，但内容是 {'Excel 2003 XML 表格' if fmt == 'spreadsheetml' else fmt}；已按真实格式读取。")
    _, sheets, extra = _load(p, max_rows=PROFILE_SAMPLE_ROWS)
    out.update(extra)
    for sh in sheets:
        layout = guess_layout(sh)
        cols = _column_stats(sh, layout["headerRows"], layout["footerRows"])
        warnings = []
        formulas = sum(c["formulas"] for c in cols)
        if formulas:
            warnings.append(f"有 {formulas} 个公式单元格没有缓存值（文件可能由程序生成、未在 Excel 中保存过），读出来会是空值。请在 Excel 中打开并保存后重新上传。")
        if sh.merged:
            warnings.append(f"有 {len(sh.merged)} 处合并单元格：{', '.join(sh.merged[:6])}{' 等' if len(sh.merged) > 6 else ''}。")
        if sh.merged is None:
            warnings.append("文件较大，未检查合并单元格。")
        for c in cols:
            label = _show(*sh.rows[layout["nameRow"] - 1][c["index"]]) if layout["nameRow"] - 1 < len(sh.rows) and c["index"] < len(sh.rows[layout["nameRow"] - 1]) else ""
            c["name"] = label or f"第{c['index'] + 1}列"
            if c["leadingZero"]:
                warnings.append(f"「{c['name']}」有 {c['leadingZero']} 个带前导零的文本（像股票/地区代码），会按文本保留。")
            if c["textNumbers"] and c["numbers"]:
                warnings.append(f"「{c['name']}」数字与“存成文本的数字”混在一起（文本型 {c['textNumbers']} 个）。")
            if c["naMarkers"]:
                warnings.append(f"「{c['name']}」有 {c['naMarkers']} 个缺失符号（如“—”“...”），会按缺失处理。")
            if c["texts"] and (c["numbers"] or c["textNumbers"]) and not c["leadingZero"]:
                warnings.append(f"「{c['name']}」有 {c['texts']} 个无法当作数字的文本，例如 {'、'.join(c['examples'])}。")
            if c["errors"]:
                warnings.append(f"「{c['name']}」有 {c['errors']} 个 Excel 错误值（如 #DIV/0!）。")
            if c["numbers"] and re.search(r"(代码|code|stkcd|证券|id$)", c["name"], re.I):
                warnings.append(f"「{c['name']}」像代码列但存成了数字，前导零可能已经丢失（如 000001 变成 1），与其他表合并前需要核对。")
        out["sheets"].append({
            "name": sh.name, "hidden": sh.hidden, "rows": len(sh.rows), "cols": sh.ncols, "sampled": sh.truncated,
            "merged": sh.merged, "guess": layout, "columns": cols[:200], "warnings": warnings,
            "preview": [[_show(v, k)[:60] for v, k in r[:PREVIEW_COLS]] for r in sh.rows[:PREVIEW_ROWS]],
        })
    hidden = [s["name"] for s in out["sheets"] if s["hidden"]]
    if hidden:
        out["warnings"].append(f"有隐藏工作表：{'、'.join(hidden)}。口径说明常放在这里，请确认是否需要。")
    if len(out["sheets"]) > 1:
        out["warnings"].append(f"共有 {len(out['sheets'])} 个工作表，需要指定用哪一个。")
    return out


# ---------------------------------------------------------------- 读取成数据框

def input_dir() -> Path:
    env = os.environ.get("KILLSTATA_INPUTS")
    if env:
        return Path(env)
    return Path.cwd().parent / "inputs"


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def confirmed_spec(path: Path, *, expected_sha256: str | None = None) -> dict[str, Any] | None:
    f = path.parent / ".ks-meta" / f"{path.name}.read.json"
    if not f.exists():
        return None
    spec = json.loads(f.read_text(encoding="utf-8"))
    if spec.get("sha256") and spec["sha256"] != (expected_sha256 if expected_sha256 is not None else _sha256(path)):
        raise _err("DATA_FINGERPRINT_MISMATCH", f"{path.name} 的内容与确认读取方式时不同，请重新确认。")
    return spec


def _resolve(source: str | os.PathLike[str]) -> Path:
    p = Path(source)
    if p.is_absolute() or p.exists():
        if not p.exists():
            raise _err("DATA_FILE_NOT_FOUND", f"找不到文件：{p}")
        return p
    q = input_dir() / p
    if q.exists():
        return q
    raise _err("DATA_FILE_NOT_FOUND", f"输入目录里找不到 {source}（输入目录：{input_dir()}）。")


def _names(header: list[list[Cell]], ncols: int, name_row: int, mode: str, merged: list[str] | None) -> tuple[list[str], dict[str, list[str]]]:
    shown = [[_show(*(r[j] if j < len(r) else (None, "empty"))) for j in range(ncols)] for r in header]
    if mode == "combine" and merged:
        from openpyxl.utils.cell import range_boundaries
        for rng in merged:
            c0, r0, c1, r1 = range_boundaries(rng)
            for r in range(r0 - 1, min(r1, len(shown))):
                for c in range(c0 - 1, min(c1, ncols)):
                    if not shown[r][c]:
                        shown[r][c] = shown[r0 - 1][c0 - 1] if r0 - 1 < len(shown) else ""
    names, labels = [], {}
    for j in range(ncols):
        if not header:
            n = f"col_{j + 1}"
        elif mode == "combine":
            parts = []
            for r in shown:
                x = re.sub(r"\s+", " ", r[j].replace("　", " ")).strip()
                if x and (not parts or parts[-1] != x):
                    parts.append(x)
            n = "_".join(parts)
        else:
            n = re.sub(r"\s+", " ", shown[name_row - 1][j].replace("　", " ")).strip() if name_row - 1 < len(shown) else ""
        n = n or f"col_{j + 1}"
        names.append(n)
        others = [shown[i][j] for i in range(len(shown)) if mode != "combine" and i != name_row - 1 and shown[i][j]]
        if others:
            labels[n] = others
    seen: dict[str, int] = {}
    out = []
    for n in names:
        if n in seen:
            seen[n] += 1
            out.append(f"{n}_{seen[n]}")
        else:
            seen[n] = 1
            out.append(n)
    return out, {out[i]: labels[names[i]] for i in range(len(names)) if names[i] in labels}


def _convert(name: str, cells: list[Cell], as_text: bool, na: set[str], rep: dict[str, Any]):
    import pandas as pd

    info: dict[str, Any] = {}
    if as_text:
        vals, num_as_text, trimmed, inner_space = [], 0, 0, 0
        for v, k in cells:
            if k == "empty":
                vals.append(None)
            elif k == "number":
                num_as_text += 1
                vals.append(_show(v, k))
            else:
                raw_s = _show(v, k)
                t = raw_s.strip()
                if t != raw_s:
                    trimmed += 1
                if re.search(r"\S\s+\S", t):
                    inner_space += 1
                vals.append(None if t in na else t)
        info["type"] = "text"
        if num_as_text:
            info["numericCellsAsText"] = num_as_text
            rep["warnings"].append(f"「{name}」按文本读取，但有 {num_as_text} 个单元格在 Excel 里存成了数字；若是代码，前导零可能已丢失。")
        if trimmed:
            info["trimmedWhitespace"] = trimmed
        if inner_space:
            info["innerWhitespace"] = inner_space
        return pd.Series(vals, dtype="string"), info
    parsed: list[Any] = []
    na_count = text_num = lead = trimmed = inner_space = 0
    unparsed: list[str] = []
    kinds = set()
    for v, k in cells:
        if k in {"empty"}:
            parsed.append(None)
            continue
        if k == "text":
            raw = str(v)
            t = raw.strip()
            if t != raw:
                trimmed += 1
            if re.search(r"\S\s+\S", t):
                inner_space += 1
            if t in na:
                na_count += 1
                parsed.append(None)
                continue
            if _LEADING_ZERO.match(t):
                lead += 1
                kinds.add("text")
                parsed.append(t)
                continue
            x = _text_number(t)
            if x is not None:
                text_num += 1
                kinds.add("number")
                parsed.append(x)
                continue
            kinds.add("text")
            unparsed.append(t)
            parsed.append(t)
        elif k == "number":
            kinds.add("number")
            number = _text_number(v) if isinstance(v, str) else v
            parsed.append(float(v) if number is None else number)
        elif k == "bool":
            kinds.add("number")
            parsed.append(int(v))
        elif k == "date":
            kinds.add("date")
            parsed.append(v)
        elif k == "error":
            kinds.add("text")
            unparsed.append(str(v))
            parsed.append(str(v))
    if na_count:
        info["naMarkers"] = na_count
    if text_num:
        info["textNumbers"] = text_num
    if trimmed:
        info["trimmedWhitespace"] = trimmed
    def whole(value: Any) -> bool:
        return (value.is_finite() and value == value.to_integral_value()) if isinstance(value, Decimal) else (isinstance(value, int) or math.isfinite(value) and float(value).is_integer())
    numbers = [v for v in parsed if isinstance(v, (Decimal, int, float))]
    if kinds == {"number"} and all(whole(v) and -(2**63) <= v <= 2**63 - 1 for v in numbers):
        info["type"] = "number"
        return pd.Series([None if v is None else int(v) for v in parsed], dtype="Int64"), info
    precision = []
    for value in numbers:
        if whole(value) and not -(2**63) <= value <= 2**63 - 1:
            precision.append("integer_out_of_int64")
        elif isinstance(value, Decimal):
            approximate = float(value)
            if value != 0 and approximate == 0:
                precision.append("float64_underflow")
            elif (abs(value) > 2**53 - 1 or not whole(value) and approximate.is_integer()) and Decimal.from_float(approximate) != value:
                precision.append("float64_precision_loss")
        elif isinstance(value, int) and int(float(value)) != value:
            precision.append("float64_precision_loss")
    if precision:
        info["precisionPreservedAsText"] = {"count": len(precision), "reasons": sorted(set(precision))}
        rep["warnings"].append(f"「{name}」有 {len(precision)} 个数值无法在当前数值类型中无损表示；为保护精度，整列按原始值保留为文本，没有自动去重或补回来源精度。")
        parsed = [None if k == "empty" or k == "text" and str(v).strip() in na else _show(v, k).strip() for v, k in cells]
        kinds.add("text")
    if kinds == {"number"}:
        info["type"] = "number"
        return pd.Series([None if v is None else float(v) for v in parsed], dtype="Float64"), info
    if kinds == {"date"}:
        info["type"] = "date"
        return pd.to_datetime(pd.Series(parsed, dtype="object")), info
    info["type"] = "text"
    if lead:
        info["leadingZeroKept"] = lead
    if unparsed and (kinds & {"number", "date"}):
        info["unparsed"] = {"count": len(unparsed), "examples": list(dict.fromkeys(unparsed))[:5]}
        rep["warnings"].append(f"「{name}」既有数字也有 {len(unparsed)} 个无法解析的文本（如 {'、'.join(info['unparsed']['examples'][:3])}），整列保留为文本，没有静默丢弃。")
    if inner_space:
        info["innerWhitespace"] = inner_space
        rep["warnings"].append(f"「{name}」有 {inner_space} 个值内部含空格（如“北  京”），合并前请统一写法；读取时没有改动。")
    return pd.Series([None if x is None else _show(float(x), "number") if isinstance(x, (float, Decimal)) else str(x) for x in parsed], dtype="string"), info


def read_table(
    source: str | os.PathLike[str],
    *,
    sheet: str | None = None,
    header_rows: int | None = None,
    name_row: int | None = None,
    names_mode: str | None = None,
    footer_rows: int | None = None,
    text_columns: Iterable[str] | None = None,
    na_markers: Iterable[str] = NA_MARKERS,
    cache: bool = True,
    verbose: bool = True,
    row_id_column: str | None = None,
):
    """按用户确认的方式读取一张研究数据表，返回 pandas.DataFrame；读取回执在 df.attrs["read_receipt"]。

    Excel 在本产品里必须先由用户确认读取方式（Gateway 写入 inputs/.ks-meta/<文件名>.read.json），
    这里读到确认文件就照办；显式参数与之冲突时报错，不替用户改口径。

    显式指定 row_id_column 时，每次重新解析稳定原件，忽略 cache 参数，不读取或写入缓存；
    大文件需承担重复解析成本。ID作为最后一列追加，回执 cols/columns/labels 仍按源表计，不含ID列。
    行ID只声明读取来源，不认证来源或后续数据值；默认 None 不新增列或身份回执。
    """
    if row_id_column is not None:
        from .research_identity import _text, make_read_identity
        row_id_column = _text(row_id_column, "row_id_column", 256)
    na_markers = tuple(na_markers)
    path = _resolve(source)
    asked = {"sheet": sheet, "headerRows": header_rows, "nameRow": name_row, "namesMode": names_mode, "footerRows": footer_rows,
             "textColumns": list(text_columns) if text_columns is not None else None}
    with stable_source_copy(str(path)) as snapshot:
        read_path = Path(snapshot)
        df = _read_table_from_snapshot(path, read_path, _sha256(read_path), asked, na_markers,
                                       cache and row_id_column is None, verbose)
        if row_id_column is None:
            return df
        if row_id_column in df.columns:
            raise EngineError("INVALID_ARGUMENT", "row_id_column 已存在，不能覆盖源表列。", field="row_id_column")
        receipt = df.attrs["read_receipt"]
        read_identity = make_read_identity(receipt["sha256"], receipt["effectiveReadSpec"], receipt["sourcePositions"])
        if len(read_identity["row_ids"]) != len(df):
            raise EngineError("INVALID_ARGUMENT", "源坐标与数据行数不一致，不能补号或截断。", field="row_id_column")
        import pandas as pd
        df[row_id_column] = pd.Series(read_identity["row_ids"], index=df.index, dtype=pd.StringDtype())
        receipt["rowIdentity"] = {"version": 2, "column": row_id_column, "namespace": read_identity["namespace"],
                                  "readSha256": read_identity["read_sha256"], "evidence": "declared"}
        return df


def _ordered_integer_positions(values: Any, minimum: int, maximum: int) -> bool:
    return (type(values) is list and all(type(v) is int and minimum <= v <= maximum for v in values)
            and all(a < b for a, b in zip(values, values[1:])))


def _valid_cached_receipt(receipt: Any, frame: Any, fmt: str, source_sha256: str,
                          versions: dict[str, str], python_version: str, na: set[str]) -> bool:
    if type(receipt) is not dict or receipt["sha256"] != source_sha256 or receipt["format"] != fmt:
        return False
    effective = receipt["effectiveReadSpec"]
    if type(effective) is not dict:
        return False
    json.dumps(effective, allow_nan=False)  # JSON读取仍可能接受NaN/Infinity；缓存元数据不能含它们。
    fixed = {"schema": "killstata_effective_read_spec", "version": 1, "format": fmt,
             "sourcePositionBase": 1, "sourcePositionUnit": "excel_row" if fmt in EXCEL_FORMATS else "csv_record",
             "versions": versions, "pythonVersion": python_version, "rules": _READ_RULES, "naMarkers": sorted(na)}
    if any(effective[k] != v for k, v in fixed.items()):
        return False
    if type(effective["version"]) is not int or type(effective["sourcePositionBase"]) is not int:
        return False
    hr, fr = effective["headerRows"], effective["footerRows"]
    nr, mode = effective["nameRow"], effective["namesMode"]
    if (type(hr) is not int or not 0 <= hr <= 20 or type(fr) is not int or not 0 <= fr <= 200
            or (hr and (type(nr) is not int or not 1 <= nr <= hr or mode not in {"row", "combine"}))
            or (not hr and (nr is not None or mode is not None))):
        return False
    if (receipt["versions"] != versions or receipt["headerRows"] != hr or receipt["footerRows"] != fr
            or receipt["nameRow"] != nr
            or (("combine" if receipt["namesMode"] == "combine" else "row") if hr else None) != mode):
        return False
    selected_sheet = effective["sheet"]
    if fmt in EXCEL_FORMATS:
        if (type(selected_sheet) is not str or not selected_sheet or effective["encoding"] is not None
                or effective["delimiter"] is not None):
            return False
    elif (selected_sheet is not None or effective["encoding"] not in {"utf-8-sig", "gb18030", "latin-1"}
          or effective["delimiter"] not in ({"\t"} if fmt == "tsv" else {",", ";", "\t", "|"})
          or receipt["encoding"] != effective["encoding"] or receipt["delimiter"] != effective["delimiter"]):
        return False
    if receipt["sheet"] != selected_sheet or type(effective["mergedHeaderAvailable"]) is not bool:
        return False
    count, cols = receipt["rows"], receipt["cols"]
    return (type(count) is int and count == len(frame) and type(cols) is int and cols == len(frame.columns)
            and _ordered_integer_positions(effective["textColumnIndexes"], 0, cols - 1)
            and _ordered_integer_positions(receipt["sourcePositions"], hr + 1, 2**63 - 1)
            and len(receipt["sourcePositions"]) == count
            and type(receipt["warnings"]) is list and all(type(w) is str for w in receipt["warnings"]))


def _read_table_from_snapshot(path: Path, read_path: Path, source_sha256: str,
                              asked: dict[str, Any], na_markers: tuple, cache: bool, verbose: bool):
    import pandas as pd

    fmt = sniff_format(read_path)
    spec = confirmed_spec(path, expected_sha256=source_sha256)
    if spec is not None:
        for k, v in asked.items():
            if v is not None and spec.get(k) is not None and v != spec[k]:
                raise _err("READ_SPEC_CONFLICT", f"参数 {k}={v!r} 与用户确认的读取方式（{spec[k]!r}）不一致。要改读取方式，请让用户在界面上重新确认。", field=k)
        eff = {k: (spec.get(k) if spec.get(k) is not None else v) for k, v in asked.items()}
    else:
        eff = asked
    if fmt not in EXCEL_FORMATS | {"csv", "tsv"}:
        raise _unsupported(fmt, path)

    versions = _versions()
    python_version = sys.version.split()[0]
    na = set(na_markers)
    key_src = json.dumps({"cacheSchema": 4, "sha": source_sha256, "spec": eff,
                          "textColumnIndexes": (spec or {}).get("textColumnIndexes") or [],
                          "na": sorted(na), "v": versions, "pythonVersion": python_version,
                          "rules": _READ_RULES}, sort_keys=True, ensure_ascii=False, default=str)
    key = hashlib.sha256(key_src.encode()).hexdigest()[:24]
    cache_dir = Path.cwd() / ".ks-cache"
    parquet_path, receipt_path = cache_dir / f"{key}.parquet", cache_dir / f"{key}.json"
    cache_occupied = False
    if cache:
        try:
            parquet_exists, receipt_exists = parquet_path.exists(), receipt_path.exists()
            cache_occupied = parquet_exists or receipt_exists
            if parquet_exists and receipt_exists:
                envelope = json.loads(receipt_path.read_text(encoding="utf-8"))
                if type(envelope) is dict and type(envelope.get("cacheSchema")) is int and envelope["cacheSchema"] == 4:
                    df = pd.read_parquet(parquet_path)
                    receipt = envelope["receipt"]
                    if _valid_cached_receipt(receipt, df, fmt, source_sha256, versions, python_version, na):
                        receipt["fromCache"] = True
                        receipt["source"] = path.name
                        receipt["confirmedByUser"] = spec is not None
                        df.attrs["read_receipt"] = receipt
                        if verbose:
                            _print_receipt(receipt)
                        return df
        except Exception:
            cache_occupied = True  # 坏/不可读pair保原字节，转回稳定源解析，也不写回覆盖。

    _, sheets, extra = _load(read_path, sheet=eff["sheet"] if fmt in EXCEL_FORMATS else None)
    if fmt in EXCEL_FORMATS and eff["sheet"] is None:
        visible = [s for s in sheets if not s.hidden]
        if len(sheets) != 1:
            raise _err("DATA_SHEET_REQUIRED", f"{path.name} 有 {len(sheets)} 个工作表（{'、'.join(s.name for s in sheets)}），必须指定 sheet，不默认用第一个。", field="sheet")
        sh = (visible or sheets)[0]
    else:
        sh = sheets[0]
    if eff["headerRows"] is None:
        if fmt in EXCEL_FORMATS:
            raise _err("READ_SPEC_REQUIRED", f"{path.name} 还没有确认表头占几行。请先让用户在界面上确认读取方式，或显式传 header_rows。", field="header_rows")
        eff["headerRows"] = 1
    hr, fr = int(eff["headerRows"]), int(eff["footerRows"] or 0)
    nr, mode = int(eff["nameRow"] or 1), eff["namesMode"] or "row"
    if not 0 <= hr <= 20 or not 0 <= fr <= 200 or (hr and not 1 <= nr <= hr):
        raise _err("INVALID_ARGUMENT", f"读取参数越界：headerRows={hr}，nameRow={nr}，footerRows={fr}。")

    rows = sh.rows
    header = rows[:hr]
    positioned_body = list(enumerate(rows, start=1))[hr: len(rows) - fr if fr else None]
    body = [r for _, r in positioned_body]
    ncols = max([len(r) for r in rows[:hr]] + [len(r) for r in body] + [0])
    formulas = [(position, j + 1) for position, r in positioned_body for j, (_, k) in enumerate(r) if k == "formula"]
    if formulas:
        raise _err("DATA_FORMULA_NO_CACHE", f"{path.name}「{sh.name}」有 {len(formulas)} 个公式单元格没有缓存值（如第 {formulas[0][0]} 行第 {formulas[0][1]} 列），直接读会变成空值。请在 Excel 里打开并保存后重新上传。", details_cells=formulas[:20])
    empty_rows = sum(1 for r in body if all(k == "empty" for _, k in r))
    kept = [(position, r) for position, r in positioned_body if any(k != "empty" for _, k in r)]
    source_positions = [position for position, _ in kept]
    body = [r for _, r in kept]
    names, labels = _names(header, ncols, nr, mode, sh.merged)
    text_cols = set(eff["textColumns"] or [])
    for i in (spec or {}).get("textColumnIndexes") or []:
        if not 0 <= int(i) < len(names):
            raise _err("DATA_COLUMN_MISSING", f"确认的按文本读取列序号 {int(i) + 1} 超出了列数 {len(names)}。", field="textColumnIndexes")
        text_cols.add(names[int(i)])
    unknown = text_cols - set(names)
    if unknown:
        raise _err("DATA_COLUMN_MISSING", f"按文本读取的列不存在：{'、'.join(sorted(unknown))}。现有列：{'、'.join(names[:30])}", field="textColumns")
    receipt: dict[str, Any] = {
        "source": path.name, "sha256": source_sha256, "format": fmt, "sheet": sh.name if fmt in EXCEL_FORMATS else None, **extra,
        "headerRows": hr, "nameRow": nr if hr else None, "namesMode": mode if hr else None, "footerRows": fr,
        "confirmedByUser": spec is not None, "rows": len(body), "cols": ncols, "droppedEmptyRows": empty_rows,
        "labels": labels, "columns": {}, "warnings": [], "versions": versions, "fromCache": False,
        "sourcePositions": source_positions,
        "effectiveReadSpec": {
            "schema": "killstata_effective_read_spec", "version": 1, "format": fmt,
            "sheet": sh.name if fmt in EXCEL_FORMATS else None,
            "headerRows": hr, "nameRow": nr if hr else None,
            "namesMode": ("combine" if mode == "combine" else "row") if hr else None, "footerRows": fr,
            "textColumnIndexes": [j for j, n in enumerate(names) if n in text_cols], "naMarkers": sorted(na),
            "encoding": extra.get("encoding"), "delimiter": extra.get("delimiter"),
            "sourcePositionBase": 1, "sourcePositionUnit": "excel_row" if fmt in EXCEL_FORMATS else "csv_record",
            "mergedHeaderAvailable": sh.merged is not None, "rules": dict(_READ_RULES),
            "versions": versions, "pythonVersion": python_version,
        },
    }
    if fr:
        receipt["footerText"] = [" ".join(_show(v, k) for v, k in r if k != "empty")[:120] for r in rows[len(rows) - fr:]]
    data = {}
    for j, n in enumerate(names):
        cells = [r[j] if j < len(r) else (None, "empty") for r in body]
        data[n], receipt["columns"][n] = _convert(n, cells, n in text_cols, na, receipt)
    df = pd.DataFrame(data)
    df.attrs["read_receipt"] = receipt
    if cache and not cache_occupied:
        try:
            cache_dir.mkdir(exist_ok=True)
            df.to_parquet(parquet_path, index=False)
            receipt_path.write_text(json.dumps({"cacheSchema": 4, "receipt": receipt}, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        except Exception:
            pass  # 缓存只是加速，失败不影响结果
    if verbose:
        _print_receipt(receipt)
    return df


def _versions() -> dict[str, str]:
    out = {}
    for n in ("pandas", "openpyxl", "xlrd", "pyarrow"):
        try:
            out[n] = metadata.version(n)
        except metadata.PackageNotFoundError:
            out[n] = "未安装"
    return out


def _print_receipt(r: dict[str, Any]) -> None:
    where = f"「{r['sheet']}」" if r.get("sheet") else ""
    print(f"[读取回执] {r['source']}{where}：{r['rows']} 行 × {r['cols']} 列；表头 {r['headerRows']} 行，尾注 {r['footerRows']} 行，"
          f"空行 {r['droppedEmptyRows']}；{'已按用户确认的方式读取' if r['confirmedByUser'] else '未经用户确认'}{'（缓存）' if r.get('fromCache') else ''}", file=sys.stderr)
    for w in r["warnings"][:20]:
        print(f"  - {w}", file=sys.stderr)


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[0] == "profile":
        try:
            print(json.dumps(profile_workbook(argv[1]), ensure_ascii=False, default=str))
            return 0
        except EngineError as e:
            print(json.dumps({"error": e.message_zh, "code": e.code}, ensure_ascii=False))
            return 0
        except Exception as e:  # 解析失败要如实告诉用户，不让上传流程卡住
            print(json.dumps({"error": f"无法解析：{type(e).__name__}: {str(e)[:300]}"}, ensure_ascii=False))
            return 0
    print("用法：python -m killstata_econometrics_engine.tables profile <文件>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
