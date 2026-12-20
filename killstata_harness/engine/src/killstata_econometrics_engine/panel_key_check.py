"""Standalone pre-regression panel duplicate-key check (read-only).

CLI:
  python -P -m killstata_econometrics_engine.panel_key_check --input <path> --entity-col <col> --time-col <col>
  python -P -m killstata_econometrics_engine.panel_key_check --inputs-dir <dir> --entity-col <col> --time-col <col>

Never mutates input files, respects `.read.json` metadata via `read_table()`,
rejects symlinks, separates null keys from duplicate keys, and emits finite JSON.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

TABULAR_EXTS = frozenset({
    ".csv",
    ".tsv",
    ".xlsx",
    ".xlsm",
    ".xls",
    ".dta",
    ".sav",
    ".zsav",
    ".parquet",
    ".pq",
})
MAX_EXAMPLE_STR_CHARS = 48
MAX_EXAMPLES = 3
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _clean_key_str(value: Any) -> str:
    """Format a key value as a finite control-char-free string clipped to 48 chars."""
    if not isinstance(value, (bool, str, bytes)) and hasattr(value, "item") and callable(value.item):
        try:
            value = value.item()
        except Exception:
            pass

    if isinstance(value, bool):
        text = str(value)
    elif isinstance(value, int):
        text = str(value)
    elif isinstance(value, float):
        if math.isfinite(value) and abs(value) < 1e15 and value.is_integer():
            text = str(int(value))
        else:
            text = str(value)
    elif isinstance(value, _dt.datetime):
        if value.hour == 0 and value.minute == 0 and value.second == 0 and value.microsecond == 0:
            text = value.date().isoformat()
        else:
            text = value.isoformat()
    elif isinstance(value, (_dt.date, _dt.time)):
        text = value.isoformat()
    elif hasattr(value, "isoformat") and callable(value.isoformat):
        try:
            if (
                getattr(value, "hour", None) == 0
                and getattr(value, "minute", None) == 0
                and getattr(value, "second", None) == 0
                and getattr(value, "microsecond", None) == 0
                and hasattr(value, "date")
                and callable(value.date)
            ):
                text = value.date().isoformat()
            else:
                text = str(value.isoformat())
        except Exception:
            text = str(value)
    else:
        text = str(value)

    cleaned = _CTRL_RE.sub("", text)
    return cleaned[:MAX_EXAMPLE_STR_CHARS]


def _validate_regular_file(path: Path) -> None:
    from .errors import EngineError

    if path.is_symlink():
        raise EngineError("SYMLINK_REJECTED", "禁止读取符号链接输入文件。", field="input")
    if not path.exists() or not path.is_file():
        raise EngineError("DATA_FILE_NOT_FOUND", f"找不到普通数据文件：{path.name}", field="input")


def _read_table_readonly(path: Path) -> Any:
    from .errors import EngineError
    from .tables import EXCEL_FORMATS, read_table

    _validate_regular_file(path)
    df = read_table(path, cache=True, verbose=False, row_id_column=None)
    receipt = df.attrs.get("read_receipt") or {}
    if receipt.get("format") in EXCEL_FORMATS and receipt.get("confirmedByUser") is not True:
        raise EngineError("READ_SPEC_REQUIRED", "Excel 必须先由用户确认读取方式。")
    return df


def check_panel_key_df(
    df: Any,
    entity_col: str,
    time_col: str,
    *,
    input_name: str,
) -> dict[str, Any]:
    """Check composite (entity_col, time_col) uniqueness on a DataFrame."""
    e_col = entity_col.strip()
    t_col = time_col.strip()
    if not e_col or not t_col or e_col == t_col:
        return {"checked": False, "reason": "invalid_key_columns", "inputName": input_name}

    columns = set(df.columns)
    if e_col not in columns or t_col not in columns:
        return {"checked": False, "reason": "missing_columns", "inputName": input_name}

    total_rows = int(len(df))
    null_mask = df[e_col].isna() | df[t_col].isna()
    null_key_rows = int(null_mask.sum())

    non_null = df.loc[~null_mask, [e_col, t_col]]
    dup_mask = non_null.duplicated(subset=[e_col, t_col], keep=False)
    duplicate_rows = int(dup_mask.sum())

    duplicate_groups = 0
    examples: list[dict[str, Any]] = []
    if duplicate_rows > 0:
        dup_df = non_null.loc[dup_mask]
        grouped = dup_df.groupby([e_col, t_col], dropna=False, sort=False, observed=True).size()
        groups: list[tuple[str, str, int]] = []
        for (raw_entity, raw_time), raw_count in grouped.items():
            cnt = int(raw_count)
            if cnt > 1:
                groups.append((_clean_key_str(raw_entity), _clean_key_str(raw_time), cnt))
        duplicate_groups = len(groups)
        groups.sort(key=lambda item: (-item[2], item[0], item[1]))
        examples = [
            {"entity": entity, "time": time_val, "count": cnt}
            for entity, time_val, cnt in groups[:MAX_EXAMPLES]
        ]

    return {
        "checked": True,
        "inputName": input_name,
        "keyColumns": [e_col, t_col],
        "totalRows": total_rows,
        "duplicateRows": duplicate_rows,
        "duplicateGroups": duplicate_groups,
        "nullKeyRows": null_key_rows,
        "examples": examples,
    }


def check_panel_key(input_path: str | Path, entity_col: str, time_col: str) -> dict[str, Any]:
    """Read a single table (rejecting symlinks) and check panel composite-key duplicates."""
    p = Path(input_path)
    df = _read_table_readonly(p)
    return check_panel_key_df(df, entity_col, time_col, input_name=p.name)


def check_panel_key_dir(inputs_dir: str | Path, entity_col: str, time_col: str) -> dict[str, Any]:
    """Scan tabular files in inputs_dir and check the unique table containing both key columns."""
    from .errors import EngineError

    d = Path(inputs_dir)
    if d.is_symlink():
        raise EngineError("SYMLINK_REJECTED", "禁止读取符号链接输入目录。", field="inputs_dir")
    if not d.exists() or not d.is_dir():
        return {"checked": False, "reason": "no_matching_table"}

    e_col = entity_col.strip()
    t_col = time_col.strip()
    if not e_col or not t_col or e_col == t_col:
        return {"checked": False, "reason": "invalid_key_columns"}

    candidates = sorted(
        p
        for p in d.iterdir()
        if not p.name.startswith(".")
        and not p.is_symlink()
        and p.is_file()
        and p.suffix.lower() in TABULAR_EXTS
    )
    matches: list[tuple[Path, Any]] = []
    for cand in candidates:
        try:
            df = _read_table_readonly(cand)
        except Exception:
            continue
        cols = set(df.columns)
        if e_col in cols and t_col in cols:
            matches.append((cand, df))
            if len(matches) >= 2:
                return {"checked": False, "reason": "ambiguous_tables"}

    if not matches:
        return {"checked": False, "reason": "no_matching_table"}

    matched_path, matched_df = matches[0]
    return check_panel_key_df(matched_df, e_col, t_col, input_name=matched_path.name)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="killstata_econometrics_engine.panel_key_check",
        description="Read-only pre-regression panel duplicate-key check.",
    )
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--input", help="Path to a single tabular input file.")
    src.add_argument("--inputs-dir", help="Directory containing tabular input files.")
    parser.add_argument("--entity-col", required=True, help="Panel entity identifier column name.")
    parser.add_argument("--time-col", required=True, help="Panel time period column name.")
    return parser


def main(argv: list[str] | None = None) -> int:
    from .errors import EngineError

    args = _build_parser().parse_args(argv)
    try:
        if args.input:
            payload = check_panel_key(args.input, args.entity_col, args.time_col)
        else:
            payload = check_panel_key_dir(args.inputs_dir, args.entity_col, args.time_col)
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
        return 0
    except EngineError as err:
        reason = (
            "symlink_rejected"
            if err.code == "SYMLINK_REJECTED"
            else ("unconfirmed_read_spec" if err.code == "READ_SPEC_REQUIRED" else "read_error")
        )
        payload = {"checked": False, "reason": reason, "error": err.message_zh}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
        return 0 if reason == "unconfirmed_read_spec" else 1
    except Exception as err:
        payload = {"checked": False, "reason": "error", "error": str(err)}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
