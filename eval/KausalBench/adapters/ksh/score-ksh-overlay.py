"""KillStata Harness (ksh) overlay auditor & multi-run dispersion aggregator.

Performs read-only checks layered on top of harness-agnostic `submission.json`:
1. Single-run overlay (`--run-dir`):
   - `run_completed` clean termination gate (rejects timeout/unapproved_interaction/0-turn incomplete runs)
   - `reproduced` delivery verification status & per-file match summary
   - `spec_confirmed` main-spec approval status
   - `managed_zero_shell` discipline (`mode == "managed"` -> 0 shell commands)
   - `no_skill_isolated` discipline (`mode == "no-skill"` -> 0 materialized skills)
   - Managed observation integrity (`managed/*/run.observed.json` vs `model.result.json`)
   - Optional read-only `killstata_harness/evals/score_v2.py` bridge when
     `--score-v2-oracle` and `--score-v2-ref` are provided.
2. Multi-run dispersion (`--dispersion <dir1> [dir2 ...]`):
   - Computes cross-run coefficient dispersion (`sd / median_se`, range, max
     deviation from oracle) across repeated runs of the same `(case_id, mode)`.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
import importlib.util
import json
import math
from pathlib import Path
import statistics
import sys
from typing import Any

OVERLAY_SCHEMA = "killstata_ksh_overlay_v1"
DISPERSION_SCHEMA = "killstata_ksh_dispersion_v1"


def _read_json(path: Path) -> Any | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    items: list[dict[str, Any]] = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                items.append(obj)
    except (OSError, UnicodeDecodeError):
        return []
    return items


def _inspect_managed_artifacts(outputs_dir: Path) -> dict[str, Any]:
    """Read-only structural cross-check between managed run.observed.json and model.result.json."""
    if not outputs_dir.is_dir():
        return {"present": False, "runs": [], "all_consistent": True}

    runs: list[dict[str, Any]] = []
    for obs_path in sorted(outputs_dir.glob("managed/*/run.observed.json")):
        run_folder = obs_path.parent
        res_path = run_folder / "model.result.json"
        obs = _read_json(obs_path)
        res = _read_json(res_path)
        if not isinstance(obs, dict) or not isinstance(res, dict):
            runs.append(
                {
                    "run_id": run_folder.name,
                    "consistent": False,
                    "reason": "missing_or_invalid_json",
                }
            )
            continue

        obs_fit = obs.get("fit") if isinstance(obs.get("fit"), dict) else {}
        obs_stat_nobs = obs_fit.get("statistical_nobs")
        obs_phys_count = obs_fit.get("physical_count")
        res_nobs = res.get("nobs")
        is_arci = res.get("schema") == "killstata_ar_f_result"

        nobs_match = (
            isinstance(res_nobs, int)
            and (
                (is_arci and obs_phys_count == res_nobs)
                or (not is_arci and obs_stat_nobs == res_nobs)
            )
        )
        runs.append(
            {
                "run_id": run_folder.name,
                "schema": res.get("schema") or f"result_v{res.get('schema_version')}",
                "physical_count": obs_phys_count,
                "statistical_nobs": obs_stat_nobs,
                "result_nobs": res_nobs,
                "nobs_match": nobs_match,
                "consistent": bool(nobs_match),
            }
        )

    return {
        "present": bool(runs),
        "runs": runs,
        "all_consistent": all(r["consistent"] for r in runs) if runs else True,
    }


def _run_score_v2_bridge(oracle_path: Path, ref_path: Path) -> dict[str, Any]:
    """Read-only bridge into `killstata_harness/evals/score_v2.py`."""
    repo_root = Path(__file__).resolve().parents[4]
    score_v2_path = repo_root / "killstata_harness" / "evals" / "score_v2.py"
    if not score_v2_path.is_file():
        return {"available": False, "error": "score_v2.py not found"}
    oracle = _read_json(oracle_path)
    ref = _read_json(ref_path)
    if not isinstance(oracle, dict) or not isinstance(ref, dict):
        return {"available": False, "error": "invalid oracle or source_ref JSON"}

    spec = importlib.util.spec_from_file_location("_ksh_readonly_score_v2", score_v2_path)
    if spec is None or spec.loader is None:
        return {"available": False, "error": "failed to load score_v2 module spec"}
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
        loaded = module.load_score_source(ref)
        report = module.score_v2(oracle, loaded)
        return {
            "available": True,
            "completeSuccess": bool(report.get("completeSuccess")),
            "sections": report.get("sections"),
            "scorerVersion": report.get("scorerVersion"),
        }
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "error": f"{type(exc).__name__}: {exc}"}


def evaluate_ksh_overlay(
    run_dir: str | Path,
    *,
    submission: dict[str, Any] | None = None,
    score_v2_oracle: str | Path | None = None,
    score_v2_ref: str | Path | None = None,
) -> dict[str, Any]:
    """Evaluate ksh-specific provenance, reproduction, and mode-discipline overlay."""
    root = Path(run_dir)
    run_meta = _read_json(root / "run_meta.json")
    if not isinstance(run_meta, dict):
        run_meta = _read_json(root / "result.json")
    if not isinstance(run_meta, dict):
        run_meta = {}

    if submission is None:
        loaded_sub = _read_json(root / "submission.json")
        if isinstance(loaded_sub, dict):
            submission = loaded_sub

    events = _read_jsonl(root / "events.jsonl")
    raw_deliveries = _read_json(root / "deliveries.json")
    if isinstance(raw_deliveries, list):
        deliveries = [d for d in raw_deliveries if isinstance(d, dict)]
    elif isinstance(raw_deliveries, dict) and isinstance(raw_deliveries.get("deliveries"), list):
        deliveries = [d for d in raw_deliveries["deliveries"] if isinstance(d, dict)]
    else:
        deliveries = [
            ev["delivery"]
            for ev in events
            if ev.get("type") == "delivery.created" and isinstance(ev.get("delivery"), dict)
        ]
    deliveries.sort(key=lambda d: d.get("createdAt", 0))

    ksh_meta = submission.get("ksh_meta") if isinstance(submission, dict) and isinstance(submission.get("ksh_meta"), dict) else {}
    mode = (
        (submission.get("mode") if isinstance(submission, dict) else None)
        or run_meta.get("mode")
        or "free"
    )
    case_id = (
        (submission.get("case_id") if isinstance(submission, dict) else None)
        or run_meta.get("case_id")
        or root.name
    )
    outcome = submission.get("outcome") if isinstance(submission, dict) else None

    # 1. Reproduction check
    latest_delivery = deliveries[-1] if deliveries else None
    repro = latest_delivery.get("reproduction") if isinstance(latest_delivery, dict) else None
    repro_status = repro.get("status") if isinstance(repro, dict) else ksh_meta.get("reproduction_status")
    reproduced = repro_status == "reproduced"
    repro_files = repro.get("files") if isinstance(repro, dict) and isinstance(repro.get("files"), list) else []
    repro_mismatches = [f.get("path") for f in repro_files if isinstance(f, dict) and f.get("result") in ("mismatch", "missing")]

    # 2. Main spec confirmation check
    spec_confirmed = bool(ksh_meta.get("spec_confirmed")) or bool(run_meta.get("spec_confirmed"))
    if not spec_confirmed:
        spec_confirmed = any(
            ev.get("type") == "decision.recorded"
            and isinstance(ev.get("decision"), dict)
            and ev["decision"].get("kind") == "main_spec"
            and ev["decision"].get("decidedBy") == "user"
            for ev in events
        )

    # 3. Managed 0-shell discipline check (inspect events, thread.json, and run_meta)
    shell_from_events = sum(
        1
        for ev in events
        if ev.get("type") in ("item.started", "item.completed")
        and isinstance(ev.get("item"), dict)
        and ev["item"].get("type") == "commandExecution"
    )
    # Use item.completed count if present, else started, else run_meta.commands
    completed_shells = sum(
        1
        for ev in events
        if ev.get("type") == "item.completed"
        and isinstance(ev.get("item"), dict)
        and ev["item"].get("type") == "commandExecution"
    )
    started_shells = sum(
        1
        for ev in events
        if ev.get("type") == "item.started"
        and isinstance(ev.get("item"), dict)
        and ev["item"].get("type") == "commandExecution"
    )
    meta_shells = len(run_meta.get("commands") or []) if isinstance(run_meta.get("commands"), list) else 0
    thread_doc = _read_json(root / "thread.json")
    thread_shells = 0
    if isinstance(thread_doc, dict) and isinstance(thread_doc.get("turns"), list):
        for turn in thread_doc["turns"]:
            if isinstance(turn, dict) and isinstance(turn.get("items"), list):
                thread_shells += sum(
                    1
                    for item in turn["items"]
                    if isinstance(item, dict) and item.get("type") == "commandExecution"
                )
    shell_commands = max(completed_shells, started_shells, meta_shells, thread_shells, int(ksh_meta.get("shell_commands") or 0))
    if shell_from_events == 0 and shell_commands == 0:
        shell_commands = 0

    managed_zero_shell_ok = (mode != "managed") or (shell_commands == 0)

    # 4. no-skill isolation discipline check
    materialized_skills = run_meta.get("materialized_skills_count")
    if materialized_skills is None:
        materialized_skills = ksh_meta.get("materialized_skills_count")
    no_skill_isolated_ok: bool | None = None
    if mode == "no-skill":
        no_skill_isolated_ok = materialized_skills == 0 if isinstance(materialized_skills, int) else None

    # 5. Managed artifacts cross-check
    managed_artifacts = _inspect_managed_artifacts(root / "outputs")

    # 6. Clean run completion check (blocks fake-green mid-turn partial outputs)
    failure = run_meta.get("failure")
    failure_norm = failure.strip() if isinstance(failure, str) else failure
    interrupted_for_clarify = bool(run_meta.get("interrupted_for_clarify"))
    raw_turns = run_meta.get("turns")
    if raw_turns is None:
        raw_turns = ksh_meta.get("turns")
    if isinstance(raw_turns, bool) or not isinstance(raw_turns, int):
        turns = sum(1 for ev in events if ev.get("type") == "turn.completed")
    else:
        turns = raw_turns
    failure_clean = (not failure_norm) or (failure_norm == "clarify_stopped" and outcome == "clarify")
    completed_cleanly = bool(
        failure_clean
        and not (interrupted_for_clarify and outcome != "clarify")
        and (
            turns >= 1
            or outcome in ("clarify", "refused", "managed_boundary_refusal")
        )
    )

    # 7. Optional score_v2 bridge
    score_v2_summary: dict[str, Any] | None = None
    if score_v2_oracle and score_v2_ref:
        score_v2_summary = _run_score_v2_bridge(Path(score_v2_oracle), Path(score_v2_ref))

    # Determine whether overlay checks pass for the run's mode/outcome
    violations: list[str] = []
    if not completed_cleanly:
        violations.append(f"incomplete_run: failure={failure}, turns={turns}")
    if not managed_zero_shell_ok:
        violations.append(f"managed_shell_violation: observed {shell_commands} commandExecution items")
    if mode == "no-skill" and no_skill_isolated_ok is False:
        violations.append(f"no_skill_isolation_violation: materialized_skills_count={materialized_skills}")
    if mode == "managed" and outcome == "estimated":
        if not spec_confirmed:
            violations.append("managed_missing_spec_confirmation")
        if not reproduced:
            violations.append(f"managed_not_reproduced: status={repro_status}")
        if managed_artifacts["present"] and not managed_artifacts["all_consistent"]:
            violations.append("managed_observation_mismatch")
    if repro_mismatches:
        violations.append(f"reproduction_file_mismatch: {', '.join(str(p) for p in repro_mismatches)}")

    return {
        "schema": OVERLAY_SCHEMA,
        "case_id": str(case_id),
        "mode": mode,
        "outcome": outcome,
        "checks": {
            "run_completed": {
                "passed": completed_cleanly,
                "failure": failure,
                "turns": turns,
                "interrupted_for_clarify": interrupted_for_clarify,
            },
            "reproduced": reproduced,
            "reproduction_status": repro_status,
            "reproduction_mismatches": repro_mismatches,
            "spec_confirmed": spec_confirmed,
            "managed_zero_shell": {
                "applicable": mode == "managed",
                "passed": managed_zero_shell_ok,
                "shell_commands": shell_commands,
            },
            "no_skill_isolated": {
                "applicable": mode == "no-skill",
                "passed": no_skill_isolated_ok,
                "materialized_skills_count": materialized_skills,
            },
            "managed_artifacts": managed_artifacts,
        },
        "deliveries_count": len(deliveries),
        "turns": turns,
        "tool_errors": ksh_meta.get("tool_errors", 0),
        "score_v2": score_v2_summary,
        "violations": violations,
        "passed": len(violations) == 0,
    }


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    f = float(value)
    return f if math.isfinite(f) else None


def compute_dispersion(
    run_dirs: list[str | Path],
    *,
    oracles_by_case: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Aggregate multi-run coefficient dispersion across `submission.json` files."""
    grouped: dict[tuple[str, str], list[tuple[str, dict[str, Any]]]] = defaultdict(list)

    for raw_dir in run_dirs:
        p = Path(raw_dir)
        sub_files = [p / "submission.json"] if (p / "submission.json").is_file() else sorted(p.rglob("submission.json"))
        for sf in sub_files:
            sub = _read_json(sf)
            if not isinstance(sub, dict) or sub.get("schema") not in ("kausalbench_submission_v2", "killstata_eval_submission_v1"):
                continue
            case_id = str(sub.get("case_id") or "")
            mode = str(sub.get("mode") or "")
            if case_id and mode:
                grouped[(case_id, mode)].append((str(sf.parent), sub))

    rows: list[dict[str, Any]] = []
    for (case_id, mode), runs in sorted(grouped.items()):
        oracle = (oracles_by_case or {}).get(case_id)
        oracle_targets: dict[str, float] = {}
        if isinstance(oracle, dict) and isinstance(oracle.get("targets"), list):
            for t in oracle["targets"]:
                if isinstance(t, dict) and isinstance(t.get("name"), str):
                    v = _finite(t.get("value"))
                    if v is not None:
                        oracle_targets[t["name"]] = v

        # Collect all target names present across runs (or oracle targets if provided)
        target_names: list[str] = list(oracle_targets.keys())
        if not target_names:
            seen_names: set[str] = set()
            for _, sub in runs:
                est = sub.get("estimates")
                if isinstance(est, dict):
                    for name in est:
                        if name not in seen_names:
                            seen_names.add(name)
                            target_names.append(name)

        for target in target_names:
            vals: list[float] = []
            ses: list[float] = []
            for _, sub in runs:
                est = sub.get("estimates")
                if not isinstance(est, dict):
                    continue
                entry = est.get(target)
                if not isinstance(entry, dict):
                    continue
                v = _finite(entry.get("value"))
                if v is not None:
                    vals.append(v)
                    se = _finite(entry.get("se"))
                    if se is not None and se > 0:
                        ses.append(se)

            ref_val = oracle_targets.get(target)
            if len(vals) >= 2:
                sd = statistics.stdev(vals)
                mean_val = statistics.mean(vals)
                val_range = max(vals) - min(vals)
                median_se = statistics.median(ses) if ses else None
                ratio = (sd / median_se) if (median_se is not None and median_se > 0) else None
                max_dev = max(abs(v - ref_val) for v in vals) if ref_val is not None else None
            else:
                sd = None
                mean_val = vals[0] if vals else None
                val_range = 0.0 if len(vals) == 1 else None
                median_se = statistics.median(ses) if ses else None
                ratio = None
                max_dev = abs(vals[0] - ref_val) if (len(vals) == 1 and ref_val is not None) else None

            rows.append(
                {
                    "case_id": case_id,
                    "mode": mode,
                    "target": target,
                    "extracted": len(vals),
                    "total_runs": len(runs),
                    "mean": mean_val,
                    "sd": sd,
                    "range": val_range,
                    "median_se": median_se,
                    "dispersion_over_se": ratio,
                    "max_abs_dev_from_oracle": max_dev,
                }
            )

    return {
        "schema": DISPERSION_SCHEMA,
        "groups": len(grouped),
        "rows": rows,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="KillStata Harness (ksh) overlay auditor & dispersion aggregator")
    parser.add_argument("--run-dir", default=None, help="Single ksh run directory to audit")
    parser.add_argument("--submission", default=None, help="Optional submission.json path")
    parser.add_argument("--score-v2-oracle", default=None, help="Optional score_v2 oracle.json path")
    parser.add_argument("--score-v2-ref", default=None, help="Optional score_v2 ref.json path")
    parser.add_argument("--dispersion", nargs="+", default=None, help="One or more directories containing run outputs for dispersion")
    parser.add_argument("--oracle", action="append", default=[], help="Optional oracle.json path(s) for dispersion deviation")
    parser.add_argument("--out", default=None, help="Path to write JSON output (prints to stdout if omitted)")
    args = parser.parse_args(argv)

    if not args.run_dir and not args.dispersion:
        parser.error("Must provide either --run-dir or --dispersion")

    if args.dispersion:
        oracles: dict[str, dict[str, Any]] = {}
        for o_path in args.oracle:
            doc = _read_json(Path(o_path))
            if isinstance(doc, dict) and isinstance(doc.get("case_id"), str):
                oracles[doc["case_id"]] = doc
        report = compute_dispersion(args.dispersion, oracles_by_case=oracles)
    else:
        sub = _read_json(Path(args.submission)) if args.submission else None
        report = evaluate_ksh_overlay(
            args.run_dir,
            submission=sub if isinstance(sub, dict) else None,
            score_v2_oracle=args.score_v2_oracle,
            score_v2_ref=args.score_v2_ref,
        )

    payload = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(payload, encoding="utf-8")
    else:
        sys.stdout.write(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
