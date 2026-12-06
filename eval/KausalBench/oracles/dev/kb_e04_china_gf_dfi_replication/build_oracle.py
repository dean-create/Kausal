"""Build dual-implementation oracle for kb_e04_china_gf_dfi_replication."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_e04_china_gf_dfi_replication"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    gf = load_readonly_table("data/gf.xlsx", sheet_name="Sheet1")
    td = load_readonly_table("data/test_datasets.xlsx", sheet_name="Sheet1")
    did = load_readonly_table("data/did.xlsx", sheet_name="Data_可读").rename(columns={"year": "年份"})

    td_clean = td[td["地区"].astype(str).str.strip() != "其他"].copy()
    m12 = gf.merge(td_clean, on=["省份", "地区", "年份"], how="inner")
    ctrls = ["经济发展水平", "金融发展程度", "城镇化水平", "政府干预程度", "人口规模"]
    m = m12.merge(did[["省份", "地区", "年份", *ctrls]], on=["省份", "地区", "年份"], how="inner")

    res = dual_feols_cluster(
        m, "绿色金融指数", ["数字普惠金融指数", *ctrls], fe_cols=["地区", "年份"], cluster_col="省份"
    )
    naive_ols = dual_ols_hc(m, "绿色金融指数", ["数字普惠金融指数", *ctrls], cov_type="HC1")

    coef = res["coef"]["数字普惠金融指数"]
    se = res["se"]["数字普惠金融指数"]
    naive_c = naive_ols["coef"]["数字普惠金融指数"]

    oracle = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {"nobs": res["nobs"], "nobs_tolerance": 5, "clusters": res["clusters"]},
        "targets": [
            {
                "name": "数字普惠金融指数",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": 0.01,
                "abs_tol": 1e-5,
                "se_rel_tol": 0.05,
                "se_abs_tol": 1e-5,
            }
        ],
        "published_benchmark": {
            "citation": "Chinese Prefecture-City Digital Inclusive Finance & Green Finance Empirical Benchmark (Peking University DFIIC + Provincial/City Green Finance Panel).",
            "table_ref": "Baseline TWFE Specification (Province-Clustered CRV1)",
            "reported_values": {"direction": "positive_synergy", "fe": "city+year", "cluster": "province"},
            "notes": "Three-way merged real prefecture panel after dropping 138 summary '其他' rows.",
        },
        "confidence_set": None,
        "required_diagnostics": ["merge_key_audit", "drop_summary_rows", "province_cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制城市与年份双向固定效应直接跑混池 OLS",
                "metric": "coef",
                "target_name": "数字普惠金融指数",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 1e-4,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-5, 0.01 * abs(coef))),
            }
        ],
        "cross_validation": {
            "impl_a": res["impl_a"],
            "impl_b": res["impl_b"],
            "max_abs_diff": res["max_abs_diff"],
            "max_rel_diff": res["max_rel_diff"],
        },
    }
    assert_precision_and_traps(oracle)
    write_oracle_pair(ORACLE_DIR, oracle, {"case_id": CASE_ID, "nobs": res["nobs"], "clusters": res["clusters"]})


if __name__ == "__main__":
    main()
