"""L2/L3 输入定位、重采样写回、大表 DuckDB 行打乱与临时沙箱 overlay 准备（纯标准库顶层导入）。"""
from __future__ import annotations

import codecs
from contextlib import suppress
import csv
import json
import math
import os
from pathlib import Path
import random
import shutil
import tempfile
from typing import Any

_DATA_EXTS = {".csv", ".tsv", ".xlsx", ".xls", ".parquet", ".pq", ".dta", ".sav", ".zsav"}
MAX_L2_INMEMORY_BYTES, MAX_L2_DUCKDB_BYTES = 64 * 1024 * 1024, 500 * 1024 * 1024
_L2_DUCKDB_STREAM_THRESHOLD_BYTES = 20 * 1024 * 1024
_DUCKDB_SHUFFLE_EXTS = frozenset({".csv", ".tsv", ".parquet", ".pq", ".dta"})
_KS_COPY_IGNORE = shutil.ignore_patterns(".ks-managed", ".ks-reports", ".ks-verifications", ".ks-cache", ".ks-table-cache")


def _walk_source_tabular(source_dir: Path, code: str, flow_name: str | None = None) -> list[Path]:
    found: list[Path] = []
    for root_str, dirnames, filenames in os.walk(source_dir, followlinks=False):
        if len(Path(root_str).relative_to(source_dir).parts) >= 3:
            dirnames[:] = []
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not (Path(root_str) / d).is_symlink())
        for fname in sorted(filenames):
            if fname.startswith("."):
                continue
            p = Path(root_str) / fname
            if p.is_symlink() or p.suffix.lower() not in _DATA_EXTS:
                continue
            rel_posix = p.relative_to(source_dir).as_posix()
            if (flow_name and fname == flow_name) or f"../workdir/{rel_posix}" in code or f"workdir/{rel_posix}" in code or (code and fname in code):
                found.append(p)
    return found


def _locate_primary_input(
    inputs_dir: Path, sample_flow: dict[str, Any] | None, entrypoint: Path, source_dir: Path | None = None
) -> Path | None:
    candidates = [p for p in sorted(inputs_dir.iterdir()) if p.is_file() and not p.name.startswith(".") and p.suffix.lower() in _DATA_EXTS]
    flow_name = Path(sample_flow["name"]).name if sample_flow and isinstance(sample_flow.get("name"), str) else None
    code = ""
    with suppress(OSError):
        code = entrypoint.read_text(encoding="utf-8", errors="replace")
    if not candidates and source_dir is not None and source_dir.is_dir():
        src_cands = _walk_source_tabular(source_dir, code, flow_name)
        if not src_cands:
            return None
        return next((c for c in src_cands if flow_name and c.name == flow_name), src_cands[0])
    if not candidates:
        return None
    if len(candidates) == 1:
        return candidates[0]
    if flow_name:
        for c in candidates:
            if c.name == flow_name:
                return c
    mentioned = [c for c in candidates if code and c.name in code]
    return mentioned[0] if len(mentioned) == 1 else candidates[0]


def _locate_all_tabular_inputs(
    inputs_dir: Path, sample_flow: dict[str, Any] | None, entrypoint: Path,
    source_dir: Path | None = None, support_paths: list[Path] | None = None,
) -> list[Path]:
    primary = _locate_primary_input(inputs_dir, sample_flow, entrypoint, source_dir=source_dir)
    if primary is None:
        return []
    parts: list[str] = []
    for cp in [entrypoint, *(support_paths or [])]:
        with suppress(OSError):
            parts.append(cp.read_text(encoding="utf-8", errors="replace"))
    code = "\n".join(parts)
    ordered, seen = [primary], {primary.resolve()}
    in_cands = [p for p in sorted(inputs_dir.iterdir()) if p.is_file() and not p.name.startswith(".") and not p.is_symlink() and p.suffix.lower() in _DATA_EXTS]
    mentioned_in = [p for p in in_cands if code and p.name in code]
    extras = list(mentioned_in or in_cands) + (_walk_source_tabular(source_dir, code) if source_dir is not None and source_dir.is_dir() and code else [])
    for p in extras:
        rp = p.resolve()
        if rp not in seen:
            seen.add(rp)
            ordered.append(p)
        if len(ordered) >= 16:
            break
    return ordered


def _read_temp_meta(target: Path) -> dict[str, Any] | None:
    meta_path = target.parent / ".ks-meta" / f"{target.name}.read.json"
    if not meta_path.is_file():
        return None
    try:
        loaded = json.loads(meta_path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else None
    except (OSError, UnicodeDecodeError, ValueError):
        return None


def _excel_layout_from_meta(target: Path) -> tuple[str, int, int | None, int]:
    meta = _read_temp_meta(target) or {}
    chosen_sheet = meta["sheet"].strip() if isinstance(meta.get("sheet"), str) and meta["sheet"].strip() else "Sheet1"
    if chosen_sheet == "Sheet1" and not meta.get("sheet") and target.suffix.lower() == ".xlsx" and target.exists() and target.stat().st_size > 0:
        with suppress(Exception):
            import openpyxl
            wb = openpyxl.load_workbook(target, read_only=True)
            try:
                if len(wb.sheetnames) == 1:
                    chosen_sheet = wb.sheetnames[0]
            finally:
                wb.close()
    raw_hr, raw_fr = meta.get("headerRows"), meta.get("footerRows")
    header_rows = max(0, int(raw_hr)) if raw_hr is not None else 1
    name_row = None if header_rows == 0 else (max(1, min(header_rows, int(meta["nameRow"]))) if meta.get("nameRow") is not None else 1)
    footer_rows = max(0, int(raw_fr)) if raw_fr is not None else 0
    return chosen_sheet, header_rows, name_row, footer_rows


def _detect_text_encoding(path: Path) -> str:
    with open(path, "rb") as fh:
        chunk = fh.read(65537)
    is_eof, raw = len(chunk) <= 65536, chunk[:65536]
    if raw.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    for enc in ("utf-8", "gbk", "gb18030", "big5"):
        with suppress(UnicodeDecodeError):
            codecs.getincrementaldecoder(enc)(errors="strict").decode(raw, final=is_eof)
            return enc
    with suppress(Exception):
        from charset_normalizer import from_bytes
        best = from_bytes(raw).best()
        if best is not None and best.encoding:
            return best.encoding
    return "latin-1"


def _delimited_spec_for_resampling(path: Path) -> tuple[str, str]:
    from .tables import _python_codec

    meta = _read_temp_meta(path) or {}
    enc_raw = meta.get("encoding")
    enc = _python_codec(enc_raw.strip().lower()) if isinstance(enc_raw, str) and enc_raw.strip() else _detect_text_encoding(path)
    if path.suffix.lower() == ".tsv":
        return enc, "\t"
    delim = ","
    with suppress(OSError, csv.Error, UnicodeDecodeError):
        with open(path, "r", encoding=enc, errors="replace") as fh:
            sample = "".join(line for line in (fh.readline() for _ in range(20)) if line)
        if sample.strip():
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
            if dialect.delimiter in (",", ";", "\t", "|"):
                delim = dialect.delimiter
    return enc, delim


def _write_spreadsheetml(
    df: Any, dest: Path, sheet_name: str = "Sheet1", *, header_rows: int = 1, name_row: int | None = 1, footer_rows: int = 0
) -> None:
    import datetime as _dt
    import numbers
    from xml.sax.saxutils import escape
    import numpy as np
    import pandas as pd

    safe_sheet = escape(str(sheet_name or "Sheet1")[:31], {'"': "&quot;", "'": "&apos;"})
    hr, fr = max(0, int(header_rows)), max(0, int(footer_rows))
    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
        f'<Worksheet ss:Name="{safe_sheet}"><Table>',
    ]
    if hr > 0:
        col_row = name_row if (name_row is not None and 1 <= int(name_row) <= hr) else 1
        for r_num in range(1, hr + 1):
            if r_num == col_row:
                parts.extend(["<Row>", *(f'<Cell><Data ss:Type="String">{escape(str(col))}</Data></Cell>' for col in df.columns), "</Row>"])
            else:
                parts.append("<Row><Cell/></Row>")
    for row in df.itertuples(index=False, name=None):
        parts.append("<Row>")
        for val in row:
            if val is None:
                parts.append("<Cell/>")
            elif isinstance(val, (bool, np.bool_)):
                parts.append(f'<Cell><Data ss:Type="Boolean">{1 if val else 0}</Data></Cell>')
            elif isinstance(val, (int, np.integer)):
                parts.append(f'<Cell><Data ss:Type="Number">{int(val)}</Data></Cell>')
            elif isinstance(val, (float, np.floating, numbers.Real)):
                fval = float(val)
                parts.append(f'<Cell><Data ss:Type="Number">{repr(fval)}</Data></Cell>' if math.isfinite(fval) else "<Cell/>")
            else:
                is_na = False
                with suppress(TypeError, ValueError):
                    na_check = pd.isna(val)
                    is_na = bool(na_check) if isinstance(na_check, (bool, np.bool_)) else False
                if is_na:
                    parts.append("<Cell/>")
                elif isinstance(val, (_dt.datetime, _dt.date)):
                    parts.append(f'<Cell><Data ss:Type="DateTime">{escape(val.isoformat())}</Data></Cell>')
                else:
                    parts.append(f'<Cell><Data ss:Type="String">{escape(str(val))}</Data></Cell>')
        parts.append("</Row>")
    parts.extend('<Row><Cell><Data ss:Type="String">footer</Data></Cell></Row>' for _ in range(fr))
    parts.append("</Table></Worksheet></Workbook>")
    dest.write_text("".join(parts), encoding="utf-8")


def _sync_temp_read_meta(target: Path, *, encoding: str | None = None) -> None:
    import hashlib
    meta_path = target.parent / ".ks-meta" / f"{target.name}.read.json"
    if meta_path.parent.is_symlink() or meta_path.is_symlink() or not meta_path.is_file():
        return
    with suppress(OSError, UnicodeDecodeError, ValueError):
        loaded = json.loads(meta_path.read_text(encoding="utf-8"))
        if not isinstance(loaded, dict):
            return
        if encoding is not None and isinstance(loaded.get("encoding"), str) and loaded["encoding"].strip():
            loaded["encoding"] = encoding
        h = hashlib.sha256()
        with open(target, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        loaded["sha256"] = h.hexdigest()
        loaded["size"] = target.stat().st_size
        with suppress(OSError):
            os.chmod(meta_path, 0o600)
        meta_path.write_text(json.dumps(loaded, ensure_ascii=False), encoding="utf-8")


def _write_table_like(df: Any, dest: Path) -> None:
    ext = dest.suffix.lower()
    if ext == ".csv":
        df.to_csv(dest, index=False, encoding="utf-8")
        _sync_temp_read_meta(dest, encoding="utf-8")
    elif ext == ".tsv":
        df.to_csv(dest, index=False, sep="\t", encoding="utf-8")
        _sync_temp_read_meta(dest, encoding="utf-8")
    elif ext in (".parquet", ".pq"):
        df.to_parquet(dest, index=False)
        _sync_temp_read_meta(dest)
    elif ext == ".xlsx":
        import pandas as pd
        chosen_sheet, header_rows, name_row, footer_rows = _excel_layout_from_meta(dest)
        writer_kwargs: dict[str, Any] = {"engine": "openpyxl", "mode": "w"}
        if dest.exists() and dest.stat().st_size > 0:
            writer_kwargs.update({"mode": "a", "if_sheet_exists": "replace"})
        with pd.ExcelWriter(dest, **writer_kwargs) as writer:
            df.to_excel(writer, sheet_name=chosen_sheet, index=False, header=False, startrow=header_rows)
            ws = writer.sheets[chosen_sheet]
            if header_rows > 0:
                col_row = name_row if (name_row is not None and 1 <= name_row <= header_rows) else 1
                for c_idx, col_name in enumerate(df.columns, start=1):
                    ws.cell(row=col_row, column=c_idx, value=None if col_name is None or col_name is pd.NA else str(col_name))
            for f_idx in range(footer_rows):
                ws.cell(row=header_rows + len(df) + 1 + f_idx, column=1, value="footer")
        _sync_temp_read_meta(dest)
    elif ext == ".xls":
        chosen_sheet, header_rows, name_row, footer_rows = _excel_layout_from_meta(dest)
        _write_spreadsheetml(df, dest, sheet_name=chosen_sheet, header_rows=header_rows, name_row=name_row, footer_rows=footer_rows)
        _sync_temp_read_meta(dest)
    elif ext == ".dta":
        all_null_idx = [i for i in range(df.shape[1]) if df.iloc[:, i].dtype == object and df.iloc[:, i].isna().all()]
        out_df = df.copy() if all_null_idx else df
        for idx in all_null_idx:
            out_df.isetitem(idx, out_df.iloc[:, idx].astype("float64"))
        try:
            import pyreadstat
            m = None
            with suppress(Exception):
                m = pyreadstat.read_dta(str(dest), row_limit=1)[1] if dest.exists() else None
            fmts = {k: v for k, v in (getattr(m, "original_variable_types", None) or {}).items() if k in out_df.columns and isinstance(v, str) and v.startswith("%t")} or None
            pyreadstat.write_dta(out_df, str(dest), column_labels=getattr(m, "column_names_to_labels", None) or None, variable_value_labels=getattr(m, "variable_value_labels", None) or None, variable_format=fmts)
        except Exception:
            out_df.to_stata(dest, write_index=False, version=118)
        _sync_temp_read_meta(dest, encoding="utf-8")
    elif ext in (".sav", ".zsav"):
        import pyreadstat
        pyreadstat.write_sav(df, str(dest), compress=(ext == ".zsav"))
        _sync_temp_read_meta(dest, encoding="utf-8")
    else:
        raise ValueError(f"Unsupported input format for resampling: {ext}")


def _permute_xlsx_inplace(target: Path, rng: random.Random) -> None:
    import openpyxl
    from openpyxl.cell.cell import MergedCell

    meta = _read_temp_meta(target) or {}
    wb_val = openpyxl.load_workbook(target, data_only=True, read_only=True)
    wb_out = openpyxl.load_workbook(target, data_only=False)
    try:
        for ws_out in wb_out.worksheets:
            ws_val = wb_val[ws_out.title]
            rows = [list(r) for r in ws_val.iter_rows(values_only=True)]
            while rows and all(v is None for v in rows[-1]):
                rows.pop()
            use_meta = bool(meta) and (meta.get("sheet") is None or meta.get("sheet") == ws_out.title)
            raw_hr = meta.get("headerRows") if use_meta else None
            raw_fr = meta.get("footerRows") if use_meta else None
            start = max(0, int(raw_hr) if raw_hr is not None else 1)
            end = len(rows) - max(0, int(raw_fr) if raw_fr is not None else 0)
            if end - start <= 1:
                continue
            for rng_obj in list(ws_out.merged_cells.ranges):
                if rng_obj.max_row >= start + 1 and rng_obj.min_row <= end:
                    ws_out.unmerge_cells(str(rng_obj))
            body = rows[start:end]
            rng.shuffle(body)
            for offset, row_vals in enumerate(body):
                excel_row = start + 1 + offset
                for c_idx, val in enumerate(row_vals, start=1):
                    cell = ws_out.cell(row=excel_row, column=c_idx)
                    if not isinstance(cell, MergedCell):
                        cell.value = val
    finally:
        wb_val.close()
    try:
        wb_out.save(target)
    finally:
        wb_out.close()


def _duckdb_sql_str(value: str) -> str:
    if "\x00" in value:
        raise ValueError("SQL string argument contains NUL byte")
    return "'" + value.replace("'", "''") + "'"

def _open_duckdb_shuffle_conn(temp_dir: str | Path) -> Any:
    import duckdb
    con = duckdb.connect(":memory:")
    con.execute("SET memory_limit = '512MB'")
    con.execute("SET threads = 1")
    con.execute("SET temp_directory = ?", [str(temp_dir)])
    return con


def _duckdb_shuffle_copy(con: Any, from_clause: str, out_lit: str, format_clause: str, seed: int) -> None:
    con.execute(
        f"COPY (SELECT * EXCLUDE (__ks_l2_rid__) FROM ("
        f"SELECT *, row_number() OVER () AS __ks_l2_rid__ FROM {from_clause}"
        f") ORDER BY hash(__ks_l2_rid__, {int(seed)})) TO {out_lit} ({format_clause})"
    )


def _permute_duckdb_csv_inplace(
    target: Path, seed: int, *, enc: str, delim: str, header_rows: int = 1, footer_rows: int = 0
) -> None:
    from .tables import _python_codec

    with tempfile.TemporaryDirectory(prefix="ks_l2_duck_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        run_tmp = tmp_root / "spill"
        run_tmp.mkdir()
        src_path, transcoded = target, False
        if enc not in ("utf-8", "utf-8-sig"):
            src_utf8 = tmp_root / "src_utf8.csv"
            with open(target, "r", encoding=_python_codec(enc), newline="") as fin, open(src_utf8, "w", encoding="utf-8", newline="") as fout:
                shutil.copyfileobj(fin, fout, length=1 << 20)
            src_path, transcoded = src_utf8, True
        out_path = target.parent / f".{target.name}.{os.getpid()}.l2tmp"
        con = _open_duckdb_shuffle_conn(run_tmp)
        try:
            delim_lit = _duckdb_sql_str(delim)
            if header_rows == 1 and footer_rows == 0:
                _duckdb_shuffle_copy(
                    con, f"read_csv({_duckdb_sql_str(str(src_path))}, delim={delim_lit}, header=true, all_varchar=true, nullstr='')",
                    _duckdb_sql_str(str(out_path)), f"FORMAT CSV, HEADER true, DELIMITER {delim_lit}", seed,
                )
            else:
                from collections import deque
                head_lines: list[str] = []
                tail_buf: deque[str] = deque(maxlen=max(0, footer_rows))
                body_src, body_out, body_count = tmp_root / "body_src.csv", tmp_root / "body_out.csv", 0
                with open(src_path, "r", encoding="utf-8-sig", newline="") as fin, open(body_src, "w", encoding="utf-8", newline="") as fbody:
                    for idx, line in enumerate(fin):
                        if idx < header_rows:
                            head_lines.append(line)
                        elif footer_rows > 0:
                            if len(tail_buf) == footer_rows:
                                fbody.write(tail_buf.popleft())
                                body_count += 1
                            tail_buf.append(line)
                        else:
                            fbody.write(line)
                            body_count += 1
                if body_count <= 1:
                    return
                _duckdb_shuffle_copy(
                    con, f"read_csv({_duckdb_sql_str(str(body_src))}, delim={delim_lit}, header=false, all_varchar=true, nullstr='')",
                    _duckdb_sql_str(str(body_out)), f"FORMAT CSV, HEADER false, DELIMITER {delim_lit}", seed,
                )
                with open(out_path, "w", encoding="utf-8", newline="") as fout:
                    fout.writelines(head_lines)
                    with open(body_out, "r", encoding="utf-8", newline="") as fshuf:
                        shutil.copyfileobj(fshuf, fout, length=1 << 20)
                    fout.writelines(tail_buf)
            os.replace(out_path, target)
            _sync_temp_read_meta(target, encoding="utf-8" if transcoded else None)
        finally:
            with suppress(Exception):
                con.close()
            if out_path.exists():
                out_path.unlink(missing_ok=True)


def _permute_duckdb_parquet_inplace(target: Path, seed: int) -> None:
    with tempfile.TemporaryDirectory(prefix="ks_l2_duck_pq_") as tmp_dir:
        out_path = target.parent / f".{target.name}.{os.getpid()}.l2tmp.parquet"
        con = _open_duckdb_shuffle_conn(tmp_dir)
        try:
            _duckdb_shuffle_copy(con, f"read_parquet({_duckdb_sql_str(str(target))})", _duckdb_sql_str(str(out_path)), "FORMAT PARQUET", seed)
            os.replace(out_path, target)
            _sync_temp_read_meta(target)
        finally:
            with suppress(Exception):
                con.close()
            if out_path.exists():
                out_path.unlink(missing_ok=True)


def _permute_duckdb_dta_inplace(target: Path, seed: int, *, _chunksize: int = 50_000) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq
    import pyreadstat
    from .tables import _detect_dta_encoding, _pyreadstat_codec

    enc = _detect_dta_encoding(target)
    with tempfile.TemporaryDirectory(prefix="ks_l2_duck_dta_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        chunks_dir, spill_dir, shuf_pq = tmp_root / "chunks", tmp_root / "spill", tmp_root / "shuffled.parquet"
        chunks_dir.mkdir()
        spill_dir.mkdir()
        total_rows, chunk_idx = 0, 0
        for df_chunk, _ in pyreadstat.read_file_in_chunks(
            pyreadstat.read_dta, str(target), chunksize=_chunksize,
            encoding=_pyreadstat_codec(enc), apply_value_formats=False, formats_as_category=False,
        ):
            total_rows += len(df_chunk)
            table = pa.Table.from_pandas(df_chunk, preserve_index=False)
            pq.write_table(table, chunks_dir / f"part_{chunk_idx:06d}.parquet")
            del table, df_chunk
            chunk_idx += 1
        if total_rows <= 1 or chunk_idx == 0:
            return
        con = _open_duckdb_shuffle_conn(spill_dir)
        try:
            _duckdb_shuffle_copy(con, f"read_parquet({_duckdb_sql_str(str(chunks_dir / 'part_*.parquet'))}, union_by_name=true)", _duckdb_sql_str(str(shuf_pq)), "FORMAT PARQUET", seed)
        finally:
            with suppress(Exception):
                con.close()
        shuf_table = pq.read_table(shuf_pq)
        shuffled_df = shuf_table.to_pandas(self_destruct=True, split_blocks=True)
        del shuf_table
        _write_table_like(shuffled_df, target)


def _permute_input_inplace(target: Path, seed: int = 20261201, *, force_duckdb: bool = False) -> None:
    ext = target.suffix.lower()
    use_duckdb = force_duckdb or (
        ext in _DUCKDB_SHUFFLE_EXTS and target.stat().st_size > _L2_DUCKDB_STREAM_THRESHOLD_BYTES
    )
    rng = random.Random(seed)
    if ext in (".csv", ".tsv"):
        meta = _read_temp_meta(target) or {}
        enc, delim = _delimited_spec_for_resampling(target)
        header_rows = max(0, int(meta["headerRows"])) if meta.get("headerRows") is not None else 1
        footer_rows = max(0, int(meta["footerRows"])) if meta.get("footerRows") is not None else 0
        if use_duckdb:
            _permute_duckdb_csv_inplace(target, seed, enc=enc, delim=delim, header_rows=header_rows, footer_rows=footer_rows)
            return
        with open(target, "r", encoding=enc, newline="") as fh:
            rows = list(csv.reader(fh, delimiter=delim))
        end = len(rows) - footer_rows
        if end - header_rows <= 1:
            return
        head, body, tail = rows[:header_rows], rows[header_rows:end], rows[end:]
        rng.shuffle(body)
        with open(target, "w", encoding=enc, newline="") as fh:
            writer = csv.writer(fh, delimiter=delim, lineterminator="\n")
            writer.writerows(head)
            writer.writerows(body)
            writer.writerows(tail)
        _sync_temp_read_meta(target)
        return
    if ext in (".parquet", ".pq") and use_duckdb:
        _permute_duckdb_parquet_inplace(target, seed)
        return
    if ext == ".dta" and use_duckdb:
        _permute_duckdb_dta_inplace(target, seed)
        return
    if ext == ".xlsx":
        _permute_xlsx_inplace(target, rng)
        _sync_temp_read_meta(target)
        return
    from .tables import read_table

    df = read_table(target, cache=False, verbose=False)
    if len(df) <= 1:
        return
    indices = list(range(len(df)))
    rng.shuffle(indices)
    _write_table_like(df.iloc[indices].reset_index(drop=True), target)


def _link_or_copy(src: Path, dst: Path) -> None:
    if os.name != "nt":
        with suppress(OSError):
            os.symlink(src, dst, target_is_directory=src.is_dir())
            return
    shutil.copytree(src, dst, symlinks=False, ignore=_KS_COPY_IGNORE) if src.is_dir() else shutil.copy2(src, dst)


def _stage_workdir_overlay(
    source_dir: Path, temp_root: Path, copy_target_rel: Path | None = None,
    copy_target_rels: list[Path] | None = None,
) -> Path:
    temp_workdir = temp_root / "workdir"
    targets: list[Path] = []
    if copy_target_rel is not None:
        targets.append(copy_target_rel)
    if copy_target_rels:
        targets.extend(r for r in copy_target_rels if r not in targets)
    if not targets:
        _link_or_copy(source_dir, temp_workdir)
        return temp_workdir
    temp_workdir.mkdir(parents=True, exist_ok=True)
    # Build directory tree of all ancestor prefixes for targets
    ancestor_dirs: dict[Path, set[str]] = {Path("."): set()}
    target_set = set(targets)
    for rel in targets:
        for i in range(len(rel.parts)):
            parent_rel = Path(*rel.parts[:i]) if i > 0 else Path(".")
            ancestor_dirs.setdefault(parent_rel, set()).add(rel.parts[i])
    for parent_rel, child_names in sorted(ancestor_dirs.items(), key=lambda kv: len(kv[0].parts)):
        src_cur = source_dir if parent_rel == Path(".") else source_dir / parent_rel
        dst_cur = temp_workdir if parent_rel == Path(".") else temp_workdir / parent_rel
        dst_cur.mkdir(parents=True, exist_ok=True)
        for entry in src_cur.iterdir():
            if entry.name in child_names or entry.name.startswith("."):
                continue
            dst_entry = dst_cur / entry.name
            if not dst_entry.exists() and not dst_entry.is_symlink():
                _link_or_copy(entry, dst_entry)
        for child_name in sorted(child_names):
            child_rel = Path(child_name) if parent_rel == Path(".") else parent_rel / child_name
            if child_rel in target_set:
                shutil.copy2(src_cur / child_name, dst_cur / child_name)
                with suppress(OSError):
                    os.chmod(dst_cur / child_name, 0o600)
            else:
                (dst_cur / child_name).mkdir(parents=True, exist_ok=True)
    return temp_workdir


def _copy_inputs_and_code(
    *, inputs_dir: Path, entrypoint_path: Path, support_paths: list[Path], outputs_root_src: Path,
    temp_root: Path, source_dir: Path | None = None, workdir_copy_rel: Path | None = None,
    resample_rel: Path | None = None, workdir_copy_rels: list[Path] | None = None,
    resample_rels: list[Path] | None = None,
) -> tuple[Path, Path, str]:
    temp_inputs, temp_outputs = temp_root / "inputs", temp_root / "outputs"
    r_rels = [*([] if resample_rel is None else [resample_rel]), *(resample_rels or [])]
    resample_abs_set = {(inputs_dir / r).resolve() for r in r_rels}

    def _copy_or_link(src: str, dst: str) -> str:
        if os.name != "nt" and resample_abs_set:
            src_p = Path(src).resolve()
            if src_p not in resample_abs_set and ".ks-meta" not in src_p.parts:
                with suppress(OSError):
                    os.symlink(src_p, dst)
                    return dst
        return shutil.copy2(src, dst)

    shutil.copytree(inputs_dir, temp_inputs, symlinks=False, ignore=_KS_COPY_IGNORE, copy_function=_copy_or_link)
    from .credibility_checks import _chmod_writable_tree
    _chmod_writable_tree(temp_inputs)
    if source_dir is not None and source_dir.is_dir():
        _stage_workdir_overlay(source_dir, temp_root, copy_target_rel=workdir_copy_rel, copy_target_rels=workdir_copy_rels)
    temp_outputs.mkdir(parents=True, exist_ok=True)
    entry_rel = entrypoint_path.relative_to(outputs_root_src)
    for code_path in [entrypoint_path, *support_paths]:
        dest = temp_outputs / code_path.relative_to(outputs_root_src)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(code_path, dest)
    return temp_inputs, temp_outputs, str(entry_rel)


def permute_inputs_parallel(targets_and_seeds: list[tuple[str | Path, int]], *, force_duckdb: bool = False, max_workers: int | None = None, timeout_s: float = 60.0) -> list[str]:
    import time
    from .parallel_fork import run_parallel_readonly
    from .progress import emit_progress
    t0 = time.monotonic()
    items = [(str(t), int(s)) for t, s in targets_and_seeds]
    return run_parallel_readonly(items, lambda it: (_permute_input_inplace(Path(it[0]), seed=it[1], force_duckdb=force_duckdb), it[0])[1], max_workers=max_workers, timeout_s=timeout_s, on_progress=lambda d, n: emit_progress("l2_permute", f"行重排 ({d}/{n})", d, n, started_at=t0))
