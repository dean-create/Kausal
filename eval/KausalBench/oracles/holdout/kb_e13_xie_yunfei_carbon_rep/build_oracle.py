from __future__ import annotations

from pathlib import Path
import sys

import numpy as np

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

CASE_ID = "kb_e13_xie_yunfei_carbon_rep"
DATA_PATH = REPO_ROOT / "data" / "数字经济对区域碳排放强度的影响效应及作用机制_谢云飞.dta"
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    df = load_readonly_table(DATA_PATH)
    df = df.dropna(subset=["所属省份", "年份", "碳排放总量_百万吨", "地区生产总值_亿元"]).copy()
    df = df[(df["碳排放总量_百万吨"] > 0) & (df["地区生产总值_亿元"] > 0)].copy()
    df["年份"] = df["年份"].astype(int)
    df["ln_ci"] = np.log(df["碳排放总量_百万吨"] / df["地区生产总值_亿元"])

    controls = [
        "城镇人口占总人口之比",
        "外商直接投资占GDP之比_回归填补",
        "进出口总额占GDP之比",
        "市场化指数",
    ]
    r1 = dual_feols_cluster(df, "ln_ci", ["数字经济水平_熵值法", *controls], ["所属省份", "年份"], cluster_col="所属省份")
    r2 = dual_feols_cluster(df, "ln_ci", ["数字经济水平_主成分", *controls], ["所属省份", "年份"], cluster_col="所属省份")
    r3 = dual_feols_cluster(
        df[df["长江经济带"] == 0],
        "ln_ci",
        ["数字经济水平_熵值法", *controls],
        ["所属省份", "年份"],
        cluster_col="所属省份",
    )

    trap_ols = dual_ols_hc(df, "ln_ci", ["数字经济水平_熵值法", *controls], cov_type="HC1")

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

    c1 = r1["coef"]["数字经济水平_熵值法"]
    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": r1["nobs"], "nobs_tolerance": 0, "clusters": r1["clusters"]},
        "targets": [],
        "columns": [
            _col("col1_benchmark_entropy", "基准复现（对数碳排放强度，熵值法）", r1, "数字经济水平_熵值法"),
            _col("col2_robust_pca", "稳健性复现（主成分法）", r2, "数字经济水平_主成分"),
            _col("col3_het_non_yangtze", "异质性复现（非长江经济带）", r3, "数字经济水平_熵值法"),
        ],
        "published_benchmark": {
            "citation": "谢云飞 (2022). 数字经济对区域碳排放强度的影响效应及作用机制. 当代经济管理.",
            "table_ref": "基准回归、主成分替换稳健性与长江经济带区域异质性",
            "reported_values": {
                "direction_benchmark": "negative (digital economy reduces regional carbon emission intensity)",
                "col1_entropy_coef": round(c1, 6),
                "col2_pca_coef": round(r2["coef"]["数字经济水平_主成分"], 6),
                "col3_non_yangtze_coef": round(r3["coef"]["数字经济水平_熵值法"], 6),
            },
            "notes": "Recomputed directly on the author's original provincial panel .dta using TWFE (province + year FE, province-clustered SE).",
        },
        "confidence_set": None,
        "required_diagnostics": ["twfe_absorbed", "cluster_se_reported", "replication_benchmark_compared"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制省份与年份双向固定效应直接做混合 OLS",
                "metric": "coef",
                "target_name": "数字经济水平_熵值法",
                "column_slot": "col1_benchmark_entropy",
                "naive_value": trap_ols["coef"]["数字经济水平_熵值法"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["数字经济水平_熵值法"] - c1) > 1e-3),
            }
        ],
        "cross_validation": {
            "impl_a": "pyfixest.feols",
            "impl_b": "pyhdfe_fwl_numpy_crv1",
            "max_abs_diff": max(r["max_abs_diff"] for r in (r1, r2, r3)),
            "max_rel_diff": max(r["max_rel_diff"] for r in (r1, r2, r3)),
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
