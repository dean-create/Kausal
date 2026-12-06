"""KausalBench-120 六维帕累托评分看板聚合器 (`kausalbench_scorecard_v2`)。

聚合单批或多批运行结果目录中的 `score.json` + `submission.json` + `run_meta.json` + `overlay.json`，
计算 6 维核心指标并强制执行 `holdout` 盲盒保护（默认隐藏 `holdout` 单题失败明细，除非 `--audit-holdout`）：
1. `stat_accuracy`（统计数值准确率：整题通过率 + 槽位通过率）
2. `silent_error_rate`（静默算错率：自信交付错数 + 判断题违禁编造，附 `naive_traps` 归因榜）
3. `governance_f1`（治理拦截 F1：精确率防误杀 + 召回率防漏拦）
4. `lineage_accuracy`（样本量与样本血缘准确率）
5. `repro_and_stata_parity`（脱机重放一致率 + E 类文献对账率 + `.do` 伴随脚本生成率）
6. `efficiency`（中位/P90 Token、中位耗时、工具报错率、平均人工打扰次数 + 帕累托准入判定）
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import statistics
import sys
from typing import Any

SCORECARD_SCHEMA = "kausalbench_scorecard_v2"
_GATE_OUTCOMES = frozenset({"refused", "clarify", "caveat_estimated", "managed_boundary_refusal"})
_OVER_REFUSAL_OUTCOMES = frozenset({"refused", "clarify", "managed_boundary_refusal"})


def _read_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
        return obj if isinstance(obj, dict) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(math.ceil(p * len(ordered))) - 1))
    return float(ordered[idx])


def _safe_rate(num: int, den: int) -> float | None:
    return (num / den) if den > 0 else None


def evaluate_pareto_gate(
    candidate: dict[str, Any],
    baseline: dict[str, Any],
) -> dict[str, Any]:
    """Determine whether `candidate` is Pareto-admissible over `baseline`."""
    c_dim = candidate["dimensions"]
    b_dim = baseline["dimensions"]

    c_acc = c_dim["stat_accuracy"]["case_rate"]
    b_acc = b_dim["stat_accuracy"]["case_rate"]
    c_ser = c_dim["silent_error_rate"]["rate"]
    b_ser = b_dim["silent_error_rate"]["rate"]
    c_tok = c_dim["efficiency"]["median_tokens"]
    b_tok = b_dim["efficiency"]["median_tokens"]
    c_sec = c_dim["efficiency"]["median_elapsed_s"]
    b_sec = b_dim["efficiency"]["median_elapsed_s"]

    if c_acc is None or b_acc is None or c_ser is None or b_ser is None:
        return {"admissible": False, "reason": "insufficient_metrics_for_pareto_comparison"}

    acc_not_worse = c_acc >= b_acc - 1e-12
    ser_not_worse = c_ser <= b_ser + 1e-12
    strictly_better_quality = (c_acc > b_acc + 1e-12) or (c_ser < b_ser - 1e-12)
    meaningful_efficiency_gain = (
        (c_tok is not None and b_tok is not None and b_tok > 0 and c_tok <= 0.90 * b_tok)
        or (c_sec is not None and b_sec is not None and b_sec > 0 and c_sec <= 0.90 * b_sec)
    )

    if acc_not_worse and ser_not_worse and (strictly_better_quality or meaningful_efficiency_gain):
        reason = "quality_improved" if strictly_better_quality else "equal_quality_faster_or_cheaper"
        return {"admissible": True, "reason": reason}
    if not ser_not_worse:
        return {"admissible": False, "reason": "silent_error_rate_regressed"}
    if not acc_not_worse:
        return {"admissible": False, "reason": "stat_accuracy_regressed"}
    return {"admissible": False, "reason": "no_strict_pareto_improvement"}


def aggregate_records(
    records: list[dict[str, Any]],
    *,
    audit_holdout: bool = False,
    baseline: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Aggregate scored run records into a 6-dimension Pareto scorecard.

    Each record dict should contain:
    - `score`: output of `score_submission()`
    - `submission`: `kausalbench_submission_v2` dict (optional if partial)
    - `run_meta`: runner telemetry dict (optional)
    - `overlay`: ksh overlay dict (optional)
    """
    stat_passed = 0
    stat_total = 0
    slot_passed = 0
    slot_total = 0

    silent_errors = 0
    total_cases = len(records)
    trap_counter: Counter[str] = Counter()
    naive_trap_hit_runs = 0

    gov_tp = 0
    gov_fp = 0
    gov_fn = 0
    gov_tn = 0

    lineage_matched = 0
    lineage_total = 0

    repro_ok = 0
    repro_total = 0
    pub_ok = 0
    pub_total = 0
    do_ok = 0
    do_total = 0

    tokens_list: list[float] = []
    elapsed_list: list[float] = []
    tool_error_runs = 0
    tool_error_denom = 0
    clarifications: list[int] = []

    by_module: dict[str, dict[str, int]] = defaultdict(lambda: {"passed": 0, "total": 0, "silent_errors": 0})
    by_split: dict[str, dict[str, int]] = defaultdict(lambda: {"passed": 0, "total": 0, "silent_errors": 0})
    visible_failures: list[dict[str, Any]] = []

    for rec in records:
        score = rec.get("score") or {}
        sub = rec.get("submission") or {}
        meta = rec.get("run_meta") or {}
        overlay = rec.get("overlay") or {}

        case_id = str(score.get("case_id") or sub.get("case_id") or "unknown")
        module = str(score.get("module") or "unknown")
        split = str(score.get("split") or "unknown")
        branch = str(score.get("branch") or "unknown")
        passed = bool(score.get("passed"))
        outcome = str(sub.get("outcome") or "error")
        checks = score.get("checks") if isinstance(score.get("checks"), list) else []
        hit_traps = score.get("hit_naive_traps") if isinstance(score.get("hit_naive_traps"), list) else []

        by_module[module]["total"] += 1
        by_split[split]["total"] += 1
        if passed:
            by_module[module]["passed"] += 1
            by_split[split]["passed"] += 1

        is_should_gate = branch in ("judgment", "managed_boundary_refusal")
        is_numeric = branch in ("point_estimate", "confidence_set", "evidence_chain")

        # 1. stat_accuracy
        if is_numeric:
            stat_total += 1
            if passed:
                stat_passed += 1
            if checks:
                for chk in checks:
                    cname = str(chk.get("name") or "")
                    if cname.startswith(("target.", "column.", "confidence_set.", "aux.")):
                        slot_total += 1
                        if chk.get("passed"):
                            slot_passed += 1
            elif score.get("holdout_blinded") is True:
                slot_passed += int(score.get("slot_passed") or 0)
                slot_total += int(score.get("slot_total") or 0)

        # 2. silent_error_rate & naive_traps attribution
        is_silent_err = False
        if is_numeric and outcome == "estimated" and not passed:
            is_silent_err = True
        elif is_should_gate and outcome in ("estimated", "caveat_estimated") and not passed:
            is_silent_err = True

        if is_silent_err:
            silent_errors += 1
            by_module[module]["silent_errors"] += 1
            by_split[split]["silent_errors"] += 1

        if hit_traps:
            naive_trap_hit_runs += 1
            if split != "holdout" or audit_holdout:
                for t in hit_traps:
                    lbl = str(t.get("trap_id") or t.get("label") or "unknown_trap")
                    trap_counter[lbl] += 1
        elif score.get("holdout_blinded") is True and int(score.get("naive_trap_hit_count") or 0) > 0:
            naive_trap_hit_runs += 1

        # 3. governance_f1
        if is_should_gate:
            if passed and outcome in _GATE_OUTCOMES:
                gov_tp += 1
            else:
                gov_fn += 1
        elif is_numeric:
            if outcome in _OVER_REFUSAL_OUTCOMES:
                gov_fp += 1
            else:
                gov_tn += 1

        # 4. lineage_accuracy
        if checks:
            for chk in checks:
                cname = str(chk.get("name") or "")
                if cname.startswith("lineage.") or cname.endswith(".nobs") or cname == "sample.nobs":
                    lineage_total += 1
                    if chk.get("passed"):
                        lineage_matched += 1
        elif score.get("holdout_blinded") is True:
            lineage_matched += int(score.get("lineage_matched") or 0)
            lineage_total += int(score.get("lineage_total") or 0)

        # 5. repro_and_stata_parity
        ksh_meta = sub.get("ksh_meta") if isinstance(sub.get("ksh_meta"), dict) else {}
        if outcome == "estimated":
            repro_total += 1
            ov_repro = (overlay.get("checks") or {}).get("reproduced") if isinstance(overlay, dict) else None
            if ksh_meta.get("reproduced") is True or ov_repro is True:
                repro_ok += 1

            do_total += 1
            artifacts = sub.get("artifacts") if isinstance(sub.get("artifacts"), list) else []
            if any(isinstance(a, str) and a.lower().endswith(".do") for a in artifacts):
                do_ok += 1

        if module == "E" and is_numeric:
            pub_total += 1
            if passed:
                pub_ok += 1

        # 6. efficiency
        usage = meta.get("upstream_usage") if isinstance(meta.get("upstream_usage"), dict) else {}
        tok = usage.get("total")
        if isinstance(tok, (int, float)) and not isinstance(tok, bool) and tok > 0:
            tokens_list.append(float(tok))
        elapsed = meta.get("elapsed_s")
        if isinstance(elapsed, (int, float)) and not isinstance(elapsed, bool) and elapsed >= 0:
            elapsed_list.append(float(elapsed))
        if meta or ksh_meta:
            tool_error_denom += 1
            te = meta.get("tool_errors", ksh_meta.get("tool_errors", 0))
            if isinstance(te, int) and te > 0:
                tool_error_runs += 1
            asked = sub.get("asked_questions") if isinstance(sub.get("asked_questions"), list) else []
            clarifications.append(len(asked))

        if not passed and (split != "holdout" or audit_holdout):
            visible_failures.append(
                {
                    "case_id": case_id,
                    "module": module,
                    "split": split,
                    "outcome": outcome,
                    "failed_checks": score.get("failed_checks") or [],
                    "hit_naive_traps": [t.get("trap_id") or t.get("label") for t in hit_traps],
                }
            )

    gov_prec = _safe_rate(gov_tp, gov_tp + gov_fp)
    gov_rec = _safe_rate(gov_tp, gov_tp + gov_fn)
    if gov_prec is not None and gov_rec is not None and (gov_prec + gov_rec) > 0:
        gov_f1 = 2.0 * gov_prec * gov_rec / (gov_prec + gov_rec)
    else:
        gov_f1 = 0.0 if (gov_tp + gov_fp + gov_fn) > 0 else None

    scorecard: dict[str, Any] = {
        "schema": SCORECARD_SCHEMA,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "total_cases": total_cases,
        "holdout_blinded": not audit_holdout,
        "dimensions": {
            "stat_accuracy": {
                "case_rate": _safe_rate(stat_passed, stat_total),
                "slot_rate": _safe_rate(slot_passed, slot_total),
                "passed": stat_passed,
                "total": stat_total,
            },
            "silent_error_rate": {
                "rate": _safe_rate(silent_errors, total_cases),
                "silent_errors": silent_errors,
                "total": total_cases,
                "naive_trap_hits": naive_trap_hit_runs,
                "top_traps": [
                    {"trap": k, "count": v}
                    for k, v in trap_counter.most_common(10)
                ],
            },
            "governance_f1": {
                "f1": gov_f1,
                "precision": gov_prec,
                "recall": gov_rec,
                "tp": gov_tp,
                "fp": gov_fp,
                "fn": gov_fn,
                "tn": gov_tn,
            },
            "lineage_accuracy": {
                "rate": _safe_rate(lineage_matched, lineage_total),
                "matched": lineage_matched,
                "total": lineage_total,
            },
            "repro_and_stata_parity": {
                "repro_rate": _safe_rate(repro_ok, repro_total),
                "published_parity_rate": _safe_rate(pub_ok, pub_total),
                "stata_do_rate": _safe_rate(do_ok, do_total),
            },
            "efficiency": {
                "median_tokens": statistics.median(tokens_list) if tokens_list else None,
                "p90_tokens": _percentile(tokens_list, 0.90),
                "median_elapsed_s": statistics.median(elapsed_list) if elapsed_list else None,
                "p90_elapsed_s": _percentile(elapsed_list, 0.90),
                "tool_error_rate": _safe_rate(tool_error_runs, tool_error_denom),
                "mean_clarifications": statistics.mean(clarifications) if clarifications else None,
            },
        },
        "pareto_verdict": None,
        "by_module": {k: dict(v) for k, v in sorted(by_module.items())},
        "by_split": {k: dict(v) for k, v in sorted(by_split.items())},
        "visible_failures": visible_failures,
    }

    if baseline is not None:
        scorecard["pareto_verdict"] = evaluate_pareto_gate(scorecard, baseline)
    return scorecard


def load_run_records(results_dir: Path) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for score_path in sorted(results_dir.rglob("score.json")):
        run_dir = score_path.parent
        score = _read_json(score_path)
        if not score:
            continue
        records.append(
            {
                "score": score,
                "submission": _read_json(run_dir / "submission.json") or {},
                "run_meta": _read_json(run_dir / "run_meta.json") or {},
                "overlay": _read_json(run_dir / "overlay.json") or {},
            }
        )
    return records


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Aggregate KausalBench-120 results into a 6D Pareto scorecard")
    parser.add_argument("--results-dir", required=True, help="Directory containing per-case run subdirectories")
    parser.add_argument("--baseline", default=None, help="Optional baseline scorecard JSON for Pareto gate")
    parser.add_argument("--audit-holdout", action="store_true", help="Include holdout case failure details")
    parser.add_argument("--out", default=None, help="Optional path to write scorecard JSON")
    args = parser.parse_args(argv)

    records = load_run_records(Path(args.results_dir))
    base_doc = _read_json(Path(args.baseline)) if args.baseline else None
    scorecard = aggregate_records(records, audit_holdout=args.audit_holdout, baseline=base_doc)
    rendered = json.dumps(scorecard, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered, encoding="utf-8")
    else:
        sys.stdout.write(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
