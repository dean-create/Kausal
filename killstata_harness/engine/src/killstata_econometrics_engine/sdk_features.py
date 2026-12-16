"""高内聚、不可变、行序守恒的特征工程 Python SDK（与 SampleFlow 原生协同）。"""
from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any, Literal, Sequence

from .errors import EngineError

if TYPE_CHECKING:
    import pandas as pd

__all__ = [
    "lag",
    "lead",
    "diff",
    "pct_change",
    "within_demean",
    "standardize",
    "winsorize",
    "interact",
    "industry_year_fe",
    "bin_quantiles",
    "rolling_stat",
]


def _validate_df(df: Any, field: str = "df") -> None:
    import pandas as pd

    if not isinstance(df, pd.DataFrame):
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是 pandas DataFrame。", field=field)
    if len(df) == 0:
        raise EngineError("INVALID_ARGUMENT", f"{field} 不能为空 DataFrame。", field=field)
    if isinstance(df.columns, pd.MultiIndex):
        raise EngineError("INVALID_ARGUMENT", f"{field} 不支持多层 MultiIndex 列名。", field=field)
    if df.columns.has_duplicates:
        raise EngineError("INVALID_ARGUMENT", f"{field} 包含重复列名。", field=field)


def _validate_col_name(col: Any, field: str) -> str:
    if type(col) is not str or not col.strip() or "\0" in col:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是非空列名字符串。", field=field)
    return col


def _normalize_cols(df: pd.DataFrame, cols: str | Sequence[str], *, field: str = "cols") -> list[str]:
    if isinstance(cols, (bytes, bytearray)) or isinstance(cols, bool):
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是列名或非空列名序列。", field=field)
    if isinstance(cols, str):
        items = [_validate_col_name(cols, field)]
    elif isinstance(cols, Sequence):
        if len(cols) == 0:
            raise EngineError("INVALID_ARGUMENT", f"{field} 不能为空序列。", field=field)
        items = [_validate_col_name(c, field) for c in cols]
    else:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是列名或列名序列。", field=field)
    if len(set(items)) != len(items):
        raise EngineError("INVALID_ARGUMENT", f"{field} 不能包含重复列名。", field=field)
    missing = [c for c in items if c not in df.columns]
    if missing:
        raise EngineError("DATA_COLUMN_MISSING", f"数据中缺少列：{'、'.join(missing)}", field=field)
    return items


def _normalize_by(
    df: pd.DataFrame,
    by: str | Sequence[str] | None,
    *,
    forbid: Sequence[str] = (),
    allow_none: bool = True,
    field: str = "by",
) -> list[str]:
    if by is None:
        if not allow_none:
            raise EngineError("INVALID_ARGUMENT", f"{field} 不能为空。", field=field)
        return []
    cols = _normalize_cols(df, by, field=field)
    overlap = [c for c in cols if c in set(forbid)]
    if overlap:
        raise EngineError("INVALID_ARGUMENT", f"{field} 不能与目标变量列重复：{'、'.join(overlap)}", field=field)
    _validate_categorical_fe_cluster_cols(df, cols, field_map={c: field for c in cols})
    return cols


def _require_numeric_finite(df: pd.DataFrame, cols: Sequence[str], *, allow_all_na: bool = False) -> None:
    import numpy as np
    import pandas as pd

    for col in cols:
        s = df[col]
        dtype = s.dtype
        if (
            not pd.api.types.is_numeric_dtype(dtype)
            or pd.api.types.is_bool_dtype(dtype)
            or pd.api.types.is_complex_dtype(dtype)
        ):
            raise EngineError("INVALID_ARGUMENT", f"列 {col} 必须是有限数值列（不支持 bool/str/datetime/complex）。", field=col)
        arr = pd.to_numeric(s, errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
        non_na = arr[~np.isnan(arr)]
        if len(non_na) > 0 and not bool(np.isfinite(non_na).all()):
            raise EngineError("INVALID_ARGUMENT", f"列 {col} 包含 ±inf 非有限数值。", field=col)
        if not allow_all_na and len(non_na) == 0:
            raise EngineError("INVALID_ARGUMENT", f"列 {col} 全部为缺失值。", field=col)


def _validate_categorical_fe_cluster_cols(
    frame: pd.DataFrame,
    cols: Sequence[str],
    *,
    field_map: dict[str, str] | None = None,
) -> None:
    """校验 object 类型的分组/固定效应/聚类列：拒绝不可哈希、非标量容器与混杂标量类型。"""
    import datetime as _dt
    import numpy as np
    import pandas as pd

    for col in dict.fromkeys(cols):
        if col not in frame.columns:
            continue
        s = frame[col]
        if not pd.api.types.is_object_dtype(s.dtype):
            continue
        field = field_map.get(col, col) if field_map else col
        seen_kinds: set[str] = set()
        for val in s.tolist():
            try:
                hash(val)
            except TypeError as exc:
                raise EngineError(
                    "INVALID_ARGUMENT",
                    f"分组/固定效应/聚类列 {col} 包含不可哈希对象（{type(val).__name__}）。",
                    field=field,
                ) from exc

            if val is None or val is pd.NA or val is pd.NaT:
                continue
            if isinstance(val, (tuple, frozenset, bytes, bytearray, memoryview)):
                raise EngineError(
                    "INVALID_ARGUMENT",
                    f"分组/固定效应/聚类列 {col} 包含不支持的非标量容器/字节对象（{type(val).__name__}）。",
                    field=field,
                )
            if isinstance(val, (bool, np.bool_)):
                seen_kinds.add("bool")
            elif isinstance(val, (int, np.integer)):
                seen_kinds.add("int")
            elif isinstance(val, (float, np.floating)):
                fval = float(val)
                if math.isnan(fval):
                    continue
                if not math.isfinite(fval):
                    raise EngineError(
                        "INVALID_ARGUMENT",
                        f"分组/固定效应/聚类列 {col} 包含非有限浮点值（±inf）。",
                        field=field,
                    )
                seen_kinds.add("float")
            elif isinstance(val, str):
                seen_kinds.add("str")
            elif isinstance(val, (_dt.date, np.datetime64)):
                try:
                    na_dt = pd.isna(val)
                    if isinstance(na_dt, (bool, np.bool_)) and bool(na_dt):
                        continue
                except (TypeError, ValueError):
                    pass
                seen_kinds.add("date")
            else:
                try:
                    na_res = pd.isna(val)
                    if isinstance(na_res, (bool, np.bool_)) and bool(na_res):
                        continue
                except (TypeError, ValueError):
                    pass
                raise EngineError(
                    "INVALID_ARGUMENT",
                    f"分组/固定效应/聚类列 {col} 包含不支持的对象类型（{type(val).__name__}）。",
                    field=field,
                )

            if len(seen_kinds) > 1:
                raise EngineError(
                    "INVALID_ARGUMENT",
                    f"分组/固定效应/聚类列 {col} 混合了多种不兼容类型（{', '.join(sorted(seen_kinds))}），请先统一为单一类型。",
                    field=field,
                )


def _coerce_categorical_fe_cluster_dtypes(
    frame: pd.DataFrame,
    cols: Sequence[str],
    *,
    field_map: dict[str, str] | None = None,
) -> pd.DataFrame:
    """校验并将工作副本上的 object 固定效应/聚类列转为 pandas 'string' dtype，保留缺失值且不破坏字面 'nan'/'None'。"""
    import numpy as np
    import pandas as pd

    target_cols = [c for c in dict.fromkeys(cols) if c in frame.columns and pd.api.types.is_object_dtype(frame[c].dtype)]
    if not target_cols:
        return frame
    _validate_categorical_fe_cluster_cols(frame, target_cols, field_map=field_map)
    for col in target_cols:
        s = frame[col]
        vals = s.tolist()
        if any(isinstance(v, (float, np.floating)) and v == 0.0 and math.copysign(1.0, float(v)) < 0.0 for v in vals):
            s = pd.Series(
                [0.0 if (isinstance(v, (float, np.floating)) and v == 0.0) else v for v in vals],
                index=s.index,
                dtype=object,
            )
        frame[col] = s.astype("string")
    return frame


def _validate_panel_keys(df: pd.DataFrame, by_cols: list[str], time_col: str | None) -> None:
    if by_cols and time_col is None:
        raise EngineError("INVALID_ARGUMENT", "指定分组列 by 时必须显式传入 time 列，避免组内顺序未定义。", field="time")
    if time_col is None:
        return
    _validate_col_name(time_col, "time")
    if time_col not in df.columns:
        raise EngineError("DATA_COLUMN_MISSING", f"数据中缺少时间列：{time_col}", field="time")
    if time_col in by_cols:
        raise EngineError("INVALID_ARGUMENT", f"time 列 {time_col} 不能同时出现在 by 中。", field="time")
    _validate_categorical_fe_cluster_cols(df, [time_col], field_map={time_col: "time"})
    key_cols = [*by_cols, time_col]
    if bool(df[key_cols].isna().any().any()):
        raise EngineError("INVALID_ARGUMENT", f"面板键列 {'、'.join(key_cols)} 不能包含缺失值。", field="time")
    if bool(df.duplicated(subset=key_cols).any()):
        raise EngineError(
            "DATA_PANEL_KEY_NOT_UNIQUE",
            f"键列 ({', '.join(key_cols)}) 存在重复观测，无法唯一对齐时间期。",
            field="time",
        )


def _check_targets(out: pd.DataFrame, targets: Sequence[str], *, overwrite: bool) -> None:
    if type(overwrite) is not bool:
        raise EngineError("INVALID_ARGUMENT", "overwrite 必须是布尔值。", field="overwrite")
    if len(set(targets)) != len(targets):
        raise EngineError("INVALID_ARGUMENT", "生成目标列名发生冲突。", field="suffix")
    if not overwrite:
        existing = [c for c in targets if c in out.columns]
        if existing:
            raise EngineError(
                "INVALID_ARGUMENT",
                f"目标列已存在（如需覆盖请显式传 overwrite=True）：{'、'.join(existing)}",
                field="overwrite",
            )


def _record_flow(
    out: pd.DataFrame,
    flow: Any,
    default_reason: str,
    reason: str | None,
    *,
    kind: str = "variable_construction",
) -> None:
    if flow is not None:
        flow.note(out, reason or default_reason, kind=kind)


_DUCKDB_AUTO_THRESHOLD = 100_000


def _use_duckdb_engine(df: Any, engine: Literal["auto", "pandas", "duckdb"]) -> bool:
    if engine not in ("auto", "pandas", "duckdb"):
        raise EngineError("INVALID_ARGUMENT", "engine 必须是 'auto'、'pandas' 或 'duckdb'。", field="engine")
    if engine == "duckdb":
        return True
    if engine == "pandas":
        return False
    return len(df) >= _DUCKDB_AUTO_THRESHOLD


def _validate_periods(periods: Any, field: str = "periods") -> int:
    if type(periods) is not int or periods < 1:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是大于等于 1 的整数。", field=field)
    return periods


def _validate_gap_aware(df: pd.DataFrame, gap_aware: Any, time_col: str | None) -> None:
    if type(gap_aware) is not bool:
        raise EngineError("INVALID_ARGUMENT", "gap_aware 必须是布尔值。", field="gap_aware")
    if gap_aware and time_col is None:
        raise EngineError("INVALID_ARGUMENT", "启用 gap_aware=True 时必须指定 time 列。", field="time")
    if gap_aware and time_col is not None:
        import numpy as np
        import pandas as pd

        _require_numeric_finite(df, [time_col])
        t_vals = pd.to_numeric(df[time_col], errors="raise").to_numpy(dtype=np.float64)
        if not bool(np.all(np.mod(t_vals, 1.0) == 0.0)):
            raise EngineError("INVALID_ARGUMENT", f"gap_aware=True 要求时间列 {time_col} 为整数编码。", field="time")


def _shift_series(
    df: pd.DataFrame,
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

    _validate_gap_aware(df, gap_aware, time_col)

    n = len(df)
    if gap_aware and time_col is not None:
        t_int = pd.to_numeric(df[time_col], errors="raise").to_numpy(dtype=np.float64).astype(np.int64)
        offset = -periods if direction == "lag" else periods
        target_t = t_int + offset
        if by_cols:
            lookup_keys = list(zip(*(df[c].tolist() for c in by_cols), t_int.tolist()))
            target_keys = list(zip(*(df[c].tolist() for c in by_cols), target_t.tolist()))
        else:
            lookup_keys = t_int.tolist()
            target_keys = target_t.tolist()
        key_to_pos = {k: pos for pos, k in enumerate(lookup_keys)}
        src_positions = [key_to_pos.get(tk, -1) for tk in target_keys]
        out_cols: dict[str, pd.Series] = {}
        for col in cols:
            src_arr = df[col].to_numpy()
            if pd.api.types.is_integer_dtype(df[col].dtype) or pd.api.types.is_bool_dtype(df[col].dtype):
                vals = [np.nan if p < 0 else float(src_arr[p]) for p in src_positions]
                out_cols[col] = pd.Series(vals, index=df.index, dtype="float64")
            else:
                vals = [np.nan if p < 0 else src_arr[p] for p in src_positions]
                out_cols[col] = pd.Series(vals, index=df.index)
        return out_cols

    # 非 gap_aware：按组稳定排序后平移，再还原到原始行位置（不重排输出）
    work = df[[*by_cols, *([time_col] if time_col else []), *cols]].copy()
    work["_ks_orig_pos"] = np.arange(n, dtype=np.int64)
    if time_col is not None:
        sort_cols = [*by_cols, time_col]
        work = work.sort_values(sort_cols, kind="mergesort")
    shift_n = periods if direction == "lag" else -periods
    out_cols = {}
    orig_pos = work["_ks_orig_pos"].to_numpy(dtype=np.int64)
    inv_order = np.empty(n, dtype=np.int64)
    inv_order[orig_pos] = np.arange(n, dtype=np.int64)
    for col in cols:
        if by_cols:
            shifted = work.groupby(by_cols, sort=False, dropna=False)[col].shift(shift_n)
        else:
            shifted = work[col].shift(shift_n)
        restored = shifted.iloc[inv_order].to_numpy()
        out_cols[col] = pd.Series(restored, index=df.index)
    return out_cols


def _apply_shift_op(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    periods: int,
    *,
    direction: Literal["lag", "lead"],
    by: str | Sequence[str] | None,
    time: str | None,
    gap_aware: bool,
    suffix: str | None,
    overwrite: bool,
    flow: Any,
    reason: str | None,
    engine: Literal["auto", "pandas", "duckdb"],
) -> pd.DataFrame:
    _validate_df(df)
    _validate_periods(periods)
    use_duck = _use_duckdb_engine(df, engine)
    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list)
    _validate_panel_keys(df, by_cols, time)
    sfx = f"_{direction}{periods}" if suffix is None else suffix
    if type(sfx) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    targets = [f"{c}{sfx}" for c in col_list]
    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)
    if use_duck:
        from . import duckdb_features as _df

        _validate_gap_aware(out, gap_aware, time)
        fn = _df.lag if direction == "lag" else _df.lead
        shifted = fn(out, col_list, periods, by_cols=by_cols, time_col=time, gap_aware=gap_aware)
    else:
        shifted = _shift_series(
            out, col_list, periods, direction=direction, by_cols=by_cols, time_col=time, gap_aware=gap_aware
        )
    for col, target in zip(col_list, targets):
        out[target] = shifted[col]
    label = "滞后" if direction == "lag" else "前瞻"
    _record_flow(out, flow, f"构造{label} {periods} 期变量：{', '.join(targets)}", reason)
    return out


def lag(df: pd.DataFrame, cols: str | Sequence[str], periods: int = 1, *, by: str | Sequence[str] | None = None, time: str | None = None, gap_aware: bool = False, suffix: str | None = None, overwrite: bool = False, flow: Any = None, reason: str | None = None, engine: Literal["auto", "pandas", "duckdb"] = "auto") -> pd.DataFrame:
    """滞后算子（Copy-on-Write，严格保留原行序与索引）。"""
    return _apply_shift_op(df, cols, periods, direction="lag", by=by, time=time, gap_aware=gap_aware, suffix=suffix, overwrite=overwrite, flow=flow, reason=reason, engine=engine)


def lead(df: pd.DataFrame, cols: str | Sequence[str], periods: int = 1, *, by: str | Sequence[str] | None = None, time: str | None = None, gap_aware: bool = False, suffix: str | None = None, overwrite: bool = False, flow: Any = None, reason: str | None = None, engine: Literal["auto", "pandas", "duckdb"] = "auto") -> pd.DataFrame:
    """前瞻算子（Copy-on-Write，严格保留原行序与索引）。"""
    return _apply_shift_op(df, cols, periods, direction="lead", by=by, time=time, gap_aware=gap_aware, suffix=suffix, overwrite=overwrite, flow=flow, reason=reason, engine=engine)


def diff(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    periods: int = 1,
    *,
    by: str | Sequence[str] | None = None,
    time: str | None = None,
    gap_aware: bool = False,
    suffix: str | None = None,
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
    engine: Literal["auto", "pandas", "duckdb"] = "auto",
) -> pd.DataFrame:
    """差分算子 x_t - x_{t-periods}（Copy-on-Write，严格保留原行序与索引）。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    _validate_periods(periods)
    use_duck = _use_duckdb_engine(df, engine)
    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list)
    _validate_panel_keys(df, by_cols, time)
    _require_numeric_finite(df, col_list)
    sfx = f"_d{periods}" if suffix is None else suffix
    if type(sfx) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    targets = [f"{c}{sfx}" for c in col_list]
    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)
    if use_duck:
        from . import duckdb_features as _df

        _validate_gap_aware(out, gap_aware, time)
        diffed = _df.diff(out, col_list, periods, by_cols=by_cols, time_col=time, gap_aware=gap_aware)
        for col, target in zip(col_list, targets):
            out[target] = diffed[col]
    else:
        shifted = _shift_series(
            out, col_list, periods, direction="lag", by_cols=by_cols, time_col=time, gap_aware=gap_aware
        )
        for col, target in zip(col_list, targets):
            cur = pd.to_numeric(out[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
            prv = pd.to_numeric(shifted[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
            out[target] = pd.Series(cur - prv, index=out.index, dtype="float64")
    _record_flow(out, flow, f"构造 {periods} 阶差分变量：{', '.join(targets)}", reason)
    return out


def pct_change(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    periods: int = 1,
    *,
    by: str | Sequence[str] | None = None,
    time: str | None = None,
    gap_aware: bool = False,
    zero_division: Literal["nan", "raise"] = "nan",
    suffix: str | None = None,
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
    engine: Literal["auto", "pandas", "duckdb"] = "auto",
) -> pd.DataFrame:
    """增长率算子 (x_t - x_{t-periods}) / x_{t-periods}，零分母受控拒绝或置 NaN（绝不产 inf）。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    _validate_periods(periods)
    use_duck = _use_duckdb_engine(df, engine)
    if zero_division not in ("nan", "raise"):
        raise EngineError("INVALID_ARGUMENT", "zero_division 必须是 'nan' 或 'raise'。", field="zero_division")
    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list)
    _validate_panel_keys(df, by_cols, time)
    _require_numeric_finite(df, col_list)
    sfx = f"_pct{periods}" if suffix is None else suffix
    if type(sfx) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    targets = [f"{c}{sfx}" for c in col_list]
    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)
    if use_duck:
        from . import duckdb_features as _df

        _validate_gap_aware(out, gap_aware, time)
        pct_map = _df.pct_change(
            out, col_list, periods, by_cols=by_cols, time_col=time, gap_aware=gap_aware, zero_division=zero_division
        )
        for col, target in zip(col_list, targets):
            out[target] = pct_map[col]
    else:
        shifted = _shift_series(
            out, col_list, periods, direction="lag", by_cols=by_cols, time_col=time, gap_aware=gap_aware
        )
        for col, target in zip(col_list, targets):
            cur = pd.to_numeric(out[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
            prv = pd.to_numeric(shifted[col], errors="coerce").to_numpy(dtype=np.float64, na_value=np.nan)
            zero_mask = (~np.isnan(prv)) & (prv == 0.0) & (~np.isnan(cur))
            if zero_division == "raise" and bool(zero_mask.any()):
                raise EngineError("INVALID_ARGUMENT", f"列 {col} 在计算增长率时出现滞后基期为 0 的观测。", field=col)
            res = np.full(len(out), np.nan, dtype=np.float64)
            valid = (~np.isnan(cur)) & (~np.isnan(prv)) & (prv != 0.0)
            res[valid] = (cur[valid] - prv[valid]) / prv[valid]
            out[target] = pd.Series(res, index=out.index, dtype="float64")
    _record_flow(out, flow, f"构造 {periods} 期增长率变量：{', '.join(targets)}", reason)
    return out


def within_demean(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    *,
    by: str | Sequence[str],
    suffix: str = "_within",
    overwrite: bool = False,
    drop_na_groups: bool = False,
    flow: Any = None,
    reason: str | None = None,
    engine: Literal["auto", "pandas", "duckdb"] = "auto",
) -> pd.DataFrame:
    """按组去均值中心化（x - mean_g(x)），保留 NaN 位置；支持缺失分组受控过滤并经 SampleFlow 记账。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    use_duck = _use_duckdb_engine(df, engine)
    if type(drop_na_groups) is not bool:
        raise EngineError("INVALID_ARGUMENT", "drop_na_groups 必须是布尔值。", field="drop_na_groups")
    if type(suffix) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list, allow_none=False)
    _require_numeric_finite(df, col_list)
    targets = [f"{c}{suffix}" for c in col_list]

    na_group_mask = df[by_cols].isna().any(axis=1)
    has_na_groups = bool(na_group_mask.any())
    if has_na_groups and not drop_na_groups:
        raise EngineError("INVALID_ARGUMENT", f"分组列 {'、'.join(by_cols)} 包含缺失值。", field="by")

    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)
    if has_na_groups and drop_na_groups:
        keep_mask = ~na_group_mask
        if not bool(keep_mask.any()):
            raise EngineError("INVALID_ARGUMENT", "过滤缺失分组后无可用观测。", field="by")
        if flow is not None:
            out = flow.keep(
                out,
                keep_mask,
                reason or f"过滤分组列 {'、'.join(by_cols)} 缺失行并去均值",
                kind="missing_handling",
            ).copy(deep=True)
        else:
            out = out.loc[keep_mask].copy(deep=True)
        recorded_by_keep = True
    else:
        recorded_by_keep = False

    if use_duck:
        from . import duckdb_features as _df

        demeaned = _df.within_demean(out, col_list, by_cols=by_cols)
        for col, target in zip(col_list, targets):
            out[target] = demeaned[col]
    else:
        for col, target in zip(col_list, targets):
            vals = pd.to_numeric(out[col], errors="coerce").astype("float64")
            g_mean = vals.groupby([out[c] for c in by_cols], sort=False).transform("mean")
            res = np.array(vals - g_mean, dtype=np.float64, copy=True)
            res[vals.isna().to_numpy()] = np.nan
            out[target] = pd.Series(res, index=out.index, dtype="float64")

    if not recorded_by_keep:
        _record_flow(out, flow, f"按 {', '.join(by_cols)} 组内去均值：{', '.join(targets)}", reason)
    return out


def standardize(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    *,
    by: str | Sequence[str] | None = None,
    ddof: int = 1,
    method: Literal["zscore", "minmax", "robust"] = "zscore",
    on_zero_scale: Literal["nan", "raise"] = "nan",
    suffix: str | None = None,
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
) -> pd.DataFrame:
    """标准化（zscore / minmax / robust），支持分组与零尺度守卫（不除零产 inf）。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    if type(ddof) is not int or ddof not in (0, 1):
        raise EngineError("INVALID_ARGUMENT", "ddof 必须是 0 或 1。", field="ddof")
    if method not in ("zscore", "minmax", "robust"):
        raise EngineError("INVALID_ARGUMENT", "method 必须是 'zscore'、'minmax' 或 'robust'。", field="method")
    if on_zero_scale not in ("nan", "raise"):
        raise EngineError("INVALID_ARGUMENT", "on_zero_scale 必须是 'nan' 或 'raise'。", field="on_zero_scale")
    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list)
    _require_numeric_finite(df, col_list)
    default_suffix = {"zscore": "_z", "minmax": "_minmax", "robust": "_robust"}[method]
    sfx = default_suffix if suffix is None else suffix
    if type(sfx) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    targets = [f"{c}{sfx}" for c in col_list]
    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)

    def _scale_series(s: pd.Series, col_name: str) -> pd.Series:
        arr = s.to_numpy(dtype=np.float64)
        valid = arr[~np.isnan(arr)]
        if len(valid) == 0:
            return pd.Series(np.full(len(s), np.nan, dtype=np.float64), index=s.index, dtype="float64")
        if method == "zscore":
            center = float(np.mean(valid))
            scale = float(np.std(valid, ddof=ddof)) if len(valid) > ddof else 0.0
        elif method == "minmax":
            center = float(np.min(valid))
            scale = float(np.max(valid)) - center
        else:
            center = float(np.median(valid))
            scale = float(np.quantile(valid, 0.75) - np.quantile(valid, 0.25))
        if not math.isfinite(scale) or scale <= 0.0:
            if on_zero_scale == "raise":
                raise EngineError("INVALID_ARGUMENT", f"列 {col_name} 标准尺度为 0（无变异），无法标准化。", field=col_name)
            return pd.Series(np.full(len(s), np.nan, dtype=np.float64), index=s.index, dtype="float64")
        res = (arr - center) / scale
        return pd.Series(res, index=s.index, dtype="float64")

    for col, target in zip(col_list, targets):
        vals = pd.to_numeric(out[col], errors="coerce").astype("float64")
        if by_cols:
            out[target] = vals.groupby([out[c] for c in by_cols], sort=False, dropna=False).transform(
                lambda g, cname=col: _scale_series(g, cname)
            )
        else:
            out[target] = _scale_series(vals, col)

    _record_flow(out, flow, f"标准化（{method}）：{', '.join(targets)}", reason)
    return out


def winsorize(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    *,
    lower: float = 0.01,
    upper: float = 0.01,
    by: str | Sequence[str] | None = None,
    suffix: str = "_w",
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
    engine: Literal["auto", "pandas", "duckdb"] = "auto",
) -> pd.DataFrame:
    """分位缩尾（与 managed_data.py 100% 一致：linear 分位裁剪，保留 NaN）。"""
    import pandas as pd

    _validate_df(df)
    use_duck = _use_duckdb_engine(df, engine)
    for fname, val in (("lower", lower), ("upper", upper)):
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)) or not (0.0 <= float(val) < 0.5):
            raise EngineError("INVALID_ARGUMENT", f"{fname} 必须在 [0, 0.5) 范围内。", field=fname)
    if float(lower) + float(upper) <= 0.0 or float(lower) + float(upper) >= 1.0:
        raise EngineError("INVALID_ARGUMENT", "lower + upper 必须在 (0, 1) 范围内。", field="lower")
    if type(suffix) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list)
    _require_numeric_finite(df, col_list)
    targets = [f"{c}{suffix}" for c in col_list]
    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)

    lo_q = float(lower)
    hi_q = 1.0 - float(upper)

    if use_duck:
        from . import duckdb_features as _df

        clipped = _df.winsorize(out, col_list, lower=lo_q, upper=float(upper), by_cols=by_cols)
        for col, target in zip(col_list, targets):
            out[target] = clipped[col]
    else:
        def _clip_group(s: pd.Series) -> pd.Series:
            if s.dropna().empty:
                return s.astype("float64")
            lo = s.quantile(lo_q, interpolation="linear")
            hi = s.quantile(hi_q, interpolation="linear")
            return s.clip(lower=lo, upper=hi).astype("float64")

        for col, target in zip(col_list, targets):
            vals = pd.Series(
                pd.to_numeric(out[col], errors="coerce").to_numpy(dtype="float64", na_value=float("nan")),
                index=out.index,
                dtype="float64",
            )
            if by_cols:
                grp_keys = [pd.factorize(out[c], sort=False, use_na_sentinel=True)[0] for c in by_cols]
                out[target] = vals.groupby(grp_keys, sort=False).transform(_clip_group)
            else:
                out[target] = _clip_group(vals)

    _record_flow(out, flow, f"分位缩尾（{lo_q:.3g}/{hi_q:.3g}）：{', '.join(targets)}", reason, kind="outliers")
    return out


def interact(
    df: pd.DataFrame,
    left: str,
    right: str,
    *,
    name: str | None = None,
    center: bool = False,
    by: str | Sequence[str] | None = None,
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
) -> pd.DataFrame:
    """构造交互项（或平方项）；center=True 时先（组内）居中再相乘。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    _validate_col_name(left, "left")
    _validate_col_name(right, "right")
    _normalize_cols(df, [left] if left == right else [left, right], field="left")
    if type(center) is not bool:
        raise EngineError("INVALID_ARGUMENT", "center 必须是布尔值。", field="center")
    by_cols = _normalize_by(df, by, forbid=[left, right])
    if by_cols and not center:
        raise EngineError("INVALID_ARGUMENT", "仅在 center=True 时允许传入分组列 by。", field="by")
    _require_numeric_finite(df, [left] if left == right else [left, right])
    target = name if name is not None else (f"{left}_c_x_{right}_c" if center else f"{left}_x_{right}")
    _validate_col_name(target, "name")
    out = df.copy(deep=True)
    _check_targets(out, [target], overwrite=overwrite)

    l_s = pd.to_numeric(out[left], errors="coerce").astype("float64")
    r_s = l_s if left == right else pd.to_numeric(out[right], errors="coerce").astype("float64")
    if center:
        if by_cols:
            groups = [out[c] for c in by_cols]
            l_s = l_s - l_s.groupby(groups, sort=False, dropna=False).transform("mean")
            r_s = r_s - r_s.groupby(groups, sort=False, dropna=False).transform("mean")
        else:
            l_s = l_s - float(l_s.mean(skipna=True))
            r_s = r_s - float(r_s.mean(skipna=True))
    prod = (l_s * r_s).to_numpy(dtype=np.float64)
    out[target] = pd.Series(prod, index=out.index, dtype="float64")
    _record_flow(out, flow, f"构造交互项：{target}", reason)
    return out


def industry_year_fe(
    df: pd.DataFrame,
    industry: str,
    year: str,
    *,
    name: str = "ind_year_fe",
    sep: str = "_",
    encode_int: bool = False,
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
) -> pd.DataFrame:
    """构造行业×年份联合固定效应标识列，保留缺失语义并支持确定性整数编码。"""
    import pandas as pd

    _validate_df(df)
    _validate_col_name(industry, "industry")
    _validate_col_name(year, "year")
    if industry == year:
        raise EngineError("INVALID_ARGUMENT", "industry 与 year 不能是同一列。", field="year")
    _normalize_cols(df, [industry, year], field="industry")
    if type(sep) is not str or not sep or any(ord(ch) < 32 for ch in sep):
        raise EngineError("INVALID_ARGUMENT", "sep 必须是非空且不含控制字符的字符串。", field="sep")
    if type(encode_int) is not bool:
        raise EngineError("INVALID_ARGUMENT", "encode_int 必须是布尔值。", field="encode_int")
    _validate_col_name(name, "name")
    out = df.copy(deep=True)
    _check_targets(out, [name], overwrite=overwrite)

    def _fmt(val: Any) -> str:
        if isinstance(val, float) and val.is_integer():
            return str(int(val))
        return str(val)

    ind_vals = out[industry].tolist()
    yr_vals = out[year].tolist()
    joined: list[Any] = []
    for iv, yv in zip(ind_vals, yr_vals):
        if pd.isna(iv) or pd.isna(yv):
            joined.append(pd.NA)
        else:
            joined.append(f"{_fmt(iv)}{sep}{_fmt(yv)}")

    if encode_int:
        codes, _ = pd.factorize(pd.Series(joined, dtype="object"), sort=True)
        out[name] = pd.Series([pd.NA if c < 0 else int(c) for c in codes], index=out.index, dtype="Int64")
    else:
        out[name] = pd.Series(joined, index=out.index, dtype="string")
    _record_flow(out, flow, f"构造联合固定效应 {name}（{industry} × {year}）", reason)
    return out


def bin_quantiles(
    df: pd.DataFrame,
    col: str,
    *,
    q: int | Sequence[float] = 4,
    by: str | Sequence[str] | None = None,
    name: str | None = None,
    labels: Sequence[Any] | None = None,
    duplicates: Literal["raise", "drop"] = "raise",
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
    engine: Literal["auto", "pandas", "duckdb"] = "auto",
) -> pd.DataFrame:
    """分位数分箱（全局或分组），返回 0-基可空 Int64 或自定义标签，保留缺失位置。"""
    import math as _math
    import numpy as np
    import pandas as pd

    _validate_df(df)
    use_duck = _use_duckdb_engine(df, engine)
    _validate_col_name(col, "col")
    _normalize_cols(df, [col], field="col")
    _require_numeric_finite(df, [col])
    by_cols = _normalize_by(df, by, forbid=[col])
    if duplicates not in ("raise", "drop"):
        raise EngineError("INVALID_ARGUMENT", "duplicates 必须是 'raise' 或 'drop'。", field="duplicates")

    if isinstance(q, bool):
        raise EngineError("INVALID_ARGUMENT", "q 不能是布尔值。", field="q")
    if isinstance(q, int):
        if q < 2:
            raise EngineError("INVALID_ARGUMENT", "q 必须为大于等于 2 的整数。", field="q")
        q_arg: int | list[float] = q
        default_name = f"{col}_q{q}"
        expected_bins = q
    elif isinstance(q, Sequence) and not isinstance(q, (str, bytes)):
        q_list = [float(v) for v in q]
        if len(q_list) < 2 or any(not _math.isfinite(v) or v < 0.0 or v > 1.0 for v in q_list):
            raise EngineError("INVALID_ARGUMENT", "q 分位点序列必须均在 [0, 1] 内且至少包含 2 个点。", field="q")
        if any(b <= a for a, b in zip(q_list, q_list[1:])):
            raise EngineError("INVALID_ARGUMENT", "q 分位点序列必须严格递增。", field="q")
        q_arg = q_list
        default_name = f"{col}_qbin"
        expected_bins = len(q_list) - 1
    else:
        raise EngineError("INVALID_ARGUMENT", "q 必须是整数或严格递增的分位点序列。", field="q")

    if labels is not None:
        if isinstance(labels, (str, bytes)) or not isinstance(labels, Sequence) or len(labels) != expected_bins:
            raise EngineError("INVALID_ARGUMENT", f"labels 长度必须等于箱数 {expected_bins}。", field="labels")

    target = name if name is not None else default_name
    _validate_col_name(target, "name")
    out = df.copy(deep=True)
    _check_targets(out, [target], overwrite=overwrite)

    if use_duck:
        from . import duckdb_features as _df

        out[target] = _df.bin_quantiles(out, col, q=q_arg, by_cols=by_cols, labels=labels, duplicates=duplicates)
        _record_flow(out, flow, f"构造分位数分箱 {target}", reason)
        return out

    def _cut(s: pd.Series) -> pd.Series:
        non_na = s.dropna()
        if non_na.empty:
            return pd.Series([pd.NA] * len(s), index=s.index, dtype="Int64" if labels is None else "object")
        try:
            res = pd.qcut(
                s,
                q=q_arg,
                labels=False if labels is None else list(labels),
                duplicates=duplicates,
            )
        except ValueError as err:
            raise EngineError("INVALID_ARGUMENT", f"分位分箱失败（可能存在过多重复值）：{err}", field="q") from err
        if labels is None:
            return res.astype("Int64")
        return res

    vals = pd.to_numeric(out[col], errors="coerce").astype("float64")
    pos_index = pd.RangeIndex(len(out))
    pos_vals = pd.Series(vals.to_numpy(dtype=np.float64), index=pos_index, dtype="float64")
    if by_cols:
        pos_by = [pd.Series(out[c].to_numpy(), index=pos_index) for c in by_cols]
        pieces: list[pd.Series] = []
        for _, grp in pos_vals.groupby(pos_by, sort=False, dropna=False):
            pieces.append(_cut(grp))
        combined = pd.concat(pieces).sort_index()
        combined.index = out.index
        out[target] = combined.astype("Int64") if labels is None else combined
    else:
        cut_res = _cut(pos_vals)
        cut_res.index = out.index
        out[target] = cut_res

    _record_flow(out, flow, f"构造分位数分箱 {target}", reason)
    return out


def rolling_stat(
    df: pd.DataFrame,
    cols: str | Sequence[str],
    window: int,
    *,
    stat: Literal["mean", "std", "var", "sum", "min", "max", "median"] = "mean",
    min_periods: int | None = None,
    by: str | Sequence[str] | None = None,
    time: str | None = None,
    closed: Literal["right", "left", "both", "neither"] = "right",
    suffix: str | None = None,
    overwrite: bool = False,
    flow: Any = None,
    reason: str | None = None,
) -> pd.DataFrame:
    """滚动窗口统计（默认 min_periods=window），组内按时间稳定排序计算并还原原始行序与索引。"""
    import numpy as np
    import pandas as pd

    _validate_df(df)
    if type(window) is not int or window < 1:
        raise EngineError("INVALID_ARGUMENT", "window 必须是大于等于 1 的整数。", field="window")
    mp = window if min_periods is None else min_periods
    if type(mp) is not int or not (1 <= mp <= window):
        raise EngineError("INVALID_ARGUMENT", "min_periods 必须是 [1, window] 内的整数。", field="min_periods")
    if stat not in ("mean", "std", "var", "sum", "min", "max", "median"):
        raise EngineError("INVALID_ARGUMENT", f"不支持的滚动统计量：{stat}", field="stat")
    if closed not in ("right", "left", "both", "neither"):
        raise EngineError("INVALID_ARGUMENT", "closed 必须是 'right'、'left'、'both' 或 'neither'。", field="closed")

    col_list = _normalize_cols(df, cols, field="cols")
    by_cols = _normalize_by(df, by, forbid=col_list)
    _validate_panel_keys(df, by_cols, time)
    _require_numeric_finite(df, col_list)
    sfx = f"_roll{window}_{stat}" if suffix is None else suffix
    if type(sfx) is not str:
        raise EngineError("INVALID_ARGUMENT", "suffix 必须是字符串。", field="suffix")
    targets = [f"{c}{sfx}" for c in col_list]
    out = df.copy(deep=True)
    _check_targets(out, targets, overwrite=overwrite)

    n = len(out)
    work = out[[*by_cols, *([time] if time else []), *col_list]].copy()
    work["_ks_orig_pos"] = np.arange(n, dtype=np.int64)
    if time is not None:
        work = work.sort_values([*by_cols, time], kind="mergesort")
    orig_pos = work["_ks_orig_pos"].to_numpy(dtype=np.int64)
    inv_order = np.empty(n, dtype=np.int64)
    inv_order[orig_pos] = np.arange(n, dtype=np.int64)

    for col, target in zip(col_list, targets):
        vals = pd.to_numeric(work[col], errors="coerce").astype("float64")
        if by_cols:
            rolled = vals.groupby([work[c] for c in by_cols], sort=False, dropna=False).rolling(
                window=window, min_periods=mp, closed=closed
            )
            agg = getattr(rolled, stat)().reset_index(level=list(range(len(by_cols))), drop=True)
        else:
            rolled = vals.rolling(window=window, min_periods=mp, closed=closed)
            agg = getattr(rolled, stat)()
        restored = agg.iloc[inv_order].to_numpy(dtype=np.float64)
        out[target] = pd.Series(restored, index=out.index, dtype="float64")

    _record_flow(out, flow, f"构造滚动窗口({window}, {stat})：{', '.join(targets)}", reason)
    return out
