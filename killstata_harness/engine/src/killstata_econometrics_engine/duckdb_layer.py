"""DuckDB 大表外存与只读 SQL 查询层（受限内存、有序分片与双层只读 SQL 守卫）。"""
from __future__ import annotations

import codecs
from collections import deque
import csv
import datetime as _dt
import hashlib
import json
import math
import os
import re
import sys
import tempfile
import uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Any

from .errors import EngineError
from .research_identity import make_read_identity
from .tables import (
    EXCEL_FORMATS,
    NA_MARKERS,
    _READ_RULES,
    _apply_value_labels,
    _detect_dta_encoding,
    _extract_pyreadstat_labels,
    _normalize_pyreadstat_enc,
    _pyreadstat_codec,
    _serialize_preview_cell,
    _sha256,
    _validate_encoding,
    _versions,
    confirmed_spec,
    sniff_format,
)

DUCKDB_ROW_THRESHOLD = 50_000
DUCKDB_BYTES_THRESHOLD = 20 * 1024 * 1024
MAX_READONLY_SQL_BYTES = 16 * 1024
MAX_READONLY_SQL_LIMIT = 200
MAX_PREVIEW_LIMIT = 1000
_SAFE_INTEGER = 2**53 - 1
_SENTINEL_CODES = (-9999, -999, 9999, 99999)
_CLUSTER_NAME_RE = re.compile(
    r"(?:^|_)(?:id|code|stkcd|entity|unit|individual|firm|company|school|store|prov|province|city|county|district|region|state|industry|sector|cluster)(?:$|_)",
    re.IGNORECASE,
)
_TREATMENT_NAME_RE = re.compile(
    r"(?:^|_)(?:treat|treated|treatment|did|policy|reform|shock|exposure|intervention)(?:$|_)",
    re.IGNORECASE,
)
_VALID_BINARY_TEXT_PAIRS = (
    frozenset({"true", "false"}),
    frozenset({"t", "f"}),
    frozenset({"yes", "no"}),
    frozenset({"0", "1"}),
    frozenset({"0.0", "1.0"}),
)
_NON_DEPENDENT_NAME_RE = re.compile(
    r"^(?:id|treat|treated|treatment|post|did|first_treat|cutoff_treat)$",
    re.IGNORECASE,
)
_TIME_NAMES = {
    "year", "date", "time", "period", "accper", "report_date", "reporting_date",
    "年份", "年度", "年", "日期", "报告期", "统计截止日期",
}
_UNIT_LITERAL = re.compile(r"万元|亿元|千元|人民币|美元|百分比|[%％]|(?:^|[_（(])元(?:$|[_)）])")

_FORBIDDEN_SQL_TOKENS = frozenset({
    "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE",
    "COPY", "ATTACH", "DETACH", "PRAGMA", "RESET",
    "CALL", "LOAD", "INSTALL", "VACUUM", "ANALYZE", "EXECUTE", "PREPARE",
    "DEALLOCATE", "TRANSACTION", "BEGIN", "COMMIT", "ROLLBACK", "UPSERT",
    "READ_CSV", "READ_CSV_AUTO", "READ_PARQUET", "PARQUET_SCAN",
    "PARQUET_METADATA", "PARQUET_SCHEMA", "READ_JSON", "READ_JSON_AUTO",
    "READ_JSON_OBJECTS", "READ_NDJSON", "READ_TEXT", "READ_BLOB", "GLOB", "HTTPFS",
    "SQLITE_SCAN", "SQLITE_ATTACH", "POSTGRES_SCAN", "POSTGRES_ATTACH",
    "MYSQL_SCAN", "DUCKDB_SECRETS", "DUCKDB_SETTINGS", "DUCKDB_EXTENSIONS",
    "CURRENT_SETTING", "GETENV", "WHICH_SECRET", "SHELL",
    "INFORMATION_SCHEMA", "PG_CATALOG",
})
_FORBIDDEN_SQL_FUNC_RE = re.compile(
    r"^(?:pragma_|duckdb_|read_|parquet_|sniff_|iceberg_|delta_|sqlite_|postgres_|mysql_|http_|glob$|getenv$|current_setting$|which_secret$|test_|secret_)",
    re.I,
)
_FORBIDDEN_SQL_FUNCTIONS = frozenset({
    "current_setting", "getenv", "glob", "which_secret", "query", "query_table",
    "sql_auto_complete", "version", "current_database", "current_catalog",
    "current_schema", "current_schemas", "session_user", "current_user",
})


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _sql_str(value: str) -> str:
    if "\0" in value:
        raise EngineError("INVALID_ARGUMENT", "SQL 字符串参数包含非法空字节。")
    return "'" + value.replace("'", "''") + "'"


def _safe_cache_dir(*parts: str) -> Path | None:
    base = Path.cwd() / ".ks-cache"
    try:
        if base.is_symlink() or (base.exists() and not base.is_dir()):
            return None
        target = base.joinpath(*parts)
        cur = base
        for part in parts:
            cur = cur / part
            if cur.is_symlink() or (cur.exists() and not cur.is_dir()):
                return None
        target.mkdir(parents=True, exist_ok=True)
        return target
    except OSError:
        return None


@contextmanager
def _open_duckdb(*, threads: int = 1):
    import duckdb

    with tempfile.TemporaryDirectory(prefix="ks_duckdb_tmp_") as run_tmp:
        con = duckdb.connect(":memory:")
        try:
            con.execute("SET memory_limit = '512MB'")
            con.execute(f"SET threads = {int(threads)}")
            con.execute("SET preserve_insertion_order = true")
            con.execute("SET temp_directory = ?", [run_tmp])
            yield con
        finally:
            try:
                con.close()
            except Exception:
                pass


def _detect_csv_encoding(path: Path) -> str:
    with open(path, "rb") as fh:
        bom = fh.read(2)
    if bom in (b"\xff\xfe", b"\xfe\xff"):
        try:
            with open(path, "rb") as fh:
                for _ in codecs.iterdecode(iter(lambda: fh.read(65536), b""), "utf-16", errors="strict"):
                    pass
            return "utf-16"
        except UnicodeDecodeError:
            pass
    for enc in ("utf-8-sig", "gb18030", "big5", "latin-1"):
        try:
            with open(path, "rb") as fh:
                for _ in codecs.iterdecode(iter(lambda: fh.read(65536), b""), enc, errors="strict"):
                    pass
            return enc
        except UnicodeDecodeError:
            continue
    return "latin-1"


def _sniff_csv_delimiter(path: Path, encoding: str) -> str:
    from .tables import _python_codec

    try:
        with open(path, "r", encoding=_python_codec(encoding), errors="replace") as fh:
            sample = fh.read(16384)
        lines = [ln for ln in sample.splitlines() if ln.strip()][:20]
        if lines:
            dialect = csv.Sniffer().sniff("\n".join(lines), delimiters=",;\t|")
            if dialect.delimiter in (",", ";", "\t", "|"):
                return dialect.delimiter
    except Exception:
        pass
    return ","


def inspect_metadata(path: str | os.PathLike[str], fmt: str | None = None) -> dict[str, Any]:
    """O(1) 元数据探测（行数与文件字节数），不物化整表 DataFrame。"""
    p = Path(path)
    size = p.stat().st_size
    detected = fmt or sniff_format(p)
    num_rows: int | None = None
    num_cols: int | None = None
    try:
        if detected == "parquet":
            import pyarrow.parquet as pq
            pf = pq.ParquetFile(p)
            num_rows = int(pf.metadata.num_rows)
            num_cols = int(pf.metadata.num_columns)
        elif detected == "dta":
            import pyreadstat
            _, meta = pyreadstat.read_dta(str(p), metadataonly=True)
            if getattr(meta, "number_rows", None) is not None:
                num_rows = int(meta.number_rows)
            if getattr(meta, "number_columns", None) is not None:
                num_cols = int(meta.number_columns)
        elif detected == "sav":
            import pyreadstat
            _, meta = pyreadstat.read_sav(str(p), metadataonly=True)
            if getattr(meta, "number_rows", None) is not None:
                num_rows = int(meta.number_rows)
            if getattr(meta, "number_columns", None) is not None:
                num_cols = int(meta.number_columns)
        elif detected in {"csv", "tsv"} and size >= 2 * 1024 * 1024:
            lines = 0
            with open(p, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    lines += chunk.count(b"\n")
            num_rows = max(0, lines - 1)
    except Exception:
        num_rows = None
    return {"format": detected, "sizeBytes": size, "numRows": num_rows, "numCols": num_cols}


def should_use_duckdb(path: str | os.PathLike[str], fmt: str | None = None) -> bool:
    meta = inspect_metadata(path, fmt)
    if meta["format"] not in {"parquet", "dta", "sav", "csv", "tsv"}:
        return False
    if meta["sizeBytes"] >= DUCKDB_BYTES_THRESHOLD:
        return True
    return meta["numRows"] is not None and meta["numRows"] >= DUCKDB_ROW_THRESHOLD


def _resolve_csv_read_opts(spec: dict[str, Any] | None, read_options: dict[str, Any] | None) -> tuple[int, int, str | None, int, list[str], list[int], list[str]]:
    opts = read_options or {}
    sp = spec or {}
    raw_hr = opts.get("header_rows") if opts.get("header_rows") is not None else sp.get("headerRows")
    raw_fr = opts.get("footer_rows") if opts.get("footer_rows") is not None else sp.get("footerRows")
    raw_nr = opts.get("name_row") if opts.get("name_row") is not None else sp.get("nameRow")
    raw_mode = opts.get("names_mode") if opts.get("names_mode") is not None else sp.get("namesMode")
    hr = 1 if raw_hr is None else int(raw_hr)
    fr = 0 if raw_fr is None else int(raw_fr)
    nr = (1 if raw_nr is None else int(raw_nr)) if hr else 0
    mode = ("combine" if raw_mode == "combine" else "row") if hr else None
    if not 0 <= hr <= 20 or not 0 <= fr <= 200 or (hr and not 1 <= nr <= hr):
        raise EngineError("INVALID_ARGUMENT", f"读取参数越界：headerRows={hr}，nameRow={nr}，footerRows={fr}。")
    raw_tc = opts.get("text_columns") if opts.get("text_columns") is not None else sp.get("textColumns")
    text_cols = sorted({str(c) for c in (raw_tc or []) if isinstance(c, str) and c})
    text_idxs = sorted({int(i) for i in (sp.get("textColumnIndexes") or [])})
    raw_na = opts.get("na_markers") if opts.get("na_markers") is not None else sp.get("naMarkers")
    na_list = sorted({str(m) for m in (NA_MARKERS if raw_na is None else raw_na)})
    return hr, nr, mode, fr, text_cols, text_idxs, na_list


def _dedup_col_names(raw_names: list[str]) -> list[str]:
    seen: dict[str, int] = {}
    out: list[str] = []
    for n in raw_names:
        if n in seen:
            seen[n] += 1
            out.append(f"{n}_{seen[n]}")
        else:
            seen[n] = 1
            out.append(n)
    return out


def _prepare_csv_for_duckdb(
    read_path: Path, stage_dir: Path, cache_key: str, *, enc_used: str, delim: str, hr: int, nr: int, mode: str | None, fr: int,
) -> tuple[Path, Path | None, list[str]]:
    from .tables import _python_codec

    if enc_used in {"utf-8", "utf-8-sig"} and hr == 1 and fr == 0:
        with open(read_path, "r", encoding="utf-8-sig", newline="") as fin:
            first_row = next(csv.reader(fin, delimiter=delim), [])
        return read_path, None, [c.strip() for c in first_row]

    staged = stage_dir / f".{cache_key}.{uuid.uuid4().hex}.utf8.csv"
    with open(read_path, "r", encoding=_python_codec(enc_used), newline="") as fin:
        reader = csv.reader(fin, delimiter=delim)
        header_rows: list[list[str]] = []
        for _ in range(hr):
            row = next(reader, None)
            if row is None:
                break
            header_rows.append(row)
        first_body = next(reader, None) if hr == 0 else None
        ncols = max([len(r) for r in header_rows] + ([len(first_body)] if first_body is not None else []) + [0])
        raw_names: list[str] = []
        for j in range(ncols):
            if not header_rows:
                name = f"col_{j + 1}"
            elif mode == "combine":
                parts: list[str] = []
                for r in header_rows:
                    cell = re.sub(r"\s+", " ", (r[j] if j < len(r) else "").replace("　", " ")).strip()
                    if cell and (not parts or parts[-1] != cell):
                        parts.append(cell)
                name = "_".join(parts) or f"col_{j + 1}"
            else:
                cell = header_rows[nr - 1][j] if nr - 1 < len(header_rows) and j < len(header_rows[nr - 1]) else ""
                name = re.sub(r"\s+", " ", cell.replace("　", " ")).strip() or f"col_{j + 1}"
            raw_names.append(name)
        names = _dedup_col_names(raw_names)
        with open(staged, "w", encoding="utf-8", newline="") as fout:
            writer = csv.writer(fout, delimiter=delim, lineterminator="\n")
            if names:
                writer.writerow(names)
            tail: deque[list[str]] = deque(maxlen=fr) if fr > 0 else deque()

            def _emit(rec: list[str]) -> None:
                if fr > 0:
                    if len(tail) == fr:
                        writer.writerow(tail.popleft())
                    tail.append(rec)
                else:
                    writer.writerow(rec)

            if first_body is not None:
                _emit(first_body)
            for rec in reader:
                _emit(rec)
    return staged, staged, names


@contextmanager
def _stage_to_parquet(
    read_path: Path,
    *,
    fmt: str,
    source_sha256: str,
    encoding: str | None,
    use_value_labels: bool = False,
    spec: dict[str, Any] | None = None,
    read_options: dict[str, Any] | None = None,
    cache: bool = True,
):
    """确保待分析数据源具备本地 Parquet 视图（.parquet 原文件直读，大 .dta/.sav/.csv 流式转存缓存或临时目录）。"""
    if fmt == "parquet":
        yield read_path, "utf-8", {}, {}, {}, False, None
        return

    actual_enc = encoding
    var_labels: dict[str, str] = {}
    val_labels: dict[str, dict[str, str]] = {}
    raw_val_map: dict[str, dict[Any, str]] = {}
    delim: str | None = None

    if fmt in {"dta", "sav"}:
        import pyreadstat
        if fmt == "dta":
            if actual_enc is None:
                actual_enc = _detect_dta_encoding(read_path)
            else:
                actual_enc = _validate_encoding(actual_enc)
            reader_fn = pyreadstat.read_dta
            _, meta = pyreadstat.read_dta(str(read_path), metadataonly=True, encoding=_pyreadstat_codec(actual_enc))
        else:
            reader_fn = pyreadstat.read_sav
            if actual_enc is not None:
                actual_enc = _validate_encoding(actual_enc)
                _, meta = pyreadstat.read_sav(str(read_path), metadataonly=True, encoding=_pyreadstat_codec(actual_enc))
            else:
                _, meta = pyreadstat.read_sav(str(read_path), metadataonly=True)
                actual_enc = _normalize_pyreadstat_enc(getattr(meta, "file_encoding", None))
        # Extract labels from a 1-row metadata/label pass
        _, meta_full = reader_fn(str(read_path), row_limit=1, encoding=_pyreadstat_codec(actual_enc), apply_value_formats=False, formats_as_category=False)
        cols_stub = getattr(meta_full, "column_names", []) or []

        class _ColsStub:
            columns = cols_stub

        var_labels, val_labels, raw_val_map = _extract_pyreadstat_labels(_ColsStub(), meta_full)
        csv_opts = None
    else:
        actual_enc = _validate_encoding(actual_enc) if actual_enc is not None else _detect_csv_encoding(read_path)
        delim = "\t" if fmt == "tsv" else _sniff_csv_delimiter(read_path, actual_enc)
        csv_opts = _resolve_csv_read_opts(spec, read_options)

    cache_dir = _safe_cache_dir("duckdb") if cache else None
    ephemeral_ctx = tempfile.TemporaryDirectory(prefix="ks_duckdb_stage_") if cache_dir is None else nullcontext(None)
    with ephemeral_ctx as tmp_stage_dir:
        stage_dir = Path(tmp_stage_dir) if tmp_stage_dir is not None else cache_dir
        assert stage_dir is not None
        key_payload: dict[str, Any] = {"v": 4, "sha": source_sha256, "fmt": fmt, "enc": actual_enc}
        if fmt in {"dta", "sav"}:
            key_payload["useLabels"] = bool(use_value_labels)
        elif csv_opts is not None:
            hr, nr, mode, fr, text_cols, text_idxs, na_list = csv_opts
            key_payload.update({"delim": delim, "hr": hr, "nr": nr if hr else None, "mode": mode, "fr": fr, "textCols": text_cols, "textIdx": text_idxs, "na": na_list})
        key_src = json.dumps(key_payload, sort_keys=True)
        cache_key = hashlib.sha256(key_src.encode("utf-8")).hexdigest()[:24]
        pq_path = stage_dir / f"{cache_key}.parquet"
        if cache_dir is not None and pq_path.exists() and not pq_path.is_symlink():
            yield pq_path, actual_enc, var_labels, val_labels, raw_val_map, True, delim
            return

        tmp_pq = stage_dir / f".{cache_key}.{uuid.uuid4().hex}.tmp.parquet"
        try:
            if fmt in {"dta", "sav"}:
                import pyarrow as pa
                import pyarrow.parquet as pq
                import pyreadstat

                reader_fn = pyreadstat.read_dta if fmt == "dta" else pyreadstat.read_sav
                writer = None
                try:
                    for df_chunk, _ in pyreadstat.read_file_in_chunks(
                        reader_fn, str(read_path), chunksize=50_000,
                        encoding=_pyreadstat_codec(actual_enc or "utf-8"),
                        apply_value_formats=False, formats_as_category=False,
                    ):
                        if use_value_labels and raw_val_map:
                            df_chunk = _apply_value_labels(df_chunk, raw_val_map)
                        table = pa.Table.from_pandas(df_chunk, preserve_index=False)
                        if writer is None:
                            writer = pq.ParquetWriter(tmp_pq, table.schema)
                        elif table.schema != writer.schema:
                            table = table.cast(writer.schema)
                        writer.write_table(table)
                finally:
                    if writer is not None:
                        writer.close()
                if writer is None:
                    df_empty, _ = reader_fn(str(read_path), encoding=_pyreadstat_codec(actual_enc or "utf-8"), apply_value_formats=False, formats_as_category=False)
                    if use_value_labels and raw_val_map:
                        df_empty = _apply_value_labels(df_empty, raw_val_map)
                    pq.write_table(pa.Table.from_pandas(df_empty, preserve_index=False), tmp_pq)
            else:
                import duckdb

                enc_used = actual_enc or "utf-8-sig"
                assert delim is not None and csv_opts is not None
                hr, nr, mode, fr, text_cols, text_idxs, na_list = csv_opts
                with _open_duckdb(threads=1) as con:
                    src_for_duckdb, staged_tmp, col_names = _prepare_csv_for_duckdb(
                        read_path, stage_dir, cache_key, enc_used=enc_used, delim=delim, hr=hr, nr=nr, mode=mode, fr=fr,
                    )
                    try:
                        eff_text_cols = set(text_cols)
                        for c_idx in text_idxs:
                            if not 0 <= c_idx < len(col_names):
                                raise EngineError("DATA_COLUMN_MISSING", f"确认的按文本读取列序号 {c_idx + 1} 超出了列数 {len(col_names)}。", field="textColumnIndexes")
                            eff_text_cols.add(col_names[c_idx])
                        unknown_tc = eff_text_cols - set(col_names)
                        if unknown_tc and col_names:
                            raise EngineError("DATA_COLUMN_MISSING", f"按文本读取的列不存在：{'、'.join(sorted(unknown_tc))}", field="textColumns")
                        nullstr_opt = f"nullstr=[{', '.join(_sql_str(m) for m in na_list)}]" if na_list else "nullstr=''"
                        types_opt = (
                            ", types={" + ", ".join(f"{_sql_str(c)}: 'VARCHAR'" for c in sorted(eff_text_cols)) + "}"
                            if eff_text_cols else ""
                        )
                        con.execute(
                            f"COPY (SELECT * FROM read_csv({_sql_str(str(src_for_duckdb))}, delim={_sql_str(delim)}, header=true, all_varchar=false, auto_detect=true, sample_size=-1, {nullstr_opt}{types_opt})) TO {_sql_str(str(tmp_pq))} (FORMAT PARQUET)"
                        )
                    except duckdb.Error as err:
                        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"DuckDB 读取或转存 CSV/TSV 失败：{err}") from err
                    finally:
                        if staged_tmp is not None and staged_tmp.exists():
                            staged_tmp.unlink(missing_ok=True)
                actual_enc = enc_used

            if not pq_path.exists():
                os.replace(tmp_pq, pq_path)
        finally:
            if tmp_pq.exists():
                tmp_pq.unlink(missing_ok=True)
        yield pq_path, actual_enc, var_labels, val_labels, raw_val_map, cache_dir is not None, delim


def preview_table_duckdb(
    read_path: Path,
    *,
    display_name: str,
    source_sha256: str,
    fmt: str,
    encoding: str | None = None,
    use_value_labels: bool = False,
    spec: dict[str, Any] | None = None,
    read_options: dict[str, Any] | None = None,
    offset: int = 0,
    limit: int = 50,
    col_offset: int = 0,
    col_limit: int | None = None,
) -> dict[str, Any]:
    if offset < 0 or limit < 1:
        raise EngineError("INVALID_ARGUMENT", "分页参数 offset/limit 无效。")
    if type(col_offset) is not int or col_offset < 0:
        raise EngineError("INVALID_ARGUMENT", "col_offset 必须是 >= 0 的整数。", field="col_offset")
    if col_limit is not None and (type(col_limit) is not int or col_limit < 1):
        raise EngineError("INVALID_ARGUMENT", "col_limit 必须是 >= 1 的整数。", field="col_limit")
    clamped_limit = min(limit, MAX_PREVIEW_LIMIT)
    with _stage_to_parquet(
        read_path, fmt=fmt, source_sha256=source_sha256, encoding=encoding,
        use_value_labels=use_value_labels, spec=spec, read_options=read_options,
    ) as (pq_path, actual_enc, var_labels, val_labels, _, _, _):
        try:
            with _open_duckdb(threads=1) as con:
                pq_lit = _sql_str(str(pq_path))
                total_rows = int(con.execute(f"SELECT COUNT(*) FROM read_parquet({pq_lit})").fetchone()[0])
                schema_rel = con.execute(f"SELECT * FROM read_parquet({pq_lit}) LIMIT 0")
                all_cols = [str(d[0]) for d in schema_rel.description]
                total_cols = len(all_cols)
                cols = all_cols[col_offset:] if col_limit is None else all_cols[col_offset: col_offset + col_limit]
                eff_col_limit = total_cols if col_limit is None else col_limit
                if cols:
                    select_expr = ", ".join(_quote_ident(c) for c in cols)
                    raw_rows = con.execute(f"SELECT {select_expr} FROM read_parquet({pq_lit}) LIMIT ? OFFSET ?", [clamped_limit, offset]).fetchall()
                else:
                    raw_rows = [() for _ in range(max(0, min(clamped_limit, total_rows - offset)))]
        except Exception as err:
            raise EngineError("DATA_FORMAT_UNSUPPORTED", f"无法通过 DuckDB 预览 {display_name}：{err}") from err

    rows_out = [{cols[j]: _serialize_preview_cell(row[j]) for j in range(len(cols))} for row in raw_rows]
    return {
        "schema": "killstata_input_preview", "version": 1, "path": display_name, "format": fmt,
        "encoding": actual_enc, "labels": "labels" if use_value_labels else "raw",
        "hasValueLabels": bool(val_labels), "duckdbBacked": True, "totalRows": total_rows,
        "offset": offset, "limit": clamped_limit, "colOffset": col_offset, "colLimit": eff_col_limit,
        "totalCols": total_cols, "columns": cols,
        **({"variableLabels": var_labels} if var_labels else {}), "rows": rows_out,
    }


def _duck_type_to_logical(dtype_str: str) -> tuple[str, str]:
    up = dtype_str.upper()
    if "BOOL" in up:
        return "bool", "boolean"
    if any(tok in up for tok in ("INT", "FLOAT", "DOUBLE", "DECIMAL", "NUMERIC", "REAL", "HUGEINT")):
        is_int = "INT" in up and "INTERVAL" not in up
        return "numeric", ("Int64" if is_int else "Float64")
    if any(tok in up for tok in ("DATE", "TIMESTAMP", "TIME")):
        return "date", "datetime64[ns]"
    if any(tok in up for tok in ("VARCHAR", "TEXT", "CHAR", "STRING", "UUID")):
        return "text", "string"
    return "other", dtype_str


def _exact_number(val: Any) -> int | float | str:
    if isinstance(val, bool):
        return int(val)
    if isinstance(val, int):
        if abs(val) > _SAFE_INTEGER and -(2**63) <= val < 2**63:
            return str(val)
        return val
    fval = float(val)
    if fval == 0.0:
        return 0.0
    return fval


def _clip_utf16(text: str, max_units: int = 160) -> tuple[str, bool]:
    units = 0
    for idx, ch in enumerate(text):
        step = 2 if ord(ch) > 0xFFFF else 1
        if units + step > max_units:
            return text[:idx], True
        units += step
    return text, False


def _duck_profile_value(val: Any, logical: str) -> dict[str, Any]:
    from decimal import Decimal
    if val is None:
        return {"type": "missing", "value": None, "truncated": False}
    if isinstance(val, bool):
        return {"type": "bool", "value": bool(val), "truncated": False}
    if isinstance(val, (int, float, Decimal)):
        fval = float(val)
        if not math.isfinite(fval):
            label = "NaN" if math.isnan(fval) else ("+Infinity" if fval > 0 else "-Infinity")
            return {"type": "nonfinite", "value": label, "truncated": False}
        ex = _exact_number(val)
        return {"type": "integer" if isinstance(ex, str) else "number", "value": ex, "truncated": False}
    if isinstance(val, (_dt.date, _dt.datetime, _dt.time)):
        clipped, trunc = _clip_utf16(val.isoformat(), 160)
        return {"type": "date", "value": clipped, "truncated": trunc}
    clipped, trunc = _clip_utf16(str(val), 160)
    return {"type": "date" if logical == "date" else "text", "value": clipped, "truncated": trunc}


def profile_table_duckdb(
    source: str | os.PathLike[str],
    read_path: Path,
    *,
    source_sha256: str,
    fmt: str,
    spec: dict[str, Any] | None,
    encoding: str | None = None,
    use_value_labels: bool = False,
    read_options: dict[str, Any] | None = None,
    max_rows: int = 20000,
    key_candidates: list[list[str]] | None = None,
    time_columns: list[str] | None = None,
    cache: bool = True,
) -> dict[str, Any]:
    from .data_profile import PROFILER_VERSION, _calculator_versions, _canonical, _is_entity, _policy

    with (
        _stage_to_parquet(
            read_path, fmt=fmt, source_sha256=source_sha256, encoding=encoding,
            use_value_labels=use_value_labels, spec=spec, read_options=read_options, cache=cache,
        ) as (pq_path, actual_enc, var_labels, val_labels, _, _, delim),
        _open_duckdb(threads=1) as con,
    ):
        con.execute(f"CREATE TEMP VIEW tbl AS SELECT * FROM read_parquet({_sql_str(str(pq_path))})")
        desc = con.execute("DESCRIBE tbl").fetchall()
        col_defs = [(str(r[0]), str(r[1])) for r in desc]
        col_names = [c for c, _ in col_defs]
        total_rows = int(con.execute("SELECT COUNT(*) FROM tbl").fetchone()[0])

        effective_max_rows = max(int(max_rows), total_rows)
        entities = [c for c in col_names if _is_entity(c)][:8]
        times = list(time_columns) if time_columns is not None else [c for c in col_names if c.lower() in _TIME_NAMES][:4]
        groups = list(key_candidates) if key_candidates is not None else [[c] for c in entities] + [[c, t] for c in entities for t in times if c != t]
        groups = groups[:12]
        unknown = [c for c in [*(c for g in groups for c in g), *times] if c not in col_names]
        if unknown:
            raise EngineError("DATA_COLUMN_MISSING", "画像请求的列不存在。", field="columns", details={"columns": list(dict.fromkeys(unknown))})
        keys_spec = [{"columns": g, "origin": "explicit" if key_candidates is not None else "name_candidate"} for g in groups]

        columns_out: list[dict[str, Any]] = []
        suspicions: list[dict[str, Any]] = []
        key_col_names = {c for g in groups for c in g}

        for idx, (col_name, duck_dtype) in enumerate(col_defs):
            qcol = _quote_ident(col_name)
            logical, pandas_dtype = _duck_type_to_logical(duck_dtype)
            is_float_col = logical == "numeric" and ("FLOAT" in duck_dtype.upper() or "DOUBLE" in duck_dtype.upper() or "DECIMAL" in duck_dtype.upper())
            if logical == "numeric":
                finite_cond = f"({qcol} IS NOT NULL AND isfinite(CAST({qcol} AS DOUBLE)))" if is_float_col else f"({qcol} IS NOT NULL)"
                nonfinite_expr = f"SUM(CASE WHEN {qcol} IS NOT NULL AND NOT isfinite(CAST({qcol} AS DOUBLE)) THEN 1 ELSE 0 END)" if is_float_col else "0"
                row = con.execute(
                    f"""
                    SELECT
                      COUNT(*) - COUNT({qcol}),
                      {nonfinite_expr},
                      COUNT(DISTINCT {qcol}),
                      MIN(CASE WHEN {finite_cond} THEN {qcol} END),
                      MAX(CASE WHEN {finite_cond} THEN {qcol} END),
                      AVG(CASE WHEN {finite_cond} THEN CAST({qcol} AS DOUBLE) END),
                      STDDEV_SAMP(CASE WHEN {finite_cond} THEN CAST({qcol} AS DOUBLE) END),
                      QUANTILE_CONT(CASE WHEN {finite_cond} THEN CAST({qcol} AS DOUBLE) END, [0.25, 0.5, 0.75]),
                      SUM(CASE WHEN {finite_cond} THEN 1 ELSE 0 END)
                    FROM tbl
                    """
                ).fetchone()
                missing_cnt = int(row[0] or 0)
                nonfinite_cnt = int(row[1] or 0)
                uniq_cnt = int(row[2] or 0)
                min_raw, max_raw, mean_raw, std_raw, qs_raw, finite_cnt = row[3], row[4], row[5], row[6], row[7], int(row[8] or 0)
                summary = None
                if finite_cnt > 0 and min_raw is not None and max_raw is not None:
                    ex_min = _exact_number(min_raw)
                    ex_max = _exact_number(max_raw)
                    f_min = float(ex_min)
                    f_max = float(ex_max)
                    q25 = float(qs_raw[0]) if qs_raw and qs_raw[0] is not None else f_min
                    med = float(qs_raw[1]) if qs_raw and qs_raw[1] is not None else q25
                    q75 = float(qs_raw[2]) if qs_raw and qs_raw[2] is not None else med
                    q25 = max(f_min, min(f_max, q25))
                    med = max(q25, min(f_max, med))
                    q75 = max(med, min(f_max, q75))
                    mean_v = float(mean_raw) if mean_raw is not None and math.isfinite(float(mean_raw)) else None
                    std_v = float(std_raw) if finite_cnt >= 2 and std_raw is not None and math.isfinite(float(std_raw)) else None
                    if std_v is not None and std_v < 0:
                        std_v = 0.0
                    summary = {
                        "n": finite_cnt,
                        "arithmetic": "float64",
                        "min": ex_min,
                        "q25": q25 if math.isfinite(q25) else None,
                        "median": med if math.isfinite(med) else None,
                        "q75": q75 if math.isfinite(q75) else None,
                        "max": ex_max,
                        "mean": mean_v,
                        "std": std_v,
                    }
                leading_zero_cnt = 0
                norm_expr = f"CASE WHEN isfinite(CAST({qcol} AS DOUBLE)) AND {qcol} = 0 THEN 0.0 ELSE CAST({qcol} AS DOUBLE) END" if is_float_col else qcol
            else:
                lz_expr = f"SUM(CASE WHEN regexp_matches(CAST({qcol} AS VARCHAR), '^0[0-9]+$') THEN 1 ELSE 0 END)" if logical == "text" else "0"
                row = con.execute(
                    f"SELECT COUNT(*) - COUNT({qcol}), COUNT(DISTINCT {qcol}), {lz_expr} FROM tbl"
                ).fetchone()
                missing_cnt = int(row[0] or 0)
                nonfinite_cnt = 0
                uniq_cnt = int(row[1] or 0)
                leading_zero_cnt = int(row[2] or 0)
                summary = None
                norm_expr = qcol

            top_rows = con.execute(
                f"SELECT {norm_expr} AS _ks_v, COUNT(*) AS _ks_cnt FROM tbl WHERE {qcol} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 5"
            ).fetchall()
            top_values = []
            for raw_v, cnt in top_rows:
                pv = _duck_profile_value(raw_v, logical)
                pv["count"] = int(cnt)
                top_values.append(pv)
            top_values.sort(key=lambda item: (-item["count"], item["type"].encode("utf-8"), str(item["value"]).encode("utf-8")))

            present = total_rows - missing_cnt
            # If negative zero merging reduced distinct count across floats, align uniqueNonMissing with GROUP BY
            if is_float_col and present > 0:
                uniq_cnt = int(con.execute(f"SELECT COUNT(*) FROM (SELECT {norm_expr} AS _ks_v FROM tbl WHERE {qcol} IS NOT NULL GROUP BY 1)").fetchone()[0])

            lbl_list = [var_labels[col_name]] if col_name in var_labels else None
            col_entry = {
                "index": idx,
                "name": col_name,
                "pandasDtype": pandas_dtype,
                "logicalType": logical,
                "observed": total_rows,
                "missing": missing_cnt,
                "nonFinite": nonfinite_cnt,
                "uniqueNonMissing": uniq_cnt,
                "constant": (uniq_cnt == 1) if present > 0 else None,
                "leadingZeroRetainedCount": leading_zero_cnt,
                "readDiagnostics": {
                    "scope": "full_read",
                    "naMarkers": None,
                    "textNumbers": None,
                    "trimmedWhitespace": None,
                    "numericCellsAsText": None,
                    "unparsed": None,
                    "precisionPreservedAsText": None,
                    "labels": lbl_list,
                },
                "numeric": summary,
                "topValues": top_values,
            }
            columns_out.append(col_entry)

            # Suspicions
            top_count = top_values[0]["count"] if top_values else 0
            const_kind = None
            if total_rows >= 2 and present == 0:
                const_kind = "all_missing"
            elif total_rows >= 2 and col_entry["constant"] is True:
                const_kind = "constant"
            elif present >= 20 and uniq_cnt >= 2 and (top_count / present) >= 0.99:
                const_kind = "near_constant"
            if const_kind is not None:
                suspicions.append({
                    "code": "constant_or_near_constant",
                    "column": col_name,
                    "evidence": "columns.constant+topValues",
                    "observed": {
                        "kind": const_kind,
                        "observed": total_rows,
                        "present": present,
                        "uniqueNonMissing": uniq_cnt,
                        "topShare": round(top_count / present, 6) if present else None,
                    },
                    "ruleVersion": "constant-column-v1",
                })

            if summary is not None and summary["n"] >= 20:
                sent_row = con.execute(
                    f"""
                    SELECT
                      SUM(CASE WHEN {qcol} = -9999 THEN 1 ELSE 0 END),
                      SUM(CASE WHEN {qcol} = -999 THEN 1 ELSE 0 END),
                      SUM(CASE WHEN {qcol} = 9999 THEN 1 ELSE 0 END),
                      SUM(CASE WHEN {qcol} = 99999 THEN 1 ELSE 0 END)
                    FROM tbl WHERE {qcol} IS NOT NULL
                    """
                ).fetchone()
                sentinels = {
                    str(code): int(sent_row[i] or 0)
                    for i, code in enumerate(_SENTINEL_CODES)
                    if int(sent_row[i] or 0) > 0
                }
                if sentinels:
                    suspicions.append({
                        "code": "numeric_sentinel_codes",
                        "column": col_name,
                        "evidence": "columns.numeric+sample_values",
                        "observed": {
                            "sentinels": sentinels,
                            "totalSentinelRows": sum(sentinels.values()),
                            "observedRows": total_rows,
                        },
                        "ruleVersion": "numeric-sentinel-v1",
                    })
                q25, q75 = summary["q25"], summary["q75"]
                iqr = (q75 - q25) if (q25 is not None and q75 is not None) else 0.0
                if uniq_cnt > 2 and iqr > 0 and math.isfinite(iqr):
                    lf, uf = q25 - 3.0 * iqr, q75 + 3.0 * iqr
                    out_row = con.execute(
                        f"""
                        SELECT
                          SUM(CASE WHEN CAST({qcol} AS DOUBLE) < ? THEN 1 ELSE 0 END),
                          SUM(CASE WHEN CAST({qcol} AS DOUBLE) > ? THEN 1 ELSE 0 END)
                        FROM tbl WHERE {qcol} IS NOT NULL AND isfinite(CAST({qcol} AS DOUBLE))
                        """,
                        [lf, uf],
                    ).fetchone()
                    lo_out, hi_out = int(out_row[0] or 0), int(out_row[1] or 0)
                    if lo_out + hi_out > 0:
                        suspicions.append({
                            "code": "extreme_outliers",
                            "column": col_name,
                            "evidence": "columns.numeric+sample_values",
                            "observed": {
                                "n": int(summary["n"]),
                                "iqr": float(iqr),
                                "outlierCount": lo_out + hi_out,
                                "lowerOutliers": lo_out,
                                "upperOutliers": hi_out,
                                "lowerFence": float(lf),
                                "upperFence": float(uf),
                                "skewness": None,
                            },
                            "ruleVersion": "iqr-skew-v1",
                        })

            if (col_name in key_col_names or _is_entity(col_name)) and logical == "text" and total_rows > 0:
                ws_row = con.execute(
                    f"SELECT SUM(CASE WHEN {qcol} != trim({qcol}) THEN 1 ELSE 0 END) FROM tbl WHERE {qcol} IS NOT NULL"
                ).fetchone()
                trimmed_ws = int(ws_row[0] or 0)
                if trimmed_ws > 0:
                    suspicions.append({
                        "code": "entity_id_drift",
                        "column": col_name,
                        "evidence": "columns.text+readDiagnostics+sample_values",
                        "observed": {
                            "trimmedWhitespaceCount": trimmed_ws,
                            "innerWhitespaceCount": 0,
                            "collisionGroupCount": 0,
                            "examples": [],
                        },
                        "ruleVersion": "entity-id-drift-v1",
                    })

        # Key candidates
        key_candidates_out: list[dict[str, Any]] = []
        col_logical_map = {c["name"]: c["logicalType"] for c in columns_out}
        for kc in keys_spec:
            kcols = kc["columns"]
            qcols = [_quote_ident(c) for c in kcols]
            col_list = ", ".join(qcols)
            null_cond = " OR ".join(f"{qc} IS NULL" for qc in qcols)
            not_null_cond = " AND ".join(f"{qc} IS NOT NULL" for qc in qcols)
            stat_row = con.execute(
                f"SELECT COUNT(*) FILTER (WHERE {null_cond}), COUNT(*) FILTER (WHERE {not_null_cond}) FROM tbl"
            ).fetchone()
            null_rows = int(stat_row[0] or 0)
            non_null_rows = int(stat_row[1] or 0)
            dup_row = con.execute(
                f"""
                SELECT COUNT(*), COALESCE(SUM(CASE WHEN cnt > 1 THEN cnt ELSE 0 END), 0),
                       COALESCE(SUM(CASE WHEN cnt > 1 THEN cnt - 1 ELSE 0 END), 0)
                FROM (SELECT {col_list}, COUNT(*) AS cnt FROM tbl WHERE {not_null_cond} GROUP BY {col_list})
                """
            ).fetchone()
            distinct_non_null = int(dup_row[0] or 0)
            dup_rows = int(dup_row[1] or 0)
            dup_excess = int(dup_row[2] or 0)
            unique = null_rows == 0 and dup_rows == 0
            examples: list[dict[str, Any]] = []
            if not unique and non_null_rows + null_rows > 0:
                ex_rows = con.execute(
                    f"""
                    WITH numbered AS (
                      SELECT {col_list}, row_number() OVER () AS _pos,
                             COUNT(*) OVER (PARTITION BY {col_list}) AS _cnt
                      FROM tbl
                    )
                    SELECT {col_list}, _pos FROM numbered
                    WHERE ({null_cond}) OR _cnt > 1
                    ORDER BY _pos
                    LIMIT 5
                    """
                ).fetchall()
                for er in ex_rows:
                    examples.append({
                        "values": [_duck_profile_value(er[j], col_logical_map[kcols[j]]) for j in range(len(kcols))],
                        "sourcePosition": int(er[-1]),
                    })
            key_candidates_out.append({
                "columns": kcols,
                "origin": kc["origin"],
                "nullKeyRows": null_rows,
                "duplicateRows": dup_rows,
                "duplicateExcessRows": dup_excess,
                "distinctNonNullKeys": distinct_non_null,
                "observedUnique": unique,
                "fullTableUnique": unique,
                "examples": examples,
            })

        # Time coverage (year_integer or iso_date/datetime via SQL)
        time_coverage_out: list[dict[str, Any]] = []
        for tcol in times:
            qt = _quote_ident(tcol)
            t_logical = col_logical_map[tcol]
            t_stats = con.execute(
                f"SELECT COUNT(*) - COUNT({qt}), COUNT({qt}) FROM tbl"
            ).fetchone()
            t_missing = int(t_stats[0] or 0)
            t_present = int(t_stats[1] or 0)
            if t_logical == "numeric" and t_present > 0:
                yr_check = con.execute(
                    f"""
                    SELECT
                      SUM(CASE WHEN CAST({qt} AS DOUBLE) BETWEEN 1000 AND 9999 AND floor(CAST({qt} AS DOUBLE)) = CAST({qt} AS DOUBLE) THEN 1 ELSE 0 END),
                      MIN(TRY_CAST({qt} AS BIGINT)),
                      MAX(TRY_CAST({qt} AS BIGINT))
                    FROM tbl WHERE {qt} IS NOT NULL
                    """
                ).fetchone()
                if int(yr_check[0] or 0) == t_present:
                    yc_rows = con.execute(
                        f"SELECT CAST({qt} AS BIGINT) AS _ks_y, COUNT(*) FROM tbl WHERE {qt} IS NOT NULL GROUP BY 1 ORDER BY 1"
                    ).fetchall()
                    year_counts = {str(int(r[0])): int(r[1]) for r in yc_rows}
                    ent_cov: list[dict[str, Any]] = []
                    for ecol in entities:
                        qe = _quote_ident(ecol)
                        ec_row = con.execute(
                            f"""
                            WITH ep AS (
                              SELECT {qe} AS e, CAST({qt} AS BIGINT) AS y FROM tbl WHERE {qe} IS NOT NULL AND {qt} IS NOT NULL GROUP BY 1, 2
                            ),
                            per_p AS (SELECT y, COUNT(*) AS cnt FROM ep GROUP BY y),
                            per_e AS (SELECT e, COUNT(*) AS pcnt FROM ep GROUP BY e)
                            SELECT
                              (SELECT COUNT(*) FROM per_e),
                              (SELECT MIN(cnt) FROM per_p),
                              (SELECT MAX(cnt) FROM per_p),
                              (SELECT COUNT(*) FROM per_e WHERE pcnt = {len(year_counts)})
                            """
                        ).fetchone()
                        ent_cov.append({
                            "column": ecol,
                            "entitiesObserved": int(ec_row[0] or 0),
                            "periodsObserved": len(year_counts),
                            "minEntitiesPerPeriod": int(ec_row[1]) if ec_row[1] is not None else None,
                            "maxEntitiesPerPeriod": int(ec_row[2]) if ec_row[2] is not None else None,
                            "entitiesInEveryObservedPeriod": int(ec_row[3] or 0),
                        })
                    time_coverage_out.append({
                        "column": tcol,
                        "encoding": "year_integer",
                        "parsed": t_present,
                        "missing": t_missing,
                        "unparsed": 0,
                        "min": int(yr_check[1]),
                        "max": int(yr_check[2]),
                        "uniquePeriods": len(year_counts),
                        "yearCounts": year_counts,
                        "monthDayCounts": {},
                        "entityCoverage": ent_cov,
                    })
                    continue
            if t_logical == "date" and t_present > 0:
                is_dt = "TIMESTAMP" in dict(col_defs)[tcol].upper()
                fmt_str = "%Y-%m-%dT%H:%M:%S" if is_dt else "%Y-%m-%d"
                d_row = con.execute(
                    f"SELECT MIN(strftime(CAST({qt} AS TIMESTAMP), ?)), MAX(strftime(CAST({qt} AS TIMESTAMP), ?)), COUNT(DISTINCT strftime(CAST({qt} AS TIMESTAMP), ?)) FROM tbl WHERE {qt} IS NOT NULL",
                    [fmt_str, fmt_str, fmt_str],
                ).fetchone()
                yc_rows = con.execute(
                    f"SELECT CAST(year(CAST({qt} AS TIMESTAMP)) AS VARCHAR) AS y, COUNT(*) FROM tbl WHERE {qt} IS NOT NULL GROUP BY 1 ORDER BY 1"
                ).fetchall()
                md_rows = con.execute(
                    f"SELECT strftime(CAST({qt} AS TIMESTAMP), '%m-%d') AS md, COUNT(*) FROM tbl WHERE {qt} IS NOT NULL GROUP BY 1 ORDER BY 1"
                ).fetchall()
                year_counts = {str(r[0]): int(r[1]) for r in yc_rows}
                month_day_counts = {str(r[0]): int(r[1]) for r in md_rows}
                ent_cov = []
                for ecol in entities:
                    qe = _quote_ident(ecol)
                    ec_row = con.execute(
                        f"""
                        WITH ep AS (
                          SELECT {qe} AS e, strftime(CAST({qt} AS TIMESTAMP), ?) AS p FROM tbl WHERE {qe} IS NOT NULL AND {qt} IS NOT NULL GROUP BY 1, 2
                        ),
                        per_p AS (SELECT p, COUNT(*) AS cnt FROM ep GROUP BY p),
                        per_e AS (SELECT e, COUNT(*) AS pcnt FROM ep GROUP BY e)
                        SELECT
                          (SELECT COUNT(*) FROM per_e),
                          (SELECT MIN(cnt) FROM per_p),
                          (SELECT MAX(cnt) FROM per_p),
                          (SELECT COUNT(*) FROM per_e WHERE pcnt = {int(d_row[2] or 0)})
                        """,
                        [fmt_str],
                    ).fetchone()
                    ent_cov.append({
                        "column": ecol, "entitiesObserved": int(ec_row[0] or 0), "periodsObserved": int(d_row[2] or 0),
                        "minEntitiesPerPeriod": int(ec_row[1]) if ec_row[1] is not None else None,
                        "maxEntitiesPerPeriod": int(ec_row[2]) if ec_row[2] is not None else None,
                        "entitiesInEveryObservedPeriod": int(ec_row[3] or 0),
                    })
                time_coverage_out.append({
                    "column": tcol, "encoding": "datetime" if is_dt else "iso_date", "parsed": t_present,
                    "missing": t_missing, "unparsed": 0, "min": str(d_row[0]), "max": str(d_row[1]),
                    "uniquePeriods": int(d_row[2] or 0), "yearCounts": year_counts, "monthDayCounts": month_day_counts,
                    "entityCoverage": ent_cov,
                })
                continue
            time_coverage_out.append({
                "column": tcol, "encoding": "unparsed", "parsed": 0, "missing": t_missing, "unparsed": t_present,
                "min": None, "max": None, "uniquePeriods": 0, "yearCounts": {}, "monthDayCounts": {},
                "entityCoverage": [
                    {"column": ecol, "entitiesObserved": 0, "periodsObserved": 0, "minEntitiesPerPeriod": None, "maxEntitiesPerPeriod": None, "entitiesInEveryObservedPeriod": 0}
                    for ecol in entities
                ],
            })

        suspicions = suspicions[: min(len(columns_out) * 6 + 4, 256)]

        # Dynamic traits (matching data_profile.py identically via bounded SQL)
        key_single_cols = {kc["columns"][0] for kc in keys_spec if len(kc.get("columns") or []) == 1}
        time_cols_set = {t["column"] for t in time_coverage_out}
        cluster_candidates: list[dict[str, Any]] = []
        for col_entry in columns_out:
            cname = col_entry["name"]
            if cname in time_cols_set:
                continue
            present = col_entry["observed"] - col_entry["missing"]
            uniq = col_entry["uniqueNonMissing"]
            if (_is_entity(cname) or bool(_CLUSTER_NAME_RE.search(cname)) or cname in key_single_cols) and 2 <= uniq < present:
                cluster_candidates.append({"column": cname, "distinctCount": int(uniq)})
            if len(cluster_candidates) >= 20:
                break

        staggered_trait: dict[str, Any] | None = None
        entity_pool = [c["column"] for c in cluster_candidates] or [
            c["name"] for c in columns_out if _is_entity(c["name"]) or bool(_CLUSTER_NAME_RE.search(c["name"]))
        ]
        binary_treat_cols: list[tuple[str, str]] = []
        for col_entry in columns_out:
            cname = col_entry["name"]
            if cname in time_cols_set or cname in entity_pool or col_entry["uniqueNonMissing"] != 2:
                continue
            if not _TREATMENT_NAME_RE.search(cname):
                continue
            if col_entry["logicalType"] == "bool":
                binary_treat_cols.append((cname, "bool"))
            elif col_entry["logicalType"] == "numeric" and col_entry["numeric"] is not None:
                qtr = _quote_ident(cname)
                chk = con.execute(
                    f"SELECT COUNT(*) FILTER (WHERE CAST({qtr} AS DOUBLE) NOT IN (0.0, 1.0)) FROM tbl WHERE {qtr} IS NOT NULL"
                ).fetchone()
                if int(chk[0] or 0) == 0:
                    binary_treat_cols.append((cname, "numeric"))
            elif col_entry["logicalType"] == "text":
                qtr = _quote_ident(cname)
                text_rows = con.execute(
                    f"SELECT DISTINCT LOWER(TRIM(CAST({qtr} AS VARCHAR))) FROM tbl WHERE {qtr} IS NOT NULL LIMIT 5"
                ).fetchall()
                uniq_text = frozenset(str(r[0]) for r in text_rows if r[0] is not None)
                if uniq_text in _VALID_BINARY_TEXT_PAIRS:
                    binary_treat_cols.append((cname, "text"))

        valid_time_items = [
            t for t in time_coverage_out if t["encoding"] in {"year_integer", "iso_date", "datetime"} and t["uniquePeriods"] >= 2
        ]
        for ent_col in entity_pool:
            qe = _quote_ident(ent_col)
            for t_item in valid_time_items:
                t_col = t_item["column"]
                if ent_col == t_col:
                    continue
                qt = _quote_ident(t_col)
                for tr_col, tr_logical in binary_treat_cols:
                    if tr_col in (ent_col, t_col):
                        continue
                    qtr = _quote_ident(tr_col)
                    if tr_logical == "text":
                        norm_tr = f"LOWER(TRIM(CAST({qtr} AS VARCHAR)))"
                        tr_expr = (
                            f"CASE "
                            f"WHEN {norm_tr} IN ('true', 't', 'yes', '1', '1.0') THEN 1.0 "
                            f"WHEN {norm_tr} IN ('false', 'f', 'no', '0', '0.0') THEN 0.0 "
                            f"ELSE NULL END"
                        )
                    else:
                        tr_expr = f"CAST({qtr} AS DOUBLE)"
                    st_rows = con.execute(
                        f"WITH sub AS (SELECT {qe} AS e, {qt} AS t, {tr_expr} AS tr FROM tbl WHERE {qe} IS NOT NULL AND {qt} IS NOT NULL AND {qtr} IS NOT NULL),"
                        f" valid_sub AS (SELECT e, t, tr FROM sub WHERE tr IN (0.0, 1.0)),"
                        f" units AS (SELECT COUNT(DISTINCT e) AS n_units FROM valid_sub),"
                        f" firsts AS (SELECT e, MIN(t) AS first_t FROM valid_sub WHERE tr = 1.0 GROUP BY e)"
                        f" SELECT (SELECT COUNT(*) FROM valid_sub), (SELECT n_units FROM units), COUNT(*), COUNT(DISTINCT first_t) FROM firsts"
                    ).fetchone()
                    valid_rows, total_units, treated_units, cohort_cnt = int(st_rows[0] or 0), int(st_rows[1] or 0), int(st_rows[2] or 0), int(st_rows[3] or 0)
                    if valid_rows >= 4 and cohort_cnt >= 2 and treated_units > 0:
                        cohort_vals_rows = con.execute(
                            f"WITH sub AS (SELECT {qe} AS e, {qt} AS t, {tr_expr} AS tr FROM tbl WHERE {qe} IS NOT NULL AND {qt} IS NOT NULL AND {qtr} IS NOT NULL),"
                            f" firsts AS (SELECT MIN(t) AS first_t FROM sub WHERE tr = 1.0 GROUP BY e)"
                            f" SELECT DISTINCT first_t FROM firsts ORDER BY 1 LIMIT 20"
                        ).fetchall()
                        cohorts_json: list[int | str] = [
                            cv if isinstance(cv, int) else (int(cv) if isinstance(cv, float) and cv.is_integer() else str(cv)[:64])
                            for (cv,) in cohort_vals_rows
                        ]
                        staggered_trait = {
                            "treatmentColumn": tr_col, "entityColumn": ent_col, "timeColumn": t_col,
                            "cohortCount": cohort_cnt, "treatedUnits": treated_units,
                            "neverTreatedUnits": max(0, total_units - treated_units), "cohorts": cohorts_json,
                        }
                        break
                if staggered_trait is not None:
                    break
            if staggered_trait is not None:
                break

        cluster_col_set = {c["column"] for c in cluster_candidates}
        staggered_tr_col = staggered_trait["treatmentColumn"] if staggered_trait else None
        dependent_candidates: list[dict[str, Any]] = []
        for col_entry in columns_out:
            cname = col_entry["name"]
            if cname in time_cols_set or cname in cluster_col_set or cname == staggered_tr_col:
                continue
            if _is_entity(cname) or _NON_DEPENDENT_NAME_RE.match(cname):
                continue
            num = col_entry["numeric"]
            if col_entry["logicalType"] != "numeric" or num is None or num["n"] <= 0:
                continue
            qc = _quote_ident(cname)
            zrow = con.execute(
                f"""
                SELECT
                  COUNT(*) FILTER (WHERE isfinite(CAST({qc} AS DOUBLE)) AND CAST({qc} AS DOUBLE) = 0.0),
                  COUNT(*) FILTER (WHERE isfinite(CAST({qc} AS DOUBLE)) AND CAST({qc} AS DOUBLE) NOT IN (0.0, 1.0)),
                  MIN(CAST({qc} AS DOUBLE)) FILTER (WHERE isfinite(CAST({qc} AS DOUBLE)))
                FROM tbl WHERE {qc} IS NOT NULL
                """
            ).fetchone()
            zero_cnt = int(zrow[0] or 0)
            non01_cnt = int(zrow[1] or 0)
            min_v = float(zrow[2]) if zrow[2] is not None else 0.0
            is_binary = col_entry["uniqueNonMissing"] == 2 and non01_cnt == 0
            non_neg = min_v >= 0.0
            zero_share = round(float(zero_cnt / num["n"]), 6)
            dependent_candidates.append({
                "column": cname,
                "isBinary": is_binary,
                "nonNegative": non_neg,
                "zeroShare": zero_share,
                "zeroInflated": bool(non_neg and zero_share >= 0.30),
                "leftCensoredAtZero": bool(non_neg and min_v == 0.0 and zero_share >= 0.15),
            })
            if len(dependent_candidates) >= 40:
                break

        collinear_pairs: list[dict[str, Any]] = []
        num_cols = [
            c["name"] for c in columns_out
            if c["logicalType"] == "numeric" and c["numeric"] is not None and c["numeric"]["n"] >= 3
            and not c["constant"] and c["name"] not in time_cols_set and c["name"] not in cluster_col_set
        ][:25]
        for i in range(len(num_cols)):
            qa = _quote_ident(num_cols[i])
            for j in range(i + 1, len(num_cols)):
                qb = _quote_ident(num_cols[j])
                crow = con.execute(
                    f"SELECT CORR(CAST({qa} AS DOUBLE), CAST({qb} AS DOUBLE)) FROM tbl WHERE isfinite(CAST({qa} AS DOUBLE)) AND isfinite(CAST({qb} AS DOUBLE))"
                ).fetchone()
                r_val = crow[0]
                if r_val is not None and math.isfinite(float(r_val)) and abs(float(r_val)) >= 0.98:
                    collinear_pairs.append({"colA": num_cols[i], "colB": num_cols[j], "r": round(max(-1.0, min(1.0, float(r_val))), 6)})
                    if len(collinear_pairs) >= 20:
                        break
            if len(collinear_pairs) >= 20:
                break

    versions, python_version = _versions(), sys.version.split()[0]
    if fmt in {"csv", "tsv"}:
        hr_eff, nr_eff, mode_eff, fr_eff, tc_eff, tidx_eff, na_eff = _resolve_csv_read_opts(spec, read_options)
        tc_set = set(tc_eff)
        eff_text_idxs = sorted({j for j, n in enumerate(col_names) if n in tc_set} | set(tidx_eff))
    else:
        hr_eff, nr_eff, mode_eff, fr_eff, eff_text_idxs = 0, None, None, 0, []
        raw_na_opt = (read_options or {}).get("na_markers")
        na_eff = sorted({str(m) for m in (NA_MARKERS if raw_na_opt is None else raw_na_opt)})
    eff_read_spec = {
        "schema": "killstata_effective_read_spec", "version": 1, "format": fmt, "sheet": None,
        "headerRows": hr_eff, "nameRow": (nr_eff if hr_eff else None), "namesMode": mode_eff,
        "footerRows": fr_eff, "textColumnIndexes": eff_text_idxs, "naMarkers": na_eff,
        "encoding": actual_enc, "delimiter": delim, "useValueLabels": bool(use_value_labels),
        "sourcePositionBase": 1, "sourcePositionUnit": "csv_record" if fmt in {"csv", "tsv"} else "record",
        "mergedHeaderAvailable": False, "rules": dict(_READ_RULES), "versions": versions, "pythonVersion": python_version,
    }
    read_hash = make_read_identity(source_sha256, eff_read_spec, [])["read_sha256"]
    dynamic_traits = {"staggeredTreatment": staggered_trait, "clusterCandidates": cluster_candidates,
                      "dependentCandidates": dependent_candidates, "collinearPairs": collinear_pairs}
    profile: dict[str, Any] = {
        "schema": "killstata_data_profile", "version": 2, "inputSHA256": source_sha256,
        "readSpecHash": read_hash, "effectiveReadSpec": eff_read_spec,
        "calculator": {"version": PROFILER_VERSION, **_calculator_versions(), "policy": _policy(effective_max_rows)},
        "evidence": {"computation": "owned_reader_call", "sourceAuthentication": "unverified"},
        "table": {"rows": total_rows, "columns": len(columns_out), "droppedEmptyRows": 0},
        "scope": {
            "kind": "full", "populationRows": total_rows, "observedRows": total_rows, "strategy": "all",
            "positionsSha256": hashlib.sha256(f"KillStata.duckdb-positions.v1\0{total_rows}".encode("utf-8")).hexdigest(),
        },
        "columns": columns_out, "keyCandidates": key_candidates_out, "timeCoverage": time_coverage_out,
        "suspicions": suspicions, "dynamicTraits": dynamic_traits, "format": fmt, "encoding": actual_enc,
        "hasValueLabels": bool(val_labels), "duckdbBacked": True,
        **({"variableLabels": var_labels} if var_labels else {}),
        **({"valueLabels": val_labels} if val_labels else {}),
        "readDiagnostics": {
            "scope": "full_read", "confirmedByUser": spec is not None, "fullReadRows": total_rows,
            "warnings": [], "warningSummary": {"total": 0, "included": 0, "omitted": 0, "truncated": 0}, "warningOmissionReason": None,
        },
    }
    _canonical({k: v for k, v in profile.items() if k != "readDiagnostics"})
    return profile


def _validate_sql_ast(node: Any, cte_names: frozenset[str] = frozenset()) -> None:
    if isinstance(node, list):
        for item in node:
            _validate_sql_ast(item, cte_names)
        return
    if not isinstance(node, dict):
        return

    next_ctes = cte_names
    cte_map = node.get("cte_map")
    if isinstance(cte_map, dict) and isinstance(cte_map.get("map"), list):
        acc = set(cte_names)
        for entry in cte_map["map"]:
            if isinstance(entry, dict):
                key = entry.get("key")
                val = entry.get("value")
                if isinstance(key, str) and key:
                    acc.add(key.lower())
                _validate_sql_ast(val, frozenset(acc))
        next_ctes = frozenset(acc)

    node_type = node.get("type")
    if node_type == "BASE_TABLE":
        if node.get("catalog_name") or node.get("schema_name") or node.get("at_clause") is not None:
            raise EngineError("INVALID_ARGUMENT", "只读 SQL 不允许跨 schema 或跨库引用。", field="sql")
        tname = str(node.get("table_name") or "")
        if tname.lower() not in ({"data"} | next_ctes):
            raise EngineError("INVALID_ARGUMENT", f"只读 SQL 仅允许查询 data 表，不支持引用：{tname}", field="sql")
    elif node_type == "TABLE_FUNCTION":
        raise EngineError("INVALID_ARGUMENT", "只读 SQL 不允许调用表函数，仅允许查询 data 表。", field="sql")
    elif node_type == "FUNCTION" or node.get("class") == "FUNCTION":
        if node.get("catalog") or node.get("schema"):
            raise EngineError("INVALID_ARGUMENT", "只读 SQL 不允许跨 schema 调用函数。", field="sql")
        fname = str(node.get("function_name") or "").lower()
        if _FORBIDDEN_SQL_FUNC_RE.match(fname) or fname in _FORBIDDEN_SQL_FUNCTIONS:
            raise EngineError("INVALID_ARGUMENT", f"只读 SQL 不允许调用受限函数：{fname}", field="sql")

    for k, v in node.items():
        if k == "cte_map":
            continue
        _validate_sql_ast(v, next_ctes)


def validate_readonly_sql(sql: str) -> str:
    """严格只读 SQL 守卫：仅允许单条 SELECT/WITH 语句，拒绝注释、多语句、DDL/DML、表函数与外部文件/目录访问。"""
    if type(sql) is not str:
        raise EngineError("INVALID_ARGUMENT", "SQL 必须是字符串。", field="sql")
    cleaned = sql.strip()
    if not cleaned or "\x00" in cleaned:
        raise EngineError("INVALID_ARGUMENT", "SQL 不能为空或包含空字节。", field="sql")
    if len(cleaned.encode("utf-8")) > MAX_READONLY_SQL_BYTES:
        raise EngineError("INVALID_ARGUMENT", f"SQL 长度超过上限 {MAX_READONLY_SQL_BYTES} 字节。", field="sql")

    # 词法扫描（区分引号字符串/标识符，拒绝注释与分号）
    bare_tokens: list[tuple[str, bool]] = []
    i = 0
    n = len(cleaned)
    while i < n:
        ch = cleaned[i]
        if ch == "'":
            i += 1
            while i < n:
                if cleaned[i] == "'":
                    if i + 1 < n and cleaned[i + 1] == "'":
                        i += 2
                        continue
                    break
                i += 1
            if i >= n:
                raise EngineError("INVALID_ARGUMENT", "SQL 字符串字面量未闭合。", field="sql")
            i += 1
            continue
        if ch == '"':
            i += 1
            while i < n:
                if cleaned[i] == '"':
                    if i + 1 < n and cleaned[i + 1] == '"':
                        i += 2
                        continue
                    break
                i += 1
            if i >= n:
                raise EngineError("INVALID_ARGUMENT", "SQL 标识符引号未闭合。", field="sql")
            i += 1
            continue
        if ch == "-" and i + 1 < n and cleaned[i + 1] == "-":
            raise EngineError("INVALID_ARGUMENT", "只读 SQL 不允许包含注释（--）。", field="sql")
        if ch == "/" and i + 1 < n and cleaned[i + 1] == "*":
            raise EngineError("INVALID_ARGUMENT", "只读 SQL 不允许包含块注释（/* */）。", field="sql")
        if ch == ";":
            raise EngineError("INVALID_ARGUMENT", "只读 SQL 只允许单条语句，不允许分号。", field="sql")
        if ch.isalpha() or ch == "_":
            j = i + 1
            while j < n and (cleaned[j].isalnum() or cleaned[j] == "_"):
                j += 1
            k = j
            while k < n and cleaned[k].isspace():
                k += 1
            is_call = k < n and cleaned[k] == "("
            bare_tokens.append((cleaned[i:j].upper(), is_call))
            i = j
            continue
        i += 1

    if not bare_tokens or bare_tokens[0][0] not in {"SELECT", "WITH"}:
        raise EngineError("INVALID_ARGUMENT", "只读 SQL 必须以 SELECT 或 WITH 开头。", field="sql")
    for tok, is_call in bare_tokens:
        if tok in _FORBIDDEN_SQL_TOKENS or (is_call and _FORBIDDEN_SQL_FUNC_RE.match(tok)):
            raise EngineError("INVALID_ARGUMENT", f"只读 SQL 包含禁止的操作或外部读取关键字：{tok}", field="sql")

    import duckdb
    try:
        stmts = duckdb.extract_statements(cleaned)
    except Exception as err:
        raise EngineError("INVALID_ARGUMENT", f"SQL 语法无效：{err}", field="sql") from err
    if len(stmts) != 1 or stmts[0].type != duckdb.StatementType.SELECT:
        raise EngineError("INVALID_ARGUMENT", "只读 SQL 仅允许单条 SELECT 查询。", field="sql")

    con = duckdb.connect(":memory:")
    try:
        raw_ast = con.execute("SELECT json_serialize_sql(?)", [cleaned]).fetchone()[0]
        ast = json.loads(raw_ast)
    except EngineError:
        raise
    except Exception as err:
        raise EngineError("INVALID_ARGUMENT", f"SQL 语法解析失败：{err}", field="sql") from err
    finally:
        try:
            con.close()
        except Exception:
            pass

    if not isinstance(ast, dict) or ast.get("error") or len(ast.get("statements") or []) != 1:
        msg = ast.get("error_message") if isinstance(ast, dict) else "SQL 语法无效"
        raise EngineError("INVALID_ARGUMENT", f"只读 SQL 语法无效：{msg}", field="sql")
    _validate_sql_ast(ast["statements"][0].get("node"))
    return cleaned


def query_readonly_table(
    source: str | os.PathLike[str],
    sql: str,
    *,
    limit: int = 50,
    encoding: str | None = None,
    use_value_labels: bool | None = None,
) -> dict[str, Any]:
    """在隔离内存 DuckDB 中仅挂载单一工作区数据表 `data`，锁定配置并禁绝外部文件访问后执行只读 SELECT。"""
    if type(limit) is not int or not 1 <= limit <= MAX_READONLY_SQL_LIMIT:
        raise EngineError("INVALID_ARGUMENT", f"limit 必须是 1 到 {MAX_READONLY_SQL_LIMIT} 的整数。", field="limit")
    validated_sql = validate_readonly_sql(sql)

    import duckdb
    from .source_snapshot import stable_source_copy
    from .tables import _resolve, read_table

    p = _resolve(source)
    fmt = sniff_format(p)
    if fmt not in EXCEL_FORMATS | {"csv", "tsv", "dta", "sav", "parquet"}:
        raise EngineError("DATA_FORMAT_UNSUPPORTED", f"{p.name} 不是支持只读 SQL 查询的数据表格式。")

    with stable_source_copy(str(p)) as snapshot:
        read_path = Path(snapshot)
        source_sha256 = _sha256(read_path)
        spec = confirmed_spec(p, expected_sha256=source_sha256)
        if fmt in EXCEL_FORMATS and spec is None:
            raise EngineError("READ_SPEC_REQUIRED", "Excel 必须先由用户确认读取方式。")
        eff_enc = encoding if encoding is not None else (spec.get("encoding") if spec else None)
        if eff_enc is not None:
            eff_enc = _validate_encoding(eff_enc)
        eff_use_labels = use_value_labels if use_value_labels is not None else bool(spec.get("useValueLabels") if spec else False)

        use_duckdb_file = fmt == "parquet" or (fmt in {"dta", "sav", "csv", "tsv"} and should_use_duckdb(read_path, fmt))
        with _open_duckdb(threads=1) as con:
            try:
                if use_duckdb_file:
                    with _stage_to_parquet(
                        read_path, fmt=fmt, source_sha256=source_sha256, encoding=eff_enc,
                        use_value_labels=eff_use_labels, spec=spec,
                    ) as (pq_path, _, _, _, _, _, _):
                        con.execute(f"CREATE TEMP TABLE data AS SELECT * FROM read_parquet({_sql_str(str(pq_path))})")
                else:
                    df = read_table(p, encoding=eff_enc, use_value_labels=use_value_labels, cache=False, verbose=False, row_id_column=None)
                    con.register("_ks_df", df)
                    con.execute("CREATE TEMP TABLE data AS SELECT * FROM _ks_df")
                    con.unregister("_ks_df")

                # 引擎级物理沙箱：禁用全部外部访问并锁定配置
                con.execute("SET enable_external_access = false")
                con.execute("SET lock_configuration = true")

                rel = con.execute(f"SELECT * FROM ({validated_sql}) AS _ks_q LIMIT ?", [limit + 1])
                cols = [str(d[0]) for d in rel.description]
                fetched = rel.fetchall()
            except EngineError:
                raise
            except duckdb.Error as err:
                raise EngineError("INVALID_ARGUMENT", f"只读 SQL 查询执行失败：{err}", field="sql") from err
            truncated = len(fetched) > limit
            rows = [
                {cols[j]: _serialize_preview_cell(row[j]) for j in range(len(cols))}
                for row in fetched[:limit]
            ]

    return {
        "schema": "killstata_inspect_sql",
        "version": 1,
        "inputName": p.name,
        "sha256": source_sha256,
        "columns": cols,
        "rowCount": len(rows),
        "truncated": truncated,
        "rows": rows,
    }


__all__ = [
    "DUCKDB_BYTES_THRESHOLD",
    "DUCKDB_ROW_THRESHOLD",
    "inspect_metadata",
    "preview_table_duckdb",
    "profile_table_duckdb",
    "query_readonly_table",
    "should_use_duckdb",
    "validate_readonly_sql",
]
