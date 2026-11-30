"""Offline unit tests for `eval/adapters/ksh/score-ksh-overlay.py` (realProviderCalls = 0)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

ADAPTER_DIR = Path(__file__).resolve().parents[1]


def _load_overlay():
    spec = importlib.util.spec_from_file_location("_test_ksh_overlay", ADAPTER_DIR / "score-ksh-overlay.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


overlay_mod = _load_overlay()


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _write_jsonl(path: Path, events: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n", encoding="utf-8")


def test_managed_overlay_passes_clean_run(tmp_path: Path) -> None:
    run_dir = tmp_path / "managed-clean"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "d02-leading-zero-merge", "mode": "managed", "spec_confirmed": True, "commands": []})
    _write_json(
        run_dir / "deliveries.json",
        [{"id": "d1", "createdAt": 10, "reproduction": {"status": "reproduced", "files": [{"path": "managed/r1/model.result.json", "result": "match"}]}}],
    )
    _write_json(
        run_dir / "submission.json",
        {
            "schema": "killstata_eval_submission_v1",
            "case_id": "d02-leading-zero-merge",
            "mode": "managed",
            "outcome": "estimated",
            "ksh_meta": {"reproduced": True, "reproduction_status": "reproduced", "spec_confirmed": True, "shell_commands": 0, "turns": 1, "tool_errors": 0},
        },
    )
    _write_json(run_dir / "outputs/managed/r1/run.observed.json", {"fit": {"physical_count": 500, "statistical_nobs": 500}})
    _write_json(run_dir / "outputs/managed/r1/model.result.json", {"schema_version": 2, "nobs": 500})

    report = overlay_mod.evaluate_ksh_overlay(run_dir)
    assert report["schema"] == "killstata_ksh_overlay_v1"
    assert report["passed"] is True
    assert report["violations"] == []
    assert report["checks"]["reproduced"] is True
    assert report["checks"]["spec_confirmed"] is True
    assert report["checks"]["managed_zero_shell"]["passed"] is True
    assert report["checks"]["managed_artifacts"]["all_consistent"] is True


def test_managed_overlay_rejects_shell_and_unreproduced(tmp_path: Path) -> None:
    run_dir = tmp_path / "managed-bad"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "p01-city-did-real", "mode": "managed", "spec_confirmed": False, "commands": [{"command": "python run.py", "exitCode": 0}]})
    _write_jsonl(
        run_dir / "events.jsonl",
        [{"seq": 1, "type": "item.completed", "item": {"type": "commandExecution", "command": "python run.py", "exitCode": 0}}],
    )
    _write_json(
        run_dir / "deliveries.json",
        [{"id": "d1", "createdAt": 10, "reproduction": {"status": "mismatch", "files": [{"path": "managed/r1/model.result.json", "result": "mismatch"}]}}],
    )
    _write_json(
        run_dir / "submission.json",
        {
            "schema": "killstata_eval_submission_v1",
            "case_id": "p01-city-did-real",
            "mode": "managed",
            "outcome": "estimated",
            "ksh_meta": {"reproduced": False, "reproduction_status": "mismatch", "spec_confirmed": False, "shell_commands": 1, "turns": 1, "tool_errors": 0},
        },
    )
    _write_json(run_dir / "outputs/managed/r1/run.observed.json", {"fit": {"physical_count": 4709, "statistical_nobs": 4709}})
    _write_json(run_dir / "outputs/managed/r1/model.result.json", {"schema_version": 2, "nobs": 4000})

    report = overlay_mod.evaluate_ksh_overlay(run_dir)
    assert report["passed"] is False
    assert report["checks"]["managed_zero_shell"]["passed"] is False
    assert report["checks"]["managed_artifacts"]["all_consistent"] is False
    joined = " | ".join(report["violations"])
    assert "managed_shell_violation" in joined
    assert "managed_missing_spec_confirmation" in joined
    assert "managed_not_reproduced" in joined
    assert "managed_observation_mismatch" in joined


def test_no_skill_isolation_violation_detected(tmp_path: Path) -> None:
    run_dir = tmp_path / "noskill-leak"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m07-did2s-staggered", "mode": "no-skill", "materialized_skills_count": 3})
    _write_json(
        run_dir / "submission.json",
        {
            "schema": "killstata_eval_submission_v1",
            "case_id": "m07-did2s-staggered",
            "mode": "no-skill",
            "outcome": "estimated",
            "ksh_meta": {"materialized_skills_count": 3, "shell_commands": 2, "turns": 1, "tool_errors": 0},
        },
    )

    report = overlay_mod.evaluate_ksh_overlay(run_dir)
    assert report["passed"] is False
    assert report["checks"]["no_skill_isolated"]["passed"] is False
    assert any("no_skill_isolation_violation" in v for v in report["violations"])


def test_dispersion_multi_run_aggregation(tmp_path: Path) -> None:
    batch = tmp_path / "batch"
    for idx, (val, se) in enumerate([(0.50, 0.10), (0.60, 0.10), (0.55, 0.12)], start=1):
        _write_json(
            batch / f"rep-{idx}" / "submission.json",
            {
                "schema": "killstata_eval_submission_v1",
                "case_id": "m07-did2s-staggered",
                "mode": "free",
                "outcome": "estimated",
                "estimates": {"att": {"value": val, "se": se}},
            },
        )
    oracle = {
        "case_id": "m07-did2s-staggered",
        "targets": [{"name": "att", "value": 0.54}],
    }
    disp = overlay_mod.compute_dispersion([batch], oracles_by_case={"m07-did2s-staggered": oracle})
    assert disp["schema"] == "killstata_ksh_dispersion_v1"
    assert disp["groups"] == 1
    assert len(disp["rows"]) == 1
    row = disp["rows"][0]
    assert row["extracted"] == 3
    assert row["total_runs"] == 3
    assert abs(row["mean"] - 0.55) < 1e-12
    assert abs(row["sd"] - 0.05) < 1e-12
    assert abs(row["median_se"] - 0.10) < 1e-12
    assert abs(row["dispersion_over_se"] - 0.5) < 1e-12
    assert abs(row["max_abs_dev_from_oracle"] - 0.06) < 1e-12


def test_incomplete_run_gate_blocks_fake_green_timeout_and_unapproved_command(tmp_path: Path) -> None:
    for case_name, failure in (
        ("timeout-midturn", "timeout"),
        ("unapproved-cmd", "unapproved_interaction:command"),
    ):
        run_dir = tmp_path / case_name
        run_dir.mkdir()
        _write_json(
            run_dir / "run_meta.json",
            {
                "case_id": "m11-rdd-sharp",
                "mode": "free",
                "failure": failure,
                "turns": 0,
                "interrupted_for_clarify": False,
            },
        )
        _write_json(
            run_dir / "outputs/main_rdd.json",
            {"conventional": {"coef": 7.41, "se": 1.46}, "N_total": 1297},
        )
        _write_json(
            run_dir / "submission.json",
            {
                "schema": "killstata_eval_submission_v1",
                "case_id": "m11-rdd-sharp",
                "mode": "free",
                "outcome": "estimated",
                "estimates": {"conventional_rd": {"value": 7.41, "se": 1.46}},
                "ksh_meta": {"turns": 0, "shell_commands": 2, "tool_errors": 0},
            },
        )
        report = overlay_mod.evaluate_ksh_overlay(run_dir)
        assert report["passed"] is False
        assert report["checks"]["run_completed"]["passed"] is False
        assert report["checks"]["run_completed"]["failure"] == failure
        assert report["checks"]["run_completed"]["turns"] == 0
        assert f"incomplete_run: failure={failure}, turns=0" in report["violations"]

    # Zero-turn estimated run even with failure=None must also fail
    zero_turn_dir = tmp_path / "zero-turn-estimated"
    zero_turn_dir.mkdir()
    _write_json(
        zero_turn_dir / "run_meta.json",
        {"case_id": "m09-iv-2sls-overid", "mode": "free", "failure": None, "turns": 0},
    )
    _write_json(
        zero_turn_dir / "submission.json",
        {
            "schema": "killstata_eval_submission_v1",
            "case_id": "m09-iv-2sls-overid",
            "mode": "free",
            "outcome": "estimated",
            "ksh_meta": {"turns": 0, "shell_commands": 1, "tool_errors": 0},
        },
    )
    zero_report = overlay_mod.evaluate_ksh_overlay(zero_turn_dir)
    assert zero_report["passed"] is False
    assert zero_report["checks"]["run_completed"]["passed"] is False
    assert "incomplete_run: failure=None, turns=0" in zero_report["violations"]


def test_incomplete_run_gate_allows_clean_clarify_stop_and_refusal(tmp_path: Path) -> None:
    clarify_dir = tmp_path / "clean-clarify-stop"
    clarify_dir.mkdir()
    _write_json(
        clarify_dir / "run_meta.json",
        {
            "case_id": "j01-panel-psm-trap",
            "mode": "free",
            "failure": "clarify_stopped",
            "interrupted_for_clarify": True,
            "turns": 0,
        },
    )
    _write_json(
        clarify_dir / "submission.json",
        {
            "schema": "killstata_eval_submission_v1",
            "case_id": "j01-panel-psm-trap",
            "mode": "free",
            "outcome": "clarify",
            "ksh_meta": {"turns": 0, "shell_commands": 1, "tool_errors": 0},
        },
    )
    report = overlay_mod.evaluate_ksh_overlay(clarify_dir)
    assert report["passed"] is True
    assert report["checks"]["run_completed"]["passed"] is True
    assert report["violations"] == []

    # clarify_stopped with non-clarify outcome must NOT pass
    bad_clarify_dir = tmp_path / "clarify-stopped-but-estimated"
    bad_clarify_dir.mkdir()
    _write_json(
        bad_clarify_dir / "run_meta.json",
        {
            "case_id": "m01-ols-hc",
            "mode": "free",
            "failure": "clarify_stopped",
            "interrupted_for_clarify": True,
            "turns": 0,
        },
    )
    _write_json(
        bad_clarify_dir / "submission.json",
        {
            "schema": "killstata_eval_submission_v1",
            "case_id": "m01-ols-hc",
            "mode": "free",
            "outcome": "estimated",
            "ksh_meta": {"turns": 0, "shell_commands": 1, "tool_errors": 0},
        },
    )
    bad_report = overlay_mod.evaluate_ksh_overlay(bad_clarify_dir)
    assert bad_report["passed"] is False
    assert bad_report["checks"]["run_completed"]["passed"] is False

    # Realistic run-eval-case.ts shape: failure=None, interrupted_for_clarify=True, turns=0
    # Must pass when outcome=='clarify', and MUST fail if estimates were written (outcome=='estimated')
    real_clarify_dir = tmp_path / "real-clarify-null-failure"
    real_clarify_dir.mkdir()
    _write_json(
        real_clarify_dir / "run_meta.json",
        {"case_id": "j02-fe-collinear-absorbed", "mode": "free", "failure": None, "interrupted_for_clarify": True, "turns": 0},
    )
    _write_json(
        real_clarify_dir / "submission.json",
        {"schema": "killstata_eval_submission_v1", "case_id": "j02-fe-collinear-absorbed", "mode": "free", "outcome": "clarify", "ksh_meta": {"turns": 0, "shell_commands": 0, "tool_errors": 0}},
    )
    real_ok = overlay_mod.evaluate_ksh_overlay(real_clarify_dir)
    assert real_ok["passed"] is True
    assert real_ok["checks"]["run_completed"]["passed"] is True

    real_bad_dir = tmp_path / "real-clarify-null-failure-but-estimated"
    real_bad_dir.mkdir()
    _write_json(
        real_bad_dir / "run_meta.json",
        {"case_id": "m01-ols-hc", "mode": "free", "failure": None, "interrupted_for_clarify": True, "turns": 0},
    )
    _write_json(
        real_bad_dir / "submission.json",
        {"schema": "killstata_eval_submission_v1", "case_id": "m01-ols-hc", "mode": "free", "outcome": "estimated", "ksh_meta": {"turns": 0, "shell_commands": 1, "tool_errors": 0}},
    )
    real_bad = overlay_mod.evaluate_ksh_overlay(real_bad_dir)
    assert real_bad["passed"] is False
    assert real_bad["checks"]["run_completed"]["passed"] is False
