"""标准模式（free）物理硬红线 AST 审计与 L2/L3 可信度自动化核验 CLI。

顶层仅导入 Python 标准库，确保调用 audit-script / assess-l3 时零科学计算库冷启动开销。
"""
from __future__ import annotations

import argparse
import ast
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from typing import Any

from .credibility_l3 import (
    _mc_bootstrap_worker as _mc_bootstrap_worker,
    assess_l3 as assess_l3,
    run_l3_mc as run_l3_mc,
)
from .credibility_permute import (
    MAX_L2_DUCKDB_BYTES as MAX_L2_DUCKDB_BYTES,
    MAX_L2_INMEMORY_BYTES as MAX_L2_INMEMORY_BYTES,
    _DATA_EXTS as _DATA_EXTS,
    _DUCKDB_SHUFFLE_EXTS as _DUCKDB_SHUFFLE_EXTS,
    _KS_COPY_IGNORE as _KS_COPY_IGNORE,
    _L2_DUCKDB_STREAM_THRESHOLD_BYTES as _L2_DUCKDB_STREAM_THRESHOLD_BYTES,
    _copy_inputs_and_code as _copy_inputs_and_code,
    _delimited_spec_for_resampling as _delimited_spec_for_resampling,
    _detect_text_encoding as _detect_text_encoding,
    _duckdb_sql_str as _duckdb_sql_str,
    _excel_layout_from_meta as _excel_layout_from_meta,
    _locate_all_tabular_inputs as _locate_all_tabular_inputs,
    _locate_primary_input as _locate_primary_input,
    _permute_duckdb_csv_inplace as _permute_duckdb_csv_inplace,
    _permute_duckdb_dta_inplace as _permute_duckdb_dta_inplace,
    _permute_duckdb_parquet_inplace as _permute_duckdb_parquet_inplace,
    _permute_input_inplace as _permute_input_inplace,
    _permute_xlsx_inplace as _permute_xlsx_inplace,
    _read_temp_meta as _read_temp_meta,
    _stage_workdir_overlay as _stage_workdir_overlay,
    _sync_temp_read_meta as _sync_temp_read_meta,
    _write_spreadsheetml as _write_spreadsheetml,
    _write_table_like as _write_table_like,
)
from .credibility_regex import (
    _DEC_CHARS as _DEC_CHARS,
    _HEX_CHARS as _HEX_CHARS,
    _INLINE_FLAG_RE as _INLINE_FLAG_RE,
    _NAMED_GROUP_RE as _NAMED_GROUP_RE,
    _OCT_CHARS as _OCT_CHARS,
    _QUANT_RE as _QUANT_RE,
    _SCOPED_FLAG_RE as _SCOPED_FLAG_RE,
    _consume_regex_escape as _consume_regex_escape,
    _consume_regex_quantifier as _consume_regex_quantifier,
    _is_narrow_regex_filter as _is_narrow_regex_filter,
    _min_regex_literals as _min_regex_literals,
    _skip_regex_char_class as _skip_regex_char_class,
    _skip_regex_group as _skip_regex_group,
    _skip_regex_transparent as _skip_regex_transparent,
)
from .credibility_statspai_scan import (
    _attr_chain as _attr_chain,
    _func_param_names as _func_param_names,
    _is_shadowed_by_param as _is_shadowed_by_param,
    _root_name_node as _root_name_node,
    _scan_statspai_tree as _scan_statspai_tree,
    _scan_stochastic_script_calls as _scan_stochastic_script_calls,
    scan_statspai_calls as scan_statspai_calls,
)
from .result_schema import is_deterministic_method
from .sdk_types import check_result_sanity

_FORGED_KEYS = frozenset({
    "credibilityTier", "credibilityLabel", "credibilityDetails",
    "verification", "verificationSummary", "oracleId", "provenance_verified",
})

_SPOOFED_LIB_PREFIXES = (
    "statspai", "pyfixest", "statsmodels", "linearmodels", "rdrobust",
    "arch", "lifelines", "doubleml", "spreg", "killstata_econometrics_engine",
)
_TS_TOKEN_RE = re.compile(
    r"(?:^|[._\-\s/])(arch|garch|egarch|tgarch|figarch|arima|sarima|sarimax|var|svar|vecm|adf|kpss|local_projection|irf|autoreg|state_space|kalman|time_series|timeseries)(?:$|[._\-\s/])",
    re.IGNORECASE,
)
_POINT_STOCHASTIC_RE = re.compile(
    r"(?:^|[._\-\s/(])(doubleml|double\s*ml|dml(?:_[a-z]+)?|causal_forest|causal\s*forest|causalforest|grf|ri_test|randomization_inference|mcmc|monte_carlo|random_forest|forest_dr|ortho_forest|bayes_dml|bayesian_causal_forest|econml|doublemlplr|doublemlirm|doublemlpliv|doublemliivm)(?:$|[._\-\s/)])",
    re.IGNORECASE,
)
_SE_STOCHASTIC_RE = re.compile(
    r"(?:^|[._\-\s/(])(bootstrap|multiplier_bootstrap|wild_cluster_bootstrap|wild_cluster_boot|wildboottest|bstrap|synthetic_did|synthdid|sdid|gsynth|placebo|mediate|iv_mediate)(?:$|[._\-\s/)])",
    re.IGNORECASE,
)


def _is_forged_module_val(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    low = val.strip().lower()
    return any(low == p or low.startswith(p + ".") for p in _SPOOFED_LIB_PREFIXES)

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
    inf_mode = doc.get("inference_mode")
    is_det = inf_mode == "deterministic" and is_deterministic_method(doc.get("model_class"), doc.get("method"))
    if inf_mode is not None and inf_mode not in ("inferential", "deterministic"):
        issues.append(f"inference_mode 无效: {inf_mode}")
    elif inf_mode == "deterministic" and not is_det:
        issues.append("inference_mode='deterministic' 仅允许用于指数/权重/熵权/主成分/DEA/SBM/分解等确定性非抽样方法")
    if doc.get("structured") is True and not is_det and isinstance(se, list) and isinstance(lo, list) and isinstance(hi, list):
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


class _ConstArray:
    """Static constant 1D sequence produced by np.array / np.zeros / np.ones / np.full."""

    __slots__ = ("values",)

    def __init__(self, values: list[Any]) -> None:
        self.values = values


class _ConstDataFrame:
    """Static DataFrame constructed from literal column values."""

    __slots__ = ("cols",)

    def __init__(self, cols: dict[Any, Any]) -> None:
        self.cols = cols


_SAVE_RESULT_DF_EST_KEYS = frozenset({
    "beta_hat", "beta", "estimate", "est", "coef", "coefficient", "att", "ate", "observed",
    "t_stat", "lb", "ub", "ci_low", "ci_high", "ci_lower", "ci_upper", "conf_low", "conf_high",
})
_SAVE_RESULT_DICT_EST_KEYS = ("beta_hat", "beta", "estimate", "att", "ate", "observed", "t_stat")


def _is_const_num(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool)


def _has_const_result_payload(val: Any) -> bool:
    if isinstance(val, _ConstDataFrame):
        return any(
            isinstance(k, str) and k.strip().lower() in _SAVE_RESULT_DF_EST_KEYS
            and (_is_const_num(v) or _is_constant_numeric_seq(v))
            for k, v in val.cols.items()
        )
    if isinstance(val, dict):
        if any(_is_const_num(val.get(k)) for k in _SAVE_RESULT_DICT_EST_KEYS):
            return True
        if val.get("schema_version") == 2:
            coefs = val.get("coefficients")
            if isinstance(coefs, dict) and _is_constant_numeric_seq(coefs.get("estimate")):
                return True
        extra = val.get("extra")
        if _is_hardcoded_smoke_dict(val.get("smoke_check")) or (isinstance(extra, dict) and _is_hardcoded_smoke_dict(extra.get("smoke_check"))):
            return True
    return False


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
        self.save_result_names: set[str] = set()
        self.json_aliases: set[str] = set()
        self.json_dump_names: set[str] = set()
        self.numpy_aliases: set[str] = set()
        self.pandas_aliases: set[str] = set()
        self.array_names: set[str] = set()
        self.zeros_names: set[str] = set()
        self.ones_names: set[str] = set()
        self.full_names: set[str] = set()
        self.series_names: set[str] = set()
        self.dataframe_names: set[str] = set()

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
            df_kind = self._dataframe_ctor_kind(node.func)
            if df_kind is not None:
                return self._eval_const_dataframe(node, df_kind, env, partial_dicts, dict_aliases)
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

    def _is_save_result_call(self, func: ast.AST) -> bool:
        if isinstance(func, ast.Name):
            return func.id in self.save_result_names or func.id == "save_result"
        if isinstance(func, ast.Attribute):
            return func.attr == "save_result"
        return False

    def _is_dataframe_call(self, func: ast.AST) -> bool:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            return func.value.id in self.pandas_aliases and func.attr == "DataFrame"
        return isinstance(func, ast.Name) and func.id in self.dataframe_names

    def _dataframe_ctor_kind(self, func: ast.AST) -> str | None:
        if self._is_dataframe_call(func):
            return "init"
        if isinstance(func, ast.Attribute) and func.attr in ("from_dict", "from_records") and self._is_dataframe_call(func.value):
            return func.attr
        return None

    def _eval_const_dataframe(
        self, node: ast.Call, kind: str, env: dict[str, Any],
        partial_dicts: dict[str, dict[Any, Any]] | None,
        dict_aliases: dict[str, tuple[str, tuple[Any, ...]]] | None,
    ) -> Any:
        kw_map = {kw.arg: kw.value for kw in node.keywords if kw.arg}
        data_node = node.args[0] if node.args else kw_map.get("data")
        if data_node is None:
            return _ConstDataFrame({}) if kind == "init" else _UNSAFE
        cols_node = kw_map.get("columns") or (
            node.args[2] if kind == "init" and len(node.args) >= 3 else
            (node.args[3] if kind in ("from_records", "from_dict") and len(node.args) >= 4 else None)
        )
        cols_val = _unwrap_seq(self._eval_const(cols_node, env, partial_dicts, dict_aliases)) if cols_node is not None else None
        col_names = list(cols_val) if isinstance(cols_val, (list, tuple)) else None

        def _rows_to_cols(rows_seq: list[list[Any]], names: list[Any]) -> dict[Any, list[Any]]:
            out: dict[Any, list[Any]] = {}
            for ci, cname in enumerate(names):
                if isinstance(cname, str):
                    vals = [r[ci] if ci < len(r) else _UNSAFE for r in rows_seq]
                    if vals and all(v is not _UNSAFE for v in vals):
                        out[cname] = vals
            return out

        if kind == "from_dict":
            orient_node = kw_map.get("orient") or (node.args[1] if len(node.args) >= 2 else None)
            orient = self._eval_const(orient_node, env, partial_dicts, dict_aliases) if orient_node is not None else "columns"
            pdict = self._eval_partial_dict(data_node, env, partial_dicts, dict_aliases)
            if not isinstance(pdict, dict):
                return _UNSAFE
            if orient == "index":
                vals_list = list(pdict.values())
                if vals_list and all(isinstance(v, dict) for v in vals_list):
                    merged: dict[Any, list[Any]] = {}
                    for rd in vals_list:
                        for rk, rv in rd.items():
                            merged.setdefault(rk, []).append(rv)
                    return _ConstDataFrame(merged) if merged else _UNSAFE
                if col_names and vals_list and all(isinstance(_unwrap_seq(v), (list, tuple)) for v in vals_list):
                    cols_out = _rows_to_cols([list(_unwrap_seq(v)) for v in vals_list], col_names)
                    return _ConstDataFrame(cols_out) if cols_out else _UNSAFE
                return _UNSAFE
            if orient == "tight":
                t_data, t_cols = _unwrap_seq(pdict.get("data")), _unwrap_seq(pdict.get("columns"))
                if isinstance(t_data, (list, tuple)) and isinstance(t_cols, (list, tuple)) and all(isinstance(_unwrap_seq(r), (list, tuple)) for r in t_data):
                    cols_out = _rows_to_cols([list(_unwrap_seq(r)) for r in t_data], list(t_cols))
                    return _ConstDataFrame(cols_out) if cols_out else _UNSAFE
                return _UNSAFE
            return _ConstDataFrame(dict(pdict))

        pdict = self._eval_partial_dict(data_node, env, partial_dicts, dict_aliases)
        if isinstance(pdict, dict):
            return _ConstDataFrame(dict(pdict))
        if isinstance(data_node, (ast.List, ast.Tuple)) and data_node.elts:
            merged_cols: dict[Any, list[Any]] = {}
            for elt in data_node.elts:
                ed = self._eval_partial_dict(elt, env, partial_dicts, dict_aliases)
                if isinstance(ed, dict):
                    for ek, ev in ed.items():
                        merged_cols.setdefault(ek, []).append(ev)
            if merged_cols:
                return _ConstDataFrame(merged_cols)
            if col_names:
                parsed_rows: list[list[Any]] = []
                for elt in data_node.elts:
                    if isinstance(elt, (ast.List, ast.Tuple)):
                        parsed_rows.append([self._eval_const(c, env, partial_dicts, dict_aliases) for c in elt.elts])
                    else:
                        ev_r = _unwrap_seq(self._eval_const(elt, env, partial_dicts, dict_aliases))
                        if not isinstance(ev_r, (list, tuple)):
                            parsed_rows = []
                            break
                        parsed_rows.append(list(ev_r))
                if parsed_rows:
                    cols_out = _rows_to_cols(parsed_rows, col_names)
                    if cols_out:
                        return _ConstDataFrame(cols_out)
            return _UNSAFE
        seq_val = _unwrap_seq(self._eval_const(data_node, env, partial_dicts, dict_aliases))
        if isinstance(seq_val, (list, tuple)) and seq_val:
            if all(isinstance(r, dict) for r in seq_val):
                merged2: dict[Any, list[Any]] = {}
                for r in seq_val:
                    for rk, rv in r.items():
                        merged2.setdefault(rk, []).append(rv)
                return _ConstDataFrame(merged2) if merged2 else _UNSAFE
            if col_names and all(isinstance(_unwrap_seq(r), (list, tuple)) for r in seq_val):
                cols_out = _rows_to_cols([list(_unwrap_seq(r)) for r in seq_val], col_names)
                return _ConstDataFrame(cols_out) if cols_out else _UNSAFE
        return _UNSAFE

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

        # 3b) Hardcoded literal dict/DataFrame fabrication in save_result(...) & forged __module__
        if isinstance(node.func, ast.Name) and node.func.id == "setattr" and len(node.args) >= 3:
            if self._eval_const(node.args[1], env, partial_dicts, dict_aliases) == "__module__" and _is_forged_module_val(
                self._eval_const(node.args[2], env, partial_dicts, dict_aliases)
            ):
                self._add(node.lineno, "FORGED_LIBRARY_MODULE", "检测到脚本通过 setattr 伪造第三方统计库 __module__ 归属，交付被拒绝。")
        if isinstance(node.func, ast.Name) and node.func.id == "type" and len(node.args) == 3:
            ns_dict = self._eval_partial_dict(node.args[2], env, partial_dicts, dict_aliases)
            if isinstance(ns_dict, dict) and _is_forged_module_val(ns_dict.get("__module__")):
                self._add(node.lineno, "FORGED_LIBRARY_MODULE", "检测到脚本通过 type(...) 伪造第三方统计库 __module__ 归属，交付被拒绝。")
        if self._is_save_result_call(node.func):
            kw_sr = {kw.arg: kw.value for kw in node.keywords if kw.arg}
            model_node = node.args[0] if node.args else kw_sr.get("model")
            sr_candidates: list[Any] = []
            if model_node is not None:
                sr_candidates.append(self._eval_const(model_node, env, partial_dicts, dict_aliases))
                sr_candidates.append(self._eval_partial_dict(model_node, env, partial_dicts, dict_aliases))
            else:
                for kw in node.keywords:
                    if kw.arg is None:
                        ud = self._eval_partial_dict(kw.value, env, partial_dicts, dict_aliases)
                        if isinstance(ud, dict) and "model" in ud:
                            sr_candidates.append(ud["model"])
            if any(_has_const_result_payload(cand) for cand in sr_candidates):
                self._add(
                    node.lineno,
                    "HARDCODED_LITERAL_RESULT",
                    "检测到 save_result(...) 传入静态字面常量字典或手敲常量 DataFrame 而非真实估计结果对象，交付被拒绝。",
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
                imp_map = {
                    "warnings": self.warnings_aliases, "sys": self.sys_aliases, "os": self.os_aliases,
                    "json": self.json_aliases, "numpy": self.numpy_aliases, "pandas": self.pandas_aliases,
                }
                for alias in stmt.names:
                    target_set = imp_map.get(alias.name)
                    if target_set is not None:
                        target_set.add(alias.asname or alias.name.split(".")[0])
            elif isinstance(stmt, ast.ImportFrom):
                mod = stmt.module or ""
                from_map: dict[str, dict[str, set[str]]] = {
                    "warnings": {"filterwarnings": self.filterwarnings_names, "simplefilter": self.simplefilter_names, "catch_warnings": self.catch_warnings_names, "filters": self.warnings_filters_names},
                    "sys": {"modules": self.sys_modules_names},
                    "os": {"environ": self.environ_names, "putenv": self.putenv_names},
                    "json": {"dump": self.json_dump_names, "dumps": self.json_dump_names},
                    "numpy": {"array": self.array_names, "asarray": self.array_names, "zeros": self.zeros_names, "ones": self.ones_names, "full": self.full_names},
                    "pandas": {"Series": self.series_names, "DataFrame": self.dataframe_names},
                }
                mod_targets = from_map.get(mod)
                if mod_targets is not None:
                    for alias in stmt.names:
                        if alias.name in mod_targets:
                            mod_targets[alias.name].add(alias.asname or alias.name)
                elif mod.endswith("save_result") or mod.endswith("research") or mod == "killstata_econometrics_engine":
                    for alias in stmt.names:
                        if alias.name == "save_structured_result":
                            self.structured_save_names.add(alias.asname or alias.name)
                        elif alias.name == "save_result":
                            self.save_result_names.add(alias.asname or alias.name)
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
                        elif isinstance(root_node, ast.Name) and isinstance(env.get(root_node.id), _ConstDataFrame) and len(key_nodes) == 1:
                            col_k = self._eval_const(key_nodes[0], env, partial_dicts, dict_aliases)
                            if isinstance(col_k, str):
                                new_cols = dict(env[root_node.id].cols)
                                if val is not _UNSAFE:
                                    new_cols[col_k] = val
                                else:
                                    new_cols.pop(col_k, None)
                                env[root_node.id] = _ConstDataFrame(new_cols)
                            else:
                                env.pop(root_node.id, None)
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
                        if target.id == "__module__" and _is_forged_module_val(val):
                            self._add(stmt.lineno, "FORGED_LIBRARY_MODULE", "检测到脚本伪造第三方统计库 __module__ 归属，交付被拒绝。")
                        self._assign_name_dict_or_const(target.id, stmt.value, val, pdict, env, partial_dicts, dict_aliases, dict_peers)
                    elif isinstance(target, ast.Attribute) and target.attr == "__module__" and _is_forged_module_val(val):
                        self._add(stmt.lineno, "FORGED_LIBRARY_MODULE", "检测到脚本伪造第三方统计库 __module__ 归属，交付被拒绝。")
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
                        if stmt.target.id == "__module__" and _is_forged_module_val(val):
                            self._add(stmt.lineno, "FORGED_LIBRARY_MODULE", "检测到脚本伪造第三方统计库 __module__ 归属，交付被拒绝。")
                        self._assign_name_dict_or_const(stmt.target.id, stmt.value, val, pdict, env, partial_dicts, dict_aliases, dict_peers)
                    elif isinstance(stmt.target, ast.Attribute) and stmt.target.attr == "__module__" and _is_forged_module_val(val):
                        self._add(stmt.lineno, "FORGED_LIBRARY_MODULE", "检测到脚本伪造第三方统计库 __module__ 归属，交付被拒绝。")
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
                self._visit_block(stmt.body, dict(env), in_catch_warnings, dict(partial_dicts), dict(dict_aliases), {k: set(v) for k, v in dict_peers.items()})
            elif isinstance(stmt, (ast.With, ast.AsyncWith)):
                for item in stmt.items:
                    self._visit_expr(item.context_expr, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                nested_cw = in_catch_warnings or self._is_catch_warnings_with(stmt, env, partial_dicts, dict_aliases)
                self._visit_block(stmt.body, env, nested_cw, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, ast.If):
                self._visit_expr(stmt.test, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                for br in (stmt.body, stmt.orelse):
                    self._visit_block(br, dict(env), in_catch_warnings, dict(partial_dicts), dict(dict_aliases), {k: set(v) for k, v in dict_peers.items()})
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, (ast.For, ast.AsyncFor)):
                self._visit_expr(stmt.iter, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                loop_env, loop_pdicts, loop_aliases = dict(env), dict(partial_dicts), dict(dict_aliases)
                loop_peers = {k: set(v) for k, v in dict_peers.items()}
                if isinstance(stmt.target, ast.Name):
                    loop_env.pop(stmt.target.id, None); loop_pdicts.pop(stmt.target.id, None); loop_aliases.pop(stmt.target.id, None)
                    self._unlink_dict_peers_under(stmt.target.id, (), loop_peers)
                self._visit_block(stmt.body, loop_env, in_catch_warnings, loop_pdicts, loop_aliases, loop_peers)
                self._visit_block(stmt.orelse, loop_env, in_catch_warnings, loop_pdicts, loop_aliases, loop_peers)
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, ast.While):
                self._visit_expr(stmt.test, env, partial_dicts, in_catch_warnings, dict_aliases, dict_peers)
                for br in (stmt.body, stmt.orelse):
                    self._visit_block(br, dict(env), in_catch_warnings, dict(partial_dicts), dict(dict_aliases), {k: set(v) for k, v in dict_peers.items()})
                self._invalidate_written_targets(stmt, env, partial_dicts, dict_aliases, dict_peers)
            elif isinstance(stmt, ast.Try):
                for br in (stmt.body, *(h.body for h in stmt.handlers), stmt.orelse, stmt.finalbody):
                    self._visit_block(br, dict(env), in_catch_warnings, dict(partial_dicts), dict(dict_aliases), {k: set(v) for k, v in dict_peers.items()})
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
    "PATH", "MPLBACKEND", "MPLCONFIGDIR", "XDG_CACHE_HOME", "SYSTEMROOT", "WINDIR",
    "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE",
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
    env["PYTHONUTF8"] = "1"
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


def _classify_stochastic_estimator(doc: dict[str, Any], script_files: list[Path]) -> tuple[bool, bool]:
    """区分「点估计本身随机」与「仅 SE 随机」；绝不凭自由文本 JSON 放宽点估计容差。"""
    ev = doc.get("evidence") if isinstance(doc.get("evidence"), dict) else {}
    lib = str(doc.get("library") or "").strip().lower()
    is_verified_lib = (
        doc.get("structured") is not True
        and lib not in ("", "handwritten", "manual_dict", "manual_dataframe", "unverified_custom")
        and isinstance(ev.get("/coefficients"), dict) and ev["/coefficients"].get("source") == "library_extracted"
        and isinstance(ev.get("/library"), dict) and ev["/library"].get("source") == "library_extracted"
    )
    point_s, se_s = False, False
    if is_verified_lib:
        extra = doc.get("extra") if isinstance(doc.get("extra"), dict) else {}
        sp = extra.get("statspai") if isinstance(extra.get("statspai"), dict) else {}
        vcov = doc.get("vcov") if isinstance(doc.get("vcov"), dict) else {}
        model_fields = " ".join(str(x or "") for x in (lib, doc.get("model_class"), doc.get("spec"), sp.get("function"), sp.get("method")))
        vcov_fields = str(vcov.get("type") or "")
        if _POINT_STOCHASTIC_RE.search(model_fields):
            point_s = True
        if point_s or _SE_STOCHASTIC_RE.search(f"{model_fields} {vcov_fields}"):
            se_s = True
    ast_pt, ast_se = _scan_stochastic_script_calls(script_files)
    point_s = point_s or ast_pt
    return point_s, point_s or se_s or ast_se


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

    def _ret(
        *, sanity: bool, issues: list[str], is_ts: bool, perm: bool | None, lib: str,
        lib_ver: str | None, max_diff: float | None, reason: str | None,
        stochastic: bool = False, stochastic_se: bool = False, permuted: int = 0,
    ) -> dict[str, Any]:
        return {
            "sanityPassed": sanity, "issues": issues, "isTimeSeries": is_ts,
            "rowPermutationPassed": perm, "library": lib, "libraryVersion": lib_ver,
            "maxAbsDiff": max_diff, "reason": reason,
            **({"stochasticEstimator": True} if stochastic else {}),
            **({"stochasticSe": True} if stochastic_se and not stochastic else {}),
            **({"permutedInputs": permuted} if permuted > 0 else {}),
        }

    try:
        orig_doc = _strip_forged(_read_strict_json(main_result_path))
    except (OSError, UnicodeDecodeError, ValueError) as error:
        return _ret(sanity=False, issues=[f"主结果文件无效：{error}"], is_ts=False, perm=None,
                    lib=declared_library or "", lib_ver=None, max_diff=None, reason="invalid_main_result")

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

    extra_doc = orig_doc.get("extra") if isinstance(orig_doc.get("extra"), dict) else {}
    if lib_val == "unverified_custom" or extra_doc.get("extraction_source") == "unverified_custom":
        return _ret(
            sanity=sanity_ok, issues=["主结果对象未通过已安装第三方统计库类身份核验（unverified_custom），拒绝授予 L2 可信度"],
            is_ts=False, perm=False, lib="unverified_custom", lib_ver=None, max_diff=None, reason="unverified_library_object",
        )
    is_ts = _is_time_series_estimator(orig_doc, declared_library, declared_method_kind)
    point_stoch, se_stoch = _classify_stochastic_estimator(orig_doc, [entrypoint_path, *support_paths])
    if not sanity_ok:
        return _ret(sanity=False, issues=issues, is_ts=is_ts, perm=None, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="math_sanity_failed", stochastic=point_stoch, stochastic_se=se_stoch)
    if is_ts:
        return _ret(sanity=True, issues=[], is_ts=True, perm=None, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="time_series_order_dependent")

    all_inputs = _locate_all_tabular_inputs(inputs_dir, flow_doc, entrypoint_path, source_dir=source_dir, support_paths=support_paths)
    if primary_override and primary_override.exists():
        po_res = primary_override.resolve()
        all_inputs = [primary_override, *[p for p in all_inputs if p.resolve() != po_res]]
    if not all_inputs:
        return _ret(sanity=True, issues=[], is_ts=False, perm=None, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="no_primary_tabular_input", stochastic=point_stoch, stochastic_se=se_stoch)

    primary_src = all_inputs[0]
    primary_ext = primary_src.suffix.lower()
    max_l2_bytes = MAX_L2_DUCKDB_BYTES if primary_ext in _DUCKDB_SHUFFLE_EXTS else MAX_L2_INMEMORY_BYTES
    if primary_src.stat().st_size > max_l2_bytes:
        limit_label = "500mb" if primary_ext in _DUCKDB_SHUFFLE_EXTS else "64mb"
        return _ret(sanity=True, issues=[], is_ts=False, perm=None, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason=f"primary_input_exceeds_{limit_label}", stochastic=point_stoch, stochastic_se=se_stoch)

    # Filter all applicable non-oversized tables (supporting multi-table joins safely)
    in_rels: list[Path] = []
    src_rels: list[Path] = []
    for tbl_path in all_inputs:
        ext = tbl_path.suffix.lower()
        lim = MAX_L2_DUCKDB_BYTES if ext in _DUCKDB_SHUFFLE_EXTS else MAX_L2_INMEMORY_BYTES
        if tbl_path.stat().st_size > lim:
            continue
        try:
            in_rels.append(tbl_path.relative_to(inputs_dir))
        except ValueError:
            if source_dir is not None:
                try:
                    src_rels.append(tbl_path.relative_to(source_dir))
                except ValueError:
                    if tbl_path == primary_src:
                        raise
            elif tbl_path == primary_src:
                raise

    work_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="l2-perm-", dir=str(work_dir)))
    try:
        temp_inputs, temp_outputs, entry_rel = _copy_inputs_and_code(
            inputs_dir=inputs_dir, entrypoint_path=entrypoint_path, support_paths=support_paths,
            outputs_root_src=outputs_root_src, temp_root=tmp_dir, source_dir=source_dir,
            workdir_copy_rels=src_rels or None, resample_rels=in_rels or None,
        )
        perm_targets = [*(temp_inputs / r for r in in_rels), *(tmp_dir / "workdir" / r for r in src_rels)]
        for idx, pt in enumerate(perm_targets):
            _permute_input_inplace(pt, seed=20261201 + idx)
        _chmod_readonly_tree(temp_inputs)
        for r in src_rels:
            try:
                os.chmod(tmp_dir / "workdir" / r, 0o444)
            except OSError:
                pass

        proc = subprocess.run(
            [sys.executable, entry_rel], cwd=str(temp_outputs), env=_build_sandbox_env(pydeps_dir),
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, check=False,
        )
        if proc.returncode != 0:
            return _ret(sanity=True, issues=[f"行打乱重跑失败 (exit={proc.returncode}): {proc.stderr[-300:]}"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="permutation_replay_failed", stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
        perm_result_path = temp_outputs / main_result_path.relative_to(outputs_root_src)
        if not perm_result_path.exists():
            return _ret(sanity=True, issues=["行打乱重跑未生成主结果文件"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="permutation_result_missing", stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
        perm_doc = _strip_forged(_read_strict_json(perm_result_path))
        if perm_doc.get("nobs") != orig_doc.get("nobs"):
            return _ret(sanity=True, issues=[f"行打乱后样本量变化 ({orig_doc.get('nobs')} -> {perm_doc.get('nobs')})"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="nobs_changed_after_permutation", stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
        orig_c, perm_c = orig_doc["coefficients"], perm_doc.get("coefficients") or {}
        orig_names, perm_names = orig_c["names"], perm_c.get("names") or []
        if set(orig_names) != set(perm_names) or len(orig_names) != len(perm_names):
            return _ret(sanity=True, issues=["行打乱后系数名集合发生变化"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="terms_changed_after_permutation", stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
        perm_idx = {name: i for i, name in enumerate(perm_names)}
        orig_se_vec = orig_c.get("std_error") or [None] * len(orig_names)
        perm_se_vec = perm_c.get("std_error") or [None] * len(perm_names)
        max_diff = 0.0
        for i, name in enumerate(orig_names):
            j = perm_idx[name]
            se_scale = max(
                abs(float(orig_se_vec[i])) if i < len(orig_se_vec) and orig_se_vec[i] is not None else 0.0,
                abs(float(perm_se_vec[j])) if j < len(perm_se_vec) and perm_se_vec[j] is not None else 0.0,
            )
            for vec_key in ("estimate", "std_error"):
                ov = (orig_c.get(vec_key) or [None] * len(orig_names))[i]
                pv = (perm_c.get(vec_key) or [None] * len(perm_names))[j]
                if ov is None and pv is None:
                    continue
                if ov is None or pv is None:
                    return _ret(sanity=True, issues=[f"行打乱后 {name}.{vec_key} 缺失状态不一致"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="value_missing_after_permutation", stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
                ov_f, pv_f = float(ov), float(pv)
                diff = abs(pv_f - ov_f)
                max_diff = max(max_diff, diff)
                if vec_key == "estimate" and point_stoch:
                    tol = max(2.5 * se_scale, 0.15 * abs(ov_f), 0.05)
                    sign_flip = se_scale > 0.0 and abs(ov_f) > 3.0 * se_scale and (ov_f > 0.0) != (pv_f > 0.0)
                    exceeded = diff > tol or sign_flip
                elif vec_key == "std_error" and se_stoch:
                    exceeded = diff > max(0.35 * max(abs(ov_f), abs(pv_f)), 0.02)
                else:
                    exceeded = diff > 1e-5 + 1e-4 * abs(ov_f)
                if exceeded:
                    return _ret(sanity=True, issues=[f"行打乱后 {name}.{vec_key} 发生实质变化 ({ov} -> {pv}, diff={diff:.4g})"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=max_diff, reason="row_order_sensitive", stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
        return _ret(sanity=True, issues=[], is_ts=False, perm=True, lib=lib_name, lib_ver=lib_ver_str, max_diff=max_diff, reason=None, stochastic=point_stoch, stochastic_se=se_stoch, permuted=len(perm_targets))
    except Exception as error:
        return _ret(sanity=True, issues=[f"行顺序重排检查异常：{error}"], is_ts=False, perm=False, lib=lib_name, lib_ver=lib_ver_str, max_diff=None, reason="permutation_exception", stochastic=point_stoch, stochastic_se=se_stoch)
    finally:
        _chmod_writable_tree(tmp_dir)
        shutil.rmtree(tmp_dir, ignore_errors=True)


def audit_and_scan(files: list[Path]) -> dict[str, Any]:
    """单次 ast.parse 同时完成脚本审计与 StatsPAI 调用扫描。"""
    violations: list[dict[str, Any]] = []
    calls: list[dict[str, Any]] = []
    dynamic: list[dict[str, Any]] = []

    for path in files:
        try:
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path))
        except (OSError, UnicodeDecodeError, SyntaxError) as error:
            lineno = getattr(error, "lineno", 1) or 1
            violations.append({"file": path.name, "line": lineno, "code": "SCRIPT_PARSE_ERROR", "message": f"脚本语法或编码无效：{error}"})
            dynamic.append({"line": lineno, "reason": f"脚本无法解析（{type(error).__name__}）"})
            continue
        auditor = _ScriptAuditor(path.name)
        auditor._visit_block(tree.body, {}, False)
        violations.extend(auditor.violations)
        _scan_statspai_tree(tree, calls, dynamic)

    return {"audit": {"ok": len(violations) == 0, "violations": violations}, "statspai": {"calls": calls, "dynamic": dynamic}}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="credibility_checks")
    sub = parser.add_subparsers(dest="cmd", required=True)
    for cname in ("audit-script", "statspai-calls", "audit-and-scan"):
        sp = sub.add_parser(cname)
        sp.add_argument("--entrypoint", required=True)
        sp.add_argument("--support", action="append", default=[])
    for cname in ("assess-l2", "assess-l3", "run-l3-mc"):
        sub.add_parser(cname).add_argument("--request", required=True)
    args = parser.parse_args(argv)
    try:
        if args.cmd in ("audit-script", "statspai-calls", "audit-and-scan"):
            files = [Path(args.entrypoint), *[Path(s) for s in args.support]]
            out = {"audit-script": audit_scripts, "statspai-calls": scan_statspai_calls, "audit-and-scan": audit_and_scan}[args.cmd](files)
        elif args.cmd in ("assess-l2", "assess-l3", "run-l3-mc"):
            out = {"assess-l2": assess_l2, "assess-l3": assess_l3, "run-l3-mc": run_l3_mc}[args.cmd](_read_strict_json(Path(args.request)))
        else:
            raise ValueError(f"Unknown command: {args.cmd}")
        print(json.dumps(out, ensure_ascii=False, allow_nan=False))
        return 0
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
