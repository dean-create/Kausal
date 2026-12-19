"""script_preflight 数据输入暂存与抽样策略模块（纯标准库顶层导入）。

- 小表（<= 5,000 行且 <= 1 MiB）直接全量复制进沙箱，消除 200 行截断假阳性；
- 大面板表优先按探测到的实体键做整组分层抽样（保留完整实体时间序列并兼顾 0/1 处理/对照组）；
- 纯截面或超大文件回退至确定性截断抽样，严格不修改原始 inputs_dir。
"""
from __future__ import annotations

import csv
from pathlib import Path
import re
import shutil
from typing import Any

from .credibility_permute import (
    _delimited_spec_for_resampling,
    _excel_layout_from_meta,
    _read_temp_meta,
    _sync_temp_read_meta,
    _write_table_like,
)

_FULL_COPY_MAX_ROWS = 5000
_FULL_COPY_MAX_BYTES = 1024 * 1024
_MULTI_TABLE_MAX_BYTES = 16 * 1024 * 1024
_PANEL_SAMPLE_MAX_BYTES = 32 * 1024 * 1024

_KEY_COL_HINT_RE = re.compile(
    r"(?:^|_)(?:id|firm|stkcd|code|entity|city|prov|county|unit|panel|year|date|time|period|key)(?:$|_)|股票|企业|城市|省份|年份|代码",
    re.I,
)
_ENTITY_COL_HINT_RE = re.compile(
    r"(?:^|_)(?:id|firm|firmid|stkcd|stock|code|entity|company|comp|city|prov|province|county|region|state|country|unit|panel|indiv|person|pid|cid|gvkey|permno|cusip|isin|fips|iso|area|district|group)(?:$|_)|股票|证券|企业|公司|个体|城市|省份|地区|区县|国家|编号|代码",
    re.I,
)
_STRONG_ENTITY_HINT_RE = re.compile(
    r"(?:^|_)(?:id|firm|firmid|stkcd|stock|code|entity|company|unit|city|prov|province|county|country|state|pid|cid|gvkey|permno|cusip|isin|fips)(?:$|_)|股票|证券|企业|公司|个体|城市|省份|区县|编号|代码",
    re.I,
)
_TIME_COL_HINT_RE = re.compile(
    r"^(?:year|yr|month|mon|quarter|qtr|date|time|period|t|ym|yq|年份|年度|月份|季度|日期|时间|时期)$",
    re.I,
)
_TREAT_COL_HINT_RE = re.compile(
    r"(?:^|_)(?:treat|treated|treatment|did|post|policy|pilot|reform|event|adopt|exposed|d|w)(?:$|_)|处理|政策|试点|改革|实验",
    re.I,
)


def _count_rows_up_to(src: Path, limit: int) -> int | None:
    ext = src.suffix.lower()
    try:
        if ext in (".csv", ".tsv"):
            meta = _read_temp_meta(src) or {}
            enc, delim = _delimited_spec_for_resampling(src)
            header_rows = max(0, int(meta["headerRows"])) if meta.get("headerRows") is not None else 1
            footer_rows = max(0, int(meta["footerRows"])) if meta.get("footerRows") is not None else 0
            cap = header_rows + footer_rows + limit + 1
            total = 0
            with open(src, "r", encoding=enc, errors="replace", newline="") as fin:
                for _ in csv.reader(fin, delimiter=delim):
                    total += 1
                    if total >= cap:
                        return limit + 1
            return max(0, total - header_rows - footer_rows)
        if ext in (".parquet", ".pq"):
            import pyarrow.parquet as pq

            return int(pq.ParquetFile(src).metadata.num_rows)
        if ext == ".dta":
            import pyreadstat
            from .tables import _detect_dta_encoding, _pyreadstat_codec

            _, meta = pyreadstat.read_dta(str(src), metadataonly=True, encoding=_pyreadstat_codec(_detect_dta_encoding(src)))
            return int(meta.number_rows)
        if ext in (".sav", ".zsav"):
            import pyreadstat

            _, meta = pyreadstat.read_sav(str(src), metadataonly=True)
            return int(meta.number_rows)
        if ext == ".xlsx":
            import openpyxl

            chosen_sheet, header_rows, _name_row, footer_rows = _excel_layout_from_meta(src)
            wb = openpyxl.load_workbook(src, read_only=True, data_only=True)
            try:
                max_data = 0
                for sname in wb.sheetnames:
                    hr = header_rows if sname == chosen_sheet else 1
                    fr = footer_rows if sname == chosen_sheet else 0
                    cap = hr + fr + limit + 1
                    cnt = 0
                    for _ in wb[sname].iter_rows(values_only=True):
                        cnt += 1
                        if cnt >= cap:
                            return limit + 1
                    max_data = max(max_data, max(0, cnt - hr - fr))
                return max_data
            finally:
                wb.close()
    except Exception:
        return None
    return None


def _should_full_copy(
    src: Path,
    *,
    max_rows: int = _FULL_COPY_MAX_ROWS,
    max_bytes: int = _FULL_COPY_MAX_BYTES,
) -> bool:
    if max_rows <= 0 or max_bytes <= 0:
        return False
    try:
        if src.stat().st_size > max_bytes:
            return False
    except OSError:
        return False
    rows = _count_rows_up_to(src, max_rows)
    return rows is not None and rows <= max_rows


def _sample_csv_file(src: Path, dst: Path, sample_rows: int) -> None:
    meta = _read_temp_meta(src) or {}
    enc, delim = _delimited_spec_for_resampling(src)
    header_rows = max(0, int(meta["headerRows"])) if meta.get("headerRows") is not None else 1
    footer_rows = max(0, int(meta["footerRows"])) if meta.get("footerRows") is not None else 0
    dst.parent.mkdir(parents=True, exist_ok=True)
    with open(src, "r", encoding=enc, errors="replace", newline="") as fin:
        reader = csv.reader(fin, delimiter=delim)
        kept: list[list[str]] = []
        limit = header_rows + sample_rows
        for idx, row in enumerate(reader):
            if idx >= limit:
                break
            kept.append(row)
    if footer_rows > 0 and len(kept) > header_rows + footer_rows:
        kept = kept[: len(kept) - footer_rows]
    with open(dst, "w", encoding="utf-8", newline="") as fout:
        writer = csv.writer(fout, delimiter=delim, lineterminator="\n")
        writer.writerows(kept)
    _sync_temp_read_meta(dst, encoding="utf-8")


def _sample_parquet_file(src: Path, dst: Path, sample_rows: int) -> None:
    import pyarrow.parquet as pq

    dst.parent.mkdir(parents=True, exist_ok=True)
    pf = pq.ParquetFile(src)
    chunks = []
    remaining = sample_rows
    for rg in range(pf.num_row_groups):
        if remaining <= 0:
            break
        tbl = pf.read_row_group(rg)
        if len(tbl) > remaining:
            tbl = tbl.slice(0, remaining)
        chunks.append(tbl)
        remaining -= len(tbl)
    if chunks:
        import pyarrow as pa

        out_tbl = pa.concat_tables(chunks) if len(chunks) > 1 else chunks[0]
        pq.write_table(out_tbl, dst)
    else:
        shutil.copy2(src, dst)
    _sync_temp_read_meta(dst)


def _sample_xlsx_file(src: Path, dst: Path, sample_rows: int) -> None:
    import openpyxl

    dst.parent.mkdir(parents=True, exist_ok=True)
    chosen_sheet, header_rows, _name_row, footer_rows = _excel_layout_from_meta(src)
    wb_in = openpyxl.load_workbook(src, read_only=True, data_only=True)
    wb_out = openpyxl.Workbook()
    try:
        first = True
        for sheet_name in wb_in.sheetnames:
            ws_in = wb_in[sheet_name]
            ws_out = wb_out.active if first else wb_out.create_sheet(title=sheet_name)
            ws_out.title = sheet_name
            first = False
            limit = (header_rows if sheet_name == chosen_sheet else 1) + sample_rows
            for idx, row in enumerate(ws_in.iter_rows(values_only=True)):
                if idx >= limit:
                    break
                ws_out.append(list(row))
            if sheet_name == chosen_sheet and footer_rows > 0:
                for _ in range(footer_rows):
                    ws_out.append(["footer"])
        wb_out.save(dst)
    finally:
        wb_in.close()
        wb_out.close()
    _sync_temp_read_meta(dst)


def _sample_dta_file(src: Path, dst: Path, sample_rows: int) -> None:
    import pyreadstat
    from .tables import _detect_dta_encoding, _pyreadstat_codec

    dst.parent.mkdir(parents=True, exist_ok=True)
    enc = _detect_dta_encoding(src)
    df, _ = pyreadstat.read_dta(
        str(src),
        row_limit=sample_rows,
        encoding=_pyreadstat_codec(enc),
        apply_value_formats=False,
        formats_as_category=False,
    )
    _write_table_like(df, dst)


def _read_table_for_join(src: Path, *, max_bytes: int = _MULTI_TABLE_MAX_BYTES) -> Any | None:
    try:
        if src.stat().st_size > max_bytes:
            return None
    except OSError:
        return None
    meta = _read_temp_meta(src) or {}
    if (meta.get("headerRows") is not None and int(meta["headerRows"]) != 1) or (meta.get("footerRows") is not None and int(meta["footerRows"]) > 0):
        return None
    ext = src.suffix.lower()
    try:
        import pandas as pd

        if ext in (".csv", ".tsv"):
            enc, delim = _delimited_spec_for_resampling(src)
            return pd.read_csv(src, sep=delim, encoding=enc, dtype=str, keep_default_na=False)
        if ext in (".parquet", ".pq"):
            return pd.read_parquet(src)
        if ext == ".dta":
            import pyreadstat
            from .tables import _detect_dta_encoding, _pyreadstat_codec

            return pyreadstat.read_dta(str(src), encoding=_pyreadstat_codec(_detect_dta_encoding(src)), apply_value_formats=False, formats_as_category=False)[0]
        if ext == ".xlsx":
            import openpyxl

            wb = openpyxl.load_workbook(src, read_only=True, data_only=True)
            try:
                if len(wb.sheetnames) != 1:
                    return None
                first_row = next(wb[wb.sheetnames[0]].iter_rows(min_row=1, max_row=1, values_only=True), None)
            finally:
                wb.close()
            text_dtypes: dict[Any, Any] = {}
            for col_name in meta.get("textColumns") or ():
                if isinstance(col_name, str) and col_name:
                    text_dtypes[col_name] = str
            if first_row:
                for idx_raw in meta.get("textColumnIndexes") or ():
                    if type(idx_raw) is int and 0 <= idx_raw < len(first_row):
                        text_dtypes[idx_raw] = str
                        if first_row[idx_raw] is not None and str(first_row[idx_raw]):
                            text_dtypes[str(first_row[idx_raw])] = str
            return pd.read_excel(src, dtype=text_dtypes or None)
    except Exception:
        return None
    return None


def _write_sampled_df(df: Any, src: Path, dst: Path) -> None:
    ext = src.suffix.lower()
    dst.parent.mkdir(parents=True, exist_ok=True)
    if ext in (".csv", ".tsv"):
        _, delim = _delimited_spec_for_resampling(src)
        df.to_csv(dst, index=False, sep=delim, encoding="utf-8", lineterminator="\n")
        _sync_temp_read_meta(dst, encoding="utf-8")
        return
    if ext == ".xlsx" and not dst.exists():
        dst_meta = _read_temp_meta(dst) or {}
        explicit_sheet = dst_meta.get("sheet")
        if not (isinstance(explicit_sheet, str) and explicit_sheet.strip()):
            src_sheet, _, _, _ = _excel_layout_from_meta(src)
            df.to_excel(dst, sheet_name=src_sheet, index=False)
            _sync_temp_read_meta(dst)
            return
    _write_table_like(df, dst)


def _detect_panel_entity_col(df: Any, sample_rows: int) -> str | None:
    n_total = len(df)
    if n_total < 20:
        return None
    best: tuple[int, int, str] | None = None
    for raw_col in df.columns:
        col = str(raw_col)
        if _TIME_COL_HINT_RE.match(col.strip()) or not _ENTITY_COL_HINT_RE.search(col):
            continue
        ser = df[raw_col].iloc[:, 0] if getattr(df[raw_col], "ndim", 1) != 1 else df[raw_col]
        vals = ser.astype(str).str.strip()
        valid = ser.notna() & (vals != "")
        n_valid = int(valid.sum())
        if n_valid < 20:
            continue
        counts = vals[valid].value_counts()
        n_unique = int(len(counts))
        if n_unique < 3:
            continue
        avg_obs = n_valid / n_unique
        med_obs = float(counts.median())
        if avg_obs < 2.0 or med_obs < 2.0 or med_obs > max(sample_rows // 2, 1):
            continue
        strong = 1 if _STRONG_ENTITY_HINT_RE.search(col) else 0
        rank = (strong, n_unique, col)
        if best is None or rank[:2] > best[:2]:
            best = (strong, n_unique, raw_col)
    return best[2] if best is not None else None


def _to_binary_vals(ser: Any) -> list[int | None] | None:
    vals = ser.iloc[:, 0] if getattr(ser, "ndim", 1) != 1 else ser
    seen: set[int] = set()
    out: list[int | None] = []
    for item in vals.tolist():
        if item is None:
            out.append(None)
        elif isinstance(item, bool):
            b = 1 if item else 0
            seen.add(b)
            out.append(b)
        elif isinstance(item, (int, float)):
            if item != item:
                out.append(None)
            elif item in (0, 0.0, 1, 1.0):
                b = int(item)
                seen.add(b)
                out.append(b)
            else:
                return None
        else:
            s = str(item).strip().lower()
            if s in ("", "na", "nan", "null", "none"):
                out.append(None)
            elif s in ("0", "0.0", "false"):
                seen.add(0)
                out.append(0)
            elif s in ("1", "1.0", "true"):
                seen.add(1)
                out.append(1)
            else:
                return None
    return out if seen == {0, 1} else None


def _detect_binary_treatment_col(df: Any, entity_col: Any) -> tuple[Any, list[int | None]] | None:
    cols = [c for c in df.columns if c != entity_col and not _TIME_COL_HINT_RE.match(str(c).strip())]
    ordered = sorted(cols, key=lambda c: (0 if _TREAT_COL_HINT_RE.search(str(c)) else 1, str(c)))
    for col in ordered:
        bvals = _to_binary_vals(df[col])
        if bvals is not None:
            return col, bvals
    return None


def _sample_panel_df(df: Any, sample_rows: int) -> Any | None:
    """按实体整组分层抽样大面板表，保留完整实体时间序列并兼顾处理/对照队列。"""
    entity_col = _detect_panel_entity_col(df, sample_rows)
    if entity_col is None:
        return None
    ser = df[entity_col].iloc[:, 0] if getattr(df[entity_col], "ndim", 1) != 1 else df[entity_col]
    ent_strs = ser.astype(str).str.strip().tolist()
    valid_flags = ser.notna().tolist()

    groups: dict[str, list[int]] = {}
    for pos, (val, ok) in enumerate(zip(ent_strs, valid_flags)):
        if ok and val != "":
            groups.setdefault(val, []).append(pos)
    if len(groups) < 3:
        return None

    treat_info = _detect_binary_treatment_col(df, entity_col)
    buckets: list[list[str]] = []
    if treat_info is not None:
        _, bvals = treat_info
        strata: dict[tuple[int, int], list[str]] = {}
        for ent, idxs in groups.items():
            t_seq = [bvals[i] for i in idxs if bvals[i] is not None]
            has_zero = 0 in t_seq
            has_one = 1 in t_seq
            if not has_one:
                key = (0, 0)  # never-treated control
            elif has_zero:
                first_one = next((pos for pos, v in enumerate(t_seq) if v == 1), 0)
                key = (1, first_one)  # switcher cohort (staggered DID)
            else:
                key = (2, 0)  # always-treated
            strata.setdefault(key, []).append(ent)
        for sk in sorted(strata.keys()):
            buckets.append(strata[sk])
    else:
        ent_list = list(groups.keys())
        n_ent = len(ent_list)
        step = max(1, n_ent // max(sample_rows // 2, 1))
        spaced = ent_list[::step]
        seen_e = set(spaced)
        buckets.append(spaced + [e for e in ent_list if e not in seen_e])

    picked_entities: list[str] = []
    picked_rows = 0
    cursors = [0] * len(buckets)
    active = True
    while active and picked_rows < sample_rows:
        active = False
        for bi, ents in enumerate(buckets):
            while cursors[bi] < len(ents):
                cand = ents[cursors[bi]]
                cursors[bi] += 1
                g_len = len(groups[cand])
                if picked_rows + g_len <= sample_rows:
                    picked_entities.append(cand)
                    picked_rows += g_len
                    active = True
                    break
            if picked_rows >= sample_rows:
                break

    if len(picked_entities) < 2:
        return None
    selected_pos: list[int] = []
    for ent in picked_entities:
        selected_pos.extend(groups[ent])
    selected_pos.sort()
    return df.iloc[selected_pos]


def _sample_data_file(
    src: Path,
    dst: Path,
    sample_rows: int,
    *,
    full_copy_max_rows: int = _FULL_COPY_MAX_ROWS,
    full_copy_max_bytes: int = _FULL_COPY_MAX_BYTES,
) -> bool:
    """暂存单数据表；小表全量复制返回 False，抽样返回 True。"""
    if _should_full_copy(src, max_rows=full_copy_max_rows, max_bytes=full_copy_max_bytes):
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        return False

    ext = src.suffix.lower()
    try:
        panel_df = _read_table_for_join(src, max_bytes=_PANEL_SAMPLE_MAX_BYTES)
        if panel_df is not None:
            sampled_panel = _sample_panel_df(panel_df, sample_rows)
            if sampled_panel is not None:
                _write_sampled_df(sampled_panel, src, dst)
                return True
    except Exception:
        pass

    try:
        if ext in (".csv", ".tsv"):
            _sample_csv_file(src, dst, sample_rows)
            return True
        if ext in (".parquet", ".pq"):
            _sample_parquet_file(src, dst, sample_rows)
            return True
        if ext == ".xlsx":
            _sample_xlsx_file(src, dst, sample_rows)
            return True
        if ext == ".dta":
            _sample_dta_file(src, dst, sample_rows)
            return True
    except Exception:
        pass
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    return False


def _norm_key_series(df: Any, cols: tuple[str, ...]) -> tuple[Any, Any]:
    sers = [df[c].iloc[:, 0] if getattr(df[c], "ndim", 1) != 1 else df[c] for c in cols]
    vals = [s.astype(str).str.strip().str.replace(r"\.0$", "", regex=True) for s in sers]
    valid = sers[0].notna() & (vals[0] != "")
    joined = vals[0]
    for s, v in zip(sers[1:], vals[1:]):
        valid = valid & s.notna() & (v != "")
        joined = joined + "\x1f" + v
    return joined, valid


def _key_intersection(loaded: list[tuple[Path, Path, Any | None]], t_idxs: list[int], cols: tuple[str, ...]) -> set[str]:
    inter: set[str] | None = None
    for ti in t_idxs:
        vals, mask = _norm_key_series(loaded[ti][2], cols)
        cur = set(vals[mask].tolist())
        inter = cur if inter is None else (inter & cur)
        if not inter:
            return set()
    return inter or set()


def _stage_multi_table_inputs(data_files: list[tuple[Path, Path]], sample_rows: int) -> bool:
    if all(_should_full_copy(src) for src, _ in data_files):
        for src, dst in data_files:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        return False

    loaded: list[tuple[Path, Path, Any | None]] = [(src, dst, _read_table_for_join(src)) for src, dst in data_files]
    valid_idxs = [i for i, (_, _, df) in enumerate(loaded) if df is not None]
    max_out = max(sample_rows * 4, 2000)

    def _copy_or_sample(src: Path, dst: Path) -> bool:
        try:
            if src.stat().st_size <= _MULTI_TABLE_MAX_BYTES:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                return False
        except OSError:
            pass
        return _sample_data_file(src, dst, max_out)

    if len(valid_idxs) < 2 or all(len(loaded[i][2]) <= sample_rows for i in valid_idxs):
        subsampled = False
        for src, dst, _ in loaded:
            subsampled = _copy_or_sample(src, dst) or subsampled
        return subsampled

    col_tables: dict[str, list[int]] = {}
    for i in valid_idxs:
        for col in loaded[i][2].columns:
            col_tables.setdefault(str(col), []).append(i)
    shared = sorted((c for c, idxs in col_tables.items() if len(idxs) >= 2), key=lambda c: (-len(col_tables[c]), 0 if _KEY_COL_HINT_RE.search(c) else 1, c))

    candidates: list[tuple[tuple[str, ...], list[int]]] = []
    if len(shared) >= 2:
        top_t = col_tables[shared[0]]
        top_cols = [c for c in shared if col_tables[c] == top_t][:4]
        candidates.extend(((top_cols[a], top_cols[b]), top_t) for a in range(len(top_cols)) for b in range(a + 1, len(top_cols)))
    candidates.extend(((c,), col_tables[c]) for c in shared)

    anchor_cols: tuple[str, ...] | None = None
    anchor_tables: list[int] = []
    common_keys: set[str] = set()
    for cols, t_idxs in candidates:
        inter = _key_intersection(loaded, t_idxs, cols)
        if inter:
            anchor_cols, anchor_tables, common_keys = cols, t_idxs, inter
            break

    if anchor_cols is None or not common_keys:
        subsampled = False
        for src, dst, _ in loaded:
            subsampled = _copy_or_sample(src, dst) or subsampled
        return subsampled

    p_df = loaded[anchor_tables[0]][2]
    p_vals, p_mask = _norm_key_series(p_df, anchor_cols)
    p_matched = p_df.loc[p_mask & p_vals.isin(common_keys)]
    p_hits = _sample_panel_df(p_matched, sample_rows)
    if p_hits is None:
        p_hits = p_matched.head(sample_rows)
    pk_vals, pk_mask = _norm_key_series(p_hits, anchor_cols)
    picked_keys = set(pk_vals[pk_mask].tolist())
    sampled: dict[int, Any] = {anchor_tables[0]: p_hits}
    for ti in anchor_tables[1:]:
        df_i = loaded[ti][2]
        vals_i, mask_i = _norm_key_series(df_i, anchor_cols)
        hits_i = df_i.loc[mask_i & vals_i.isin(picked_keys)].head(max_out)
        sampled[ti] = hits_i if len(hits_i) > 0 else df_i.head(max_out)

    subsampled = any(len(sampled[ti]) < len(loaded[ti][2]) for ti in sampled)
    for i, (src, dst, df_i) in enumerate(loaded):
        if i in sampled:
            _write_sampled_df(sampled[i], src, dst)
            continue
        if df_i is None:
            subsampled = _copy_or_sample(src, dst) or subsampled
            continue
        matched = None
        for other_df in sampled.values():
            overlap = sorted((str(c) for c in df_i.columns if str(c) in other_df.columns), key=lambda c: (0 if _KEY_COL_HINT_RE.search(c) else 1, c))
            for oc in overlap:
                o_vals, o_mask = _norm_key_series(other_df, (oc,))
                vals_i, mask_i = _norm_key_series(df_i, (oc,))
                hits_i = df_i.loc[mask_i & vals_i.isin(set(o_vals[o_mask].tolist()))].head(max_out)
                if len(hits_i) > 0:
                    matched = hits_i
                    break
            if matched is not None:
                break
        if matched is not None:
            _write_sampled_df(matched, src, dst)
            subsampled = subsampled or (len(matched) < len(df_i))
        else:
            subsampled = _copy_or_sample(src, dst) or subsampled
    return subsampled
