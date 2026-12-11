"""安全只读结构化预览（.xlsx/.xlsm/.xls 多工作表与合并单元格、.docx 三线表、.pdf 页面摘要）。"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import re
import zipfile
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

from .errors import EngineError
from .reference_anchors import sanitize_untrusted_text

MAX_PREVIEW_BYTES = 20 * 1024 * 1024
MAX_XLSX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024
MAX_XLSX_ZIP_MEMBERS = 4096
MAX_EXCEL_ROWS = 200
MAX_EXCEL_COLS = 100
MAX_DOCX_XML_BYTES = 10 * 1024 * 1024
MAX_DOCX_BLOCKS = 300
MAX_DOCX_TABLE_ROWS = 200
MAX_DOCX_TABLE_COLS = 30
MAX_PDF_PAGES = 20
MAX_PDF_PAGE_CHARS = 2000

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_W = f"{{{_W_NS}}}"
_XML_XXE_RE = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


def _cell_value(val: Any) -> str | int | float | bool | None:
    if val is None:
        return None
    if isinstance(val, bool):
        return val
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return val if math.isfinite(val) else None
    if isinstance(val, (_dt.datetime, _dt.date, _dt.time)):
        return val.isoformat()
    if isinstance(val, str):
        return val
    return str(val)


def _trim_excel_rows(rows: list[list[Any]]) -> list[list[Any]]:
    trimmed = [list(r) for r in rows]
    for r in trimmed:
        while r and r[-1] is None:
            r.pop()
    while trimmed and not trimmed[-1]:
        trimmed.pop()
    return trimmed


def _preview_xlsx(path: Path, sheet: str | None, max_rows: int) -> dict[str, Any]:
    import openpyxl
    from openpyxl.utils.exceptions import InvalidFileException

    with open(path, "rb") as f:
        head = f.read(16)
    if not head.startswith(b"PK\x03\x04"):
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 不是有效的 .xlsx 文件。")
    try:
        with zipfile.ZipFile(path, "r") as zf:
            infos = zf.infolist()
            if len(infos) > MAX_XLSX_ZIP_MEMBERS:
                raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 包含过多压缩条目，超过预览上限。")
            names = {info.filename.lower() for info in infos}
            if not any(n == "xl/workbook.xml" or n.startswith("xl/") for n in names):
                raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 缺少 Excel 工作簿结构。")
            total_uncompressed = sum(max(0, int(info.file_size)) for info in infos)
            if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES:
                raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 解压后体积过大，超过预览上限。")
            for info in infos:
                if info.filename.lower().endswith((".xml", ".rels")):
                    if _XML_XXE_RE.search(zf.read(info)):
                        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 包含不安全的 XML 实体声明（拒绝解析）。")
    except EngineError:
        raise
    except Exception as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"无法解析 Excel 文件 {path.name}：{err}") from err

    wb = None
    try:
        from openpyxl.utils.cell import range_boundaries
        from .tables import _xlsx_xml_metadata

        wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
        sheets = [ws.title for ws in wb.worksheets]
        if not sheets:
            raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 不包含任何工作表。")
        if sheet is not None:
            if sheet not in wb.sheetnames:
                raise EngineError("DATA_SHEET_NOT_FOUND", f"{path.name} 中不存在工作表「{sheet}」。", field="sheet")
            ws = wb[sheet]
        else:
            visible = [s for s in wb.worksheets if getattr(s, "sheet_state", "visible") == "visible"]
            ws = (visible or wb.worksheets)[0]

        xml_meta = _xlsx_xml_metadata(
            path,
            target_sheets={ws.title},
            extract_formulas=False,
            extract_merges=True,
        )
        merges: list[str] = []
        merged_ranges: list[dict[str, Any]] = []
        for ref in xml_meta.get(ws.title, ([], {}))[0]:
            merges.append(ref)
            min_col, min_row, max_col, max_row = range_boundaries(ref)
            merged_ranges.append({
                "ref": ref,
                "startRow": int(min_row),
                "endRow": int(max_row),
                "startCol": int(min_col),
                "endCol": int(max_col),
            })

        total_rows = int(ws.max_row or 0)
        total_cols = min(int(ws.max_column or 0), MAX_EXCEL_COLS)
        cap_rows = min(max(1, max_rows), MAX_EXCEL_ROWS)
        rows: list[list[Any]] = []
        truncated = total_rows > cap_rows or int(ws.max_column or 0) > MAX_EXCEL_COLS
        for i, raw_row in enumerate(ws.iter_rows(min_row=1, min_col=1, values_only=True)):
            if i >= cap_rows:
                truncated = True
                break
            rows.append([_cell_value(v) for v in raw_row[:MAX_EXCEL_COLS]])

        cleaned_rows = _trim_excel_rows(rows)
        if total_rows < len(cleaned_rows):
            total_rows = len(cleaned_rows)
        eff_cols = max((len(r) for r in cleaned_rows), default=total_cols)
        return {
            "schema": "killstata_structured_preview",
            "version": 1,
            "format": path.suffix.lower().lstrip(".") or "xlsx",
            "untrusted": True,
            "readOnly": True,
            "sheets": sheets,
            "activeSheet": ws.title,
            "merges": merges,
            "mergedRanges": merged_ranges,
            "totalRows": total_rows,
            "totalCols": eff_cols,
            "truncated": truncated,
            "rows": cleaned_rows,
        }
    except EngineError:
        raise
    except (InvalidFileException, zipfile.BadZipFile, KeyError, ET.ParseError, OSError, EOFError, ValueError) as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"无法解析 Excel 文件 {path.name}：{err}") from err
    finally:
        if wb is not None:
            try:
                wb.close()
            except Exception:
                pass


def _preview_xls(path: Path, sheet: str | None, max_rows: int) -> dict[str, Any]:
    import xlrd
    from openpyxl.utils import get_column_letter

    with open(path, "rb") as f:
        head = f.read(16)
    if not head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 不是有效的 .xls 文件。")
    book = None
    try:
        try:
            book = xlrd.open_workbook(str(path), formatting_info=True, on_demand=True)
            with_merged = True
        except Exception:
            book = xlrd.open_workbook(str(path), on_demand=True)
            with_merged = False

        sheets = [sh.name for sh in book.sheets()]
        if not sheets:
            raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 不包含任何工作表。")
        if sheet is not None:
            matched = [sh for sh in book.sheets() if sh.name == sheet]
            if not matched:
                raise EngineError("DATA_SHEET_NOT_FOUND", f"{path.name} 中不存在工作表「{sheet}」。", field="sheet")
            sh = matched[0]
        else:
            visible = [s for s in book.sheets() if s.visibility == 0]
            sh = (visible or book.sheets())[0]

        merges: list[str] = []
        merged_ranges: list[dict[str, Any]] = []
        if with_merged:
            for r0, r1, c0, c1 in sh.merged_cells:
                ref = f"{get_column_letter(c0 + 1)}{r0 + 1}:{get_column_letter(c1)}{r1}"
                merges.append(ref)
                merged_ranges.append({
                    "ref": ref,
                    "startRow": int(r0 + 1),
                    "endRow": int(r1),
                    "startCol": int(c0 + 1),
                    "endCol": int(c1),
                })

        cap_rows = min(max(1, max_rows), MAX_EXCEL_ROWS)
        cap_cols = min(int(sh.ncols), MAX_EXCEL_COLS)
        rows: list[list[Any]] = []
        for r_idx in range(min(int(sh.nrows), cap_rows)):
            row: list[Any] = []
            for c_idx in range(cap_cols):
                c = sh.cell(r_idx, c_idx)
                if c.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
                    row.append(None)
                elif c.ctype == xlrd.XL_CELL_DATE:
                    try:
                        row.append(xlrd.xldate_as_datetime(c.value, book.datemode).isoformat())
                    except Exception:
                        row.append(_cell_value(c.value))
                elif c.ctype == xlrd.XL_CELL_BOOLEAN:
                    row.append(bool(c.value))
                elif c.ctype == xlrd.XL_CELL_ERROR:
                    row.append(xlrd.error_text_from_code.get(c.value, "#ERR"))
                else:
                    row.append(_cell_value(c.value))
            rows.append(row)

        cleaned = _trim_excel_rows(rows)
        return {
            "schema": "killstata_structured_preview",
            "version": 1,
            "format": "xls",
            "untrusted": True,
            "readOnly": True,
            "sheets": sheets,
            "activeSheet": sh.name,
            "merges": merges,
            "mergedRanges": merged_ranges,
            "totalRows": int(sh.nrows),
            "totalCols": int(sh.ncols),
            "truncated": int(sh.nrows) > cap_rows or int(sh.ncols) > MAX_EXCEL_COLS,
            "rows": cleaned,
        }
    except EngineError:
        raise
    except Exception as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"无法解析 .xls 文件 {path.name}：{err}") from err
    finally:
        if book is not None:
            try:
                book.release_resources()
            except Exception:
                pass


def _extract_w_text(elem: ET.Element) -> str:
    parts: list[str] = []
    for node in elem.iter():
        if node.tag == f"{_W}t" and node.text:
            parts.append(node.text)
        elif node.tag == f"{_W}tab":
            parts.append("\t")
        elif node.tag in (f"{_W}br", f"{_W}cr"):
            parts.append("\n")
    return "".join(parts)


def _heading_level(p_elem: ET.Element) -> int | None:
    ppr = p_elem.find(f"{_W}pPr")
    if ppr is None:
        return None
    pstyle = ppr.find(f"{_W}pStyle")
    if pstyle is None:
        return None
    val = (pstyle.get(f"{_W}val") or pstyle.get("val") or "").strip()
    low = val.lower()
    if low == "title":
        return 1
    m = re.match(r"heading\s*([1-6])$", low)
    if m:
        return int(m.group(1))
    return None


def _parse_docx_table(tbl_elem: ET.Element) -> dict[str, Any]:
    borders: dict[str, str | None] = {
        "top": None,
        "bottom": None,
        "left": None,
        "right": None,
        "insideH": None,
        "insideV": None,
    }
    tbl_pr = tbl_elem.find(f"{_W}tblPr")
    if tbl_pr is not None:
        tbl_borders = tbl_pr.find(f"{_W}tblBorders")
        if tbl_borders is not None:
            for side in borders:
                el = tbl_borders.find(f"{_W}{side}")
                if el is not None:
                    borders[side] = el.get(f"{_W}val") or el.get("val") or "single"

    def _is_line(val: str | None) -> bool:
        return val is not None and val.lower() not in ("none", "nil")

    def _is_none_or_absent(val: str | None) -> bool:
        return val is None or val.lower() in ("none", "nil")

    three_line = _is_line(borders["top"]) and _is_line(borders["bottom"]) and _is_none_or_absent(borders["left"]) and _is_none_or_absent(borders["right"]) and _is_none_or_absent(borders["insideV"])

    tr_elems = tbl_elem.findall(f"{_W}tr")
    total_rows = len(tr_elems)
    rows_out: list[list[str]] = []
    max_cols = 0
    truncated = total_rows > MAX_DOCX_TABLE_ROWS
    for tr in tr_elems[:MAX_DOCX_TABLE_ROWS]:
        tcs = tr.findall(f"{_W}tc")
        if len(tcs) > MAX_DOCX_TABLE_COLS:
            truncated = True
        max_cols = max(max_cols, len(tcs))
        row_cells: list[str] = []
        for tc in tcs[:MAX_DOCX_TABLE_COLS]:
            para_texts = [_extract_w_text(p) for p in tc.findall(f"{_W}p")]
            raw_cell = "\n".join(t for t in para_texts if t)
            safe_cell, _ = sanitize_untrusted_text(raw_cell, max_chars=500)
            row_cells.append(safe_cell)
        rows_out.append(row_cells)

    if not three_line and total_rows > 0:
        first_tr = tr_elems[0]
        has_header_bottom = False
        has_vertical = False
        for tc in first_tr.findall(f"{_W}tc"):
            tc_pr = tc.find(f"{_W}tcPr")
            tc_borders = tc_pr.find(f"{_W}tcBorders") if tc_pr is not None else None
            if tc_borders is None:
                continue
            b_el = tc_borders.find(f"{_W}bottom")
            if b_el is not None and _is_line(b_el.get(f"{_W}val") or b_el.get("val")):
                has_header_bottom = True
            for side in ("left", "right"):
                s_el = tc_borders.find(f"{_W}{side}")
                if s_el is not None and _is_line(s_el.get(f"{_W}val") or s_el.get("val")):
                    has_vertical = True
        if has_header_bottom and not has_vertical and _is_none_or_absent(borders["left"]) and _is_none_or_absent(borders["right"]) and _is_none_or_absent(borders["insideV"]):
            three_line = True

    return {
        "type": "table",
        "threeLine": three_line,
        "borders": borders,
        "totalRows": total_rows,
        "totalCols": max_cols,
        "truncated": truncated,
        "rows": rows_out,
    }


def _preview_docx(path: Path) -> dict[str, Any]:
    with open(path, "rb") as f:
        head = f.read(16)
    if not head.startswith(b"PK\x03\x04"):
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 不是有效的 .docx 文件。")

    try:
        with zipfile.ZipFile(path, "r") as zf:
            if "word/document.xml" not in zf.namelist():
                raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 缺少 word/document.xml。")
            info = zf.getinfo("word/document.xml")
            if info.file_size > MAX_DOCX_XML_BYTES:
                raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 文档正文过大，超过预览上限。")
            xml_bytes = zf.read("word/document.xml")
    except EngineError:
        raise
    except Exception as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"无法读取 .docx 文件 {path.name}：{err}") from err

    if len(xml_bytes) > MAX_DOCX_XML_BYTES or _XML_XXE_RE.search(xml_bytes):
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 包含不允许的 XML 声明或超过大小上限。")

    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} XML 结构损坏：{err}") from err

    body = root.find(f"{_W}body")
    if body is None:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 缺少文档正文节点。")

    blocks: list[dict[str, Any]] = []
    truncated = False
    for child in body:
        if len(blocks) >= MAX_DOCX_BLOCKS:
            truncated = True
            break
        if child.tag == f"{_W}p":
            raw_text = _extract_w_text(child)
            safe_text, _ = sanitize_untrusted_text(raw_text, max_chars=2000)
            if not safe_text:
                continue
            lvl = _heading_level(child)
            if lvl is not None:
                blocks.append({"type": "heading", "level": lvl, "text": safe_text})
            else:
                blocks.append({"type": "paragraph", "text": safe_text})
        elif child.tag == f"{_W}tbl":
            blocks.append(_parse_docx_table(child))

    return {
        "schema": "killstata_structured_preview",
        "version": 1,
        "format": "docx",
        "untrusted": True,
        "readOnly": True,
        "blocks": blocks,
        "truncated": truncated,
    }


def _preview_pdf(path: Path) -> dict[str, Any]:
    from pypdf import PdfReader
    from pypdf.errors import DependencyError, FileNotDecryptedError

    with open(path, "rb") as f:
        head = f.read(1024)
    if b"%PDF-" not in head:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{path.name} 不是有效的 .pdf 文件。")

    encrypted_msg = f"PDF {path.name} 已加密，请先解除密码保护后再试。"
    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            try:
                if reader.decrypt("") == 0:
                    raise EngineError("DATA_FORMAT_UNSUPPORTED", encrypted_msg)
            except EngineError:
                raise
            except (DependencyError, FileNotDecryptedError) as err:
                raise EngineError("DATA_FORMAT_UNSUPPORTED", encrypted_msg) from err
        page_count = len(reader.pages)
    except EngineError:
        raise
    except (DependencyError, FileNotDecryptedError) as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", encrypted_msg) from err
    except Exception as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"无法解析 PDF {path.name}：{err}") from err

    if page_count <= 0:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"PDF {path.name} 不包含任何有效页面。")

    metadata_out: dict[str, str] = {}
    try:
        raw_meta = getattr(reader, "metadata", None) or {}
    except (DependencyError, FileNotDecryptedError) as err:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", encrypted_msg) from err
    except Exception:
        raw_meta = {}
    for src_key, dst_key in (("/Title", "title"), ("/Author", "author"), ("/Subject", "subject")):
        val = raw_meta.get(src_key) if hasattr(raw_meta, "get") else None
        if isinstance(val, str) and val.strip():
            safe_val, _ = sanitize_untrusted_text(val, max_chars=200)
            if safe_val:
                metadata_out[dst_key] = safe_val

    pages: list[dict[str, Any]] = []
    for idx in range(min(page_count, MAX_PDF_PAGES)):
        try:
            raw_page_text = reader.pages[idx].extract_text() or ""
        except (DependencyError, FileNotDecryptedError) as err:
            raise EngineError("DATA_FORMAT_UNSUPPORTED", encrypted_msg) from err
        except Exception as err:
            raise EngineError("DATA_FORMAT_UNSUPPORTED", f"PDF {path.name} 第 {idx + 1} 页解析失败：{err}") from err
        safe_page_text, _ = sanitize_untrusted_text(raw_page_text, max_chars=MAX_PDF_PAGE_CHARS)
        pages.append({"page": idx + 1, "text": safe_page_text})

    return {
        "schema": "killstata_structured_preview",
        "version": 1,
        "format": "pdf",
        "untrusted": True,
        "readOnly": True,
        "pageCount": page_count,
        "metadata": metadata_out,
        "pages": pages,
        "truncated": page_count > MAX_PDF_PAGES,
    }


def preview_structured_file(
    file_path: str | Path,
    *,
    sheet: str | None = None,
    max_rows: int = MAX_EXCEL_ROWS,
) -> dict[str, Any]:
    p = Path(file_path)
    if not p.exists() or p.is_symlink() or not p.is_file():
        raise EngineError("DATA_FILE_NOT_FOUND", f"预览文件不存在或不是普通文件：{p.name}")
    size = p.stat().st_size
    if size <= 0 or size > MAX_PREVIEW_BYTES:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"预览文件 {p.name} 为空或超过 {MAX_PREVIEW_BYTES} 字节上限。")

    ext = p.suffix.lower()
    if ext in (".xlsx", ".xlsm"):
        return _preview_xlsx(p, sheet=sheet, max_rows=max_rows)
    if ext == ".xls":
        return _preview_xls(p, sheet=sheet, max_rows=max_rows)
    if sheet is not None:
        raise EngineError("INVALID_ARGUMENT", "非 Excel 文件不支持 sheet 参数。", field="sheet")
    if ext == ".docx":
        return _preview_docx(p)
    if ext == ".pdf":
        return _preview_pdf(p)
    raise EngineError("DATA_FORMAT_UNSUPPORTED", f"不支持结构化预览的文件格式：{p.name}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="killstata_econometrics_engine.structured_preview")
    parser.add_argument("--file", required=True)
    parser.add_argument("--sheet", default=None)
    parser.add_argument("--max-rows", type=int, default=MAX_EXCEL_ROWS)
    args = parser.parse_args(argv)
    try:
        payload = preview_structured_file(args.file, sheet=args.sheet, max_rows=args.max_rows)
        print(json.dumps(payload, ensure_ascii=False, allow_nan=False))
        return 0
    except EngineError as err:
        print(json.dumps({"error": err.message_zh, "code": err.code}, ensure_ascii=False))
        return 1
    except Exception as err:
        print(json.dumps({"error": f"无法预览：{type(err).__name__}: {str(err)[:300]}", "code": "PREVIEW_FAILED"}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
