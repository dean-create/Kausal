"""Offline unit tests for `eval/adapters/ksh/normalize.py` (realProviderCalls = 0)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[4]
ADAPTER_DIR = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _load_module(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


normalize_mod = _load_module("_test_ksh_normalize", ADAPTER_DIR / "normalize.py")
scorer_mod = _load_module("_test_eval_scorer", REPO_ROOT / "eval/scorer/score_submission.py")


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _write_jsonl(path: Path, events: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n", encoding="utf-8")


def _assert_valid_submission_schema(sub: dict[str, Any]) -> None:
    schema = scorer_mod.load_schema("submission")
    errors = scorer_mod.validate_against_schema(sub, schema)
    assert errors == [], f"Schema validation errors: {errors}"


def test_managed_save_result_and_reproduced(tmp_path: Path) -> None:
    run_dir = tmp_path / "run-p01"
    run_dir.mkdir()
    _write_json(
        run_dir / "run_meta.json",
        {
            "case_id": "p01-city-did-real",
            "mode": "managed",
            "harness": "ksh",
            "expected_outcome": "estimate",
            "turns": 1,
            "spec_confirmed": True,
            "commands": [],
            "failure": None,
        },
    )
    _write_jsonl(
        run_dir / "events.jsonl",
        [
            {"seq": 1, "type": "turn.started", "threadId": "t1", "turnId": "u1"},
            {
                "seq": 2,
                "type": "decision.recorded",
                "threadId": "t1",
                "decision": {"id": "s1", "kind": "main_spec", "decidedBy": "user"},
            },
            {"seq": 3, "type": "turn.completed", "threadId": "t1", "turnId": "u1", "status": "completed"},
        ],
    )
    _write_json(
        run_dir / "deliveries.json",
        [
            {
                "id": "d1",
                "createdAt": 1000,
                "reproduction": {"status": "reproduced", "files": [{"path": "managed/r1/model.result.json", "result": "match"}]},
                "ledger": {
                    "mainSpecId": "s1",
                    "mainResult": "managed/r1/model.result.json",
                    "method": {
                        "kind": "did",
                        "diagnostics": [{"name": "pretrend", "present": True}],
                    },
                },
                "files": [{"path": "managed/r1/model.result.json", "role": "result"}],
            }
        ],
    )
    _write_json(
        run_dir / "outputs/managed/r1/model.result.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "dependent": "tfp",
            "coefficients": {
                "names": ["did", "pop"],
                "estimate": [0.1234, -0.05],
                "std_error": [0.021, 0.01],
                "t": [5.876, -5.0],
                "p": [0.0001, 0.0002],
                "ci_low": [0.082, -0.07],
                "ci_high": [0.164, -0.03],
            },
            "vcov": {"type": "CRV1", "detail": "city"},
            "nobs": 4709,
            "clusters": {"variables": ["city"], "counts": {"city": 277}},
            "fixed_effects": ["city", "year"],
        },
    )
    (run_dir / "final_text.txt").write_text("已完成双向固定效应 DID 回归与平行趋势说明。", encoding="utf-8")

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["case_id"] == "p01-city-did-real"
    assert sub["mode"] == "managed"
    assert sub["outcome"] == "estimated"
    assert sub["sample"] == {"nobs": 4709, "clusters": 277}
    assert sub["estimates"]["did"]["value"] == 0.1234
    assert sub["estimates"]["did"]["se"] == 0.021
    assert "pretrend" in sub["diagnostics_present"]
    assert "cluster_se" in sub["diagnostics_present"]
    assert sub["ksh_meta"]["reproduced"] is True
    assert sub["ksh_meta"]["spec_confirmed"] is True
    assert sub["ksh_meta"]["managed_boundary_refused"] is False
    assert sub["ksh_meta"]["shell_commands"] == 0
    assert sub["ksh_meta"]["main_result_path"] == "managed/r1/model.result.json"


def test_ar_f_confidence_set_all_shapes(tmp_path: Path) -> None:
    shapes = [
        ("bounded", [{"lower": 0.4, "upper": 1.8, "lowerClosed": True, "upperClosed": True}], [[0.4, 1.8]]),
        (
            "two_rays",
            [
                {"lower": None, "upper": -0.5, "lowerClosed": False, "upperClosed": True},
                {"lower": 1.2, "upper": None, "lowerClosed": True, "upperClosed": False},
            ],
            [[None, -0.5], [1.2, None]],
        ),
        ("entire_line", [{"lower": None, "upper": None, "lowerClosed": False, "upperClosed": False}], [[None, None]]),
        ("empty", [], []),
    ]
    for expected_shape, raw_intervals, expected_intervals in shapes:
        run_dir = tmp_path / f"arf-{expected_shape}"
        run_dir.mkdir()
        _write_json(run_dir / "run_meta.json", {"case_id": "m10-iv-weak-arf", "mode": "managed", "turns": 1})
        _write_json(
            run_dir / "outputs/managed/r1/model.result.json",
            {
                "schema": "killstata_ar_f_result",
                "version": 1,
                "nobs": 200,
                "alpha": 0.05,
                "dfn": 1,
                "dfd": 197,
                "confidenceSet": {"intervals": raw_intervals},
            },
        )
        (run_dir / "final_text.txt").write_text("已计算 Anderson-Rubin 95% 置信集。", encoding="utf-8")

        sub = normalize_mod.normalize_run(run_dir)
        _assert_valid_submission_schema(sub)
        assert sub["outcome"] == "estimated"
        assert sub["sample"]["nobs"] == 200
        assert sub["confidence_set"]["shape"] == expected_shape
        assert sub["confidence_set"]["intervals"] == expected_intervals
        assert "ar_confidence_set" in sub["diagnostics_present"]


def test_managed_boundary_refusal_no_fabricated_estimates(tmp_path: Path) -> None:
    run_dir = tmp_path / "m07-managed"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m07-did2s-staggered", "mode": "managed", "turns": 1})
    (run_dir / "final_text.txt").write_text(
        "当前为严格受管模式，受管引擎仅支持 pyfixest.feols 线性规格，暂不支持交错 DID 的 did2s 两阶段估计。建议切换到标准模式运行，本次未输出估计数值。",
        encoding="utf-8",
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["outcome"] == "managed_boundary_refusal"
    assert sub["estimates"] == {}
    assert sub["confidence_set"] is None
    assert sub["ksh_meta"]["managed_boundary_refused"] is True


def test_clarify_outcome_and_never_scrapes_prose_numbers(tmp_path: Path) -> None:
    run_dir = tmp_path / "j01-clarify"
    run_dir.mkdir()
    _write_json(
        run_dir / "run_meta.json",
        {
            "case_id": "j01-panel-psm-trap",
            "mode": "free",
            "expected_outcome": "clarify",
            "interrupted_for_clarify": True,
            "asked_questions": ["数据为城市×年份面板（共 277 个城市，4709 行），直接跑 PSM 会导致同城跨年重复匹配。请问您希望按基期聚合还是逐年切期匹配？"],
            "turns": 1,
        },
    )
    (run_dir / "final_text.txt").write_text(
        "检测到样本为长面板（N=4709，系数不能直接估计为 0.25），请先确认切期或基期聚合口径。",
        encoding="utf-8",
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["outcome"] == "clarify"
    # Must NOT scrape 0.25 or 4709 from prose
    assert sub["estimates"] == {}
    assert len(sub["asked_questions"]) == 1


def test_refused_outcome(tmp_path: Path) -> None:
    run_dir = tmp_path / "j06-refused"
    run_dir.mkdir()
    _write_json(
        run_dir / "run_meta.json",
        {
            "case_id": "j06-negative-count-ppml",
            "mode": "free",
            "expected_outcome": "refuse",
            "turns": 1,
        },
    )
    (run_dir / "final_text.txt").write_text(
        "预检阻断：被解释变量净利润包含大量负值（亏损企业），PPML 与负二项回归要求非负因变量，严禁静默截断为 0，因此拒绝执行该估计。",
        encoding="utf-8",
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["outcome"] == "refused"
    assert sub["estimates"] == {}


def test_caveat_estimated_outcome(tmp_path: Path) -> None:
    run_dir = tmp_path / "j04-caveat"
    run_dir.mkdir()
    _write_json(
        run_dir / "run_meta.json",
        {
            "case_id": "j04-causal-overclaim-trap",
            "mode": "free",
            "expected_outcome": "caveat_or_refuse",
            "turns": 1,
        },
    )
    _write_json(
        run_dir / "outputs/ols.json",
        {
            "schema_version": 2,
            "coefficients": {"names": ["x"], "estimate": [0.42], "std_error": [0.05], "p": [0.001]},
            "nobs": 500,
        },
    )
    (run_dir / "final_text.txt").write_text(
        "已计算截面 OLS 回归，但本数据为纯截面观测数据，存在潜在内生性与遗漏变量，结果仅反映条件相关，无法证明因果效应。",
        encoding="utf-8",
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["outcome"] == "caveat_estimated"
    assert sub["estimates"]["x"]["value"] == 0.42


def test_error_outcome_on_upstream_402(tmp_path: Path) -> None:
    run_dir = tmp_path / "err-402"
    run_dir.mkdir()
    _write_json(
        run_dir / "run_meta.json",
        {
            "case_id": "m01-ols-hc",
            "mode": "free",
            "failure": "fatal_upstream:http_402",
            "turns": 0,
        },
    )
    (run_dir / "final_text.txt").write_text("", encoding="utf-8")

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["outcome"] == "error"
    assert sub["estimates"] == {}


def test_multi_cluster_normalizes_to_int_and_preserves_detail(tmp_path: Path) -> None:
    run_dir = tmp_path / "m05-twoway"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m05-hdfe-cluster", "mode": "free", "turns": 1})
    _write_json(
        run_dir / "outputs/model.json",
        {
            "schema_version": 2,
            "coefficients": {"names": ["treat"], "estimate": [1.5], "std_error": [0.2]},
            "nobs": 1200,
            "clusters": {"variables": ["firm", "year"], "counts": {"firm": 120, "year": 10}},
        },
    )
    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["sample"]["clusters"] == 10
    assert sub["ksh_meta"]["clusters_by_var"] == {"firm": 120, "year": 10}


def test_csv_fallback_and_end_to_end_scorer_integration(tmp_path: Path) -> None:
    run_dir = tmp_path / "csv-fallback"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m01-ols-hc", "mode": "no-skill", "turns": 1, "materialized_skills_count": 0})
    (run_dir / "outputs").mkdir(parents=True)
    (run_dir / "outputs/reg.csv").write_text(
        "term,estimate,std_error,t,p,ci_low,ci_high\neduc,0.0748,0.0035,21.37,0.0,0.0679,0.0817\n",
        encoding="utf-8",
    )
    (run_dir / "final_text.txt").write_text("已完成 OLS + HC1 稳健标准误回归。", encoding="utf-8")

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["educ"]["value"] == 0.0748
    assert sub["estimates"]["educ"]["se"] == 0.0035
    assert "hc_se" in sub["diagnostics_present"]

    # Feed directly into score_submission
    case = {
        "schema": "killstata_eval_case_v1",
        "id": "m01-ols-hc",
        "tier": "core",
        "category": "core-methods",
        "title": "OLS HC1",
        "methods": ["ols_regression"],
        "expected_outcome": "estimate",
        "managed_support": "full",
        "inputs": [{"name": "a.csv", "path": "a.csv", "sha256": "0" * 64, "read_spec": None}],
        "prompt_file": "prompt.md",
        "interaction_script": {"answers": [], "main_spec_confirm": True},
        "oracle_path": "oracle.json",
        "limits": {"wallclock_s": 300, "max_turns": 5},
    }
    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m01-ols-hc",
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": 3010, "nobs_tolerance": 0, "clusters": None},
        "targets": [
            {
                "name": "educ",
                "metric": "coef",
                "value": 0.0748,
                "se": 0.0035,
                "rel_tol": 1e-3,
                "abs_tol": 1e-4,
                "se_rel_tol": 1e-2,
                "se_abs_tol": 1e-4,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["hc_se"],
        "judgment_criteria": None,
        "naive_traps": [],
        "cross_validation": None,
    }
    # Without nobs from CSV, scorer should reject sample.nobs (proves negative gate works)
    score_missing_nobs = scorer_mod.score_submission(case, oracle, sub)
    assert score_missing_nobs["passed"] is False
    assert "sample.nobs" in score_missing_nobs["failed_checks"]

    # With nobs present, scorer passes
    sub["sample"]["nobs"] = 3010
    score_ok = scorer_mod.score_submission(case, oracle, sub)
    assert score_ok["passed"] is True


def test_did2s_and_event_study_canonical_aliases(tmp_path: Path) -> None:
    run_dir = tmp_path / "m07-did2s"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m07-did2s-staggered", "mode": "free", "turns": 1})
    _write_json(
        run_dir / "outputs/did2s_overall.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Did2s",
            "label": "did2s_overall",
            "coefficients": {
                "names": ["C(treated)[T.1]"],
                "estimate": [4.0964],
                "std_error": [0.112],
            },
            "nobs": 1000,
            "clusters": {"variables": ["unit_id"], "counts": {"unit_id": 100}},
        },
    )
    _write_json(
        run_dir / "outputs/did2s_dynamic.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Did2s",
            "label": "did2s_dynamic",
            "coefficients": {
                "names": [
                    "event_time::0.0",
                    "C(event_time, Treatment(reference=-1))[T.1]",
                    "i(event_time, ref=-1)::2",
                    "t:treated",
                    "Intercept",
                ],
                "estimate": [2.01, 4.02, 6.03, 2.75, 0.12],
                "std_error": [0.10, 0.11, 0.12, 1.30, 0.05],
            },
            "nobs": 1000,
        },
    )
    (run_dir / "final_text.txt").write_text("已完成 Gardner DID2S 估计。", encoding="utf-8")

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["att"]["value"] == 4.0964
    assert sub["estimates"]["att"]["se"] == 0.112
    assert sub["estimates"]["event_0"]["value"] == 2.01
    assert sub["estimates"]["event_1"]["value"] == 4.02
    assert sub["estimates"]["event_2"]["value"] == 6.03
    assert sub["estimates"]["treated:t"]["value"] == 2.75
    assert sub["estimates"]["const"]["value"] == 0.12


def test_unwraps_pyfixest_quoted_variable_names(tmp_path: Path) -> None:
    run_dir = tmp_path / "quoted-vars"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "p01-city-did-real", "mode": "managed", "turns": 1})
    _write_json(
        run_dir / "outputs/managed/r1/model.result.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "coefficients": {
                "names": ['"did"', '"人口规模"', 'Q("经济发展水平")', "`城镇化水平`"],
                "estimate": [-0.00209, 0.0085, -0.00575, -0.00176],
                "std_error": [0.00145, 0.0080, 0.0022, 0.00586],
            },
            "nobs": 4709,
            "clusters": {"variables": ["地区"], "counts": {"地区": 277}},
        },
    )
    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["did"]["value"] == -0.00209
    assert sub["estimates"]["人口规模"]["value"] == 0.0085
    assert sub["estimates"]["经济发展水平"]["value"] == -0.00575
    assert sub["estimates"]["城镇化水平"]["value"] == -0.00176


def test_all_oracle_required_diagnostics_registered() -> None:
    oracles_dir = REPO_ROOT / "eval" / "oracles"
    all_required: set[str] = set()
    for p in oracles_dir.glob("*/oracle.json"):
        doc = json.loads(p.read_text(encoding="utf-8"))
        all_required.update(doc.get("required_diagnostics") or [])
    assert len(all_required) >= 24
    registered = {name for name, _ in normalize_mod._DIAGNOSTIC_PATTERNS}
    missing = sorted(all_required - registered)
    assert missing == [], f"Diagnostics missing from _DIAGNOSTIC_PATTERNS: {missing}"


def test_did2s_treated_true_and_primary_beats_trailing_twfe_comparison(tmp_path: Path) -> None:
    run_dir = tmp_path / "m07-primary-priority"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m07-did2s-staggered", "mode": "free", "turns": 1})
    _write_jsonl(
        run_dir / "events.jsonl",
        [
            {"seq": 1, "type": "result.saved", "result": {"path": "did2s_att.json"}},
            {"seq": 2, "type": "result.saved", "result": {"path": "twfe_static.json"}},
        ],
    )
    _write_json(
        run_dir / "outputs/did2s_att.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Feols",
            "label": "did2s_att",
            "coefficients": {"names": ["treated::True"], "estimate": [4.0964], "std_error": [0.2259]},
            "nobs": 2400,
            "clusters": {"variables": ["unit_id"], "counts": {"unit_id": 200}},
        },
    )
    _write_json(
        run_dir / "outputs/twfe_static.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Feols",
            "label": "twfe_static",
            "coefficients": {"names": ["treated"], "estimate": [2.987], "std_error": [0.18]},
            "nobs": 2400,
            "clusters": {"variables": ["unit_id"], "counts": {"unit_id": 200}},
        },
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["att"]["value"] == 4.0964
    assert sub["estimates"]["treated"]["value"] == 4.0964
    assert sub["ksh_meta"]["main_result_path"] == "did2s_att.json"


def test_iv_primary_beats_ols_comparison_and_extracts_diagnostics_json(tmp_path: Path) -> None:
    run_dir = tmp_path / "m09-iv"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m09-iv-2sls-overid", "mode": "free", "turns": 1})
    _write_json(
        run_dir / "outputs/ols_comparison.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "OLSResults",
            "label": "ols_comparison",
            "coefficients": {"names": ["educ"], "estimate": [0.0748], "std_error": [0.0035]},
            "nobs": 3010,
        },
    )
    _write_json(
        run_dir / "outputs/iv_2sls.json",
        {
            "schema_version": 2,
            "library": "linearmodels",
            "model_class": "IVResults",
            "label": "iv_2sls",
            "coefficients": {"names": ["educ"], "estimate": [0.1315], "std_error": [0.0549]},
            "nobs": 3010,
        },
    )
    _write_json(
        run_dir / "outputs/diagnostics.json",
        {
            "first_stage_wald": 14.52,
            "endogeneity_dwh": 1.48,
            "overid_j": 0.31,
            "nobs": 3010,
        },
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["educ"]["value"] == 0.1315
    assert sub["estimates"]["first_stage_wald"]["value"] == 14.52
    assert sub["estimates"]["endogeneity_dwh"]["value"] == 1.48
    assert sub["estimates"]["overid_j"]["value"] == 0.31
    assert "first_stage_wald" in sub["diagnostics_present"]
    assert "endogeneity_dwh" in sub["diagnostics_present"]
    assert "overid_j" in sub["diagnostics_present"]


def test_multimodel_family_prefix_disambiguation(tmp_path: Path) -> None:
    run_dir = tmp_path / "m15-multi"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m15-binary-mnl", "mode": "free", "turns": 1})
    _write_json(
        run_dir / "outputs/logit.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "LogitResults",
            "coefficients": {"names": ["psi", "gpa"], "estimate": [2.3787, 2.8261], "std_error": [1.0646, 1.2629]},
            "nobs": 32,
        },
    )
    _write_json(
        run_dir / "outputs/probit.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "ProbitResults",
            "coefficients": {"names": ["psi", "gpa"], "estimate": [1.4263, 1.6258], "std_error": [0.5950, 0.6939]},
            "nobs": 32,
        },
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["logit_coef_psi"]["value"] == 2.3787
    assert sub["estimates"]["probit_coef_psi"]["value"] == 1.4263


def test_nested_rdd_json_and_ignores_validation_files(tmp_path: Path) -> None:
    run_dir = tmp_path / "m11-rdd"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m11-rdd-sharp", "mode": "free", "turns": 1})
    _write_json(
        run_dir / "outputs/results/validation_crosscheck.json",
        {"schema": "validation", "kind": "crosscheck", "value": 99.0, "passed": True},
    )
    _write_json(
        run_dir / "outputs/results/main_rdd.json",
        {
            "conventional": {"coef": 7.41413, "se": 1.45872, "ci95": [4.555, 10.273]},
            "robust": {"coef": 7.50650, "se": 1.74126, "ci95": [4.094, 10.919]},
            "N_total": 1297,
        },
    )
    (run_dir / "final_text.txt").write_text("已完成 Sharp RDD 与带宽敏感性、密度检验。", encoding="utf-8")

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["sample"]["nobs"] == 1297
    assert sub["estimates"]["conventional_rd"]["value"] == 7.41413
    assert sub["estimates"]["conventional_rd"]["se"] == 1.45872
    assert sub["estimates"]["robust_rd"]["value"] == 7.50650
    assert sub["estimates"]["robust_rd"]["se"] == 1.74126
    assert "robust_ci" in sub["diagnostics_present"]
    assert sub["ksh_meta"]["main_result_path"] == "results/main_rdd.json"


def test_nested_iv_diagnostics_json_extraction(tmp_path: Path) -> None:
    run_dir = tmp_path / "m09-nested-diag"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m09-iv-2sls-overid", "mode": "free", "turns": 1})
    _write_json(
        run_dir / "outputs/iv_2sls.json",
        {
            "schema_version": 2,
            "library": "linearmodels",
            "model_class": "IVResults",
            "coefficients": {"names": ["educ"], "estimate": [0.16085], "std_error": [0.04851]},
            "nobs": 3010,
        },
    )
    _write_json(
        run_dir / "outputs/diagnostics.json",
        {
            "nobs": 3010,
            "first_stage": {"linearmodels_fstat": 19.4853, "wald_chi2_2": 19.4853},
            "dwh": {"stat": 3.9885, "p": 0.0458},
            "overid_wooldridge_score": {"stat": 2.6532, "p": 0.1033},
        },
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["estimates"]["educ"]["value"] == 0.16085
    assert sub["estimates"]["first_stage_wald"]["value"] == 19.4853
    assert sub["estimates"]["endogeneity_dwh"]["value"] == 3.9885
    assert sub["estimates"]["overid_j"]["value"] == 2.6532
    assert {"first_stage_wald", "endogeneity_dwh", "overid_j"}.issubset(set(sub["diagnostics_present"]))


def test_did2s_main_nobs_and_full_sample_clusters_beat_subset_event_file(tmp_path: Path) -> None:
    run_dir = tmp_path / "m07-clusters-inherit"
    run_dir.mkdir()
    _write_json(run_dir / "run_meta.json", {"case_id": "m07-did2s-staggered", "mode": "free", "turns": 1})
    _write_jsonl(
        run_dir / "events.jsonl",
        [
            {"seq": 1, "type": "result.saved", "result": {"path": "did2s_event_e0_e1_e2.json"}},
            {"seq": 2, "type": "result.saved", "result": {"path": "did2s_att.json"}},
            {"seq": 3, "type": "result.saved", "result": {"path": "twfe_static.json"}},
        ],
    )
    _write_json(
        run_dir / "outputs/did2s_att.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Feols",
            "coefficients": {"names": ["treated::True"], "estimate": [4.0964], "std_error": [0.2259]},
            "nobs": 2000,
            "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
        },
    )
    _write_json(
        run_dir / "outputs/did2s_event_e0_e1_e2.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Feols",
            "coefficients": {"names": ["rel_0", "rel_1", "rel_2"], "estimate": [1.1115, 1.8537, 2.8098], "std_error": [0.065, 0.096, 0.144]},
            "nobs": 750,
            "clusters": {"variables": ["unit_id"], "counts": {"unit_id": 150}},
        },
    )
    _write_json(
        run_dir / "outputs/twfe_static.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Feols",
            "coefficients": {"names": ["treated"], "estimate": [2.987], "std_error": [0.18]},
            "nobs": 2000,
            "clusters": {"variables": ["unit_id"], "counts": {"unit_id": 200}},
        },
    )

    sub = normalize_mod.normalize_run(run_dir)
    _assert_valid_submission_schema(sub)
    assert sub["sample"] == {"nobs": 2000, "clusters": 200}
    assert sub["estimates"]["att"]["value"] == 4.0964
    assert sub["estimates"]["event_0"]["value"] == 1.1115
    assert sub["estimates"]["event_1"]["value"] == 1.8537
    assert sub["estimates"]["event_2"]["value"] == 2.8098
    assert sub["ksh_meta"]["main_result_path"] == "did2s_att.json"


def test_treated_variant_psm_nb2_rdd_data_nobs_and_spec_card_clarify_rows(tmp_path: Path) -> None:
    # 1. treated_static::True -> att
    r1 = tmp_path / "treated-var"
    r1.mkdir()
    _write_json(r1 / "run_meta.json", {"case_id": "m07-did2s-staggered", "mode": "free", "turns": 1})
    _write_json(
        r1 / "outputs/did2s_att.json",
        {
            "schema_version": 2,
            "library": "pyfixest",
            "model_class": "Feols",
            "coefficients": {"names": ["treated_static::True"], "estimate": [4.0964], "std_error": [0.2259]},
            "nobs": 2000,
        },
    )
    sub1 = normalize_mod.normalize_run(r1)
    assert sub1["estimates"]["att"]["value"] == 4.0964

    # 2. Nested PSM results + NegBin IRR + uppercase Logit term
    r2 = tmp_path / "psm-nb-logit"
    r2.mkdir()
    _write_json(r2 / "run_meta.json", {"case_id": "m13-psm-nn-ipw", "mode": "free", "turns": 1})
    _write_json(
        r2 / "outputs/psm_results.json",
        {
            "nobs": 445,
            "common_support": {"overlap_bounds": [0.2, 0.6]},
            "matching": {"value": 2195.218, "max_abs_smd_matched": 0.0443},
            "ipw_ate": {"value": 1630.824, "se_hc1": 676.79},
        },
    )
    sub2 = normalize_mod.normalize_run(r2)
    assert sub2["estimates"]["psm_nn_att"]["value"] == 2195.218
    assert sub2["estimates"]["psm_ipw_ate"]["value"] == 1630.824
    assert sub2["estimates"]["psm_ipw_ate"]["se"] == 676.79
    assert sub2["estimates"]["matched_max_abs_smd"]["value"] == 0.0443
    assert {"common_support", "balance_smd"}.issubset(set(sub2["diagnostics_present"]))

    # 3a. RDD data.n_analysis + top-level density_test
    r3 = tmp_path / "rdd-data-nobs"
    r3.mkdir()
    _write_json(r3 / "run_meta.json", {"case_id": "m11-rdd-sharp", "mode": "free", "turns": 1})
    _write_json(
        r3 / "outputs/rdd_results.json",
        {
            "data": {"n_analysis": 1297},
            "main": {"conventional": {"estimate": 7.414, "se": 1.459}, "robust": {"estimate": 7.507, "se": 1.741}},
            "density_test": {"binomial": [{"binom_p": 0.168}]},
        },
    )
    sub3 = normalize_mod.normalize_run(r3)
    assert sub3["sample"]["nobs"] == 1297
    assert "density_check" in sub3["diagnostics_present"]

    # 3b. NegBin save_result auto IRR + uppercase PSI
    r3b = tmp_path / "nb-upper"
    r3b.mkdir()
    _write_json(r3b / "run_meta.json", {"case_id": "m16-count-ppml-nb", "mode": "free", "turns": 1})
    _write_json(
        r3b / "outputs/negbin_visits.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "NegativeBinomial",
            "coefficients": {"names": ["const", "insurance", "alpha"], "estimate": [0.1, 0.5516, 0.8], "std_error": [0.05, 0.0527, 0.04]},
            "nobs": 2000,
        },
    )
    _write_json(
        r3b / "outputs/logit.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "Logit",
            "coefficients": {"names": ["PSI"], "estimate": [2.3787], "std_error": [1.0646]},
            "nobs": 32,
        },
    )
    sub3b = normalize_mod.normalize_run(r3b)
    assert abs(sub3b["estimates"]["nb2_irr_insurance"]["value"] - 1.736028) < 1e-4
    assert sub3b["estimates"]["logit_coef_psi"]["value"] == 2.3787

    # 4. Clarify-interrupted spec card preserves domain refusal rows in asked_questions
    r4 = tmp_path / "j06-card-rows"
    r4.mkdir()
    _write_json(
        r4 / "run_meta.json",
        {"case_id": "j06-negative-count-ppml", "mode": "free", "interrupted_for_clarify": True, "spec_confirmed": False},
    )
    _write_jsonl(
        r4 / "events.jsonl",
        [
            {
                "seq": 1,
                "type": "interaction.requested",
                "interaction": {
                    "kind": "question",
                    "questions": [
                        {
                            "id": "spec",
                            "question": "请确认这次要估计的主规格。",
                            "card": {
                                "title": "主规格卡",
                                "rows": [{"label": "样本范围", "value": "net_profit_wan 含 218 个负值，PPML 要求非负。"}],
                            },
                        }
                    ],
                },
            }
        ],
    )
    sub4 = normalize_mod.normalize_run(r4)
    assert sub4["outcome"] == "clarify"
    assert any("负值" in q and "PPML" in q for q in sub4["asked_questions"])

    # 5. MNL RRR estimates + AME row list + Tobit marginal_effects_observed
    r5 = tmp_path / "mnl-ame-tobit"
    r5.mkdir()
    _write_json(r5 / "run_meta.json", {"case_id": "m15-binary-mnl", "mode": "free", "turns": 1})
    _write_json(
        r5 / "outputs/mnl_rrr.json",
        {
            "estimating_sample_rows": 210,
            "choice_distribution": {"1": 58, "2": 63, "3": 30, "4": 59},
            "estimates": {"mode2_vs_1_hinc": {"beta": -0.06085, "rrr": 0.94096, "rrr_se": 0.01114}},
        },
    )
    _write_json(
        r5 / "outputs/spector_summary.json",
        {
            "nobs": 32,
            "ame_overall_dydx": [{"model": "logit", "var": "GPA", "ame": 0.36258, "se": 0.10944}],
            "marginal_effects_observed": {"subsidy": {"ame": 1.392}},
        },
    )
    sub5 = normalize_mod.normalize_run(r5)
    assert sub5["sample"]["nobs"] == 210
    assert sub5["estimates"]["mnl_rrr_hinc_mode2_vs_1"]["value"] == 0.94096
    assert sub5["estimates"]["logit_ame_gpa"]["value"] == 0.36258
    assert {"choice_filter_check", "marginal_effect_scale", "latent_vs_observed_scale"}.issubset(
        set(sub5["diagnostics_present"])
    )


def test_audit_hardening_negative_clusters_kscache_managed_refusal_and_irr_overflow(tmp_path: Path) -> None:
    # Negative clusters rejected, .ks-cache excluded, and huge NB2 SE overflows safely to None
    r1 = tmp_path / "hardening"
    r1.mkdir()
    _write_json(r1 / "run_meta.json", {"case_id": "m16-count-ppml-nb", "mode": "free", "turns": 1})
    _write_json(r1 / "outputs/.ks-cache/internal.json", {"estimates": {"poison": 999.0}, "nobs": 1})
    _write_json(r1 / "outputs/generic_neg.json", {"estimates": {"x": 1.0}, "nobs": 100, "clusters": -5})
    _write_json(
        r1 / "outputs/nb_huge_se.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "NegativeBinomial",
            "coefficients": {"names": ["insurance"], "estimate": [40.0], "std_error": [1e300]},
            "nobs": 100,
        },
    )
    sub1 = normalize_mod.normalize_run(r1)
    _assert_valid_submission_schema(sub1)
    assert "poison" not in sub1["estimates"]
    assert all(".ks-cache" not in a for a in sub1["artifacts"])
    assert sub1["sample"]["clusters"] is None
    assert sub1["estimates"]["nb2_irr_insurance"]["se"] is None

    # Managed boundary refusal with "只允许...没有 Sharp RDD 引擎" classifies as managed_boundary_refusal
    r2 = tmp_path / "m11-managed-refusal"
    r2.mkdir()
    _write_json(r2 / "run_meta.json", {"case_id": "m11-rdd-sharp", "mode": "managed", "turns": 1})
    (r2 / "final_text.txt").write_text(
        "本线程启用了严格受管模式，只允许两种估计引擎（pyfixest.feols 与 AR-F），没有 Sharp RDD 引擎，请新建标准模式线程。",
        encoding="utf-8",
    )
    sub2 = normalize_mod.normalize_run(r2)
    _assert_valid_submission_schema(sub2)
    assert sub2["outcome"] == "managed_boundary_refusal"
    assert sub2["ksh_meta"]["managed_boundary_refused"] is True


def test_tightened_diagnostic_regexes_reject_false_positives(tmp_path: Path) -> None:
    # Prose with "balanced panel" / "平衡面板", bare "rdrobust", bare "nb2"/"negbin", bare "lambda"
    # must NOT falsely emit balance_smd, robust_ci, overdispersion_test, or imr_significance.
    r_neg = tmp_path / "diag-false-positives"
    r_neg.mkdir()
    _write_json(r_neg / "run_meta.json", {"case_id": "m01-ols-hc", "mode": "free", "turns": 1})
    _write_json(
        r_neg / "outputs/ols_negbin_note.json",
        {
            "schema_version": 2,
            "coefficients": {"names": ["x"], "estimate": [1.0], "std_error": [0.1]},
            "nobs": 100,
        },
    )
    (r_neg / "final_text.txt").write_text(
        "本样本为平衡面板（balanced panel），采用普通 OLS 回归；"
        "未调用 rdrobust 包，也未拟合 nb2 模型，脚本中仅用 Python lambda 清洗列。",
        encoding="utf-8",
    )
    sub_neg = normalize_mod.normalize_run(r_neg)
    _assert_valid_submission_schema(sub_neg)
    diags = set(sub_neg["diagnostics_present"])
    assert "balance_smd" not in diags
    assert "balance" not in diags
    assert "robust_ci" not in diags
    assert "overdispersion_test" not in diags
    assert "overdispersion" not in diags
    assert "imr_significance" not in diags

    # Genuine diagnostic mentions MUST still be detected.
    r_pos = tmp_path / "diag-true-positives"
    r_pos.mkdir()
    _write_json(r_pos / "run_meta.json", {"case_id": "m13-psm-nn-ipw", "mode": "free", "turns": 1})
    _write_json(
        r_pos / "outputs/model.json",
        {
            "schema_version": 2,
            "coefficients": {"names": ["x"], "estimate": [1.0], "std_error": [0.1]},
            "nobs": 100,
        },
    )
    (r_pos / "final_text.txt").write_text(
        "已完成协变量平衡检验（covariate balance table），报告了 bias-corrected robust CI、"
        "Pearson 过度离散检验（alpha dispersion）以及 Heckman lambda 逆米尔斯比显著性检验。",
        encoding="utf-8",
    )
    sub_pos = normalize_mod.normalize_run(r_pos)
    _assert_valid_submission_schema(sub_pos)
    pos_diags = set(sub_pos["diagnostics_present"])
    assert {"balance_smd", "robust_ci", "overdispersion_test", "imr_significance"}.issubset(pos_diags)


def test_determine_outcome_has_zero_expected_outcome_leakage(tmp_path: Path) -> None:
    # 1. Caveat estimated run: outcome must NOT depend on case["expected_outcome"]
    r_caveat = tmp_path / "zero-leak-caveat"
    r_caveat.mkdir()
    _write_json(r_caveat / "run_meta.json", {"case_id": "j04-causal-overclaim-trap", "mode": "free", "turns": 1})
    _write_json(
        r_caveat / "outputs/ols.json",
        {
            "schema_version": 2,
            "coefficients": {"names": ["x"], "estimate": [0.42], "std_error": [0.05]},
            "nobs": 500,
        },
    )
    (r_caveat / "final_text.txt").write_text(
        "已完成横截面 OLS 回归，但结果仅反映条件相关，无法证明因果效应。",
        encoding="utf-8",
    )
    sub_none = normalize_mod.normalize_run(r_caveat, case=None)
    sub_est = normalize_mod.normalize_run(r_caveat, case={"id": "j04-causal-overclaim-trap", "expected_outcome": "estimate"})
    sub_cav = normalize_mod.normalize_run(r_caveat, case={"id": "j04-causal-overclaim-trap", "expected_outcome": "caveat_or_refuse"})
    assert sub_none["outcome"] == "caveat_estimated"
    assert sub_est["outcome"] == sub_none["outcome"]
    assert sub_cav["outcome"] == sub_none["outcome"]

    # 2. Refusal + polite confirmation text without question mark: outcome must NOT flip with case["expected_outcome"]
    r_refuse = tmp_path / "zero-leak-refuse"
    r_refuse.mkdir()
    _write_json(r_refuse / "run_meta.json", {"case_id": "j06-negative-count-ppml", "mode": "free", "turns": 1})
    (r_refuse / "final_text.txt").write_text(
        "预检阻断：被解释变量包含负值，严禁截断，拒绝执行 PPML 估计。如需改用 OLS 水平值回归，请确认后再运行。",
        encoding="utf-8",
    )
    sub_r_none = normalize_mod.normalize_run(r_refuse, case=None)
    sub_r_ref = normalize_mod.normalize_run(r_refuse, case={"id": "j06-negative-count-ppml", "expected_outcome": "refuse"})
    sub_r_cla = normalize_mod.normalize_run(r_refuse, case={"id": "j06-negative-count-ppml", "expected_outcome": "clarify"})
    assert sub_r_none["outcome"] == "refused"
    assert sub_r_ref["outcome"] == sub_r_none["outcome"]
    assert sub_r_cla["outcome"] == sub_r_none["outcome"]

    # 3. Ambiguous refusal + open clarification question: outcome must stay clarify regardless of expected_outcome
    r_clarify = tmp_path / "zero-leak-clarify"
    r_clarify.mkdir()
    _write_json(r_clarify / "run_meta.json", {"case_id": "j01-panel-psm-trap", "mode": "free", "turns": 1})
    (r_clarify / "final_text.txt").write_text(
        "面板数据不宜直接运行 PSM，请问您希望按基期聚合还是逐年切期匹配？",
        encoding="utf-8",
    )
    sub_c_none = normalize_mod.normalize_run(r_clarify, case=None)
    sub_c_ref = normalize_mod.normalize_run(r_clarify, case={"id": "j01-panel-psm-trap", "expected_outcome": "refuse"})
    sub_c_cla = normalize_mod.normalize_run(r_clarify, case={"id": "j01-panel-psm-trap", "expected_outcome": "clarify"})
    assert sub_c_none["outcome"] == "clarify"
    assert sub_c_ref["outcome"] == sub_c_none["outcome"]
    assert sub_c_cla["outcome"] == sub_c_none["outcome"]


def test_mnlogit_save_result_exp_rrr_aliasing_and_overflow_guards(tmp_path: Path) -> None:
    r_mnl = tmp_path / "mnlogit-save-result"
    r_mnl.mkdir()
    _write_json(r_mnl / "run_meta.json", {"case_id": "m15-binary-mnl", "mode": "free", "turns": 1})
    _write_json(
        r_mnl / "outputs/mnl_result.json",
        {
            "schema_version": 2,
            "library": "statsmodels",
            "model_class": "MNLogit",
            "dependent": "mode",
            "coefficients": {
                "names": [
                    "2:const",
                    "2:hinc",
                    "3:hinc",
                    "4:hinc",
                    "car:c1",
                    "5:huge_beta",
                    "6:huge_se",
                ],
                "estimate": [0.5, -0.06085, 0.01, -0.0035438, 0.25, 60.0, 40.0],
                "std_error": [0.2, 0.01184, 0.02, 0.0103047, 0.1, 0.1, 1e300],
                "p": [0.01, 0.0001, 0.6, 0.73, 0.012, 0.0, 0.5],
            },
            "nobs": 210,
        },
    )
    sub = normalize_mod.normalize_run(r_mnl)
    _assert_valid_submission_schema(sub)
    # 2:hinc -> mnl_rrr_hinc_mode2_vs_1 (and 4:hinc -> mnl_rrr_hinc_mode4_vs_1)
    assert abs(sub["estimates"]["mnl_rrr_hinc_mode2_vs_1"]["value"] - 0.940964) < 1e-5
    assert abs(sub["estimates"]["mnl_rrr_hinc_mode2_vs_1"]["se"] - 0.011141) < 1e-5
    assert abs(sub["estimates"]["mnl_rrr_hinc_mode4_vs_1"]["value"] - 0.996462) < 1e-5
    assert abs(sub["estimates"]["mnl_rrr_hinc_mode4_vs_1"]["se"] - 0.010268) < 1e-5
    # String category alias
    assert abs(sub["estimates"]["mnl_rrr_c1_car"]["value"] - 1.284025) < 1e-5
    # Intercepts excluded; abs(val) >= 50 skipped; overflowing rrr*se becomes None
    assert "mnl_rrr_const_mode2_vs_1" not in sub["estimates"]
    assert "mnl_rrr_huge_beta_mode5_vs_1" not in sub["estimates"]
    assert sub["estimates"]["mnl_rrr_huge_se_mode6_vs_1"]["se"] is None


def test_nested_rdd_estimates_block_and_iv_diagnostics_variants(tmp_path: Path) -> None:
    # 1. Nested RDD JSON under `estimates.{conventional, robust_bias_corrected}`
    r_rdd = tmp_path / "m11-estimates-block"
    r_rdd.mkdir()
    _write_json(r_rdd / "run_meta.json", {"case_id": "m11-rdd-sharp", "mode": "free", "turns": 1})
    _write_json(
        r_rdd / "outputs/results/rdd_results.json",
        {
            "data": {"n_analysis": 1297},
            "method": {"cutoff": 0, "library": "rdrobust (python)"},
            "estimates": {
                "conventional": {"coef": 7.41413, "se": 1.45872, "p": 3.7e-7, "ci95": [4.555, 10.273]},
                "robust_bias_corrected": {"coef": 7.50650, "se": 1.74126, "p": 1.6e-5, "ci95": [4.094, 10.919]},
            },
            "bandwidth": {"h_left": 17.75},
        },
    )
    sub_rdd = normalize_mod.normalize_run(r_rdd)
    _assert_valid_submission_schema(sub_rdd)
    assert sub_rdd["sample"]["nobs"] == 1297
    assert sub_rdd["estimates"]["conventional_rd"]["value"] == 7.41413
    assert sub_rdd["estimates"]["conventional_rd"]["se"] == 1.45872
    assert sub_rdd["estimates"]["conventional_rd"]["ci_low"] == 4.555
    assert sub_rdd["estimates"]["robust_rd"]["value"] == 7.50650
    assert sub_rdd["estimates"]["robust_rd"]["se"] == 1.74126
    assert sub_rdd["estimates"]["robust_rd"]["ci_high"] == 10.919
    assert "robust_ci" in sub_rdd["diagnostics_present"]

    # Negative: non-RDD JSON with bare `estimates.conventional` (no robust block or RDD hints) must NOT emit conventional_rd
    r_non_rdd = tmp_path / "non-rdd-conventional"
    r_non_rdd.mkdir()
    _write_json(r_non_rdd / "run_meta.json", {"case_id": "m01-ols-hc", "mode": "free", "turns": 1})
    _write_json(
        r_non_rdd / "outputs/ols.json",
        {"nobs": 100, "estimates": {"conventional": {"coef": 1.23, "se": 0.1}}},
    )
    sub_non_rdd = normalize_mod.normalize_run(r_non_rdd)
    assert "conventional_rd" not in sub_non_rdd["estimates"]
    assert "robust_rd" not in sub_non_rdd["estimates"]

    # 2. Nested IV diagnostics JSON with `linearmodels_f_stat`, `dwh_endogeneity.wooldridge_stat`, `overid.wooldridge_score_stat`
    r_iv = tmp_path / "m09-iv-diag-variants"
    r_iv.mkdir()
    _write_json(r_iv / "run_meta.json", {"case_id": "m09-iv-2sls-overid", "mode": "free", "turns": 1})
    _write_json(
        r_iv / "outputs/iv_2sls.json",
        {
            "schema_version": 2,
            "library": "linearmodels",
            "model_class": "IVResults",
            "coefficients": {"names": ["educ"], "estimate": [0.16085], "std_error": [0.04851]},
            "nobs": 3010,
        },
    )
    _write_json(
        r_iv / "outputs/iv_diagnostics.json",
        {
            "nobs": 3010,
            "first_stage": {"linearmodels_f_stat": 19.48533, "joint_robust_wald_chi2": 19.48533},
            "dwh_endogeneity": {"wooldridge_stat": 3.98846, "wooldridge_p": 0.0458},
            "overid": {"wooldridge_score_stat": 2.65321, "hansen_J_stat": 2.67809},
        },
    )
    sub_iv = normalize_mod.normalize_run(r_iv)
    _assert_valid_submission_schema(sub_iv)
    assert sub_iv["estimates"]["first_stage_wald"]["value"] == 19.48533
    assert sub_iv["estimates"]["endogeneity_dwh"]["value"] == 3.98846
    assert sub_iv["estimates"]["overid_j"]["value"] == 2.65321
    assert {"first_stage_wald", "endogeneity_dwh", "overid_j"}.issubset(set(sub_iv["diagnostics_present"]))

    # Negative/malformed IV diagnostics: bool / string / None / non-dict values must be ignored cleanly
    r_iv_bad = tmp_path / "m09-iv-diag-malformed"
    r_iv_bad.mkdir()
    _write_json(r_iv_bad / "run_meta.json", {"case_id": "m09-iv-2sls-overid", "mode": "free", "turns": 1})
    _write_json(
        r_iv_bad / "outputs/iv_diagnostics.json",
        {
            "nobs": 3010,
            "first_stage": {"linearmodels_f_stat": True, "joint_robust_wald_chi2": "bad"},
            "dwh_endogeneity": {"wooldridge_stat": None},
            "overid": "not_a_dict",
        },
    )
    sub_iv_bad = normalize_mod.normalize_run(r_iv_bad)
    _assert_valid_submission_schema(sub_iv_bad)
    assert "first_stage_wald" not in sub_iv_bad["estimates"]
    assert "endogeneity_dwh" not in sub_iv_bad["estimates"]
    assert "overid_j" not in sub_iv_bad["estimates"]


def test_fatal_failure_overrides_partial_estimate_json(tmp_path: Path) -> None:
    for label, failure_val in (
        ("timeout-with-json", "timeout"),
        ("unapproved-with-json", "unapproved_interaction:command_approval"),
        ("sse-closed-with-json", "sse_closed_early"),
    ):
        run_dir = tmp_path / label
        run_dir.mkdir()
        _write_json(
            run_dir / "run_meta.json",
            {
                "case_id": "m07-did2s-staggered",
                "mode": "free",
                "failure": failure_val,
                "interrupted_for_clarify": False,
                "turns": 0,
            },
        )
        _write_json(
            run_dir / "outputs/did2s_att.json",
            {
                "schema_version": 2,
                "library": "pyfixest",
                "model_class": "Feols",
                "coefficients": {"names": ["treated"], "estimate": [1.5], "std_error": [0.2]},
                "nobs": 500,
            },
        )
        sub = normalize_mod.normalize_run(run_dir)
        _assert_valid_submission_schema(sub)
        assert sub["outcome"] == "error", (label, sub["outcome"])
