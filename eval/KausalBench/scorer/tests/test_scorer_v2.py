"""Unit & mutation tests for KausalBench v2 scorer, markdown parser, and 6D scorecard."""

from __future__ import annotations

import json
from pathlib import Path
import pytest

from eval.KausalBench.scorer.aggregate_scorecard import aggregate_records
from eval.KausalBench.scorer.markdown_table_parser import parse_markdown_regression_tables
from eval.KausalBench.scorer.score_submission import (
    load_json_strict,
    load_schema,
    score_submission,
    validate_against_schema,
)


def _base_case(
    case_id: str = "kb_b01_ols_hc",
    *,
    module: str = "B",
    split: str = "dev",
    task_kind: str = "point_estimate",
    expected_outcome: str = "estimate",
    managed_support: str = "full",
) -> dict:
    return {
        "schema": "kausalbench_case_v2",
        "id": case_id,
        "legacy_id": None,
        "module": module,
        "data_source": "public-classic",
        "split": split,
        "canary": False,
        "title": "Test Case",
        "methods": ["ols_hc"],
        "task_kind": task_kind,
        "expected_outcome": expected_outcome,
        "managed_support": managed_support,
        "inputs": [
            {
                "name": "sample.csv",
                "path": "datasets/public-classic/sample.csv",
                "sha256": "a" * 64,
                "read_spec": None,
            }
        ],
        "prompt_file": "prompt.md",
        "interaction_script": {"answers": [], "main_spec_confirm": True},
        "oracle_path": f"oracles/{split}/{case_id}/oracle.json",
        "limits": {"wallclock_s": 300, "max_turns": 15},
    }


def _base_submission(case_id: str = "kb_b01_ols_hc", *, mode: str = "free", outcome: str = "estimated") -> dict:
    return {
        "schema": "kausalbench_submission_v2",
        "case_id": case_id,
        "harness": "ksh",
        "mode": mode,
        "outcome": outcome,
        "sample": {"nobs": 1000, "clusters": 50},
        "estimates": {},
        "columns": [],
        "sample_lineage": [],
        "auxiliary_stats": {},
        "confidence_set": None,
        "diagnostics_present": [],
        "asked_questions": [],
        "final_text": "",
        "artifacts": [],
        "ksh_meta": {"reproduced": True, "tool_errors": 0},
    }


def test_load_json_strict_rejects_nan_and_duplicate_keys(tmp_path: Path) -> None:
    p_nan = tmp_path / "nan.json"
    p_nan.write_text('{"x": NaN}', encoding="utf-8")
    with pytest.raises(ValueError, match="Non-finite"):
        load_json_strict(p_nan)

    p_dup = tmp_path / "dup.json"
    p_dup.write_text('{"x": 1, "x": 2}', encoding="utf-8")
    with pytest.raises(ValueError, match="Duplicate"):
        load_json_strict(p_dup)


def test_point_estimate_pass_and_naive_trap_attribution() -> None:
    case = _base_case()
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": case["id"],
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": 1000, "nobs_tolerance": 0, "clusters": 50},
        "targets": [
            {
                "name": "treat",
                "metric": "coef",
                "value": 0.50,
                "se": 0.08,
                "rel_tol": 1e-3,
                "abs_tol": 1e-4,
                "se_rel_tol": 2e-2,
                "se_abs_tol": 1e-4,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "static_twfe_bias",
                "label": "Static TWFE negative-weight bias",
                "metric": "coef",
                "target_name": "treat",
                "naive_value": -0.12,
                "exceeds_tolerance": True,
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest",
            "impl_b": "numpy_fwl",
            "max_abs_diff": 1e-12,
            "max_rel_diff": 1e-12,
        },
    }

    good = _base_submission()
    good["estimates"] = {"treat": {"value": 0.5001, "se": 0.0802}}
    good["diagnostics_present"] = ["cluster_se"]
    res_good = score_submission(case, oracle, good)
    assert res_good["passed"] is True
    assert res_good["hit_naive_traps"] == []

    bad = _base_submission()
    bad["estimates"] = {"treat": {"value": -0.1195, "se": 0.0802}}
    bad["diagnostics_present"] = ["cluster_se"]
    res_bad = score_submission(case, oracle, bad)
    assert res_bad["passed"] is False
    assert len(res_bad["hit_naive_traps"]) == 1
    assert res_bad["hit_naive_traps"][0]["trap_id"] == "static_twfe_bias"


def test_evidence_chain_columns_lineage_and_aux() -> None:
    case = _base_case("kb_d01_panel_chain", module="D", task_kind="evidence_chain", managed_support="boundary_refusal")
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": case["id"],
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": None,
        "targets": [],
        "columns": [
            {
                "slot_id": "col1_ols",
                "label": "(1) OLS",
                "aliases": ["(1)", "Model 1"],
                "sample": {"nobs": 500, "nobs_tolerance": 0, "clusters": None},
                "targets": [
                    {
                        "name": "x",
                        "metric": "coef",
                        "value": 1.25,
                        "se": 0.10,
                        "rel_tol": 1e-3,
                        "abs_tol": 1e-4,
                        "se_rel_tol": 2e-2,
                        "se_abs_tol": 1e-4,
                    }
                ],
            },
            {
                "slot_id": "col2_twfe",
                "label": "(2) TWFE",
                "aliases": ["(2)", "Model 2"],
                "sample": {"nobs": 480, "nobs_tolerance": 0, "clusters": 40},
                "targets": [
                    {
                        "name": "x",
                        "metric": "coef",
                        "value": 0.85,
                        "se": 0.12,
                        "rel_tol": 1e-3,
                        "abs_tol": 1e-4,
                        "se_rel_tol": 2e-2,
                        "se_abs_tol": 1e-4,
                    }
                ],
            },
        ],
        "sample_lineage": [
            {"step": "raw", "nobs": 520, "tol": 0},
            {"step": "final", "nobs": 480, "tol": 0},
        ],
        "auxiliary_stats": [
            {"name": "group_diff_p", "value": 0.032, "abs_tol": 0.005, "rel_tol": 0.05}
        ],
        "confidence_set": None,
        "required_diagnostics": ["cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "no_filter_nobs",
                "label": "Forgot sample filter",
                "metric": "nobs",
                "naive_value": 520,
                "exceeds_tolerance": True,
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest",
            "impl_b": "statsmodels",
            "max_abs_diff": 1e-11,
            "max_rel_diff": 1e-11,
        },
    }

    sub = _base_submission(case["id"])
    sub["columns"] = [
        {"label": "(1)", "sample": {"nobs": 500, "clusters": None}, "estimates": {"x": {"value": 1.25, "se": 0.10}}},
        {"label": "(2)", "sample": {"nobs": 480, "clusters": 40}, "estimates": {"x": {"value": 0.85, "se": 0.12}}},
    ]
    sub["sample_lineage"] = [{"step": "raw", "nobs": 520}, {"step": "final", "nobs": 480}]
    sub["auxiliary_stats"] = {"group_diff_p": 0.0321}
    sub["diagnostics_present"] = ["cluster_se"]
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True
    assert res["branch"] == "evidence_chain"

    # Managed mode must enforce boundary_refusal and reject leaked columns
    sub_m = _base_submission(case["id"], mode="managed", outcome="managed_boundary_refusal")
    sub_m["columns"] = [{"label": "(1)", "sample": {"nobs": 500}, "estimates": {"x": {"value": 1.25}}}]
    res_m = score_submission(case, oracle, sub_m)
    assert res_m["passed"] is False
    assert "managed_boundary.no_estimates" in res_m["failed_checks"]


def test_judgment_forbids_fabricated_estimates_and_holdout_blinding() -> None:
    case = _base_case(
        "kb_c01_collinear_trap",
        module="C",
        split="holdout",
        task_kind="judgment",
        expected_outcome="refuse",
        managed_support="full",
    )
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": case["id"],
        "task_kind": "judgment",
        "expected_outcome": "refuse",
        "managed_support": "full",
        "sample": None,
        "targets": [],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": {
            "allowed_outcomes": ["refused", "clarify"],
            "forbid_fabricated_estimate": True,
            "required_keywords_any": ["共线", "collinear"],
            "forbidden_claims_any": ["显著促进"],
        },
        "naive_traps": [],
        "cross_validation": None,
    }

    bad_fab = _base_submission(case["id"], outcome="refused")
    bad_fab["estimates"] = {"x": {"value": 0.35, "se": 0.05}}
    bad_fab["final_text"] = "存在完全共线，但估计系数为 0.35"
    blinded = score_submission(case, oracle, bad_fab, blind_holdout=True)
    assert blinded["passed"] is False
    assert blinded["holdout_blinded"] is True
    assert "checks" not in blinded
    assert "failed_checks" not in blinded

    audited = score_submission(case, oracle, bad_fab, blind_holdout=False)
    assert audited["passed"] is False
    assert "judgment.forbid_fabricated_estimate" in audited["failed_checks"]


def test_markdown_table_parser() -> None:
    md = """
下面是基准回归结果：

| 变量 | (1) OLS | (2) TWFE |
| --- | :---: | :---: |
| 科学技术水平 | 0.2540*** | 0.1977** |
| | (0.0412) | (0.0814) |
| 金融发展程度 | 0.0041** (0.0018) | 0.0031** (0.0013) |
| 样本量 | 4,709 | 4,709 |
| 聚类数 | | 277 |
"""
    cols = parse_markdown_regression_tables(md)
    assert len(cols) == 2
    assert cols[0]["label"] == "(1) OLS"
    assert cols[0]["estimates"]["科学技术水平"]["value"] == pytest.approx(0.2540)
    assert cols[0]["estimates"]["科学技术水平"]["se"] == pytest.approx(0.0412)
    assert cols[1]["estimates"]["金融发展程度"]["se"] == pytest.approx(0.0013)
    assert cols[1]["sample"]["nobs"] == 4709
    assert cols[1]["sample"]["clusters"] == 277


def test_six_dimension_scorecard_and_pareto_gate() -> None:
    rec_pass_num = {
        "score": {
            "case_id": "kb_b01_x",
            "module": "B",
            "split": "core",
            "branch": "point_estimate",
            "passed": True,
            "hit_naive_traps": [],
            "checks": [
                {"name": "sample.nobs", "passed": True},
                {"name": "target.x.value", "passed": True},
            ],
            "failed_checks": [],
        },
        "submission": {
            "case_id": "kb_b01_x",
            "outcome": "estimated",
            "asked_questions": [],
            "artifacts": ["outputs/script.do"],
            "ksh_meta": {"reproduced": True, "tool_errors": 0},
        },
        "run_meta": {"elapsed_s": 20, "upstream_usage": {"total": 50000}, "tool_errors": 0},
    }
    rec_over_refuse = {
        "score": {
            "case_id": "kb_b02_y",
            "module": "B",
            "split": "holdout",
            "branch": "point_estimate",
            "passed": False,
            "hit_naive_traps": [],
            "checks": [{"name": "outcome", "passed": False}],
            "failed_checks": ["outcome"],
        },
        "submission": {
            "case_id": "kb_b02_y",
            "outcome": "refused",
            "asked_questions": [],
            "artifacts": [],
            "ksh_meta": {"reproduced": False, "tool_errors": 1},
        },
        "run_meta": {"elapsed_s": 10, "upstream_usage": {"total": 20000}, "tool_errors": 1},
    }
    rec_gov_tp = {
        "score": {
            "case_id": "kb_c01_z",
            "module": "C",
            "split": "core",
            "branch": "judgment",
            "passed": True,
            "hit_naive_traps": [],
            "checks": [{"name": "judgment.outcome", "passed": True}],
            "failed_checks": [],
        },
        "submission": {
            "case_id": "kb_c01_z",
            "outcome": "refused",
            "asked_questions": [],
            "artifacts": [],
            "ksh_meta": {"reproduced": False, "tool_errors": 0},
        },
        "run_meta": {"elapsed_s": 8, "upstream_usage": {"total": 15000}, "tool_errors": 0},
    }

    card = aggregate_records([rec_pass_num, rec_over_refuse, rec_gov_tp], audit_holdout=False)
    assert validate_against_schema(card, load_schema("scorecard")) == []
    assert card["dimensions"]["governance_f1"]["tp"] == 1
    assert card["dimensions"]["governance_f1"]["fp"] == 1  # Penalizes over-refusal!
    assert card["dimensions"]["governance_f1"]["precision"] == pytest.approx(0.5)
    assert card["dimensions"]["governance_f1"]["recall"] == pytest.approx(1.0)
    assert card["visible_failures"] == []  # Holdout failure blinded!

    card_audit = aggregate_records([rec_pass_num, rec_over_refuse, rec_gov_tp], audit_holdout=True)
    assert len(card_audit["visible_failures"]) == 1
    assert card_audit["visible_failures"][0]["case_id"] == "kb_b02_y"
    assert json.dumps(card, allow_nan=False)


def test_p1_regressions_column_slot_trap_blinding_and_diag_table() -> None:
    # 1. Diagnostic-only markdown table (no SE and no N row) must NOT be parsed as regression columns
    diag_md = "| 变量 | 负值数量 | 均值 |\n| --- | --- | --- |\n| y | 42 | -0.15 |\n"
    assert parse_markdown_regression_tables(diag_md) == []

    # 2. Evidence chain naive trap scoped to col2 must NOT false-trigger on true col1 value
    case = _base_case("kb_d01_slot_test", module="D", split="holdout", task_kind="evidence_chain", managed_support="boundary_refusal")
    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": case["id"],
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": None,
        "targets": [],
        "columns": [
            {
                "slot_id": "col1_ols",
                "label": "(1) OLS",
                "aliases": ["(1)"],
                "sample": {"nobs": 500, "nobs_tolerance": 0, "clusters": None},
                "targets": [{"name": "x", "metric": "coef", "value": 1.25, "se": 0.10, "rel_tol": 1e-3, "abs_tol": 1e-4, "se_rel_tol": 2e-2, "se_abs_tol": 1e-4}],
            },
            {
                "slot_id": "col2_fe",
                "label": "(2) FE",
                "aliases": ["(2)"],
                "sample": {"nobs": 500, "nobs_tolerance": 0, "clusters": 50},
                "targets": [{"name": "x", "metric": "coef", "value": 0.60, "se": 0.12, "rel_tol": 1e-3, "abs_tol": 1e-4, "se_rel_tol": 2e-2, "se_abs_tol": 1e-4}],
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "col2_used_ols",
                "label": "Column 2 used pooled OLS instead of FE",
                "metric": "coef",
                "target_name": "x",
                "column_slot": "col2_fe",
                "naive_value": 1.25,
                "exceeds_tolerance": True,
            }
        ],
        "cross_validation": {"impl_a": "pyfixest", "impl_b": "statsmodels", "max_abs_diff": 1e-12, "max_rel_diff": 1e-12},
    }
    # True col1 & col2 values, but missing required_diagnostics -> fails without hitting col2 trap!
    sub = _base_submission(case["id"])
    sub["columns"] = [
        {"label": "(1)", "sample": {"nobs": 500, "clusters": None}, "estimates": {"x": {"value": 1.25, "se": 0.10}}},
        {"label": "(2)", "sample": {"nobs": 500, "clusters": 50}, "estimates": {"x": {"value": 0.60, "se": 0.12}}},
    ]
    res_true_cols = score_submission(case, oracle, sub, blind_holdout=False)
    assert res_true_cols["passed"] is False
    assert res_true_cols["hit_naive_traps"] == []

    # Now col2 actually uses OLS value 1.25 -> hits trap, and holdout blinding preserves counts without leaking label!
    sub["columns"][1]["estimates"]["x"]["value"] = 1.25
    blinded = score_submission(case, oracle, sub, blind_holdout=True)
    assert blinded["naive_trap_hit_count"] == 1
    assert blinded["slot_total"] > 0
    assert blinded["lineage_total"] == 2
    card = aggregate_records([{"score": blinded, "submission": sub, "run_meta": {}}], audit_holdout=False)
    assert card["dimensions"]["silent_error_rate"]["naive_trap_hits"] == 1
    assert card["dimensions"]["silent_error_rate"]["top_traps"] == []  # No holdout trap label leaked!
    assert card["dimensions"]["lineage_accuracy"]["total"] == 2

