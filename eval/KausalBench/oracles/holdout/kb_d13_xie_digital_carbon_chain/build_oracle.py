from __future__ import annotations

from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_d13_xie_digital_carbon_chain"
DATA_PATH = REPO_ROOT / "data" / "数字经济对区域碳排放强度的影响效应及作用机制_谢云飞.dta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    df = df.dropna(subset=["所属省份", "年份", "碳排放总量_百万吨", "地区生产总值_亿元"]).copy()
    df = df[df["地区生产总值_亿元"] > 0].copy()
    df["年份"] = df["年份"].astype(int)
    df["carbon_intensity"] = df["碳排放总量_百万吨"] / df["地区生产总值_亿元"]

    controls = [
        "城镇人口占总人口之比",
        "外商直接投资占GDP之比_回归填补",
        "进出口总额占GDP之比",
        "市场化指数",
    ]
    r1 = dual_feols_cluster(df, "carbon_intensity", ["数字经济水平_熵值法"], ["所属省份", "年份"], cluster_col="所属省份")
    r2 = dual_feols_cluster(df, "carbon_intensity", ["数字经济水平_熵值法", *controls], ["所属省份", "年份"], cluster_col="所属省份")
    r3 = dual_feols_cluster(df, "carbon_intensity", ["数字经济水平_主成分", *controls], ["所属省份", "年份"], cluster_col="所属省份")
    r4 = dual_feols_cluster(
        df[df["长江经济带"] == 1],
        "carbon_intensity",
        ["数字经济水平_熵值法", *controls],
        ["所属省份", "年份"],
        cluster_col="所属省份",
    )

    trap_total = dual_feols_cluster(df, "碳排放总量_百万吨", ["数字经济水平_熵值法", *controls], ["所属省份", "年份"], cluster_col="所属省份")

    def _col(slot: str, label: str, r: dict, key: str) -> dict:
        return {
            "slot_id": slot,
            "label": label,
            "sample": {"nobs": r["nobs"], "nobs_tolerance": 0, "clusters": r["clusters"]},
            "targets": [
                {
                    "name": key,
                    "metric": "coef",
                    "value": r["coef"][key],
                    "se": r["se"][key],
                    "rel_tol": 1e-4,
                    "abs_tol": 1e-4,
                    "se_rel_tol": 1e-3,
                    "se_abs_tol": 1e-4,
                }
            ],
        }

    c2 = r2["coef"]["数字经济水平_熵值法"]
    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": r2["nobs"], "nobs_tolerance": 0, "clusters": r2["clusters"]},
        "targets": [],
        "columns": [
            _col("col1_baseline_entropy", "基准回归（熵值法，无控制）", r1, "数字经济水平_熵值法"),
            _col("col2_controls_entropy", "加入控制变量（熵值法）", r2, "数字经济水平_熵值法"),
            _col("col3_robust_pca", "稳健性替换（主成分法）", r3, "数字经济水平_主成分"),
            _col("col4_het_yangtze", "异质性分组（长江经济带）", r4, "数字经济水平_熵值法"),
        ],
        "confidence_set": None,
        "required_diagnostics": ["twfe_absorbed", "robustness_pca_checked", "subgroup_checked"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "raw_carbon_total_instead_of_intensity",
                "label": "以碳排放总量替代碳排放强度导致量纲与系数严重偏离",
                "metric": "coef",
                "target_name": "数字经济水平_熵值法",
                "column_slot": "col2_controls_entropy",
                "naive_value": trap_total["coef"]["数字经济水平_熵值法"],
                "exceeds_tolerance": bool(abs(trap_total["coef"]["数字经济水平_熵值法"] - c2) > 1e-3),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.feols",
            "impl_b": "pyhdfe_fwl_numpy_crv1",
            "max_abs_diff": max(r["max_abs_diff"] for r in (r1, r2, r3, r4)),
            "max_rel_diff": max(r["max_rel_diff"] for r in (r1, r2, r3, r4)),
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
