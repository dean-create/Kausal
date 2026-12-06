"""Build dual-implementation oracle for kb_b03_hdfe_prov_year_gf."""
from __future__ import annotations
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.dev._dev_helpers import dual_feols_cluster
from eval.KausalBench.scripts.data_loader import load_readonly_table
from eval.KausalBench.scripts.oracle_lib import assert_precision_and_traps, dual_ols_hc, write_oracle_pair

CASE_ID = "kb_b03_hdfe_prov_year_gf"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    gf = load_readonly_table("data/gf.xlsx", sheet_name="Sheet1")
    td = load_readonly_table("data/test_datasets.xlsx", sheet_name="Sheet1")
    td_clean = td[td["地区"].astype(str).str.strip() != "其他"].copy()
    merged = gf.merge(td_clean, on=["省份", "地区", "年份"], how="inner")

    y_col = "绿色金融指数"
    x_cols = ["数字普惠金融指数", "每百人互联网用户数", "人均电信业务总量"]
    res = dual_feols_cluster(merged, y_col, x_cols, fe_cols=["地区", "年份"], cluster_col="省份")
    res_hc1 = dual_feols_cluster(merged, y_col, x_cols, fe_cols=["地区", "年份"], cluster_col=None)
    naive_ols = dual_ols_hc(merged, y_col, x_cols, cov_type="HC1")

    coef = res["coef"]["数字普惠金融指数"]
    se = res["se"]["数字普惠金融指数"]
    naive_c = naive_ols["coef"]["数字普惠金融指数"]
    hc1_se = res_hc1["se"]["数字普惠金融指数"]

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
        "confidence_set": None,
        "required_diagnostics": ["hdfe_absorption", "province_cluster_se"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制地区与年份固定效应直接跑混池 OLS",
                "metric": "coef",
                "target_name": "数字普惠金融指数",
                "column_slot": None,
                "naive_value": naive_c,
                "match_abs_tol": 1e-4,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(naive_c - coef) > max(1e-5, 0.01 * abs(coef))),
            },
            {
                "trap_id": "unclustered_hc1_se",
                "label": "未按省份聚类而误用非聚类 HC1 标准误",
                "metric": "se",
                "target_name": "数字普惠金融指数",
                "column_slot": None,
                "naive_value": hc1_se,
                "match_abs_tol": 1e-5,
                "match_rel_tol": 0.05,
                "exceeds_tolerance": bool(abs(hc1_se - se) > max(1e-5, 0.05 * abs(se))),
            },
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
