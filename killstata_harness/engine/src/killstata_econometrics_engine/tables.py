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
TABULAR_BINARY_FORMATS = {"dta", "sav", "parquet"}
ALLOWED_ENCODINGS = frozenset({
    "utf-8", "utf-8-sig", "gb18030", "gbk", "gb2312", "big5",
    "latin-1", "latin1", "iso-8859-1", "cp1252", "shift_jis", "euc-kr",
    "utf-16", "utf-16le", "utf-16be",
})
_PYREADSTAT_CODEC_MAP = {
    "utf-8": "UTF-8",
    "utf-8-sig": "UTF-8",
    "gb18030": "GB18030",
    "gbk": "GBK",
    "gb2312": "GB2312",
    "big5": "BIG5",
    "latin-1": "ISO-8859-1",
    "latin1": "ISO-8859-1",
    "iso-8859-1": "ISO-8859-1",
    "cp1252": "CP1252",
    "shift_jis": "SHIFT_JIS",
    "euc-kr": "EUC-KR",
    "utf-16": "UTF-16",
    "utf-16le": "UTF-16LE",
    "utf-16be": "UTF-16BE",
}
_PYTHON_CODEC_MAP = {
    "latin1": "latin-1",
    "iso-8859-1": "latin-1",
}
PROFILE_SAMPLE_ROWS = 20000
PREVIEW_ROWS, PREVIEW_COLS = 15, 40
MAX_PREVIEW_LIMIT = 1000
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


def _validate_encoding(encoding: Any) -> str:
    if type(encoding) is not str or not encoding or encoding != encoding.strip() or "\x00" in encoding:
        raise _err("INVALID_ARGUMENT", "编码参数无效。", field="encoding")
    norm = encoding.lower()
    if norm not in ALLOWED_ENCODINGS:
        raise _err("INVALID_ARGUMENT", f"不支持的字符编码：{encoding}", field="encoding")
    return norm


def _python_codec(enc: str) -> str:
    return _PYTHON_CODEC_MAP.get(enc, enc)


def _pyreadstat_codec(enc: str) -> str:
    return _PYREADSTAT_CODEC_MAP[enc]


# ---------------------------------------------------------------- 格式识别

def sniff_format(path: str | os.PathLike[str]) -> str:
    p = Path(path)
    with open(p, "rb") as f:
        head = f.read(4096)
        f.seek(0, os.SEEK_END)
        size = f.tell()
        tail = b""
        if size >= 4:
            f.seek(max(0, size - 4))
            tail = f.read(4)
    if head.startswith(b"PK\x03\x04"):
        import zipfile

        try:
            with zipfile.ZipFile(p, "r") as zf:
                names = [n.lower() for n in zf.namelist()]
        except (zipfile.BadZipFile, OSError, EOFError, ValueError):
            return "unknown"
        if any(n.startswith(("word/", "ppt/")) for n in names):
            return "unknown"
        if any(n == "xl/workbook.xml" or n.startswith("xl/") for n in names):
            return "xlsx"
        return "unknown"
    if head.lstrip().startswith(b"%PDF-"):
        return "unknown"
    if head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        if p.suffix.lower() in {".doc", ".ppt"}:
            return "unknown"
        return "xls"
    if head.startswith((b"$FL2", b"$FL3")):
        return "sav"
    if size >= 12 and head.startswith(b"PAR1") and tail == b"PAR1":
        return "parquet"
    stripped_head = head.lstrip()
    if stripped_head.startswith(b"<stata_dta>") or (
        len(head) >= 4
        and head[0] in {105, 108, 110, 111, 113, 114, 115}
        and head[1] in (1, 2)
        and head[2] == 1
        and head[3] == 0
    ):
        return "dta"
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
    if ext in {".dta", ".sav", ".zsav", ".parquet", ".pq", ".xlsx", ".xlsm", ".xls", ".pdf", ".docx", ".doc", ".pptx", ".ppt"}:
        return "unknown"
    if ext in {".csv", ".txt"}:
        return "csv"
    if ext == ".tsv":
        return "tsv"
    return "csv" if _looks_texty(head) else "unknown"


def _looks_texty(b: bytes) -> bool:
    if b.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            b.decode("utf-16")
            return True
        except UnicodeDecodeError:
            pass
    for enc in ("utf-8", "gb18030", "big5"):
        try:
            b.decode(enc)
            return True
        except UnicodeDecodeError:
            continue
    return False


def _unsupported(fmt: str, path: Path) -> EngineError:
    if fmt == "html":
        return _err("DATA_FORMAT_UNSUPPORTED", f"{path.name} 扩展名是表格，但内容其实是网页（HTML）表格。请在 Excel 里打开后“另存为 .xlsx”再上传。")
    return _err("DATA_FORMAT_UNSUPPORTED", f"无法识别 {path.name} 的格式。支持 .xlsx、.xls、Excel 2003 XML 表格、.csv、.tsv、.dta、.sav、.parquet。")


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


_CELL_REF_RE = re.compile(r"^([A-Za-z]+)(\d+)$")


def _parse_cell_ref(ref: str) -> tuple[int, int] | None:
    m = _CELL_REF_RE.match(ref)
    if not m:
        return None
    col_str, row_str = m.group(1).upper(), m.group(2)
    col = 0
    for ch in col_str:
        col = col * 26 + (ord(ch) - 64)
    return int(row_str), col


def _xlsx_xml_metadata(
    path: Path,
    target_sheets: set[str] | None = None,
    *,
    max_rows: int | None = None,
    extract_formulas: bool = True,
    extract_merges: bool = True,
) -> dict[str, tuple[list[str], dict[int, dict[int, str]]]]:
    """轻量 zipfile + ElementTree.iterparse 提取工作表合并单元格与无缓存公式，避免 read_only=False 全量 DOM 加载。"""
    import posixpath
    import zipfile

    result: dict[str, tuple[list[str], dict[int, dict[int, str]]]] = {}
    with zipfile.ZipFile(path, "r") as zf:
        names_map = {n.lower(): n for n in zf.namelist()}
        wb_member = names_map.get("xl/workbook.xml")
        if not wb_member:
            return result
        rels_member = names_map.get("xl/_rels/workbook.xml.rels")
        rid_to_target: dict[str, str] = {}
        if rels_member:
            with zf.open(rels_member) as rf:
                for _ev, elem in ET.iterparse(rf, events=("end",)):
                    if elem.tag.rsplit("}", 1)[-1] == "Relationship":
                        rid = elem.get("Id")
                        tgt = elem.get("Target")
                        if rid and tgt:
                            norm = tgt.lstrip("/") if tgt.startswith("/") else posixpath.normpath("xl/" + tgt)
                            rid_to_target[rid] = norm
                    elem.clear()

        sheet_members: list[tuple[str, str]] = []
        with zf.open(wb_member) as wf:
            for _ev, elem in ET.iterparse(wf, events=("end",)):
                if elem.tag.rsplit("}", 1)[-1] == "sheet":
                    name = elem.get("name")
                    rid = None
                    for ak, av in elem.attrib.items():
                        if ak.endswith("}id") or ak == "r:id":
                            rid = av
                            break
                    if name and rid and rid in rid_to_target:
                        if target_sheets is None or name in target_sheets:
                            member = names_map.get(rid_to_target[rid].lower())
                            if member:
                                sheet_members.append((name, member))
                elem.clear()

        _MERGE_REF_RE = re.compile(rb"<(?:\w+:)?mergeCell\b[^>]*\bref=[\"']([^\"']+)[\"']")
        _FORMULA_TAG_RE = re.compile(rb"<(?:\w+:)?f(?:\s|>)")

        for sh_name, member in sheet_members:
            merged: list[str] = []
            uncached_by_row: dict[int, dict[int, str]] = {}
            info = zf.getinfo(member)
            # Fast-path for typical worksheets (<= 32 MiB uncompressed): skip full ElementTree walk
            # when no <f> formula tags exist (or extract_formulas=False).
            if info.file_size <= 32 * 1024 * 1024:
                raw_xml = zf.read(member)
                if extract_merges and b"mergeCell" in raw_xml:
                    merged = [m.decode("utf-8", errors="replace") for m in _MERGE_REF_RE.findall(raw_xml)]
                if not extract_formulas or not _FORMULA_TAG_RE.search(raw_xml):
                    result[sh_name] = (merged, uncached_by_row)
                    continue
                import io
                xml_stream: Any = io.BytesIO(raw_xml)
                need_merges_in_iter = False
            else:
                xml_stream = zf.open(member)
                need_merges_in_iter = extract_merges

            cur_row = 0
            cur_col = 0
            with xml_stream as sf:
                for ev, elem in ET.iterparse(sf, events=("start", "end")):
                    tag = elem.tag.rsplit("}", 1)[-1]
                    if ev == "start":
                        if tag == "row":
                            r_attr = elem.get("r")
                            cur_row = int(r_attr) if (r_attr and r_attr.isdigit()) else (cur_row + 1)
                            cur_col = 0
                        continue
                    if tag == "c":
                        cur_col += 1
                        if extract_formulas and (max_rows is None or cur_row <= max_rows):
                            f_el = None
                            v_el = None
                            for child in elem:
                                ctag = child.tag.rsplit("}", 1)[-1]
                                if ctag == "f":
                                    f_el = child
                                elif ctag == "v":
                                    v_el = child
                            if f_el is not None:
                                v_text = v_el.text if v_el is not None else None
                                if v_text is None or v_text == "":
                                    ref = elem.get("r")
                                    parsed_ref = _parse_cell_ref(ref) if ref else None
                                    if parsed_ref is not None:
                                        r_num, c_num = parsed_ref
                                        cur_col = c_num
                                    else:
                                        r_num, c_num = cur_row, cur_col
                                    if max_rows is None or r_num <= max_rows:
                                        uncached_by_row.setdefault(r_num, {})[c_num] = "=" + (f_el.text or "")
                        elem.clear()
                    elif tag == "mergeCell":
                        if need_merges_in_iter:
                            ref = elem.get("ref")
                            if ref:
                                merged.append(ref)
                        elem.clear()
                    elif tag in ("row", "mergeCells"):
                        elem.clear()
            result[sh_name] = (merged, uncached_by_row)
    return result


def _read_xlsx(path: Path, sheet: str | None, max_rows: int | None) -> list[Sheet]:
    import zipfile
    import openpyxl
    from openpyxl.utils.exceptions import InvalidFileException

    big = path.stat().st_size > BIG_XLSX_BYTES
    wb_v = None
    try:
        xml_meta = _xlsx_xml_metadata(
            path,
            target_sheets={sheet} if sheet is not None else None,
            max_rows=max_rows,
            extract_formulas=True,
            extract_merges=not big,
        )
        wb_v = openpyxl.load_workbook(path, data_only=True, read_only=True)
        out = []
        for ws in wb_v.worksheets:
            if sheet is not None and ws.title != sheet:
                continue
            hidden = getattr(ws, "sheet_state", "visible") != "visible"
            meta_merged, uncached_by_row = xml_meta.get(ws.title, ([], {}))
            merged = None if big else meta_merged
            rows: list[list[Cell]] = []
            truncated = False
            for i, vals in enumerate(ws.iter_rows(min_row=1, min_col=1, values_only=True)):
                if max_rows is not None and i >= max_rows:
                    truncated = True
                    break
                row_formulas = uncached_by_row.get(i + 1)
                if not row_formulas:
                    rows.append([(v, _kind(v)) for v in vals])
                else:
                    row: list[Cell] = []
                    for j, v in enumerate(vals):
                        f_str = row_formulas.get(j + 1)
                        if v is None and f_str is not None:
                            row.append((f_str, "formula"))
                        else:
                            row.append((v, _kind(v)))
                    max_f_col = max(row_formulas)
                    if max_f_col > len(row):
                        for col_1 in range(len(row) + 1, max_f_col + 1):
                            f_str = row_formulas.get(col_1)
                            row.append((f_str, "formula") if f_str is not None else (None, "empty"))
                    rows.append(row)
            out.append(Sheet(ws.title, hidden, _trim(rows), merged, truncated))
        return out
    except (InvalidFileException, zipfile.BadZipFile, KeyError, ET.ParseError, OSError, EOFError, ValueError) as err:
        raise _err("DATA_FORMAT_UNSUPPORTED", f"无法解析 Excel 文件 {path.name}：{type(err).__name__}: {err}") from err
    finally:
        if wb_v is not None:
            try:
                wb_v.close()
            except Exception:
                pass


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


def _decode(raw: bytes, encoding: str | None = None) -> tuple[str, str]:
    if encoding is not None:
        norm = _validate_encoding(encoding)
        try:
            text = raw.decode(_python_codec(norm))
            if norm in ("utf-16le", "utf-16be") and text.startswith("\ufeff"):
                text = text[1:]
            return text, norm
        except (UnicodeDecodeError, LookupError) as error:
            raise _err("DATA_ENCODING_ERROR", f"无法用编码 {norm} 解码文本内容。", field="encoding") from error
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            return raw.decode("utf-16"), "utf-16"
        except UnicodeDecodeError:
            pass
    for enc in ("utf-8-sig", "gb18030", "big5"):
        try:
            return raw.decode(enc), enc
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1"), "latin-1"


def _sniff_delimited_prefix(head_raw: bytes, has_more: bool, encoding: str | None = None) -> tuple[str, str]:
    import codecs

    if encoding is not None:
        norm = _validate_encoding(encoding)
        try:
            dec = codecs.getincrementaldecoder(_python_codec(norm))(errors="strict")
            text = dec.decode(head_raw, final=not has_more)
            if norm in ("utf-16le", "utf-16be") and text.startswith("\ufeff"):
                text = text[1:]
            return text, norm
        except (UnicodeDecodeError, LookupError) as error:
            raise _err("DATA_ENCODING_ERROR", f"无法用编码 {norm} 解码文本内容。", field="encoding") from error
    if head_raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            dec = codecs.getincrementaldecoder("utf-16")(errors="strict")
            return dec.decode(head_raw, final=not has_more), "utf-16"
        except UnicodeDecodeError:
            pass
    for enc in ("utf-8-sig", "gb18030", "big5"):
        try:
            dec = codecs.getincrementaldecoder(enc)(errors="strict")
            return dec.decode(head_raw, final=not has_more), enc
        except UnicodeDecodeError:
            continue
    return head_raw.decode("latin-1"), "latin-1"


def _read_delimited(
    path: Path,
    fmt: str,
    max_rows: int | None,
    encoding: str | None = None,
) -> tuple[list[Sheet], dict[str, Any]]:
    import csv
    import io
    import itertools

    if max_rows is not None:
        with open(path, "rb") as fh:
            head_raw = fh.read(65536)
            has_more = bool(fh.read(1))
        sample_text, enc = _sniff_delimited_prefix(head_raw, has_more, encoding)
        if fmt == "tsv":
            delim = "\t"
        else:
            sample = sample_text[:20000]
            try:
                delim = csv.Sniffer().sniff(sample, delimiters=",;\t|").delimiter
            except csv.Error:
                delim = ","
        rows: list[list[Cell]] = []
        truncated = False
        stream_errors = "strict" if encoding is not None else "replace"
        try:
            with open(path, "r", encoding=_python_codec(enc), errors=stream_errors, newline="") as fh:
                reader = csv.reader(fh, delimiter=delim)
                for i, rec in enumerate(itertools.islice(reader, max_rows + 1)):
                    if i >= max_rows:
                        truncated = True
                        break
                    if i == 0 and enc in ("utf-16le", "utf-16be") and rec and rec[0].startswith("\ufeff"):
                        rec = [rec[0][1:], *rec[1:]]
                    rows.append([((v if v != "" else None), ("empty" if v == "" else "text")) for v in rec])
        except UnicodeDecodeError as error:
            raise _err("DATA_ENCODING_ERROR", f"无法用编码 {enc} 解码文本内容。", field="encoding") from error
        return [Sheet(path.name, False, _trim(rows), [], truncated)], {"encoding": enc, "delimiter": delim}

    raw = path.read_bytes()
    text, enc = _decode(raw) if encoding is None else _decode(raw, encoding)
    if fmt == "tsv":
        delim = "\t"
    else:
        sample = text[:20000]
        try:
            delim = csv.Sniffer().sniff(sample, delimiters=",;\t|").delimiter
        except csv.Error:
            delim = ","
    rows = []
    truncated = False
    for rec in csv.reader(io.StringIO(text), delimiter=delim):
        rows.append([((v if v != "" else None), ("empty" if v == "" else "text")) for v in rec])
    return [Sheet(path.name, False, _trim(rows), [], truncated)], {"encoding": enc, "delimiter": delim}


def _extract_dta_release(head: bytes) -> int | None:
    if b"<stata_dta>" in head[:256]:
        m = re.search(rb"<release>(\d+)</release>", head[:512])
        return int(m.group(1)) if m else 118
    if len(head) >= 4 and head[0] in {105, 108, 110, 111, 113, 114, 115} and head[1] in (1, 2) and head[2] == 1 and head[3] == 0:
        return int(head[0])
    return None


def _cjk_legibility_score(df: Any, meta: Any) -> tuple[bool, int]:
    texts: list[str] = [str(c) for c in df.columns]
    var_labels = getattr(meta, "column_names_to_labels", None) or {}
    texts.extend(str(v) for v in var_labels.values() if v is not None)
    val_labels = getattr(meta, "variable_value_labels", None) or {}
    for mapping in val_labels.values():
        if isinstance(mapping, dict):
            texts.extend(str(v) for v in mapping.values() if v is not None)
    data_label = getattr(meta, "file_label", None)
    if data_label:
        texts.append(str(data_label))
    sampled_cells = 0
    for col in df.columns:
        if sampled_cells >= 500:
            break
        ser = df[col]
        if ser.dtype == object or str(ser.dtype).startswith(("str", "string")):
            for v in ser.dropna().head(50).tolist():
                if isinstance(v, str):
                    texts.append(v)
                    sampled_cells += 1
                    if sampled_cells >= 500:
                        break
    score = 0
    for t in texts:
        if "\ufffd" in t:
            return False, -(10**9)
        for ch in t:
            code = ord(ch)
            if 0x4E00 <= code <= 0x9FFF:
                score += 3
            elif 0x3000 <= code <= 0x303F or 0xFF00 <= code <= 0xFFEF:
                score += 1
            elif 0xE000 <= code <= 0xF8FF or (code < 0x20 and ch not in "\t\n\r"):
                score -= 5
            elif 0x00A1 <= code <= 0x00FF:
                score -= 1
    return True, score


def _normalize_label_key(k: Any) -> str:
    if isinstance(k, float) and math.isfinite(k) and k.is_integer():
        return str(int(k))
    return str(k)


def _extract_pyreadstat_labels(df: Any, meta: Any) -> tuple[dict[str, str], dict[str, dict[str, str]], dict[str, dict[Any, str]]]:
    var_labels: dict[str, str] = {}
    raw_var = getattr(meta, "column_names_to_labels", None) or {}
    for col in df.columns:
        lbl = raw_var.get(col)
        if lbl is not None:
            s = str(lbl).strip()
            if s:
                var_labels[str(col)] = s
    val_labels: dict[str, dict[str, str]] = {}
    raw_val_map: dict[str, dict[Any, str]] = {}
    raw_val = getattr(meta, "variable_value_labels", None) or {}
    for col in df.columns:
        mapping = raw_val.get(col)
        if isinstance(mapping, dict) and mapping:
            col_name = str(col)
            raw_val_map[col_name] = dict(mapping)
            val_labels[col_name] = {_normalize_label_key(k): str(v) for k, v in mapping.items()}
    return var_labels, val_labels, raw_val_map


def _apply_value_labels(df: Any, raw_val_map: dict[str, dict[Any, str]]) -> Any:
    import pandas as pd

    if not raw_val_map:
        return df
    out = df.copy()
    for col, mapping in raw_val_map.items():
        if col not in out.columns or not mapping:
            continue
        norm_map: dict[Any, str] = {}
        for k, v in mapping.items():
            norm_map[k] = str(v)
            if isinstance(k, (int, float)) and not isinstance(k, bool):
                try:
                    fk = float(k)
                    if math.isfinite(fk):
                        norm_map[fk] = str(v)
                        if fk.is_integer():
                            norm_map[int(fk)] = str(v)
                except Exception:
                    pass
        if len(out) == 0:
            out[col] = pd.Series([], index=out.index, dtype="string")
            continue
        mapped_vals: list[Any] = []
        for val in out[col].tolist():
            if val is None or (isinstance(val, float) and math.isnan(val)) or pd.isna(val):
                mapped_vals.append(None)
                continue
            if val in norm_map:
                mapped_vals.append(norm_map[val])
            elif isinstance(val, float) and math.isfinite(val) and val.is_integer():
                mapped_vals.append(str(int(val)))
            else:
                mapped_vals.append(str(val))
        out[col] = pd.Series(mapped_vals, index=out.index, dtype="string")
    return out


def _detect_dta_encoding(path: Path) -> str:
    import pyreadstat

    with open(path, "rb") as f:
        head = f.read(1024)
    release = _extract_dta_release(head)
    candidates = ("utf-8", "gb18030", "gbk", "big5", "latin-1") if (release is None or release < 118) else ("utf-8", "gb18030", "gbk", "latin-1")
    best: tuple[int, str] | None = None
    last_err: Exception | None = None
    for idx, enc in enumerate(candidates):
        try:
            df_probe, meta_probe = pyreadstat.read_dta(
                str(path),
                encoding=_pyreadstat_codec(enc),
                row_limit=2000,
                apply_value_formats=False,
                formats_as_category=False,
            )
            ok, score = _cjk_legibility_score(df_probe, meta_probe)
            if not ok:
                continue
            if release is not None and release >= 118 and enc == "utf-8":
                return "utf-8"
            rank = (score, -idx)
            if best is None or rank > (best[0], -candidates.index(best[1])):
                best = (score, enc)
            # If utf-8 succeeded with CJK characters and zero errors, lock immediately
            if enc == "utf-8" and score > 0:
                return "utf-8"
        except Exception as err:
            last_err = err
            continue
    if best is not None:
        return best[1]
    raise _err("DATA_FORMAT_UNSUPPORTED", f"无法读取 Stata 文件 {path.name}：{type(last_err).__name__ if last_err else '格式或编码损坏'}")


def _normalize_pyreadstat_numeric_objects(df: Any) -> Any:
    """将 pyreadstat 读出的“数值 + NaN 混合 object 列”统一规整为原生数值类型，消除冷读与 Parquet 缓存读的 dtype 漂移及写回 .dta 失败。"""
    import numpy as np
    import pandas as pd

    for i in range(df.shape[1]):
        s = df.iloc[:, i]
        if s.dtype != object:
            continue
        non_null = s.dropna()
        if len(non_null) == 0:
            continue
        if all(
            isinstance(v, (int, float, np.integer, np.floating))
            and not isinstance(v, bool)
            and (not isinstance(v, (int, np.integer)) or abs(int(v)) <= 2**53)
            for v in non_null
        ):
            df.isetitem(i, pd.to_numeric(s, errors="raise"))
    return df


def _read_dta(
    path: Path,
    *,
    encoding: str | None = None,
    use_value_labels: bool = False,
    row_limit: int = 0,
    row_offset: int = 0,
) -> tuple[Any, dict[str, Any]]:
    import pyreadstat

    if encoding is not None:
        enc = _validate_encoding(encoding)
        try:
            kwargs: dict[str, Any] = {
                "encoding": _pyreadstat_codec(enc),
                "apply_value_formats": False,
                "formats_as_category": False,
            }
            if row_limit > 0:
                kwargs["row_limit"] = row_limit
            if row_offset > 0:
                kwargs["row_offset"] = row_offset
            df, meta = pyreadstat.read_dta(str(path), **kwargs)
            ok, _ = _cjk_legibility_score(df, meta)
            if not ok:
                raise _err("DATA_ENCODING_ERROR", f"使用编码 {enc} 读取 {path.name} 出现无法解码字符。", field="encoding")
        except EngineError:
            raise
        except Exception as err:
            raise _err("DATA_ENCODING_ERROR", f"无法用编码 {enc} 读取 {path.name}：{err}", field="encoding") from err
    else:
        enc = _detect_dta_encoding(path)
        try:
            kwargs = {
                "encoding": _pyreadstat_codec(enc),
                "apply_value_formats": False,
                "formats_as_category": False,
            }
            if row_limit > 0:
                kwargs["row_limit"] = row_limit
            if row_offset > 0:
                kwargs["row_offset"] = row_offset
            df, meta = pyreadstat.read_dta(str(path), **kwargs)
        except Exception as err:
            raise _err("DATA_FORMAT_UNSUPPORTED", f"无法读取 Stata 文件 {path.name}：{err}") from err

    df = _normalize_pyreadstat_numeric_objects(df)
    var_labels, val_labels, raw_val_map = _extract_pyreadstat_labels(df, meta)
    if use_value_labels:
        df = _apply_value_labels(df, raw_val_map)
    return df, {
        "encoding": enc,
        "delimiter": None,
        "variableLabels": var_labels,
        "valueLabels": val_labels,
        "hasValueLabels": bool(val_labels),
        "totalRows": int(getattr(meta, "number_rows", len(df)) or len(df)),
    }


def _normalize_pyreadstat_enc(raw_enc: str | None) -> str:
    if not raw_enc:
        return "utf-8"
    low = str(raw_enc).strip().lower()
    if low in ALLOWED_ENCODINGS:
        return low
    if "utf-8" in low or "utf8" in low:
        return "utf-8"
    if "18030" in low:
        return "gb18030"
    if "gbk" in low or "936" in low:
        return "gbk"
    if "big5" in low or "950" in low:
        return "big5"
    if "8859-1" in low or "latin" in low or "1252" in low:
        return "latin-1"
    return "utf-8"


def _read_sav(
    path: Path,
    *,
    encoding: str | None = None,
    use_value_labels: bool = False,
    row_limit: int = 0,
    row_offset: int = 0,
) -> tuple[Any, dict[str, Any]]:
    import pyreadstat

    kwargs: dict[str, Any] = {"apply_value_formats": False, "formats_as_category": False}
    if row_limit > 0:
        kwargs["row_limit"] = row_limit
    if row_offset > 0:
        kwargs["row_offset"] = row_offset

    if encoding is not None:
        enc = _validate_encoding(encoding)
        try:
            df, meta = pyreadstat.read_sav(str(path), encoding=_pyreadstat_codec(enc), **kwargs)
            ok, _ = _cjk_legibility_score(df, meta)
            if not ok:
                raise _err("DATA_ENCODING_ERROR", f"使用编码 {enc} 读取 {path.name} 出现无法解码字符。", field="encoding")
        except EngineError:
            raise
        except Exception as err:
            raise _err("DATA_ENCODING_ERROR", f"无法用编码 {enc} 读取 {path.name}：{err}", field="encoding") from err
    else:
        df = meta = None
        enc = "utf-8"
        try:
            df_try, meta_try = pyreadstat.read_sav(str(path), **kwargs)
            ok, _ = _cjk_legibility_score(df_try, meta_try)
            if ok:
                df, meta = df_try, meta_try
                enc = _normalize_pyreadstat_enc(getattr(meta_try, "file_encoding", None))
        except Exception:
            df = meta = None
        if df is None:
            last_err: Exception | None = None
            for cand in ("utf-8", "gb18030", "gbk", "big5", "latin-1"):
                try:
                    df_try, meta_try = pyreadstat.read_sav(str(path), encoding=_pyreadstat_codec(cand), **kwargs)
                    ok, _ = _cjk_legibility_score(df_try, meta_try)
                    if ok:
                        df, meta, enc = df_try, meta_try, cand
                        break
                except Exception as err:
                    last_err = err
            if df is None or meta is None:
                raise _err("DATA_FORMAT_UNSUPPORTED", f"无法读取 SPSS 文件 {path.name}：{last_err or '格式损坏'}")

    df = _normalize_pyreadstat_numeric_objects(df)
    var_labels, val_labels, raw_val_map = _extract_pyreadstat_labels(df, meta)
    if use_value_labels:
        df = _apply_value_labels(df, raw_val_map)
    return df, {
        "encoding": enc,
        "delimiter": None,
        "variableLabels": var_labels,
        "valueLabels": val_labels,
        "hasValueLabels": bool(val_labels),
        "totalRows": int(getattr(meta, "number_rows", len(df)) or len(df)),
    }


def _read_parquet(path: Path) -> tuple[Any, dict[str, Any]]:
    import pandas as pd
    import pyarrow as pa
    import pyarrow.parquet as pq

    try:
        table = pq.read_table(path)
    except Exception as err:
        raise _err("DATA_FORMAT_UNSUPPORTED", f"无法读取 Parquet 文件 {path.name}：{err}") from err
    df = table.to_pandas()
    for field in table.schema:
        if field.name in df.columns:
            if pa.types.is_date(field.type):
                df[field.name] = pd.to_datetime(df[field.name], errors="coerce")
            elif pa.types.is_boolean(field.type) and not pd.api.types.is_bool_dtype(df[field.name].dtype):
                df[field.name] = df[field.name].astype("boolean")
    return df, {
        "encoding": "utf-8",
        "delimiter": None,
        "variableLabels": {},
        "valueLabels": {},
        "hasValueLabels": False,
        "totalRows": int(table.num_rows),
    }


def _load(
    path: Path,
    sheet: str | None = None,
    max_rows: int | None = None,
    *,
    encoding: str | None = None,
) -> tuple[str, list[Sheet], dict[str, Any]]:
    fmt = sniff_format(path)
    extra: dict[str, Any] = {}
    if fmt == "xlsx":
        sheets = _read_xlsx(path, sheet, max_rows)
    elif fmt == "xls":
        sheets = _read_xls(path, sheet, max_rows)
    elif fmt == "spreadsheetml":
        sheets = _read_spreadsheetml(path, sheet, max_rows)
    elif fmt in {"csv", "tsv"}:
        sheets, extra = _read_delimited(path, fmt, max_rows, encoding=encoding)
    else:
        raise _unsupported(fmt, path)
    if sheet is not None and fmt in EXCEL_FORMATS and not sheets:
        raise _err("DATA_SHEET_NOT_FOUND", f"{path.name} 中没有名为「{sheet}」的工作表。")
    return fmt, sheets, extra


_CSV_FAST_MIN_BYTES = 16 * 1024
_ORIG_LOAD = _load
_ORIG_DECODE = _decode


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
            if c["numbers"] and (re.search(r"(代码|code|stkcd|证券|(?:^|[_\-\s])id$)", c["name"], re.I) or re.search(r"[a-z0-9](?:Id|ID)$", c["name"])):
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
    encoding: str | None = None,
    use_value_labels: bool | None = None,
    cache: bool = True,
    verbose: bool = True,
    row_id_column: str | None = None,
    allow_alternate_sheet: bool = False,
):
    """按用户确认的方式读取一张研究数据表，返回 pandas.DataFrame；读取回执在 df.attrs["read_receipt"]。

    Excel 在本产品里必须先由用户确认读取方式（Gateway 写入 inputs/.ks-meta/<文件名>.read.json），
    这里读到确认文件就照办；显式参数与之冲突时报错，不替用户改口径。

    显式指定 row_id_column 时，每次重新解析稳定原件，忽略 cache 参数，不读取或写入缓存；
    大文件需承担重复解析成本。ID作为最后一列追加，回执 cols/columns/labels 仍按源表计，不含ID列。
    行ID只声明读取来源，不认证来源或后续数据值；默认 None 不新增列或身份回执。
    """
    if encoding is not None:
        encoding = _validate_encoding(encoding)
    if use_value_labels is not None and type(use_value_labels) is not bool:
        raise _err("INVALID_ARGUMENT", "use_value_labels 必须是布尔值。", field="use_value_labels")
    if type(allow_alternate_sheet) is not bool:
        raise _err("INVALID_ARGUMENT", "allow_alternate_sheet 必须是布尔值。", field="allow_alternate_sheet")
    if row_id_column is not None:
        from .research_identity import _text, make_read_identity
        row_id_column = _text(row_id_column, "row_id_column", 256)
    na_markers = tuple(na_markers)
    path = _resolve(source)
    asked = {
        "sheet": sheet,
        "headerRows": header_rows,
        "nameRow": name_row,
        "namesMode": names_mode,
        "footerRows": footer_rows,
        "textColumns": list(text_columns) if text_columns is not None else None,
        "encoding": encoding,
        "useValueLabels": use_value_labels,
    }
    shadow_dir = _shadow_cache_dir()
    snap_kwargs: dict[str, Any] = {}
    if allow_alternate_sheet:
        snap_kwargs["allow_alternate_sheet"] = True
    if row_id_column is not None and shadow_dir is not None:
        snap_kwargs["shadow_only"] = True
    with stable_source_copy(str(path)) as snapshot:
        read_path = Path(snapshot)
        df = _read_table_from_snapshot(
            path, read_path, _sha256(read_path), asked, na_markers,
            cache and (row_id_column is None or shadow_dir is not None), verbose,
            **snap_kwargs,
        )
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


def _series_receipt_type(series: Any) -> str:
    import pandas as pd
    if pd.api.types.is_bool_dtype(series.dtype):
        return "bool"
    if pd.api.types.is_numeric_dtype(series.dtype):
        return "number"
    if pd.api.types.is_datetime64_any_dtype(series.dtype):
        return "date"
    return "text"


def _valid_cached_receipt(receipt: Any, frame: Any, fmt: str, source_sha256: str,
                          versions: dict[str, str], python_version: str, na: set[str]) -> bool:
    if type(receipt) is not dict or receipt["sha256"] != source_sha256 or receipt["format"] != fmt:
        return False
    effective = receipt["effectiveReadSpec"]
    if type(effective) is not dict:
        return False
    json.dumps(effective, allow_nan=False)  # JSON读取仍可能接受NaN/Infinity；缓存元数据不能含它们。
    expected_unit = "excel_row" if fmt in EXCEL_FORMATS else ("csv_record" if fmt in {"csv", "tsv"} else "record")
    fixed = {"schema": "killstata_effective_read_spec", "version": 1, "format": fmt,
             "sourcePositionBase": 1, "sourcePositionUnit": expected_unit,
             "versions": versions, "pythonVersion": python_version, "rules": _READ_RULES, "naMarkers": sorted(na)}
    if any(effective.get(k) != v for k, v in fixed.items()):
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
    elif fmt in TABULAR_BINARY_FORMATS:
        if (selected_sheet is not None
                or (effective["encoding"] is not None and effective["encoding"] not in ALLOWED_ENCODINGS)
                or effective["delimiter"] is not None
                or receipt.get("encoding") != effective["encoding"]
                or receipt.get("delimiter") is not None):
            return False
    elif (selected_sheet is not None or effective["encoding"] not in ALLOWED_ENCODINGS
          or effective["delimiter"] not in ({"\t"} if fmt == "tsv" else {",", ";", "\t", "|"})
          or receipt["encoding"] != effective["encoding"] or receipt["delimiter"] != effective["delimiter"]):
        return False
    if receipt["sheet"] != selected_sheet or type(effective["mergedHeaderAvailable"]) is not bool:
        return False
    count, cols = receipt["rows"], receipt["cols"]
    raw_rows = receipt.get("raw_rows")
    raw_rows_ok = raw_rows is None or (type(raw_rows) is int and raw_rows >= count)
    return (type(count) is int and count == len(frame) and type(cols) is int and cols == len(frame.columns)
            and raw_rows_ok
            and _ordered_integer_positions(effective["textColumnIndexes"], 0, cols - 1)
            and _ordered_integer_positions(receipt["sourcePositions"], hr + 1, 2**63 - 1)
            and len(receipt["sourcePositions"]) == count
            and type(receipt["warnings"]) is list and all(type(w) is str for w in receipt["warnings"]))


def _shadow_cache_dir() -> Path | None:
    raw = os.environ.get("KAUSAL_TABLE_CACHE_DIR", "").strip()
    if not raw:
        return None
    p = Path(raw)
    if p.is_symlink():
        return None
    return p


def _try_read_cache_pair(
    cache_dir: Path,
    key: str,
    fmt: str,
    source_sha256: str,
    versions: dict[str, str],
    python_version: str,
    na: set[str],
    source_name: str,
    confirmed: bool,
) -> tuple[Any | None, bool]:
    import pandas as pd

    parquet_path, receipt_path = cache_dir / f"{key}.parquet", cache_dir / f"{key}.json"
    occupied = False
    try:
        parquet_exists, receipt_exists = parquet_path.exists(), receipt_path.exists()
        occupied = parquet_exists or receipt_exists
        if parquet_exists and receipt_exists and not parquet_path.is_symlink() and not receipt_path.is_symlink():
            envelope = json.loads(receipt_path.read_text(encoding="utf-8"))
            if type(envelope) is dict and type(envelope.get("cacheSchema")) is int and envelope["cacheSchema"] == 4:
                df = pd.read_parquet(parquet_path)
                receipt = envelope["receipt"]
                if _valid_cached_receipt(receipt, df, fmt, source_sha256, versions, python_version, na):
                    receipt["fromCache"] = True
                    receipt["source"] = source_name
                    receipt["confirmedByUser"] = confirmed
                    df.attrs["read_receipt"] = receipt
                    return df, occupied
    except Exception:
        occupied = True  # 坏/不可读pair保原字节，转回稳定源解析，也不写回覆盖。
    return None, occupied


def _try_write_cache_pair(cache_dir: Path, key: str, df: Any, receipt: dict[str, Any]) -> bool:
    import tempfile

    parquet_path, receipt_path = cache_dir / f"{key}.parquet", cache_dir / f"{key}.json"
    try:
        if cache_dir.is_symlink() or parquet_path.exists() or receipt_path.exists():
            return False
        cache_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=cache_dir, prefix=f".{key}-", suffix=".parquet.tmp", delete=False) as fp:
            tmp_pq = Path(fp.name)
        with tempfile.NamedTemporaryFile(dir=cache_dir, prefix=f".{key}-", suffix=".json.tmp", delete=False) as fj:
            tmp_js = Path(fj.name)
        try:
            df.to_parquet(tmp_pq, index=False)
            tmp_js.write_text(json.dumps({"cacheSchema": 4, "receipt": receipt}, ensure_ascii=False, allow_nan=False), encoding="utf-8")
            if not parquet_path.exists() and not receipt_path.exists():
                os.replace(tmp_pq, parquet_path)
                os.replace(tmp_js, receipt_path)
                return True
        finally:
            for tmp_p in (tmp_pq, tmp_js):
                if tmp_p.exists():
                    try:
                        tmp_p.unlink()
                    except OSError:
                        pass
    except Exception:
        return False
    return False


def _read_table_from_snapshot(path: Path, read_path: Path, source_sha256: str,
                              asked: dict[str, Any], na_markers: tuple, cache: bool, verbose: bool,
                              *, ignore_spec_conflict: bool = False, shadow_only: bool = False,
                              allow_alternate_sheet: bool = False):
    import pandas as pd

    fmt = sniff_format(read_path)
    spec = confirmed_spec(path, expected_sha256=source_sha256)
    if allow_alternate_sheet:
        if fmt not in EXCEL_FORMATS:
            raise _err("INVALID_ARGUMENT", "allow_alternate_sheet 仅适用于已确认的 Excel 工作簿。", field="allow_alternate_sheet")
        if spec is None:
            raise _err("READ_SPEC_REQUIRED", f"{path.name} 尚未经用户确认，不能使用 allow_alternate_sheet=True 跳过主表读取确认。", field="allow_alternate_sheet")
        if not isinstance(asked.get("sheet"), str) or not asked["sheet"].strip():
            raise _err("INVALID_ARGUMENT", "使用 allow_alternate_sheet=True 时必须显式指定目标 sheet 名称。", field="sheet")
    using_alternate_sheet = bool(allow_alternate_sheet and spec is not None and asked.get("sheet") != spec.get("sheet"))
    if spec is not None:
        if not ignore_spec_conflict and not using_alternate_sheet:
            for k, v in asked.items():
                if v is not None and spec.get(k) is not None and v != spec[k]:
                    hint = (
                        "若需读取同工作簿其他辅助工作表做敏感性/多口径对照，可显式传 allow_alternate_sheet=True；"
                        "若要更改主表读取方式，请让用户在界面上重新确认。"
                        if k == "sheet"
                        else "要改读取方式，请让用户在界面上重新确认。"
                    )
                    raise _err("READ_SPEC_CONFLICT", f"参数 {k}={v!r} 与用户确认的读取方式（{spec[k]!r}）不一致。{hint}", field=k)
            eff = {k: (spec.get(k) if spec.get(k) is not None else v) for k, v in asked.items()}
        else:
            eff = {k: (v if v is not None else spec.get(k)) for k, v in asked.items()}
            if (
                using_alternate_sheet
                and asked.get("headerRows") is not None
                and asked.get("nameRow") is None
                and eff.get("nameRow") is not None
                and int(eff["headerRows"]) > 0
                and int(eff["nameRow"]) > int(eff["headerRows"])
            ):
                eff["nameRow"] = 1
    else:
        eff = asked
    if fmt not in EXCEL_FORMATS | {"csv", "tsv"} | TABULAR_BINARY_FORMATS:
        raise _unsupported(fmt, path)

    eff_encoding = _validate_encoding(eff["encoding"]) if eff.get("encoding") is not None else None
    eff_use_labels = bool(eff.get("useValueLabels")) if eff.get("useValueLabels") is not None else False

    versions = _versions()
    python_version = sys.version.split()[0]
    na = set(na_markers)
    confirmed_for_receipt = spec is not None and not using_alternate_sheet
    key_src = json.dumps({"cacheSchema": 4, "sha": source_sha256, "spec": eff,
                          "textColumnIndexes": [] if using_alternate_sheet else ((spec or {}).get("textColumnIndexes") or []),
                          "na": sorted(na), "v": versions, "pythonVersion": python_version,
                          "rules": _READ_RULES,
                          **(
                              {
                                  "alternateSheet": True,
                                  "explicitTextColumns": asked["textColumns"] is not None,
                                  "confirmedMainSheet": spec.get("sheet"),
                              }
                              if using_alternate_sheet and spec is not None
                              else {}
                          )},
                         sort_keys=True, ensure_ascii=False, default=str)
    key = hashlib.sha256(key_src.encode()).hexdigest()[:24]
    shadow_dir = _shadow_cache_dir()
    cache_dir = Path.cwd() / ".ks-cache"
    shadow_occupied = False
    cache_occupied = False
    if cache:
        if shadow_dir is not None:
            cached_df, shadow_occupied = _try_read_cache_pair(
                shadow_dir, key, fmt, source_sha256, versions, python_version, na, path.name, confirmed_for_receipt
            )
            if cached_df is not None:
                if verbose:
                    _print_receipt(cached_df.attrs["read_receipt"])
                return cached_df
        if not shadow_only:
            cached_df, cache_occupied = _try_read_cache_pair(
                cache_dir, key, fmt, source_sha256, versions, python_version, na, path.name, confirmed_for_receipt
            )
            if cached_df is not None:
                if verbose:
                    _print_receipt(cached_df.attrs["read_receipt"])
                return cached_df

    if fmt in TABULAR_BINARY_FORMATS:
        if fmt == "dta":
            df, extra = _read_dta(read_path, encoding=eff_encoding, use_value_labels=eff_use_labels)
        elif fmt == "sav":
            df, extra = _read_sav(read_path, encoding=eff_encoding, use_value_labels=eff_use_labels)
        else:
            df, extra = _read_parquet(read_path)
        var_labels = extra.get("variableLabels") or {}
        val_labels = extra.get("valueLabels") or {}
        actual_enc = extra.get("encoding")
        if eff_encoding is not None and actual_enc is None:
            actual_enc = eff_encoding
        receipt: dict[str, Any] = {
            "source": path.name,
            "sha256": source_sha256,
            "format": fmt,
            "sheet": None,
            "encoding": actual_enc,
            "delimiter": None,
            "headerRows": 0,
            "nameRow": None,
            "namesMode": None,
            "footerRows": 0,
            "confirmedByUser": spec is not None,
            "rows": len(df),
            "raw_rows": len(df),
            "cols": len(df.columns),
            "droppedEmptyRows": 0,
            "labels": {col: [lbl] for col, lbl in var_labels.items()},
            "variableLabels": var_labels,
            "valueLabels": val_labels,
            "hasValueLabels": bool(extra.get("hasValueLabels", False)),
            "useValueLabels": eff_use_labels,
            "columns": {str(c): {"type": _series_receipt_type(df[c])} for c in df.columns},
            "warnings": [],
            "versions": versions,
            "fromCache": False,
            "sourcePositions": list(range(1, len(df) + 1)),
            "effectiveReadSpec": {
                "schema": "killstata_effective_read_spec",
                "version": 1,
                "format": fmt,
                "sheet": None,
                "headerRows": 0,
                "nameRow": None,
                "namesMode": None,
                "footerRows": 0,
                "textColumnIndexes": [],
                "naMarkers": sorted(na),
                "encoding": actual_enc,
                "delimiter": None,
                "useValueLabels": eff_use_labels,
                "sourcePositionBase": 1,
                "sourcePositionUnit": "record",
                "mergedHeaderAvailable": False,
                "rules": dict(_READ_RULES),
                "versions": versions,
                "pythonVersion": python_version,
            },
        }
        df.attrs["read_receipt"] = receipt
        if cache:
            wrote_shadow = False
            if shadow_dir is not None and not shadow_occupied:
                wrote_shadow = _try_write_cache_pair(shadow_dir, key, df, receipt)
            if not shadow_only and not wrote_shadow and not cache_occupied:
                _try_write_cache_pair(cache_dir, key, df, receipt)
        if verbose:
            _print_receipt(receipt)
        return df

    if (
        fmt in {"csv", "tsv"}
        and _load is _ORIG_LOAD
        and _decode is _ORIG_DECODE
        and (eff["headerRows"] is None or (type(eff["headerRows"]) is int and eff["headerRows"] == 1))
        and (eff["footerRows"] is None or (type(eff["footerRows"]) is int and eff["footerRows"] == 0))
        and (eff["nameRow"] is None or (type(eff["nameRow"]) is int and eff["nameRow"] == 1))
        and read_path.stat().st_size >= _CSV_FAST_MIN_BYTES
    ):
        from .tables_csv_fast import try_read_csv_fast

        fast_res = try_read_csv_fast(
            path=path,
            read_path=read_path,
            fmt=fmt,
            source_sha256=source_sha256,
            eff=eff,
            spec=spec,
            eff_encoding=eff_encoding,
            na=na,
            versions=versions,
            python_version=python_version,
        )
        if fast_res is not None:
            df, receipt = fast_res
            df.attrs["read_receipt"] = receipt
            if cache:
                wrote_shadow = False
                if shadow_dir is not None and not shadow_occupied:
                    wrote_shadow = _try_write_cache_pair(shadow_dir, key, df, receipt)
                if not shadow_only and not wrote_shadow and not cache_occupied:
                    _try_write_cache_pair(cache_dir, key, df, receipt)
            if verbose:
                _print_receipt(receipt)
            return df

    _, sheets, extra = _load(
        read_path,
        sheet=eff["sheet"] if fmt in EXCEL_FORMATS else None,
        encoding=eff_encoding if fmt in {"csv", "tsv"} else None,
    )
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
    if using_alternate_sheet and asked["textColumns"] is None:
        text_cols = {c for c in ((spec or {}).get("textColumns") or []) if c in set(names)}
    else:
        text_cols = set(eff["textColumns"] or [])
    if not using_alternate_sheet:
        for i in (spec or {}).get("textColumnIndexes") or []:
            if not 0 <= int(i) < len(names):
                raise _err("DATA_COLUMN_MISSING", f"确认的按文本读取列序号 {int(i) + 1} 超出了列数 {len(names)}。", field="textColumnIndexes")
            text_cols.add(names[int(i)])
    unknown = text_cols - set(names)
    if unknown:
        raise _err("DATA_COLUMN_MISSING", f"按文本读取的列不存在：{'、'.join(sorted(unknown))}。现有列：{'、'.join(names[:30])}", field="textColumns")
    receipt = {
        "source": path.name, "sha256": source_sha256, "format": fmt, "sheet": sh.name if fmt in EXCEL_FORMATS else None, **extra,
        "headerRows": hr, "nameRow": nr if hr else None, "namesMode": mode if hr else None, "footerRows": fr,
        "confirmedByUser": confirmed_for_receipt, "rows": len(body), "raw_rows": len(rows), "cols": ncols, "droppedEmptyRows": empty_rows,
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
    if using_alternate_sheet and spec is not None:
        receipt["alternateSheet"] = True
        receipt["confirmedMainSheet"] = spec.get("sheet")
        receipt["warnings"].append(
            f"使用 allow_alternate_sheet=True 读取同工作簿辅助工作表「{sh.name}」（用户确认主表为「{spec.get('sheet')}」），仅用于敏感性/多口径对照。"
        )
    if fr:
        receipt["footerText"] = [" ".join(_show(v, k) for v, k in r if k != "empty")[:120] for r in rows[len(rows) - fr:]]
    data = {}
    for j, n in enumerate(names):
        cells = [r[j] if j < len(r) else (None, "empty") for r in body]
        data[n], receipt["columns"][n] = _convert(n, cells, n in text_cols, na, receipt)
    df = pd.DataFrame(data)
    df.attrs["read_receipt"] = receipt
    if cache:
        wrote_shadow = False
        if shadow_dir is not None and not shadow_occupied:
            wrote_shadow = _try_write_cache_pair(shadow_dir, key, df, receipt)
        if not shadow_only and not wrote_shadow and not cache_occupied:
            _try_write_cache_pair(cache_dir, key, df, receipt)
    if verbose:
        _print_receipt(receipt)
    return df


def _serialize_preview_cell(val: Any) -> Any:
    import pandas as pd
    if val is None:
        return None
    if isinstance(val, bool):
        return val
    if hasattr(val, "item") and callable(val.item):
        try:
            val = val.item()
        except Exception:
            pass
    if isinstance(val, bool):
        return val
    if isinstance(val, int):
        return str(val) if abs(val) > (2**53 - 1) else val
    if isinstance(val, float):
        if not math.isfinite(val):
            return None
        return val
    try:
        if pd.isna(val):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(val, _dt.datetime):
        return val.date().isoformat() if val.time() == _dt.time(0) and val.tzinfo is None else val.isoformat()
    if isinstance(val, (_dt.date, _dt.time)):
        return val.isoformat()
    return str(val)


def _slice_preview_columns(
    cols: list[str],
    col_offset: int,
    col_limit: int | None,
) -> tuple[list[str], list[int], int, int]:
    total_cols = len(cols)
    if col_limit is None:
        sliced_cols = cols[col_offset:]
        col_indices = list(range(col_offset, total_cols))
        eff_limit = total_cols
    else:
        end = min(col_offset + col_limit, total_cols)
        sliced_cols = cols[col_offset:end]
        col_indices = list(range(col_offset, end))
        eff_limit = col_limit
    return sliced_cols, col_indices, eff_limit, total_cols


def preview_table(
    source: str | os.PathLike[str],
    *,
    encoding: str | None = None,
    use_value_labels: bool | None = None,
    sheet: str | None = None,
    offset: int = 0,
    limit: int = 50,
    col_offset: int = 0,
    col_limit: int | None = None,
) -> dict[str, Any]:
    if type(offset) is not int or offset < 0:
        raise _err("INVALID_ARGUMENT", "offset 必须是 >= 0 的整数。", field="offset")
    if type(limit) is not int or limit < 1:
        raise _err("INVALID_ARGUMENT", "limit 必须是 >= 1 的整数。", field="limit")
    if type(col_offset) is not int or col_offset < 0:
        raise _err("INVALID_ARGUMENT", "col_offset 必须是 >= 0 的整数。", field="col_offset")
    if col_limit is not None and (type(col_limit) is not int or col_limit < 1):
        raise _err("INVALID_ARGUMENT", "col_limit 必须是 >= 1 的整数。", field="col_limit")
    clamped_limit = min(limit, MAX_PREVIEW_LIMIT)
    if encoding is not None:
        encoding = _validate_encoding(encoding)
    if use_value_labels is not None and type(use_value_labels) is not bool:
        raise _err("INVALID_ARGUMENT", "use_value_labels 必须是布尔值。", field="use_value_labels")

    p = _resolve(source)
    with stable_source_copy(str(p)) as snapshot:
        read_path = Path(snapshot)
        source_sha256 = _sha256(read_path)
        fmt = sniff_format(read_path)
        if fmt not in EXCEL_FORMATS | {"csv", "tsv"} | TABULAR_BINARY_FORMATS:
            raise _unsupported(fmt, p)

        spec = confirmed_spec(p, expected_sha256=source_sha256)
        eff_encoding = encoding if encoding is not None else (spec.get("encoding") if spec else None)
        if eff_encoding is not None:
            eff_encoding = _validate_encoding(eff_encoding)
        eff_use_labels = use_value_labels if use_value_labels is not None else bool(spec.get("useValueLabels") if spec else False)

        from .duckdb_layer import preview_table_duckdb, should_use_duckdb

        if fmt == "parquet" or (fmt in {"dta", "sav", "csv", "tsv"} and should_use_duckdb(read_path, fmt)):
            return preview_table_duckdb(
                read_path,
                display_name=p.name,
                source_sha256=source_sha256,
                fmt=fmt,
                encoding=eff_encoding,
                use_value_labels=eff_use_labels,
                offset=offset,
                limit=clamped_limit,
                col_offset=col_offset,
                col_limit=col_limit,
            )

        if fmt in TABULAR_BINARY_FORMATS:
            if fmt == "dta":
                df, extra = _read_dta(read_path, encoding=eff_encoding, use_value_labels=eff_use_labels)
            else:
                df, extra = _read_sav(read_path, encoding=eff_encoding, use_value_labels=eff_use_labels)
            total_rows = int(len(df))
            sliced = df.iloc[offset: offset + clamped_limit]
            all_cols = [str(c) for c in df.columns]
            cols, _, eff_col_limit, total_cols = _slice_preview_columns(all_cols, col_offset, col_limit)
            rows_out = [
                {col: _serialize_preview_cell(sliced.iloc[i][col]) for col in cols}
                for i in range(len(sliced))
            ]
            var_labels = extra.get("variableLabels") or {}
            return {
                "schema": "killstata_input_preview",
                "version": 1,
                "path": p.name,
                "format": fmt,
                "encoding": extra.get("encoding"),
                "labels": "labels" if eff_use_labels else "raw",
                "hasValueLabels": bool(extra.get("hasValueLabels", False)),
                "duckdbBacked": False,
                "totalRows": total_rows,
                "offset": offset,
                "limit": clamped_limit,
                "colOffset": col_offset,
                "colLimit": eff_col_limit,
                "totalCols": total_cols,
                "columns": cols,
                **({"variableLabels": var_labels} if var_labels else {}),
                "rows": rows_out,
            }

        if fmt == "xlsx":
            import openpyxl

            wb = openpyxl.load_workbook(read_path, data_only=True, read_only=True)
            try:
                sheet_names = [ws.title for ws in wb.worksheets]
                if not sheet_names:
                    raise _err("DATA_FORMAT_UNSUPPORTED", f"{p.name} 不包含任何工作表。")
                target_sheet = sheet or (spec.get("sheet") if spec else None)
                if target_sheet is not None:
                    if target_sheet not in wb.sheetnames:
                        raise _err("DATA_SHEET_NOT_FOUND", f"{p.name} 中没有名为「{target_sheet}」的工作表。", field="sheet")
                    ws = wb[target_sheet]
                else:
                    visible = [s for s in wb.worksheets if getattr(s, "sheet_state", "visible") == "visible"]
                    ws = (visible or wb.worksheets)[0]

                big = read_path.stat().st_size > BIG_XLSX_BYTES
                if big:
                    merged_list: list[str] | None = None
                else:
                    xml_meta = _xlsx_xml_metadata(
                        read_path,
                        target_sheets={ws.title},
                        extract_formulas=False,
                        extract_merges=True,
                    )
                    merged_list = xml_meta.get(ws.title, ([], {}))[0]

                has_spec = bool(spec and spec.get("sheet") == ws.title and spec.get("headerRows") is not None)
                row_iter = ws.iter_rows(min_row=1, min_col=1, values_only=True)
                if has_spec:
                    hr = int(spec["headerRows"])  # type: ignore[index]
                    fr = int(spec.get("footerRows") or 0)  # type: ignore[union-attr]
                    nr = int(spec.get("nameRow") or 1)  # type: ignore[union-attr]
                    mode = spec.get("namesMode") or "row"  # type: ignore[union-attr]
                    header: list[list[Cell]] = []
                    reached_eof = False
                    for _ in range(hr):
                        vals = next(row_iter, None)
                        if vals is None:
                            reached_eof = True
                            break
                        header.append([(v, _kind(v)) for v in vals])
                    sliced_rows: list[list[Cell]] = []
                    non_empty_seen = 0
                    need_rows = offset + clamped_limit
                    if not reached_eof:
                        for vals in row_iter:
                            row_cells = [(v, _kind(v)) for v in vals]
                            if not any(k != "empty" for _, k in row_cells):
                                continue
                            if offset <= non_empty_seen < need_rows:
                                sliced_rows.append(row_cells)
                            non_empty_seen += 1
                            if non_empty_seen >= need_rows and fr == 0:
                                break
                        else:
                            reached_eof = True
                    if reached_eof and fr > 0:
                        # Small table / reached EOF with footer rows: trim trailing fr rows
                        total_rows = max(0, non_empty_seen - fr)
                        if offset >= total_rows:
                            sliced_rows = []
                        elif offset + len(sliced_rows) > total_rows:
                            sliced_rows = sliced_rows[: max(0, total_rows - offset)]
                    elif reached_eof:
                        total_rows = non_empty_seen
                    else:
                        est_total = max(0, int(ws.max_row or 0) - hr - fr)
                        total_rows = max(est_total, non_empty_seen)
                else:
                    # Stream only enough rows for layout guess + requested page
                    sample_cap = max(32, offset + clamped_limit + 20)
                    buffered: list[list[Cell]] = []
                    reached_eof = False
                    for vals in row_iter:
                        buffered.append([(v, _kind(v)) for v in vals])
                        if len(buffered) >= sample_cap:
                            break
                    else:
                        reached_eof = True
                    sh_sample = Sheet(ws.title, getattr(ws, "sheet_state", "visible") != "visible", _trim(buffered), merged_list, not reached_eof)
                    guess = guess_layout(sh_sample)
                    hr, fr, nr, mode = int(guess["headerRows"]), int(guess["footerRows"]), int(guess["nameRow"]), guess["namesMode"]
                    if not reached_eof:
                        fr = 0
                    header = buffered[:hr]
                    body_buf = buffered[hr: len(buffered) - fr if (reached_eof and fr) else None]
                    kept_buf = [r for r in body_buf if any(k != "empty" for _, k in r)]
                    need_rows = offset + clamped_limit
                    non_empty_seen = len(kept_buf)
                    sliced_rows = kept_buf[offset:need_rows]
                    if not reached_eof and non_empty_seen < need_rows:
                        for vals in row_iter:
                            row_cells = [(v, _kind(v)) for v in vals]
                            if not any(k != "empty" for _, k in row_cells):
                                continue
                            if offset <= non_empty_seen < need_rows:
                                sliced_rows.append(row_cells)
                            non_empty_seen += 1
                            if non_empty_seen >= need_rows:
                                break
                        else:
                            reached_eof = True
                    if reached_eof:
                        total_rows = non_empty_seen
                    else:
                        total_rows = max(int(ws.max_row or 0) - hr - fr, non_empty_seen)

                header_trimmed = _trim(header)
                sliced_trimmed = _trim(sliced_rows)
                ncols = max([len(r) for r in header_trimmed] + [len(r) for r in sliced_trimmed] + [0])
                names, _ = _names(header_trimmed, ncols, nr, mode, merged_list)
                sliced_cols, col_indices, eff_col_limit, total_cols = _slice_preview_columns(names, col_offset, col_limit)
                rows_out = [
                    {names[j]: (_show(*r[j]) if j < len(r) and r[j][1] != "empty" else None) for j in col_indices}
                    for r in sliced_trimmed
                ]
                return {
                    "schema": "killstata_input_preview",
                    "version": 1,
                    "path": p.name,
                    "format": fmt,
                    "encoding": None,
                    "labels": "raw",
                    "hasValueLabels": False,
                    "duckdbBacked": False,
                    "totalRows": total_rows,
                    "offset": offset,
                    "limit": clamped_limit,
                    "colOffset": col_offset,
                    "colLimit": eff_col_limit,
                    "totalCols": total_cols,
                    "sheet": ws.title,
                    "sheets": sheet_names,
                    "columns": sliced_cols,
                    "rows": rows_out,
                }
            finally:
                try:
                    wb.close()
                except Exception:
                    pass

        if fmt in EXCEL_FORMATS:
            _, all_sheets, _ = _load(read_path, sheet=None, max_rows=None)
            sheet_names = [s.name for s in all_sheets]
            target_sheet = sheet or (spec.get("sheet") if spec else None)
            if target_sheet is not None:
                matched = [s for s in all_sheets if s.name == target_sheet]
                if not matched:
                    raise _err("DATA_SHEET_NOT_FOUND", f"{p.name} 中没有名为「{target_sheet}」的工作表。", field="sheet")
                sh = matched[0]
            else:
                visible = [s for s in all_sheets if not s.hidden]
                sh = (visible or all_sheets)[0]
            if spec and spec.get("sheet") == sh.name and spec.get("headerRows") is not None:
                hr = int(spec["headerRows"])
                fr = int(spec.get("footerRows") or 0)
                nr = int(spec.get("nameRow") or 1)
                mode = spec.get("namesMode") or "row"
            else:
                guess = guess_layout(sh)
                hr, fr, nr, mode = int(guess["headerRows"]), int(guess["footerRows"]), int(guess["nameRow"]), guess["namesMode"]
            rows_all = sh.rows
            header = rows_all[:hr]
            body = rows_all[hr: len(rows_all) - fr if fr else None]
            kept = [r for r in body if any(k != "empty" for _, k in r)]
            ncols = max([len(r) for r in header] + [len(r) for r in kept] + [0])
            names, _ = _names(header, ncols, nr, mode, sh.merged)
            sliced_cols, col_indices, eff_col_limit, total_cols = _slice_preview_columns(names, col_offset, col_limit)
            total_rows = len(kept)
            sliced_rows = kept[offset: offset + clamped_limit]
            rows_out = [
                {names[j]: (_show(*r[j]) if j < len(r) and r[j][1] != "empty" else None) for j in col_indices}
                for r in sliced_rows
            ]
            return {
                "schema": "killstata_input_preview",
                "version": 1,
                "path": p.name,
                "format": fmt,
                "encoding": None,
                "labels": "raw",
                "hasValueLabels": False,
                "duckdbBacked": False,
                "totalRows": total_rows,
                "offset": offset,
                "limit": clamped_limit,
                "colOffset": col_offset,
                "colLimit": eff_col_limit,
                "totalCols": total_cols,
                "sheet": sh.name,
                "sheets": sheet_names,
                "columns": sliced_cols,
                "rows": rows_out,
            }

        # CSV / TSV
        asked = {
            "sheet": None,
            "headerRows": None,
            "nameRow": None,
            "namesMode": None,
            "footerRows": None,
            "textColumns": None,
            "encoding": eff_encoding,
            "useValueLabels": False,
        }
        df = _read_table_from_snapshot(
            p, read_path, source_sha256, asked, NA_MARKERS,
            cache=False, verbose=False, ignore_spec_conflict=True,
        )
        receipt = df.attrs["read_receipt"]
        all_cols = [str(c) for c in df.columns]
        cols, _, eff_col_limit, total_cols = _slice_preview_columns(all_cols, col_offset, col_limit)
        total_rows = int(len(df))
        sliced = df.iloc[offset: offset + clamped_limit]
        rows_out = [
            {col: _serialize_preview_cell(sliced.iloc[i][col]) for col in cols}
            for i in range(len(sliced))
        ]
        return {
            "schema": "killstata_input_preview",
            "version": 1,
            "path": p.name,
            "format": fmt,
            "encoding": receipt.get("encoding"),
            "labels": "raw",
            "hasValueLabels": False,
            "duckdbBacked": False,
            "totalRows": total_rows,
            "offset": offset,
            "limit": clamped_limit,
            "colOffset": col_offset,
            "colLimit": eff_col_limit,
            "totalCols": total_cols,
            "columns": cols,
            "rows": rows_out,
        }


def _versions() -> dict[str, str]:
    out = {}
    for n in ("pandas", "openpyxl", "xlrd", "pyarrow", "pyreadstat", "duckdb"):
        try:
            out[n] = metadata.version(n)
        except metadata.PackageNotFoundError:
            out[n] = "未安装"
    return out


def _print_receipt(r: dict[str, Any]) -> None:
    where = f"「{r['sheet']}」" if r.get("sheet") else ""
    fmt = r.get("format")
    is_excel = (fmt in EXCEL_FORMATS) if isinstance(fmt, str) and fmt else str(r.get("source") or "").lower().endswith((".xlsx", ".xls", ".xlsm"))
    confirm_label = "已按用户确认的方式读取" if r["confirmedByUser"] else ("未经用户确认" if is_excel else "按原生格式读取")
    print(f"[读取回执] {r['source']}{where}：{r['rows']} 行 × {r['cols']} 列；表头 {r['headerRows']} 行，尾注 {r['footerRows']} 行，"
          f"空行 {r['droppedEmptyRows']}；{confirm_label}{'（缓存）' if r.get('fromCache') else ''}", file=sys.stderr)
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
    if argv and argv[0] == "preview":
        import argparse
        parser = argparse.ArgumentParser(prog="killstata_econometrics_engine.tables preview")
        parser.add_argument("file")
        parser.add_argument("--encoding", default=None)
        parser.add_argument("--labels", default="raw", choices=["raw", "labels"])
        parser.add_argument("--sheet", default=None)
        parser.add_argument("--offset", type=int, default=0)
        parser.add_argument("--limit", type=int, default=50)
        parser.add_argument("--col-offset", type=int, default=0)
        parser.add_argument("--col-limit", type=int, default=None)
        try:
            args = parser.parse_args(argv[1:])
            payload = preview_table(
                args.file,
                encoding=args.encoding,
                use_value_labels=(args.labels == "labels"),
                sheet=args.sheet,
                offset=args.offset,
                limit=args.limit,
                col_offset=args.col_offset,
                col_limit=args.col_limit,
            )
            print(json.dumps(payload, ensure_ascii=False, allow_nan=False))
            return 0
        except EngineError as e:
            print(json.dumps({"error": e.message_zh, "code": e.code}, ensure_ascii=False))
            return 1
        except Exception as e:
            print(json.dumps({"error": f"无法预览：{type(e).__name__}: {str(e)[:300]}", "code": "PREVIEW_FAILED"}, ensure_ascii=False))
            return 1
    print("用法：python -m killstata_econometrics_engine.tables [profile|preview] <文件>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
