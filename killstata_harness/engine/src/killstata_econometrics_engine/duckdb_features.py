"""基于 DuckDB 的大面板特征工程算子（内存有界 512MB、严格标识符转义、与 pandas 数值误差 < 1e-12）。"""
from __future__ import annotations

from collections.abc import Sequence
from contextlib import suppress
from typing import Any, Literal

from .errors import EngineError

DUCKDB_MEMORY_LIMIT = "512MB"
DUCKDB_AUTO_THRESHOLD = 100_000


def quote_ident(name: str) -> str:
    """严格 DuckDB SQL 双引号标识符转义（防 SQL 注入）。"""
    if not isinstance(name, str) or not name:
        raise EngineError("INVALID_ARGUMENT", "SQL 标识符必须是非空字符串。")
    if "\x00" in name:
        raise EngineError("INVALID_ARGUMENT", "SQL 标识符不能包含 NUL 字符。")
    return '"' + name.replace('"', '""') + '"'


def _open_duckdb() -> Any:
    import duckdb

    con = duckdb.connect(":memory:")
    con.execute(f"SET memory_limit = '{DUCKDB_MEMORY_LIMIT}'")
    con.execute("SET preserve_insertion_order = true")
    return con


def _clean_double_expr(col_ident: str) -> str:
    """将 float NaN 统一为 SQL NULL，保证 DuckDB 聚合/分位与 pandas skipna 语义一致。"""
    return f"CASE WHEN isnan(CAST({col_ident} AS DOUBLE)) THEN NULL ELSE CAST({col_ident} AS DOUBLE) END"


def _prep_key_series(df: Any, cols: Sequence[str]) -> dict[str, Any]:
    """构建仅含所需列与 __ks_rid__ 的轻量注册表。"""
    import numpy as np

    data: dict[str, Any] = {"__ks_rid__": np.arange(len(df), dtype=np.int64)}
    for col in cols:
        if col not in data:
            data[col] = df[col].to_numpy()
    return data


def _partition_clause(by_cols: Sequence[str]) -> str:
    if not by_cols:
        return ""
    return "PARTITION BY " + ", ".join(quote_ident(c) for c in by_cols)


def _duckdb_shift_cols(
    df: Any,
    cols: list[str],
    periods: int,
    *,
    direction: Literal["lag", "lead"],
    by_cols: list[str],
    time_col: str | None,
    gap_aware: bool,
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    n = len(df)
    if n == 0:
        return {c: pd.Series([], index=df.index, dtype="float64") for c in cols}

    needed: list[str] = list(dict.fromkeys([*by_cols, *([time_col] if time_col else []), *cols]))
    reg_df = pd.DataFrame(_prep_key_series(df, needed))
    con = _open_duckdb()
    try:
        con.register("__ks_src__", reg_df)
        out_cols: dict[str, pd.Series] = {}

        if gap_aware and time_col is not None:
            t_q = quote_ident(time_col)
            offset = -int(periods) if direction == "lag" else int(periods)
            join_conds = [f"a.{quote_ident(b)} IS NOT DISTINCT FROM b.{quote_ident(b)}" for b in by_cols]
            join_conds.append(f"(CAST(a.{t_q} AS BIGINT) + ({offset})) = CAST(b.{t_q} AS BIGINT)")
            join_on = " AND ".join(join_conds)
            select_items = ", ".join(f"b.{quote_ident(c)} AS {quote_ident(f'__s_{i}')}" for i, c in enumerate(cols))
            sql = (
                f"SELECT a.\"__ks_rid__\", {select_items} "
                f"FROM \"__ks_src__\" AS a "
                f"LEFT JOIN \"__ks_src__\" AS b ON {join_on} "
                f"ORDER BY a.\"__ks_rid__\""
            )
            res_df = con.execute(sql).df()
            # 去重保护（万一存在重复 key，保留第一条匹配）
            if len(res_df) != n:
                res_df = res_df.drop_duplicates(subset=["__ks_rid__"], keep="first")
            for i, col in enumerate(cols):
                s = res_df[f"__s_{i}"]
                if pd.api.types.is_integer_dtype(df[col].dtype) or pd.api.types.is_bool_dtype(df[col].dtype):
                    out_cols[col] = pd.Series(pd.to_numeric(s, errors="coerce").to_numpy(dtype=np.float64), index=df.index, dtype="float64")
                else:
                    out_cols[col] = pd.Series(s.to_numpy(), index=df.index)
            return out_cols

        fn = "LAG" if direction == "lag" else "LEAD"
        part = _partition_clause(by_cols)
        order_parts = ([f"{quote_ident(time_col)} ASC NULLS LAST"] if time_col else []) + ['"__ks_rid__" ASC']
        over_spec = f"{part + ' ' if part else ''}ORDER BY {', '.join(order_parts)}"
        select_items = ", ".join(
            f"{fn}({quote_ident(c)}, {int(periods)}) OVER ({over_spec}) AS {quote_ident(f'__s_{i}')}"
            for i, c in enumerate(cols)
        )
        sql = f"SELECT \"__ks_rid__\", {select_items} FROM \"__ks_src__\" ORDER BY \"__ks_rid__\""
        res_df = con.execute(sql).df()
        for i, col in enumerate(cols):
            out_cols[col] = pd.Series(res_df[f"__s_{i}"].to_numpy(), index=df.index)
        return out_cols
    finally:
        with suppress(Exception):
            con.close()


def lag(
    df: Any, cols: Sequence[str], periods: int = 1, *,
    by_cols: list[str] | None = None, time_col: str | None = None, gap_aware: bool = False,
) -> dict[str, Any]:
    return _duckdb_shift_cols(
        df, list(cols), periods, direction="lag", by_cols=list(by_cols or []), time_col=time_col, gap_aware=gap_aware
    )


def lead(
    df: Any, cols: Sequence[str], periods: int = 1, *,
    by_cols: list[str] | None = None, time_col: str | None = None, gap_aware: bool = False,
) -> dict[str, Any]:
    return _duckdb_shift_cols(
        df, list(cols), periods, direction="lead", by_cols=list(by_cols or []), time_col=time_col, gap_aware=gap_aware
    )


def diff(
    df: Any, cols: Sequence[str], periods: int = 1, *,
    by_cols: list[str] | None = None, time_col: str | None = None, gap_aware: bool = False,
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    col_list = list(cols)
    shifted = lag(df, col_list, periods, by_cols=by_cols, time_col=time_col, gap_aware=gap_aware)
    out: dict[str, pd.Series] = {}
    for col in col_list:
        cur = pd.to_numeric(df[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
        prv = pd.to_numeric(shifted[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
        out[col] = pd.Series(cur - prv, index=df.index, dtype="float64")
    return out


def pct_change(
    df: Any,
    cols: Sequence[str],
    periods: int = 1,
    *,
    by_cols: list[str] | None = None,
    time_col: str | None = None,
    gap_aware: bool = False,
    zero_division: Literal["nan", "raise"] = "nan",
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    col_list = list(cols)
    shifted = lag(df, col_list, periods, by_cols=by_cols, time_col=time_col, gap_aware=gap_aware)
    out: dict[str, pd.Series] = {}
    for col in col_list:
        cur = pd.to_numeric(df[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
        prv = pd.to_numeric(shifted[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
        zero_mask = (~np.isnan(prv)) & (prv == 0.0) & (~np.isnan(cur))
        if zero_division == "raise" and bool(zero_mask.any()):
            raise EngineError("INVALID_ARGUMENT", f"列 {col} 在计算增长率时出现滞后基期为 0 的观测。", field=col)
        res = np.full(len(df), np.nan, dtype=np.float64)
        valid = (~np.isnan(cur)) & (~np.isnan(prv)) & (prv != 0.0)
        res[valid] = (cur[valid] - prv[valid]) / prv[valid]
        out[col] = pd.Series(res, index=df.index, dtype="float64")
    return out


def within_demean(
    df: Any,
    cols: Sequence[str],
    *,
    by_cols: Sequence[str],
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    col_list = list(cols)
    by_list = list(by_cols)
    if len(df) == 0:
        return {c: pd.Series([], index=df.index, dtype="float64") for c in col_list}

    needed = list(dict.fromkeys([*by_list, *col_list]))
    reg_df = pd.DataFrame(_prep_key_series(df, needed))
    con = _open_duckdb()
    try:
        con.register("__ks_src__", reg_df)
        part = _partition_clause(by_list)
        exprs = []
        for i, col in enumerate(col_list):
            clean = _clean_double_expr(quote_ident(col))
            exprs.append(f"({clean}) - AVG({clean}) OVER ({part}) AS {quote_ident(f'__w_{i}')}")
        sql = f"SELECT {', '.join(exprs)} FROM \"__ks_src__\" ORDER BY \"__ks_rid__\""
        res_df = con.execute(sql).df()
        return {
            col: pd.Series(res_df[f"__w_{i}"].to_numpy(dtype=np.float64, na_value=np.nan), index=df.index, dtype="float64")
            for i, col in enumerate(col_list)
        }
    finally:
        with suppress(Exception):
            con.close()


def winsorize(
    df: Any,
    cols: Sequence[str],
    *,
    lower: float = 0.01,
    upper: float = 0.01,
    by_cols: Sequence[str] | None = None,
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    col_list = list(cols)
    by_list = list(by_cols or [])
    if len(df) == 0:
        return {c: pd.Series([], index=df.index, dtype="float64") for c in col_list}

    lo_q = float(lower)
    hi_q = 1.0 - float(upper)
    needed = list(dict.fromkeys([*by_list, *col_list]))
    reg_df = pd.DataFrame(_prep_key_series(df, needed))
    con = _open_duckdb()
    try:
        con.register("__ks_src__", reg_df)
        if by_list:
            by_select = ", ".join(quote_ident(b) for b in by_list)
            agg_items = []
            for i, col in enumerate(col_list):
                clean = _clean_double_expr(quote_ident(col))
                agg_items.append(f"quantile_cont({clean}, {lo_q!r}) AS {quote_ident(f'__lo_{i}')}")
                agg_items.append(f"quantile_cont({clean}, {hi_q!r}) AS {quote_ident(f'__hi_{i}')}")
            join_on = " AND ".join(f"s.{quote_ident(b)} IS NOT DISTINCT FROM b.{quote_ident(b)}" for b in by_list)
            clip_items = []
            for i, col in enumerate(col_list):
                clean = _clean_double_expr(f"s.{quote_ident(col)}")
                lo_c, hi_c = f"b.{quote_ident(f'__lo_{i}')}", f"b.{quote_ident(f'__hi_{i}')}"
                clip_items.append(
                    f"CASE WHEN ({clean}) IS NULL THEN NULL "
                    f"ELSE LEAST(GREATEST({clean}, {lo_c}), {hi_c}) END AS {quote_ident(f'__c_{i}')}"
                )
            sql = (
                f"WITH __ks_bounds__ AS ("
                f"SELECT {by_select}, {', '.join(agg_items)} FROM \"__ks_src__\" GROUP BY {by_select}"
                f") SELECT {', '.join(clip_items)} "
                f"FROM \"__ks_src__\" AS s LEFT JOIN __ks_bounds__ AS b ON {join_on} "
                f"ORDER BY s.\"__ks_rid__\""
            )
        else:
            agg_items = []
            clip_items = []
            for i, col in enumerate(col_list):
                clean = _clean_double_expr(quote_ident(col))
                agg_items.append(f"quantile_cont({clean}, {lo_q!r}) AS {quote_ident(f'__lo_{i}')}")
                agg_items.append(f"quantile_cont({clean}, {hi_q!r}) AS {quote_ident(f'__hi_{i}')}")
                clean_s = _clean_double_expr(f"s.{quote_ident(col)}")
                lo_c, hi_c = f"b.{quote_ident(f'__lo_{i}')}", f"b.{quote_ident(f'__hi_{i}')}"
                clip_items.append(
                    f"CASE WHEN ({clean_s}) IS NULL THEN NULL "
                    f"ELSE LEAST(GREATEST({clean_s}, {lo_c}), {hi_c}) END AS {quote_ident(f'__c_{i}')}"
                )
            sql = (
                f"WITH __ks_bounds__ AS (SELECT {', '.join(agg_items)} FROM \"__ks_src__\") "
                f"SELECT {', '.join(clip_items)} FROM \"__ks_src__\" AS s CROSS JOIN __ks_bounds__ AS b "
                f"ORDER BY s.\"__ks_rid__\""
            )
        res_df = con.execute(sql).df()
        return {
            col: pd.Series(res_df[f"__c_{i}"].to_numpy(dtype=np.float64, na_value=np.nan), index=df.index, dtype="float64")
            for i, col in enumerate(col_list)
        }
    finally:
        with suppress(Exception):
            con.close()


def bin_quantiles(
    df: Any,
    col: str,
    *,
    q: int | Sequence[float] = 4,
    by_cols: Sequence[str] | None = None,
    labels: Sequence[Any] | None = None,
    duplicates: Literal["raise", "drop"] = "raise",
) -> Any:
    """基于 DuckDB 分位边界的分位数分箱，与 pandas pd.qcut 语义完全一致。"""
    import numpy as np
    import pandas as pd

    if len(df) == 0:
        return pd.Series([], index=df.index, dtype="Int64" if labels is None else "object")

    probs = [i / q for i in range(q + 1)] if isinstance(q, int) else [float(v) for v in q]
    lbl_list = list(labels) if labels is not None else None
    by_list = list(by_cols or [])
    needed = list(dict.fromkeys([*by_list, col]))
    reg_df = pd.DataFrame(_prep_key_series(df, needed))
    con = _open_duckdb()
    try:
        con.register("__ks_src__", reg_df)
        clean = _clean_double_expr(quote_ident(col))
        q_exprs = ", ".join(f"quantile_cont({clean}, {p!r}) AS {quote_ident(f'__q_{i}')}" for i, p in enumerate(probs))
        if by_list:
            by_select = ", ".join(quote_ident(b) for b in by_list)
            bounds_df = con.execute(
                f"SELECT {by_select}, {q_exprs} FROM \"__ks_src__\" GROUP BY {by_select}"
            ).df()
            join_on = " AND ".join(f"s.{quote_ident(b)} IS NOT DISTINCT FROM b.{quote_ident(b)}" for b in by_list)
            # 为每行附带所属分组的整数 gid
            n_groups = len(bounds_df)
            bounds_df["__ks_gid__"] = np.arange(n_groups, dtype=np.int64)
            con.register("__ks_b__", bounds_df[[*by_list, "__ks_gid__"]])
            row_df = con.execute(
                f"SELECT b.\"__ks_gid__\", {clean} AS \"__val__\" "
                f"FROM \"__ks_src__\" AS s LEFT JOIN \"__ks_b__\" AS b ON {join_on} "
                f"ORDER BY s.\"__ks_rid__\""
            ).df()
            vals = row_df["__val__"].to_numpy(dtype=np.float64, na_value=np.nan)
            gids = row_df["__ks_gid__"].to_numpy(dtype=np.int64)
            out_codes = np.full(len(df), -1, dtype=np.int64)
            edges_mat = bounds_df[[f"__q_{i}" for i in range(len(probs))]].to_numpy(dtype=np.float64)
            order = np.argsort(gids, kind="mergesort")
            g_counts = np.bincount(gids, minlength=n_groups)
            starts = np.empty(n_groups + 1, dtype=np.int64)
            starts[0] = 0
            np.cumsum(g_counts, out=starts[1:])
            for gid in range(n_groups):
                s_idx, e_idx = int(starts[gid]), int(starts[gid + 1])
                if s_idx == e_idx:
                    continue
                grp_pos = order[s_idx:e_idx]
                grp_vals = vals[grp_pos]
                valid_m = ~np.isnan(grp_vals)
                edges = edges_mat[gid]
                if not bool(valid_m.any()) or bool(np.isnan(edges).any()):
                    continue
                uniq_edges = np.unique(edges)
                if len(uniq_edges) < len(edges):
                    if duplicates == "raise":
                        raise EngineError("INVALID_ARGUMENT", "分位分箱失败（可能存在过多重复值）：Bin edges must be unique", field="q")
                    edges = uniq_edges
                if lbl_list is not None and len(edges) - 1 != len(lbl_list):
                    raise EngineError(
                        "INVALID_ARGUMENT",
                        f"分位分箱后有效箱数({max(0, len(edges) - 1)})与 labels 长度({len(lbl_list)})不匹配。",
                        field="labels",
                    )
                if len(edges) < 2:
                    continue
                # pd.qcut 左开右闭：仅闭合区间 [edges[0], edges[-1]] 落入箱内，越界值置缺失（-1 -> pd.NA）
                in_range = valid_m & (grp_vals >= edges[0]) & (grp_vals <= edges[-1])
                if bool(in_range.any()):
                    out_codes[grp_pos[in_range]] = np.searchsorted(edges[1:-1], grp_vals[in_range], side="left")
        else:
            row = con.execute(f"SELECT {q_exprs} FROM \"__ks_src__\"").fetchone()
            edges = np.array([float("nan") if v is None else float(v) for v in (row or ())], dtype=np.float64)
            vals = pd.to_numeric(df[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
            out_codes = np.full(len(df), -1, dtype=np.int64)
            valid = ~np.isnan(vals)
            if bool(valid.any()) and not bool(np.isnan(edges).any()):
                uniq_edges = np.unique(edges)
                if len(uniq_edges) < len(edges):
                    if duplicates == "raise":
                        raise EngineError("INVALID_ARGUMENT", "分位分箱失败（可能存在过多重复值）：Bin edges must be unique", field="q")
                    edges = uniq_edges
                if lbl_list is not None and len(edges) - 1 != len(lbl_list):
                    raise EngineError(
                        "INVALID_ARGUMENT",
                        f"分位分箱后有效箱数({max(0, len(edges) - 1)})与 labels 长度({len(lbl_list)})不匹配。",
                        field="labels",
                    )
                if len(edges) >= 2:
                    in_range = valid & (vals >= edges[0]) & (vals <= edges[-1])
                    out_codes[in_range] = np.searchsorted(edges[1:-1], vals[in_range], side="left")
    finally:
        with suppress(Exception):
            con.close()

    if lbl_list is None:
        return pd.Series([pd.NA if c < 0 else int(c) for c in out_codes], index=df.index, dtype="Int64")
    if any(c >= len(lbl_list) for c in out_codes if c >= 0):
        raise EngineError("INVALID_ARGUMENT", "分位分箱后箱数与 labels 不匹配。", field="labels")
    return pd.Series([np.nan if c < 0 else lbl_list[int(c)] for c in out_codes], index=df.index)


def fast_merge(
    left: Any,
    right: Any,
    *,
    on: str | Sequence[str] | None = None,
    left_on: str | Sequence[str] | None = None,
    right_on: str | Sequence[str] | None = None,
    how: Literal["inner", "left", "right", "outer"] = "inner",
    suffixes: tuple[str, str] = ("_x", "_y"),
) -> Any:
    """基于 DuckDB 哈希连接的大表合并，严格双引号转义所有列名防 SQL 注入。"""
    import pandas as pd

    if not isinstance(left, pd.DataFrame) or not isinstance(right, pd.DataFrame):
        raise EngineError("INVALID_ARGUMENT", "fast_merge 的 left 与 right 必须是 DataFrame。")
    if how not in ("inner", "left", "right", "outer"):
        raise EngineError("INVALID_ARGUMENT", "how 必须是 inner/left/right/outer。", field="how")
    if on is not None:
        l_keys = [on] if isinstance(on, str) else list(on)
        r_keys = list(l_keys)
    else:
        if left_on is None or right_on is None:
            raise EngineError("INVALID_ARGUMENT", "必须提供 on 或同时提供 left_on 与 right_on。")
        l_keys = [left_on] if isinstance(left_on, str) else list(left_on)
        r_keys = [right_on] if isinstance(right_on, str) else list(right_on)
    if not l_keys or len(l_keys) != len(r_keys):
        raise EngineError("INVALID_ARGUMENT", "合并键不能为空且左右键数量必须一致。")
    for k in l_keys:
        if k not in left.columns:
            raise EngineError("INVALID_ARGUMENT", f"左表缺少合并键列：{k}")
    for k in r_keys:
        if k not in right.columns:
            raise EngineError("INVALID_ARGUMENT", f"右表缺少合并键列：{k}")

    sfx_l, sfx_r = suffixes
    r_key_set = set(r_keys)
    same_keys = l_keys == r_keys
    left_cols = list(left.columns)
    right_cols = [c for c in right.columns if not (same_keys and c in r_key_set)]
    overlap = (set(left_cols) & set(right_cols)) - (set(l_keys) if same_keys else set())

    select_parts: list[str] = []
    for c in left_cols:
        alias = f"{c}{sfx_l}" if c in overlap else c
        if same_keys and c in r_key_set and how in ("right", "outer"):
            select_parts.append(f"COALESCE(l.{quote_ident(c)}, r.{quote_ident(c)}) AS {quote_ident(alias)}")
        else:
            select_parts.append(f"l.{quote_ident(c)} AS {quote_ident(alias)}")
    for c in right_cols:
        alias = f"{c}{sfx_r}" if c in overlap else c
        select_parts.append(f"r.{quote_ident(c)} AS {quote_ident(alias)}")

    join_kw = {"inner": "INNER JOIN", "left": "LEFT JOIN", "right": "RIGHT JOIN", "outer": "FULL OUTER JOIN"}[how]
    join_on = " AND ".join(f"l.{quote_ident(lk)} = r.{quote_ident(rk)}" for lk, rk in zip(l_keys, r_keys))

    con = _open_duckdb()
    try:
        con.register("__ks_left__", left)
        con.register("__ks_right__", right)
        sql = f"SELECT {', '.join(select_parts)} FROM \"__ks_left__\" AS l {join_kw} \"__ks_right__\" AS r ON {join_on}"
        return con.execute(sql).df()
    finally:
        with suppress(Exception):
            con.close()
