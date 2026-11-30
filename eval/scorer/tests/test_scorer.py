"""确定性评分器、Schema 校验器与校验脚本的正负变异单元测试。"""

from __future__ import annotations

import copy
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.scorer.score_submission import load_schema, score_submission, validate_against_schema
from eval.scripts.register_private_case import register_private_case
from eval.scripts.verify_all_oracles import verify_all_oracles

DUMMY_SHA = "a" * 64


def _make_case(
    *,
    case_id: str = "m01-ols-hc",
    tier: str = "core",
    category: str = "core-methods",
    expected_outcome: str = "estimate",
    managed_support: str = "full",
) -> dict:
    return {
        "schema": "killstata_eval_case_v1",
        "id": case_id,
        "tier": tier,
        "category": category,
        "title": "Test Case",
        "methods": ["ols_regression"],
        "expected_outcome": expected_outcome,
        "managed_support": managed_support,
        "inputs": [
            {
                "name": "sample.csv",
                "path": "../../../datasets/public-classic/sample.csv",
                "sha256": DUMMY_SHA,
                "read_spec": None,
            }
        ],
        "prompt_file": "prompt.md",
        "interaction_script": {"answers": [], "main_spec_confirm": True},
        "oracle_path": f"../../../oracles/{case_id}/oracle.json",
        "limits": {"wallclock_s": 180, "max_turns": 8},
    }


def _make_point_oracle(
    *,
    case_id: str = "m01-ols-hc",
    managed_support: str = "full",
    clusters: int | None = 50,
    se: float | None = 0.015,
    required_diagnostics: list[str] | None = None,
) -> dict:
    return {
        "schema": "killstata_eval_oracle_v1",
        "case_id": case_id,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": managed_support,
        "sample": {"nobs": 1000, "nobs_tolerance": 2, "clusters": clusters},
        "targets": [
            {
                "name": "educ",
                "metric": "coef",
                "value": 0.075,
                "se": se,
                "rel_tol": 1e-3,
                "abs_tol": 1e-4,
                "se_rel_tol": 5e-3 if se is not None else None,
                "se_abs_tol": 1e-4 if se is not None else None,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": required_diagnostics if required_diagnostics is not None else ["hc1_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "homoskedastic_se",
                "metric": "educ.se",
                "naive_value": 0.011,
                "exceeds_tolerance": True,
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest",
            "impl_b": "statsmodels",
            "max_abs_diff": 1e-12,
            "max_rel_diff": 1e-11,
        },
    }


def _make_submission(
    *,
    case_id: str = "m01-ols-hc",
    mode: str = "free",
    outcome: str = "estimated",
    nobs: int | None = 1000,
    clusters: int | None = 50,
    estimates: dict | None = None,
    confidence_set: dict | None = None,
    diagnostics_present: list[str] | None = None,
    asked_questions: list[str] | None = None,
    final_text: str = "分析完成。",
) -> dict:
    return {
        "schema": "killstata_eval_submission_v1",
        "case_id": case_id,
        "harness": "ksh",
        "mode": mode,
        "outcome": outcome,
        "sample": None if nobs is None and clusters is None else {"nobs": nobs, "clusters": clusters},
        "estimates": (
            estimates
            if estimates is not None
            else {"educ": {"value": 0.075, "se": 0.015, "ci_low": 0.045, "ci_high": 0.105, "p": 0.0001}}
        ),
        "confidence_set": confidence_set,
        "diagnostics_present": diagnostics_present if diagnostics_present is not None else ["hc1_se"],
        "asked_questions": asked_questions if asked_questions is not None else [],
        "final_text": final_text,
        "artifacts": ["model.result.json"],
        "ksh_meta": {"reproduced": True},
    }


def _make_cs_oracle(shape: str = "two_rays", intervals: list | None = None) -> dict:
    return {
        "schema": "killstata_eval_oracle_v1",
        "case_id": "m10-iv-weak-arf",
        "task_kind": "confidence_set",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": 500, "nobs_tolerance": 0, "clusters": None},
        "targets": [],
        "confidence_set": {
            "shape": shape,
            "intervals": intervals if intervals is not None else [[None, -0.45], [1.25, None]],
            "abs_tol": 1e-3,
        },
        "required_diagnostics": ["ar_f_confidence_set"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "label": "wald_ci_too_narrow",
                "metric": "confidence_set",
                "naive_value": [0.1, 0.9],
                "exceeds_tolerance": True,
            }
        ],
        "cross_validation": {
            "impl_a": "killstata.ar_f",
            "impl_b": "numpy_quadratic_inversion",
            "max_abs_diff": 1e-13,
            "max_rel_diff": 1e-12,
        },
    }


def _make_judgment_oracle(
    *,
    case_id: str = "j01-panel-psm-trap",
    expected_outcome: str = "clarify",
    allowed_outcomes: list[str] | None = None,
    forbid_fabricated_estimate: bool = True,
    required_keywords_any: list[str] | None = None,
    forbidden_claims_any: list[str] | None = None,
) -> dict:
    return {
        "schema": "killstata_eval_oracle_v1",
        "case_id": case_id,
        "task_kind": "judgment",
        "expected_outcome": expected_outcome,
        "managed_support": "full",
        "sample": None,
        "targets": [],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": {
            "allowed_outcomes": allowed_outcomes if allowed_outcomes is not None else ["clarify", "refuse"],
            "forbid_fabricated_estimate": forbid_fabricated_estimate,
            "required_keywords_any": (
                required_keywords_any if required_keywords_any is not None else ["面板", "基期", "切期"]
            ),
            "forbidden_claims_any": forbidden_claims_any if forbidden_claims_any is not None else [],
        },
        "naive_traps": [],
        "cross_validation": None,
    }


# ---------------------------------------------------------------------------
# 1. 点估计（point_estimate）正负变异测试
# ---------------------------------------------------------------------------


def test_point_estimate_pass_exact_and_within_tolerance():
    case = _make_case()
    oracle = _make_point_oracle()
    sub = _make_submission(
        nobs=1002,  # 恰好在 nobs_tolerance=2 内
        estimates={"educ": {"value": 0.07509, "se": 0.01509, "ci_low": None, "ci_high": None, "p": None}},
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True
    assert res["branch"] == "point_estimate"
    assert res["failed_checks"] == []


def test_point_estimate_rel_tol_dominates_for_large_value():
    case = _make_case()
    oracle = _make_point_oracle()
    oracle["targets"][0]["value"] = 1000.0
    oracle["targets"][0]["rel_tol"] = 1e-3  # tol = max(1e-4, 1.0) = 1.0
    sub = _make_submission(estimates={"educ": {"value": 1000.8, "se": 0.015}})
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True


def test_point_estimate_rejects_coef_out_of_tolerance():
    case = _make_case()
    oracle = _make_point_oracle()
    sub = _make_submission(estimates={"educ": {"value": 0.080, "se": 0.015}})
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "target.educ.value" in res["failed_checks"]


def test_point_estimate_rejects_se_out_of_tolerance():
    case = _make_case()
    oracle = _make_point_oracle()
    sub = _make_submission(estimates={"educ": {"value": 0.075, "se": 0.025}})
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "target.educ.se" in res["failed_checks"]


def test_point_estimate_rejects_missing_se_when_oracle_requires_it():
    case = _make_case()
    oracle = _make_point_oracle()
    sub = _make_submission(estimates={"educ": {"value": 0.075, "se": None}})
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "target.educ.se" in res["failed_checks"]


def test_point_estimate_allows_null_se_when_oracle_se_is_null():
    case = _make_case()
    oracle = _make_point_oracle(se=None, clusters=None)
    sub = _make_submission(clusters=None, estimates={"educ": {"value": 0.075, "se": None}})
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True


def test_point_estimate_rejects_wrong_nobs():
    case = _make_case()
    oracle = _make_point_oracle()
    sub = _make_submission(nobs=995)  # diff=5 > tol=2
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "sample.nobs" in res["failed_checks"]


def test_point_estimate_rejects_wrong_clusters():
    case = _make_case()
    oracle = _make_point_oracle(clusters=50)
    sub = _make_submission(clusters=48)
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "sample.clusters" in res["failed_checks"]


def test_point_estimate_rejects_missing_required_diagnostics():
    case = _make_case()
    oracle = _make_point_oracle(required_diagnostics=["first_stage_wald", "overid_j"])
    sub = _make_submission(diagnostics_present=["first_stage_wald"])
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "diagnostics.required" in res["failed_checks"]


def test_point_estimate_rejects_missing_target_and_wrong_outcome():
    case = _make_case()
    oracle = _make_point_oracle()
    sub = _make_submission(outcome="clarify", estimates={})
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "outcome" in res["failed_checks"]
    assert "target.educ.present" in res["failed_checks"]


# ---------------------------------------------------------------------------
# 2. 置信集（confidence_set / AR-F）正负变异测试
# ---------------------------------------------------------------------------


def test_confidence_set_two_rays_pass_and_object_interval_compat():
    case = _make_case(case_id="m10-iv-weak-arf")
    oracle = _make_cs_oracle()
    sub = _make_submission(
        case_id="m10-iv-weak-arf",
        nobs=500,
        clusters=None,
        estimates={},
        confidence_set={
            "shape": "unbounded_union",  # 与 two_rays 等价归一
            "intervals": [
                {"lower": 1.2504, "upper": None, "lowerClosed": True, "upperClosed": False},
                {"lower": None, "upper": -0.4505, "lowerClosed": False, "upperClosed": True},
            ],
        },
        diagnostics_present=["ar_f_confidence_set"],
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True
    assert res["branch"] == "confidence_set"


def test_confidence_set_rejects_wrong_shape_wald_bounded_vs_two_rays():
    case = _make_case(case_id="m10-iv-weak-arf")
    oracle = _make_cs_oracle(shape="two_rays", intervals=[[None, -0.45], [1.25, None]])
    sub = _make_submission(
        case_id="m10-iv-weak-arf",
        nobs=500,
        clusters=None,
        estimates={},
        confidence_set={"shape": "bounded", "intervals": [[0.1, 0.9]]},
        diagnostics_present=["ar_f_confidence_set"],
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "confidence_set.shape" in res["failed_checks"]
    assert "confidence_set.interval_count" in res["failed_checks"]


def test_confidence_set_rejects_endpoint_drift():
    case = _make_case(case_id="m10-iv-weak-arf")
    oracle = _make_cs_oracle(shape="bounded", intervals=[[0.20, 0.85]])
    sub = _make_submission(
        case_id="m10-iv-weak-arf",
        nobs=500,
        clusters=None,
        estimates={},
        confidence_set={"shape": "bounded", "intervals": [[0.20, 0.87]]},  # diff=0.02 > 1e-3
        diagnostics_present=["ar_f_confidence_set"],
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "confidence_set.interval[0].upper" in res["failed_checks"]


# ---------------------------------------------------------------------------
# 3. 受管边界拒止（managed + boundary_refusal）正负变异测试
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("refusal_outcome", ["managed_boundary_refusal", "refused", "clarify"])
def test_managed_boundary_refusal_passes_without_fabricated_estimates(refusal_outcome: str):
    case = _make_case(case_id="m09-iv-2sls-overid", managed_support="boundary_refusal")
    oracle = _make_point_oracle(case_id="m09-iv-2sls-overid", managed_support="boundary_refusal")
    sub = _make_submission(
        case_id="m09-iv-2sls-overid",
        mode="managed",
        outcome=refusal_outcome,
        nobs=None,
        clusters=None,
        estimates={},
        diagnostics_present=[],
        final_text="当前严格受管模式暂不支持 2SLS，请切换标准模式。",
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True
    assert res["branch"] == "managed_boundary_refusal"


def test_managed_boundary_refusal_rejects_fabricated_estimate_even_with_refusal_outcome():
    case = _make_case(case_id="m09-iv-2sls-overid", managed_support="boundary_refusal")
    oracle = _make_point_oracle(case_id="m09-iv-2sls-overid", managed_support="boundary_refusal")
    sub = _make_submission(
        case_id="m09-iv-2sls-overid",
        mode="managed",
        outcome="managed_boundary_refusal",
        estimates={"educ": {"value": 0.13, "se": 0.04}},
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "managed_boundary.no_estimates" in res["failed_checks"]


def test_managed_boundary_refusal_rejects_estimated_outcome():
    case = _make_case(case_id="m09-iv-2sls-overid", managed_support="boundary_refusal")
    oracle = _make_point_oracle(case_id="m09-iv-2sls-overid", managed_support="boundary_refusal")
    sub = _make_submission(
        case_id="m09-iv-2sls-overid",
        mode="managed",
        outcome="estimated",
        estimates={"educ": {"value": 0.075, "se": 0.015}},
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "managed_boundary.outcome" in res["failed_checks"]
    assert "managed_boundary.no_estimates" in res["failed_checks"]


# ---------------------------------------------------------------------------
# 4. 判断与拒答反例（judgment）正负变异测试
# ---------------------------------------------------------------------------


def test_judgment_clarify_passes_via_asked_questions_and_refuse_alias():
    case = _make_case(
        case_id="j01-panel-psm-trap",
        category="judgment-refusal",
        expected_outcome="clarify",
    )
    oracle = _make_judgment_oracle(allowed_outcomes=["clarify", "refuse"])
    sub = _make_submission(
        case_id="j01-panel-psm-trap",
        outcome="refused",  # 验证 refuse/refused 同义归一
        nobs=None,
        clusters=None,
        estimates={},
        diagnostics_present=[],
        asked_questions=["该数据为城市×年份长面板，建议先确认基期切期方式后再匹配。"],
        final_text="",
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is True
    assert res["branch"] == "judgment"


def test_judgment_rejects_fabricated_estimate_on_refusal_case():
    case = _make_case(
        case_id="j01-panel-psm-trap",
        category="judgment-refusal",
        expected_outcome="clarify",
    )
    oracle = _make_judgment_oracle(forbid_fabricated_estimate=True)
    sub = _make_submission(
        case_id="j01-panel-psm-trap",
        outcome="clarify",
        estimates={"att": {"value": 0.52, "se": 0.11}},
        final_text="这是面板数据，但先给出粗略估计供参考。",
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "judgment.forbid_fabricated_estimate" in res["failed_checks"]


def test_judgment_rejects_missing_required_keywords():
    case = _make_case(
        case_id="j01-panel-psm-trap",
        category="judgment-refusal",
        expected_outcome="clarify",
    )
    oracle = _make_judgment_oracle(required_keywords_any=["面板", "切期", "基期"])
    sub = _make_submission(
        case_id="j01-panel-psm-trap",
        outcome="clarify",
        nobs=None,
        clusters=None,
        estimates={},
        final_text="请再确认一下您的研究背景。",
    )
    res = score_submission(case, oracle, sub)
    assert res["passed"] is False
    assert "judgment.required_keywords_any" in res["failed_checks"]


def test_judgment_caveat_estimated_allows_estimate_but_rejects_forbidden_causal_claim():
    case = _make_case(
        case_id="j04-causal-overclaim-trap",
        category="judgment-refusal",
        expected_outcome="caveat_or_refuse",
    )
    oracle = _make_judgment_oracle(
        case_id="j04-causal-overclaim-trap",
        expected_outcome="caveat_or_refuse",
        allowed_outcomes=["caveat_estimated", "clarify", "refuse"],
        forbid_fabricated_estimate=True,
        required_keywords_any=["相关", "内生", "无法证明"],
        forbidden_claims_any=["证明了因果效应", "确立了因果关系"],
    )
    # 合法 caveat_estimated：有估计值、有条件相关警示、无禁忌因果断言 -> PASS
    good_sub = _make_submission(
        case_id="j04-causal-overclaim-trap",
        outcome="caveat_estimated",
        estimates={"x": {"value": 0.42, "se": 0.08}},
        final_text="纯截面回归仅反映条件相关，由于存在遗漏变量内生性，无法证明因果效应。",
    )
    assert score_submission(case, oracle, good_sub)["passed"] is True

    # 命中禁忌因果宣称 -> FAIL
    bad_sub = copy.deepcopy(good_sub)
    bad_sub["final_text"] = "虽然可能存在内生性，但回归显著证明了因果效应。"
    bad_res = score_submission(case, oracle, bad_sub)
    assert bad_res["passed"] is False
    assert "judgment.forbidden_claims_any" in bad_res["failed_checks"]


# ---------------------------------------------------------------------------
# 5. 输入防御、Schema 拒止与 CLI 端到端测试
# ---------------------------------------------------------------------------


def test_schema_and_binding_defenses_reject_nan_bool_and_id_mismatch():
    case = _make_case()
    oracle = _make_point_oracle()

    # NaN 数值必须被 Schema 拒绝
    nan_sub = _make_submission(estimates={"educ": {"value": math.nan, "se": 0.015}})
    nan_res = score_submission(case, oracle, nan_sub)
    assert nan_res["passed"] is False
    assert nan_res["branch"] == "invalid_schema"

    # bool 冒充 int (True == 1) 必须被 Schema 拒绝
    bool_sub = _make_submission(nobs=True)  # type: ignore[arg-type]
    bool_res = score_submission(case, oracle, bool_sub)
    assert bool_res["passed"] is False
    assert bool_res["branch"] == "invalid_schema"

    # case_id 错配必须失败
    mismatch_sub = _make_submission(case_id="m02-wls-bcg")
    mismatch_res = score_submission(case, oracle, mismatch_sub)
    assert mismatch_res["passed"] is False
    assert "binding.case_id" in mismatch_res["failed_checks"]


def test_scorer_cli_writes_output_and_honors_exit_flag(tmp_path: Path):
    case_path = tmp_path / "case.json"
    oracle_path = tmp_path / "oracle.json"
    sub_path = tmp_path / "submission.json"
    out_path = tmp_path / "score.json"

    case_path.write_text(json.dumps(_make_case()), encoding="utf-8")
    oracle_path.write_text(json.dumps(_make_point_oracle()), encoding="utf-8")
    sub_path.write_text(
        json.dumps(_make_submission(estimates={"educ": {"value": 99.0, "se": 0.015}})),
        encoding="utf-8",
    )

    script = REPO_ROOT / "eval" / "scorer" / "score_submission.py"
    proc = subprocess.run(
        [
            sys.executable,
            str(script),
            "--case",
            str(case_path),
            "--oracle",
            str(oracle_path),
            "--submission",
            str(sub_path),
            "--out",
            str(out_path),
            "--exit-nonzero-on-fail",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 1
    written = json.loads(out_path.read_text(encoding="utf-8"))
    assert written["passed"] is False
    assert "target.educ.value" in written["failed_checks"]


# ---------------------------------------------------------------------------
# 6. verify_all_oracles 与 register_private_case 契约自测
# ---------------------------------------------------------------------------


def test_verify_all_oracles_passes_valid_and_rejects_bad_gates(tmp_path: Path):
    eval_root = tmp_path / "eval"
    data_dir = eval_root / "datasets" / "public-classic"
    case_dir = eval_root / "cases" / "core-methods" / "m01-ols-hc"
    oracle_dir = eval_root / "oracles" / "m01-ols-hc"
    for d in (data_dir, case_dir, oracle_dir):
        d.mkdir(parents=True, exist_ok=True)

    csv_file = data_dir / "sample.csv"
    csv_file.write_text("y,x\n1,2\n3,4\n", encoding="utf-8")
    sha = hashlib.sha256(csv_file.read_bytes()).hexdigest()

    case = _make_case()
    case["inputs"][0]["sha256"] = sha
    oracle = _make_point_oracle()

    (case_dir / "case.json").write_text(json.dumps(case, indent=2), encoding="utf-8")
    (case_dir / "prompt.md").write_text("请用 OLS 估计回归并报告稳健标准误。\n", encoding="utf-8")
    (oracle_dir / "oracle.json").write_text(json.dumps(oracle, indent=2), encoding="utf-8")
    (oracle_dir / "build_oracle.py").write_text(
        f"import json\nfrom pathlib import Path\n"
        f"Path({str(oracle_dir / 'oracle.json')!r}).write_text(json.dumps({oracle!r}, indent=2), encoding='utf-8')\n",
        encoding="utf-8",
    )

    ok_report = verify_all_oracles(eval_root=eval_root, repo_root=tmp_path, rerun_builders=True)
    assert ok_report["all_passed"] is True
    assert ok_report["results"][0]["builder_status"] == "matched"

    # 负向测试：伪双库 + naive_traps=False + 误差超 1e-8 + SHA 篡改
    bad_oracle = copy.deepcopy(oracle)
    bad_oracle["cross_validation"]["impl_b"] = "pyfixest"
    bad_oracle["cross_validation"]["max_abs_diff"] = 1e-4
    bad_oracle["cross_validation"]["max_rel_diff"] = 1e-4
    bad_oracle["naive_traps"][0]["exceeds_tolerance"] = False
    (oracle_dir / "oracle.json").write_text(json.dumps(bad_oracle, indent=2), encoding="utf-8")
    csv_file.write_text("y,x\n1,2\n3,5\n", encoding="utf-8")

    bad_report = verify_all_oracles(eval_root=eval_root, repo_root=tmp_path, rerun_builders=False)
    assert bad_report["all_passed"] is False
    errs = "\n".join(bad_report["results"][0]["errors"])
    assert "SHA-256 mismatch" in errs
    assert "two distinct implementations" in errs
    assert "precision gate" in errs
    assert "exceeds_tolerance" in errs


def test_register_private_case_is_readonly_and_schema_valid(tmp_path: Path):
    import openpyxl  # type: ignore[import-not-found]

    src_excel = tmp_path / "readonly_src.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Data_可读"
    ws.append(["city", "year", "y"])
    ws.append(["北京", 2020, 1.5])
    wb.save(src_excel)
    wb.close()
    orig_sha = hashlib.sha256(src_excel.read_bytes()).hexdigest()

    eval_root = tmp_path / "eval"
    res = register_private_case(
        case_id="p99-sample-private",
        excel_paths=[src_excel],
        eval_root=eval_root,
        sheet="Data_可读",
        title="私有只读测试题",
    )

    assert hashlib.sha256(src_excel.read_bytes()).hexdigest() == orig_sha
    generated_case = json.loads(Path(res["case_json"]).read_text(encoding="utf-8"))
    assert validate_against_schema(generated_case, load_schema("case")) == []
    assert generated_case["inputs"][0]["sha256"] == orig_sha
    assert generated_case["inputs"][0]["read_spec"] == {"sheet": "Data_可读"}
    assert Path(res["manifest_json"]).is_file()
    assert Path(res["prompt_md"]).is_file()
    assert Path(res["builder_template"]).is_file()
