"""CSV/TSV 向量化读取快路径（pyarrow.csv 全字符串 + pyarrow.compute 语义等价转换）。

顶层严禁导入 pandas/numpy/pyarrow/duckdb，所有科学计算库均在函数体内惰性导入。
任何不支持的编码边界、畸形行、列名碰撞或解析异常均静默返回 None，回退至 tables._load 经典路径。
"""
from __future__ import annotations

import csv
from decimal import Decimal
import io
import math
from pathlib import Path
from typing import Any

_HEAD_SNIFF_BYTES = 81920
_MAX_SAFE_INT_FLOAT = 9007199254740991.0  # 2**53 - 1
_NUM_RE = r"^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$"
_INT_DOT_ZERO_RE = r"^[+-]?[0-9]+(\.0*)?$"
_ZERO_NUM_RE = r"^[+-]?(0+(\.0*)?|\.0+)([eE][+-]?[0-9]+)?$"
_CANON_INT_RE = r"^(0|-?[1-9][0-9]{0,14})$"
_ASCII_WS_INNER_RE = r"[^\x09-\x0d\x1c-\x20][\x09-\x0d\x1c-\x20]+[^\x09-\x0d\x1c-\x20]"
_UNICODE_WS_CLS = (
    r"\x{9}\x{A}\x{B}\x{C}\x{D}\x{1C}\x{1D}\x{1E}\x{1F}\x{20}\x{85}\x{A0}"
    r"\x{1680}\x{2000}\x{2001}\x{2002}\x{2003}\x{2004}\x{2005}\x{2006}"
    r"\x{2007}\x{2008}\x{2009}\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}"
)
_UNICODE_WS_INNER_RE = f"[^{_UNICODE_WS_CLS}][{_UNICODE_WS_CLS}]+[^{_UNICODE_WS_CLS}]"


def _arrow_str(arr: Any, pd: Any) -> Any:
    return pd.Series(pd.arrays.ArrowStringArray(arr))


def _arrow_i64(arr: Any, pa: Any, pc: Any, np: Any, pd: Any) -> Any:
    comb = arr.combine_chunks() if isinstance(arr, pa.ChunkedArray) else arr
    null_np = pc.is_null(comb).to_numpy(zero_copy_only=False).astype(np.bool_, copy=False)
    return pd.Series(pd.arrays.IntegerArray(pc.fill_null(comb, 0).to_numpy(zero_copy_only=False), null_np))


def _count_inner_ws(trimmed: Any, pc: Any) -> int:
    pat = _ASCII_WS_INNER_RE if bool(pc.all(pc.string_is_ascii(trimmed)).as_py()) else _UNICODE_WS_INNER_RE
    return int(pc.sum(pc.match_substring_regex(trimmed, pat)).as_py() or 0)


def _attach_inner_ws(name: str, trimmed: Any, info: dict[str, Any], rep: dict[str, Any] | None, pc: Any) -> None:
    inner_space = _count_inner_ws(trimmed, pc)
    if inner_space:
        info["innerWhitespace"] = inner_space
        if rep is not None:
            rep["warnings"].append(
                f"「{name}」有 {inner_space} 个值内部含空格（如“北  京”），合并前请统一写法；读取时没有改动。"
            )


def _base_info(na_count: int, text_num: int, trimmed_count: int) -> dict[str, Any]:
    info: dict[str, Any] = {}
    if na_count:
        info["naMarkers"] = na_count
    if text_num:
        info["textNumbers"] = text_num
    if trimmed_count:
        info["trimmedWhitespace"] = trimmed_count
    return info


def _fallback_convert(name: str, raw_col: Any, as_text: bool, na: set[str], rep: dict[str, Any], tables: Any) -> tuple[Any, dict[str, Any]]:
    cells = [(None, "empty") if v == "" else (v, "text") for v in raw_col.to_pylist()]
    return tables._convert(name, cells, as_text, na, rep)


def _check_precision_suspects(suspect_tokens: list[str], tables: Any) -> list[str]:
    precision: list[str] = []
    for tok in suspect_tokens:
        val = tables._text_number(tok)
        if val is None:
            continue
        is_whole = (
            (val.is_finite() and val == val.to_integral_value())
            if isinstance(val, Decimal)
            else (isinstance(val, int) or (math.isfinite(val) and float(val).is_integer()))
        )
        if is_whole and not -(2**63) <= val <= 2**63 - 1:
            precision.append("integer_out_of_int64")
        elif isinstance(val, Decimal):
            approx = float(val)
            if val != 0 and approx == 0:
                precision.append("float64_underflow")
            elif (abs(val) > 2**53 - 1 or (not is_whole and approx.is_integer())) and Decimal.from_float(approx) != val:
                precision.append("float64_precision_loss")
    return precision


def _finalize_float_channel(
    name: str, raw_col: Any, trimmed: Any, masked_str: Any, cleaned_str: Any, f64_arr: Any,
    na: set[str], na_count: int, trimmed_count: int, active_count: int, rep: dict[str, Any],
    *, allow_nonfinite: bool, deps: tuple[Any, ...],
) -> tuple[Any, dict[str, Any]] | None:
    pa, pc, np, pd, tables = deps
    comb = f64_arr.combine_chunks() if isinstance(f64_arr, pa.ChunkedArray) else f64_arr
    null_np = pc.is_null(comb).to_numpy(zero_copy_only=False).astype(np.bool_, copy=False)
    vals_f64 = pc.fill_null(comb, 0.0).to_numpy(zero_copy_only=False)
    valid_mask = ~null_np
    valid_vals = vals_f64[valid_mask]
    all_finite = bool(np.all(np.isfinite(valid_vals)))
    if not all_finite and not allow_nonfinite:
        return None

    info = _base_info(na_count, active_count, trimmed_count)
    if all_finite and bool(np.all(np.trunc(valid_vals) == valid_vals)):
        if float(np.max(np.abs(valid_vals))) < _MAX_SAFE_INT_FLOAT and bool(
            pc.all(pc.match_substring_regex(cleaned_str, _INT_DOT_ZERO_RE)).as_py()
        ):
            info["type"] = "number"
            return pd.Series(pd.arrays.IntegerArray(vals_f64.astype(np.int64), null_np)), info
        return _fallback_convert(name, raw_col, False, na, rep, tables)

    suspect_parts: list[Any] = []
    # S1 (|v| >= 2^53 - 1) ∪ S4 (~isfinite)
    s1_s4 = np.flatnonzero(valid_mask & ~(np.abs(vals_f64) < _MAX_SAFE_INT_FLOAT))
    if len(s1_s4):
        suspect_parts.append(s1_s4)

    # S2: float64 == 0.0 且原串非纯零（捕获 float64_underflow）
    zero_idx = np.flatnonzero(valid_mask & (vals_f64 == 0.0))
    if len(zero_idx):
        non_zero_lit = pc.invert(pc.match_substring_regex(pc.take(cleaned_str, pa.array(zero_idx, type=pa.int64())), _ZERO_NUM_RE))
        bad_zero = zero_idx[non_zero_lit.to_numpy(zero_copy_only=False).astype(np.bool_, copy=False)]
        if len(bad_zero):
            suspect_parts.append(bad_zero)

    # S3: 有限非零且 float64 恰好为整数，但原串非纯整数/.0（捕获 4503599627370496.5 / 1.000000000000000001 等）
    nz_int_idx = np.flatnonzero(valid_mask & np.isfinite(vals_f64) & (vals_f64 != 0.0) & (np.trunc(vals_f64) == vals_f64))
    if len(nz_int_idx):
        non_int_lit = pc.invert(pc.match_substring_regex(pc.take(cleaned_str, pa.array(nz_int_idx, type=pa.int64())), _INT_DOT_ZERO_RE))
        bad_int = nz_int_idx[non_int_lit.to_numpy(zero_copy_only=False).astype(np.bool_, copy=False)]
        if len(bad_int):
            suspect_parts.append(bad_int)

    if suspect_parts:
        suspect_idx = np.unique(np.concatenate(suspect_parts)) if len(suspect_parts) > 1 else suspect_parts[0]
        precision = _check_precision_suspects(pc.take(cleaned_str, pa.array(suspect_idx, type=pa.int64())).to_pylist(), tables)
        if precision:
            info["precisionPreservedAsText"] = {"count": len(precision), "reasons": sorted(set(precision))}
            rep["warnings"].append(
                f"「{name}」有 {len(precision)} 个数值无法在当前数值类型中无损表示；为保护精度，整列按原始值保留为文本，没有自动去重或补回来源精度。"
            )
            info["type"] = "text"
            _attach_inner_ws(name, trimmed, info, rep, pc)
            return _arrow_str(masked_str, pd), info

    info["type"] = "number"
    return pd.Series(pd.arrays.FloatingArray(vals_f64, null_np)), info


def _convert_csv_column_fast(
    name: str, raw_col: Any, n_rows: int, as_text: bool, na: set[str], na_pa: Any, rep: dict[str, Any],
    *, deps: tuple[Any, ...],
) -> tuple[Any, dict[str, Any]]:
    pa, pc, np, pd, tables = deps
    if n_rows == 0:
        return _arrow_str(pa.array([], type=pa.string()), pd), {"type": "text"}

    is_empty = pc.equal(raw_col, "")
    empty_count = int(pc.sum(is_empty).as_py() or 0)
    if empty_count == n_rows:
        return _arrow_str(pa.nulls(n_rows, type=pa.string()), pd), {"type": "text"}

    trimmed = pc.utf8_trim_whitespace(raw_col)
    trimmed_count = int(pc.sum(pc.not_equal(trimmed, raw_col)).as_py() or 0)
    if trimmed_count == 0:
        trimmed = raw_col

    if na_pa is not None:
        is_na_marker = pc.and_(pc.invert(is_empty), pc.is_in(trimmed, na_pa))
        na_count = int(pc.sum(is_na_marker).as_py() or 0)
        is_null_out = pc.or_(is_empty, is_na_marker) if na_count else is_empty
    else:
        na_count, is_null_out = 0, is_empty

    null_count = empty_count + na_count
    if as_text:
        info: dict[str, Any] = {"type": "text"}
        if trimmed_count:
            info["trimmedWhitespace"] = trimmed_count
        _attach_inner_ws(name, trimmed, info, None, pc)
        out_arr = pc.if_else(is_null_out, pa.scalar(None, type=pa.string()), trimmed) if null_count else trimmed
        return _arrow_str(out_arr, pd), info

    active_count = n_rows - null_count
    if active_count == 0:
        info = _base_info(na_count, 0, trimmed_count)
        info["type"] = "text"
        _attach_inner_ws(name, trimmed, info, rep, pc)
        return _arrow_str(pa.nulls(n_rows, type=pa.string()), pd), info

    masked_str = pc.if_else(is_null_out, pa.scalar(None, type=pa.string()), trimmed) if null_count else trimmed

    # 前导零检测（含非 ASCII 数字回退单列 _convert）
    starts_zero_gt1 = pc.and_(pc.starts_with(masked_str, "0"), pc.greater(pc.binary_length(masked_str), 1))
    if bool(pc.any(starts_zero_gt1).as_py()):
        if bool(pc.any(pc.and_(starts_zero_gt1, pc.invert(pc.string_is_ascii(masked_str)))).as_py()):
            return _fallback_convert(name, raw_col, False, na, rep, tables)
        is_lead = pc.and_(starts_zero_gt1, pc.match_substring_regex(masked_str, r"^0[0-9]+$"))
        lead_count = int(pc.sum(is_lead).as_py() or 0)
    else:
        is_lead, lead_count = None, 0

    if lead_count == active_count:
        info = _base_info(na_count, 0, trimmed_count)
        info["type"] = "text"
        info["leadingZeroKept"] = lead_count
        if na_count:
            _attach_inner_ws(name, trimmed, info, rep, pc)
        return _arrow_str(masked_str, pd), info

    if lead_count == 0:
        # 通道 A：纯 Int64（SIMD 排除 Arrow 接受的 0x / 0X 十六进制串）
        try:
            i64_arr = pc.cast(masked_str, pa.int64())
        except (pa.ArrowInvalid, pa.ArrowCapacityError):
            i64_arr = None
        if i64_arr is not None and not (
            bool(pc.any(pc.match_substring(masked_str, "x")).as_py())
            or bool(pc.any(pc.match_substring(masked_str, "X")).as_py())
        ):
            info = _base_info(na_count, active_count, trimmed_count)
            info["type"] = "number"
            return _arrow_i64(i64_arr, pa, pc, np, pd), info

        # 通道 B：纯有限 Float64 + S1∪S2∪S3 精度守卫
        try:
            f64_arr = pc.cast(masked_str, pa.float64())
        except (pa.ArrowInvalid, pa.ArrowCapacityError):
            f64_arr = None
        if f64_arr is not None:
            res = _finalize_float_channel(
                name, raw_col, trimmed, masked_str, masked_str, f64_arr,
                na, na_count, trimmed_count, active_count, rep, allow_nonfinite=False, deps=deps,
            )
            if res is not None:
                return res

    # 通用分支：千分位分隔符、文本、科学计数上溢或混合列
    non_lead_str = pc.if_else(is_lead, pa.scalar(None, type=pa.string()), masked_str) if lead_count else masked_str
    has_sep = any(bool(pc.any(pc.match_substring(non_lead_str, ch)).as_py()) for ch in (",", "，", " "))
    cleaned = (
        pc.replace_substring(pc.replace_substring(pc.replace_substring(non_lead_str, ",", ""), "，", ""), " ", "")
        if has_sep else non_lead_str
    )

    is_num = pc.match_substring_regex(cleaned, _NUM_RE)
    text_num = int(pc.sum(is_num).as_py() or 0)
    unparsed_count = active_count - lead_count - text_num

    if text_num == 0:
        info = _base_info(na_count, 0, trimmed_count)
        info["type"] = "text"
        if lead_count:
            info["leadingZeroKept"] = lead_count
        _attach_inner_ws(name, trimmed, info, rep, pc)
        return _arrow_str(masked_str, pd), info

    if lead_count == 0 and unparsed_count == 0:
        try:
            f64_clean = pc.cast(cleaned, pa.float64())
        except (pa.ArrowInvalid, pa.ArrowCapacityError):
            return _fallback_convert(name, raw_col, False, na, rep, tables)
        res = _finalize_float_channel(
            name, raw_col, trimmed, masked_str, cleaned, f64_clean,
            na, na_count, trimmed_count, active_count, rep, allow_nonfinite=True, deps=deps,
        )
        return res if res is not None else _fallback_convert(name, raw_col, False, na, rep, tables)

    # 混合文本 + 数字：若全部数字项满足规范整数（<1e15），_show(float(x)) 恒等于原串本身且零精度损失
    num_only = pc.if_else(is_num, non_lead_str, pa.scalar(None, type=pa.string()))
    if bool(pc.all(pc.match_substring_regex(num_only, _CANON_INT_RE)).as_py()):
        info = _base_info(na_count, text_num, trimmed_count)
        info["type"] = "text"
        if lead_count:
            info["leadingZeroKept"] = lead_count
        if unparsed_count:
            examples = pc.unique(pc.filter(non_lead_str, pc.invert(is_num))).slice(0, 5).to_pylist()
            info["unparsed"] = {"count": unparsed_count, "examples": examples}
            rep["warnings"].append(
                f"「{name}」既有数字也有 {unparsed_count} 个无法解析的文本（如 {'、'.join(examples[:3])}），整列保留为文本，没有静默丢弃。"
            )
        _attach_inner_ws(name, trimmed, info, rep, pc)
        return _arrow_str(masked_str, pd), info

    return _fallback_convert(name, raw_col, False, na, rep, tables)


def try_read_csv_fast(
    *, path: Path, read_path: Path, fmt: str, source_sha256: str, eff: dict[str, Any],
    spec: dict[str, Any] | None, eff_encoding: str | None, na: set[str],
    versions: dict[str, str], python_version: str,
) -> tuple[Any, dict[str, Any]] | None:
    """尝试通过 pyarrow.csv + pyarrow.compute 向量化读取 CSV/TSV；遇不适用边界返回 None 回退经典路径。"""
    try:
        import numpy as np
        import pandas as pd
        import pyarrow as pa
        import pyarrow.compute as pc
        import pyarrow.csv as pacsv
    except ImportError:
        return None
    from . import tables

    # 阶段 1：前缀编码与分隔符探测 + UTF-8 BOM 守卫 + 全字符串 Arrow 读取
    try:
        with open(read_path, "rb") as fh:
            head_raw = fh.read(_HEAD_SNIFF_BYTES)
            has_more = bool(fh.read(1))
    except OSError:
        return None
    if eff_encoding == "utf-8" and head_raw.startswith(b"\xef\xbb\xbf"):
        return None

    try:
        head_text, enc = tables._sniff_delimited_prefix(head_raw, has_more, eff_encoding)
    except UnicodeError:
        return None
    if head_text.startswith("\ufeff"):
        return None

    if fmt == "tsv":
        delim = "\t"
    else:
        try:
            delim = csv.Sniffer().sniff(head_text[:20000], delimiters=",;\t|").delimiter
        except csv.Error:
            delim = ","

    try:
        reader = csv.reader(io.StringIO(head_text), delimiter=delim)
        first_rec, second_rec = next(reader, None), next(reader, None)
    except csv.Error:
        return None
    if not first_rec or (has_more and second_rec is None):
        return None

    try:
        with open(read_path, "rb") as fh:
            tbl = pacsv.read_csv(
                fh,
                read_options=pacsv.ReadOptions(use_threads=False, autogenerate_column_names=True, encoding=tables._python_codec(enc)),
                parse_options=pacsv.ParseOptions(
                    delimiter=delim, quote_char='"', double_quote=True, escape_char=False,
                    newlines_in_values=True, ignore_empty_lines=False,
                ),
                convert_options=pacsv.ConvertOptions(
                    column_types={f"f{i}": pa.string() for i in range(len(first_rec))},
                    strings_can_be_null=False, quoted_strings_can_be_null=False, null_values=[],
                ),
            )
    except (pa.ArrowInvalid, pa.ArrowCapacityError, UnicodeError, LookupError, OSError):
        return None
    if tbl.num_rows < 1:
        return None

    # 阶段 2：精确向量化 _trim、列名清洗与 sourcePositions
    ncols = tbl.num_columns
    while ncols > 0 and not bool(pc.any(pc.not_equal(tbl.column(ncols - 1), "")).as_py()):
        ncols -= 1
    if ncols == 0:
        return None

    header_cells = [(None, "empty") if v == "" else (v, "text") for v in (tbl.column(j)[0].as_py() for j in range(ncols))]
    mode = eff["namesMode"] or "row"
    names, labels = tables._names([header_cells], ncols, 1, mode, [])
    if len(set(names)) != len(names):
        return None

    text_cols = set(eff["textColumns"] or [])
    for idx_raw in (spec or {}).get("textColumnIndexes") or []:
        if not 0 <= int(idx_raw) < len(names):
            raise tables._err("DATA_COLUMN_MISSING", f"确认的按文本读取列序号 {int(idx_raw) + 1} 超出了列数 {len(names)}。", field="textColumnIndexes")
        text_cols.add(names[int(idx_raw)])
    unknown = text_cols - set(names)
    if unknown:
        raise tables._err("DATA_COLUMN_MISSING", f"按文本读取的列不存在：{'、'.join(sorted(unknown))}。现有列：{'、'.join(names[:30])}", field="textColumns")

    n_body_raw = tbl.num_rows - 1
    body_cols: list[Any] = [tbl.column(j).slice(1) for j in range(ncols)]
    del tbl

    if n_body_raw == 0:
        empty_rows, n_rows, raw_rows, source_positions = 0, 0, 1, []
    else:
        has_data = pc.not_equal(body_cols[0], "")
        if bool(pc.all(has_data).as_py()):
            empty_rows, n_rows, raw_rows, source_positions = 0, n_body_raw, 1 + n_body_raw, list(range(2, n_body_raw + 2))
        else:
            for j in range(1, ncols):
                has_data = pc.or_(has_data, pc.not_equal(body_cols[j], ""))
                if bool(pc.all(has_data).as_py()):
                    break
            nz = np.flatnonzero(has_data.combine_chunks().to_numpy(zero_copy_only=False).astype(np.bool_, copy=False))
            if len(nz) == 0:
                empty_rows, n_rows, raw_rows, source_positions = 0, 0, 1, []
                body_cols = [c.slice(0, 0) for c in body_cols]
            else:
                eff_len = int(nz[-1]) + 1
                empty_rows, n_rows, raw_rows, source_positions = eff_len - int(len(nz)), int(len(nz)), 1 + eff_len, (nz + 2).tolist()
                if empty_rows > 0:
                    idx_pa = pa.array(nz, type=pa.int64())
                    body_cols = [pc.take(c, idx_pa) for c in body_cols]
                elif eff_len < n_body_raw:
                    body_cols = [c.slice(0, eff_len) for c in body_cols]

    # 阶段 3 & 4：构建回执并逐列向量化转换（转换完立即释放原列控峰值内存）
    receipt: dict[str, Any] = {
        "source": path.name, "sha256": source_sha256, "format": fmt, "sheet": None,
        "encoding": enc, "delimiter": delim, "headerRows": 1, "nameRow": 1, "namesMode": mode, "footerRows": 0,
        "confirmedByUser": spec is not None, "rows": n_rows, "raw_rows": raw_rows, "cols": ncols, "droppedEmptyRows": empty_rows,
        "labels": labels, "columns": {}, "warnings": [], "versions": versions, "fromCache": False,
        "sourcePositions": source_positions,
        "effectiveReadSpec": {
            "schema": "killstata_effective_read_spec", "version": 1, "format": fmt, "sheet": None,
            "headerRows": 1, "nameRow": 1, "namesMode": "combine" if mode == "combine" else "row", "footerRows": 0,
            "textColumnIndexes": [j for j, n in enumerate(names) if n in text_cols], "naMarkers": sorted(na),
            "encoding": enc, "delimiter": delim, "sourcePositionBase": 1, "sourcePositionUnit": "csv_record",
            "mergedHeaderAvailable": True, "rules": dict(tables._READ_RULES),
            "versions": versions, "pythonVersion": python_version,
        },
    }

    deps = (pa, pc, np, pd, tables)
    na_pa = pa.array(sorted(na), type=pa.string()) if na else None
    data: dict[str, Any] = {}
    for j, col_name in enumerate(names):
        raw_col = body_cols[j]
        body_cols[j] = None
        data[col_name], receipt["columns"][col_name] = _convert_csv_column_fast(
            col_name, raw_col, n_rows, col_name in text_cols, na, na_pa, receipt, deps=deps,
        )
    return pd.DataFrame(data), receipt
