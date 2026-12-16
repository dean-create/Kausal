"""Table 1 描述统计与协变量均衡性检验引擎（复用 statspai + 全精度 JSON + 6 顶刊体例导出）。"""
from __future__ import annotations

import base64
from datetime import datetime
import io
import json
import math
from pathlib import Path
import re
import sys
from typing import Any
import warnings
from zipfile import ZIP_DEFLATED, ZipFile

from .errors import EngineError
from .regtable import REPORT_PRESETS
from .regtable_office import _apply_three_line_borders, _fixed_zip, _set_rfonts

__all__ = ["REPORT_PRESETS", "build_table1", "export_table1", "save_table1", "validate_table1"]

_ZH_PRESETS = ("ej_zh", "glsj_zh")
_FIXED_TIME, _MAX_ROWS = datetime(2000, 1, 1), 500
_BAD_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_LATEX_MAP = {
    "\\": r"\textbackslash{}", "{": r"\{", "}": r"\}", "$": r"\$", "&": r"\&",
    "#": r"\#", "%": r"\%", "_": r"\_", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}",
    "\n": " ", "\r": " ",
}
_LATEX_RE = re.compile(r"[\\{}$&#%_~^\r\n]")
_EXPORT_MIME_TYPES = {
    "md": "text/markdown; charset=utf-8",
    "tex": "application/x-tex; charset=utf-8",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

def _clean_text(value: str) -> str: return _BAD_XML_RE.sub("", value)
def _escape_latex(value: str) -> str: return _LATEX_RE.sub(lambda m: _LATEX_MAP[m.group(0)], _clean_text(value)).replace("R²", r"$R^2$").replace("²", r"$^2$")
def _protect_tex_row_start(line: str) -> str: return re.sub(r"^(\s*)\[", r"\1{[}", line, count=1) if line.lstrip().startswith("[") else line
def _escape_md(value: str) -> str: return _clean_text(value).replace("\\", "\\\\").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("|", r"\|").replace("\r\n", "\n").replace("\r", "\n").replace("\n", "<br>")
def _is_nonneg_int(value: Any) -> bool: return type(value) is int and value >= 0
def _is_opt_finite_num(value: Any) -> bool: return value is None or (type(value) in (int, float) and math.isfinite(float(value)))
def _stars(p_val: float | None) -> str: return "" if p_val is None or not (0.0 <= p_val <= 1.0) else ("***" if p_val < 0.01 else ("**" if p_val < 0.05 else ("*" if p_val < 0.10 else "")))
def _fmt_int(value: int | None) -> str: return "—" if value is None else f"{value:,}"

def _fmt_num(value: float | None, decimals: int) -> str:
    if value is None:
        return "—"
    text = f"{(0.0 if value == 0.0 else value):.{decimals}f}"
    return f"{0.0:.{decimals}f}" if text.startswith("-") and float(text) == 0.0 else text

def _finite_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return (0.0 if num == 0.0 else num) if math.isfinite(num) else None

def _to_float_series(series: Any, pd_mod: Any, np_mod: Any) -> Any:
    s = series.astype("float64") if pd_mod.api.types.is_bool_dtype(series) else pd_mod.to_numeric(series, errors="coerce").astype("float64")
    return s.replace([np_mod.inf, -np_mod.inf], np_mod.nan)

def _safe_group_mask(series: Any, target: Any, pd_mod: Any) -> Any:
    try:
        if isinstance(target, bool):
            return series.map(lambda v: isinstance(v, bool) and v is target).fillna(False).astype(bool)
        if series.dtype == object or isinstance(target, str):
            return series.map(lambda v: (not pd_mod.isna(v)) and (not isinstance(v, bool)) and v == target).fillna(False).astype(bool)
        return (series.notna() & (series == target)).fillna(False).astype(bool)
    except (TypeError, ValueError):
        return series.map(lambda v: (not pd_mod.isna(v)) and v == target).fillna(False).astype(bool)

def _validate_labels(labels: Any) -> dict[str, str]:
    if labels is None:
        return {}
    if not isinstance(labels, dict):
        raise EngineError("INVALID_ARGUMENT", "labels 必须是字符串键值映射。", field="labels")
    cleaned: dict[str, str] = {}
    for k, v in labels.items():
        if not isinstance(k, str) or not isinstance(v, str) or not k.strip() or not v.strip():
            raise EngineError("INVALID_ARGUMENT", "labels 的键和值必须是非空字符串。", field="labels")
        cleaned[k] = _clean_text(v.strip())
    return cleaned

def _validate_opt_str(value: Any, field: str, max_len: int = 240) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是字符串。", field=field)
    cleaned = _clean_text(value.strip())
    if not cleaned:
        return None
    if len(cleaned) > max_len:
        raise EngineError("INVALID_ARGUMENT", f"{field} 长度不能超过 {max_len} 个字符。", field=field)
    return cleaned

def _select_variables(df: Any, variables: Any, group: str | None, pd_mod: Any, np_mod: Any) -> list[str]:
    if variables is None:
        picked = [
            str(col) for col in df.columns
            if (group is None or str(col) != group)
            and pd_mod.api.types.is_numeric_dtype(df[col]) and not pd_mod.api.types.is_bool_dtype(df[col])
            and int(_to_float_series(df[col], pd_mod, np_mod).notna().sum()) > 0
        ]
        if not picked:
            raise EngineError("DATA_NO_USABLE_ROWS", "数据集中没有可用于描述统计的有效数值变量。", field="variables")
        return picked[:_MAX_ROWS]
    if not isinstance(variables, (list, tuple)) or not variables:
        raise EngineError("INVALID_ARGUMENT", "variables 必须是非空列名列表。", field="variables")
    seen: set[str] = set()
    picked: list[str] = []
    for var in variables:
        if not isinstance(var, str) or not var.strip():
            raise EngineError("INVALID_ARGUMENT", "variables 中的列名必须是非空字符串。", field="variables")
        if var in seen:
            raise EngineError("INVALID_ARGUMENT", f"variables 包含重复列名：{var!r}。", field="variables")
        if var not in df.columns:
            raise EngineError("DATA_COLUMN_MISSING", f"数据集中不存在变量：{var!r}。", field="variables")
        if group is not None and var == group:
            raise EngineError("INVALID_ARGUMENT", f"分组变量 {group!r} 不能同时出现在 variables 中。", field="variables")
        if not pd_mod.api.types.is_numeric_dtype(df[var]):
            raise EngineError("INVALID_ARGUMENT", f"变量 {var!r} 不是数值列，无法计算描述统计。", field="variables")
        if int(_to_float_series(df[var], pd_mod, np_mod).notna().sum()) == 0:
            raise EngineError("DATA_NO_USABLE_ROWS", f"变量 {var!r} 全为空值或无有效有限数值。", field="variables")
        seen.add(var)
        picked.append(var)
    if len(picked) > _MAX_ROWS:
        raise EngineError("INVALID_ARGUMENT", f"变量数量超过上限（{_MAX_ROWS}）。", field="variables")
    return picked

def _compute_diff_se(nt: int, nc: int, sd_t: float | None, sd_c: float | None, equal_var: bool) -> float | None:
    if equal_var:
        df_pool = nt + nc - 2
        if nt < 1 or nc < 1 or df_pool <= 0:
            return None
        ss_t = ((nt - 1) * (sd_t ** 2)) if (nt >= 2 and sd_t is not None) else 0.0
        ss_c = ((nc - 1) * (sd_c ** 2)) if (nc >= 2 and sd_c is not None) else 0.0
        return _finite_float(math.sqrt(max(0.0, (ss_t + ss_c) / df_pool) * (1.0 / nt + 1.0 / nc)))
    if nt < 2 or nc < 2 or sd_t is None or sd_c is None:
        return None
    return _finite_float(math.sqrt((sd_t ** 2) / nt + (sd_c ** 2) / nc))

def build_table1(
    df: Any, variables: list[str] | tuple[str, ...] | None = None, *, group: str | None = None,
    treated_value: Any = 1, control_value: Any = 0, labels: dict[str, str] | None = None,
    title: str | None = None, treated_label: str | None = None, control_label: str | None = None,
    equal_var: bool = False, note: str | None = None,
) -> dict[str, Any]:
    """构建符合 Table1Document 契约的全精度描述统计表或协变量均衡性检验表。"""
    import numpy as np
    import pandas as pd
    import statspai as sp

    if not isinstance(df, pd.DataFrame):
        raise EngineError("INVALID_ARGUMENT", "df 必须是 pandas.DataFrame。", field="df")
    if len(df) == 0:
        raise EngineError("DATA_NO_USABLE_ROWS", "输入数据表为空，无法构建 Table 1。", field="df")
    if type(equal_var) is not bool:
        raise EngineError("INVALID_ARGUMENT", "equal_var 必须是布尔值。", field="equal_var")

    label_map = _validate_labels(labels)
    clean_title = _validate_opt_str(title, "title", max_len=160)
    clean_t_label = _validate_opt_str(treated_label, "treated_label", max_len=80)
    clean_c_label = _validate_opt_str(control_label, "control_label", max_len=80)
    clean_note = _validate_opt_str(note, "note", max_len=600)
    treat_col = "__kausal_table1_treat__"
    while treat_col in df.columns:
        treat_col += "_"

    if group is not None:
        if not isinstance(group, str) or not group.strip():
            raise EngineError("INVALID_ARGUMENT", "group 必须是非空列名字符串。", field="group")
        if group not in df.columns:
            raise EngineError("DATA_COLUMN_MISSING", f"数据集中不存在分组变量：{group!r}。", field="group")
        if treated_value is None or control_value is None or pd.isna(treated_value) or pd.isna(control_value):
            raise EngineError("INVALID_ARGUMENT", "treated_value 与 control_value 不能为空值。", field="group")
        if treated_value == control_value:
            raise EngineError("INVALID_ARGUMENT", "treated_value 与 control_value 不能相同。", field="group")
        g_series = df[group]
        t_mask, c_mask = _safe_group_mask(g_series, treated_value, pd), _safe_group_mask(g_series, control_value, pd)
        if bool((t_mask & c_mask).any()):
            raise EngineError("INVALID_ARGUMENT", "treated_value 与 control_value 匹配样本存在重叠。", field="group")
        if bool((g_series.notna() & ~(t_mask | c_mask)).any()):
            raise EngineError("INVALID_ARGUMENT", f"分组变量 {group!r} 包含非二值取值，无法进行均衡性检验。", field="group")
        if int(t_mask.sum()) == 0 or int(c_mask.sum()) == 0:
            raise EngineError("DATA_NO_USABLE_ROWS", f"分组变量 {group!r} 处理组或对照组样本量为 0。", field="group")
        keep_mask = t_mask | c_mask
        base_df = df.loc[keep_mask].copy()
        base_df[treat_col] = t_mask.loc[keep_mask].astype("int64")
    else:
        base_df = df

    var_list = _select_variables(base_df, variables, group, pd, np)
    clean_num_df = pd.DataFrame({v: _to_float_series(base_df[v], pd, np) for v in var_list}, index=base_df.index)
    if group is not None:
        clean_num_df[treat_col] = base_df[treat_col].astype("int64")
    else:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            sp_df = sp.sumstats(clean_num_df, vars=var_list, output="dataframe")
        if isinstance(sp_df, pd.DataFrame) and list(sp_df.index) != var_list:
            raise EngineError("METHOD_OUTPUT_INVALID", "statspai.sumstats 变量顺序与输入不一致。")

    summary_rows: list[dict[str, Any]] = []
    for var in var_list:
        s = clean_num_df[var].dropna()
        n = int(len(s))
        if n == 0:
            raise EngineError("DATA_NO_USABLE_ROWS", f"变量 {var!r} 在有效样本中无可用观测值。", field="variables")
        q = s.quantile([0.0, 0.25, 0.5, 0.75, 1.0])
        summary_rows.append({
            "variable": var, "label": label_map.get(var, _clean_text(var)), "n": n,
            "mean": _finite_float(s.mean()), "sd": _finite_float(s.std(ddof=1)) if n >= 2 else None,
            "min": _finite_float(q.iloc[0]), "p25": _finite_float(q.iloc[1]),
            "p50": _finite_float(q.iloc[2]), "p75": _finite_float(q.iloc[3]), "max": _finite_float(q.iloc[4]),
        })

    doc: dict[str, Any] = {
        "schema": "kausal_table1", "version": 1, "kind": "balance" if group is not None else "summary",
        "title": clean_title or ("协变量均衡性检验" if group is not None else "描述性统计"),
        "nobs": int(len(clean_num_df)), "summaryRows": summary_rows,
    }
    if group is not None:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            bal = sp.balance_check(clean_num_df, treatment=treat_col, covariates=var_list, equal_var=equal_var)
        bal_map = {str(r["variable"]): r for _, r in bal.table.iterrows()}
        t_frame, c_frame = clean_num_df.loc[clean_num_df[treat_col] == 1], clean_num_df.loc[clean_num_df[treat_col] == 0]
        balance_rows: list[dict[str, Any]] = []
        for var in var_list:
            s_t, s_c = t_frame[var].dropna(), c_frame[var].dropna()
            nt, nc = int(len(s_t)), int(len(s_c))
            sd_t = _finite_float(s_t.std(ddof=1)) if nt >= 2 else None
            sd_c = _finite_float(s_c.std(ddof=1)) if nc >= 2 else None
            row_sp = bal_map.get(var)
            mean_t = _finite_float(row_sp["mean_treat"]) if row_sp is not None else (_finite_float(s_t.mean()) if nt else None)
            mean_c = _finite_float(row_sp["mean_control"]) if row_sp is not None else (_finite_float(s_c.mean()) if nc else None)
            diff = _finite_float(row_sp["diff"]) if row_sp is not None else (_finite_float(mean_t - mean_c) if (mean_t is not None and mean_c is not None) else None)
            se = _compute_diff_se(nt, nc, sd_t, sd_c, equal_var)
            t_stat = _finite_float(row_sp["t_stat"]) if row_sp is not None else None
            p_val = _finite_float(row_sp["p_value"]) if row_sp is not None else None
            if p_val is not None and not (0.0 <= p_val <= 1.0):
                p_val = None
            if se is None or se == 0.0:
                t_stat, p_val = None, None
            pooled_var = ((sd_t ** 2) + (sd_c ** 2)) / 2.0 if (sd_t is not None and sd_c is not None) else None
            if pooled_var is not None and pooled_var > 0.0:
                smd = _finite_float(row_sp["norm_diff"]) if row_sp is not None else _finite_float(diff / math.sqrt(pooled_var) if diff is not None else None)
            elif pooled_var == 0.0 and diff == 0.0:
                smd = 0.0
            else:
                smd = None
            balance_rows.append({
                "variable": var, "label": label_map.get(var, _clean_text(var)),
                "nTreated": nt, "meanTreated": mean_t, "sdTreated": sd_t,
                "nControl": nc, "meanControl": mean_c, "sdControl": sd_c,
                "diff": diff, "se": se, "tStat": t_stat, "pValue": p_val, "smd": smd,
            })
        omnibus_f, omnibus_p = _finite_float(getattr(bal, "omnibus_f", None)), _finite_float(getattr(bal, "omnibus_p", None))
        if omnibus_f is None or omnibus_f < 0.0 or omnibus_p is None or not (0.0 <= omnibus_p <= 1.0):
            omnibus_f, omnibus_p = None, None
        doc.update({
            "groupVar": group, "treatedLabel": clean_t_label or "处理组", "controlLabel": clean_c_label or "对照组",
            "nTreated": int(bal.n_treat), "nControl": int(bal.n_control),
            "omnibusF": omnibus_f, "omnibusP": omnibus_p, "balanceRows": balance_rows,
        })
    if clean_note:
        doc["note"] = clean_note
    if errs := validate_table1(doc):
        raise EngineError("METHOD_OUTPUT_INVALID", f"生成的 Table 1 未通过校验：{'；'.join(errs[:3])}")
    return doc

def _validate_rows(rows: Any, name: str, req_nums: tuple[str, ...], opt_nums: tuple[str, ...], nonneg: tuple[str, ...], int_keys: tuple[str, ...]) -> list[str]:
    if not isinstance(rows, list) or not rows or len(rows) > _MAX_ROWS:
        return [f"{name} 必须为 1 至 {_MAX_ROWS} 条的非空列表。"]
    errs, seen = [], set()
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            errs.append(f"{name}[{idx}] 必须是对象。")
            continue
        var, lbl = row.get("variable"), row.get("label")
        if not isinstance(var, str) or not var.strip() or var in seen:
            errs.append(f"{name}[{idx}].variable 无效或重复。")
        else:
            seen.add(var)
        if not isinstance(lbl, str) or not lbl.strip() or _BAD_XML_RE.search(lbl):
            errs.append(f"{name}[{idx}].label 无效。")
        errs.extend(f"{name}[{idx}].{k} 必须为非负整数。" for k in int_keys if not _is_nonneg_int(row.get(k)))
        errs.extend(f"{name}[{idx}].{k} 缺失或非有限数值。" for k in req_nums if k not in row or not _is_opt_finite_num(row[k]))
        errs.extend(f"{name}[{idx}].{k} 必须为有限数值或 null。" for k in opt_nums if k in row and not _is_opt_finite_num(row[k]))
        errs.extend(f"{name}[{idx}].{k} 不能为负数。" for k in nonneg if _is_opt_finite_num(row.get(k)) and row.get(k) is not None and float(row[k]) < 0.0)
        if "pValue" in req_nums and _is_opt_finite_num(row.get("pValue")) and row.get("pValue") is not None and not (0.0 <= float(row["pValue"]) <= 1.0):
            errs.append(f"{name}[{idx}].pValue 必须位于 [0, 1] 或为 null。")
    return errs

def validate_table1(doc: Any) -> list[str]:
    """校验 Table1Document 结构、全精度有限数值与边界约束，返回错误列表。"""
    if not isinstance(doc, dict):
        return ["table1 必须是 JSON 对象。"]
    errs: list[str] = []
    if doc.get("schema") != "kausal_table1":
        errs.append("schema 必须为 'kausal_table1'。")
    if type(doc.get("version")) is not int or doc.get("version") != 1:
        errs.append("version 必须为整数 1。")
    kind = doc.get("kind")
    if kind not in ("summary", "balance"):
        errs.append("kind 必须为 'summary' 或 'balance'。")
    title = doc.get("title")
    if not isinstance(title, str) or not title.strip() or _BAD_XML_RE.search(title):
        errs.append("title 必须为不含非法控制字符的非空字符串。")
    if not _is_nonneg_int(doc.get("nobs")):
        errs.append("nobs 必须为非负整数。")
    for opt_k in ("groupVar", "treatedLabel", "controlLabel", "note"):
        val = doc.get(opt_k)
        if val is not None and (not isinstance(val, str) or _BAD_XML_RE.search(val)):
            errs.append(f"{opt_k} 必须为不含非法控制字符的字符串或 null。")
    errs.extend(_validate_rows(doc.get("summaryRows"), "summaryRows", ("mean", "sd", "min", "p50", "max"), ("p25", "p75"), ("sd",), ("n",)))
    if kind == "balance":
        if not _is_nonneg_int(doc.get("nTreated")) or not _is_nonneg_int(doc.get("nControl")):
            errs.append("balance 模式必须提供非负整数 nTreated 与 nControl。")
        of, op = doc.get("omnibusF"), doc.get("omnibusP")
        if not _is_opt_finite_num(of) or (of is not None and float(of) < 0.0):
            errs.append("omnibusF 必须为非负有限数值或 null。")
        if not _is_opt_finite_num(op) or (op is not None and not (0.0 <= float(op) <= 1.0)):
            errs.append("omnibusP 必须位于 [0, 1] 或为 null。")
        errs.extend(_validate_rows(
            doc.get("balanceRows"), "balanceRows",
            ("meanTreated", "sdTreated", "meanControl", "sdControl", "diff", "se", "tStat", "pValue", "smd"),
            (), ("sdTreated", "sdControl", "se"), ("nTreated", "nControl"),
        ))
    return errs

def save_table1(table1_doc: dict[str, Any], path: str | Path = "table1.json") -> Path:
    """以确定性无时间戳 JSON 写出 Table 1 文件（sort_keys=True, allow_nan=False）。"""
    if errs := validate_table1(table1_doc):
        raise EngineError("INVALID_ARGUMENT", f"Table 1 校验失败：{'；'.join(errs[:3])}", field="table1_doc")
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(table1_doc, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")
    return target

def _build_export_grid(doc: dict[str, Any], preset: str, decimals: int, title: str) -> tuple[list[list[str]], list[list[Any]], int | None, list[str], bool]:
    is_zh = True if preset in _ZH_PRESETS else (False if preset in ("aer", "qje", "jpe") else bool(_CJK_RE.search(title)))
    stat_start, notes = None, []
    if doc["kind"] == "summary":
        has_q = any(r.get("p25") is not None or r.get("p75") is not None for r in doc["summaryRows"])
        headers = (
            (["变量", "样本量", "均值", "标准差", "最小值", "P25", "中位数", "P75", "最大值"] if has_q else ["变量", "样本量", "均值", "标准差", "最小值", "中位数", "最大值"])
            if is_zh else
            (["Variable", "N", "Mean", "SD", "Min", "P25", "Median", "P75", "Max"] if has_q else ["Variable", "N", "Mean", "SD", "Min", "Median", "Max"])
        )
        grid, raw_grid = [headers], [list(headers)]
        for row in doc["summaryRows"]:
            lbl = _clean_text(row["label"])
            vals = [row["n"], row["mean"], row["sd"], row["min"], *(([row.get("p25"), row["p50"], row.get("p75")] if has_q else [row["p50"]])), row["max"]]
            grid.append([lbl, _fmt_int(vals[0]), *(_fmt_num(_finite_float(v), decimals) for v in vals[1:])])
            raw_grid.append([lbl, *vals])
        notes.append(f"注：总观测样本量 N = {_fmt_int(doc['nobs'])}。" if is_zh else f"Notes: Total sample size N = {_fmt_int(doc['nobs'])}.")
    else:
        t_lbl = _clean_text(str(doc.get("treatedLabel") or ("处理组" if is_zh else "Treated")))
        c_lbl = _clean_text(str(doc.get("controlLabel") or ("对照组" if is_zh else "Control")))
        if not is_zh:
            t_lbl, c_lbl = ("Treated" if t_lbl == "处理组" else t_lbl), ("Control" if c_lbl == "对照组" else c_lbl)
        headers = (
            ["变量", f"{c_lbl}均值", f"{c_lbl}标准差", f"{t_lbl}均值", f"{t_lbl}标准差", "均值差", "标准误", "p值", "SMD"]
            if is_zh else
            ["Variable", f"{c_lbl} Mean", f"{c_lbl} SD", f"{t_lbl} Mean", f"{t_lbl} SD", "Diff.", "SE", "p-value", "SMD"]
        )
        grid, raw_grid = [headers], [list(headers)]
        for row in doc["balanceRows"]:
            lbl = _clean_text(row["label"])
            diff_val, p_val = _finite_float(row["diff"]), _finite_float(row["pValue"])
            diff_disp = "—" if diff_val is None else f"{_fmt_num(diff_val, decimals)}{_stars(p_val)}"
            grid.append([
                lbl, _fmt_num(_finite_float(row["meanControl"]), decimals), _fmt_num(_finite_float(row["sdControl"]), decimals),
                _fmt_num(_finite_float(row["meanTreated"]), decimals), _fmt_num(_finite_float(row["sdTreated"]), decimals),
                diff_disp, _fmt_num(_finite_float(row["se"]), decimals), _fmt_num(p_val, decimals), _fmt_num(_finite_float(row["smd"]), decimals),
            ])
            raw_grid.append([
                lbl, row["meanControl"], row["sdControl"], row["meanTreated"], row["sdTreated"],
                diff_disp if _stars(p_val) else diff_val, row["se"], p_val, row["smd"],
            ])
        stat_start, n_lbl = len(grid), ("样本量 (N)" if is_zh else "Observations (N)")
        grid.append([n_lbl, _fmt_int(doc.get("nControl")), "", _fmt_int(doc.get("nTreated")), "", _fmt_int(doc["nobs"]), "", "", ""])
        raw_grid.append([n_lbl, doc.get("nControl"), "", doc.get("nTreated"), "", doc["nobs"], "", "", ""])
        if doc.get("omnibusF") is not None:
            om_lbl = "联合均衡性 F 检验" if is_zh else "Omnibus F-test"
            om_f, om_p = _fmt_num(_finite_float(doc["omnibusF"]), decimals), _fmt_num(_finite_float(doc.get("omnibusP")), decimals)
            grid.append([om_lbl, "", "", "", "", f"F = {om_f}", "", f"p = {om_p}", ""])
            raw_grid.append([om_lbl, "", "", "", "", f"F = {om_f}", "", f"p = {om_p}", ""])
        notes.append(
            "注：均值差为处理组减对照组；*、**、*** 分别表示在 10%、5%、1% 的水平上显著；SMD 为标准化均值差。" if preset == "glsj_zh"
            else ("注：均值差为处理组减对照组；***、**、* 分别表示在 1%、5%、10% 水平上显著；SMD 为标准化均值差。" if is_zh
                  else "Notes: Difference is Treated minus Control. *** p < 0.01, ** p < 0.05, * p < 0.10. SMD denotes normalized difference.")
        )
    if doc.get("note"):
        notes.append(_clean_text(str(doc["note"])))
    return grid, raw_grid, stat_start, notes, is_zh

def _render_md(grid: list[list[str]], title: str, notes: list[str]) -> bytes:
    lines = [
        f"### {_escape_md(title)}", "",
        "| " + " | ".join(_escape_md(c) for c in grid[0]) + " |",
        "| :--- | " + " | ".join("---:" for _ in grid[0][1:]) + " |",
        *("| " + " | ".join(_escape_md(c) for c in row) + " |" for row in grid[1:]),
        *(["", *(_escape_md(n) for n in notes)] if notes else []),
    ]
    return ("\n".join(lines) + "\n").encode("utf-8")

def _render_tex(grid: list[list[str]], stat_start: int | None, title: str, notes: list[str]) -> bytes:
    lines = [
        r"\begin{table}[htbp]", r"\centering", f"\\caption{{{_escape_latex(title)}}}",
        f"\\begin{{tabular}}{{l{'r' * (len(grid[0]) - 1)}}}", r"\toprule",
        _protect_tex_row_start(" & ".join(_escape_latex(c) for c in grid[0]) + r" \\"), r"\midrule",
    ]
    for idx, row in enumerate(grid[1:], start=1):
        if stat_start is not None and idx == stat_start:
            lines.append(r"\midrule")
        lines.append(_protect_tex_row_start(" & ".join(_escape_latex(c) for c in row) + r" \\"))
    lines.extend([r"\bottomrule", r"\end{tabular}"])
    if notes:
        lines.append(r"\par\smallskip\footnotesize\raggedright " + " ".join(_escape_latex(n) for n in notes))
    lines.append(r"\end{table}")
    return ("\n".join(lines) + "\n").encode("utf-8")

def _render_docx(grid: list[list[str]], stat_start: int | None, title: str, notes: list[str], preset: str, is_zh: bool) -> bytes:
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Pt

    doc = Document()
    props = doc.core_properties
    props.created = props.modified = _FIXED_TIME
    props.author, props.last_modified_by, props.title, props.revision = "Kausal", "Kausal", title, 1
    ascii_font, east_asia_font = "Times New Roman", ("SimSun" if is_zh else "Times New Roman")
    doc.styles["Normal"].font.name, doc.styles["Normal"].font.size = ascii_font, Pt(9.5 if preset == "default" else 10.5)
    _set_rfonts(doc.styles["Normal"]._element.get_or_add_rPr(), ascii_font, east_asia_font)
    r_title = doc.add_paragraph().add_run(title)
    r_title.bold = True
    _set_rfonts(r_title._r.get_or_add_rPr(), ascii_font, east_asia_font)

    table = doc.add_table(rows=1, cols=len(grid[0]))
    for r_idx, values in enumerate(grid):
        cells = table.rows[0].cells if r_idx == 0 else table.add_row().cells
        for c_idx, (cell, val) in enumerate(zip(cells, values)):
            cell.text = ""
            p = cell.paragraphs[0]
            p.alignment = WD_ALIGN_PARAGRAPH.LEFT if c_idx == 0 else WD_ALIGN_PARAGRAPH.RIGHT
            run = p.add_run(val)
            run.bold = r_idx == 0
            _set_rfonts(run._r.get_or_add_rPr(), ascii_font, east_asia_font)
    _apply_three_line_borders(table, stat_start_row=stat_start)
    for note in notes:
        r_note = doc.add_paragraph().add_run(note)
        r_note.font.size = Pt(9)
        _set_rfonts(r_note._r.get_or_add_rPr(), ascii_font, east_asia_font)
    out = io.BytesIO()
    doc.save(out)
    return _fixed_zip(out.getvalue())

def _render_xlsx(grid: list[list[str]], raw_grid: list[list[Any]], title: str, notes: list[str], decimals: int, doc_meta: dict[str, Any]) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font
    from openpyxl.writer.excel import ExcelWriter

    wb = Workbook()
    wb.properties.created = wb.properties.modified = _FIXED_TIME
    wb.properties.creator, wb.properties.lastModifiedBy, wb.properties.title = "Kausal", "Kausal", title
    ws = wb.active
    ws.title, ws.freeze_panes = "Table1", "B2"
    num_fmt = "0." + ("0" * decimals) if decimals > 0 else "0"
    for r_idx, (disp_row, raw_row) in enumerate(zip(grid, raw_grid), start=1):
        for c_idx, (disp_val, raw_val) in enumerate(zip(disp_row, raw_row), start=1):
            if r_idx == 1:
                cell = ws.cell(r_idx, c_idx, disp_val)
                cell.data_type, cell.font = "s", Font(bold=True)
                cell.alignment = Alignment(horizontal="left" if c_idx == 1 else "right")
            elif type(raw_val) is int and abs(raw_val) < 1e15:
                cell = ws.cell(r_idx, c_idx, raw_val)
                cell.data_type, cell.number_format = "n", "#,##0"
            elif type(raw_val) is float and math.isfinite(raw_val) and abs(raw_val) < 1e15:
                cell = ws.cell(r_idx, c_idx, raw_val)
                cell.data_type, cell.number_format = "n", num_fmt
            else:
                cell = ws.cell(r_idx, c_idx, disp_val)
                cell.data_type, cell.alignment = "s", Alignment(horizontal="left" if c_idx == 1 else "right")
    ws.column_dimensions["A"].width = 28
    meta_ws = wb.create_sheet("Notes")
    meta_rows = [
        ["title", title], ["kind", str(doc_meta["kind"])], ["nobs", str(doc_meta["nobs"])],
        *([["omnibusF", str(doc_meta["omnibusF"])], ["omnibusP", str(doc_meta.get("omnibusP"))]] if doc_meta.get("omnibusF") is not None else []),
        *(["note", n] for n in notes),
    ]
    for row in meta_rows:
        meta_ws.append(row)
        for cell in meta_ws[meta_ws.max_row]:
            cell.data_type = "s"
    out = io.BytesIO()
    archive = ZipFile(out, "w", ZIP_DEFLATED, allowZip64=True)
    ExcelWriter(wb, archive).save()
    wb.close()
    return _fixed_zip(out.getvalue())

def export_table1(table1_doc: dict[str, Any], *, fmt: str = "docx", preset: str = "default", decimals: int = 3, title: str | None = None) -> dict[str, Any]:
    """将 Table 1 导出为 6 套顶刊体例的 md / tex / docx / xlsx（逐字节确定性）。"""
    if errs := validate_table1(table1_doc):
        raise EngineError("INVALID_ARGUMENT", f"Table 1 数据无效：{'；'.join(errs[:3])}", field="table1")
    if not isinstance(fmt, str) or fmt not in _EXPORT_MIME_TYPES:
        raise EngineError("INVALID_ARGUMENT", f"不支持的导出格式：{fmt!r}，仅支持 md / tex / docx / xlsx。", field="format")
    if not isinstance(preset, str) or preset not in REPORT_PRESETS:
        raise EngineError("INVALID_ARGUMENT", f"不支持的期刊体例预设：{preset!r}。", field="preset")
    if type(decimals) is not int or not (0 <= decimals <= 8):
        raise EngineError("INVALID_ARGUMENT", "decimals 必须是 0 至 8 的整数。", field="decimals")
    effective_title = _validate_opt_str(title, "title", max_len=160) or _clean_text(str(table1_doc["title"]).strip())
    grid, raw_grid, stat_start, notes, is_zh = _build_export_grid(table1_doc, preset, decimals, effective_title)
    raw = (
        _render_md(grid, effective_title, notes) if fmt == "md"
        else _render_tex(grid, stat_start, effective_title, notes) if fmt == "tex"
        else _render_docx(grid, stat_start, effective_title, notes, preset, is_zh) if fmt == "docx"
        else _render_xlsx(grid, raw_grid, effective_title, notes, decimals, table1_doc)
    )
    return {
        "ok": True, "contentBase64": base64.b64encode(raw).decode("ascii"),
        "mimeType": _EXPORT_MIME_TYPES[fmt], "filename": f"table1-{table1_doc['kind']}-{preset}.{fmt}",
        "format": fmt, "preset": preset,
    }

def _cli_export_table1(params: Any) -> dict[str, Any]:
    if not isinstance(params, dict):
        return {"ok": False, "code": "INVALID_ARGUMENT", "message": "params 必须是 JSON 对象。"}
    try:
        return export_table1(
            params.get("table1"), fmt=params.get("format", params.get("fmt", "docx")),
            preset=params.get("preset", "default"), decimals=params.get("decimals", 3), title=params.get("title"),
        )
    except EngineError as exc:
        return {"ok": False, "code": exc.code, "message": exc.message_zh}

def _main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        print(json.dumps({"ok": False, "code": "INVALID_REQUEST", "message": "stdin 输入为空。"}, ensure_ascii=False))
        return 0
    try:
        req = json.loads(raw, parse_constant=lambda t: (_ for _ in ()).throw(ValueError(f"非法常量：{t}")))
    except ValueError as exc:
        print(json.dumps({"ok": False, "code": "INVALID_REQUEST", "message": f"JSON 解析失败：{exc}"}, ensure_ascii=False))
        return 0
    op = req.get("op") if isinstance(req, dict) else None
    res = _cli_export_table1(req.get("params")) if op == "export_table1" else {"ok": False, "code": "UNKNOWN_OP", "message": f"不支持的操作：{op!r}。"}
    print(json.dumps(res, ensure_ascii=False, allow_nan=False))
    return 0

if __name__ == "__main__":
    raise SystemExit(_main())
