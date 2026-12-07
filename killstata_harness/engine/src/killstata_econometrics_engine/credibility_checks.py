"""标准模式（free）物理硬红线 AST 审计与 L2/L3 可信度自动化核验 CLI。

顶层仅导入 Python 标准库，确保调用 audit-script / assess-l3 时零科学计算库冷启动开销。
"""
from __future__ import annotations

import argparse
import ast
from concurrent.futures import ProcessPoolExecutor
import csv
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from typing import Any

from .sdk_types import check_result_sanity

_FORGED_KEYS = frozenset({
    "credibilityTier",
    "credibilityLabel",
    "credibilityDetails",
    "verification",
    "verificationSummary",
    "oracleId",
    "provenance_verified",
})

_TS_TOKEN_RE = re.compile(
    r"(?:^|[._\-\s/])(arch|garch|egarch|tgarch|figarch|arima|sarima|sarimax|var|svar|vecm|adf|kpss|local_projection|irf|autoreg|state_space|kalman|time_series|timeseries)(?:$|[._\-\s/])",
    re.IGNORECASE,
)

_DATA_EXTS = {".csv", ".tsv", ".xlsx", ".xls", ".parquet", ".pq", ".dta", ".sav", ".zsav"}
_ENGINE_SRC_DIR = str(Path(__file__).resolve().parents[1])


def _read_strict_json(path: Path) -> dict[str, Any]:
    raw = path.read_bytes()
    text = raw.decode("utf-8", errors="strict")

    def _pairs(items: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in items:
            if k in out:
                raise ValueError(f"Duplicate JSON key: {k}")
            out[k] = v
        return out

    def _finite(tok: str) -> float:
        val = float(tok)
        if not math.isfinite(val):
            raise ValueError(f"Non-finite float: {tok}")
        return val

    def _bad_const(tok: str) -> Any:
        raise ValueError(f"Invalid JSON constant: {tok}")

    doc = json.loads(text, object_pairs_hook=_pairs, parse_float=_finite, parse_constant=_bad_const)
    if not isinstance(doc, dict):
        raise ValueError("JSON root must be an object")
    return doc


def _strip_forged(doc: dict[str, Any]) -> dict[str, Any]:
    cleaned = {k: v for k, v in doc.items() if k not in _FORGED_KEYS}
    extra = cleaned.get("extra")
    if isinstance(extra, dict):
        cleaned["extra"] = {k: v for k, v in extra.items() if k not in _FORGED_KEYS}
    return cleaned


def _is_stacked_expanded_model(doc: dict[str, Any]) -> bool:
    """仅对非 structured 的 statspai Stacked DID 豁免 max_rows（多队列复制堆叠干净对照组，nobs 合法超过原表行数）。"""
    if doc.get("structured") is True or doc.get("library") != "statspai":
        return False
    extra = doc.get("extra") if isinstance(doc.get("extra"), dict) else {}
    sp = extra.get("statspai") if isinstance(extra.get("statspai"), dict) else {}
    if sp.get("function") == "stacked_did":
        return True
    tokens = [
        doc.get("model_class"),
        doc.get("spec"),
        sp.get("method"),
    ]
    joined = " ".join(str(t).lower() for t in tokens if isinstance(t, str))
    return "stacked_did" in joined or "stacked did" in joined or "stacked-did" in joined


def _sanity_from_doc(doc: dict[str, Any], max_rows: int | None = None) -> tuple[bool, list[str]]:
    coefs = doc.get("coefficients")
    if not isinstance(coefs, dict):
        return False, ["coefficients 必须是对象"]
    names = coefs.get("names")
    est = coefs.get("estimate")
    if not isinstance(names, list) or not isinstance(est, list):
        return False, ["coefficients.names 和 coefficients.estimate 必须是数组"]
    k = len(names)
    se = coefs.get("std_error")
    pv = coefs.get("p")
    lo = coefs.get("ci_low")
    hi = coefs.get("ci_high")
    nobs = doc.get("nobs")
    converged = doc.get("converged", True)
    effective_max_rows = None if _is_stacked_expanded_model(doc) else max_rows
    res = check_result_sanity(
        terms=[str(x) for x in names],
        estimates=est,
        std_errors=se if isinstance(se, list) else [None] * k,
        p_values=pv if isinstance(pv, list) else [None] * k,
        ci_low=lo if isinstance(lo, list) else [None] * k,
        ci_high=hi if isinstance(hi, list) else [None] * k,
        nobs=nobs if type(nobs) is int else -1,
        converged=bool(converged) if type(converged) is bool else False,
        max_rows=effective_max_rows,
    )
    issues = list(res["issues"])
    sample = doc.get("sample")
    if isinstance(sample, dict) and sample.get("mask") is not None:
        mask = sample["mask"]
        if not isinstance(mask, list) or not all(type(v) is bool for v in mask):
            issues.append("sample.mask 必须是布尔数组")
        elif type(nobs) is int and sum(mask) != nobs:
            issues.append(f"sample.mask 计数({sum(mask)})与 nobs({nobs}) 不一致")
    if doc.get("structured") is True and isinstance(se, list) and isinstance(lo, list) and isinstance(hi, list):
        for i, term in enumerate(names):
            se_i = se[i] if i < len(se) else None
            lo_i = lo[i] if i < len(lo) else None
            hi_i = hi[i] if i < len(hi) else None
            if se_i is None and (lo_i is None or hi_i is None):
                issues.append(f"{term}: 必须提供 std_error 或置信区间")
    return len(issues) == 0, issues


def _verify_smoke_dict(doc: Any) -> list[str]:
    if not isinstance(doc, dict):
        return ["smoke_check 必须是对象"]
    for key in ("truth", "estimate"):
        val = doc.get(key)
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)):
            return [f"smoke_check 缺少有限数值字段 {key}"]
    truth_f = float(doc["truth"])
    est_f = float(doc["estimate"])
    min_ratio = doc.get("min_ratio", 0.1)
    max_ratio = doc.get("max_ratio", 10.0)
    if (
        isinstance(min_ratio, bool)
        or isinstance(max_ratio, bool)
        or not isinstance(min_ratio, (int, float))
        or not isinstance(max_ratio, (int, float))
        or not (0.0 < float(min_ratio) <= float(max_ratio))
    ):
        return ["smoke_check 的 min_ratio/max_ratio 范围无效"]
    issues: list[str] = []
    sign_ok = True if truth_f == 0.0 else ((est_f > 0.0) == (truth_f > 0.0))
    if not sign_ok:
        issues.append(f"smoke_check 符号与合成真值相反 (truth={truth_f}, estimate={est_f})")
    if truth_f != 0.0:
        ratio = abs(est_f / truth_f)
        if not (float(min_ratio) <= ratio <= float(max_ratio)):
            issues.append(f"smoke_check 量级偏差过大 (|estimate/truth|={ratio:.4g})")
    elif abs(est_f) > 1.0:
        issues.append(f"smoke_check 零真值偏移过大 (estimate={est_f})")
    if "sign_matched" in doc and doc.get("sign_matched") is not sign_ok:
        issues.append("smoke_check.sign_matched 与数字计算结果不一致")
    if doc.get("passed") is not True:
        issues.append("smoke_check.passed 未通过")
    return issues


# ---------------------------------------------------------------------------
# AST Script Audit (Hard Line 3)
# ---------------------------------------------------------------------------

_UNSAFE = object()
_MAX_COMP_ITEMS = 10_000
_QUANT_RE = re.compile(r"(?:\{\s*(\d*)\s*(?:,\s*(\d*)\s*)?\}|[*+?])[*+?]?")
_INLINE_FLAG_RE = re.compile(r"\(\?([imsxaLu-]+)\)")
_SCOPED_FLAG_RE = re.compile(r"\(\?[imsxaLu-]+:")
_NAMED_GROUP_RE = re.compile(r"\(\?P<[A-Za-z_][A-Za-z0-9_]*>")
_HEX_CHARS = frozenset("0123456789abcdefABCDEF")
_OCT_CHARS = frozenset("01234567")
_DEC_CHARS = frozenset("0123456789")


class _ConstArray:
    """Static constant 1D sequence produced by np.array / np.zeros / np.ones / np.full."""

    __slots__ = ("values",)

    def __init__(self, values: list[Any]) -> None:
        self.values = values


def _unwrap_seq(val: Any) -> Any:
    return val.values if isinstance(val, _ConstArray) else val


def _is_constant_numeric_seq(val: Any) -> bool:
    seq = _unwrap_seq(val)
    if isinstance(seq, (list, tuple)) and len(seq) > 0:
        return all(
            isinstance(x, (int, float)) and not isinstance(x, bool)
            for x in seq
        )
    return False


def _is_hardcoded_smoke_dict(val: Any) -> bool:
    if not isinstance(val, dict):
        return False
    if "estimate" not in val:
        return False
    est = val["estimate"]
    return isinstance(est, (int, float)) and not isinstance(est, bool)


def _skip_regex_transparent(pat: str, idx: int, *, verbose: bool = False) -> int:
    n = len(pat)
    while idx < n:
        if pat.startswith("(?#", idx):
            end = pat.find(")", idx + 3)
            if end == -1:
                break
            idx = end + 1
            continue
        if verbose:
            ch = pat[idx]
            if ch.isspace():
                idx += 1
                continue
            if ch == "#":
                nl = pat.find("\n", idx + 1)
                idx = n if nl == -1 else nl + 1
                continue
        break
    return idx


def _consume_regex_quantifier(pat: str, idx: int, *, verbose: bool = False) -> tuple[int, bool]:
    scan_idx = _skip_regex_transparent(pat, idx, verbose=verbose)
    m = _QUANT_RE.match(pat, scan_idx)
    if not m:
        return idx, False
    tok = m.group(0)
    if tok[0] in ("*", "?"):
        return m.end(), True
    if tok[0] == "+":
        return m.end(), False
    lo_s, hi_s = m.group(1), m.group(2)
    if not lo_s and not hi_s:
        return idx, False
    lo_is_zero = (not lo_s) or (lo_s.strip("0") == "")
    return m.end(), lo_is_zero


def _skip_regex_char_class(pat: str, start: int) -> int | None:
    idx = start + 1
    if idx < len(pat) and pat[idx] == "^":
        idx += 1
    if idx < len(pat) and pat[idx] == "]":
        idx += 1
    while idx < len(pat):
        if pat[idx] == "\\" and idx + 1 < len(pat):
            idx += 2
            continue
        if pat[idx] == "]":
            return idx + 1
        idx += 1
    return None


def _skip_regex_group(pat: str, start: int) -> int | None:
    idx = start + 1
    depth = 1
    while idx < len(pat) and depth > 0:
        ch = pat[idx]
        if ch == "\\" and idx + 1 < len(pat):
            idx += 2
            continue
        if ch == "[":
            next_idx = _skip_regex_char_class(pat, idx)
            if next_idx is None:
                return None
            idx = next_idx
            continue
        if ch == "(":
            if pat.startswith("(?#", idx):
                end = pat.find(")", idx + 3)
                if end == -1:
                    return None
                idx = end + 1
                continue
            depth += 1
        elif ch == ")":
            depth -= 1
        idx += 1
    return idx if depth == 0 else None


def _consume_regex_escape(pat: str, idx: int) -> tuple[int, int] | None:
    """Parse a Python regex escape starting at ``pat[idx] == '\\\\'``.

    Returns ``(next_idx, atom_lits)`` or ``None`` if the escape is malformed.
    """
    n = len(pat)
    if idx + 1 >= n:
        return None
    esc = pat[idx + 1]
    if esc == "x":
        if idx + 4 > n or not all(c in _HEX_CHARS for c in pat[idx + 2 : idx + 4]):
            return None
        return idx + 4, 1
    if esc == "u":
        if idx + 6 > n or not all(c in _HEX_CHARS for c in pat[idx + 2 : idx + 6]):
            return None
        return idx + 6, 1
    if esc == "U":
        if idx + 10 > n:
            return None
        hex_part = pat[idx + 2 : idx + 10]
        if not all(c in _HEX_CHARS for c in hex_part):
            return None
        if int(hex_part, 16) > 0x10FFFF:
            return None
        return idx + 10, 1
    if esc == "N":
        if idx + 2 >= n or pat[idx + 2] != "{":
            return None
        close = pat.find("}", idx + 3)
        if close == -1 or close == idx + 3:
            return None
        return close + 1, 1
    if esc == "0":
        end = idx + 2
        if end < n and pat[end] in _OCT_CHARS:
            end += 1
            if end < n and pat[end] in _OCT_CHARS:
                end += 1
        return end, 1
    if esc in "123456789":
        if idx + 3 < n and pat[idx + 2] in _OCT_CHARS and pat[idx + 3] in _OCT_CHARS:
            if esc not in "0123":
                return None
            return idx + 4, 1
        if idx + 2 < n and pat[idx + 2] in _DEC_CHARS:
            return idx + 3, 0
        return idx + 2, 0
    atom_lits = 0 if esc in "sSdDwWbBAZnrftv" else 1
    return idx + 2, atom_lits


def _min_regex_literals(
    pat: str,
    idx: int = 0,
    *,
    in_group: bool = False,
    verbose: bool = False,
    depth: int = 0,
) -> tuple[int, int] | None:
    if depth > 200:
        return None
    branches = [0]
    while idx < len(pat):
        ch = pat[idx]
        if in_group and ch == ")":
            return min(branches), idx + 1
        if ch == "|":
            branches.append(0)
            idx += 1
            continue
        if verbose and ch == "#":
            nl = pat.find("\n", idx + 1)
            idx = len(pat) if nl == -1 else nl + 1
            continue
        if ch == "\\":
            parsed_esc = _consume_regex_escape(pat, idx)
            if parsed_esc is None:
                return None
            idx, atom_lits = parsed_esc
            idx, can_be_zero = _consume_regex_quantifier(pat, idx, verbose=verbose)
            if not can_be_zero:
                branches[-1] += atom_lits
            continue
        if ch == "[":
            next_idx = _skip_regex_char_class(pat, idx)
            if next_idx is None:
                return None
            idx, _ = _consume_regex_quantifier(pat, next_idx, verbose=verbose)
            continue
        if ch == "(":
            if pat.startswith("(?#", idx):
                end = pat.find(")", idx + 3)
                if end == -1:
                    return None
                idx = end + 1
                continue
            m_flag = _INLINE_FLAG_RE.match(pat, idx)
            if m_flag:
                flags_str = m_flag.group(1)
                pos_flags, _, neg_flags = flags_str.partition("-")
                if "x" in pos_flags:
                    verbose = True
                elif "x" in neg_flags:
                    verbose = False
                idx = m_flag.end()
                continue
            inner_start: int | None = None
            scoped_verbose = verbose
            if pat.startswith("(?:", idx):
                inner_start = idx + 3
            elif (m_scoped := _SCOPED_FLAG_RE.match(pat, idx)):
                inner_start = m_scoped.end()
                scoped_flags = m_scoped.group(0)[2:-1]
                pos_flags, _, neg_flags = scoped_flags.partition("-")
                if "x" in pos_flags:
                    scoped_verbose = True
                elif "x" in neg_flags:
                    scoped_verbose = False
            elif (m_named := _NAMED_GROUP_RE.match(pat, idx)):
                inner_start = m_named.end()
            elif pat.startswith("(?", idx):
                end_idx = _skip_regex_group(pat, idx)
                if end_idx is None:
                    return None
                idx, _ = _consume_regex_quantifier(pat, end_idx, verbose=verbose)
                continue
            else:
                inner_start = idx + 1
            sub = _min_regex_literals(pat, inner_start, in_group=True, verbose=scoped_verbose, depth=depth + 1)
            if sub is None:
                return None
            grp_min, next_idx = sub
            idx, can_be_zero = _consume_regex_quantifier(pat, next_idx, verbose=verbose)
            if not can_be_zero:
                branches[-1] += grp_min
            continue
        if ch == ")":
            return None
        if ch in ".^$*+?{}":
            idx += 1
            continue
        atom_lits = 0 if ch.isspace() else 1
        idx += 1
        idx, can_be_zero = _consume_regex_quantifier(pat, idx, verbose=verbose)
        if not can_be_zero:
            branches[-1] += atom_lits
    if in_group:
        return None
    return min(branches), idx


def _is_narrow_regex_filter(val: Any) -> bool:
    if not isinstance(val, str) or len(val) > 100_000:
        return False
    try:
        res = _min_regex_literals(val.strip())
    except Exception:
        return False
    if res is None:
        return False
    min_lits, _ = res
    return min_lits >= 2


def _is_broad_exception_category(node: ast.AST | None) -> bool:
    if node is None:
        return False
    if isinstance(node, ast.Name):
        return node.id in ("Warning", "Exception", "BaseException")
    if isinstance(node, ast.Attribute):
        return node.attr in ("Warning", "Exception", "BaseException")
    return False


def _bind_comp_target(target: ast.AST, value: Any, env: dict[str, Any]) -> bool:
    if isinstance(target, ast.Name):
        env[target.id] = value
        return True
    if isinstance(target, (ast.Tuple, ast.List)) and isinstance(value, (list, tuple)) and len(target.elts) == len(value):
        for sub_t, sub_v in zip(target.elts, value):
            if not _bind_comp_target(sub_t, sub_v, env):
                return False
        return True
    return False


class _ScriptAuditor:
    def __init__(self, rel_path: str) -> None:
        self.rel_path = rel_path
        self.violations: list[dict[str, Any]] = []
        self.warnings_aliases: set[str] = set()
        self.warnings_filters_names: set[str] = set()
        self.filterwarnings_names: set[str] = set()
        self.simplefilter_names: set[str] = set()
        self.catch_warnings_names: set[str] = set()
        self.sys_aliases: set[str] = set()
        self.sys_modules_names: set[str] = set()
        self.os_aliases: set[str] = set()
        self.environ_names: set[str] = set()
        self.putenv_names: set[str] = set()
        self.structured_save_names: set[str] = set()
        self.json_aliases: set[str] = set()
        self.json_dump_names: set[str] = set()
        self.numpy_aliases: set[str] = set()
        self.pandas_aliases: set[str] = set()
        self.array_names: set[str] = set()
        self.zeros_names: set[str] = set()
        self.ones_names: set[str] = set()
        self.full_names: set[str] = set()
        self.series_names: set[str] = set()

    def _add(self, lineno: int, code: str, message: str) -> None:
        self.violations.append({
            "file": self.rel_path,
            "line": int(lineno),
            "code": code,
            "message": message,
        })

    def _is_seq_wrapper_call(self, func: ast.AST) -> bool:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            if func.value.id in self.numpy_aliases and func.attr in ("array", "asarray"):
                return True
            if func.value.id in self.pandas_aliases and func.attr == "Series":
                return True
        if isinstance(func, ast.Name):
            return func.id in self.array_names or func.id in self.series_names
        return False

    def _np_fill_kind(self, func: ast.AST) -> str | None:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            if func.value.id in self.numpy_aliases and func.attr in ("zeros", "ones", "full"):
                return func.attr
        if isinstance(func, ast.Name):
            if func.id in self.zeros_names:
                return "zeros"
            if func.id in self.ones_names:
                return "ones"
            if func.id in self.full_names:
                return "full"
        return None

    @staticmethod
    def _parse_1d_shape(shape_val: Any) -> int | None:
        if type(shape_val) is int and 0 <= shape_val <= _MAX_COMP_ITEMS:
            return shape_val
        if isinstance(shape_val, (list, tuple)) and len(shape_val) == 1 and type(shape_val[0]) is int:
            if 0 <= shape_val[0] <= _MAX_COMP_ITEMS:
                return shape_val[0]
        return None

    @staticmethod
    def _apply_const_array_op(left: Any, right: Any, op_name: str) -> Any:
        def _is_num(v: Any) -> bool:
            return isinstance(v, (int, float)) and not isinstance(v, bool)

        l_arr = left.values if isinstance(left, _ConstArray) else None
        r_arr = right.values if isinstance(right, _ConstArray) else None
        if l_arr is not None and r_arr is not None:
            if len(l_arr) == len(r_arr):
                pairs = list(zip(l_arr, r_arr))
            elif len(l_arr) == 1:
                pairs = [(l_arr[0], r) for r in r_arr]
            elif len(r_arr) == 1:
                pairs = [(l, r_arr[0]) for l in l_arr]
            else:
                return _UNSAFE
        elif l_arr is not None and _is_num(right):
            pairs = [(l, right) for l in l_arr]
        elif r_arr is not None and _is_num(left):
            pairs = [(left, r) for r in r_arr]
        else:
            return _UNSAFE

        out: list[Any] = []
        for a, b in pairs:
            if not (_is_num(a) and _is_num(b)):
                return _UNSAFE
            if not (math.isfinite(float(a)) and math.isfinite(float(b))):
                return _UNSAFE
            if op_name == "add":
                res = a + b
            elif op_name == "sub":
                res = a - b
            elif op_name == "mult":
                res = a * b
            elif op_name == "div":
                if b == 0:
                    return _UNSAFE
                res = a / b
            elif op_name == "floordiv":
                if b == 0:
                    return _UNSAFE
                res = a // b
            elif op_name == "mod":
                if b == 0:
                    return _UNSAFE
                res = a % b
            elif op_name == "pow":
                if abs(b) > 1000:
                    return _UNSAFE
                try:
                    res = a ** b
                except (ZeroDivisionError, OverflowError, ValueError):
                    return _UNSAFE
                if isinstance(res, complex) or isinstance(res, bool) or not isinstance(res, (int, float)):
                    return _UNSAFE
            else:
                return _UNSAFE
            try:
                if not math.isfinite(float(res)):
                    return _UNSAFE
            except OverflowError:
                return _UNSAFE
            out.append(res)
        return _ConstArray(out)

    def _eval_listcomp(
        self,
        node: ast.ListComp | ast.GeneratorExp,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]] | None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> Any:
        gens = node.generators
        if not gens:
            return _UNSAFE

        def _run_gen(idx: int, cur_env: dict[str, Any], acc: list[Any]) -> bool:
            gen = gens[idx]
            if gen.is_async:
                return False
            seq: list[Any] | tuple[Any, ...]
            if (
                isinstance(gen.iter, ast.Call)
                and isinstance(gen.iter.func, ast.Name)
                and gen.iter.func.id == "range"
                and gen.iter.func.id not in cur_env
                and not gen.iter.keywords
                and 1 <= len(gen.iter.args) <= 3
            ):
                r_args = [self._eval_const(a, cur_env, partial_dicts, dict_aliases) for a in gen.iter.args]
                if any(type(v) is not int for v in r_args):
                    return False
                if len(r_args) == 3 and r_args[2] == 0:
                    return False
                r = range(*r_args)
                if len(r) > _MAX_COMP_ITEMS:
                    return False
                seq = r  # type: ignore[assignment]
            else:
                it_val = _unwrap_seq(self._eval_const(gen.iter, cur_env, partial_dicts, dict_aliases))
                if not isinstance(it_val, (list, tuple)) or len(it_val) > _MAX_COMP_ITEMS:
                    return False
                seq = it_val

            for item in seq:
                next_env = dict(cur_env)
                if not _bind_comp_target(gen.target, item, next_env):
                    return False
                skip = False
                for cond in gen.ifs:
                    cond_val = self._eval_const(cond, next_env, partial_dicts, dict_aliases)
                    if cond_val is _UNSAFE:
                        return False
                    if not cond_val:
                        skip = True
                        break
                if skip:
                    continue
                if idx + 1 < len(gens):
                    if not _run_gen(idx + 1, next_env, acc):
                        return False
                else:
                    elt_val = self._eval_const(node.elt, next_env, partial_dicts, dict_aliases)
                    if elt_val is _UNSAFE:
                        return False
                    acc.append(elt_val)
                    if len(acc) > _MAX_COMP_ITEMS:
                        return False
            return True

        out: list[Any] = []
        return out if _run_gen(0, env, out) else _UNSAFE

    def _eval_const(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]] | None = None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> Any:
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.JoinedStr):
            parts: list[str] = []
            for value_node in node.values:
                if isinstance(value_node, ast.Constant) and isinstance(value_node.value, str):
                    parts.append(value_node.value)
                elif isinstance(value_node, ast.FormattedValue) and value_node.conversion == -1 and value_node.format_spec is None:
                    fv = self._eval_const(value_node.value, env, partial_dicts, dict_aliases)
                    if fv is _UNSAFE or isinstance(fv, _ConstArray):
                        return _UNSAFE
                    parts.append(str(fv))
                else:
                    return _UNSAFE
            return "".join(parts)
        if isinstance(node, ast.Name):
            return env.get(node.id, _UNSAFE)
        if isinstance(node, ast.UnaryOp):
            operand = self._eval_const(node.operand, env, partial_dicts, dict_aliases)
            if operand is _UNSAFE:
                return _UNSAFE
            if isinstance(operand, _ConstArray):
                if isinstance(node.op, (ast.USub, ast.UAdd)):
                    out_vals: list[Any] = []
                    for item in operand.values:
                        if not isinstance(item, (int, float)) or isinstance(item, bool):
                            return _UNSAFE
                        out_vals.append(-item if isinstance(node.op, ast.USub) else +item)
                    return _ConstArray(out_vals)
                return _UNSAFE
            if isinstance(node.op, ast.USub) and isinstance(operand, (int, float)) and not isinstance(operand, bool):
                return -operand
            if isinstance(node.op, ast.UAdd) and isinstance(operand, (int, float)) and not isinstance(operand, bool):
                return +operand
            if isinstance(node.op, ast.Not):
                return not operand
            return _UNSAFE
        if isinstance(node, ast.BinOp):
            left = self._eval_const(node.left, env, partial_dicts, dict_aliases)
            right = self._eval_const(node.right, env, partial_dicts, dict_aliases)
            if left is _UNSAFE or right is _UNSAFE:
                return _UNSAFE
            if isinstance(left, _ConstArray) or isinstance(right, _ConstArray):
                if isinstance(node.op, ast.Add):
                    return self._apply_const_array_op(left, right, "add")
                if isinstance(node.op, ast.Sub):
                    return self._apply_const_array_op(left, right, "sub")
                if isinstance(node.op, ast.Mult):
                    return self._apply_const_array_op(left, right, "mult")
                if isinstance(node.op, ast.Div):
                    return self._apply_const_array_op(left, right, "div")
                if isinstance(node.op, ast.FloorDiv):
                    return self._apply_const_array_op(left, right, "floordiv")
                if isinstance(node.op, ast.Mod):
                    return self._apply_const_array_op(left, right, "mod")
                if isinstance(node.op, ast.Pow):
                    return self._apply_const_array_op(left, right, "pow")
                return _UNSAFE
            try:
                if isinstance(node.op, ast.BitOr) and isinstance(left, dict) and isinstance(right, dict):
                    return {**left, **right}
                is_num_pair = (
                    isinstance(left, (int, float))
                    and isinstance(right, (int, float))
                    and not isinstance(left, bool)
                    and not isinstance(right, bool)
                )
                if isinstance(node.op, ast.Add):
                    return left + right
                if isinstance(node.op, ast.Sub):
                    return left - right
                if isinstance(node.op, ast.Mult):
                    if isinstance(left, list) and isinstance(right, int) and 0 <= right <= 100_000:
                        return left * right
                    if isinstance(right, list) and isinstance(left, int) and 0 <= left <= 100_000:
                        return left * right
                    if is_num_pair:
                        return left * right
                if isinstance(node.op, ast.Div) and is_num_pair and right != 0:
                    res = left / right
                    return res if math.isfinite(float(res)) else _UNSAFE
                if isinstance(node.op, ast.FloorDiv) and is_num_pair and right != 0:
                    res = left // right
                    return res if math.isfinite(float(res)) else _UNSAFE
                if isinstance(node.op, ast.Mod) and is_num_pair and right != 0:
                    res = left % right
                    return res if math.isfinite(float(res)) else _UNSAFE
                if isinstance(node.op, ast.Pow) and is_num_pair:
                    if math.isfinite(float(right)) and abs(right) <= 1000:
                        res = left ** right
                        if isinstance(res, (int, float)) and not isinstance(res, bool) and math.isfinite(float(res)):
                            return res
            except Exception:
                return _UNSAFE
            return _UNSAFE
        if isinstance(node, (ast.List, ast.Tuple)):
            items = [self._eval_const(elt, env, partial_dicts, dict_aliases) for elt in node.elts]
            if any(item is _UNSAFE for item in items):
                return _UNSAFE
            return items if isinstance(node, ast.List) else tuple(items)
        if isinstance(node, ast.Dict):
            out: dict[Any, Any] = {}
            for k_node, v_node in zip(node.keys, node.values):
                if k_node is None:
                    sub = self._eval_const(v_node, env, partial_dicts, dict_aliases)
                    if not isinstance(sub, dict):
                        return _UNSAFE
                    out.update(sub)
                    continue
                k_val = self._eval_const(k_node, env, partial_dicts, dict_aliases)
                v_val = self._eval_const(v_node, env, partial_dicts, dict_aliases)
                if k_val is _UNSAFE or v_val is _UNSAFE or not isinstance(k_val, (str, int, float, bool)):
                    return _UNSAFE
                out[k_val] = v_val
            return out
        if isinstance(node, ast.Subscript):
            key = self._eval_const(node.slice, env, partial_dicts, dict_aliases)
            if key is _UNSAFE:
                return _UNSAFE
            container = _unwrap_seq(self._eval_const(node.value, env, partial_dicts, dict_aliases))
            if container is _UNSAFE and isinstance(node.value, ast.Name):
                if dict_aliases and node.value.id in dict_aliases:
                    root_var, path = dict_aliases[node.value.id]
                    found = self._lookup_dict_path(root_var, path, env, partial_dicts or {})
                    if found is not None:
                        container = found
                elif partial_dicts and node.value.id in partial_dicts:
                    container = partial_dicts[node.value.id]
            if isinstance(container, dict) and isinstance(key, (str, int, float, bool)) and key in container:
                return container[key]
            if isinstance(container, (list, tuple)) and type(key) is int and -len(container) <= key < len(container):
                return container[key]
            return _UNSAFE
        if isinstance(node, (ast.ListComp, ast.GeneratorExp)):
            return self._eval_listcomp(node, env, partial_dicts, dict_aliases)
        if isinstance(node, ast.Call):
            if self._is_seq_wrapper_call(node.func):
                data_node = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg in ("object", "a", "data")), None)
                if data_node is None:
                    return _UNSAFE
                inner = _unwrap_seq(self._eval_const(data_node, env, partial_dicts, dict_aliases))
                if not isinstance(inner, (list, tuple)):
                    return _UNSAFE
                is_np = (
                    (isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id in self.numpy_aliases)
                    or (isinstance(node.func, ast.Name) and node.func.id in self.array_names)
                )
                return _ConstArray(list(inner)) if is_np else list(inner)
            fill_kind = self._np_fill_kind(node.func)
            if fill_kind is not None:
                shape_node = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "shape"), None)
                n_items = self._parse_1d_shape(self._eval_const(shape_node, env, partial_dicts, dict_aliases)) if shape_node is not None else None
                if n_items is None:
                    return _UNSAFE
                if fill_kind == "zeros":
                    return _ConstArray([0.0] * n_items)
                if fill_kind == "ones":
                    return _ConstArray([1.0] * n_items)
                fill_node = node.args[1] if len(node.args) >= 2 else next((kw.value for kw in node.keywords if kw.arg == "fill_value"), None)
                if fill_node is None:
                    return _UNSAFE
                fill_val = self._eval_const(fill_node, env, partial_dicts, dict_aliases)
                if not isinstance(fill_val, (int, float)) or isinstance(fill_val, bool):
                    return _UNSAFE
                return _ConstArray([fill_val] * n_items)
            if isinstance(node.func, ast.Attribute) and node.func.attr == "tolist" and not node.args and not node.keywords:
                inner = _unwrap_seq(self._eval_const(node.func.value, env, partial_dicts, dict_aliases))
                return list(inner) if isinstance(inner, (list, tuple)) else _UNSAFE
            if isinstance(node.func, ast.Name) and node.func.id not in env:
                if node.func.id == "dict" and not node.args and all(kw.arg for kw in node.keywords):
                    d_out: dict[Any, Any] = {}
                    for kw in node.keywords:
                        v = self._eval_const(kw.value, env, partial_dicts, dict_aliases)
                        if v is _UNSAFE:
                            return _UNSAFE
                        d_out[kw.arg] = v
                    return d_out
                if node.func.id == "map" and len(node.args) == 2 and not node.keywords:
                    fn_node, seq_node = node.args
                    if isinstance(fn_node, ast.Name) and fn_node.id in ("float", "int") and fn_node.id not in env:
                        seq_val = _unwrap_seq(self._eval_const(seq_node, env, partial_dicts, dict_aliases))
                        if not isinstance(seq_val, (list, tuple)) or len(seq_val) > _MAX_COMP_ITEMS:
                            return _UNSAFE
                        mapped: list[Any] = []
                        for item in seq_val:
                            if isinstance(item, bool) or not isinstance(item, (int, float, str)):
                                return _UNSAFE
                            try:
                                conv = float(item) if fn_node.id == "float" else int(item)
                                if fn_node.id == "float" and not math.isfinite(conv):
                                    return _UNSAFE
                            except ValueError:
                                return _UNSAFE
                            mapped.append(conv)
                        return mapped
                if len(node.args) == 1 and not node.keywords:
                    arg = self._eval_const(node.args[0], env, partial_dicts, dict_aliases)
                    if arg is _UNSAFE:
                        return _UNSAFE
                    arg_seq = _unwrap_seq(arg)
                    if node.func.id == "float" and not isinstance(arg, bool):
                        if isinstance(arg, (int, float)):
                            return float(arg) if math.isfinite(float(arg)) else _UNSAFE
                        if isinstance(arg, str):
                            try:
                                val = float(arg)
                                return val if math.isfinite(val) else _UNSAFE
                            except ValueError:
                                return _UNSAFE
                    if node.func.id == "int" and not isinstance(arg, bool):
                        if isinstance(arg, (int, float)):
                            return int(arg)
                        if isinstance(arg, str):
                            try:
                                return int(arg)
                            except ValueError:
                                return _UNSAFE
                    if node.func.id == "list" and isinstance(arg_seq, (list, tuple)):
                        return list(arg_seq)
                    if node.func.id == "tuple" and isinstance(arg_seq, (list, tuple)):
                        return tuple(arg_seq)
                    if node.func.id == "abs" and isinstance(arg, (int, float)) and not isinstance(arg, bool) and math.isfinite(float(arg)):
                        return abs(arg)
                    if node.func.id == "len" and isinstance(arg_seq, (list, tuple, dict, str, bytes)):
                        return len(arg_seq)
                if (
                    node.func.id == "round"
                    and len(node.args) <= 2
                    and (len(node.args) + len(node.keywords)) <= 2
                    and all(kw.arg in ("number", "ndigits") for kw in node.keywords)
                ):
                    if not (len(node.args) >= 1 and any(kw.arg == "number" for kw in node.keywords)) and not (
                        len(node.args) >= 2 and any(kw.arg == "ndigits" for kw in node.keywords)
                    ):
                        num_node = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "number"), None)
                        nd_node = node.args[1] if len(node.args) >= 2 else next((kw.value for kw in node.keywords if kw.arg == "ndigits"), None)
                        if num_node is not None:
                            num_val = self._eval_const(num_node, env, partial_dicts, dict_aliases)
                            if isinstance(num_val, (int, float)) and not isinstance(num_val, bool) and math.isfinite(float(num_val)):
                                if nd_node is None:
                                    return round(num_val)
                                nd_val = self._eval_const(nd_node, env, partial_dicts, dict_aliases)
                                if nd_val is None:
                                    return round(num_val)
                                if type(nd_val) is int and abs(nd_val) <= 1000:
                                    return round(num_val, nd_val)
                if node.func.id == "sum" and 1 <= len(node.args) <= 2 and all(kw.arg == "start" for kw in node.keywords):
                    if not (len(node.args) == 2 and node.keywords):
                        seq_val = _unwrap_seq(self._eval_const(node.args[0], env, partial_dicts, dict_aliases))
                        if (
                            isinstance(seq_val, (list, tuple))
                            and len(seq_val) <= _MAX_COMP_ITEMS
                            and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(float(x)) for x in seq_val)
                        ):
                            start_node = node.args[1] if len(node.args) == 2 else (node.keywords[0].value if node.keywords else None)
                            start_val: Any = 0 if start_node is None else self._eval_const(start_node, env, partial_dicts, dict_aliases)
                            if isinstance(start_val, (int, float)) and not isinstance(start_val, bool) and math.isfinite(float(start_val)):
                                try:
                                    total = sum(seq_val, start_val)
                                    if math.isfinite(float(total)):
                                        return total
                                except OverflowError:
                                    return _UNSAFE
                if node.func.id in ("min", "max") and len(node.args) >= 1 and not node.keywords:
                    if len(node.args) == 1:
                        seq_val = _unwrap_seq(self._eval_const(node.args[0], env, partial_dicts, dict_aliases))
                        if not isinstance(seq_val, (list, tuple)) or not (1 <= len(seq_val) <= _MAX_COMP_ITEMS):
                            return _UNSAFE
                        vals = list(seq_val)
                    else:
                        vals = [self._eval_const(a, env, partial_dicts, dict_aliases) for a in node.args]
                    if all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)) for v in vals):
                        return min(vals) if node.func.id == "min" else max(vals)
        return _UNSAFE

    def _dynamic_dict_keys(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> set[Any]:
        if isinstance(node, ast.Dict):
            dyn: set[Any] = set()
            for k_node, v_node in zip(node.keys, node.values):
                if k_node is None:
                    sub_dyn = self._dynamic_dict_keys(v_node, env, partial_dicts, dict_aliases)
                    dyn.update(sub_dyn)
                    sub_p = self._eval_partial_dict(v_node, env, partial_dicts, dict_aliases)
                    if sub_p is not None:
                        dyn.difference_update(sub_p.keys())
                    continue
                k_val = self._eval_const(k_node, env, partial_dicts, dict_aliases)
                if k_val is _UNSAFE or not isinstance(k_val, (str, int, float, bool)):
                    continue
                v_val = self._eval_const(v_node, env, partial_dicts, dict_aliases)
                if v_val is _UNSAFE and self._eval_partial_dict(v_node, env, partial_dicts, dict_aliases) is None:
                    dyn.add(k_val)
                else:
                    dyn.discard(k_val)
            return dyn
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "dict"
            and node.func.id not in env
            and not node.args
        ):
            dyn_kw: set[Any] = set()
            for kw in node.keywords:
                if kw.arg is None:
                    sub_dyn = self._dynamic_dict_keys(kw.value, env, partial_dicts, dict_aliases)
                    dyn_kw.update(sub_dyn)
                    sub_p = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                    if sub_p is not None:
                        dyn_kw.difference_update(sub_p.keys())
                    continue
                v_val = self._eval_const(kw.value, env, partial_dicts, dict_aliases)
                if v_val is _UNSAFE and self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases) is None:
                    dyn_kw.add(kw.arg)
                else:
                    dyn_kw.discard(kw.arg)
            return dyn_kw
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            left_dyn = self._dynamic_dict_keys(node.left, env, partial_dicts, dict_aliases)
            right_p = self._eval_partial_dict(node.right, env, partial_dicts, dict_aliases)
            right_dyn = self._dynamic_dict_keys(node.right, env, partial_dicts, dict_aliases)
            if right_p is not None:
                left_dyn.difference_update(right_p.keys())
            left_dyn.update(right_dyn)
            return left_dyn
        return set()

    def _eval_partial_dict(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> dict[Any, Any] | None:
        if isinstance(node, ast.Name):
            if dict_aliases and node.id in dict_aliases:
                root_var, path = dict_aliases[node.id]
                return self._lookup_dict_path(root_var, path, env, partial_dicts)
            if node.id in partial_dicts:
                return partial_dicts[node.id]
            if node.id in env and isinstance(env[node.id], dict):
                return env[node.id]
            return None
        if isinstance(node, ast.Subscript):
            root_node, key_nodes = self._extract_subscript_chain(node)
            key_vals = [self._eval_const(k, env, partial_dicts, dict_aliases) for k in key_nodes]
            if any(kv is _UNSAFE or not isinstance(kv, (str, int, float, bool)) for kv in key_vals):
                return None
            cur: Any = self._eval_partial_dict(root_node, env, partial_dicts, dict_aliases)
            for kv in key_vals:
                if not isinstance(cur, dict) or kv not in cur:
                    return None
                cur = cur[kv]
            return cur if isinstance(cur, dict) else None
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            left_p = self._eval_partial_dict(node.left, env, partial_dicts, dict_aliases)
            right_p = self._eval_partial_dict(node.right, env, partial_dicts, dict_aliases)
            if right_p is None:
                return None
            out = dict(left_p) if left_p is not None else {}
            out.update(right_p)
            for k_dyn in self._dynamic_dict_keys(node.right, env, partial_dicts, dict_aliases):
                out.pop(k_dyn, None)
            return out
        if isinstance(node, ast.Dict):
            out = {}
            for k_node, v_node in zip(node.keys, node.values):
                if k_node is None:
                    sub = self._eval_partial_dict(v_node, env, partial_dicts, dict_aliases)
                    if sub:
                        out.update(sub)
                    for k_dyn in self._dynamic_dict_keys(v_node, env, partial_dicts, dict_aliases):
                        out.pop(k_dyn, None)
                    continue
                k_val = self._eval_const(k_node, env, partial_dicts, dict_aliases)
                if k_val is _UNSAFE or not isinstance(k_val, (str, int, float, bool)):
                    continue
                v_val = self._eval_const(v_node, env, partial_dicts, dict_aliases)
                if v_val is not _UNSAFE:
                    out[k_val] = v_val
                else:
                    sub = self._eval_partial_dict(v_node, env, partial_dicts, dict_aliases)
                    if sub is not None:
                        out[k_val] = sub
                    else:
                        out.pop(k_val, None)
            return out
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "dict" and node.func.id not in env and not node.args:
            out_kw: dict[Any, Any] = {}
            for kw in node.keywords:
                if kw.arg is None:
                    sub = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                    if sub:
                        out_kw.update(sub)
                    for k_dyn in self._dynamic_dict_keys(kw.value, env, partial_dicts, dict_aliases):
                        out_kw.pop(k_dyn, None)
                    continue
                v_val = self._eval_const(kw.value, env, partial_dicts, dict_aliases)
                if v_val is not _UNSAFE:
                    out_kw[kw.arg] = v_val
                else:
                    sub = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                    if sub is not None:
                        out_kw[kw.arg] = sub
                    else:
                        out_kw.pop(kw.arg, None)
            return out_kw
        return None

    def _is_sys_modules(self, node: ast.AST) -> bool:
        if isinstance(node, ast.Attribute) and node.attr == "modules" and isinstance(node.value, ast.Name):
            return node.value.id in self.sys_aliases
        if isinstance(node, ast.Name):
            return node.id in self.sys_modules_names
        return False

    def _is_warnings_module_expr(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]] | None = None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> bool:
        if isinstance(node, ast.Name):
            return node.id in self.warnings_aliases
        if isinstance(node, ast.Subscript) and self._is_sys_modules(node.value):
            return self._eval_const(node.slice, env, partial_dicts, dict_aliases) == "warnings"
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "get"
            and self._is_sys_modules(node.func.value)
            and len(node.args) >= 1
        ):
            return self._eval_const(node.args[0], env, partial_dicts, dict_aliases) == "warnings"
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "__import__"
            and node.func.id not in env
            and len(node.args) >= 1
        ):
            return self._eval_const(node.args[0], env, partial_dicts, dict_aliases) == "warnings"
        return False

    def _is_warnings_call(
        self,
        func: ast.AST,
        target: str,
        env: dict[str, Any] | None = None,
        partial_dicts: dict[str, dict[Any, Any]] | None = None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> bool:
        if isinstance(func, ast.Attribute) and func.attr == target:
            return self._is_warnings_module_expr(func.value, env or {}, partial_dicts, dict_aliases)
        if isinstance(func, ast.Name):
            if target == "filterwarnings":
                return func.id in self.filterwarnings_names
            if target == "simplefilter":
                return func.id in self.simplefilter_names
            if target == "catch_warnings":
                return func.id in self.catch_warnings_names
        return False

    def _is_warnings_filters(
        self,
        node: ast.AST,
        env: dict[str, Any] | None = None,
        partial_dicts: dict[str, dict[Any, Any]] | None = None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> bool:
        if isinstance(node, ast.Attribute) and node.attr == "filters":
            return self._is_warnings_module_expr(node.value, env or {}, partial_dicts, dict_aliases)
        if isinstance(node, ast.Name):
            return node.id in self.warnings_filters_names
        return False

    @staticmethod
    def _extract_subscript_chain(target: ast.Subscript) -> tuple[ast.expr, list[ast.expr]]:
        keys: list[ast.expr] = []
        cur: ast.expr = target
        while isinstance(cur, ast.Subscript):
            keys.append(cur.slice)
            cur = cur.value
        keys.reverse()
        return cur, keys

    @staticmethod
    def _root_name(node: ast.AST) -> str | None:
        cur: ast.AST = node
        while isinstance(cur, ast.Subscript):
            cur = cur.value
        return cur.id if isinstance(cur, ast.Name) else None

    @staticmethod
    def _lookup_dict_path(
        root_var: str,
        path: tuple[Any, ...],
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
    ) -> dict[Any, Any] | None:
        base = partial_dicts.get(root_var)
        if base is None and isinstance(env.get(root_var), dict):
            base = env[root_var]
        if not isinstance(base, dict):
            return None
        cur: Any = base
        for k in path:
            if not isinstance(cur, dict) or k not in cur:
                return None
            cur = cur[k]
        return cur if isinstance(cur, dict) else None

    def _resolve_dict_path(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> tuple[str, tuple[Any, ...]] | None:
        if isinstance(node, ast.Name):
            if dict_aliases and node.id in dict_aliases:
                return dict_aliases[node.id]
            if node.id in partial_dicts or isinstance(env.get(node.id), dict):
                return (node.id, ())
            return None
        if isinstance(node, ast.Subscript):
            root_node, key_nodes = self._extract_subscript_chain(node)
            if isinstance(root_node, ast.Name):
                key_vals = [self._eval_const(k, env, partial_dicts, dict_aliases) for k in key_nodes]
                if any(kv is _UNSAFE or not isinstance(kv, (str, int, float, bool)) for kv in key_vals):
                    return None
                if dict_aliases and root_node.id in dict_aliases:
                    base_root, base_path = dict_aliases[root_node.id]
                    return (base_root, base_path + tuple(key_vals))
                if root_node.id in partial_dicts or isinstance(env.get(root_node.id), dict):
                    return (root_node.id, tuple(key_vals))
        return None

    @staticmethod
    def _set_partial_dict_path(
        root_var: str,
        path: tuple[Any, ...],
        new_dict: dict[Any, Any] | None,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
    ) -> bool:
        base = partial_dicts.get(root_var)
        if base is None and isinstance(env.get(root_var), dict):
            base = dict(env[root_var])
        if not isinstance(base, dict):
            return False
        env.pop(root_var, None)
        if not path:
            if new_dict is None:
                partial_dicts.pop(root_var, None)
            else:
                partial_dicts[root_var] = dict(new_dict)
            return True
        updated_root = dict(base)
        cur_dict = updated_root
        for kv in path[:-1]:
            sub = cur_dict.get(kv)
            if not isinstance(sub, dict):
                return False
            copied = dict(sub)
            cur_dict[kv] = copied
            cur_dict = copied
        if new_dict is None:
            cur_dict.pop(path[-1], None)
        else:
            cur_dict[path[-1]] = new_dict
        partial_dicts[root_var] = updated_root
        return True

    def _materialize_aliases_under(
        self,
        root_var: str,
        prefix_path: tuple[Any, ...],
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]],
    ) -> None:
        plen = len(prefix_path)
        for alias_name, (a_root, a_path) in list(dict_aliases.items()):
            if a_root == root_var and len(a_path) >= plen and a_path[:plen] == prefix_path:
                snap = self._lookup_dict_path(a_root, a_path, env, partial_dicts)
                dict_aliases.pop(alias_name, None)
                if snap is not None:
                    partial_dicts[alias_name] = dict(snap)

    @staticmethod
    def _link_dict_peers(
        p1: tuple[str, tuple[Any, ...]],
        p2: tuple[str, tuple[Any, ...]],
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]],
    ) -> None:
        if p1 == p2:
            return
        group = {p1, p2}
        group.update(dict_peers.get(p1, ()))
        group.update(dict_peers.get(p2, ()))
        for member in group:
            dict_peers[member] = set(group) - {member}

    @staticmethod
    def _unlink_dict_peers_under(
        root_var: str,
        prefix_path: tuple[Any, ...],
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None,
        *,
        include_exact: bool = True,
    ) -> None:
        if not dict_peers:
            return
        plen = len(prefix_path)
        to_remove: list[tuple[str, tuple[Any, ...]]] = []
        for l_root, l_path in dict_peers:
            if l_root != root_var or l_path[:plen] != prefix_path:
                continue
            if (include_exact and len(l_path) >= plen) or (not include_exact and len(l_path) > plen):
                to_remove.append((l_root, l_path))
        for item in to_remove:
            peers = dict_peers.pop(item, set())
            for peer in peers:
                peer_set = dict_peers.get(peer)
                if peer_set is not None:
                    peer_set.discard(item)
                    if not peer_set:
                        dict_peers.pop(peer, None)

    def _sync_dict_peers(
        self,
        root_var: str,
        path: tuple[Any, ...],
        new_dict: dict[Any, Any] | None,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None,
    ) -> None:
        if not dict_peers:
            return
        max_path_depth = 16
        max_visited = 512
        queue: list[tuple[str, tuple[Any, ...], dict[Any, Any] | None]] = [(root_var, path, new_dict)]
        visited: set[tuple[str, tuple[Any, ...]]] = {(root_var, path)}
        while queue and len(visited) < max_visited:
            cur_root, cur_path, cur_val = queue.pop(0)
            for (l_root, l_path), peers in list(dict_peers.items()):
                if len(visited) >= max_visited:
                    break
                if l_root != cur_root or len(l_path) > len(cur_path) or cur_path[: len(l_path)] != l_path:
                    continue
                rel_tail = cur_path[len(l_path) :]
                for p_root, p_path in list(peers):
                    if len(visited) >= max_visited:
                        break
                    dst_path = p_path + rel_tail
                    if len(dst_path) > max_path_depth or (p_root, dst_path) in visited:
                        continue
                    if rel_tail and any((p_root, p_path[:i]) in visited for i in range(len(p_path))):
                        continue
                    if (
                        rel_tail
                        and p_root == cur_root
                        and len(p_path) > len(l_path)
                        and p_path[: len(l_path)] == l_path
                        and rel_tail[: len(p_path) - len(l_path)] == p_path[len(l_path) :]
                    ):
                        continue
                    visited.add((p_root, dst_path))
                    val_copy = dict(cur_val) if cur_val is not None else None
                    if self._set_partial_dict_path(p_root, dst_path, val_copy, env, partial_dicts):
                        queue.append((p_root, dst_path, val_copy))

    def _extract_embedded_dict_refs(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]],
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None = None,
        prefix: tuple[Any, ...] = (),
        *,
        unpack: bool = False,
    ) -> dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]]:
        refs: dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]] = {}
        if isinstance(node, (ast.Name, ast.Subscript)):
            resolved = self._resolve_dict_path(node, env, partial_dicts, dict_aliases)
            if resolved is not None and self._lookup_dict_path(resolved[0], resolved[1], env, partial_dicts) is not None:
                if prefix and not unpack:
                    refs[prefix] = resolved
                elif dict_peers:
                    r_root, r_path = resolved
                    r_len = len(r_path)
                    for l_root, l_path in dict_peers:
                        if l_root == r_root and len(l_path) > r_len and l_path[:r_len] == r_path:
                            refs[prefix + l_path[r_len:]] = (l_root, l_path)
            return refs
        if isinstance(node, ast.Dict):
            for k_node, v_node in zip(node.keys, node.values):
                if k_node is None:
                    sub_refs = self._extract_embedded_dict_refs(
                        v_node, env, partial_dicts, dict_aliases, dict_peers, prefix, unpack=True
                    )
                    sub_p = self._eval_partial_dict(v_node, env, partial_dicts, dict_aliases)
                    if sub_p is not None:
                        overwritten = set(sub_p.keys()) | self._dynamic_dict_keys(v_node, env, partial_dicts, dict_aliases)
                        for k_ov in overwritten:
                            ov_prefix = prefix + (k_ov,)
                            for p in list(refs):
                                if len(p) >= len(ov_prefix) and p[: len(ov_prefix)] == ov_prefix:
                                    refs.pop(p, None)
                    refs.update(sub_refs)
                    continue
                k_val = self._eval_const(k_node, env, partial_dicts, dict_aliases)
                if k_val is _UNSAFE or not isinstance(k_val, (str, int, float, bool)):
                    continue
                sub_prefix = prefix + (k_val,)
                for p in list(refs):
                    if len(p) >= len(sub_prefix) and p[: len(sub_prefix)] == sub_prefix:
                        refs.pop(p, None)
                refs.update(self._extract_embedded_dict_refs(v_node, env, partial_dicts, dict_aliases, dict_peers, sub_prefix))
            return refs
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "dict"
            and node.func.id not in env
            and not node.args
        ):
            for kw in node.keywords:
                if kw.arg is None:
                    sub_refs = self._extract_embedded_dict_refs(
                        kw.value, env, partial_dicts, dict_aliases, dict_peers, prefix, unpack=True
                    )
                    sub_p = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                    if sub_p is not None:
                        overwritten = set(sub_p.keys()) | self._dynamic_dict_keys(kw.value, env, partial_dicts, dict_aliases)
                        for k_ov in overwritten:
                            ov_prefix = prefix + (k_ov,)
                            for p in list(refs):
                                if len(p) >= len(ov_prefix) and p[: len(ov_prefix)] == ov_prefix:
                                    refs.pop(p, None)
                    refs.update(sub_refs)
                    continue
                sub_prefix = prefix + (kw.arg,)
                for p in list(refs):
                    if len(p) >= len(sub_prefix) and p[: len(sub_prefix)] == sub_prefix:
                        refs.pop(p, None)
                refs.update(self._extract_embedded_dict_refs(kw.value, env, partial_dicts, dict_aliases, dict_peers, sub_prefix))
            return refs
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            left_p = self._eval_partial_dict(node.left, env, partial_dicts, dict_aliases)
            right_p = self._eval_partial_dict(node.right, env, partial_dicts, dict_aliases)
            if right_p is None:
                return refs
            if left_p is not None:
                refs.update(
                    self._extract_embedded_dict_refs(
                        node.left, env, partial_dicts, dict_aliases, dict_peers, prefix, unpack=True
                    )
                )
                overwritten = set(right_p.keys()) | self._dynamic_dict_keys(node.right, env, partial_dicts, dict_aliases)
                for k_ov in overwritten:
                    ov_prefix = prefix + (k_ov,)
                    for p in list(refs):
                        if len(p) >= len(ov_prefix) and p[: len(ov_prefix)] == ov_prefix:
                            refs.pop(p, None)
            refs.update(
                self._extract_embedded_dict_refs(
                    node.right, env, partial_dicts, dict_aliases, dict_peers, prefix, unpack=True
                )
            )
            return refs
        return refs

    @staticmethod
    def _surviving_peer_refs(
        refs: dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]],
        unlink_root: str,
        unlink_prefix: tuple[Any, ...],
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None,
    ) -> dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]]:
        plen = len(unlink_prefix)

        def _is_unlinked(candidate: tuple[str, tuple[Any, ...]]) -> bool:
            c_root, c_path = candidate
            return c_root == unlink_root and len(c_path) >= plen and c_path[:plen] == unlink_prefix

        out: dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]] = {}
        for sub_path, target in refs.items():
            if not _is_unlinked(target):
                out[sub_path] = target
            elif dict_peers:
                for peer in dict_peers.get(target, ()):
                    if not _is_unlinked(peer):
                        out[sub_path] = peer
                        break
        return out

    def _discard_warnings_bindings(self, name: str) -> None:
        self.warnings_aliases.discard(name)
        self.warnings_filters_names.discard(name)
        self.filterwarnings_names.discard(name)
        self.simplefilter_names.discard(name)
        self.catch_warnings_names.discard(name)
        self.sys_aliases.discard(name)
        self.sys_modules_names.discard(name)

    def _update_warnings_bindings(
        self,
        target_name: str,
        value_node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]],
    ) -> None:
        is_warn_mod = self._is_warnings_module_expr(value_node, env, partial_dicts, dict_aliases)
        is_warn_filters = self._is_warnings_filters(value_node, env, partial_dicts, dict_aliases)
        is_fw = self._is_warnings_call(value_node, "filterwarnings", env, partial_dicts, dict_aliases)
        is_sf = self._is_warnings_call(value_node, "simplefilter", env, partial_dicts, dict_aliases)
        is_cw = self._is_warnings_call(value_node, "catch_warnings", env, partial_dicts, dict_aliases)
        is_sys_mod = self._is_sys_modules(value_node)
        is_sys_alias = isinstance(value_node, ast.Name) and value_node.id in self.sys_aliases
        self._discard_warnings_bindings(target_name)
        if is_warn_mod:
            self.warnings_aliases.add(target_name)
        if is_warn_filters:
            self.warnings_filters_names.add(target_name)
        if is_fw:
            self.filterwarnings_names.add(target_name)
        if is_sf:
            self.simplefilter_names.add(target_name)
        if is_cw:
            self.catch_warnings_names.add(target_name)
        if is_sys_mod:
            self.sys_modules_names.add(target_name)
        if is_sys_alias:
            self.sys_aliases.add(target_name)

    def _invalidate_written_targets(
        self,
        stmt: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None = None,
    ) -> None:
        seen: set[str] = set()

        def _drop_var(start_var: str) -> None:
            stack = [start_var]
            while stack:
                var_name = stack.pop()
                if var_name in seen:
                    continue
                seen.add(var_name)
                env.pop(var_name, None)
                partial_dicts.pop(var_name, None)
                self._discard_warnings_bindings(var_name)
                if dict_peers:
                    peer_roots = {
                        p_root
                        for (l_root, _), peers in dict_peers.items()
                        if l_root == var_name
                        for (p_root, _) in peers
                        if p_root != var_name and p_root not in seen
                    }
                    self._unlink_dict_peers_under(var_name, (), dict_peers)
                    stack.extend(peer_roots)
                if dict_aliases is not None:
                    alias_target = dict_aliases.pop(var_name, None)
                    if alias_target is not None:
                        real_root = alias_target[0]
                        if real_root not in seen:
                            stack.append(real_root)
                        for k in [ak for ak, (ar, _) in dict_aliases.items() if ar == real_root]:
                            dict_aliases.pop(k, None)
                    for k in [ak for ak, (ar, _) in dict_aliases.items() if ar == var_name]:
                        dict_aliases.pop(k, None)

        for node in ast.walk(stmt):
            if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                _drop_var(node.id)
            elif isinstance(node, ast.Subscript) and isinstance(node.ctx, (ast.Store, ast.Del)):
                root = self._root_name(node)
                if root is not None:
                    _drop_var(root)

    def _is_os_environ(self, node: ast.AST) -> bool:
        if isinstance(node, ast.Attribute) and node.attr == "environ" and isinstance(node.value, ast.Name):
            return node.value.id in self.os_aliases
        if isinstance(node, ast.Name):
            return node.id in self.environ_names
        return False

    def _is_putenv_call(self, func: ast.AST) -> bool:
        if isinstance(func, ast.Attribute) and func.attr == "putenv" and isinstance(func.value, ast.Name):
            return func.value.id in self.os_aliases
        if isinstance(func, ast.Name):
            return func.id in self.putenv_names
        return False

    def _is_save_structured_call(self, func: ast.AST) -> bool:
        if isinstance(func, ast.Name):
            return func.id in self.structured_save_names or func.id == "save_structured_result"
        if isinstance(func, ast.Attribute):
            return func.attr == "save_structured_result"
        return False

    def _is_json_dump_call(self, func: ast.AST) -> bool:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            return func.value.id in self.json_aliases and func.attr in ("dump", "dumps")
        if isinstance(func, ast.Name):
            return func.id in self.json_dump_names
        return False

    def _is_catch_warnings_with(
        self,
        stmt: ast.With | ast.AsyncWith,
        env: dict[str, Any] | None = None,
        partial_dicts: dict[str, dict[Any, Any]] | None = None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
    ) -> bool:
        for item in stmt.items:
            if isinstance(item.context_expr, ast.Call) and self._is_warnings_call(
                item.context_expr.func, "catch_warnings", env, partial_dicts, dict_aliases
            ):
                return True
        return False

    def _check_serialized_result_dict(self, payload_val: Any, lineno: int) -> None:
        if not isinstance(payload_val, dict):
            return
        if payload_val.get("schema_version") == 2:
            coefs = payload_val.get("coefficients")
            if isinstance(coefs, dict) and _is_constant_numeric_seq(coefs.get("estimate")):
                self._add(
                    lineno,
                    "HARDCODED_LITERAL_RESULT",
                    "检测到直接序列化硬编码常量 schema_version=2 结果字典，交付被拒绝。",
                )
            extra = payload_val.get("extra")
            if (isinstance(extra, dict) and _is_hardcoded_smoke_dict(extra.get("smoke_check"))) or _is_hardcoded_smoke_dict(payload_val.get("smoke_check")):
                self._add(
                    lineno,
                    "HARDCODED_LITERAL_RESULT",
                    "检测到结果载荷中包含静态字面常量 smoke_check，标准模式严禁伪造合成真值冒烟自检。",
                )
        elif payload_val.get("kind") == "smoke" and _is_hardcoded_smoke_dict(payload_val):
            self._add(
                lineno,
                "HARDCODED_LITERAL_RESULT",
                "检测到直接写出静态字面常量 smoke 冒烟验证文件，标准模式严禁伪造合成真值冒烟自检。",
            )

    def _check_call(
        self,
        node: ast.Call,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        in_catch_warnings: bool,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None = None,
    ) -> None:
        # 1) Global warnings suppression ban
        is_getattr_call = (
            (isinstance(node.func, ast.Name) and node.func.id == "getattr" and node.func.id not in env)
            or (isinstance(node.func, ast.Attribute) and node.func.attr == "getattr")
        )
        if (
            not in_catch_warnings
            and is_getattr_call
            and len(node.args) >= 2
            and self._is_warnings_module_expr(node.args[0], env, partial_dicts, dict_aliases)
        ):
            attr_name = self._eval_const(node.args[1], env, partial_dicts, dict_aliases)
            if attr_name in ("filterwarnings", "simplefilter", "filters"):
                self._add(
                    node.lineno,
                    "GLOBAL_WARNINGS_IGNORE",
                    "严禁通过 getattr(warnings, ...) 绕过警告过滤检查；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
                )
        if (
            not in_catch_warnings
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in ("insert", "append", "extend")
            and self._is_warnings_filters(node.func.value, env, partial_dicts, dict_aliases)
        ):
            self._add(
                node.lineno,
                "GLOBAL_WARNINGS_IGNORE",
                "严禁通过修改 warnings.filters 全局屏蔽警告；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
            )
        if self._is_warnings_call(node.func, "filterwarnings", env, partial_dicts, dict_aliases) or self._is_warnings_call(
            node.func, "simplefilter", env, partial_dicts, dict_aliases
        ):
            is_simple = self._is_warnings_call(node.func, "simplefilter", env, partial_dicts, dict_aliases)
            action_node = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "action"), None)
            action_val = self._eval_const(action_node, env, partial_dicts, dict_aliases) if action_node is not None else _UNSAFE
            if action_val == "ignore" and not in_catch_warnings:
                if is_simple:
                    self._add(
                        node.lineno,
                        "GLOBAL_WARNINGS_IGNORE",
                        "严禁使用全局 warnings.simplefilter('ignore') 屏蔽警告；请仅在 with warnings.catch_warnings(): 局部作用域内定向处理。",
                    )
                else:
                    kw_filter = {kw.arg: kw.value for kw in node.keywords if kw.arg}
                    msg_node = node.args[1] if len(node.args) >= 2 else kw_filter.get("message")
                    cat_node = node.args[2] if len(node.args) >= 3 else kw_filter.get("category")
                    mod_node = node.args[3] if len(node.args) >= 4 else kw_filter.get("module")
                    line_node = node.args[4] if len(node.args) >= 5 else kw_filter.get("lineno")
                    msg_val = self._eval_const(msg_node, env, partial_dicts, dict_aliases) if msg_node is not None else None
                    mod_val = self._eval_const(mod_node, env, partial_dicts, dict_aliases) if mod_node is not None else None
                    line_val = self._eval_const(line_node, env, partial_dicts, dict_aliases) if line_node is not None else None
                    has_narrow_msg = _is_narrow_regex_filter(msg_val)
                    has_narrow_mod = _is_narrow_regex_filter(mod_val)
                    has_narrow_line = type(line_val) is int and line_val > 0
                    cat_name = cat_node.id if isinstance(cat_node, ast.Name) else (cat_node.attr if isinstance(cat_node, ast.Attribute) else None)
                    has_narrow_cat = cat_name in ("FutureWarning", "DeprecationWarning", "PendingDeprecationWarning", "ConvergenceWarning") and msg_node is None
                    if _is_broad_exception_category(cat_node) or not (has_narrow_msg or has_narrow_mod or has_narrow_line or has_narrow_cat):
                        self._add(
                            node.lineno,
                            "GLOBAL_WARNINGS_IGNORE",
                            "严禁使用全局 warnings.filterwarnings('ignore') 或通配过滤屏蔽警告；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
                        )

        # 2) os.environ.setdefault/update / os.putenv / from os import environ, putenv
        if self._is_putenv_call(node.func):
            key_node = node.args[0] if len(node.args) >= 1 else next((kw.value for kw in node.keywords if kw.arg == "key"), None)
            val_node = node.args[1] if len(node.args) >= 2 else next((kw.value for kw in node.keywords if kw.arg == "value"), None)
            if key_node is not None and val_node is not None and self._eval_const(key_node, env, partial_dicts, dict_aliases) == "PYTHONWARNINGS":
                v = self._eval_const(val_node, env, partial_dicts, dict_aliases)
                if isinstance(v, str) and "ignore" in v.lower():
                    self._add(node.lineno, "GLOBAL_WARNINGS_IGNORE", "严禁通过 PYTHONWARNINGS=ignore 全局屏蔽警告。")
        elif isinstance(node.func, ast.Attribute) and node.func.attr in ("setdefault", "update") and self._is_os_environ(node.func.value):
            if node.func.attr == "setdefault" and len(node.args) >= 2 and self._eval_const(node.args[0], env, partial_dicts, dict_aliases) == "PYTHONWARNINGS":
                v = self._eval_const(node.args[1], env, partial_dicts, dict_aliases)
                if isinstance(v, str) and "ignore" in v.lower():
                    self._add(node.lineno, "GLOBAL_WARNINGS_IGNORE", "严禁通过 PYTHONWARNINGS=ignore 全局屏蔽警告。")
            elif node.func.attr == "update":
                if node.args:
                    d = self._eval_partial_dict(node.args[0], env, partial_dicts, dict_aliases)
                    if isinstance(d, dict) and isinstance(d.get("PYTHONWARNINGS"), str) and "ignore" in d["PYTHONWARNINGS"].lower():
                        self._add(node.lineno, "GLOBAL_WARNINGS_IGNORE", "严禁通过 PYTHONWARNINGS=ignore 全局屏蔽警告。")
                for kw in node.keywords:
                    if kw.arg == "PYTHONWARNINGS":
                        v = self._eval_const(kw.value, env, partial_dicts, dict_aliases)
                        if isinstance(v, str) and "ignore" in v.lower():
                            self._add(node.lineno, "GLOBAL_WARNINGS_IGNORE", "严禁通过 PYTHONWARNINGS=ignore 全局屏蔽警告。")

        # Update or invalidate mutated dict variable/path on update/clear/pop/setdefault
        if isinstance(node.func, ast.Attribute) and node.func.attr in ("update", "clear", "pop", "setdefault"):
            target_path = self._resolve_dict_path(node.func.value, env, partial_dicts, dict_aliases)
            if target_path is not None:
                root_var, path = target_path
                target_dict = self._lookup_dict_path(root_var, path, env, partial_dicts)
                if target_dict is None:
                    self._unlink_dict_peers_under(root_var, path, dict_peers)
                    env.pop(root_var, None)
                    partial_dicts.pop(root_var, None)
                elif node.func.attr == "clear":
                    if dict_aliases is not None:
                        self._materialize_aliases_under(root_var, path + (), env, partial_dicts, dict_aliases)
                    self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                    self._set_partial_dict_path(root_var, path, {}, env, partial_dicts)
                    self._sync_dict_peers(root_var, path, {}, env, partial_dicts, dict_peers)
                elif node.func.attr == "pop":
                    k_val = self._eval_const(node.args[0], env, partial_dicts, dict_aliases) if node.args else _UNSAFE
                    if k_val is not _UNSAFE and isinstance(k_val, (str, int, float, bool)):
                        if dict_aliases is not None:
                            self._materialize_aliases_under(root_var, path + (k_val,), env, partial_dicts, dict_aliases)
                        self._unlink_dict_peers_under(root_var, path + (k_val,), dict_peers)
                        merged = dict(target_dict)
                        merged.pop(k_val, None)
                        self._set_partial_dict_path(root_var, path, merged, env, partial_dicts)
                        self._sync_dict_peers(root_var, path, merged, env, partial_dicts, dict_peers)
                    else:
                        if dict_aliases is not None:
                            self._materialize_aliases_under(root_var, path, env, partial_dicts, dict_aliases)
                        self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                        self._set_partial_dict_path(root_var, path, {}, env, partial_dicts)
                        self._sync_dict_peers(root_var, path, {}, env, partial_dicts, dict_peers)
                elif node.func.attr == "update":
                    merged = dict(target_dict)
                    pending_refs: dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]] = {}
                    if len(node.args) == 1:
                        arg0 = node.args[0]
                        sub = self._eval_partial_dict(arg0, env, partial_dicts, dict_aliases)
                        if sub is not None:
                            dyn_keys = self._dynamic_dict_keys(arg0, env, partial_dicts, dict_aliases)
                            raw_refs = self._extract_embedded_dict_refs(arg0, env, partial_dicts, dict_aliases or {}, dict_peers)
                            for k_ov in set(sub.keys()) | dyn_keys:
                                if dict_aliases is not None:
                                    self._materialize_aliases_under(root_var, path + (k_ov,), env, partial_dicts, dict_aliases)
                                self._unlink_dict_peers_under(root_var, path + (k_ov,), dict_peers)
                            pending_refs.update(raw_refs)
                            merged.update(sub)
                            for k_dyn in dyn_keys:
                                merged.pop(k_dyn, None)
                        else:
                            seq_val = _unwrap_seq(self._eval_const(arg0, env, partial_dicts, dict_aliases))
                            if isinstance(seq_val, (list, tuple)) and all(
                                isinstance(item, (list, tuple))
                                and len(item) == 2
                                and isinstance(item[0], (str, int, float, bool))
                                for item in seq_val
                            ):
                                for k_item, v_item in seq_val:
                                    if dict_aliases is not None:
                                        self._materialize_aliases_under(root_var, path + (k_item,), env, partial_dicts, dict_aliases)
                                    self._unlink_dict_peers_under(root_var, path + (k_item,), dict_peers)
                                    merged[k_item] = v_item
                            else:
                                self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                                merged = {}
                    elif len(node.args) > 1:
                        self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                        merged = {}
                    for kw in node.keywords:
                        if kw.arg is None:
                            sub = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                            if sub is not None:
                                dyn_keys = self._dynamic_dict_keys(kw.value, env, partial_dicts, dict_aliases)
                                raw_refs = self._extract_embedded_dict_refs(kw.value, env, partial_dicts, dict_aliases or {}, dict_peers)
                                for k_ov in set(sub.keys()) | dyn_keys:
                                    if dict_aliases is not None:
                                        self._materialize_aliases_under(root_var, path + (k_ov,), env, partial_dicts, dict_aliases)
                                    self._unlink_dict_peers_under(root_var, path + (k_ov,), dict_peers)
                                pending_refs.update(raw_refs)
                                merged.update(sub)
                                for k_dyn in dyn_keys:
                                    merged.pop(k_dyn, None)
                            else:
                                self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                                pending_refs.clear()
                                merged = {}
                        else:
                            if dict_aliases is not None:
                                self._materialize_aliases_under(root_var, path + (kw.arg,), env, partial_dicts, dict_aliases)
                            self._unlink_dict_peers_under(root_var, path + (kw.arg,), dict_peers)
                            for p in list(pending_refs):
                                if p[:1] == (kw.arg,):
                                    pending_refs.pop(p, None)
                            v_val = self._eval_const(kw.value, env, partial_dicts, dict_aliases)
                            if v_val is not _UNSAFE:
                                merged[kw.arg] = v_val
                            else:
                                sub = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                                if sub is not None:
                                    merged[kw.arg] = sub
                                else:
                                    merged.pop(kw.arg, None)
                            kw_refs = self._extract_embedded_dict_refs(kw.value, env, partial_dicts, dict_aliases or {}, dict_peers, (kw.arg,))
                            pending_refs.update(kw_refs)
                    self._set_partial_dict_path(root_var, path, merged, env, partial_dicts)
                    self._sync_dict_peers(root_var, path, merged, env, partial_dicts, dict_peers)
                    if dict_peers is not None:
                        for sub_path, peer_target in pending_refs.items():
                            self._link_dict_peers((root_var, path + sub_path), peer_target, dict_peers)
                elif node.func.attr == "setdefault":
                    if len(node.args) in (1, 2) and not node.keywords:
                        k_val = self._eval_const(node.args[0], env, partial_dicts, dict_aliases)
                        if k_val is not _UNSAFE and isinstance(k_val, (str, int, float, bool)):
                            merged = dict(target_dict)
                            added_refs: dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]] = {}
                            if k_val not in merged:
                                if len(node.args) == 1:
                                    merged[k_val] = None
                                else:
                                    v_node = node.args[1]
                                    v_val = self._eval_const(v_node, env, partial_dicts, dict_aliases)
                                    if v_val is not _UNSAFE:
                                        merged[k_val] = v_val
                                    else:
                                        v_pdict = self._eval_partial_dict(v_node, env, partial_dicts, dict_aliases)
                                        if v_pdict is not None:
                                            merged[k_val] = v_pdict
                                    added_refs = self._extract_embedded_dict_refs(v_node, env, partial_dicts, dict_aliases or {}, dict_peers, (k_val,))
                            self._set_partial_dict_path(root_var, path, merged, env, partial_dicts)
                            self._sync_dict_peers(root_var, path, merged, env, partial_dicts, dict_peers)
                            if dict_peers is not None:
                                for sub_path, peer_target in added_refs.items():
                                    self._link_dict_peers((root_var, path + sub_path), peer_target, dict_peers)
                        else:
                            self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                            self._set_partial_dict_path(root_var, path, {}, env, partial_dicts)
                            self._sync_dict_peers(root_var, path, {}, env, partial_dicts, dict_peers)
                    else:
                        self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                        self._set_partial_dict_path(root_var, path, {}, env, partial_dicts)
                        self._sync_dict_peers(root_var, path, {}, env, partial_dicts, dict_peers)
            else:
                root_var = self._root_name(node.func.value)
                if root_var is not None:
                    self._unlink_dict_peers_under(root_var, (), dict_peers)
                    env.pop(root_var, None)
                    partial_dicts.pop(root_var, None)

        # 3) Hardcoded literal fabrication in save_structured_result(...)
        if self._is_save_structured_call(node.func):
            kw_map = {kw.arg: kw.value for kw in node.keywords if kw.arg}
            unpacked_dicts = [
                d for kw in node.keywords if kw.arg is None
                for d in [self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)]
                if isinstance(d, dict)
            ]
            lib_node = kw_map.get("library")
            lib_val = self._eval_const(lib_node, env, partial_dicts, dict_aliases) if lib_node is not None else _UNSAFE
            if lib_val is _UNSAFE:
                for d in unpacked_dicts:
                    if "library" in d:
                        lib_val = d["library"]
            if lib_val == "manual_literal":
                self._add(
                    node.lineno,
                    "HARDCODED_LITERAL_RESULT",
                    "检测到 library='manual_literal' 的手敲常量结果，标准模式严禁跳过统计计算直接硬编码系数。",
                )
            est_node = kw_map.get("estimates")
            if est_node is None and len(node.args) >= 3:
                est_node = node.args[2]
            est_val = self._eval_const(est_node, env, partial_dicts, dict_aliases) if est_node is not None else _UNSAFE
            if est_val is _UNSAFE:
                for d in unpacked_dicts:
                    if "estimates" in d:
                        est_val = d["estimates"]
            if _is_constant_numeric_seq(est_val):
                self._add(
                    node.lineno,
                    "HARDCODED_LITERAL_RESULT",
                    "检测到 save_structured_result(..., estimates=...) 传入纯字面常量而非真实估计计算结果，交付被拒绝。",
                )
            extra_node = kw_map.get("extra")
            extra_dict = self._eval_partial_dict(extra_node, env, partial_dicts, dict_aliases) if extra_node is not None else None
            if extra_dict is None:
                for d in unpacked_dicts:
                    if isinstance(d.get("extra"), dict):
                        extra_dict = d["extra"]
            if isinstance(extra_dict, dict) and _is_hardcoded_smoke_dict(extra_dict.get("smoke_check")):
                self._add(
                    node.lineno,
                    "HARDCODED_LITERAL_RESULT",
                    "检测到 save_structured_result(..., extra={'smoke_check': ...}) 传入静态字面常量冒烟结果，标准模式严禁伪造合成真值自检。",
                )

        # 4) Direct json.dump/dumps (or from json import dump, dumps) of hardcoded v2 result / smoke literals
        if self._is_json_dump_call(node.func):
            obj_node = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "obj"), None)
            if obj_node is not None:
                payload_val = self._eval_partial_dict(obj_node, env, partial_dicts, dict_aliases)
                self._check_serialized_result_dict(payload_val, node.lineno)

        # 5) Raw file .write / .write_text / .write_bytes writing literal JSON payloads
        if isinstance(node.func, ast.Attribute) and node.func.attr in ("write", "write_text", "write_bytes"):
            data_node = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg in ("data", "s", "b")), None)
            if data_node is not None:
                raw_val = self._eval_const(data_node, env, partial_dicts, dict_aliases)
                if isinstance(raw_val, bytes):
                    raw_val = raw_val.decode("utf-8", errors="ignore")
                if isinstance(raw_val, str) and ("schema_version" in raw_val or "smoke" in raw_val):
                    try:
                        parsed = json.loads(raw_val)
                    except ValueError:
                        parsed = None
                    self._check_serialized_result_dict(parsed, node.lineno)

    def _visit_expr(
        self,
        node: ast.AST,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        in_catch_warnings: bool,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None = None,
    ) -> None:
        for child in ast.walk(node):
            if isinstance(child, ast.Call):
                self._check_call(child, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)

    def _assign_name_dict_or_const(
        self,
        target_id: str,
        value_node: ast.AST,
        val: Any,
        pdict: dict[Any, Any] | None,
        env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]],
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]],
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]],
    ) -> None:
        self._update_warnings_bindings(target_id, value_node, env, partial_dicts, dict_aliases)
        resolved = self._resolve_dict_path(value_node, env, partial_dicts, dict_aliases)
        if resolved is not None:
            snap = self._lookup_dict_path(resolved[0], resolved[1], env, partial_dicts)
            if snap is not None:
                if resolved[0] == target_id:
                    if resolved[1]:
                        surviving_peers = [
                            p for p in dict_peers.get(resolved, ()) if p[0] != target_id
                        ]
                        self._materialize_aliases_under(target_id, (), env, partial_dicts, dict_aliases)
                        self._unlink_dict_peers_under(target_id, (), dict_peers)
                        dict_aliases.pop(target_id, None)
                        env.pop(target_id, None)
                        partial_dicts[target_id] = dict(snap)
                        for peer in surviving_peers:
                            self._link_dict_peers((target_id, ()), peer, dict_peers)
                    return
                self._materialize_aliases_under(target_id, (), env, partial_dicts, dict_aliases)
                self._unlink_dict_peers_under(target_id, (), dict_peers)
                dict_aliases[target_id] = resolved
                env.pop(target_id, None)
                partial_dicts.pop(target_id, None)
                return
        if (
            isinstance(value_node, ast.Call)
            and isinstance(value_node.func, ast.Attribute)
            and value_node.func.attr in ("setdefault", "get")
            and len(value_node.args) >= 1
            and not value_node.keywords
        ):
            src_path = self._resolve_dict_path(value_node.func.value, env, partial_dicts, dict_aliases)
            k_val = self._eval_const(value_node.args[0], env, partial_dicts, dict_aliases)
            if src_path is not None and k_val is not _UNSAFE and isinstance(k_val, (str, int, float, bool)):
                candidate_path = (src_path[0], src_path[1] + (k_val,))
                if self._lookup_dict_path(candidate_path[0], candidate_path[1], env, partial_dicts) is not None:
                    if candidate_path[0] != target_id:
                        self._materialize_aliases_under(target_id, (), env, partial_dicts, dict_aliases)
                        self._unlink_dict_peers_under(target_id, (), dict_peers)
                        dict_aliases[target_id] = candidate_path
                        env.pop(target_id, None)
                        partial_dicts.pop(target_id, None)
                        return
        raw_refs = self._extract_embedded_dict_refs(value_node, env, partial_dicts, dict_aliases, dict_peers)
        surviving = self._surviving_peer_refs(raw_refs, target_id, (), dict_peers)
        self._materialize_aliases_under(target_id, (), env, partial_dicts, dict_aliases)
        self._unlink_dict_peers_under(target_id, (), dict_peers)
        dict_aliases.pop(target_id, None)
        if val is not _UNSAFE:
            env[target_id] = val
        else:
            env.pop(target_id, None)
        if pdict is not None:
            partial_dicts[target_id] = pdict
        else:
            partial_dicts.pop(target_id, None)
        for sub_path, peer_target in surviving.items():
            self._link_dict_peers((target_id, sub_path), peer_target, dict_peers)

    def _visit_block(
        self,
        stmts: list[ast.stmt],
        env: dict[str, Any],
        in_catch_warnings: bool,
        partial_dicts: dict[str, dict[Any, Any]] | None = None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None = None,
        dict_peers: dict[tuple[str, tuple[Any, ...]], set[tuple[str, tuple[Any, ...]]]] | None = None,
    ) -> None:
        if partial_dicts is None:
            partial_dicts = {}
        if dict_aliases is None:
            dict_aliases = {}
        if dict_peers is None:
            dict_peers = {}
        for stmt in stmts:
            if isinstance(stmt, ast.Import):
                for alias in stmt.names:
                    bound = alias.asname or alias.name.split(".")[0]
                    if alias.name == "warnings":
                        self.warnings_aliases.add(bound)
                    elif alias.name == "sys":
                        self.sys_aliases.add(bound)
                    elif alias.name == "os":
                        self.os_aliases.add(bound)
                    elif alias.name == "json":
                        self.json_aliases.add(bound)
                    elif alias.name == "numpy":
                        self.numpy_aliases.add(bound)
                    elif alias.name == "pandas":
                        self.pandas_aliases.add(bound)
            elif isinstance(stmt, ast.ImportFrom):
                mod = stmt.module or ""
                if mod == "warnings":
                    for alias in stmt.names:
                        bound = alias.asname or alias.name
                        if alias.name == "filterwarnings":
                            self.filterwarnings_names.add(bound)
                        elif alias.name == "simplefilter":
                            self.simplefilter_names.add(bound)
                        elif alias.name == "catch_warnings":
                            self.catch_warnings_names.add(bound)
                        elif alias.name == "filters":
                            self.warnings_filters_names.add(bound)
                elif mod == "sys":
                    for alias in stmt.names:
                        bound = alias.asname or alias.name
                        if alias.name == "modules":
                            self.sys_modules_names.add(bound)
                elif mod == "os":
                    for alias in stmt.names:
                        bound = alias.asname or alias.name
                        if alias.name == "environ":
                            self.environ_names.add(bound)
                        elif alias.name == "putenv":
                            self.putenv_names.add(bound)
                elif mod == "json":
                    for alias in stmt.names:
                        bound = alias.asname or alias.name
                        if alias.name in ("dump", "dumps"):
                            self.json_dump_names.add(bound)
                elif mod == "numpy":
                    for alias in stmt.names:
                        bound = alias.asname or alias.name
                        if alias.name in ("array", "asarray"):
                            self.array_names.add(bound)
                        elif alias.name == "zeros":
                            self.zeros_names.add(bound)
                        elif alias.name == "ones":
                            self.ones_names.add(bound)
                        elif alias.name == "full":
                            self.full_names.add(bound)
                elif mod == "pandas":
                    for alias in stmt.names:
                        bound = alias.asname or alias.name
                        if alias.name == "Series":
                            self.series_names.add(bound)
                elif mod.endswith("save_result") or mod.endswith("research") or mod == "killstata_econometrics_engine":
                    for alias in stmt.names:
                        if alias.name == "save_structured_result":
                            self.structured_save_names.add(alias.asname or alias.name)
            elif isinstance(stmt, ast.Assign):
                self._visit_expr(stmt.value, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                val = self._eval_const(stmt.value, env, partial_dicts, dict_aliases)
                pdict = self._eval_partial_dict(stmt.value, env, partial_dicts, dict_aliases)
                for target in stmt.targets:
                    if isinstance(target, ast.Subscript):
                        root_node, key_nodes = self._extract_subscript_chain(target)
                        # Detect os.environ["PYTHONWARNINGS"] = "ignore" or environ["PYTHONWARNINGS"] = "ignore"
                        if (
                            len(key_nodes) == 1
                            and self._is_os_environ(root_node)
                            and self._eval_const(key_nodes[0], env, partial_dicts, dict_aliases) == "PYTHONWARNINGS"
                            and isinstance(val, str)
                            and "ignore" in val.lower()
                        ):
                            self._add(stmt.lineno, "GLOBAL_WARNINGS_IGNORE", "严禁通过 PYTHONWARNINGS='ignore' 全局屏蔽警告。")
                        elif not in_catch_warnings and self._is_warnings_filters(root_node, env, partial_dicts, dict_aliases):
                            self._add(
                                stmt.lineno,
                                "GLOBAL_WARNINGS_IGNORE",
                                "严禁通过修改 warnings.filters 全局屏蔽警告；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
                            )
                        else:
                            sub_path = self._resolve_dict_path(target, env, partial_dicts, dict_aliases)
                            if sub_path is not None and sub_path[1]:
                                root_var, key_vals = sub_path
                                parent_dict = self._lookup_dict_path(root_var, key_vals[:-1], env, partial_dicts)
                                if parent_dict is not None:
                                    raw_refs: dict[tuple[Any, ...], tuple[str, tuple[Any, ...]]] = {}
                                    val_resolved = self._resolve_dict_path(stmt.value, env, partial_dicts, dict_aliases)
                                    if val_resolved is not None and self._lookup_dict_path(val_resolved[0], val_resolved[1], env, partial_dicts) is not None:
                                        raw_refs[()] = val_resolved
                                    else:
                                        raw_refs = self._extract_embedded_dict_refs(stmt.value, env, partial_dicts, dict_aliases, dict_peers)
                                    surviving = self._surviving_peer_refs(raw_refs, root_var, key_vals, dict_peers)
                                    self._materialize_aliases_under(root_var, key_vals, env, partial_dicts, dict_aliases)
                                    self._unlink_dict_peers_under(root_var, key_vals, dict_peers)
                                    new_parent = dict(parent_dict)
                                    leaf_key = key_vals[-1]
                                    if val is not _UNSAFE:
                                        new_parent[leaf_key] = val
                                    elif pdict is not None:
                                        new_parent[leaf_key] = pdict
                                    else:
                                        new_parent.pop(leaf_key, None)
                                    self._set_partial_dict_path(root_var, key_vals[:-1], new_parent, env, partial_dicts)
                                    self._sync_dict_peers(root_var, key_vals[:-1], new_parent, env, partial_dicts, dict_peers)
                                    for sub_p, peer_target in surviving.items():
                                        self._link_dict_peers((root_var, key_vals + sub_p), peer_target, dict_peers)
                                else:
                                    self._unlink_dict_peers_under(root_var, (), dict_peers)
                                    env.pop(root_var, None)
                                    partial_dicts.pop(root_var, None)
                            elif isinstance(root_node, ast.Name):
                                self._unlink_dict_peers_under(root_node.id, (), dict_peers)
                                env.pop(root_node.id, None)
                                partial_dicts.pop(root_node.id, None)
                    elif isinstance(target, ast.Name):
                        self._assign_name_dict_or_const(
                            target.id,
                            stmt.value,
                            val,
                            pdict,
                            env,
                            partial_dicts,
                            dict_aliases,
                            dict_peers,
                        )
                    elif not in_catch_warnings and self._is_warnings_filters(target, env, partial_dicts, dict_aliases):
                        self._add(
                            stmt.lineno,
                            "GLOBAL_WARNINGS_IGNORE",
                            "严禁通过直接赋值 warnings.filters 全局屏蔽警告；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
                        )
                    elif isinstance(target, (ast.Tuple, ast.List)):
                        for elt in target.elts:
                            if isinstance(elt, ast.Name):
                                self._discard_warnings_bindings(elt.id)
                                self._materialize_aliases_under(elt.id, (), env, partial_dicts, dict_aliases)
                                self._unlink_dict_peers_under(elt.id, (), dict_peers)
                                dict_aliases.pop(elt.id, None)
                                env.pop(elt.id, None)
                                partial_dicts.pop(elt.id, None)
            elif isinstance(stmt, ast.AnnAssign):
                if stmt.value is not None:
                    self._visit_expr(stmt.value, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                    val = self._eval_const(stmt.value, env, partial_dicts, dict_aliases)
                    pdict = self._eval_partial_dict(stmt.value, env, partial_dicts, dict_aliases)
                    if isinstance(stmt.target, ast.Name):
                        self._assign_name_dict_or_const(
                            stmt.target.id,
                            stmt.value,
                            val,
                            pdict,
                            env,
                            partial_dicts,
                            dict_aliases,
                            dict_peers,
                        )
                    elif not in_catch_warnings and self._is_warnings_filters(stmt.target, env, partial_dicts, dict_aliases):
                        self._add(
                            stmt.lineno,
                            "GLOBAL_WARNINGS_IGNORE",
                            "严禁通过直接赋值 warnings.filters 全局屏蔽警告；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
                        )
            elif isinstance(stmt, ast.AugAssign):
                self._visit_expr(stmt.value, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                if not in_catch_warnings and self._is_warnings_filters(stmt.target, env, partial_dicts, dict_aliases):
                    self._add(
                        stmt.lineno,
                        "GLOBAL_WARNINGS_IGNORE",
                        "严禁通过增量修改 warnings.filters 全局屏蔽警告；请移除全局静默或改用 with warnings.catch_warnings(): 定向作用域。",
                    )
                if isinstance(stmt.target, ast.Name):
                    self._discard_warnings_bindings(stmt.target.id)
                if isinstance(stmt.op, ast.BitOr):
                    target_path = self._resolve_dict_path(stmt.target, env, partial_dicts, dict_aliases)
                    if target_path is not None:
                        root_var, path = target_path
                        target_dict = self._lookup_dict_path(root_var, path, env, partial_dicts)
                        if target_dict is not None:
                            rhs_dict = self._eval_partial_dict(stmt.value, env, partial_dicts, dict_aliases)
                            if rhs_dict is not None:
                                dyn_keys = self._dynamic_dict_keys(stmt.value, env, partial_dicts, dict_aliases)
                                raw_refs = self._extract_embedded_dict_refs(stmt.value, env, partial_dicts, dict_aliases, dict_peers)
                                overwritten_keys = set(rhs_dict.keys()) | dyn_keys
                                surviving = dict(raw_refs)
                                for k_ov in overwritten_keys:
                                    surviving = self._surviving_peer_refs(surviving, root_var, path + (k_ov,), dict_peers)
                                merged = dict(target_dict)
                                for k_ov in overwritten_keys:
                                    self._materialize_aliases_under(root_var, path + (k_ov,), env, partial_dicts, dict_aliases)
                                    self._unlink_dict_peers_under(root_var, path + (k_ov,), dict_peers)
                                merged.update(rhs_dict)
                                for k_dyn in dyn_keys:
                                    merged.pop(k_dyn, None)
                                self._set_partial_dict_path(root_var, path, merged, env, partial_dicts)
                                self._sync_dict_peers(root_var, path, merged, env, partial_dicts, dict_peers)
                                for sub_path, peer_target in surviving.items():
                                    self._link_dict_peers((root_var, path + sub_path), peer_target, dict_peers)
                            else:
                                seq_val = _unwrap_seq(self._eval_const(stmt.value, env, partial_dicts, dict_aliases))
                                if isinstance(seq_val, (list, tuple)) and all(
                                    isinstance(item, (list, tuple))
                                    and len(item) == 2
                                    and isinstance(item[0], (str, int, float, bool))
                                    for item in seq_val
                                ):
                                    merged = dict(target_dict)
                                    for k_item, v_item in seq_val:
                                        self._materialize_aliases_under(root_var, path + (k_item,), env, partial_dicts, dict_aliases)
                                        self._unlink_dict_peers_under(root_var, path + (k_item,), dict_peers)
                                        merged[k_item] = v_item
                                    self._set_partial_dict_path(root_var, path, merged, env, partial_dicts)
                                    self._sync_dict_peers(root_var, path, merged, env, partial_dicts, dict_peers)
                                else:
                                    self._unlink_dict_peers_under(root_var, path, dict_peers, include_exact=False)
                                    self._set_partial_dict_path(root_var, path, {}, env, partial_dicts)
                                    self._sync_dict_peers(root_var, path, {}, env, partial_dicts, dict_peers)
                            continue
                    elif isinstance(stmt.target, ast.Name):
                        rhs_dict = self._eval_partial_dict(stmt.value, env, partial_dicts, dict_aliases)
                        if rhs_dict is not None:
                            raw_refs = self._extract_embedded_dict_refs(stmt.value, env, partial_dicts, dict_aliases, dict_peers)
                            surviving = self._surviving_peer_refs(raw_refs, stmt.target.id, (), dict_peers)
                            self._materialize_aliases_under(stmt.target.id, (), env, partial_dicts, dict_aliases)
                            self._unlink_dict_peers_under(stmt.target.id, (), dict_peers)
                            dict_aliases.pop(stmt.target.id, None)
                            env.pop(stmt.target.id, None)
                            partial_dicts[stmt.target.id] = dict(rhs_dict)
                            for sub_path, peer_target in surviving.items():
                                self._link_dict_peers((stmt.target.id, sub_path), peer_target, dict_peers)
                            continue
                root_var = self._root_name(stmt.target)
                if root_var is not None:
                    self._materialize_aliases_under(root_var, (), env, partial_dicts, dict_aliases)
                    self._unlink_dict_peers_under(root_var, (), dict_peers)
                    dict_aliases.pop(root_var, None)
                    env.pop(root_var, None)
                    partial_dicts.pop(root_var, None)
            elif isinstance(stmt, ast.Delete):
                self._visit_expr(stmt, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self._visit_block(stmt.body, {}, in_catch_warnings, {}, {}, {})
            elif isinstance(stmt, ast.ClassDef):
                self._visit_block(stmt.body, {}, in_catch_warnings, {}, {}, {})
            elif isinstance(stmt, (ast.With, ast.AsyncWith)):
                for item in stmt.items:
                    self._visit_expr(item.context_expr, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                nested_cw = in_catch_warnings or self._is_catch_warnings_with(stmt, env, partial_dicts, dict_aliases)
                self._visit_block(stmt.body, env, nested_cw, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, ast.If):
                self._visit_expr(stmt.test, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                self._visit_block(
                    stmt.body,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                self._visit_block(
                    stmt.orelse,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, (ast.For, ast.AsyncFor)):
                self._visit_expr(stmt.iter, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                loop_env = dict(env)
                loop_pdicts = dict(partial_dicts)
                loop_aliases = dict(dict_aliases)
                loop_peers = {k: set(v) for k, v in dict_peers.items()}
                if isinstance(stmt.target, ast.Name):
                    loop_env.pop(stmt.target.id, None)
                    loop_pdicts.pop(stmt.target.id, None)
                    loop_aliases.pop(stmt.target.id, None)
                    self._unlink_dict_peers_under(stmt.target.id, (), loop_peers)
                self._visit_block(stmt.body, loop_env, in_catch_warnings, loop_pdicts, loop_aliases, loop_peers)
                self._visit_block(stmt.orelse, loop_env, in_catch_warnings, loop_pdicts, loop_aliases, loop_peers)
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, ast.While):
                self._visit_expr(stmt.test, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                self._visit_block(
                    stmt.body,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                self._visit_block(
                    stmt.orelse,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, ast.Try):
                self._visit_block(
                    stmt.body,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                for handler in stmt.handlers:
                    self._visit_block(
                        handler.body,
                        dict(env),
                        in_catch_warnings,
                        dict(partial_dicts),
                        dict(dict_aliases),
                        {k: set(v) for k, v in dict_peers.items()},
                    )
                self._visit_block(
                    stmt.orelse,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                self._visit_block(
                    stmt.finalbody,
                    dict(env),
                    in_catch_warnings,
                    dict(partial_dicts),
                    dict(dict_aliases),
                    {k: set(v) for k, v in dict_peers.items()},
                )
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            else:
                self._visit_expr(stmt, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)


def audit_scripts(files: list[Path]) -> dict[str, Any]:
    violations: list[dict[str, Any]] = []
    for path in files:
        try:
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path))
        except (OSError, UnicodeDecodeError, SyntaxError) as error:
            violations.append({
                "file": path.name,
                "line": getattr(error, "lineno", 1) or 1,
                "code": "SCRIPT_PARSE_ERROR",
                "message": f"脚本语法或编码无效：{error}",
            })
            continue
        auditor = _ScriptAuditor(path.name)
        auditor._visit_block(tree.body, {}, False)
        violations.extend(auditor.violations)
    return {"ok": len(violations) == 0, "violations": violations}


# ---------------------------------------------------------------------------
# Tabular Row Permutation & Bootstrap Helpers (Lazy Scientific Imports)
# ---------------------------------------------------------------------------


def _locate_primary_input(
    inputs_dir: Path,
    sample_flow: dict[str, Any] | None,
    entrypoint: Path,
    source_dir: Path | None = None,
) -> Path | None:
    candidates = [
        p for p in sorted(inputs_dir.iterdir())
        if p.is_file() and not p.name.startswith(".") and p.suffix.lower() in _DATA_EXTS
    ]
    if not candidates and source_dir is not None and source_dir.is_dir():
        flow_name = Path(sample_flow["name"]).name if sample_flow and isinstance(sample_flow.get("name"), str) else None
        try:
            code = entrypoint.read_text(encoding="utf-8", errors="replace")
        except OSError:
            code = ""
        src_candidates: list[Path] = []
        for root_str, dirnames, filenames in os.walk(source_dir, followlinks=False):
            rel_root = Path(root_str).relative_to(source_dir)
            if len(rel_root.parts) >= 3:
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
                    src_candidates.append(p)
        if not src_candidates:
            return None
        if len(src_candidates) == 1:
            return src_candidates[0]
        if flow_name:
            for c in src_candidates:
                if c.name == flow_name:
                    return c
        return src_candidates[0]
    if not candidates:
        return None
    if len(candidates) == 1:
        return candidates[0]
    if sample_flow and isinstance(sample_flow.get("name"), str):
        flow_name = Path(sample_flow["name"]).name
        for c in candidates:
            if c.name == flow_name:
                return c
    try:
        code = entrypoint.read_text(encoding="utf-8", errors="replace")
        mentioned = [c for c in candidates if c.name in code]
        if len(mentioned) == 1:
            return mentioned[0]
    except OSError:
        pass
    return candidates[0]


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
    meta = _read_temp_meta(target)
    chosen_sheet = "Sheet1"
    if meta is not None and isinstance(meta.get("sheet"), str) and meta["sheet"].strip():
        chosen_sheet = meta["sheet"].strip()
    elif target.suffix.lower() == ".xlsx" and target.exists() and target.stat().st_size > 0:
        try:
            import openpyxl

            wb = openpyxl.load_workbook(target, read_only=True)
            try:
                if len(wb.sheetnames) == 1:
                    chosen_sheet = wb.sheetnames[0]
            finally:
                wb.close()
        except Exception:
            chosen_sheet = "Sheet1"

    raw_hr = meta.get("headerRows") if meta is not None else None
    header_rows = max(0, int(raw_hr)) if raw_hr is not None else 1

    if header_rows == 0:
        name_row: int | None = None
    elif meta is not None and meta.get("nameRow") is not None:
        name_row = max(1, min(header_rows, int(meta["nameRow"])))
    else:
        name_row = 1

    raw_fr = meta.get("footerRows") if meta is not None else None
    footer_rows = max(0, int(raw_fr)) if raw_fr is not None else 0
    return chosen_sheet, header_rows, name_row, footer_rows


def _delimited_spec_for_resampling(path: Path) -> tuple[str, str]:
    from .tables import _python_codec

    meta = _read_temp_meta(path)
    enc: str | None = None
    if meta is not None and isinstance(meta.get("encoding"), str) and meta["encoding"].strip():
        enc = _python_codec(meta["encoding"].strip().lower())
    if not enc:
        enc = _detect_text_encoding(path)

    ext = path.suffix.lower()
    if ext == ".tsv":
        return enc, "\t"

    delim = ","
    try:
        with open(path, "r", encoding=enc, errors="replace") as fh:
            sample_lines = [fh.readline() for _ in range(20)]
        sample = "".join(line for line in sample_lines if line)
        if sample.strip():
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
            if dialect.delimiter in (",", ";", "\t", "|"):
                delim = dialect.delimiter
    except (OSError, csv.Error, UnicodeDecodeError):
        delim = ","
    return enc, delim


def _write_spreadsheetml(
    df: Any,
    dest: Path,
    sheet_name: str = "Sheet1",
    *,
    header_rows: int = 1,
    name_row: int | None = 1,
    footer_rows: int = 0,
) -> None:
    import datetime as _dt
    import numbers
    from xml.sax.saxutils import escape
    import numpy as np
    import pandas as pd

    safe_sheet = escape(str(sheet_name or "Sheet1")[:31], {'"': "&quot;", "'": "&apos;"})
    hr = max(0, int(header_rows))
    fr = max(0, int(footer_rows))
    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
        f'<Worksheet ss:Name="{safe_sheet}"><Table>',
    ]
    if hr > 0:
        col_row = name_row if (name_row is not None and 1 <= int(name_row) <= hr) else 1
        for r_num in range(1, hr + 1):
            if r_num == col_row:
                parts.append("<Row>")
                for col in df.columns:
                    parts.append(f'<Cell><Data ss:Type="String">{escape(str(col))}</Data></Cell>')
                parts.append("</Row>")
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
                if math.isfinite(fval):
                    parts.append(f'<Cell><Data ss:Type="Number">{repr(fval)}</Data></Cell>')
                else:
                    parts.append("<Cell/>")
            else:
                is_na = False
                try:
                    na_check = pd.isna(val)
                    if isinstance(na_check, (bool, np.bool_)):
                        is_na = bool(na_check)
                except (TypeError, ValueError):
                    is_na = False
                if is_na:
                    parts.append("<Cell/>")
                elif isinstance(val, (_dt.datetime, _dt.date)):
                    parts.append(f'<Cell><Data ss:Type="DateTime">{escape(val.isoformat())}</Data></Cell>')
                else:
                    parts.append(f'<Cell><Data ss:Type="String">{escape(str(val))}</Data></Cell>')
        parts.append("</Row>")
    for _ in range(fr):
        parts.append('<Row><Cell><Data ss:Type="String">footer</Data></Cell></Row>')
    parts.append("</Table></Worksheet></Workbook>")
    dest.write_text("".join(parts), encoding="utf-8")


def _sync_temp_read_meta(target: Path, *, encoding: str | None = None) -> None:
    import hashlib

    meta_path = target.parent / ".ks-meta" / f"{target.name}.read.json"
    if not meta_path.is_file():
        return
    try:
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
        meta_path.write_text(json.dumps(loaded, ensure_ascii=False), encoding="utf-8")
    except (OSError, UnicodeDecodeError, ValueError):
        pass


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
        writer_kwargs: dict[str, Any] = {"engine": "openpyxl"}
        if dest.exists() and dest.stat().st_size > 0:
            writer_kwargs["mode"] = "a"
            writer_kwargs["if_sheet_exists"] = "replace"
        else:
            writer_kwargs["mode"] = "w"
        with pd.ExcelWriter(dest, **writer_kwargs) as writer:
            df.to_excel(writer, sheet_name=chosen_sheet, index=False, header=False, startrow=header_rows)
            ws = writer.sheets[chosen_sheet]
            if header_rows > 0:
                col_row = name_row if (name_row is not None and 1 <= name_row <= header_rows) else 1
                for c_idx, col_name in enumerate(df.columns, start=1):
                    cell_val = None if col_name is None or col_name is pd.NA else str(col_name)
                    ws.cell(row=col_row, column=c_idx, value=cell_val)
            if footer_rows > 0:
                base_footer_row = header_rows + len(df) + 1
                for f_idx in range(footer_rows):
                    ws.cell(row=base_footer_row + f_idx, column=1, value="footer")
        _sync_temp_read_meta(dest)
    elif ext == ".xls":
        chosen_sheet, header_rows, name_row, footer_rows = _excel_layout_from_meta(dest)
        _write_spreadsheetml(
            df,
            dest,
            sheet_name=chosen_sheet,
            header_rows=header_rows,
            name_row=name_row,
            footer_rows=footer_rows,
        )
        _sync_temp_read_meta(dest)
    elif ext == ".dta":
        try:
            import pyreadstat
            pyreadstat.write_dta(df, str(dest))
        except Exception:
            df.to_stata(dest, write_index=False, version=118)
        _sync_temp_read_meta(dest, encoding="utf-8")
    elif ext in (".sav", ".zsav"):
        import pyreadstat
        pyreadstat.write_sav(df, str(dest), compress=(ext == ".zsav"))
        _sync_temp_read_meta(dest, encoding="utf-8")
    else:
        raise ValueError(f"Unsupported input format for resampling: {ext}")


def _detect_text_encoding(path: Path) -> str:
    raw = path.read_bytes()
    if raw.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    for enc in ("utf-8", "gbk", "gb18030", "big5"):
        try:
            raw.decode(enc, errors="strict")
            return enc
        except UnicodeDecodeError:
            continue
    try:
        from charset_normalizer import from_bytes
        best = from_bytes(raw).best()
        if best is not None and best.encoding:
            return best.encoding
    except Exception:
        pass
    return "latin-1"


def _permute_xlsx_inplace(target: Path, rng: random.Random) -> None:
    import openpyxl
    from openpyxl.cell.cell import MergedCell

    meta = _read_temp_meta(target) or {}

    wb_val = openpyxl.load_workbook(target, data_only=True)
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
            header_rows = int(raw_hr) if raw_hr is not None else 1
            footer_rows = int(raw_fr) if raw_fr is not None else 0
            start = max(0, header_rows)
            end = len(rows) - max(0, footer_rows)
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
                    if isinstance(cell, MergedCell):
                        continue
                    cell.value = val
    finally:
        wb_val.close()
    try:
        wb_out.save(target)
    finally:
        wb_out.close()


def _permute_input_inplace(target: Path, seed: int = 20261201) -> None:
    ext = target.suffix.lower()
    rng = random.Random(seed)
    if ext in (".csv", ".tsv"):
        meta = _read_temp_meta(target) or {}
        enc, delim = _delimited_spec_for_resampling(target)
        with open(target, "r", encoding=enc, newline="") as fh:
            rows = list(csv.reader(fh, delimiter=delim))
        raw_hr = meta.get("headerRows")
        raw_fr = meta.get("footerRows")
        header_rows = max(0, int(raw_hr)) if raw_hr is not None else 1
        footer_rows = max(0, int(raw_fr)) if raw_fr is not None else 0
        end = len(rows) - footer_rows
        if end - header_rows <= 1:
            return
        head = rows[:header_rows]
        body = rows[header_rows:end]
        tail = rows[end:]
        rng.shuffle(body)
        with open(target, "w", encoding=enc, newline="") as fh:
            writer = csv.writer(fh, delimiter=delim, lineterminator="\n")
            writer.writerows(head)
            writer.writerows(body)
            writer.writerows(tail)
        _sync_temp_read_meta(target)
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
    shuffled = df.iloc[indices].reset_index(drop=True)
    _write_table_like(shuffled, target)


def _is_time_series_estimator(
    doc: dict[str, Any],
    declared_library: str | None,
    declared_method_kind: str | None = None,
) -> bool:
    if declared_method_kind is not None:
        norm_kind = str(declared_method_kind).strip().lower()
        if norm_kind not in ("", "other", "time_series", "timeseries"):
            return False
    fields = [
        str(doc.get("method") or ""),
        str(doc.get("library") or ""),
        str(doc.get("model_class") or ""),
        str(doc.get("estimand") or ""),
        str(declared_library or ""),
    ]
    combined = " ".join(fields)
    return bool(_TS_TOKEN_RE.search(combined))


_SANDBOX_ENV_ALLOWLIST = (
    "PATH",
    "MPLBACKEND",
    "MPLCONFIGDIR",
    "XDG_CACHE_HOME",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
)


def _build_sandbox_env(pydeps_dir: str | None) -> dict[str, str]:
    env: dict[str, str] = {}
    for key in _SANDBOX_ENV_ALLOWLIST:
        val = os.environ.get(key)
        if val is not None:
            env[key] = val
    env.setdefault("MPLBACKEND", "Agg")
    numba_dir = Path(tempfile.gettempdir()) / f"killstata-numba-{os.getuid() if hasattr(os, 'getuid') else 'u'}"
    try:
        numba_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    env.setdefault("NUMBA_CACHE_DIR", str(numba_dir))
    env["PYTHONHASHSEED"] = "0"
    env["OMP_NUM_THREADS"] = "1"
    env["OPENBLAS_NUM_THREADS"] = "1"
    env["MKL_NUM_THREADS"] = "1"
    env["NUMEXPR_NUM_THREADS"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    pp = [_ENGINE_SRC_DIR]
    if pydeps_dir and os.path.isdir(pydeps_dir):
        pp.append(pydeps_dir)
    env["PYTHONPATH"] = os.pathsep.join(pp)
    return env


def _chmod_readonly_tree(root: Path) -> None:
    if os.name == "nt":
        return
    for p in root.rglob("*"):
        if p.is_file() and not p.is_symlink():
            os.chmod(p, 0o444)


def _chmod_writable_tree(root: Path) -> None:
    if os.name == "nt" or not root.exists():
        return
    for p in root.rglob("*"):
        try:
            if p.is_dir() and not p.is_symlink():
                os.chmod(p, stat.S_IRWXU)
            elif p.is_file() and not p.is_symlink():
                os.chmod(p, stat.S_IRUSR | stat.S_IWUSR)
        except OSError:
            pass


def _stage_workdir_overlay(
    source_dir: Path,
    temp_root: Path,
    copy_target_rel: Path | None = None,
) -> Path:
    temp_workdir = temp_root / "workdir"
    if copy_target_rel is None:
        os.symlink(source_dir, temp_workdir, target_is_directory=True)
        return temp_workdir
    temp_workdir.mkdir(parents=True, exist_ok=True)
    parts = copy_target_rel.parts
    src_cur = source_dir
    dst_cur = temp_workdir
    for idx, part in enumerate(parts):
        for entry in src_cur.iterdir():
            if entry.name == part or entry.name.startswith("."):
                continue
            dst_entry = dst_cur / entry.name
            if not dst_entry.exists() and not dst_entry.is_symlink():
                os.symlink(entry, dst_entry, target_is_directory=entry.is_dir())
        src_next = src_cur / part
        dst_next = dst_cur / part
        if idx < len(parts) - 1:
            dst_next.mkdir(parents=True, exist_ok=True)
            src_cur = src_next
            dst_cur = dst_next
        else:
            shutil.copy2(src_next, dst_next)
            try:
                os.chmod(dst_next, 0o600)
            except OSError:
                pass
    return temp_workdir


def _copy_inputs_and_code(
    *,
    inputs_dir: Path,
    entrypoint_path: Path,
    support_paths: list[Path],
    outputs_root_src: Path,
    temp_root: Path,
    source_dir: Path | None = None,
    workdir_copy_rel: Path | None = None,
) -> tuple[Path, Path, str]:
    temp_inputs = temp_root / "inputs"
    temp_outputs = temp_root / "outputs"
    shutil.copytree(inputs_dir, temp_inputs, symlinks=False)
    _chmod_writable_tree(temp_inputs)
    if source_dir is not None and source_dir.is_dir():
        _stage_workdir_overlay(source_dir, temp_root, copy_target_rel=workdir_copy_rel)
    temp_outputs.mkdir(parents=True, exist_ok=True)
    entry_rel = entrypoint_path.relative_to(outputs_root_src)
    for code_path in [entrypoint_path, *support_paths]:
        rel = code_path.relative_to(outputs_root_src)
        dest = temp_outputs / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(code_path, dest)
    return temp_inputs, temp_outputs, str(entry_rel)


def assess_l2(req: dict[str, Any]) -> dict[str, Any]:
    main_result_path = Path(req["mainResultPath"])
    sample_flow_path = Path(req["sampleFlowPath"]) if req.get("sampleFlowPath") else None
    entrypoint_path = Path(req["entrypointPath"])
    support_paths = [Path(p) for p in req.get("supportPaths") or []]
    inputs_dir = Path(req["inputsDir"])
    source_dir = Path(req["sourceDir"]) if req.get("sourceDir") else None
    outputs_root_src = Path(req["outputsDir"])
    work_dir = Path(req["workDir"])
    pydeps_dir = req.get("pydepsDir")
    declared_library = req.get("declaredLibrary")
    declared_method_kind = req.get("declaredMethodKind")
    primary_override = Path(req["primaryInputPath"]) if req.get("primaryInputPath") else None

    try:
        orig_doc = _strip_forged(_read_strict_json(main_result_path))
    except (OSError, UnicodeDecodeError, ValueError) as error:
        return {
            "sanityPassed": False,
            "issues": [f"主结果文件无效：{error}"],
            "isTimeSeries": False,
            "rowPermutationPassed": None,
            "library": declared_library or "",
            "libraryVersion": None,
            "maxAbsDiff": None,
            "reason": "invalid_main_result",
        }

    flow_doc: dict[str, Any] | None = None
    max_rows: int | None = None
    if sample_flow_path and sample_flow_path.exists():
        try:
            flow_doc = _read_strict_json(sample_flow_path)
            if type(flow_doc.get("finalRows")) is int:
                max_rows = flow_doc["finalRows"]
        except (OSError, UnicodeDecodeError, ValueError):
            flow_doc = None

    sanity_ok, issues = _sanity_from_doc(orig_doc, max_rows=max_rows)
    lib_val = orig_doc.get("library")
    lib_name = lib_val.strip() if isinstance(lib_val, str) and lib_val.strip() and lib_val.strip() != "handwritten" else (str(declared_library or "").strip())
    lib_ver = orig_doc.get("library_version")
    lib_ver_str = lib_ver.strip() if isinstance(lib_ver, str) and lib_ver.strip() else None

    is_ts = _is_time_series_estimator(orig_doc, declared_library, declared_method_kind)
    if not sanity_ok:
        return {
            "sanityPassed": False,
            "issues": issues,
            "isTimeSeries": is_ts,
            "rowPermutationPassed": None,
            "library": lib_name,
            "libraryVersion": lib_ver_str,
            "maxAbsDiff": None,
            "reason": "math_sanity_failed",
        }

    if is_ts:
        return {
            "sanityPassed": True,
            "issues": [],
            "isTimeSeries": True,
            "rowPermutationPassed": None,
            "library": lib_name,
            "libraryVersion": lib_ver_str,
            "maxAbsDiff": None,
            "reason": "time_series_order_dependent",
        }

    primary_src = primary_override if primary_override and primary_override.exists() else _locate_primary_input(inputs_dir, flow_doc, entrypoint_path, source_dir=source_dir)
    if primary_src is None:
        return {
            "sanityPassed": True,
            "issues": [],
            "isTimeSeries": False,
            "rowPermutationPassed": None,
            "library": lib_name,
            "libraryVersion": lib_ver_str,
            "maxAbsDiff": None,
            "reason": "no_primary_tabular_input",
        }

    if primary_src.stat().st_size > 64 * 1024 * 1024:
        return {
            "sanityPassed": True,
            "issues": [],
            "isTimeSeries": False,
            "rowPermutationPassed": None,
            "library": lib_name,
            "libraryVersion": lib_ver_str,
            "maxAbsDiff": None,
            "reason": "primary_input_exceeds_64mb",
        }

    primary_in_source = False
    try:
        primary_rel = primary_src.relative_to(inputs_dir)
    except ValueError:
        if source_dir is not None:
            primary_rel = primary_src.relative_to(source_dir)
            primary_in_source = True
        else:
            raise

    work_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="l2-perm-", dir=str(work_dir)))
    try:
        temp_inputs, temp_outputs, entry_rel = _copy_inputs_and_code(
            inputs_dir=inputs_dir,
            entrypoint_path=entrypoint_path,
            support_paths=support_paths,
            outputs_root_src=outputs_root_src,
            temp_root=tmp_dir,
            source_dir=source_dir,
            workdir_copy_rel=primary_rel if primary_in_source else None,
        )
        perm_target = (tmp_dir / "workdir" / primary_rel) if primary_in_source else (temp_inputs / primary_rel)
        _permute_input_inplace(perm_target, seed=20261201)
        _chmod_readonly_tree(temp_inputs)
        if primary_in_source:
            try:
                os.chmod(perm_target, 0o444)
            except OSError:
                pass

        proc = subprocess.run(
            [sys.executable, entry_rel],
            cwd=str(temp_outputs),
            env=_build_sandbox_env(pydeps_dir),
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if proc.returncode != 0:
            return {
                "sanityPassed": True,
                "issues": [f"行打乱重跑失败 (exit={proc.returncode}): {proc.stderr[-300:]}"],
                "isTimeSeries": False,
                "rowPermutationPassed": False,
                "library": lib_name,
                "libraryVersion": lib_ver_str,
                "maxAbsDiff": None,
                "reason": "permutation_replay_failed",
            }
        result_rel = main_result_path.relative_to(outputs_root_src)
        perm_result_path = temp_outputs / result_rel
        if not perm_result_path.exists():
            return {
                "sanityPassed": True,
                "issues": ["行打乱重跑未生成主结果文件"],
                "isTimeSeries": False,
                "rowPermutationPassed": False,
                "library": lib_name,
                "libraryVersion": lib_ver_str,
                "maxAbsDiff": None,
                "reason": "permutation_result_missing",
            }
        perm_doc = _strip_forged(_read_strict_json(perm_result_path))
        if perm_doc.get("nobs") != orig_doc.get("nobs"):
            return {
                "sanityPassed": True,
                "issues": [f"行打乱后样本量变化 ({orig_doc.get('nobs')} -> {perm_doc.get('nobs')})"],
                "isTimeSeries": False,
                "rowPermutationPassed": False,
                "library": lib_name,
                "libraryVersion": lib_ver_str,
                "maxAbsDiff": None,
                "reason": "nobs_changed_after_permutation",
            }
        orig_c = orig_doc["coefficients"]
        perm_c = perm_doc.get("coefficients") or {}
        orig_names = orig_c["names"]
        perm_names = perm_c.get("names") or []
        if set(orig_names) != set(perm_names) or len(orig_names) != len(perm_names):
            return {
                "sanityPassed": True,
                "issues": ["行打乱后系数名集合发生变化"],
                "isTimeSeries": False,
                "rowPermutationPassed": False,
                "library": lib_name,
                "libraryVersion": lib_ver_str,
                "maxAbsDiff": None,
                "reason": "terms_changed_after_permutation",
            }
        perm_idx = {name: i for i, name in enumerate(perm_names)}
        max_diff = 0.0
        for i, name in enumerate(orig_names):
            j = perm_idx[name]
            for vec_key in ("estimate", "std_error"):
                ov = (orig_c.get(vec_key) or [None] * len(orig_names))[i]
                pv = (perm_c.get(vec_key) or [None] * len(perm_names))[j]
                if ov is None and pv is None:
                    continue
                if ov is None or pv is None:
                    return {
                        "sanityPassed": True,
                        "issues": [f"行打乱后 {name}.{vec_key} 缺失状态不一致"],
                        "isTimeSeries": False,
                        "rowPermutationPassed": False,
                        "library": lib_name,
                        "libraryVersion": lib_ver_str,
                        "maxAbsDiff": None,
                        "reason": "value_missing_after_permutation",
                    }
                diff = abs(float(pv) - float(ov))
                max_diff = max(max_diff, diff)
                if diff > 1e-5 + 1e-4 * abs(float(ov)):
                    return {
                        "sanityPassed": True,
                        "issues": [f"行打乱后 {name}.{vec_key} 发生实质变化 ({ov} -> {pv}, diff={diff:.4g})"],
                        "isTimeSeries": False,
                        "rowPermutationPassed": False,
                        "library": lib_name,
                        "libraryVersion": lib_ver_str,
                        "maxAbsDiff": max_diff,
                        "reason": "row_order_sensitive",
                    }
        return {
            "sanityPassed": True,
            "issues": [],
            "isTimeSeries": False,
            "rowPermutationPassed": True,
            "library": lib_name,
            "libraryVersion": lib_ver_str,
            "maxAbsDiff": max_diff,
            "reason": None,
        }
    except Exception as error:
        return {
            "sanityPassed": True,
            "issues": [f"行顺序重排检查异常：{error}"],
            "isTimeSeries": False,
            "rowPermutationPassed": False,
            "library": lib_name,
            "libraryVersion": lib_ver_str,
            "maxAbsDiff": None,
            "reason": "permutation_exception",
        }
    finally:
        _chmod_writable_tree(tmp_dir)
        shutil.rmtree(tmp_dir, ignore_errors=True)


def assess_l3(req: dict[str, Any]) -> dict[str, Any]:
    main_result_path = Path(req["mainResultPath"])
    sample_flow_path = Path(req["sampleFlowPath"]) if req.get("sampleFlowPath") else None
    validation_paths = req.get("validationPaths") or []
    entrypoint_path = Path(req["entrypointPath"]) if req.get("entrypointPath") else None
    support_paths = [Path(p) for p in req.get("supportPaths") or []]

    try:
        doc = _strip_forged(_read_strict_json(main_result_path))
    except (OSError, UnicodeDecodeError, ValueError) as error:
        return {
            "passed": False,
            "converged": False,
            "sanityPassed": False,
            "smokeCheckPassed": False,
            "issues": [f"主结果文件无效：{error}"],
        }

    max_rows: int | None = None
    if sample_flow_path and sample_flow_path.exists():
        try:
            flow = _read_strict_json(sample_flow_path)
            if type(flow.get("finalRows")) is int:
                max_rows = flow["finalRows"]
        except (OSError, UnicodeDecodeError, ValueError):
            pass

    converged = doc.get("converged") is True
    sanity_ok, issues = _sanity_from_doc(doc, max_rows=max_rows)
    if not converged:
        issues.append("L3 手写估计量必须明确声明 converged=True")

    ast_failed = False
    if entrypoint_path is not None:
        audit_res = audit_scripts([entrypoint_path, *support_paths])
        if not audit_res.get("ok"):
            ast_failed = True
            for v in audit_res.get("violations") or []:
                msg = v.get("message")
                if isinstance(msg, str) and msg:
                    issues.append(msg)

    smoke_payload = None
    extra = doc.get("extra")
    if isinstance(extra, dict) and "smoke_check" in extra:
        smoke_payload = extra["smoke_check"]
    elif "smoke_check" in doc:
        smoke_payload = doc["smoke_check"]
    else:
        for item in validation_paths:
            if isinstance(item, dict) and item.get("kind") == "smoke" and isinstance(item.get("path"), str):
                try:
                    smoke_payload = _read_strict_json(Path(item["path"]))
                except (OSError, UnicodeDecodeError, ValueError) as error:
                    issues.append(f"smoke 验证文件无法读取：{error}")
                break

    smoke_ok = False
    if ast_failed:
        smoke_ok = False
    elif smoke_payload is not None:
        smoke_issues = _verify_smoke_dict(smoke_payload)
        if smoke_issues:
            issues.extend(smoke_issues)
        else:
            smoke_ok = True
    else:
        # Legacy recovery + crosscheck support
        has_recovery = any(isinstance(v, dict) and v.get("kind") == "recovery" for v in validation_paths)
        has_crosscheck = any(isinstance(v, dict) and v.get("kind") == "crosscheck" for v in validation_paths)
        if has_recovery and has_crosscheck:
            smoke_ok = True
        else:
            issues.append("L3 手写估计量缺少有效的 smoke_check 合成真值冒烟结果")

    passed = converged and sanity_ok and smoke_ok and not ast_failed and len(issues) == 0
    return {
        "passed": passed,
        "converged": converged,
        "sanityPassed": sanity_ok,
        "smokeCheckPassed": smoke_ok,
        "issues": issues,
    }


def _mc_bootstrap_worker(task: dict[str, Any]) -> tuple[bool, float | None, bool]:
    rep = int(task["rep"])
    work_dir = Path(task["workDir"])
    inputs_dir = Path(task["inputsDir"])
    outputs_root_src = Path(task["outputsDir"])
    entrypoint_path = Path(task["entrypointPath"])
    support_paths = [Path(p) for p in task["supportPaths"]]
    primary_rel = Path(task["primaryRel"])
    primary_in_source = bool(task.get("primaryInSource"))
    source_dir = Path(task["sourceDir"]) if task.get("sourceDir") else None
    result_rel = Path(task["resultRel"])
    pydeps_dir = task.get("pydepsDir")
    csv_header: list[str] | None = task.get("csvHeader")
    csv_rows: list[list[str]] | None = task.get("csvRows")
    csv_delim: str = task.get("csvDelim", ",")
    csv_enc: str = task.get("csvEnc", "utf-8")
    primary_term: str = task["primaryTerm"]

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"l3-mc-{rep}-", dir=str(work_dir)))
    try:
        temp_inputs, temp_outputs, entry_rel = _copy_inputs_and_code(
            inputs_dir=inputs_dir,
            entrypoint_path=entrypoint_path,
            support_paths=support_paths,
            outputs_root_src=outputs_root_src,
            temp_root=tmp_dir,
            source_dir=source_dir,
            workdir_copy_rel=primary_rel if primary_in_source else None,
        )
        rng = random.Random(20261201 + rep)
        boot_target = (tmp_dir / "workdir" / primary_rel) if primary_in_source else (temp_inputs / primary_rel)
        if csv_header is not None and csv_rows is not None:
            n = len(csv_rows)
            sampled = [csv_rows[rng.randrange(n)] for _ in range(n)]
            with open(boot_target, "w", encoding=csv_enc, newline="") as fh:
                writer = csv.writer(fh, delimiter=csv_delim, lineterminator="\n")
                writer.writerow(csv_header)
                writer.writerows(sampled)
            _sync_temp_read_meta(boot_target)
        else:
            from .tables import read_table
            df = read_table(boot_target, cache=False, verbose=False)
            n = len(df)
            if n <= 0:
                return False, None, False
            idx = [rng.randrange(n) for _ in range(n)]
            _write_table_like(df.iloc[idx].reset_index(drop=True), boot_target)
        _chmod_readonly_tree(temp_inputs)
        if primary_in_source:
            try:
                os.chmod(boot_target, 0o444)
            except OSError:
                pass

        proc = subprocess.run(
            [sys.executable, entry_rel],
            cwd=str(temp_outputs),
            env=_build_sandbox_env(pydeps_dir),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if proc.returncode != 0:
            return False, None, False
        out_path = temp_outputs / result_rel
        if not out_path.exists():
            return False, None, False
        doc = _read_strict_json(out_path)
        conv = doc.get("converged", True) is True
        coefs = doc.get("coefficients") or {}
        names = coefs.get("names") or []
        ests = coefs.get("estimate") or []
        if primary_term not in names:
            return False, None, conv
        est_val = ests[names.index(primary_term)]
        if isinstance(est_val, bool) or not isinstance(est_val, (int, float)) or not math.isfinite(float(est_val)):
            return False, None, conv
        return True, float(est_val), conv
    except Exception:
        return False, None, False
    finally:
        _chmod_writable_tree(tmp_dir)
        shutil.rmtree(tmp_dir, ignore_errors=True)


def run_l3_mc(req: dict[str, Any]) -> dict[str, Any]:
    reps = req.get("reps", 50)
    if isinstance(reps, bool) or type(reps) is not int or not (50 <= reps <= 500):
        raise ValueError("reps 必须是 50 到 500 之间的整数")

    main_result_path = Path(req["mainResultPath"])
    sample_flow_path = Path(req["sampleFlowPath"]) if req.get("sampleFlowPath") else None
    entrypoint_path = Path(req["entrypointPath"])
    support_paths = [str(Path(p)) for p in req.get("supportPaths") or []]
    inputs_dir = Path(req["inputsDir"])
    source_dir = Path(req["sourceDir"]) if req.get("sourceDir") else None
    outputs_root_src = Path(req["outputsDir"])
    work_dir = Path(req["workDir"])
    pydeps_dir = req.get("pydepsDir")
    primary_override = Path(req["primaryInputPath"]) if req.get("primaryInputPath") else None

    orig_doc = _strip_forged(_read_strict_json(main_result_path))
    orig_coefs = orig_doc["coefficients"]
    primary_term = str(orig_coefs["names"][0])
    est_orig = float(orig_coefs["estimate"][0])
    se_list = orig_coefs.get("std_error") or [None]
    se_orig = float(se_list[0]) if se_list[0] is not None else None

    flow_doc = _read_strict_json(sample_flow_path) if sample_flow_path and sample_flow_path.exists() else None
    primary_src = primary_override if primary_override and primary_override.exists() else _locate_primary_input(inputs_dir, flow_doc, entrypoint_path, source_dir=source_dir)
    if primary_src is None:
        raise ValueError("找不到可用于蒙特卡洛自举重采样的主输入数据文件")

    primary_in_source = False
    try:
        primary_rel = str(primary_src.relative_to(inputs_dir))
    except ValueError:
        if source_dir is not None:
            primary_rel = str(primary_src.relative_to(source_dir))
            primary_in_source = True
        else:
            raise
    result_rel = str(main_result_path.relative_to(outputs_root_src))
    csv_header: list[str] | None = None
    csv_rows: list[list[str]] | None = None
    csv_delim = ","
    csv_enc = "utf-8"
    if primary_src.suffix.lower() in (".csv", ".tsv"):
        csv_enc, csv_delim = _delimited_spec_for_resampling(primary_src)
        with open(primary_src, "r", encoding=csv_enc, newline="") as fh:
            all_rows = list(csv.reader(fh, delimiter=csv_delim))
        if len(all_rows) < 3:
            raise ValueError("主输入样本行数过少，无法执行蒙特卡洛自举")
        csv_header = all_rows[0]
        csv_rows = all_rows[1:]

    work_dir.mkdir(parents=True, exist_ok=True)
    job_dir = Path(tempfile.mkdtemp(prefix="l3-mc-job-", dir=str(work_dir)))
    try:
        tasks = [
            {
                "rep": r,
                "workDir": str(job_dir),
                "inputsDir": str(inputs_dir),
                "sourceDir": str(source_dir) if source_dir is not None else None,
                "outputsDir": str(outputs_root_src),
                "entrypointPath": str(entrypoint_path),
                "supportPaths": support_paths,
                "primaryRel": primary_rel,
                "primaryInSource": primary_in_source,
                "resultRel": result_rel,
                "pydepsDir": pydeps_dir,
                "csvHeader": csv_header,
                "csvRows": csv_rows,
                "csvDelim": csv_delim,
                "csvEnc": csv_enc,
                "primaryTerm": primary_term,
            }
            for r in range(reps)
        ]
        workers = min(4, os.cpu_count() or 2)
        with ProcessPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(_mc_bootstrap_worker, tasks))
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)

    ests = [val for ok, val, conv in results if ok and val is not None and conv]
    converged_count = sum(1 for ok, _, conv in results if ok and conv)
    converged_rate = converged_count / reps
    if len(ests) < max(1, int(0.95 * reps)):
        return {
            "mcStatus": "failed",
            "mcReps": reps,
            "mcSummary": f"Bootstrap MC ({reps} reps) 收敛率不足 ({converged_count}/{reps})",
            "meanEstimate": None,
            "sd": None,
            "bias": None,
            "convergedRate": converged_rate,
        }

    mean_est = math.fsum(ests) / len(ests)
    sd = math.sqrt(math.fsum((x - mean_est) ** 2 for x in ests) / (len(ests) - 1))
    bias = mean_est - est_orig
    se_bound = (3.0 * se_orig) if se_orig is not None else 0.0
    tol = max(se_bound, 0.15 * abs(est_orig), 0.05)
    passed = math.isfinite(mean_est) and math.isfinite(sd) and converged_rate >= 0.95 and abs(bias) <= tol
    summary = (
        f"Bootstrap MC ({reps} reps): term={primary_term}, mean={mean_est:.4f}, "
        f"sd={sd:.4f}, bias={bias:+.4f}, converged={converged_count}/{reps}"
    )
    return {
        "mcStatus": "passed" if passed else "failed",
        "mcReps": reps,
        "mcSummary": summary,
        "meanEstimate": mean_est,
        "sd": sd,
        "bias": bias,
        "convergedRate": converged_rate,
    }


def _attr_chain(node: ast.AST) -> list[str] | None:
    parts: list[str] = []
    cur: ast.AST = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return parts
    return None


def _func_param_names(func_node: ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda) -> set[str]:
    args = func_node.args
    names = {a.arg for a in (*args.posonlyargs, *args.args, *args.kwonlyargs)}
    if args.vararg is not None:
        names.add(args.vararg.arg)
    if args.kwarg is not None:
        names.add(args.kwarg.arg)
    return names


def _is_shadowed_by_param(node: ast.Name, parent_of: dict[int, ast.AST]) -> bool:
    cur: ast.AST | None = parent_of.get(id(node))
    while cur is not None:
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            if node.id in _func_param_names(cur):
                return True
        cur = parent_of.get(id(cur))
    return False


def _root_name_node(expr: ast.AST) -> ast.Name | None:
    cur: ast.AST = expr
    while isinstance(cur, ast.Attribute):
        cur = cur.value
    return cur if isinstance(cur, ast.Name) else None


def scan_statspai_calls(files: list[Path]) -> dict[str, Any]:
    """纯 stdlib AST 扫描脚本中的 StatsPAI 调用与动态规避模式（fail-closed）。"""
    calls: list[dict[str, Any]] = []
    dynamic: list[dict[str, Any]] = []

    for path in files:
        try:
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path))
        except (OSError, UnicodeDecodeError, SyntaxError) as error:
            dynamic.append({
                "line": getattr(error, "lineno", 1) or 1,
                "reason": f"脚本无法解析（{type(error).__name__}）",
            })
            continue

        parent_of: dict[int, ast.AST] = {}
        for parent in ast.walk(tree):
            for child in ast.iter_child_nodes(parent):
                parent_of[id(child)] = parent

        mod_aliases: dict[str, str] = {}  # local name -> submodule path ("" for root)
        fn_aliases: dict[str, str] = {}   # local name -> imported function/submodule name
        importlib_aliases: set[str] = set()
        import_module_aliases: set[str] = set()
        builtins_aliases: set[str] = {"builtins"}
        dunder_imp_aliases: set[str] = {"__import__"}
        exec_aliases: set[str] = {"exec", "eval", "compile"}
        sys_aliases: set[str] = set()
        sys_modules_aliases: set[str] = set()

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    name = alias.name
                    local = alias.asname or name.split(".")[0]
                    if name == "statspai" or name.startswith("statspai."):
                        sub = name[len("statspai."):] if name.startswith("statspai.") else ""
                        mod_aliases[local] = sub
                    elif name == "importlib":
                        importlib_aliases.add(local)
                    elif name == "builtins":
                        builtins_aliases.add(local)
                    elif name == "sys":
                        sys_aliases.add(local)
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod == "statspai" or mod.startswith("statspai."):
                    for alias in node.names:
                        if alias.name == "*":
                            dynamic.append({"line": node.lineno, "reason": "from statspai import * 动态导入"})
                            continue
                        local = alias.asname or alias.name
                        fn_aliases[local] = alias.name
                elif mod == "importlib":
                    for alias in node.names:
                        if alias.name == "import_module":
                            import_module_aliases.add(alias.asname or alias.name)
                elif mod == "builtins":
                    for alias in node.names:
                        local = alias.asname or alias.name
                        if alias.name == "__import__":
                            dunder_imp_aliases.add(local)
                        elif alias.name in ("exec", "eval", "compile"):
                            exec_aliases.add(local)
                elif mod == "sys":
                    for alias in node.names:
                        if alias.name == "modules":
                            sys_modules_aliases.add(alias.asname or alias.name)

        sp_names = set(mod_aliases) | set(fn_aliases)
        meta_names = builtins_aliases | importlib_aliases | import_module_aliases | dunder_imp_aliases
        direct_call_name_ids: set[int] = set()
        direct_meta_name_ids: set[int] = set()

        def _is_sys_modules_expr(expr: ast.AST) -> bool:
            if isinstance(expr, ast.Name) and expr.id in sys_modules_aliases and not _is_shadowed_by_param(expr, parent_of):
                return True
            ch = _attr_chain(expr)
            if ch and len(ch) == 2 and ch[0] in sys_aliases and ch[1] == "modules":
                root = _root_name_node(expr)
                return root is not None and not _is_shadowed_by_param(root, parent_of)
            return False

        for node in ast.walk(tree):
            if isinstance(node, ast.Name) and node.id == "__builtins__" and isinstance(node.ctx, ast.Load):
                if not _is_shadowed_by_param(node, parent_of):
                    dynamic.append({"line": node.lineno, "reason": "访问 __builtins__ 动态入口"})
            elif isinstance(node, ast.Subscript):
                if _is_sys_modules_expr(node.value):
                    dynamic.append({"line": node.lineno, "reason": "通过 sys.modules[...] 动态访问模块"})
            elif isinstance(node, ast.Attribute) and node.attr == "__dict__":
                root = _root_name_node(node.value)
                if root is not None and not _is_shadowed_by_param(root, parent_of):
                    if root.id in builtins_aliases or root.id in importlib_aliases:
                        dynamic.append({"line": node.lineno, "reason": f"通过 {root.id}.__dict__ 动态访问成员"})
            elif isinstance(node, ast.Call):
                chain = _attr_chain(node.func)
                root_func = _root_name_node(node.func)
                if root_func is not None and _is_shadowed_by_param(root_func, parent_of):
                    continue

                # 0. sys.modules.get(...) / modules.get(...)
                if isinstance(node.func, ast.Attribute) and node.func.attr == "get" and _is_sys_modules_expr(node.func.value):
                    dynamic.append({"line": node.lineno, "reason": "通过 sys.modules.get(...) 动态访问模块"})
                    continue

                # 1. exec / eval / compile（含 builtins.exec 与 from builtins import ...）一律记 dynamic
                if (
                    (isinstance(node.func, ast.Name) and node.func.id in exec_aliases)
                    or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] in ("exec", "eval", "compile"))
                ):
                    if root_func is not None:
                        direct_meta_name_ids.add(id(root_func))
                    dynamic.append({"line": node.lineno, "reason": f"{'.'.join(chain) if chain else 'exec/eval'} 动态执行"})
                    continue

                # 2. __import__ / builtins.__import__ / importlib.import_module
                is_dunder_imp = (
                    (isinstance(node.func, ast.Name) and node.func.id in dunder_imp_aliases)
                    or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] == "__import__")
                )
                is_importlib_imp = (
                    (isinstance(node.func, ast.Name) and node.func.id in import_module_aliases)
                    or (chain and len(chain) == 2 and chain[0] in importlib_aliases and chain[1] == "import_module")
                )
                if is_dunder_imp or is_importlib_imp:
                    if root_func is not None:
                        direct_meta_name_ids.add(id(root_func))
                    imp_kind = "import_module" if is_importlib_imp else "__import__"
                    arg0 = node.args[0] if node.args else None
                    if not isinstance(arg0, ast.Constant) or not isinstance(arg0.value, str):
                        dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 非常量动态导入"})
                    elif arg0.value.startswith("statspai") or arg0.value in ("importlib", "builtins"):
                        dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 动态导入 {arg0.value}"})
                    continue

                # 3. getattr(sp / builtins / importlib, ...)
                if isinstance(node.func, ast.Name) and node.func.id == "getattr" and node.args:
                    arg_chain = _attr_chain(node.args[0])
                    arg_root = _root_name_node(node.args[0])
                    if arg_chain and arg_root is not None and not _is_shadowed_by_param(arg_root, parent_of):
                        if arg_chain[0] in sp_names:
                            attr_arg = node.args[1] if len(node.args) >= 2 else None
                            if (
                                len(arg_chain) == 1
                                and not node.keywords
                                and isinstance(attr_arg, ast.Constant)
                                and isinstance(attr_arg.value, str)
                                and attr_arg.value in ("__version__", "__name__", "__package__", "__file__")
                            ):
                                direct_call_name_ids.add(id(arg_root))
                                continue
                            dynamic.append({"line": node.lineno, "reason": "getattr 访问 statspai 成员"})
                            continue
                        if arg_chain[0] in builtins_aliases or arg_chain[0] in importlib_aliases:
                            direct_meta_name_ids.add(id(arg_root))
                            dynamic.append({"line": node.lineno, "reason": f"getattr 访问 {arg_chain[0]} 成员"})
                            continue

                # 3.5 只读探测放行：hasattr(sp, "...") / isinstance(x, sp.Cls) / issubclass(x, sp.Cls)
                if isinstance(node.func, ast.Name) and node.func.id == "hasattr" and len(node.args) >= 1:
                    arg_chain = _attr_chain(node.args[0])
                    arg_root = _root_name_node(node.args[0])
                    if (
                        arg_chain
                        and "__dict__" not in arg_chain
                        and arg_root is not None
                        and arg_root.id in sp_names
                        and not _is_shadowed_by_param(arg_root, parent_of)
                    ):
                        direct_call_name_ids.add(id(arg_root))
                        continue
                if isinstance(node.func, ast.Name) and node.func.id in ("isinstance", "issubclass") and len(node.args) >= 2:
                    type_arg = node.args[1]
                    type_items = list(type_arg.elts) if isinstance(type_arg, ast.Tuple) else [type_arg]
                    for item in type_items:
                        ic = _attr_chain(item)
                        ir = _root_name_node(item)
                        if (
                            ic
                            and len(ic) >= 2
                            and "__dict__" not in ic
                            and ir is not None
                            and ir.id in sp_names
                            and not _is_shadowed_by_param(ir, parent_of)
                        ):
                            direct_call_name_ids.add(id(ir))
                    continue

                # 4. 直接调用：sp.xxx(...) / sp.sub.xxx(...) / did.xxx(...) / fn_alias(...)
                if chain and len(chain) >= 2 and chain[0] in sp_names:
                    if "__dict__" in chain:
                        dynamic.append({"line": node.lineno, "reason": "通过 __dict__ 访问 statspai 成员"})
                        continue
                    calls.append({"name": chain[-1], "line": node.lineno})
                    if root_func is not None:
                        direct_call_name_ids.add(id(root_func))
                elif isinstance(node.func, ast.Name) and node.func.id in fn_aliases:
                    calls.append({"name": fn_aliases[node.func.id], "line": node.lineno})
                    direct_call_name_ids.add(id(node.func))

        # 5. 统一逃逸检查：凡引用 sp_names / meta_names 但不是直接调用目标均记 dynamic
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)):
                continue
            if _is_shadowed_by_param(node, parent_of):
                continue
            if node.id in sp_names:
                if id(node) in direct_call_name_ids:
                    continue
                p = parent_of.get(id(node))
                if isinstance(p, ast.Attribute) and p.attr in ("__version__", "__name__", "__package__", "__file__"):
                    continue
                dynamic.append({"line": node.lineno, "reason": f"statspai 符号 {node.id} 存在非直接调用引用"})
            elif node.id in meta_names:
                if id(node) in direct_meta_name_ids:
                    continue
                dynamic.append({"line": node.lineno, "reason": f"元导入符号 {node.id} 存在非直接调用引用"})

    return {"calls": calls, "dynamic": dynamic}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="credibility_checks")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_audit = sub.add_parser("audit-script")
    p_audit.add_argument("--entrypoint", required=True)
    p_audit.add_argument("--support", action="append", default=[])

    p_sp = sub.add_parser("statspai-calls")
    p_sp.add_argument("--entrypoint", required=True)
    p_sp.add_argument("--support", action="append", default=[])

    p_l2 = sub.add_parser("assess-l2")
    p_l2.add_argument("--request", required=True)

    p_l3 = sub.add_parser("assess-l3")
    p_l3.add_argument("--request", required=True)

    p_mc = sub.add_parser("run-l3-mc")
    p_mc.add_argument("--request", required=True)

    args = parser.parse_args(argv)
    try:
        if args.cmd == "audit-script":
            files = [Path(args.entrypoint), *[Path(s) for s in args.support]]
            out = audit_scripts(files)
        elif args.cmd == "statspai-calls":
            files = [Path(args.entrypoint), *[Path(s) for s in args.support]]
            out = scan_statspai_calls(files)
        elif args.cmd == "assess-l2":
            out = assess_l2(_read_strict_json(Path(args.request)))
        elif args.cmd == "assess-l3":
            out = assess_l3(_read_strict_json(Path(args.request)))
        elif args.cmd == "run-l3-mc":
            out = run_l3_mc(_read_strict_json(Path(args.request)))
        else:
            raise ValueError(f"Unknown command: {args.cmd}")
        print(json.dumps(out, ensure_ascii=False, allow_nan=False))
        return 0
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
