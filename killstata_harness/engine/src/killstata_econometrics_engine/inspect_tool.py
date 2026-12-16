"""受管只读数据探查入口：仅调用 read_table 输出受限样例行与多表合并键诊断。

绝不执行任意代码，不拟合模型，不写入输入或工作区文件。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import numpy as np
    import pandas as pd

from .errors import EngineError
from .research_identity import make_read_identity
from .tables import EXCEL_FORMATS, read_table

MAX_SAMPLE_ROWS = 20
MAX_SAMPLE_COLS = 40
MAX_CELL_CHARS = 120
MAX_MERGE_KEYS = 4
MAX_WARNINGS = 10
MAX_COLLINEARITY_COLS = 20
MIN_COLLINEARITY_COLS = 2
MAX_MISSING_AUDIT_COLS = 20
MAX_MISSING_DEFAULT_COLS = 60
MAX_MISSING_ID_COLS = 6
MAX_MISSING_ROW_SAMPLES = 20
MAX_GROUP_VALUES = 60
MAX_COHORT_BUCKETS = 200
_AUTO_ID_TOKENS = ("省", "市", "地区", "县", "entity", "id", "year", "年", "time")


def _read_confirmed_table(path: str) -> tuple[pd.DataFrame, dict[str, Any], str]:
    df = read_table(path, cache=True, verbose=False, row_id_column=None)
    receipt = df.attrs["read_receipt"]
    if receipt["format"] in EXCEL_FORMATS and receipt["confirmedByUser"] is not True:
        raise EngineError("READ_SPEC_REQUIRED", "Excel 必须先由用户确认读取方式。")
    read_hash = make_read_identity(receipt["sha256"], receipt["effectiveReadSpec"], [])["read_sha256"]
    return df, receipt, read_hash


def _serialize_cell(value: Any) -> tuple[Any, bool]:
    import pandas as pd

    if value is None:
        return None, False
    try:
        if pd.isna(value):
            return None, False
    except (TypeError, ValueError):
        pass
    if isinstance(value, bool):
        return value, False
    if hasattr(value, "item") and callable(value.item):
        try:
            value = value.item()
        except Exception:
            pass
    if isinstance(value, bool):
        return value, False
    if isinstance(value, int):
        return value, False
    if isinstance(value, float):
        return (value if math.isfinite(value) else None), False
    if isinstance(value, (_dt.datetime, _dt.date, _dt.time, pd.Timestamp)):
        return value.isoformat(), False
    text = str(value)
    if len(text) > MAX_CELL_CHARS:
        return text[:MAX_CELL_CHARS] + "…", True
    return text, False


def _dtype_family(series: pd.Series) -> str:
    import pandas as pd

    if pd.api.types.is_bool_dtype(series):
        return "bool"
    if pd.api.types.is_numeric_dtype(series):
        return "numeric"
    if pd.api.types.is_datetime64_any_dtype(series):
        return "datetime"
    return "text"


def _key_component(value: Any) -> Any:
    import pandas as pd

    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if hasattr(value, "item") and callable(value.item):
        try:
            value = value.item()
        except Exception:
            pass
    if isinstance(value, bool):
        return ("bool", value)
    if isinstance(value, int):
        return ("num", value)
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return ("num", int(value)) if value.is_integer() else ("num", value)
    if isinstance(value, (_dt.datetime, _dt.date, _dt.time, pd.Timestamp)):
        return ("date", value.isoformat())
    return ("str", str(value))


def _key_counts(df: pd.DataFrame, cols: list[str]) -> tuple[int, dict[tuple[Any, ...], int]]:
    series_list = [df[c].tolist() for c in cols]
    null_rows = 0
    counts: dict[tuple[Any, ...], int] = {}
    nrows = len(df)
    for idx in range(nrows):
        raw_vals = [_key_component(series_list[c_idx][idx]) for c_idx in range(len(cols))]
        if any(v is None for v in raw_vals):
            null_rows += 1
            continue
        key = tuple(raw_vals)
        counts[key] = counts.get(key, 0) + 1
    return null_rows, counts


def run_sample(args: argparse.Namespace) -> dict[str, Any]:
    if not 1 <= args.rows <= MAX_SAMPLE_ROWS:
        raise EngineError("INVALID_ARGUMENT", f"rows 必须在 1 到 {MAX_SAMPLE_ROWS} 之间。")
    if not 1 <= args.max_cols <= MAX_SAMPLE_COLS:
        raise EngineError("INVALID_ARGUMENT", f"max-cols 必须在 1 到 {MAX_SAMPLE_COLS} 之间。")
    requested_cols: list[str] | None = None
    if args.columns is not None:
        parsed = json.loads(args.columns)
        if not isinstance(parsed, list) or not parsed or not all(isinstance(c, str) and c for c in parsed):
            raise EngineError("INVALID_ARGUMENT", "columns 必须是非空列名字符串数组。")
        if len(set(parsed)) != len(parsed):
            raise EngineError("INVALID_ARGUMENT", "columns 不能包含重复列名。")
        requested_cols = parsed

    df, receipt, read_hash = _read_confirmed_table(args.input)
    all_cols = list(df.columns)
    if requested_cols is not None:
        missing = [c for c in requested_cols if c not in all_cols]
        if missing:
            raise EngineError("DATA_COLUMN_MISSING", f"请求的列不存在：{'、'.join(missing)}")
        selected_cols = requested_cols[: args.max_cols]
        omitted = len(all_cols) - len(selected_cols)
    else:
        selected_cols = all_cols[: args.max_cols]
        omitted = max(0, len(all_cols) - len(selected_cols))

    head_df = df[selected_cols].head(args.rows)
    rows: list[dict[str, Any]] = []
    clipped = 0
    for idx in range(len(head_df)):
        row: dict[str, Any] = {}
        for col in selected_cols:
            cell, was_clipped = _serialize_cell(head_df.iloc[idx][col])
            if was_clipped:
                clipped += 1
            row[col] = cell
        rows.append(row)

    warnings = [str(w)[:200] for w in (receipt.get("warnings") or [])[:MAX_WARNINGS]]
    return {
        "schema": "killstata_inspect_sample",
        "version": 1,
        "inputName": Path(args.input).name,
        "sha256": receipt["sha256"],
        "readSpecHash": read_hash,
        "rowsTotal": int(len(df)),
        "colsTotal": int(len(all_cols)),
        "columns": selected_cols,
        "sampledRows": len(rows),
        "rows": rows,
        "omittedColumns": int(omitted),
        "clippedCells": clipped,
        "readWarnings": warnings,
    }


def _parse_key_list(raw: str, flag: str) -> list[str]:
    parsed = json.loads(raw)
    if (
        not isinstance(parsed, list)
        or not 1 <= len(parsed) <= MAX_MERGE_KEYS
        or not all(isinstance(c, str) and bool(c) for c in parsed)
        or len(set(parsed)) != len(parsed)
    ):
        raise EngineError("INVALID_ARGUMENT", f"{flag} 必须是 1 到 {MAX_MERGE_KEYS} 个不重复的非空列名。")
    return parsed


def run_merge_check(args: argparse.Namespace) -> dict[str, Any]:
    left_on = _parse_key_list(args.left_on, "left-on")
    right_on = _parse_key_list(args.right_on, "right-on")
    if len(left_on) != len(right_on):
        raise EngineError("INVALID_ARGUMENT", "leftOn 与 rightOn 的键数量必须一致。")

    left_df, left_receipt, left_read_hash = _read_confirmed_table(args.left)
    right_df, right_receipt, right_read_hash = _read_confirmed_table(args.right)

    left_missing = [c for c in left_on if c not in left_df.columns]
    if left_missing:
        raise EngineError("DATA_COLUMN_MISSING", f"左表缺少合并键列：{'、'.join(left_missing)}")
    right_missing = [c for c in right_on if c not in right_df.columns]
    if right_missing:
        raise EngineError("DATA_COLUMN_MISSING", f"右表缺少合并键列：{'、'.join(right_missing)}")

    left_null_rows, left_counts = _key_counts(left_df, left_on)
    right_null_rows, right_counts = _key_counts(right_df, right_on)

    left_dup_rows = sum(cnt - 1 for cnt in left_counts.values() if cnt > 1)
    right_dup_rows = sum(cnt - 1 for cnt in right_counts.values() if cnt > 1)

    left_keys = set(left_counts.keys())
    right_keys = set(right_counts.keys())
    both = left_keys & right_keys
    left_only = left_keys - right_keys
    right_only = right_keys - left_keys

    left_matched_rows = sum(left_counts[k] for k in both)
    right_matched_rows = sum(right_counts[k] for k in both)

    if left_dup_rows > 0 and right_dup_rows > 0:
        rel = "m:m"
    elif left_dup_rows > 0:
        rel = "m:1"
    elif right_dup_rows > 0:
        rel = "1:m"
    else:
        rel = "1:1"

    dtype_mismatches = []
    for lc, rc in zip(left_on, right_on):
        lf = _dtype_family(left_df[lc])
        rf = _dtype_family(right_df[rc])
        if lf != rf:
            dtype_mismatches.append({
                "leftColumn": lc,
                "leftDtype": str(left_df[lc].dtype),
                "rightColumn": rc,
                "rightDtype": str(right_df[rc].dtype),
            })

    return {
        "schema": "killstata_inspect_merge_check",
        "version": 1,
        "leftInput": Path(args.left).name,
        "leftSha256": left_receipt["sha256"],
        "leftReadSpecHash": left_read_hash,
        "rightInput": Path(args.right).name,
        "rightSha256": right_receipt["sha256"],
        "rightReadSpecHash": right_read_hash,
        "leftOn": left_on,
        "rightOn": right_on,
        "leftRows": int(len(left_df)),
        "rightRows": int(len(right_df)),
        "leftNullKeyRows": int(left_null_rows),
        "rightNullKeyRows": int(right_null_rows),
        "leftDistinctKeys": int(len(left_keys)),
        "rightDistinctKeys": int(len(right_keys)),
        "leftDuplicateKeyRows": int(left_dup_rows),
        "rightDuplicateKeyRows": int(right_dup_rows),
        "matchedKeys": int(len(both)),
        "leftOnlyKeys": int(len(left_only)),
        "rightOnlyKeys": int(len(right_only)),
        "leftMatchedRows": int(left_matched_rows),
        "rightMatchedRows": int(right_matched_rows),
        "inferredRelationship": rel,
        "dtypeMismatches": dtype_mismatches,
        "readWarnings": {
            "left": [str(w)[:200] for w in (left_receipt.get("warnings") or [])[:MAX_WARNINGS]],
            "right": [str(w)[:200] for w in (right_receipt.get("warnings") or [])[:MAX_WARNINGS]],
        },
    }


def _parse_col_list(raw: str, flag: str, min_items: int, max_items: int) -> list[str]:
    try:
        parsed = json.loads(raw)
    except ValueError as err:
        raise EngineError("INVALID_ARGUMENT", f"{flag} 必须是合法 JSON 字符串数组。") from err
    if (
        not isinstance(parsed, list)
        or not min_items <= len(parsed) <= max_items
        or not all(isinstance(c, str) and bool(c) and "\x00" not in c for c in parsed)
        or len(set(parsed)) != len(parsed)
    ):
        raise EngineError("INVALID_ARGUMENT", f"{flag} 必须是 {min_items} 到 {max_items} 个不重复的非空列名。")
    return parsed


def _rref_rows(matrix: np.ndarray, tol: float = 1e-10) -> tuple[np.ndarray, list[int]]:
    """对零空间基矩阵做简化行阶梯形（RREF）变换，拆分稀疏线性恒等式。"""
    import numpy as np

    mat = np.array(matrix, dtype=np.float64, copy=True)
    n_rows, n_cols = mat.shape
    pivots: list[int] = []
    row_idx = 0
    for col_idx in range(n_cols):
        if row_idx >= n_rows:
            break
        rel = np.abs(mat[row_idx:, col_idx])
        best_offset = int(np.argmax(rel))
        if rel[best_offset] <= tol:
            continue
        pivot_row = row_idx + best_offset
        if pivot_row != row_idx:
            mat[[row_idx, pivot_row]] = mat[[pivot_row, row_idx]]
        mat[row_idx] = mat[row_idx] / mat[row_idx, col_idx]
        for r in range(n_rows):
            if r != row_idx and abs(mat[r, col_idx]) > tol:
                mat[r] = mat[r] - mat[r, col_idx] * mat[row_idx]
        pivots.append(col_idx)
        row_idx += 1
    return mat[:row_idx], pivots


def _format_coeff(val: float) -> str:
    nearest = round(val)
    if abs(val - nearest) <= 1e-7:
        return str(int(nearest))
    return f"{val:.6g}"


def _svd_summary(mat: np.ndarray, tol_rel: float = 1e-10, *, compute_uv: bool = True) -> tuple[int, float | str | None, np.ndarray, np.ndarray]:
    import numpy as np

    mat = np.asarray(mat, dtype=np.float64)
    if mat.size == 0:
        return 0, None, np.array([], dtype=np.float64), np.empty((0, 0), dtype=np.float64)
    if not np.all(np.isfinite(mat)):
        mat = np.nan_to_num(mat, nan=0.0, posinf=0.0, neginf=0.0)
    if compute_uv:
        _, s, vt = np.linalg.svd(mat, full_matrices=False)
    else:
        s = np.linalg.svd(mat, compute_uv=False)
        vt = np.empty((0, 0), dtype=np.float64)
    if len(s) == 0 or s[0] <= 0.0:
        return 0, None, s, vt
    tol = tol_rel * float(s[0])
    rank = int(np.sum(s > tol))
    if len(s) < mat.shape[1] or s[-1] <= tol:
        cond: float | str | None = "inf"
    else:
        cond = round(float(s[0] / s[-1]), 4)
    return rank, cond, s, vt


def run_collinearity(args: argparse.Namespace) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    cols = _parse_col_list(args.columns, "columns", MIN_COLLINEARITY_COLS, MAX_COLLINEARITY_COLS)
    df, receipt, read_hash = _read_confirmed_table(args.input)
    missing = [c for c in cols if c not in df.columns]
    if missing:
        raise EngineError("DATA_COLUMN_MISSING", f"请求的列不存在：{'、'.join(missing)}")
    non_numeric = [
        c for c in cols
        if pd.api.types.is_bool_dtype(df[c]) or not pd.api.types.is_numeric_dtype(df[c])
    ]
    if non_numeric:
        raise EngineError("INVALID_ARGUMENT", f"collinearity 仅支持数值列，非数值列：{'、'.join(non_numeric)}")

    arr_all = df[cols].to_numpy(dtype=np.float64, na_value=np.nan)
    valid_mask = np.all(np.isfinite(arr_all), axis=1)
    x_mat = arr_all[valid_mask]
    rows_total = int(len(df))
    complete_rows = int(x_mat.shape[0])
    if complete_rows < 2:
        raise EngineError("INVALID_ARGUMENT", f"无缺失且有限的交集样本仅 {complete_rows} 行，无法计算共线性诊断。")

    x_centered = x_mat - np.mean(x_mat, axis=0, keepdims=True)
    norms = np.linalg.norm(x_centered, axis=0)
    raw_norms = np.linalg.norm(x_mat, axis=0)
    p = len(cols)

    corr_matrix: list[list[float | None]] = []
    high_pairs: list[dict[str, Any]] = []
    zero_var_cols: list[str] = []
    for i in range(p):
        if norms[i] <= 1e-12 * max(float(raw_norms[i]), 1.0):
            zero_var_cols.append(cols[i])
    for i in range(p):
        row_corr: list[float | None] = []
        for j in range(p):
            if cols[i] in zero_var_cols or cols[j] in zero_var_cols:
                row_corr.append(None)
            elif i == j:
                row_corr.append(1.0)
            else:
                r = float(np.dot(x_centered[:, i], x_centered[:, j]) / (norms[i] * norms[j]))
                r = max(-1.0, min(1.0, r))
                r_round = round(r, 4)
                row_corr.append(r_round)
                if j > i and abs(r) >= 0.90:
                    high_pairs.append({"colA": cols[i], "colB": cols[j], "r": r_round})
        corr_matrix.append(row_corr)
    high_pairs.sort(key=lambda item: (-abs(item["r"]), item["colA"], item["colB"]))

    raw_rank, raw_cond, _, _ = _svd_summary(x_mat, compute_uv=False)
    cen_rank, cen_cond, s_cen, vt_cen = _svd_summary(x_centered, compute_uv=(complete_rows > p))

    # 逐列 VIF（仅基于中心化投影的标量 R^2，绝不返回任何斜率/t/p）
    vif: dict[str, float | str | None] = {}
    exact_collinear_cols: list[str] = []
    for j in range(p):
        col = cols[j]
        if col in zero_var_cols:
            vif[col] = None
            continue
        y_c = x_centered[:, j]
        other_idx = [k for k in range(p) if k != j]
        x_other = x_centered[:, other_idx]
        coef, *_ = np.linalg.lstsq(x_other, y_c, rcond=1e-12)
        resid = y_c - x_other @ coef
        ss_res = float(np.dot(resid, resid))
        ss_tot = float(np.dot(y_c, y_c))
        one_minus_r2 = ss_res / ss_tot if ss_tot > 0.0 else 0.0
        if one_minus_r2 <= 1e-10:
            vif[col] = "inf"
            exact_collinear_cols.append(col)
        else:
            vif[col] = round(float(1.0 / one_minus_r2), 4)

    # SVD 零空间提取精确线性恒等式（当且仅当样本行数足够识别结构恒等式）
    underdetermined = complete_rows <= p
    identities: list[dict[str, Any]] = []
    if not underdetermined and len(s_cen) > 0:
        tol_cen = 1e-10 * float(s_cen[0]) if s_cen[0] > 0.0 else 0.0
        null_vecs: list[np.ndarray] = []
        for idx in range(p):
            if idx >= len(s_cen) or s_cen[idx] <= tol_cen:
                null_vecs.append(vt_cen[idx])
        if null_vecs:
            rref, pivots = _rref_rows(np.vstack(null_vecs), tol=1e-9)
            for row_vec, pivot_idx in zip(rref, pivots):
                lhs_col = cols[pivot_idx]
                terms: list[dict[str, Any]] = []
                rhs_vals = np.zeros(complete_rows, dtype=np.float64)
                for k in range(p):
                    if k == pivot_idx:
                        continue
                    coef_val = -float(row_vec[k])
                    if abs(coef_val) <= 1e-9:
                        continue
                    clean_coef = float(round(coef_val)) if abs(coef_val - round(coef_val)) <= 1e-7 else round(coef_val, 8)
                    terms.append({"column": cols[k], "coefficient": clean_coef})
                    rhs_vals += clean_coef * x_mat[:, k]
                lhs_vals = x_mat[:, pivot_idx]
                scale = max(1.0, float(np.max(np.abs(lhs_vals))))
                diff = lhs_vals - rhs_vals
                intercept = float(np.mean(diff))
                if abs(intercept) <= 1e-10 * scale:
                    intercept = 0.0
                    max_abs_err = float(np.max(np.abs(diff)))
                else:
                    intercept = float(round(intercept)) if abs(intercept - round(intercept)) <= 1e-7 else round(intercept, 8)
                    max_abs_err = float(np.max(np.abs(diff - intercept)))
                if max_abs_err > 1e-8 * scale:
                    continue
                pieces: list[str] = []
                for idx_t, term in enumerate(terms):
                    c_val = term["coefficient"]
                    if idx_t == 0:
                        prefix = "-" if c_val < 0 else ""
                        pieces.append(f"{prefix}{_format_coeff(abs(c_val))} * {term['column']}")
                    else:
                        sign = " - " if c_val < 0 else " + "
                        pieces.append(f"{sign}{_format_coeff(abs(c_val))} * {term['column']}")
                if intercept != 0.0 or not pieces:
                    if not pieces:
                        pieces.append(_format_coeff(intercept))
                    else:
                        sign = " - " if intercept < 0 else " + "
                        pieces.append(f"{sign}{_format_coeff(abs(intercept))}")
                equation = f"{lhs_col} = {''.join(pieces)}"
                identities.append({
                    "lhs": lhs_col,
                    "terms": terms,
                    "intercept": intercept,
                    "equation": equation,
                    "maxAbsError": float(f"{max_abs_err:.3e}"),
                })

    notes: list[str] = []
    if zero_var_cols:
        notes.append(f"常量列（零方差，VIF 为 null）：{'、'.join(zero_var_cols)}。")
    if exact_collinear_cols:
        notes.append(f"检测到精确线性共线列（VIF 为 \"inf\"）：{'、'.join(exact_collinear_cols)}。")
    if underdetermined:
        notes.append(f"有效完整行数（{complete_rows}）不大于列数（{p}），跳过零空间恒等式提取。")

    warnings = [str(w)[:200] for w in (receipt.get("warnings") or [])[:MAX_WARNINGS]]
    return {
        "schema": "killstata_inspect_collinearity",
        "version": 1,
        "inputName": Path(args.input).name,
        "sha256": receipt["sha256"],
        "readSpecHash": read_hash,
        "rowsTotal": rows_total,
        "completeRows": complete_rows,
        "droppedMissingRows": rows_total - complete_rows,
        "columns": cols,
        "correlationMatrix": corr_matrix,
        "highCorrelations": high_pairs,
        "rank": cen_rank,
        "rawRank": raw_rank,
        "conditionNumber": cen_cond,
        "rawConditionNumber": raw_cond,
        "raw": {"rank": raw_rank, "fullRank": p, "conditionNumber": raw_cond},
        "centered": {"rank": cen_rank, "fullRank": p, "conditionNumber": cen_cond},
        "vif": vif,
        "exactCollinearColumns": exact_collinear_cols,
        "zeroVarianceColumns": zero_var_cols,
        "linearIdentities": identities,
        "notes": notes,
        "readWarnings": warnings,
    }


def _detect_fe_absorbed_columns(df: Any, candidate_cols: list[str], fe_cols: list[str]) -> list[dict[str, str]]:
    import numpy as np
    import pandas as pd
    absorbed: list[dict[str, str]] = []
    seen: set[str] = set()
    for fe in fe_cols:
        if fe not in df.columns:
            continue
        fe_ok = df[fe].notna()
        if int(fe_ok.sum()) < 2 or int((df.loc[fe_ok].groupby(fe, observed=True).size() >= 2).sum()) == 0:
            continue
        for col in candidate_cols:
            if col in seen or col not in df.columns:
                continue
            hit = col == fe
            if not hit:
                sub = df.loc[fe_ok & df[col].notna(), [fe, col]]
                if len(sub) < 2:
                    continue
                if pd.api.types.is_numeric_dtype(sub[col]) and not pd.api.types.is_bool_dtype(sub[col]) and not pd.api.types.is_complex_dtype(sub[col]):
                    vals = pd.to_numeric(sub[col], errors="coerce").to_numpy(dtype=np.float64)
                    fin = np.isfinite(vals)
                    if int(fin.sum()) < 2:
                        continue
                    g = pd.DataFrame({"_f": sub.loc[fin, fe].to_numpy(), "_v": vals[fin]}).groupby("_f", observed=True)["_v"].agg(["min", "max", "size"])
                    m = g[g["size"] >= 2]
                    hit = len(m) > 0 and bool(((m["max"] - m["min"]) <= 1e-12 * np.maximum(np.abs(m["max"]), np.abs(m["min"]))).all())
                else:
                    gb = sub.groupby(fe, observed=True)[col]
                    try:
                        hit = int((gb.size() >= 2).sum()) > 0 and int(gb.nunique(dropna=True).max()) <= 1
                    except TypeError:
                        hit = False
            if hit:
                absorbed.append({"column": col, "fixedEffect": fe})
                seen.add(col)
    return absorbed


def check_spec_collinearity(input_path: str | Path, columns: list[str], fixed_effects: list[str] | None = None, *, _df: Any = None) -> dict[str, Any]:
    """Deterministically check SVD rank / exact nullspace & FE absorption on candidate spec columns (no raw rows)."""
    import numpy as np
    import pandas as pd
    cols_req = list(dict.fromkeys(str(c).strip() for c in columns if isinstance(c, str) and c.strip()))
    fe_req = list(dict.fromkeys(str(c).strip() for c in (fixed_effects or []) if isinstance(c, str) and c.strip()))
    if len(cols_req) < 2 and not (len(cols_req) >= 1 and fe_req):
        return {"ok": True, "collinear": False, "skipped": True, "rank": len(cols_req), "numCols": len(cols_req), "feAbsorbedCols": []}
    df = _df if _df is not None else _read_confirmed_table(str(input_path))[0]
    present_cols = [c for c in cols_req if c in df.columns]
    fe_absorbed = _detect_fe_absorbed_columns(df, present_cols, fe_req) if fe_req else []
    num_cols = [c for c in present_cols if not pd.api.types.is_bool_dtype(df[c]) and not pd.api.types.is_complex_dtype(df[c]) and pd.api.types.is_numeric_dtype(df[c])]
    def _fe_only_result() -> dict[str, Any]:
        drops = [x["column"] for x in fe_absorbed]
        desc = "、".join(f"{x['column']}（被 {x['fixedEffect']} 吸收）" for x in fe_absorbed)
        return {"ok": True, "collinear": True, "skipped": False, "inputName": Path(input_path).name, "rank": max(0, len(present_cols) - len(drops)), "numCols": len(present_cols), "exactCollinearCols": [], "zeroVarCols": [], "feAbsorbedCols": fe_absorbed, "identities": [], "dropCandidates": drops, "dropSuggestion": f"检测到变量被固定效应完全吸收（组内无变异）：{desc}，请移除该非时变列或调整固定效应设定。"}
    if len(num_cols) < 2:
        return _fe_only_result() if fe_absorbed else {"ok": True, "collinear": False, "skipped": True, "rank": len(num_cols), "numCols": len(num_cols), "feAbsorbedCols": []}
    arr_all = df[num_cols].to_numpy(dtype=np.float64)
    x_mat = arr_all[np.all(np.isfinite(arr_all), axis=1)]
    complete_rows, p = int(x_mat.shape[0]), len(num_cols)
    if complete_rows <= p:
        return _fe_only_result() if fe_absorbed else {"ok": True, "collinear": False, "skipped": True, "rank": complete_rows, "numCols": p, "feAbsorbedCols": []}

    x_centered = x_mat - np.mean(x_mat, axis=0, keepdims=True)
    norms = np.linalg.norm(x_centered, axis=0)
    raw_norms = np.linalg.norm(x_mat, axis=0)
    zero_var_cols = [num_cols[i] for i in range(p) if norms[i] <= 1e-12 * max(float(raw_norms[i]), 1.0)]

    cen_rank, cen_cond, s_cen, vt_cen = _svd_summary(x_centered, compute_uv=True)
    exact_collinear_cols: list[str] = []
    for j in range(p):
        col = num_cols[j]
        if col in zero_var_cols:
            continue
        y_c = x_centered[:, j]
        x_other = x_centered[:, [k for k in range(p) if k != j]]
        coef, *_ = np.linalg.lstsq(x_other, y_c, rcond=1e-12)
        resid = y_c - x_other @ coef
        ss_tot = float(np.dot(y_c, y_c))
        one_minus_r2 = (float(np.dot(resid, resid)) / ss_tot) if ss_tot > 0.0 else 0.0
        if one_minus_r2 <= 1e-10:
            exact_collinear_cols.append(col)

    identities: list[dict[str, Any]] = []
    if len(s_cen) > 0:
        tol_cen = 1e-10 * float(s_cen[0]) if s_cen[0] > 0.0 else 0.0
        null_vecs = [vt_cen[idx] for idx in range(p) if idx >= len(s_cen) or s_cen[idx] <= tol_cen]
        if null_vecs:
            rref, pivots = _rref_rows(np.vstack(null_vecs), tol=1e-9)
            for row_vec, pivot_idx in zip(rref, pivots):
                lhs_col = num_cols[pivot_idx]
                terms: list[dict[str, Any]] = []
                rhs_vals = np.zeros(complete_rows, dtype=np.float64)
                for k in range(p):
                    if k == pivot_idx:
                        continue
                    coef_val = -float(row_vec[k])
                    if abs(coef_val) <= 1e-9:
                        continue
                    clean_coef = float(round(coef_val)) if abs(coef_val - round(coef_val)) <= 1e-7 else round(coef_val, 8)
                    terms.append({"column": num_cols[k], "coefficient": clean_coef})
                    rhs_vals += clean_coef * x_mat[:, k]
                lhs_vals = x_mat[:, pivot_idx]
                scale = max(1.0, float(np.max(np.abs(lhs_vals))))
                diff = lhs_vals - rhs_vals
                intercept = float(np.mean(diff))
                if abs(intercept) <= 1e-10 * scale:
                    intercept = 0.0
                    max_abs_err = float(np.max(np.abs(diff)))
                else:
                    intercept = float(round(intercept)) if abs(intercept - round(intercept)) <= 1e-7 else round(intercept, 8)
                    max_abs_err = float(np.max(np.abs(diff - intercept)))
                if max_abs_err > 1e-8 * scale:
                    continue
                pieces: list[str] = []
                for idx_t, term in enumerate(terms):
                    c_val = term["coefficient"]
                    prefix = "-" if idx_t == 0 and c_val < 0 else ("" if idx_t == 0 else (" - " if c_val < 0 else " + "))
                    pieces.append(f"{prefix}{_format_coeff(abs(c_val))} * {term['column']}")
                if intercept != 0.0 or not pieces:
                    if not pieces:
                        pieces.append(_format_coeff(intercept))
                    else:
                        pieces.append(f"{' - ' if intercept < 0 else ' + '}{_format_coeff(abs(intercept))}")
                identities.append({"lhs": lhs_col, "terms": terms, "intercept": intercept, "equation": f"{lhs_col} = {''.join(pieces)}"})

    fe_drops = [item["column"] for item in fe_absorbed]
    svd_collinear = bool(cen_rank < p or identities or exact_collinear_cols or zero_var_cols)
    is_collinear = bool(svd_collinear or fe_absorbed)
    drop_candidates = list(dict.fromkeys([*(item["lhs"] for item in identities), *exact_collinear_cols, *zero_var_cols, *fe_drops]))
    drop_suggestion = ""
    if is_collinear:
        if fe_absorbed and not svd_collinear:
            fe_desc = "、".join(f"{item['column']}（被 {item['fixedEffect']} 吸收）" for item in fe_absorbed)
            drop_suggestion = f"检测到变量被固定效应完全吸收（组内无变异）：{fe_desc}，请移除该非时变列或调整固定效应设定。"
        elif identities:
            drop_suggestion = f"建议剔除基准/冗余列（{', '.join(drop_candidates)}），恒等式：{identities[0]['equation']}。"
        elif drop_candidates:
            drop_suggestion = f"建议剔除基准/零方差列（{', '.join(drop_candidates)}）。"
    eff_rank = int(max(0, p - len([c for c in fe_drops if c in num_cols])) if (fe_absorbed and not svd_collinear) else cen_rank)
    return {"ok": True, "collinear": is_collinear, "skipped": False, "inputName": Path(input_path).name, "rank": eff_rank, "numCols": int(p), "conditionNumber": cen_cond, "exactCollinearCols": exact_collinear_cols, "zeroVarCols": zero_var_cols, "feAbsorbedCols": fe_absorbed, "identities": identities, "dropCandidates": drop_candidates, "dropSuggestion": drop_suggestion}


def run_spec_collinearity(args: argparse.Namespace) -> dict[str, Any]:
    raw_fe = getattr(args, "fixed_effects", None)
    fe_cols = _parse_col_list(raw_fe, "fixed-effects", 0, MAX_COLLINEARITY_COLS) if (raw_fe and raw_fe.strip()) else []
    cols = _parse_col_list(args.columns, "columns", 1 if fe_cols else MIN_COLLINEARITY_COLS, MAX_COLLINEARITY_COLS)
    if args.input:
        return check_spec_collinearity(args.input, cols, fixed_effects=fe_cols)
    inputs_dir = Path(args.inputs_dir)
    if not inputs_dir.is_dir():
        return {"ok": True, "collinear": False, "skipped": True, "feAbsorbedCols": []}
    tabular_exts = {".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".dta", ".sav", ".zsav", ".parquet", ".pq"}
    matched: list[tuple[int, Path, Any]] = []
    for cand in sorted(p for p in inputs_dir.iterdir() if p.is_file() and not p.is_symlink() and not p.name.startswith(".") and p.suffix.lower() in tabular_exts):
        try:
            df = _read_confirmed_table(str(cand))[0]
        except Exception:
            continue
        if all(c in df.columns for c in cols):
            matched.append((sum(1 for f in fe_cols if f in df.columns), cand, df))
    if not matched:
        return {"ok": True, "collinear": False, "skipped": True, "feAbsorbedCols": []}
    top_fe = max(item[0] for item in matched)
    best = [item for item in matched if item[0] == top_fe]
    return {"ok": True, "collinear": False, "skipped": True, "ambiguous": True, "feAbsorbedCols": []} if len(best) > 1 else check_spec_collinearity(best[0][1], cols, fixed_effects=fe_cols, _df=best[0][2])


def _auto_detect_id_columns(columns: list[str]) -> list[str]:
    matched: list[str] = []
    for col in columns:
        low = col.lower()
        if any(tok in low for tok in _AUTO_ID_TOKENS):
            matched.append(col)
            if len(matched) >= MAX_MISSING_ID_COLS:
                break
    return matched


def run_missing_audit(args: argparse.Namespace) -> dict[str, Any]:
    import numpy as np

    df, receipt, read_hash = _read_confirmed_table(args.input)
    all_cols = list(df.columns)

    if args.columns is not None:
        audited_cols = _parse_col_list(args.columns, "columns", 1, MAX_MISSING_AUDIT_COLS)
        missing = [c for c in audited_cols if c not in all_cols]
        if missing:
            raise EngineError("DATA_COLUMN_MISSING", f"请求的列不存在：{'、'.join(missing)}")
        omitted = len(all_cols) - len(audited_cols)
    else:
        audited_cols = all_cols[:MAX_MISSING_DEFAULT_COLS]
        omitted = max(0, len(all_cols) - len(audited_cols))

    if args.id_columns is not None:
        id_cols = _parse_col_list(args.id_columns, "id-columns", 1, MAX_MISSING_ID_COLS)
        missing_ids = [c for c in id_cols if c not in all_cols]
        if missing_ids:
            raise EngineError("DATA_COLUMN_MISSING", f"请求的标识列不存在：{'、'.join(missing_ids)}")
    else:
        id_cols = _auto_detect_id_columns(all_cols)

    rows_total = int(len(df))
    na_df = df[audited_cols].isna()
    missing_by_col = {col: int(na_df[col].sum()) for col in audited_cols}
    any_missing = na_df.any(axis=1)
    incomplete_rows = int(any_missing.sum())
    complete_rows = rows_total - incomplete_rows

    missing_positions = np.flatnonzero(any_missing.to_numpy(dtype=bool))
    samples: list[dict[str, Any]] = []
    for pos in missing_positions[:MAX_MISSING_ROW_SAMPLES]:
        idx = int(pos)
        row_na = na_df.iloc[idx]
        miss_cols = [col for col in audited_cols if bool(row_na[col])]
        id_vals: dict[str, Any] = {}
        for id_col in id_cols:
            cell, _ = _serialize_cell(df.iloc[idx][id_col])
            id_vals[id_col] = cell
        samples.append({
            "rowNumber": idx + 1,
            "missingColumns": miss_cols,
            "ids": id_vals,
        })

    warnings = [str(w)[:200] for w in (receipt.get("warnings") or [])[:MAX_WARNINGS]]
    return {
        "schema": "killstata_inspect_missing_audit",
        "version": 1,
        "inputName": Path(args.input).name,
        "sha256": receipt["sha256"],
        "readSpecHash": read_hash,
        "rowsTotal": rows_total,
        "auditedColumns": audited_cols,
        "omittedColumns": int(omitted),
        "idColumns": id_cols,
        "missingByColumn": missing_by_col,
        "completeRows": complete_rows,
        "incompleteRows": incomplete_rows,
        "incompleteRate": round(incomplete_rows / rows_total, 6) if rows_total > 0 else 0.0,
        "sampleTruncated": incomplete_rows > len(samples),
        "missingRowSamples": samples,
        "readWarnings": warnings,
    }


def _time_sort_key(comp: tuple[str, Any]) -> tuple[int, Any]:
    kind, val = comp
    if kind == "num":
        return (0, float(val))
    if kind == "date":
        return (1, str(val))
    return (2, str(val))


def _binary_treatment_value(value: Any) -> int | None:
    """将 0/1 数值或布尔值规整为 int 0/1；缺失返回 None；非法值返回 -1。"""
    import pandas as pd

    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if hasattr(value, "item") and callable(value.item):
        try:
            value = value.item()
        except Exception:
            pass
    if isinstance(value, bool):
        return 1 if value else 0
    if isinstance(value, int):
        return value if value in (0, 1) else -1
    if isinstance(value, float):
        if not math.isfinite(value):
            return -1
        if value == 0.0:
            return 0
        if value == 1.0:
            return 1
        return -1
    return -1


def run_panel_coverage(args: argparse.Namespace) -> dict[str, Any]:
    entity_col = args.entity_column
    time_col = args.time_column
    group_col = args.group_column
    treat_col = args.treatment_column

    if not entity_col or not time_col or entity_col == time_col:
        raise EngineError("INVALID_ARGUMENT", "entityColumn 与 timeColumn 必须是非空且不同的列名。")

    df, receipt, read_hash = _read_confirmed_table(args.input)
    required_cols = [entity_col, time_col]
    if group_col is not None:
        required_cols.append(group_col)
    if treat_col is not None:
        required_cols.append(treat_col)
    missing = [c for c in required_cols if c not in df.columns]
    if missing:
        raise EngineError("DATA_COLUMN_MISSING", f"请求的列不存在：{'、'.join(missing)}")

    rows_total = int(len(df))
    ent_raw = df[entity_col].tolist()
    time_raw = df[time_col].tolist()

    missing_entity_rows = 0
    missing_time_rows = 0
    entity_periods: dict[Any, set[Any]] = {}
    time_display_map: dict[Any, Any] = {}
    pair_counts: dict[tuple[Any, Any], int] = {}
    valid_indices: list[tuple[int, Any, Any]] = []

    for idx in range(rows_total):
        e_key = _key_component(ent_raw[idx])
        t_key = _key_component(time_raw[idx])
        if e_key is None:
            missing_entity_rows += 1
        if t_key is None:
            missing_time_rows += 1
        if e_key is None or t_key is None:
            continue
        valid_indices.append((idx, e_key, t_key))
        if t_key not in time_display_map:
            time_display_map[t_key] = _serialize_cell(time_raw[idx])[0]
        entity_periods.setdefault(e_key, set()).add(t_key)
        pair = (e_key, t_key)
        pair_counts[pair] = pair_counts.get(pair, 0) + 1

    sorted_time_keys = sorted(time_display_map.keys(), key=_time_sort_key)
    unique_periods = len(sorted_time_keys)
    time_min = time_display_map[sorted_time_keys[0]] if sorted_time_keys else None
    time_max = time_display_map[sorted_time_keys[-1]] if sorted_time_keys else None
    entity_count = len(entity_periods)
    entities_with_missing_periods = sum(1 for periods in entity_periods.values() if len(periods) < unique_periods)
    duplicate_entity_time_rows = sum(cnt - 1 for cnt in pair_counts.values() if cnt > 1)
    is_balanced = bool(
        entity_count > 0
        and unique_periods > 0
        and entities_with_missing_periods == 0
        and duplicate_entity_time_rows == 0
        and missing_entity_rows == 0
        and missing_time_rows == 0
    )

    group_summary: dict[str, Any] | None = None
    if group_col is not None:
        g_counts: dict[Any, int] = {}
        g_display: dict[Any, Any] = {}
        g_nulls = 0
        for raw_val in df[group_col].tolist():
            g_key = _key_component(raw_val)
            if g_key is None:
                g_nulls += 1
                continue
            if g_key not in g_display:
                g_display[g_key] = _serialize_cell(raw_val)[0]
            g_counts[g_key] = g_counts.get(g_key, 0) + 1
        ordered_groups = sorted(g_counts.items(), key=lambda kv: (-kv[1], str(g_display[kv[0]])))
        group_summary = {
            "column": group_col,
            "uniqueCount": len(ordered_groups),
            "nullCount": g_nulls,
            "truncated": len(ordered_groups) > MAX_GROUP_VALUES,
            "values": [
                {"value": g_display[k], "count": int(cnt)}
                for k, cnt in ordered_groups[:MAX_GROUP_VALUES]
            ],
        }

    treatment_summary: dict[str, Any] | None = None
    if treat_col is not None:
        treat_raw = df[treat_col].tolist()
        treat_nulls = 0
        is_binary = True
        per_entity_series: dict[Any, list[tuple[Any, int]]] = {}
        for idx, e_key, t_key in valid_indices:
            parsed_val = _binary_treatment_value(treat_raw[idx])
            if parsed_val is None:
                treat_nulls += 1
                continue
            if parsed_val == -1:
                is_binary = False
                break
            per_entity_series.setdefault(e_key, []).append((t_key, parsed_val))

        if not is_binary:
            treatment_summary = {
                "column": treat_col,
                "isBinary01": False,
                "nullCount": treat_nulls,
                "note": "treatmentColumn 不是 0/1 二值列，未计算首次处理队列与退回统计。",
            }
        else:
            cohort_buckets: dict[Any, int] = {}
            treated_entities = 0
            never_treated_entities = 0
            always_treated_entities = 0
            reversal_count = 0
            entities_with_reversal = 0
            for e_key in entity_periods:
                obs = per_entity_series.get(e_key, [])
                obs_sorted = sorted(obs, key=lambda pair: _time_sort_key(pair[0]))
                treated_times = [t_key for t_key, val in obs_sorted if val == 1]
                if not treated_times:
                    never_treated_entities += 1
                else:
                    treated_entities += 1
                    first_t = treated_times[0]
                    cohort_buckets[first_t] = cohort_buckets.get(first_t, 0) + 1
                    if obs_sorted and all(val == 1 for _, val in obs_sorted):
                        always_treated_entities += 1
                ent_rev = 0
                prev_val: int | None = None
                for _, val in obs_sorted:
                    if prev_val == 1 and val == 0:
                        ent_rev += 1
                    prev_val = val
                if ent_rev > 0:
                    reversal_count += ent_rev
                    entities_with_reversal += 1

            sorted_cohorts = sorted(cohort_buckets.keys(), key=_time_sort_key)
            cohort_counts = {
                str(time_display_map[t_key]): int(cohort_buckets[t_key])
                for t_key in sorted_cohorts[:MAX_COHORT_BUCKETS]
            }
            treatment_summary = {
                "column": treat_col,
                "isBinary01": True,
                "nullCount": treat_nulls,
                "treatedEntities": treated_entities,
                "neverTreatedEntities": never_treated_entities,
                "alwaysTreatedEntities": always_treated_entities,
                "cohortCounts": cohort_counts,
                "cohortTruncated": len(sorted_cohorts) > MAX_COHORT_BUCKETS,
                "hasReversal": reversal_count > 0,
                "reversalCount": reversal_count,
                "entitiesWithReversal": entities_with_reversal,
            }

    warnings = [str(w)[:200] for w in (receipt.get("warnings") or [])[:MAX_WARNINGS]]
    result: dict[str, Any] = {
        "schema": "killstata_inspect_panel_coverage",
        "version": 1,
        "inputName": Path(args.input).name,
        "sha256": receipt["sha256"],
        "readSpecHash": read_hash,
        "rowsTotal": rows_total,
        "validPanelRows": len(valid_indices),
        "entityColumn": entity_col,
        "timeColumn": time_col,
        "entityCount": entity_count,
        "timeMin": time_min,
        "timeMax": time_max,
        "uniquePeriods": unique_periods,
        "isBalanced": is_balanced,
        "entitiesWithMissingPeriods": entities_with_missing_periods,
        "missingEntityRows": missing_entity_rows,
        "missingTimeRows": missing_time_rows,
        "duplicateEntityTimeRows": duplicate_entity_time_rows,
        "readWarnings": warnings,
    }
    if group_summary is not None:
        result["groupSummary"] = group_summary
    if treatment_summary is not None:
        result["treatmentSummary"] = treatment_summary
    return result


def run_sql(args: argparse.Namespace) -> dict[str, Any]:
    from .duckdb_layer import query_readonly_table
    return query_readonly_table(args.input, args.sql, limit=args.limit)


def run_references(args: argparse.Namespace) -> dict[str, Any]:
    from .reference_anchors import extract_reference_anchors
    res = extract_reference_anchors(args.target, filename=args.path, max_bytes=26 * 1024)
    return {
        "schema": "killstata_inspect_references",
        "version": 1,
        "untrusted": True,
        "readOnly": True,
        "trust": "untrusted_reference_data",
        "warning": res["warning"],
        "files": res["files"],
        "anchors": res["anchors"],
        **({"truncated": True} if res.get("truncated") else {}),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="killstata_econometrics_engine.inspect_tool")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_sample = sub.add_parser("sample")
    p_sample.add_argument("--input", required=True)
    p_sample.add_argument("--rows", type=int, default=10)
    p_sample.add_argument("--max-cols", type=int, default=20)
    p_sample.add_argument("--columns", default=None)

    p_merge = sub.add_parser("merge-check")
    p_merge.add_argument("--left", required=True)
    p_merge.add_argument("--right", required=True)
    p_merge.add_argument("--left-on", required=True)
    p_merge.add_argument("--right-on", required=True)

    p_coll = sub.add_parser("collinearity")
    p_coll.add_argument("--input", required=True)
    p_coll.add_argument("--columns", required=True)

    p_spec_coll = sub.add_parser("spec-collinearity")
    p_spec_coll.add_argument("--input", default=None)
    p_spec_coll.add_argument("--inputs-dir", default=None)
    p_spec_coll.add_argument("--columns", required=True)
    p_spec_coll.add_argument("--fixed-effects", default=None)

    p_miss = sub.add_parser("missing-audit")
    p_miss.add_argument("--input", required=True)
    p_miss.add_argument("--columns", default=None)
    p_miss.add_argument("--id-columns", default=None)

    p_panel = sub.add_parser("panel-coverage")
    p_panel.add_argument("--input", required=True)
    p_panel.add_argument("--entity-column", required=True)
    p_panel.add_argument("--time-column", required=True)
    p_panel.add_argument("--group-column", default=None)
    p_panel.add_argument("--treatment-column", default=None)

    p_sql = sub.add_parser("sql")
    p_sql.add_argument("--input", required=True)
    p_sql.add_argument("--sql", required=True)
    p_sql.add_argument("--limit", type=int, default=50)

    p_ref = sub.add_parser("references")
    p_ref.add_argument("--target", required=True)
    p_ref.add_argument("--path", default=None)

    args = parser.parse_args(argv)
    dispatch = {
        "sample": run_sample,
        "merge-check": run_merge_check,
        "collinearity": run_collinearity,
        "spec-collinearity": run_spec_collinearity,
        "missing-audit": run_missing_audit,
        "panel-coverage": run_panel_coverage,
        "sql": run_sql,
        "references": run_references,
    }
    try:
        payload = dispatch[args.cmd](args)
        print(json.dumps(payload, ensure_ascii=False, allow_nan=False))
        return 0
    except EngineError as err:
        print(json.dumps({"error": err.code, "message": str(err)}, ensure_ascii=False, allow_nan=False))
        return 1
    except Exception as err:
        print(json.dumps({"error": "INSPECT_FAILED", "message": str(err)[:300]}, ensure_ascii=False, allow_nan=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
