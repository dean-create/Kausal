"""100% deterministic Markdown academic regression-table AST parser.

Parses standard multi-column empirical regression tables in Markdown outputs
(e.g., `| 变量 | (1) | (2) | (3) |`) where:
- Coefficient cells may carry significance stars (`*`, `**`, `***`) and optional
  inline parenthesized standard errors (`0.1977** (0.0814)`), OR
- The immediately following row has an empty first cell and parenthesized SEs
  (`| | (0.0814) | (0.0792) |`), OR
- Summary rows report `N` / `Observations` / `样本量` / `观测值` and `Clusters` / `聚类数`.

Never fabricates estimates from free-form prose outside explicit Markdown tables.
"""

from __future__ import annotations

import math
import re
from typing import Any

_SEP_CELL_RE = re.compile(r"^:?-{2,}:?$")
_NUM_WITH_STARS_RE = re.compile(
    r"^\s*([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\*{0,3}\s*$"
)
_INLINE_COEF_SE_RE = re.compile(
    r"^\s*([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\*{0,3}\s*"
    r"\(\s*([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\)\s*$"
)
_PAREN_NUM_RE = re.compile(
    r"^\s*[\(\[]\s*([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*[\)\]]\s*$"
)
_NOBS_ROW_RE = re.compile(
    r"^(?:n|nobs|obs|observations|sample\s*size|样本量|观测值|观测数|有效样本)$",
    re.I,
)
_CLUSTER_ROW_RE = re.compile(
    r"^(?:clusters?|n_clusters?|聚类数|聚类个体数|聚类数量)$",
    re.I,
)
_SKIP_ROW_RE = re.compile(
    r"^(?:r2|r\^2|r²|adj\.?\s*r2|within\s*r2|pseudo\s*r2|f[\s_-]?stat|fe|fixed\s*effects?|"
    r"个体固定效应|年份固定效应|时间固定效应|行业固定效应|城市固定效应|省份固定效应|"
    r"控制变量|controls?|聚类|clustered|aic|bic|log[\s_-]?lik)$",
    re.I,
)


def _split_md_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def _is_separator_row(cells: list[str]) -> bool:
    return len(cells) >= 2 and all(bool(_SEP_CELL_RE.match(c)) for c in cells)


def _parse_float(raw: str) -> float | None:
    try:
        val = float(raw.replace(",", ""))
    except ValueError:
        return None
    return val if math.isfinite(val) else None


def _parse_int_cell(raw: str) -> int | None:
    cleaned = raw.strip().replace(",", "").replace(" ", "")
    if re.fullmatch(r"\d+", cleaned):
        return int(cleaned)
    m = re.fullmatch(r"(\d+)\.0+", cleaned)
    if m:
        return int(m.group(1))
    return None


def parse_markdown_regression_tables(markdown_text: str) -> list[dict[str, Any]]:
    """Extract multi-column regression tables as structured column dicts.

    Returns a list of column dicts compatible with `submission.columns`:
    `[{"slot_id": None, "label": "(1)", "sample": {"nobs": ..., "clusters": ...}, "estimates": {...}}, ...]`.
    """
    if not markdown_text or "|" not in markdown_text:
        return []

    lines = markdown_text.splitlines()
    tables: list[tuple[list[str], list[list[str]]]] = []

    i = 0
    while i < len(lines) - 1:
        if "|" not in lines[i] or "|" not in lines[i + 1]:
            i += 1
            continue
        header = _split_md_row(lines[i])
        sep = _split_md_row(lines[i + 1])
        if len(header) >= 2 and len(header) == len(sep) and _is_separator_row(sep):
            body: list[list[str]] = []
            j = i + 2
            while j < len(lines) and "|" in lines[j]:
                row = _split_md_row(lines[j])
                if len(row) == len(header):
                    body.append(row)
                    j += 1
                else:
                    break
            if body:
                tables.append((header, body))
            i = j
        else:
            i += 1

    extracted_columns: list[dict[str, Any]] = []
    for header, body in tables:
        col_labels = header[1:]
        col_objs: list[dict[str, Any]] = [
            {
                "slot_id": None,
                "label": lbl.strip() or f"col_{idx + 1}",
                "sample": {"nobs": None, "clusters": None},
                "estimates": {},
            }
            for idx, lbl in enumerate(col_labels)
        ]

        last_var: str | None = None
        for row in body:
            raw_var = row[0].strip().strip("*`_ ")
            vals = row[1:]

            if not raw_var:
                # Possible parenthesized SE row attached to `last_var`
                if last_var is not None:
                    for c_idx, cell in enumerate(vals):
                        m_se = _PAREN_NUM_RE.match(cell)
                        if m_se:
                            se_val = _parse_float(m_se.group(1))
                            if se_val is not None and se_val >= 0 and last_var in col_objs[c_idx]["estimates"]:
                                if col_objs[c_idx]["estimates"][last_var]["se"] is None:
                                    col_objs[c_idx]["estimates"][last_var]["se"] = se_val
                continue

            if _NOBS_ROW_RE.match(raw_var):
                for c_idx, cell in enumerate(vals):
                    n_val = _parse_int_cell(cell)
                    if n_val is not None:
                        col_objs[c_idx]["sample"]["nobs"] = n_val
                last_var = None
                continue

            if _CLUSTER_ROW_RE.match(raw_var):
                for c_idx, cell in enumerate(vals):
                    cl_val = _parse_int_cell(cell)
                    if cl_val is not None:
                        col_objs[c_idx]["sample"]["clusters"] = cl_val
                last_var = None
                continue

            if _SKIP_ROW_RE.match(raw_var):
                last_var = None
                continue

            matched_any_coef = False
            for c_idx, cell in enumerate(vals):
                m_inline = _INLINE_COEF_SE_RE.match(cell)
                if m_inline:
                    v_f = _parse_float(m_inline.group(1))
                    se_f = _parse_float(m_inline.group(2))
                    if v_f is not None:
                        col_objs[c_idx]["estimates"][raw_var] = {
                            "value": v_f,
                            "se": se_f if (se_f is not None and se_f >= 0) else None,
                            "p": None,
                        }
                        matched_any_coef = True
                    continue
                m_coef = _NUM_WITH_STARS_RE.match(cell)
                if m_coef:
                    v_f = _parse_float(m_coef.group(1))
                    if v_f is not None:
                        col_objs[c_idx]["estimates"][raw_var] = {
                            "value": v_f,
                            "se": None,
                            "p": None,
                        }
                        matched_any_coef = True
            last_var = raw_var if matched_any_coef else None

        valid_cols = [c for c in col_objs if c["estimates"]]
        has_reg_signal = any(
            (c["sample"]["nobs"] is not None)
            or any(ent.get("se") is not None for ent in c["estimates"].values())
            for c in valid_cols
        )
        if valid_cols and has_reg_signal:
            extracted_columns.extend(valid_cols)

    return extracted_columns
