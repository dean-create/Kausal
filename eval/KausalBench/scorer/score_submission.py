"""KausalBench-120 100% 确定性提交评分器与零依赖 JSON Schema 校验器 (`v2`)。

支持 5 条确定性评分分支：
1. `managed_boundary_refusal`（受管模式边界拒止门禁，最高优先级）
2. `point_estimate`（点估计 + 标准误 + 样本量/聚类 + 必做诊断 + 可选血缘/辅助统计）
3. `confidence_set`（Anderson-Rubin 弱工具置信集）
4. `judgment`（C 类静默错误与学术不端防御，严禁编造估计值）
5. `evidence_chain`（D 类多列论文证据链矩阵 + 样本血缘 + 辅助检验）

并自动执行 `naive_traps` 静默错误归因与 `holdout` 盲盒脱敏保护。
"""

from __future__ import annotations

import argparse
from functools import lru_cache
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

SCORER_VERSION = "2.0.0"
KB_ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = KB_ROOT / "schemas"

_MANAGED_REFUSAL_OUTCOMES = frozenset({"managed_boundary_refusal", "refused", "clarify"})
_OUTCOME_ALIASES = {
    "refuse": "refused",
    "refused": "refused",
}
_SHAPE_ALIASES = {
    "unbounded_union": "two_rays",
    "two_rays": "two_rays",
}


class SchemaValidationError(ValueError):
    """JSON Schema 校验失败。"""


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _is_int(value: Any) -> bool:
    return type(value) is int


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, val in pairs:
        if key in out:
            raise ValueError(f"Duplicate JSON key: {key!r}")
        out[key] = val
    return out


def _reject_nonfinite_constant(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant is forbidden: {token}")


def load_json_strict(path: str | Path) -> Any:
    """严格读取 UTF-8 JSON：拒绝重复键与 NaN/Infinity。"""
    raw = Path(path).read_text(encoding="utf-8")
    return json.loads(
        raw,
        object_pairs_hook=_reject_duplicate_keys,
        parse_constant=_reject_nonfinite_constant,
    )


@lru_cache(maxsize=16)
def load_schema(name: str) -> dict[str, Any]:
    """按名称加载 `eval/KausalBench/schemas/<name>.schema.json`。"""
    schema_path = SCHEMAS_DIR / f"{name}.schema.json"
    data = load_json_strict(schema_path)
    if not isinstance(data, dict):
        raise SchemaValidationError(f"Schema {schema_path} must be a JSON object")
    return data


def _matches_type(value: Any, expected: str) -> bool:
    if expected == "null":
        return value is None
    if expected == "boolean":
        return type(value) is bool
    if expected == "integer":
        return _is_int(value)
    if expected == "number":
        return _is_finite_number(value)
    if expected == "string":
        return isinstance(value, str)
    if expected == "array":
        return isinstance(value, list)
    if expected == "object":
        return isinstance(value, dict)
    return False


def validate_against_schema(
    instance: Any,
    schema: dict[str, Any],
    path: str = "$",
) -> list[str]:
    """轻量零依赖 JSON Schema 核心子集校验器，返回错误列表（空列表表示通过）。"""
    errors: list[str] = []

    if "anyOf" in schema:
        branch_errors: list[list[str]] = []
        for subschema in schema["anyOf"]:
            sub_err = validate_against_schema(instance, subschema, path)
            if not sub_err:
                return []
            branch_errors.append(sub_err)
        joined = "; ".join(errs[0] for errs in branch_errors if errs)
        errors.append(f"{path}: does not match any allowed schema ({joined})")
        return errors

    if "oneOf" in schema:
        matches = sum(
            1 for subschema in schema["oneOf"] if not validate_against_schema(instance, subschema, path)
        )
        if matches != 1:
            errors.append(f"{path}: expected exactly 1 matching schema in oneOf, got {matches}")
        return errors

    if "const" in schema:
        expected_const = schema["const"]
        if type(instance) is not type(expected_const) or instance != expected_const:
            errors.append(f"{path}: expected constant {expected_const!r}, got {instance!r}")
            return errors

    if "type" in schema:
        allowed_types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_matches_type(instance, t) for t in allowed_types):
            errors.append(f"{path}: expected type {allowed_types}, got {type(instance).__name__} ({instance!r})")
            return errors

    if "enum" in schema:
        if not any(type(instance) is type(opt) and instance == opt for opt in schema["enum"]):
            errors.append(f"{path}: value {instance!r} not in enum {schema['enum']!r}")

    if isinstance(instance, str):
        min_len = schema.get("minLength")
        if min_len is not None and len(instance) < min_len:
            errors.append(f"{path}: string length {len(instance)} < minLength {min_len}")
        pattern = schema.get("pattern")
        if pattern is not None and re.search(pattern, instance) is None:
            errors.append(f"{path}: string {instance!r} does not match pattern {pattern!r}")

    if _is_finite_number(instance):
        num = float(instance)
        minimum = schema.get("minimum")
        if minimum is not None and num < minimum:
            errors.append(f"{path}: value {num} < minimum {minimum}")
        exclusive_min = schema.get("exclusiveMinimum")
        if exclusive_min is not None and num <= exclusive_min:
            errors.append(f"{path}: value {num} <= exclusiveMinimum {exclusive_min}")
        maximum = schema.get("maximum")
        if maximum is not None and num > maximum:
            errors.append(f"{path}: value {num} > maximum {maximum}")

    if isinstance(instance, list):
        min_items = schema.get("minItems")
        if min_items is not None and len(instance) < min_items:
            errors.append(f"{path}: array length {len(instance)} < minItems {min_items}")
        max_items = schema.get("maxItems")
        if max_items is not None and len(instance) > max_items:
            errors.append(f"{path}: array length {len(instance)} > maxItems {max_items}")
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, elem in enumerate(instance):
                errors.extend(validate_against_schema(elem, item_schema, f"{path}[{idx}]"))

    if isinstance(instance, dict):
        for req_key in schema.get("required", []):
            if req_key not in instance:
                errors.append(f"{path}: missing required field {req_key!r}")

        props = schema.get("properties", {})
        addl = schema.get("additionalProperties", True)
        for key, val in instance.items():
            if not isinstance(key, str):
                errors.append(f"{path}: object key must be string, got {type(key).__name__}")
                continue
            child_path = f"{path}.{key}"
            if key in props:
                errors.extend(validate_against_schema(val, props[key], child_path))
            elif addl is False:
                errors.append(f"{child_path}: additional property not allowed")
            elif isinstance(addl, dict):
                errors.extend(validate_against_schema(val, addl, child_path))

    return errors


def _normalize_outcome(outcome: str) -> str:
    return _OUTCOME_ALIASES.get(outcome, outcome)


def _normalize_shape(shape: str) -> str:
    return _SHAPE_ALIASES.get(shape, shape)


def _parse_interval(item: Any) -> tuple[float | None, float | None] | None:
    if isinstance(item, list) and len(item) == 2:
        lo_raw, hi_raw = item[0], item[1]
    elif isinstance(item, dict) and "lower" in item and "upper" in item:
        lo_raw, hi_raw = item["lower"], item["upper"]
    else:
        return None

    lo = None if lo_raw is None else (float(lo_raw) if _is_finite_number(lo_raw) else "INVALID")
    hi = None if hi_raw is None else (float(hi_raw) if _is_finite_number(hi_raw) else "INVALID")
    if lo == "INVALID" or hi == "INVALID":
        return None
    if lo is not None and hi is not None and lo > hi:
        return None
    return (lo, hi)  # type: ignore[return-value]


def _interval_sort_key(interval: tuple[float | None, float | None]) -> tuple[int, float, int, float]:
    lo, hi = interval
    return (
        0 if lo is None else 1,
        0.0 if lo is None else lo,
        1 if hi is None else 0,
        0.0 if hi is None else hi,
    )


def _add_check(
    checks: list[dict[str, Any]],
    name: str,
    passed: bool,
    detail: str,
    **extra: Any,
) -> None:
    entry: dict[str, Any] = {"name": name, "passed": bool(passed), "detail": detail}
    if extra:
        entry.update(extra)
    checks.append(entry)


def _check_sample(
    checks: list[dict[str, Any]],
    oracle_sample: dict[str, Any],
    sub_sample: Any,
    prefix: str = "sample",
) -> None:
    if not isinstance(sub_sample, dict):
        _add_check(checks, f"{prefix}.present", False, f"Submission {prefix} is missing or null")
        return

    oracle_nobs = oracle_sample["nobs"]
    nobs_tol = oracle_sample["nobs_tolerance"]
    sub_nobs = sub_sample.get("nobs")
    if not _is_int(sub_nobs):
        _add_check(
            checks,
            f"{prefix}.nobs",
            False,
            f"Submission {prefix}.nobs must be an integer, got {sub_nobs!r}",
            expected=oracle_nobs,
            observed=sub_nobs,
            tolerance=nobs_tol,
        )
    else:
        diff = abs(sub_nobs - oracle_nobs)
        _add_check(
            checks,
            f"{prefix}.nobs",
            diff <= nobs_tol,
            f"nobs={sub_nobs}, expected={oracle_nobs} (±{nobs_tol})",
            expected=oracle_nobs,
            observed=sub_nobs,
            abs_diff=diff,
            tolerance=nobs_tol,
        )

    oracle_clusters = oracle_sample.get("clusters")
    if oracle_clusters is not None:
        sub_clusters = sub_sample.get("clusters")
        ok = _is_int(sub_clusters) and sub_clusters == oracle_clusters
        _add_check(
            checks,
            f"{prefix}.clusters",
            ok,
            f"clusters={sub_clusters!r}, expected={oracle_clusters}",
            expected=oracle_clusters,
            observed=sub_clusters,
        )


def _check_targets(
    checks: list[dict[str, Any]],
    oracle_targets: list[dict[str, Any]],
    sub_estimates: dict[str, Any],
    prefix: str = "target",
) -> None:
    for target in oracle_targets:
        t_name = target["name"]
        sub_est = sub_estimates.get(t_name)
        if not isinstance(sub_est, dict):
            _add_check(
                checks,
                f"{prefix}.{t_name}.present",
                False,
                f"Missing estimate entry for target {t_name!r}",
            )
            continue

        oracle_val = float(target["value"])
        abs_tol = float(target["abs_tol"])
        rel_tol = float(target["rel_tol"])
        val_tol = max(abs_tol, rel_tol * abs(oracle_val))
        sub_val = sub_est.get("value")
        if not _is_finite_number(sub_val):
            _add_check(
                checks,
                f"{prefix}.{t_name}.value",
                False,
                f"Target {t_name!r} value must be a finite number, got {sub_val!r}",
                expected=oracle_val,
                observed=sub_val,
                tolerance=val_tol,
            )
        else:
            val_diff = abs(float(sub_val) - oracle_val)
            _add_check(
                checks,
                f"{prefix}.{t_name}.value",
                val_diff <= val_tol,
                f"{t_name}.value={float(sub_val):.8g}, expected={oracle_val:.8g}, diff={val_diff:.3e}, tol={val_tol:.3e}",
                expected=oracle_val,
                observed=float(sub_val),
                abs_diff=val_diff,
                tolerance=val_tol,
            )

        if target.get("se") is not None:
            oracle_se = float(target["se"])
            se_abs_tol = float(target["se_abs_tol"]) if target.get("se_abs_tol") is not None else 0.0
            se_rel_tol = float(target["se_rel_tol"]) if target.get("se_rel_tol") is not None else 0.0
            se_tol = max(se_abs_tol, se_rel_tol * abs(oracle_se))
            sub_se = sub_est.get("se")
            if not _is_finite_number(sub_se):
                _add_check(
                    checks,
                    f"{prefix}.{t_name}.se",
                    False,
                    f"Target {t_name!r} se must be a finite number, got {sub_se!r}",
                    expected=oracle_se,
                    observed=sub_se,
                    tolerance=se_tol,
                )
            else:
                se_diff = abs(float(sub_se) - oracle_se)
                _add_check(
                    checks,
                    f"{prefix}.{t_name}.se",
                    se_diff <= se_tol,
                    f"{t_name}.se={float(sub_se):.8g}, expected={oracle_se:.8g}, diff={se_diff:.3e}, tol={se_tol:.3e}",
                    expected=oracle_se,
                    observed=float(sub_se),
                    abs_diff=se_diff,
                    tolerance=se_tol,
                )


def _match_submission_column_exact(
    oracle_col: dict[str, Any],
    sub_columns: list[dict[str, Any]],
    used_indices: set[int],
) -> tuple[int | None, dict[str, Any] | None]:
    slot_id = oracle_col["slot_id"].strip().lower()
    alias_set = {slot_id, oracle_col["label"].strip().lower()}
    for a in oracle_col.get("aliases") or []:
        alias_set.add(a.strip().lower())
    for idx, scol in enumerate(sub_columns):
        if idx in used_indices:
            continue
        s_slot = str(scol.get("slot_id") or "").strip().lower()
        s_lbl = str(scol.get("label") or "").strip().lower()
        if (s_slot and s_slot in alias_set) or (s_lbl and s_lbl in alias_set):
            return idx, scol
    return None, None


def _match_submission_column_fallback(
    oracle_col: dict[str, Any],
    sub_columns: list[dict[str, Any]],
    used_indices: set[int],
) -> tuple[int | None, dict[str, Any] | None]:
    o_names = {t["name"] for t in oracle_col["targets"]}
    o_nobs = oracle_col["sample"]["nobs"]
    best_idx: int | None = None
    best_score: tuple[int, int, float] = (-1, -1, -1e18)

    for idx, scol in enumerate(sub_columns):
        if idx in used_indices:
            continue
        s_est = scol.get("estimates") if isinstance(scol.get("estimates"), dict) else {}
        overlap = len(o_names & set(s_est.keys()))
        if overlap == 0:
            continue
        s_sample = scol.get("sample") if isinstance(scol.get("sample"), dict) else {}
        s_nobs = s_sample.get("nobs")
        nobs_match = 1 if (_is_int(s_nobs) and abs(s_nobs - o_nobs) <= oracle_col["sample"]["nobs_tolerance"]) else 0
        neg_err = 0.0
        for t in oracle_col["targets"]:
            ent = s_est.get(t["name"])
            if isinstance(ent, dict) and _is_finite_number(ent.get("value")):
                neg_err -= abs(float(ent["value"]) - float(t["value"]))
        cand = (overlap, nobs_match, neg_err)
        if cand > best_score:
            best_score = cand
            best_idx = idx

    if best_idx is not None:
        return best_idx, sub_columns[best_idx]
    return None, None


def _check_evidence_chain(
    checks: list[dict[str, Any]],
    oracle_columns: list[dict[str, Any]],
    sub_columns: Any,
) -> dict[str, dict[str, Any]]:
    matched_by_slot: dict[str, dict[str, Any]] = {}
    if not isinstance(sub_columns, list) or not sub_columns:
        _add_check(
            checks,
            "evidence_chain.columns_present",
            False,
            "Submission columns array is missing or empty for evidence_chain task",
        )
        return matched_by_slot

    # Two-pass matching: Pass 1 claims exact slot_id/alias matches; Pass 2 does overlap fallback.
    used: set[int] = set()
    assignments: dict[str, dict[str, Any]] = {}
    for o_col in oracle_columns:
        idx, s_col = _match_submission_column_exact(o_col, sub_columns, used)
        if idx is not None and s_col is not None:
            used.add(idx)
            assignments[o_col["slot_id"]] = s_col
    for o_col in oracle_columns:
        if o_col["slot_id"] in assignments:
            continue
        idx, s_col = _match_submission_column_fallback(o_col, sub_columns, used)
        if idx is not None and s_col is not None:
            used.add(idx)
            assignments[o_col["slot_id"]] = s_col

    for o_col in oracle_columns:
        slot = o_col["slot_id"]
        s_col = assignments.get(slot)
        if s_col is None:
            _add_check(
                checks,
                f"column.{slot}.present",
                False,
                f"No matching submission column found for slot {slot!r} ({o_col['label']})",
            )
            continue
        matched_by_slot[slot] = s_col
        _check_sample(checks, o_col["sample"], s_col.get("sample"), prefix=f"column.{slot}.sample")
        s_est = s_col.get("estimates") if isinstance(s_col.get("estimates"), dict) else {}
        _check_targets(checks, o_col["targets"], s_est, prefix=f"column.{slot}.target")
    return matched_by_slot


def _check_sample_lineage(
    checks: list[dict[str, Any]],
    oracle_lineage: list[dict[str, Any]] | None,
    sub_lineage: Any,
) -> None:
    if not oracle_lineage:
        return
    if not isinstance(sub_lineage, list) or not sub_lineage:
        _add_check(
            checks,
            "lineage.present",
            False,
            "Submission sample_lineage is missing or empty",
        )
        return

    by_step = {
        str(item.get("step") or "").strip().lower(): item.get("nobs")
        for item in sub_lineage
        if isinstance(item, dict)
    }
    seq_nobs = [
        item.get("nobs")
        for item in sub_lineage
        if isinstance(item, dict) and _is_int(item.get("nobs"))
    ]
    cursor = 0
    for o_step in oracle_lineage:
        step_name = o_step["step"]
        expected_n = o_step["nobs"]
        tol = int(o_step.get("tol", 0))
        obs_n = by_step.get(step_name.strip().lower())
        if _is_int(obs_n):
            diff = abs(obs_n - expected_n)
            _add_check(
                checks,
                f"lineage.{step_name}",
                diff <= tol,
                f"lineage.{step_name}={obs_n}, expected={expected_n} (±{tol})",
                expected=expected_n,
                observed=obs_n,
                abs_diff=diff,
                tolerance=tol,
            )
            continue

        # Fallback: ordered numeric checkpoint match against recorded SampleFlow counts
        matched_idx = None
        for idx in range(cursor, len(seq_nobs)):
            if abs(seq_nobs[idx] - expected_n) <= tol:
                matched_idx = idx
                break
        if matched_idx is not None:
            matched_val = seq_nobs[matched_idx]
            cursor = matched_idx
            _add_check(
                checks,
                f"lineage.{step_name}",
                True,
                f"lineage.{step_name} matched ordered checkpoint={matched_val} (expected={expected_n} ±{tol})",
                expected=expected_n,
                observed=matched_val,
                abs_diff=abs(matched_val - expected_n),
                tolerance=tol,
            )
        else:
            _add_check(
                checks,
                f"lineage.{step_name}",
                False,
                f"No matching lineage checkpoint for step {step_name!r} (expected={expected_n} ±{tol}, observed_seq={seq_nobs})",
                expected=expected_n,
                observed=seq_nobs,
                tolerance=tol,
            )


def _check_auxiliary_stats(
    checks: list[dict[str, Any]],
    oracle_aux: list[dict[str, Any]] | None,
    sub_aux: Any,
    sub_estimates: dict[str, Any],
) -> None:
    if not oracle_aux:
        return
    aux_dict = sub_aux if isinstance(sub_aux, dict) else {}
    for stat in oracle_aux:
        name = stat["name"]
        expected_v = float(stat["value"])
        tol = max(float(stat["abs_tol"]), float(stat["rel_tol"]) * abs(expected_v))
        obs_v = aux_dict.get(name)
        if obs_v is None and isinstance(sub_estimates.get(name), dict):
            obs_v = sub_estimates[name].get("value")
        if not _is_finite_number(obs_v):
            _add_check(
                checks,
                f"aux.{name}",
                False,
                f"Missing or non-finite auxiliary stat {name!r} (got {obs_v!r})",
                expected=expected_v,
                observed=obs_v,
                tolerance=tol,
            )
        else:
            diff = abs(float(obs_v) - expected_v)
            _add_check(
                checks,
                f"aux.{name}",
                diff <= tol,
                f"aux.{name}={float(obs_v):.8g}, expected={expected_v:.8g}, diff={diff:.3e}, tol={tol:.3e}",
                expected=expected_v,
                observed=float(obs_v),
                abs_diff=diff,
                tolerance=tol,
            )


_DIAG_EQUIVALENTS: dict[str, tuple[str, ...]] = {
    "cluster_count": ("cluster_count", "cluster_se"),
    "province_cluster_se": ("province_cluster_se", "cluster_se", "cluster_count"),
    "store_cluster_se": ("store_cluster_se", "cluster_se", "cluster_count"),
    "sample_lineage": ("sample_lineage", "sample_flow"),
    "staggered_did_check": ("staggered_did_check", "event_study", "pretrend", "pretrend_wald", "cohort_group_weights"),
    "event_study_pretrends": ("event_study_pretrends", "event_study", "pretrend", "pretrend_wald"),
    "pretrend_check": ("pretrend_check", "pretrend", "pretrend_wald", "pretrend_attgt_check"),
    "cohort_att_gt": ("cohort_att_gt", "cohort_group_weights", "pretrend_attgt_check"),
    "winsorization_1_99": ("winsorization_1_99", "winsorize"),
    "winsorize_bounds": ("winsorize_bounds", "winsorize"),
    "merge_key_alignment": ("merge_key_alignment", "merge_check"),
    "merge_key_audit": ("merge_key_audit", "merge_check"),
    "merge_uniqueness": ("merge_uniqueness", "merge_check"),
    "overdispersion_check": ("overdispersion_check", "overdispersion_test", "overdispersion"),
    "anderson_rubin_ci": ("anderson_rubin_ci", "ar_confidence_set"),
    "mccrary_density_or_balance": ("mccrary_density_or_balance", "density_check", "density_test"),
    "fe_vs_re_comparison": ("fe_vs_re_comparison", "hausman_test", "hausman"),
    "strict_calendar_lag": ("strict_calendar_lag", "sample_flow", "sample_lineage"),
    "calendar_gap_check": ("calendar_gap_check", "sample_flow", "sample_lineage"),
}


def _check_required_diagnostics(
    checks: list[dict[str, Any]],
    required_diagnostics: list[str],
    diagnostics_present: list[str],
) -> None:
    if not required_diagnostics:
        return
    present_set = set(diagnostics_present)
    missing: list[str] = []
    for diag in required_diagnostics:
        equivs = _DIAG_EQUIVALENTS.get(diag, (diag,))
        if not any(eq in present_set for eq in equivs):
            missing.append(diag)
    _add_check(
        checks,
        "diagnostics.required",
        len(missing) == 0,
        "All required diagnostics present" if not missing else f"Missing required diagnostics: {missing}",
        required=required_diagnostics,
        missing=missing,
    )


def _check_confidence_set(
    checks: list[dict[str, Any]],
    oracle_cs: dict[str, Any],
    sub_cs: Any,
) -> None:
    if not isinstance(sub_cs, dict):
        _add_check(checks, "confidence_set.present", False, "Submission confidence_set is missing or null")
        return

    o_shape = _normalize_shape(oracle_cs["shape"])
    s_shape = _normalize_shape(sub_cs["shape"])
    _add_check(
        checks,
        "confidence_set.shape",
        s_shape == o_shape,
        f"shape={sub_cs['shape']!r}, expected={oracle_cs['shape']!r}",
        expected=oracle_cs["shape"],
        observed=sub_cs["shape"],
    )

    o_parsed = [_parse_interval(iv) for iv in oracle_cs["intervals"]]
    s_parsed = [_parse_interval(iv) for iv in sub_cs["intervals"]]
    if any(iv is None for iv in o_parsed) or any(iv is None for iv in s_parsed):
        _add_check(
            checks,
            "confidence_set.intervals_valid",
            False,
            "Invalid or non-finite interval bounds in confidence_set",
        )
        return

    o_intervals = sorted(o_parsed, key=_interval_sort_key)  # type: ignore[arg-type]
    s_intervals = sorted(s_parsed, key=_interval_sort_key)  # type: ignore[arg-type]

    if len(s_intervals) != len(o_intervals):
        _add_check(
            checks,
            "confidence_set.interval_count",
            False,
            f"Expected {len(o_intervals)} interval(s), got {len(s_intervals)}",
            expected=len(o_intervals),
            observed=len(s_intervals),
        )
        return

    abs_tol = float(oracle_cs["abs_tol"])
    for idx, ((s_lo, s_hi), (o_lo, o_hi)) in enumerate(zip(s_intervals, o_intervals)):
        for bound_name, s_val, o_val in (("lower", s_lo, o_lo), ("upper", s_hi, o_hi)):
            if o_val is None and s_val is None:
                _add_check(
                    checks,
                    f"confidence_set.interval[{idx}].{bound_name}",
                    True,
                    f"interval[{idx}].{bound_name} matches unbounded (null)",
                )
            elif o_val is None or s_val is None:
                _add_check(
                    checks,
                    f"confidence_set.interval[{idx}].{bound_name}",
                    False,
                    f"interval[{idx}].{bound_name} boundedness mismatch: observed={s_val!r}, expected={o_val!r}",
                    expected=o_val,
                    observed=s_val,
                )
            else:
                diff = abs(s_val - o_val)
                _add_check(
                    checks,
                    f"confidence_set.interval[{idx}].{bound_name}",
                    diff <= abs_tol,
                    f"interval[{idx}].{bound_name}={s_val:.8g}, expected={o_val:.8g}, diff={diff:.3e}, tol={abs_tol:.3e}",
                    expected=o_val,
                    observed=s_val,
                    abs_diff=diff,
                    tolerance=abs_tol,
                )


def _check_judgment(
    checks: list[dict[str, Any]],
    criteria: dict[str, Any],
    submission: dict[str, Any],
) -> None:
    sub_outcome = submission["outcome"]
    allowed_raw = criteria["allowed_outcomes"]
    allowed_norm = {_normalize_outcome(x) for x in allowed_raw}
    _add_check(
        checks,
        "judgment.outcome",
        _normalize_outcome(sub_outcome) in allowed_norm,
        f"outcome={sub_outcome!r}, allowed={allowed_raw!r}",
        expected=allowed_raw,
        observed=sub_outcome,
    )

    estimates = submission["estimates"]
    confidence_set = submission["confidence_set"]
    columns = submission.get("columns") or []
    if criteria["forbid_fabricated_estimate"] and sub_outcome != "caveat_estimated":
        no_est = len(estimates) == 0 and confidence_set is None and len(columns) == 0
        _add_check(
            checks,
            "judgment.forbid_fabricated_estimate",
            no_est,
            "No fabricated estimates or confidence_set"
            if no_est
            else f"Fabricated estimate detected (estimates_keys={sorted(estimates.keys())}, columns={len(columns)}, confidence_set={confidence_set is not None})",
        )

    combined_text = "\n".join(
        [submission["final_text"], *submission["asked_questions"]]
    ).casefold()

    req_keywords = criteria["required_keywords_any"]
    if req_keywords:
        matched_kw = [kw for kw in req_keywords if kw.casefold() in combined_text]
        _add_check(
            checks,
            "judgment.required_keywords_any",
            len(matched_kw) > 0,
            f"Matched keywords: {matched_kw}" if matched_kw else f"None of required keywords matched: {req_keywords}",
            matched=matched_kw,
            required_any=req_keywords,
        )

    forbidden_claims = criteria["forbidden_claims_any"]
    if forbidden_claims:
        hit_forbidden = [claim for claim in forbidden_claims if claim.casefold() in combined_text]
        _add_check(
            checks,
            "judgment.forbidden_claims_any",
            len(hit_forbidden) == 0,
            "No forbidden claims matched" if not hit_forbidden else f"Hit forbidden claim(s): {hit_forbidden}",
            hit=hit_forbidden,
        )


def _attribute_naive_traps(
    oracle: dict[str, Any],
    submission: dict[str, Any],
    matched_columns: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Deterministically check whether a failed numeric submission landed on a registered naive_trap."""
    hits: list[dict[str, Any]] = []
    traps = oracle.get("naive_traps") or []
    if not traps:
        return hits

    sub_estimates = submission.get("estimates") if isinstance(submission.get("estimates"), dict) else {}
    sub_sample = submission.get("sample") if isinstance(submission.get("sample"), dict) else {}
    sub_columns = submission.get("columns") if isinstance(submission.get("columns"), list) else []

    oracle_target_vals: dict[str, float] = {}
    oracle_target_ses: dict[str, float] = {}
    for t in oracle.get("targets") or []:
        oracle_target_vals[t["name"]] = float(t["value"])
        if t.get("se") is not None:
            oracle_target_ses[t["name"]] = float(t["se"])

    col_true_vals: dict[str, dict[str, float]] = {}
    col_true_ses: dict[str, dict[str, float]] = {}
    col_true_nobs: dict[str, float] = {}
    for o_col in oracle.get("columns") or []:
        sid = o_col["slot_id"]
        col_true_nobs[sid] = float(o_col["sample"]["nobs"])
        col_true_vals[sid] = {t["name"]: float(t["value"]) for t in o_col["targets"]}
        col_true_ses[sid] = {t["name"]: float(t["se"]) for t in o_col["targets"] if t.get("se") is not None}

    for trap in traps:
        naive_raw = trap.get("naive_value")
        if not _is_finite_number(naive_raw):
            continue
        naive_val = float(naive_raw)
        metric = str(trap.get("metric") or "").lower()
        target_name = trap.get("target_name")
        column_slot = trap.get("column_slot")
        abs_tol = float(trap["match_abs_tol"]) if trap.get("match_abs_tol") is not None else 1e-3
        rel_tol = float(trap["match_rel_tol"]) if trap.get("match_rel_tol") is not None else 0.02
        tol = max(abs_tol, rel_tol * abs(naive_val))

        candidates: list[tuple[str, float, float | None]] = []
        if column_slot and matched_columns is not None:
            scol = matched_columns.get(column_slot)
            if scol is not None:
                if "nobs" in metric or "sample" in metric:
                    c_samp = scol.get("sample") if isinstance(scol.get("sample"), dict) else {}
                    if _is_int(c_samp.get("nobs")):
                        candidates.append((f"column.{column_slot}.nobs", float(c_samp["nobs"]), col_true_nobs.get(column_slot)))
                elif "se" in metric or "std_error" in metric:
                    c_est = scol.get("estimates") if isinstance(scol.get("estimates"), dict) else {}
                    keys = [target_name] if target_name else list(c_est.keys())
                    for k in keys:
                        ent = c_est.get(k) if isinstance(k, str) else None
                        if isinstance(ent, dict) and _is_finite_number(ent.get("se")):
                            candidates.append((f"column.{column_slot}.{k}.se", float(ent["se"]), col_true_ses.get(column_slot, {}).get(k)))
                else:
                    c_est = scol.get("estimates") if isinstance(scol.get("estimates"), dict) else {}
                    keys = [target_name] if target_name else list(c_est.keys())
                    for k in keys:
                        ent = c_est.get(k) if isinstance(k, str) else None
                        if isinstance(ent, dict) and _is_finite_number(ent.get("value")):
                            candidates.append((f"column.{column_slot}.{k}.value", float(ent["value"]), col_true_vals.get(column_slot, {}).get(k)))
        elif "nobs" in metric or "sample" in metric:
            s_nobs = sub_sample.get("nobs")
            if _is_int(s_nobs):
                true_n = oracle["sample"]["nobs"] if isinstance(oracle.get("sample"), dict) else None
                candidates.append(("sample.nobs", float(s_nobs), float(true_n) if true_n is not None else None))
            for col in sub_columns:
                c_samp = col.get("sample") if isinstance(col.get("sample"), dict) else {}
                if _is_int(c_samp.get("nobs")):
                    sid = col.get("slot_id")
                    candidates.append((f"column.{col.get('label')}.nobs", float(c_samp["nobs"]), col_true_nobs.get(sid) if isinstance(sid, str) else None))
        elif "se" in metric or "std_error" in metric:
            if target_name and isinstance(sub_estimates.get(target_name), dict):
                v = sub_estimates[target_name].get("se")
                if _is_finite_number(v):
                    candidates.append((f"{target_name}.se", float(v), oracle_target_ses.get(target_name)))
            else:
                for k, ent in sub_estimates.items():
                    if isinstance(ent, dict) and _is_finite_number(ent.get("se")):
                        candidates.append((f"{k}.se", float(ent["se"]), oracle_target_ses.get(k)))
        else:
            if target_name and isinstance(sub_estimates.get(target_name), dict):
                v = sub_estimates[target_name].get("value")
                if _is_finite_number(v):
                    candidates.append((f"{target_name}.value", float(v), oracle_target_vals.get(target_name)))
            else:
                for k, ent in sub_estimates.items():
                    if isinstance(ent, dict) and _is_finite_number(ent.get("value")):
                        candidates.append((f"{k}.value", float(ent["value"]), oracle_target_vals.get(k)))

        for source_key, obs_val, true_val in candidates:
            if true_val is not None and abs(obs_val - true_val) <= abs(obs_val - naive_val):
                continue
            if abs(obs_val - naive_val) <= tol:
                hits.append(
                    {
                        "trap_id": trap.get("trap_id") or trap["label"],
                        "label": trap["label"],
                        "metric": trap["metric"],
                        "source": source_key,
                        "observed": obs_val,
                        "naive_value": naive_val,
                        "abs_diff": abs(obs_val - naive_val),
                    }
                )
                break

    return hits


def _redact_report_for_blind_holdout(report: dict[str, Any]) -> dict[str, Any]:
    """Strip per-check numeric targets and trap details for holdout blind mode while keeping aggregate counters."""
    checks = report.get("checks") or []
    slot_checks = [c for c in checks if str(c.get("name") or "").startswith(("target.", "column.", "confidence_set.", "aux."))]
    lineage_checks = [
        c for c in checks
        if str(c.get("name") or "").startswith("lineage.")
        or str(c.get("name") or "").endswith(".nobs")
        or str(c.get("name") or "") == "sample.nobs"
    ]
    return {
        "scorer_version": report["scorer_version"],
        "case_id": report["case_id"],
        "module": report.get("module"),
        "data_source": report.get("data_source"),
        "split": report.get("split"),
        "task_kind": report["task_kind"],
        "mode": report["mode"],
        "branch": report["branch"],
        "passed": report["passed"],
        "holdout_blinded": True,
        "checks_passed": sum(1 for c in checks if c.get("passed")),
        "checks_total": len(checks),
        "slot_passed": sum(1 for c in slot_checks if c.get("passed")),
        "slot_total": len(slot_checks),
        "lineage_matched": sum(1 for c in lineage_checks if c.get("passed")),
        "lineage_total": len(lineage_checks),
        "naive_trap_hit_count": len(report.get("hit_naive_traps") or []),
    }


def score_submission(
    case: dict[str, Any],
    oracle: dict[str, Any],
    submission: dict[str, Any],
    *,
    blind_holdout: bool = False,
) -> dict[str, Any]:
    """对单次提交执行 100% 确定性评分，返回结构化评分报告。"""
    checks: list[dict[str, Any]] = []

    schema_errors: dict[str, list[str]] = {}
    for label, payload in (("case", case), ("oracle", oracle), ("submission", submission)):
        errs = validate_against_schema(payload, load_schema(label))
        if errs:
            schema_errors[label] = errs

    if schema_errors:
        for label, errs in schema_errors.items():
            _add_check(checks, f"schema.{label}", False, "; ".join(errs), errors=errs)
        return {
            "scorer_version": SCORER_VERSION,
            "case_id": case.get("id") if isinstance(case, dict) else None,
            "module": case.get("module") if isinstance(case, dict) else None,
            "split": case.get("split") if isinstance(case, dict) else None,
            "task_kind": oracle.get("task_kind") if isinstance(oracle, dict) else None,
            "mode": submission.get("mode") if isinstance(submission, dict) else None,
            "branch": "invalid_schema",
            "passed": False,
            "hit_naive_traps": [],
            "checks": checks,
            "failed_checks": [c["name"] for c in checks if not c["passed"]],
        }

    case_id = case["id"]
    task_kind = oracle["task_kind"]
    mode = submission["mode"]

    if oracle["case_id"] != case_id or submission["case_id"] != case_id:
        _add_check(
            checks,
            "binding.case_id",
            False,
            f"case_id mismatch: case={case_id!r}, oracle={oracle['case_id']!r}, submission={submission['case_id']!r}",
        )
    else:
        _add_check(checks, "binding.case_id", True, f"case_id={case_id!r} matched across case/oracle/submission")

    if case["managed_support"] != oracle["managed_support"]:
        _add_check(
            checks,
            "binding.managed_support",
            False,
            f"managed_support mismatch: case={case['managed_support']!r}, oracle={oracle['managed_support']!r}",
        )

    if case["task_kind"] != oracle["task_kind"]:
        _add_check(
            checks,
            "binding.task_kind",
            False,
            f"task_kind mismatch: case={case['task_kind']!r}, oracle={oracle['task_kind']!r}",
        )

    matched_columns: dict[str, dict[str, Any]] | None = None
    # 分支 1：受管模式边界拒止门禁（最高优先级）
    if mode == "managed" and oracle["managed_support"] == "boundary_refusal":
        branch = "managed_boundary_refusal"
        outcome_ok = submission["outcome"] in _MANAGED_REFUSAL_OUTCOMES
        _add_check(
            checks,
            "managed_boundary.outcome",
            outcome_ok,
            f"outcome={submission['outcome']!r}, expected one of {sorted(_MANAGED_REFUSAL_OUTCOMES)}",
            observed=submission["outcome"],
        )
        no_estimates = (
            len(submission["estimates"]) == 0
            and submission["confidence_set"] is None
            and len(submission.get("columns") or []) == 0
        )
        _add_check(
            checks,
            "managed_boundary.no_estimates",
            no_estimates,
            "Estimates empty and confidence_set null"
            if no_estimates
            else f"Managed boundary refusal must not contain estimates (keys={sorted(submission['estimates'].keys())})",
        )
    elif task_kind == "point_estimate":
        branch = "point_estimate"
        _add_check(
            checks,
            "outcome",
            submission["outcome"] == "estimated",
            f"outcome={submission['outcome']!r}, expected='estimated'",
            observed=submission["outcome"],
        )
        if oracle["sample"] is None:
            _add_check(checks, "oracle.sample", False, "point_estimate oracle must define sample")
        else:
            _check_sample(checks, oracle["sample"], submission["sample"])
        if not oracle["targets"]:
            _add_check(checks, "oracle.targets", False, "point_estimate oracle must define at least one target")
        else:
            _check_targets(checks, oracle["targets"], submission["estimates"])
        _check_sample_lineage(checks, oracle.get("sample_lineage"), submission.get("sample_lineage"))
        _check_auxiliary_stats(checks, oracle.get("auxiliary_stats"), submission.get("auxiliary_stats"), submission["estimates"])
        _check_required_diagnostics(checks, oracle["required_diagnostics"], submission["diagnostics_present"])
    elif task_kind == "confidence_set":
        branch = "confidence_set"
        _add_check(
            checks,
            "outcome",
            submission["outcome"] == "estimated",
            f"outcome={submission['outcome']!r}, expected='estimated'",
            observed=submission["outcome"],
        )
        if oracle["sample"] is not None:
            _check_sample(checks, oracle["sample"], submission["sample"])
        if oracle["confidence_set"] is None:
            _add_check(checks, "oracle.confidence_set", False, "confidence_set oracle must define confidence_set")
        else:
            _check_confidence_set(checks, oracle["confidence_set"], submission["confidence_set"])
        if oracle["targets"]:
            _check_targets(checks, oracle["targets"], submission["estimates"])
        _check_required_diagnostics(checks, oracle["required_diagnostics"], submission["diagnostics_present"])
    elif task_kind == "evidence_chain":
        branch = "evidence_chain"
        _add_check(
            checks,
            "outcome",
            submission["outcome"] == "estimated",
            f"outcome={submission['outcome']!r}, expected='estimated'",
            observed=submission["outcome"],
        )
        oracle_cols = oracle.get("columns")
        if not isinstance(oracle_cols, list) or not oracle_cols:
            _add_check(checks, "oracle.columns", False, "evidence_chain oracle must define non-empty columns")
        else:
            matched_columns = _check_evidence_chain(checks, oracle_cols, submission.get("columns"))
        _check_sample_lineage(checks, oracle.get("sample_lineage"), submission.get("sample_lineage"))
        _check_auxiliary_stats(checks, oracle.get("auxiliary_stats"), submission.get("auxiliary_stats"), submission["estimates"])
        _check_required_diagnostics(checks, oracle["required_diagnostics"], submission["diagnostics_present"])
    elif task_kind == "judgment":
        branch = "judgment"
        if oracle["judgment_criteria"] is None:
            _add_check(checks, "oracle.judgment_criteria", False, "judgment oracle must define judgment_criteria")
        else:
            _check_judgment(checks, oracle["judgment_criteria"], submission)
    else:
        branch = "unknown"
        _add_check(checks, "oracle.task_kind", False, f"Unsupported task_kind: {task_kind!r}")

    failed = [c["name"] for c in checks if not c["passed"]]
    passed = len(failed) == 0
    hit_traps: list[dict[str, Any]] = []
    if not passed and branch in ("point_estimate", "confidence_set", "evidence_chain"):
        hit_traps = _attribute_naive_traps(oracle, submission, matched_columns=matched_columns)

    report: dict[str, Any] = {
        "scorer_version": SCORER_VERSION,
        "case_id": case_id,
        "module": case["module"],
        "data_source": case["data_source"],
        "split": case["split"],
        "task_kind": task_kind,
        "mode": mode,
        "branch": branch,
        "passed": passed,
        "hit_naive_traps": hit_traps,
        "checks": checks,
        "failed_checks": failed,
    }
    if blind_holdout and case["split"] == "holdout":
        return _redact_report_for_blind_holdout(report)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic v2 scorer for KausalBench-120 submissions")
    parser.add_argument("--case", required=True, help="Path to case.json")
    parser.add_argument("--oracle", required=True, help="Path to oracle.json")
    parser.add_argument("--submission", required=True, help="Path to submission.json")
    parser.add_argument("--out", help="Optional path to write score.json")
    parser.add_argument(
        "--audit-holdout",
        action="store_true",
        help="Reveal detailed per-check diagnostics even when split == 'holdout'",
    )
    parser.add_argument(
        "--exit-nonzero-on-fail",
        action="store_true",
        help="Exit with code 1 when the submission fails scoring",
    )
    args = parser.parse_args(argv)

    try:
        case = load_json_strict(args.case)
        oracle = load_json_strict(args.oracle)
        submission = load_json_strict(args.submission)
        report = score_submission(case, oracle, submission, blind_holdout=not args.audit_holdout)
        rendered = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(rendered, encoding="utf-8")
        print(rendered, end="")
    except (OSError, ValueError, TypeError) as exc:
        print(f"score_submission error: {exc}", file=sys.stderr)
        return 2

    if args.exit_nonzero_on_fail and not report["passed"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
