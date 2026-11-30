"""全量 `/eval/` 题卡与双实现 Oracle 校验门禁脚本。

自动扫描 `eval/cases/**/case.json`，检查：
1. `case.json` 与 `oracle.json` 严格通过对应 JSON Schema 校验；
2. `prompt.md` 存在且非空；
3. 所有 `inputs` 文件存在且 SHA-256 精确匹配；
4. `case.json` 与 `oracle.json` 的 `case_id` / `expected_outcome` / `managed_support` 一致；
5. 数值题（`point_estimate` / `confidence_set`）具备独立双实现 `cross_validation`（`impl_a != impl_b`，`max_rel_diff < 1e-8` 或 `max_abs_diff < 1e-8`）且至少 1 条 `naive_traps` 全部满足 `exceeds_tolerance == True`；
6. 可选 `--rerun-builders` 重跑每道题对应的 `build_oracle.py`，核验退出码为 0 且重算产物与已落盘 `oracle.json` 一致。
"""

from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
EVAL_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.scorer.score_submission import load_json_strict, load_schema, validate_against_schema

CROSS_VAL_TOL = 1e-8
RERUN_NUMERIC_TOL = 1e-12
_VOLATILE_KEYS = frozenset({"generated_at", "timestamp", "created_at", "updated_at"})


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _resolve_case_relpath(case_path: Path, raw_path: str, eval_root: Path, repo_root: Path) -> Path:
    candidate = Path(raw_path)
    if candidate.is_absolute():
        return candidate
    for base in (case_path.parent, eval_root, repo_root):
        resolved = (base / candidate).resolve()
        if resolved.exists():
            return resolved
    return (case_path.parent / candidate).resolve()


def _deep_equivalent(old: Any, new: Any, path: str = "$") -> list[str]:
    if type(old) is bool or type(new) is bool:
        return [] if (type(old) is type(new) and old == new) else [f"{path}: {old!r} != {new!r}"]
    if isinstance(old, (int, float)) and isinstance(new, (int, float)):
        a, b = float(old), float(new)
        if not (math.isfinite(a) and math.isfinite(b)):
            return [f"{path}: non-finite number ({old!r}, {new!r})"]
        tol = max(RERUN_NUMERIC_TOL, RERUN_NUMERIC_TOL * max(abs(a), abs(b)))
        return [] if abs(a - b) <= tol else [f"{path}: numeric drift {a} vs {b} (diff={abs(a - b):.3e})"]
    if type(old) is not type(new):
        return [f"{path}: type changed {type(old).__name__} -> {type(new).__name__}"]
    if isinstance(old, dict):
        diffs: list[str] = []
        all_keys = sorted((set(old.keys()) | set(new.keys())) - _VOLATILE_KEYS)
        for key in all_keys:
            if key not in old:
                diffs.append(f"{path}.{key}: added key after rerun")
            elif key not in new:
                diffs.append(f"{path}.{key}: removed key after rerun")
            else:
                diffs.extend(_deep_equivalent(old[key], new[key], f"{path}.{key}"))
        return diffs
    if isinstance(old, list):
        if len(old) != len(new):
            return [f"{path}: list length changed {len(old)} -> {len(new)}"]
        diffs = []
        for idx, (x, y) in enumerate(zip(old, new)):
            diffs.extend(_deep_equivalent(x, y, f"{path}[{idx}]"))
        return diffs
    return [] if old == new else [f"{path}: {old!r} != {new!r}"]


def verify_single_case(
    case_path: Path,
    eval_root: Path = EVAL_ROOT,
    repo_root: Path = REPO_ROOT,
    *,
    rerun_builders: bool = False,
    allow_missing_private: bool = False,
    builder_timeout_s: int = 180,
) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []
    case_id = case_path.parent.name
    tier = "unknown"
    category = "unknown"
    task_kind = "unknown"
    builder_status = "skipped"

    try:
        case = load_json_strict(case_path)
    except (OSError, ValueError) as exc:
        return {
            "case_id": case_id,
            "case_path": str(case_path),
            "tier": tier,
            "category": category,
            "task_kind": task_kind,
            "builder_status": builder_status,
            "passed": False,
            "errors": [f"Failed to parse case.json: {exc}"],
            "warnings": warnings,
        }

    case_schema_errs = validate_against_schema(case, load_schema("case"))
    errors.extend(f"case.schema: {e}" for e in case_schema_errs)

    if isinstance(case, dict):
        case_id = str(case.get("id", case_id))
        tier = str(case.get("tier", tier))
        category = str(case.get("category", category))
        if case.get("id") and case["id"] != case_path.parent.name:
            errors.append(f"case.id {case['id']!r} != directory name {case_path.parent.name!r}")

    if case_schema_errs:
        return {
            "case_id": case_id,
            "case_path": str(case_path),
            "tier": tier,
            "category": category,
            "task_kind": task_kind,
            "builder_status": builder_status,
            "passed": False,
            "errors": errors,
            "warnings": warnings,
        }

    # 1. prompt.md 检查
    prompt_path = case_path.parent / case["prompt_file"]
    if not prompt_path.is_file():
        errors.append(f"Missing prompt file: {prompt_path}")
    else:
        prompt_text = prompt_path.read_text(encoding="utf-8").strip()
        if not prompt_text:
            errors.append(f"Empty prompt file: {prompt_path}")

    # 2. inputs 存在性与 SHA-256 精确校验
    for idx, inp in enumerate(case["inputs"]):
        resolved_input = _resolve_case_relpath(case_path, inp["path"], eval_root, repo_root)
        if not resolved_input.is_file():
            if allow_missing_private and tier == "private":
                warnings.append(f"Private input missing (allowed by flag): {inp['path']}")
            else:
                errors.append(f"inputs[{idx}] file not found: {inp['path']} (resolved: {resolved_input})")
            continue
        actual_sha = _sha256_file(resolved_input)
        expected_sha = inp["sha256"]
        if actual_sha != expected_sha:
            errors.append(
                f"inputs[{idx}] ({inp['name']}) SHA-256 mismatch: expected {expected_sha}, got {actual_sha}"
            )

    # 3. oracle.json 校验
    oracle_path = _resolve_case_relpath(case_path, case["oracle_path"], eval_root, repo_root)
    if not oracle_path.is_file():
        errors.append(f"Oracle file not found: {case['oracle_path']} (resolved: {oracle_path})")
        oracle: dict[str, Any] | None = None
    else:
        try:
            oracle = load_json_strict(oracle_path)
        except (OSError, ValueError) as exc:
            errors.append(f"Failed to parse oracle.json: {exc}")
            oracle = None

    if oracle is not None:
        oracle_schema_errs = validate_against_schema(oracle, load_schema("oracle"))
        errors.extend(f"oracle.schema: {e}" for e in oracle_schema_errs)
        if not oracle_schema_errs:
            task_kind = oracle["task_kind"]
            if oracle["case_id"] != case["id"]:
                errors.append(f"oracle.case_id {oracle['case_id']!r} != case.id {case['id']!r}")
            if oracle["expected_outcome"] != case["expected_outcome"]:
                errors.append(
                    f"oracle.expected_outcome {oracle['expected_outcome']!r} != case.expected_outcome {case['expected_outcome']!r}"
                )
            if oracle["managed_support"] != case["managed_support"]:
                errors.append(
                    f"oracle.managed_support {oracle['managed_support']!r} != case.managed_support {case['managed_support']!r}"
                )

            if task_kind in ("point_estimate", "confidence_set"):
                if task_kind == "point_estimate":
                    if oracle["sample"] is None:
                        errors.append("point_estimate oracle must have non-null sample")
                    if not oracle["targets"]:
                        errors.append("point_estimate oracle must have at least one target")
                if task_kind == "confidence_set" and oracle["confidence_set"] is None:
                    errors.append("confidence_set oracle must have non-null confidence_set")

                cv = oracle["cross_validation"]
                if cv is None:
                    errors.append("Numeric oracle must define cross_validation")
                else:
                    impl_a = cv["impl_a"].strip().lower()
                    impl_b = cv["impl_b"].strip().lower()
                    if impl_a == impl_b:
                        errors.append(f"cross_validation must use two distinct implementations (got {cv['impl_a']!r})")
                    max_abs = float(cv["max_abs_diff"])
                    max_rel = float(cv["max_rel_diff"])
                    if not (math.isfinite(max_abs) and math.isfinite(max_rel) and max_abs >= 0 and max_rel >= 0):
                        errors.append(f"cross_validation diffs must be finite non-negative: {cv}")
                    elif not (max_rel < CROSS_VAL_TOL or max_abs < CROSS_VAL_TOL):
                        errors.append(
                            f"cross_validation failed precision gate (<{CROSS_VAL_TOL}): "
                            f"max_rel_diff={max_rel:.3e}, max_abs_diff={max_abs:.3e}"
                        )

                traps = oracle["naive_traps"]
                if not traps:
                    errors.append("Numeric oracle must include at least one naive_trap")
                else:
                    for tidx, trap in enumerate(traps):
                        if trap["exceeds_tolerance"] is not True:
                            errors.append(
                                f"naive_traps[{tidx}] ({trap['label']!r}) has exceeds_tolerance={trap['exceeds_tolerance']!r} (must be True)"
                            )
            elif task_kind == "judgment":
                if oracle["judgment_criteria"] is None:
                    errors.append("judgment oracle must define judgment_criteria")

            # 4. 可选重跑 build_oracle.py 验证一致性
            if rerun_builders:
                builder_path = oracle_path.parent / "build_oracle.py"
                if not builder_path.is_file():
                    if task_kind in ("point_estimate", "confidence_set"):
                        errors.append(f"Missing build_oracle.py for numeric case: {builder_path}")
                        builder_status = "missing"
                    else:
                        builder_status = "none"
                else:
                    before_oracle = oracle
                    try:
                        proc = subprocess.run(
                            [sys.executable, str(builder_path)],
                            cwd=str(repo_root),
                            capture_output=True,
                            text=True,
                            timeout=builder_timeout_s,
                        )
                    except subprocess.TimeoutExpired:
                        builder_status = "timeout"
                        errors.append(f"build_oracle.py timed out after {builder_timeout_s}s: {builder_path}")
                        proc = None
                    if proc is None:
                        pass
                    elif proc.returncode != 0:
                        builder_status = "failed"
                        stderr_tail = (proc.stderr or proc.stdout or "").strip()[-400:]
                        errors.append(
                            f"build_oracle.py exited with code {proc.returncode}: {stderr_tail}"
                        )
                    else:
                        try:
                            after_oracle = load_json_strict(oracle_path)
                        except (OSError, ValueError) as exc:
                            builder_status = "failed"
                            errors.append(f"oracle.json invalid after rerun: {exc}")
                        else:
                            diffs = _deep_equivalent(before_oracle, after_oracle)
                            if diffs:
                                builder_status = "mismatch"
                                errors.append(
                                    f"oracle.json changed after rerunning build_oracle.py: {'; '.join(diffs[:5])}"
                                )
                            else:
                                builder_status = "matched"

    return {
        "case_id": case_id,
        "case_path": str(case_path),
        "tier": tier,
        "category": category,
        "task_kind": task_kind,
        "builder_status": builder_status,
        "passed": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
    }


def verify_all_oracles(
    eval_root: Path = EVAL_ROOT,
    repo_root: Path = REPO_ROOT,
    *,
    rerun_builders: bool = False,
    allow_missing_private: bool = False,
    case_filter: set[str] | None = None,
    builder_timeout_s: int = 180,
) -> dict[str, Any]:
    cases_dir = eval_root / "cases"
    case_paths = sorted(cases_dir.glob("**/case.json")) if cases_dir.is_dir() else []

    results: list[dict[str, Any]] = []
    seen_ids: dict[str, str] = {}
    global_errors: list[str] = []

    if not case_paths:
        global_errors.append(f"No case.json files found under {cases_dir}")

    for case_path in case_paths:
        if case_filter and case_path.parent.name not in case_filter:
            continue
        res = verify_single_case(
            case_path,
            eval_root=eval_root,
            repo_root=repo_root,
            rerun_builders=rerun_builders,
            allow_missing_private=allow_missing_private,
            builder_timeout_s=builder_timeout_s,
        )
        cid = res["case_id"]
        if cid in seen_ids:
            dup_msg = f"Duplicate case_id {cid!r} in {case_path} and {seen_ids[cid]}"
            res["errors"].append(dup_msg)
            res["passed"] = False
            global_errors.append(dup_msg)
        else:
            seen_ids[cid] = str(case_path)
        results.append(res)

    if case_filter and not results:
        global_errors.append(f"No cases matched filter: {sorted(case_filter)}")

    passed_count = sum(1 for r in results if r["passed"])
    failed_count = len(results) - passed_count
    by_category = Counter(r["category"] for r in results)
    by_tier = Counter(r["tier"] for r in results)

    return {
        "eval_root": str(eval_root),
        "rerun_builders": rerun_builders,
        "total": len(results),
        "passed": passed_count,
        "failed": failed_count,
        "all_passed": len(results) > 0 and failed_count == 0 and len(global_errors) == 0,
        "by_category": dict(sorted(by_category.items())),
        "by_tier": dict(sorted(by_tier.items())),
        "global_errors": global_errors,
        "results": results,
    }


def _print_summary(report: dict[str, Any]) -> None:
    print(
        f"KillStata /eval/ Oracle Verification "
        f"(total={report['total']}, passed={report['passed']}, failed={report['failed']}, "
        f"rerun_builders={report['rerun_builders']})"
    )
    if report["by_category"]:
        cats = ", ".join(f"{k}={v}" for k, v in report["by_category"].items())
        print(f"Categories: {cats}")
    if report["by_tier"]:
        tiers = ", ".join(f"{k}={v}" for k, v in report["by_tier"].items())
        print(f"Tiers: {tiers}")
    print("-" * 78)
    for item in report["results"]:
        status = "PASS" if item["passed"] else "FAIL"
        print(
            f"[{status}] {item['case_id']:<28} "
            f"{item['category']:<18} {item['task_kind']:<15} builder={item['builder_status']}"
        )
        for warn in item["warnings"]:
            print(f"       WARN: {warn}")
        for err in item["errors"]:
            print(f"       ERR : {err}")
    for gerr in report["global_errors"]:
        print(f"[FAIL] GLOBAL: {gerr}")
    print("-" * 78)
    print("RESULT:", "ALL PASSED" if report["all_passed"] else "FAILED")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify all /eval/ cases, input hashes, and dual-impl oracles")
    parser.add_argument("--eval-root", default=str(EVAL_ROOT), help="Path to eval/ root directory")
    parser.add_argument("--rerun-builders", action="store_true", help="Rerun each build_oracle.py and verify output equivalence")
    parser.add_argument("--allow-missing-private", action="store_true", help="Warn instead of fail if private inputs are absent")
    parser.add_argument("--case", action="append", help="Filter specific case_id (repeatable)")
    parser.add_argument("--timeout", type=int, default=180, help="Per-builder subprocess timeout in seconds")
    parser.add_argument("--json-out", help="Optional path to write machine-readable summary JSON")
    args = parser.parse_args(argv)

    eval_root = Path(args.eval_root).resolve()
    repo_root = eval_root.parent
    case_filter = set(args.case) if args.case else None
    report = verify_all_oracles(
        eval_root=eval_root,
        repo_root=repo_root,
        rerun_builders=args.rerun_builders,
        allow_missing_private=args.allow_missing_private,
        case_filter=case_filter,
        builder_timeout_s=args.timeout,
    )
    _print_summary(report)
    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0 if report["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
