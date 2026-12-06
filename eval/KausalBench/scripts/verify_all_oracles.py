"""KausalBench-120 全量题卡、三维矩阵配比、跨集数据隔离与双实现 Oracle 校验门禁。

检查项：
1. `case.json` 与 `oracle.json` 严格符合 `kausalbench_*_v2` Schema（拒重复键与 NaN/Infinity）；
2. `prompt.md` 非空且不含内部 Schema 应试指令泄露；
3. 输入文件存在且 SHA-256 精确匹配（`--public-only` 跳过 `real-data`）；
4. `data/` 真实研究文件跨 `dev` / `core` / `holdout` 物理零重叠校验；
5. 数值题（`point_estimate` / `confidence_set` / `evidence_chain`）双实现交叉核验
   （`impl_a != impl_b` 且 `max_rel_diff < 1e-8` 或 `max_abs_diff < 1e-8`）及至少 1 条实算 `naive_traps`；
6. 全量模式下校验 120 题三维配比（`A:25/B:40/C:25/D:15/E:15`、`real-data:60/public-classic:35/public-synth:25`、
   `dev:40/core:50/holdout:30`、`canary:20`）；
7. `--rerun-builders` 并发重跑所有 `build_oracle.py` 并验证重算结果与落盘 `oracle.json` 数值等价。
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
from pathlib import Path
import subprocess
import sys
from typing import Any

KB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = KB_ROOT.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scorer.score_submission import load_json_strict, load_schema, validate_against_schema
from eval.KausalBench.scripts.data_loader import sha256_file

CROSS_VAL_TOL = 1e-8
RERUN_NUMERIC_TOL = 1e-12
_VOLATILE_KEYS = frozenset({"generated_at", "timestamp", "created_at", "updated_at"})
_FORBIDDEN_PROMPT_TOKENS = ("kausalbench_submission_v2", "killstata_eval_submission_v1", "submission.schema.json")

EXPECTED_TOTAL = 120
EXPECTED_MODULES = {"A": 25, "B": 40, "C": 25, "D": 15, "E": 15}
EXPECTED_SOURCES = {"real-data": 60, "public-classic": 35, "public-synth": 25}
EXPECTED_SPLITS = {"dev": 40, "core": 50, "holdout": 30}
EXPECTED_CANARY = 20


def _resolve_case_relpath(case_path: Path, raw_path: str, kb_root: Path, repo_root: Path) -> Path:
    candidate = Path(raw_path)
    if candidate.is_absolute():
        return candidate
    for base in (case_path.parent, kb_root, repo_root):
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
    kb_root: Path = KB_ROOT,
    repo_root: Path = REPO_ROOT,
    *,
    rerun_builders: bool = False,
    allow_missing_private: bool = False,
    builder_timeout_s: int = 180,
) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []
    case_id = case_path.parent.name
    module = "unknown"
    data_source = "unknown"
    split = "unknown"
    canary = False
    task_kind = "unknown"
    builder_status = "skipped"
    real_files_used: list[str] = []

    try:
        case = load_json_strict(case_path)
    except (OSError, ValueError) as exc:
        return {
            "case_id": case_id,
            "case_path": str(case_path),
            "module": module,
            "data_source": data_source,
            "split": split,
            "canary": canary,
            "task_kind": task_kind,
            "builder_status": builder_status,
            "real_files_used": real_files_used,
            "passed": False,
            "errors": [f"Failed to parse case.json: {exc}"],
            "warnings": warnings,
        }

    case_schema_errs = validate_against_schema(case, load_schema("case"))
    errors.extend(f"case.schema: {e}" for e in case_schema_errs)

    if isinstance(case, dict):
        case_id = str(case.get("id", case_id))
        module = str(case.get("module", module))
        data_source = str(case.get("data_source", data_source))
        split = str(case.get("split", split))
        canary = bool(case.get("canary", False))
        task_kind = str(case.get("task_kind", task_kind))
        if case.get("id") and case["id"] != case_path.parent.name:
            errors.append(f"case.id {case['id']!r} != directory name {case_path.parent.name!r}")
        if case_path.parent.parent.name != split:
            errors.append(f"case.split {split!r} != parent split folder {case_path.parent.parent.name!r}")

    if case_schema_errs:
        return {
            "case_id": case_id,
            "case_path": str(case_path),
            "module": module,
            "data_source": data_source,
            "split": split,
            "canary": canary,
            "task_kind": task_kind,
            "builder_status": builder_status,
            "real_files_used": real_files_used,
            "passed": False,
            "errors": errors,
            "warnings": warnings,
        }

    # 1. prompt.md 检查（非空且零考试腔）
    prompt_path = case_path.parent / case["prompt_file"]
    if not prompt_path.is_file():
        errors.append(f"Missing prompt file: {prompt_path}")
    else:
        prompt_text = prompt_path.read_text(encoding="utf-8").strip()
        if not prompt_text:
            errors.append(f"Empty prompt file: {prompt_path}")
        else:
            for tok in _FORBIDDEN_PROMPT_TOKENS:
                if tok in prompt_text:
                    errors.append(f"prompt.md contains forbidden schema instruction token: {tok!r}")

    # 2. inputs 存在性与 SHA-256 精确校验
    data_dir_resolved = (repo_root / "data").resolve()
    for idx, inp in enumerate(case["inputs"]):
        resolved_input = _resolve_case_relpath(case_path, inp["path"], kb_root, repo_root)
        try:
            rel_to_data = resolved_input.relative_to(data_dir_resolved)
            real_files_used.append(rel_to_data.as_posix())
        except ValueError:
            pass

        if not resolved_input.is_file():
            if allow_missing_private and data_source == "real-data":
                warnings.append(f"Real-data input missing (allowed by flag): {inp['path']}")
            else:
                errors.append(f"inputs[{idx}] file not found: {inp['path']} (resolved: {resolved_input})")
            continue
        actual_sha = sha256_file(resolved_input)
        expected_sha = inp["sha256"]
        if actual_sha != expected_sha:
            errors.append(
                f"inputs[{idx}] ({inp['name']}) SHA-256 mismatch: expected {expected_sha}, got {actual_sha}"
            )

    # 3. oracle.json 校验
    oracle_path = _resolve_case_relpath(case_path, case["oracle_path"], kb_root, repo_root)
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
            if oracle["case_id"] != case["id"]:
                errors.append(f"oracle.case_id {oracle['case_id']!r} != case.id {case['id']!r}")
            if oracle["task_kind"] != case["task_kind"]:
                errors.append(f"oracle.task_kind {oracle['task_kind']!r} != case.task_kind {case['task_kind']!r}")
            if oracle["expected_outcome"] != case["expected_outcome"]:
                errors.append(
                    f"oracle.expected_outcome {oracle['expected_outcome']!r} != case.expected_outcome {case['expected_outcome']!r}"
                )
            if oracle["managed_support"] != case["managed_support"]:
                errors.append(
                    f"oracle.managed_support {oracle['managed_support']!r} != case.managed_support {case['managed_support']!r}"
                )

            if task_kind in ("point_estimate", "confidence_set", "evidence_chain"):
                if task_kind == "point_estimate":
                    if oracle["sample"] is None:
                        errors.append("point_estimate oracle must have non-null sample")
                    if not oracle["targets"]:
                        errors.append("point_estimate oracle must have at least one target")
                if task_kind == "confidence_set" and oracle["confidence_set"] is None:
                    errors.append("confidence_set oracle must have non-null confidence_set")
                if task_kind == "evidence_chain":
                    cols = oracle.get("columns")
                    if not isinstance(cols, list) or len(cols) < 2:
                        errors.append("evidence_chain oracle must define at least 2 columns")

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
                    if task_kind in ("point_estimate", "confidence_set", "evidence_chain"):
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
                        errors.append(f"build_oracle.py exited {proc.returncode}: {stderr_tail}")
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
                                errors.append(f"oracle.json drifted after rerun: {'; '.join(diffs[:5])}")
                            else:
                                builder_status = "matched"

    return {
        "case_id": case_id,
        "case_path": str(case_path),
        "module": module,
        "data_source": data_source,
        "split": split,
        "canary": canary,
        "task_kind": task_kind,
        "builder_status": builder_status,
        "real_files_used": real_files_used,
        "passed": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
    }


def verify_all_oracles(
    kb_root: Path = KB_ROOT,
    repo_root: Path = REPO_ROOT,
    *,
    rerun_builders: bool = False,
    allow_missing_private: bool = False,
    public_only: bool = False,
    case_filter: set[str] | None = None,
    check_matrix: bool = True,
    workers: int = 4,
    builder_timeout_s: int = 180,
) -> dict[str, Any]:
    cases_dir = kb_root / "cases"
    all_case_paths = sorted(cases_dir.glob("**/case.json")) if cases_dir.is_dir() else []

    filtered_paths: list[Path] = []
    for cp in all_case_paths:
        if case_filter and cp.parent.name not in case_filter:
            continue
        if public_only:
            try:
                raw_case = load_json_strict(cp)
                if isinstance(raw_case, dict) and raw_case.get("data_source") == "real-data":
                    continue
            except Exception:
                pass
        filtered_paths.append(cp)

    results: list[dict[str, Any]] = []
    global_errors: list[str] = []

    if not filtered_paths:
        global_errors.append(f"No case.json files matched under {cases_dir}")

    if workers > 1 and rerun_builders and len(filtered_paths) > 1:
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [
                ex.submit(
                    verify_single_case,
                    cp,
                    kb_root,
                    repo_root,
                    rerun_builders=rerun_builders,
                    allow_missing_private=allow_missing_private,
                    builder_timeout_s=builder_timeout_s,
                )
                for cp in filtered_paths
            ]
            for fut in as_completed(futs):
                results.append(fut.result())
        results.sort(key=lambda r: r["case_id"])
    else:
        for cp in filtered_paths:
            results.append(
                verify_single_case(
                    cp,
                    kb_root,
                    repo_root,
                    rerun_builders=rerun_builders,
                    allow_missing_private=allow_missing_private,
                    builder_timeout_s=builder_timeout_s,
                )
            )

    seen_ids: dict[str, str] = {}
    file_to_splits: dict[str, set[str]] = defaultdict(set)
    for res in results:
        cid = res["case_id"]
        if cid in seen_ids:
            dup_msg = f"Duplicate case_id {cid!r}"
            res["errors"].append(dup_msg)
            res["passed"] = False
            global_errors.append(dup_msg)
        else:
            seen_ids[cid] = res["case_path"]
        for rf in res["real_files_used"]:
            file_to_splits[rf].add(res["split"])

    # Enforce disjoint real-data file clusters across dev / core / holdout
    for rf, splits in sorted(file_to_splits.items()):
        if len(splits) > 1:
            global_errors.append(
                f"Real-data cross-split leakage: data/{rf} appears in multiple splits {sorted(splits)}"
            )

    by_module = Counter(r["module"] for r in results)
    by_source = Counter(r["data_source"] for r in results)
    by_split = Counter(r["split"] for r in results)
    canary_count = sum(1 for r in results if r["canary"])

    if check_matrix and not case_filter and not public_only:
        if len(results) != EXPECTED_TOTAL:
            global_errors.append(f"Matrix total mismatch: got {len(results)}, expected {EXPECTED_TOTAL}")
        if dict(by_module) != EXPECTED_MODULES:
            global_errors.append(f"Module distribution mismatch: got {dict(by_module)}, expected {EXPECTED_MODULES}")
        if dict(by_source) != EXPECTED_SOURCES:
            global_errors.append(f"Data source distribution mismatch: got {dict(by_source)}, expected {EXPECTED_SOURCES}")
        if dict(by_split) != EXPECTED_SPLITS:
            global_errors.append(f"Split distribution mismatch: got {dict(by_split)}, expected {EXPECTED_SPLITS}")
        if canary_count != EXPECTED_CANARY:
            global_errors.append(f"Canary count mismatch: got {canary_count}, expected {EXPECTED_CANARY}")

    passed_count = sum(1 for r in results if r["passed"])
    failed_count = len(results) - passed_count
    return {
        "kb_root": str(kb_root),
        "rerun_builders": rerun_builders,
        "public_only": public_only,
        "total": len(results),
        "passed": passed_count,
        "failed": failed_count,
        "canary_count": canary_count,
        "all_passed": len(results) > 0 and failed_count == 0 and len(global_errors) == 0,
        "by_module": dict(sorted(by_module.items())),
        "by_source": dict(sorted(by_source.items())),
        "by_split": dict(sorted(by_split.items())),
        "global_errors": global_errors,
        "results": results,
    }


def _print_summary(report: dict[str, Any]) -> None:
    print(
        f"KausalBench-120 Oracle Verification "
        f"(total={report['total']}, passed={report['passed']}, failed={report['failed']}, "
        f"canary={report['canary_count']}, rerun_builders={report['rerun_builders']}, public_only={report['public_only']})"
    )
    print(f"Modules: {report['by_module']}")
    print(f"Sources: {report['by_source']}")
    print(f"Splits : {report['by_split']}")
    print("-" * 86)
    for item in report["results"]:
        if not item["passed"] or item["warnings"]:
            status = "PASS" if item["passed"] else "FAIL"
            print(
                f"[{status}] {item['case_id']:<34} mod={item['module']} src={item['data_source']:<14} "
                f"split={item['split']:<7} kind={item['task_kind']:<14} builder={item['builder_status']}"
            )
            for warn in item["warnings"]:
                print(f"       WARN: {warn}")
            for err in item["errors"]:
                print(f"       ERR : {err}")
    for gerr in report["global_errors"]:
        print(f"[FAIL] GLOBAL: {gerr}")
    print("-" * 86)
    print("RESULT:", "ALL PASSED" if report["all_passed"] else "FAILED")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify KausalBench-120 cases, hashes, matrix, and dual-impl oracles")
    parser.add_argument("--kb-root", default=str(KB_ROOT), help="Path to eval/KausalBench root directory")
    parser.add_argument("--rerun-builders", action="store_true", help="Rerun each build_oracle.py and verify equivalence")
    parser.add_argument("--public-only", action="store_true", help="Verify only public-classic and public-synth cases")
    parser.add_argument("--allow-missing-private", action="store_true", help="Warn instead of fail if real-data inputs are absent")
    parser.add_argument("--no-matrix-check", action="store_true", help="Skip strict 120-case quota assertions")
    parser.add_argument("--workers", type=int, default=4, help="Parallel worker threads for --rerun-builders")
    parser.add_argument("--case", action="append", help="Filter specific case_id (repeatable)")
    parser.add_argument("--timeout", type=int, default=180, help="Per-builder subprocess timeout in seconds")
    parser.add_argument("--json-out", help="Optional path to write machine-readable summary JSON")
    args = parser.parse_args(argv)

    kb_root = Path(args.kb_root).resolve()
    repo_root = kb_root.parent.parent
    case_filter = set(args.case) if args.case else None
    report = verify_all_oracles(
        kb_root=kb_root,
        repo_root=repo_root,
        rerun_builders=args.rerun_builders,
        allow_missing_private=args.allow_missing_private,
        public_only=args.public_only,
        case_filter=case_filter,
        check_matrix=not args.no_matrix_check,
        workers=args.workers,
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
