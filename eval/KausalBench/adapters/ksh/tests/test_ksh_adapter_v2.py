"""Unit tests for KausalBench v2 ksh adapter (normalize.py & score-ksh-overlay.py)."""

from __future__ import annotations

import json
from pathlib import Path

from eval.KausalBench.adapters.ksh.normalize import normalize_run
from eval.KausalBench.scorer.score_submission import load_schema, validate_against_schema


def test_normalize_v2_extracts_columns_lineage_and_markdown_fallback(tmp_path: Path) -> None:
    run_dir = tmp_path / "run_d01"
    out_dir = run_dir / "outputs"
    out_dir.mkdir(parents=True)

    (run_dir / "run_meta.json").write_text(
        json.dumps({"case_id": "kb_d01_demo", "mode": "free", "turns": 2, "tool_errors": 0}),
        encoding="utf-8",
    )
    (run_dir / "events.jsonl").write_text("", encoding="utf-8")
    (run_dir / "deliveries.json").write_text(
        json.dumps([{"createdAt": 1, "reproduction": {"status": "reproduced"}, "ledger": {"mainSpecId": "s1"}}]),
        encoding="utf-8",
    )
    (out_dir / "sample_flow.json").write_text(
        json.dumps({"steps": [{"step": "raw", "nobs": 5000}, {"step": "final", "nobs": 4709}]}),
        encoding="utf-8",
    )
    (run_dir / "final_text.txt").write_text(
        "| 变量 | (1) OLS | (2) TWFE |\n"
        "| --- | --- | --- |\n"
        "| x | 0.25** | 0.19** |\n"
        "| | (0.08) | (0.07) |\n"
        "| 样本量 | 4709 | 4709 |\n",
        encoding="utf-8",
    )

    sub = normalize_run(run_dir)
    assert sub["schema"] == "kausalbench_submission_v2"
    assert validate_against_schema(sub, load_schema("submission")) == []
    assert len(sub["columns"]) == 2
    assert sub["columns"][1]["estimates"]["x"]["value"] == 0.19
    assert sub["columns"][1]["estimates"]["x"]["se"] == 0.07
    assert sub["sample_lineage"] == [{"step": "raw", "nobs": 5000}, {"step": "final", "nobs": 4709}]
    assert sub["ksh_meta"]["reproduced"] is True


def test_normalize_v2_parses_kausal_native_sample_flow(tmp_path: Path) -> None:
    run_dir = tmp_path / "run_sf"
    out_dir = run_dir / "outputs"
    out_dir.mkdir(parents=True)

    (run_dir / "run_meta.json").write_text(json.dumps({"case_id": "kb_b21_did2s_staggered_het", "mode": "free", "turns": 1}), encoding="utf-8")
    (run_dir / "events.jsonl").write_text("", encoding="utf-8")
    (out_dir / "sample_flow.json").write_text(
        json.dumps({
            "schema": "sample_flow",
            "version": 1,
            "startRows": 46500,
            "finalRows": 46500,
            "steps": [{"before": 46500, "after": 46500, "dropped": 0, "kind": "main_spec"}],
        }),
        encoding="utf-8",
    )
    sub = normalize_run(run_dir)
    assert [s["nobs"] for s in sub["sample_lineage"]] == [46500, 46500, 46500]
    assert "sample_lineage" in sub["diagnostics_present"]

