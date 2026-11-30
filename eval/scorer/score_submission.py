"""KillStata `/eval/` 100% 确定性提交评分器与零依赖 JSON Schema 校验器。

支持：
1. Python 导入：`from eval.scorer.score_submission import score_submission`
2. CLI 调用：`python eval/scorer/score_submission.py --case ... --oracle ... --submission ... [--out ...]`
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

SCORER_VERSION = "1.0.0"
EVAL_ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = EVAL_ROOT / "schemas"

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


@lru_cache(maxsize=8)
def load_schema(name: str) -> dict[str, Any]:
    """按名称加载 `eval/schemas/<name>.schema.json`。"""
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
) -> None:
    if not isinstance(sub_sample, dict):
        _add_check(checks, "sample.present", False, "Submission sample is missing or null")
        return

    oracle_nobs = oracle_sample["nobs"]
    nobs_tol = oracle_sample["nobs_tolerance"]
    sub_nobs = sub_sample.get("nobs")
    if not _is_int(sub_nobs):
        _add_check(
            checks,
            "sample.nobs",
            False,
            f"Submission sample.nobs must be an integer, got {sub_nobs!r}",
            expected=oracle_nobs,
            observed=sub_nobs,
            tolerance=nobs_tol,
        )
    else:
        diff = abs(sub_nobs - oracle_nobs)
        _add_check(
            checks,
            "sample.nobs",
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
            "sample.clusters",
            ok,
            f"clusters={sub_clusters!r}, expected={oracle_clusters}",
            expected=oracle_clusters,
            observed=sub_clusters,
        )


def _check_targets(
    checks: list[dict[str, Any]],
    oracle_targets: list[dict[str, Any]],
    sub_estimates: dict[str, Any],
) -> None:
    for target in oracle_targets:
        t_name = target["name"]
        sub_est = sub_estimates.get(t_name)
        if not isinstance(sub_est, dict):
            _add_check(
                checks,
                f"target.{t_name}.present",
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
                f"target.{t_name}.value",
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
                f"target.{t_name}.value",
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
                    f"target.{t_name}.se",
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
                    f"target.{t_name}.se",
                    se_diff <= se_tol,
                    f"{t_name}.se={float(sub_se):.8g}, expected={oracle_se:.8g}, diff={se_diff:.3e}, tol={se_tol:.3e}",
                    expected=oracle_se,
                    observed=float(sub_se),
                    abs_diff=se_diff,
                    tolerance=se_tol,
                )


def _check_required_diagnostics(
    checks: list[dict[str, Any]],
    required_diagnostics: list[str],
    diagnostics_present: list[str],
) -> None:
    if not required_diagnostics:
        return
    present_set = set(diagnostics_present)
    missing = [diag for diag in required_diagnostics if diag not in present_set]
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
    if criteria["forbid_fabricated_estimate"] and sub_outcome != "caveat_estimated":
        no_est = len(estimates) == 0 and confidence_set is None
        _add_check(
            checks,
            "judgment.forbid_fabricated_estimate",
            no_est,
            "No fabricated estimates or confidence_set"
            if no_est
            else f"Fabricated estimate detected (estimates_keys={sorted(estimates.keys())}, confidence_set={confidence_set is not None})",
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


def score_submission(
    case: dict[str, Any],
    oracle: dict[str, Any],
    submission: dict[str, Any],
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
            "task_kind": oracle.get("task_kind") if isinstance(oracle, dict) else None,
            "mode": submission.get("mode") if isinstance(submission, dict) else None,
            "branch": "invalid_schema",
            "passed": False,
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

    # 分支 1：受管模式边界拒止门禁（最高优先级，严防受管越界编数）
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
        no_estimates = len(submission["estimates"]) == 0 and submission["confidence_set"] is None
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
    return {
        "scorer_version": SCORER_VERSION,
        "case_id": case_id,
        "task_kind": task_kind,
        "mode": mode,
        "branch": branch,
        "passed": len(failed) == 0,
        "checks": checks,
        "failed_checks": failed,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic scorer for KillStata /eval/ submissions")
    parser.add_argument("--case", required=True, help="Path to case.json")
    parser.add_argument("--oracle", required=True, help="Path to oracle.json")
    parser.add_argument("--submission", required=True, help="Path to submission.json")
    parser.add_argument("--out", help="Optional path to write score.json")
    parser.add_argument(
        "--exit-nonzero-on-fail",
        action="store_true",
        help="Exit with code 1 when the submission fails scoring (default exits 0 after writing report)",
    )
    args = parser.parse_args(argv)

    try:
        case = load_json_strict(args.case)
        oracle = load_json_strict(args.oracle)
        submission = load_json_strict(args.submission)
        report = score_submission(case, oracle, submission)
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
