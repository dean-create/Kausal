"""L3 蒙特卡洛面板/聚类块自举规划与唯一实体 ID 重写（纯标准库顶层导入）。"""
from __future__ import annotations

import math
import random
import re
from typing import Any

_TIME_COL_RE = re.compile(
    r"^(?:year|yr|fyear|fiscal_year|cal_year|accper|wave|yq|year_qtr|year_month|time_id|period_id|quarter_id|month_id|t|time|period|date|month|quarter|ym|qtr|年份|年度|时间|期数|报告期)$",
    re.I,
)
_TREAT_INDICATOR_RE = re.compile(r"^(?:treat|treated|treatment|post|did|after|policy|treated_post|treat_post)$", re.I)
_INT_TOKEN_RE = re.compile(r"^[+-]?(?:0|[1-9]\d*)$")
_FLOAT_INT_TOKEN_RE = re.compile(r"^[+-]?(?:0|[1-9]\d*)\.\d+$")
_CSV_NA_TOKENS = frozenset({"", "NA", "N/A", "n/a", "#N/A", "NULL", "null", "nan", "NaN"})
_MAX_SAFE_INT_OFFSET = 2**52
_INT64_MIN = -(2**63)
_INT64_MAX = 2**63 - 1
_UINT64_MAX = 2**64 - 1


def _normalize_col_list(raw: Any) -> list[str]:
    items = [raw] if isinstance(raw, str) else (list(raw) if isinstance(raw, (list, tuple)) else [])
    out: list[str] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if not name or (name.startswith("(") and name.endswith(")")) or name in seen:
            continue
        seen.add(name)
        out.append(name)
    return out


def _select_panel_columns(
    col_names: list[str],
    n_rows: int,
    orig_doc: dict[str, Any],
    flow_doc: dict[str, Any] | None,
    req: dict[str, Any],
    get_card: Any,
) -> tuple[str | None, list[str], dict[str, int], set[str]]:
    valid_cols = {c for c in col_names if c}
    card_cache: dict[str, int] = {}

    def _eligible(raw_cols: list[str]) -> list[str]:
        kept: list[str] = []
        seen: set[str] = set()
        for c in raw_cols:
            if c in seen or c not in valid_cols or _TIME_COL_RE.match(c) or _TREAT_INDICATOR_RE.match(c):
                continue
            seen.add(c)
            if c not in card_cache:
                card_cache[c] = int(get_card(c))
            if 3 <= card_cache[c] < n_rows:
                kept.append(c)
        return kept

    clusters_obj = orig_doc.get("clusters") if isinstance(orig_doc.get("clusters"), dict) else {}
    t1 = _eligible(
        _normalize_col_list(clusters_obj.get("variables"))
        + _normalize_col_list(req.get("clusterColumns"))
        + _normalize_col_list(req.get("clusterBy"))
    )
    t2 = _eligible(_normalize_col_list(orig_doc.get("fixed_effects")) + _normalize_col_list(req.get("fixedEffects")))
    kc = flow_doc.get("keyCheck") if isinstance(flow_doc, dict) and isinstance(flow_doc.get("keyCheck"), dict) else {}
    key_cols = _eligible(_normalize_col_list(kc.get("key")))
    asamp = orig_doc.get("analysis_sample") if isinstance(orig_doc.get("analysis_sample"), dict) else {}
    id_cols = _eligible(_normalize_col_list(asamp.get("identity_columns")))

    if t1:
        block_col = min(t1, key=lambda c: card_cache[c])
    elif t2:
        block_col = max(t2, key=lambda c: card_cache[c])
    elif key_cols:
        block_col = key_cols[0]
    elif id_cols:
        block_col = max(id_cols, key=lambda c: card_cache[c])
    else:
        return None, [], {}, set()

    finer_candidates = (set(t1) - {block_col}) | set(t2) | set(key_cols) | set(id_cols)
    rewrite_cols: list[str] = []
    for c in [block_col, *t1, *t2, *key_cols, *id_cols]:
        if c not in rewrite_cols:
            rewrite_cols.append(c)
    return block_col, rewrite_cols, card_cache, finer_candidates


def _is_nested_in_groups(groups: list[list[int]], get_val: Any) -> bool:
    seen_group: dict[Any, int] = {}
    for g_idx, rows in enumerate(groups):
        for r_i in rows:
            val = get_val(r_i)
            if val is None:
                continue
            prev = seen_group.get(val)
            if prev is not None and prev != g_idx:
                return False
            seen_group[val] = g_idx
    return True


def _csv_cell_val(row: list[str], idx: int) -> str | None:
    if idx >= len(row):
        return None
    s = row[idx].strip()
    return None if s in _CSV_NA_TOKENS else s


def build_csv_block_plan(
    csv_head: list[list[str]] | None,
    csv_rows: list[list[str]],
    meta: dict[str, Any],
    orig_doc: dict[str, Any],
    flow_doc: dict[str, Any] | None,
    req: dict[str, Any],
) -> dict[str, Any] | None:
    if not csv_head or len(csv_rows) < 2:
        return None
    header_rows = len(csv_head)
    raw_nr = meta.get("nameRow")
    name_row = max(1, min(header_rows, int(raw_nr))) if raw_nr is not None else 1
    col_names = [str(c).strip() for c in csv_head[name_row - 1]]
    col_to_idx: dict[str, int] = {}
    for idx, cname in enumerate(col_names):
        if cname and cname not in col_to_idx:
            col_to_idx[cname] = idx

    def _card(col: str) -> int:
        j = col_to_idx[col]
        return len({v for r in csv_rows if (v := _csv_cell_val(r, j)) is not None})

    block_col, rewrite_cols, card_cache, finer_candidates = _select_panel_columns(
        col_names, len(csv_rows), orig_doc, flow_doc, req, _card
    )
    if block_col is None:
        return None

    b_idx = col_to_idx[block_col]
    by_key: dict[str, list[int]] = {}
    groups: list[list[int]] = []
    for r_i, row in enumerate(csv_rows):
        v = _csv_cell_val(row, b_idx)
        if v is None:
            groups.append([r_i])
        elif v in by_key:
            by_key[v].append(r_i)
        else:
            grp = [r_i]
            by_key[v] = grp
            groups.append(grp)
    if len(groups) < 3:
        return None

    block_card = card_cache.get(block_col, len(by_key))
    rewrites: list[dict[str, Any]] = []
    for col in rewrite_cols:
        j = col_to_idx[col]
        vals = [v for r in csv_rows if (v := _csv_cell_val(r, j)) is not None]
        nested = (col == block_col) or _is_nested_in_groups(
            groups, lambda r_i, c_j=j: _csv_cell_val(csv_rows[r_i], c_j)
        )
        if col != block_col and not nested:
            if not (col in finer_candidates and card_cache.get(col, 0) > block_card):
                continue
        if vals and all(_INT_TOKEN_RE.match(v) for v in vals):
            ints = [int(v) for v in vals]
            min_v, max_v = min(ints), max(ints)
            rewrites.append(
                {
                    "col": col, "idx": j, "kind": "int", "min": min_v, "max": max_v,
                    "span": (max_v - min_v) + 1, "nested": nested, "existing": frozenset(ints),
                    "unsigned": min_v >= 0 and max_v > _INT64_MAX,
                }
            )
        elif vals and all(_INT_TOKEN_RE.match(v) or _FLOAT_INT_TOKEN_RE.match(v) for v in vals) and all(
            math.isfinite(float(v)) and float(v).is_integer() and abs(float(v)) <= _MAX_SAFE_INT_OFFSET for v in vals
        ):
            ints = [int(float(v)) for v in vals]
            min_v, max_v = min(ints), max(ints)
            rewrites.append(
                {
                    "col": col, "idx": j, "kind": "float_int", "min": min_v, "max": max_v,
                    "span": (max_v - min_v) + 1, "nested": nested, "existing": frozenset(ints), "unsigned": False,
                }
            )
        else:
            rewrites.append({"col": col, "idx": j, "kind": "str", "existing": frozenset(vals), "nested": nested})
    return {"mode": "csv", "blockCol": block_col, "groups": groups, "rewrites": rewrites}


def _is_df_missing(v: Any, pd: Any, np: Any) -> bool:
    if v is None:
        return True
    if isinstance(v, str):
        return v.strip() == ""
    try:
        res = pd.isna(v)
        return bool(res) if isinstance(res, (bool, np.bool_)) else False
    except (TypeError, ValueError):
        return False


def build_df_block_plan(
    df: Any,
    orig_doc: dict[str, Any],
    flow_doc: dict[str, Any] | None,
    req: dict[str, Any],
) -> dict[str, Any] | None:
    import numpy as np
    import pandas as pd

    if df is None or len(df) < 2:
        return None
    col_names = [str(c) for c in df.columns]

    def _card(col: str) -> int:
        return len({v for v in df[col].tolist() if not _is_df_missing(v, pd, np)})

    block_col, rewrite_cols, card_cache, finer_candidates = _select_panel_columns(
        col_names, len(df), orig_doc, flow_doc, req, _card
    )
    if block_col is None:
        return None

    by_key: dict[Any, list[int]] = {}
    groups: list[list[int]] = []
    for r_i, v in enumerate(df[block_col].tolist()):
        if _is_df_missing(v, pd, np):
            groups.append([r_i])
        elif v in by_key:
            by_key[v].append(r_i)
        else:
            grp = [r_i]
            by_key[v] = grp
            groups.append(grp)
    if len(groups) < 3:
        return None

    block_card = card_cache.get(block_col, len(by_key))
    rewrites: list[dict[str, Any]] = []
    for col in rewrite_cols:
        ser = df[col]
        dtype = ser.dtype
        vals_list = ser.tolist()
        non_na = [v for v in vals_list if not _is_df_missing(v, pd, np)]
        nested = (col == block_col) or _is_nested_in_groups(
            groups, lambda r_i, vl=vals_list: None if _is_df_missing(vl[r_i], pd, np) else vl[r_i]
        )
        if col != block_col and not nested:
            if not (col in finer_candidates and card_cache.get(col, 0) > block_card):
                continue
        is_int_dtype = pd.api.types.is_integer_dtype(dtype) and not pd.api.types.is_bool_dtype(dtype)
        is_unsigned = pd.api.types.is_unsigned_integer_dtype(dtype)
        if non_na and (is_int_dtype or (dtype == object and all(type(v) is int for v in non_na))):
            ints = [int(v) for v in non_na]
            min_v, max_v = min(ints), max(ints)
            rewrites.append(
                {
                    "col": col, "kind": "int", "min": min_v, "max": max_v,
                    "span": (max_v - min_v) + 1, "nested": nested, "vals": vals_list,
                    "existing": frozenset(ints), "unsigned": bool(is_unsigned or (min_v >= 0 and max_v > _INT64_MAX)),
                }
            )
        elif non_na and pd.api.types.is_float_dtype(dtype) and all(
            math.isfinite(float(v)) and float(v).is_integer() and abs(float(v)) <= _MAX_SAFE_INT_OFFSET for v in non_na
        ):
            ints = [int(float(v)) for v in non_na]
            min_v, max_v = min(ints), max(ints)
            rewrites.append(
                {
                    "col": col, "kind": "float_int", "min": min_v, "max": max_v,
                    "span": (max_v - min_v) + 1, "nested": nested, "vals": vals_list,
                    "existing": frozenset(ints), "unsigned": False,
                }
            )
        else:
            rewrites.append(
                {"col": col, "kind": "str", "existing": frozenset(str(v) for v in non_na), "nested": nested, "vals": vals_list}
            )
    return {"mode": "df", "blockCol": block_col, "groups": groups, "rewrites": rewrites}


def _make_rewrite_state(rewrites: list[dict[str, Any]], max_occ: int) -> list[dict[str, Any]]:
    states: list[dict[str, Any]] = []
    for spec in rewrites:
        if spec["kind"] == "str":
            states.append({"spec": spec, "map": {}, "used": set()})
        else:
            unsigned = bool(spec.get("unsigned"))
            lo = 0 if unsigned else _INT64_MIN
            hi = _UINT64_MAX if unsigned else _INT64_MAX
            safe_hi = min(_MAX_SAFE_INT_OFFSET, hi)
            use_dense = (not spec["nested"]) or (spec["max"] + max_occ * spec["span"] > safe_hi) or (spec["min"] < -_MAX_SAFE_INT_OFFSET)
            if spec["max"] < 2**62 and spec["max"] + 1 <= hi:
                step, next_id = 1, spec["max"] + 1
            elif spec["min"] > -(2**62) and spec["min"] - 1 >= lo:
                step, next_id = -1, spec["min"] - 1
            else:
                step, next_id = 1, 0
            states.append({"spec": spec, "use_dense": use_dense, "map": {}, "used": set(), "next_id": next_id, "step": step, "lo": lo, "hi": hi})
    return states


def _rewrite_id(st: dict[str, Any], orig: Any, draw_idx: int, occ: int, *, as_csv: bool) -> Any:
    spec = st["spec"]
    kind = spec["kind"]
    if kind == "str":
        s_orig = str(orig)
        key = (draw_idx, s_orig)
        cached = st["map"].get(key)
        if cached is not None:
            return cached
        cand = f"{s_orig}__b{draw_idx}"
        while cand in spec["existing"] or cand in st["used"]:
            cand += "_"
        st["used"].add(cand)
        st["map"][key] = cand
        return cand
    orig_int = int(float(orig)) if kind == "float_int" else int(orig)
    if not st["use_dense"]:
        new_int = orig_int + occ * spec["span"]
    else:
        key_i = (draw_idx, orig_int)
        cached_i = st["map"].get(key_i)
        if cached_i is not None:
            new_int = cached_i
        else:
            cand_i = st["next_id"]
            existing = spec.get("existing", frozenset())
            used = st["used"]
            lo, hi, step = st["lo"], st["hi"], st["step"]
            while cand_i in existing or cand_i in used or cand_i < lo or cand_i > hi:
                cand_i += step
                if cand_i > hi:
                    cand_i = 0
                elif cand_i < lo:
                    cand_i = 0
                    step = 1
                    st["step"] = 1
            new_int = cand_i
            used.add(new_int)
            st["next_id"] = new_int + step
            st["map"][key_i] = new_int
    if as_csv:
        return f"{new_int}.0" if kind == "float_int" else str(new_int)
    return float(new_int) if kind == "float_int" else new_int


def _draw_groups(g_count: int, rng: random.Random) -> tuple[list[int], list[int]]:
    drawn = [rng.randrange(g_count) for _ in range(g_count)]
    occ_counts: dict[int, int] = {}
    draw_occs: list[int] = []
    for g_idx in drawn:
        occ = occ_counts.get(g_idx, 0)
        occ_counts[g_idx] = occ + 1
        draw_occs.append(occ)
    return drawn, draw_occs


def sample_csv_block(
    csv_rows: list[list[str]],
    plan: dict[str, Any],
    rng: random.Random,
    *,
    out_draw_maps: list[dict[str, dict[str, str]]] | None = None,
) -> list[list[str]]:
    groups: list[list[int]] = plan["groups"]
    drawn, draw_occs = _draw_groups(len(groups), rng)
    states = _make_rewrite_state(plan["rewrites"], max(draw_occs, default=0))
    sampled: list[list[str]] = []
    for draw_idx, (g_idx, occ) in enumerate(zip(drawn, draw_occs)):
        if occ == 0:
            sampled.extend(csv_rows[r_i] for r_i in groups[g_idx])
        else:
            draw_map: dict[str, dict[str, str]] = {}
            for r_i in groups[g_idx]:
                row_copy = list(csv_rows[r_i])
                for st in states:
                    j = st["spec"]["idx"]
                    val = _csv_cell_val(row_copy, j)
                    if val is not None:
                        new_val = _rewrite_id(st, val, draw_idx, occ, as_csv=True)
                        row_copy[j] = new_val
                        if out_draw_maps is not None:
                            draw_map.setdefault(st["spec"]["col"], {})[val] = new_val
                sampled.append(row_copy)
            if out_draw_maps is not None and draw_map:
                out_draw_maps.append(draw_map)
    return sampled


def sample_df_block(
    df: Any,
    plan: dict[str, Any],
    rng: random.Random,
    *,
    out_draw_maps: list[dict[str, dict[Any, Any]]] | None = None,
) -> Any:
    import numpy as np
    import pandas as pd

    groups: list[list[int]] = plan["groups"]
    drawn, draw_occs = _draw_groups(len(groups), rng)
    states = _make_rewrite_state(plan["rewrites"], max(draw_occs, default=0))

    row_indices: list[int] = []
    col_out: list[list[Any]] = [[] for _ in states]
    for draw_idx, (g_idx, occ) in enumerate(zip(drawn, draw_occs)):
        draw_map: dict[str, dict[Any, Any]] = {}
        for r_i in groups[g_idx]:
            row_indices.append(r_i)
            for s_i, st in enumerate(states):
                orig = st["spec"]["vals"][r_i]
                if _is_df_missing(orig, pd, np):
                    col_out[s_i].append(None)
                elif occ == 0:
                    col_out[s_i].append(str(orig) if st["spec"]["kind"] == "str" else orig)
                else:
                    new_val = _rewrite_id(st, orig, draw_idx, occ, as_csv=False)
                    col_out[s_i].append(new_val)
                    if out_draw_maps is not None:
                        draw_map.setdefault(st["spec"]["col"], {})[orig] = new_val
        if out_draw_maps is not None and draw_map:
            out_draw_maps.append(draw_map)

    boot_df = df.iloc[row_indices].copy().reset_index(drop=True)
    for s_i, st in enumerate(states):
        col = st["spec"]["col"]
        kind = st["spec"]["kind"]
        orig_dtype = boot_df[col].dtype
        is_ext = isinstance(orig_dtype, pd.api.extensions.ExtensionDtype)
        vals = col_out[s_i]
        if kind == "str":
            target_dtype = orig_dtype if isinstance(orig_dtype, pd.StringDtype) else object
            boot_df[col] = pd.Series(vals, dtype=target_dtype)
        elif kind == "int":
            has_na = any(v is None for v in vals)
            unsigned = bool(st["spec"].get("unsigned"))
            if unsigned:
                target_dtype = "UInt64" if (has_na or is_ext) else "uint64"
            else:
                target_dtype = "Int64" if (has_na or is_ext) else "int64"
            boot_df[col] = pd.Series(vals, dtype=target_dtype)
        else:
            target_dtype = "Float64" if is_ext else "float64"
            boot_df[col] = pd.Series(vals, dtype=target_dtype)
    return boot_df


def _norm_lookup_key(val: Any) -> str:
    if isinstance(val, float) and math.isfinite(val) and val.is_integer():
        return str(int(val))
    return str(val).strip()


def sync_aux_csv_rows(
    aux_head: list[list[str]],
    aux_rows: list[list[str]],
    aux_meta: dict[str, Any],
    draw_maps: list[dict[str, dict[Any, Any]]],
) -> list[list[str]] | None:
    if not aux_head or not aux_rows or not draw_maps:
        return None
    raw_nr = aux_meta.get("nameRow")
    nr = max(1, min(len(aux_head), int(raw_nr))) if raw_nr is not None else 1
    col_to_idx = {str(c).strip(): i for i, c in enumerate(aux_head[nr - 1]) if str(c).strip()}
    rewritten_cols = {col for dm in draw_maps for col in dm}
    shared = [c for c in rewritten_cols if c in col_to_idx]
    if not shared:
        return None
    cloned: list[list[str]] = []
    for dm in draw_maps:
        active = [(c, col_to_idx[c], {_norm_lookup_key(k): str(v) for k, v in dm[c].items()}) for c in shared if c in dm and dm[c]]
        if not active:
            continue
        for row in aux_rows:
            matched = True
            updates: list[tuple[int, str]] = []
            for _, idx, kmap in active:
                cell = _csv_cell_val(row, idx)
                if cell is None:
                    matched = False
                    break
                nk = _norm_lookup_key(cell)
                if nk not in kmap:
                    matched = False
                    break
                updates.append((idx, kmap[nk]))
            if matched and updates:
                rc = list(row)
                for idx, nv in updates:
                    rc[idx] = nv
                cloned.append(rc)
    return [*aux_rows, *cloned] if cloned else None


def sync_aux_df(aux_df: Any, draw_maps: list[dict[str, dict[Any, Any]]]) -> Any | None:
    import numpy as np
    import pandas as pd

    if aux_df is None or len(aux_df) == 0 or not draw_maps:
        return None
    col_set = {str(c) for c in aux_df.columns}
    rewritten_cols = {col for dm in draw_maps for col in dm}
    shared = [c for c in rewritten_cols if c in col_set]
    if not shared:
        return None
    orig_vals = {c: aux_df[c].tolist() for c in shared}
    cloned_idx: list[int] = []
    cloned_cols: dict[str, list[Any]] = {c: [] for c in shared}
    for dm in draw_maps:
        active = [(c, {_norm_lookup_key(k): v for k, v in dm[c].items()}) for c in shared if c in dm and dm[c]]
        if not active:
            continue
        active_map = dict(active)
        for r_i in range(len(aux_df)):
            matched = True
            row_updates: dict[str, Any] = {}
            for c, kmap in active:
                val = orig_vals[c][r_i]
                if _is_df_missing(val, pd, np):
                    matched = False
                    break
                nk = _norm_lookup_key(val)
                if nk not in kmap:
                    matched = False
                    break
                row_updates[c] = kmap[nk]
            if matched and row_updates:
                cloned_idx.append(r_i)
                for c in shared:
                    cloned_cols[c].append(row_updates[c] if c in active_map else orig_vals[c][r_i])
    if not cloned_idx:
        return None
    extra_df = aux_df.iloc[cloned_idx].copy().reset_index(drop=True)
    for c in shared:
        orig_dtype = aux_df[c].dtype
        vals = cloned_cols[c]
        if pd.api.types.is_integer_dtype(orig_dtype) and not pd.api.types.is_bool_dtype(orig_dtype):
            try:
                extra_df[c] = pd.Series([int(float(v)) for v in vals], dtype=orig_dtype)
            except (TypeError, ValueError):
                extra_df[c] = pd.Series([str(v) for v in vals], dtype=object)
        elif pd.api.types.is_float_dtype(orig_dtype):
            try:
                extra_df[c] = pd.Series([float(v) for v in vals], dtype=orig_dtype)
            except (TypeError, ValueError):
                extra_df[c] = pd.Series([str(v) for v in vals], dtype=object)
        else:
            target_dtype = orig_dtype if isinstance(orig_dtype, pd.StringDtype) else object
            extra_df[c] = pd.Series([str(v) for v in vals], dtype=target_dtype)
    return pd.concat([aux_df, extra_df], ignore_index=True)
