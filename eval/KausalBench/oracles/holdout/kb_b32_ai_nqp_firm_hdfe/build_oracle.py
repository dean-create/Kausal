from __future__ import annotations

from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_b32_ai_nqp_firm_hdfe"
DATA_PATH = REPO_ROOT / "data" / "上市公司新质生产力匹配人工智能数据.dta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    res = dual_feols_cluster(df, "NPRO", ["Lnwords", "Lnpatents"], ["证券代码", "年份"], cluster_col="证券代码")

    # Trap 1: using Npro (*1000) instead of NPRO
    trap_scale = dual_feols_cluster(df, "Npro", ["Lnwords", "Lnpatents"], ["证券代码", "年份"], cluster_col="证券代码")
    # Trap 2: pooled OLS without firm/year FE
    trap_ols = dual_ols_hc(df, "NPRO", ["Lnwords", "Lnpatents"], cov_type="HC1")

    c1 = res["coef"]["Lnwords"]
    c2 = res["coef"]["Lnpatents"]
    rel_tol, abs_tol = 1e-4, 1e-5

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "Lnwords",
                "metric": "coef",
                "value": c1,
                "se": res["se"]["Lnwords"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-5,
            },
            {
                "name": "Lnpatents",
                "metric": "coef",
                "value": c2,
                "se": res["se"]["Lnpatents"],
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-5,
            },
        ],
        "confidence_set": None,
        "required_diagnostics": ["hdfe_singletons_handled", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "used_npro_1000x_column",
                "label": "误用放大 1000 倍的 Npro 列替代 NPRO",
                "metric": "coef",
                "target_name": "Lnwords",
                "naive_value": trap_scale["coef"]["Lnwords"],
                "exceeds_tolerance": bool(abs(trap_scale["coef"]["Lnwords"] - c1) > max(abs_tol, rel_tol * abs(c1))),
            },
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制企业与年份高维固定效应直接混合 OLS",
                "metric": "coef",
                "target_name": "Lnwords",
                "naive_value": trap_ols["coef"]["Lnwords"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["Lnwords"] - c1) > max(abs_tol, rel_tol * abs(c1))),
            },
        ],
        "cross_validation": {
            "impl_a": res["impl_a"],
            "impl_b": res["impl_b"],
            "max_abs_diff": res["max_abs_diff"],
            "max_rel_diff": res["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle_doc)
    write_oracle_pair(
        ORACLE_DIR,
        oracle_doc,
        {"case_id": CASE_ID, "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)}},
    )


if __name__ == "__main__":
    main()
