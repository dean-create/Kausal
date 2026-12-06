from __future__ import annotations

from pathlib import Path
import re
import sys

import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[5]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file
from eval.KausalBench.oracles.holdout._holdout_lib import (
    assert_precision_and_traps,
    dual_feols_cluster,
    dual_ols_hc,
    write_oracle_pair,
)

CASE_ID = "kb_a23_digital_freq_long_wide_agg"
DATA_PATH = REPO_ROOT / "data" / "全国各省、市数字化关注度数字化词频比例统计2011-2021年.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def _norm_prov(name: str) -> str:
    s = str(name).strip()
    s = re.sub(r"(壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$", "", s)
    return s


def main() -> None:
    df_prov = load_readonly_table(DATA_PATH, sheet_name="省", header=0)
    df_city = load_readonly_table(DATA_PATH, sheet_name="市", header=0)

    df_prov["prov_norm"] = df_prov["province"].map(_norm_prov)
    df_prov["year"] = pd.to_numeric(df_prov["year"], errors="coerce")
    df_prov["count"] = pd.to_numeric(df_prov["count"], errors="coerce")
    df_prov["word_sum"] = pd.to_numeric(df_prov["word_sum"], errors="coerce")
    df_prov = df_prov.dropna(subset=["prov_norm", "year", "count", "word_sum"]).copy()
    df_prov["year"] = df_prov["year"].astype(int)

    prov_agg = (
        df_prov.groupby(["prov_norm", "year"], as_index=False)
        .agg(prov_digital_sum=("count", "sum"), prov_word_sum=("word_sum", "first"))
    )
    prov_agg = prov_agg[prov_agg["prov_word_sum"] > 0].copy()
    prov_agg["prov_ratio"] = prov_agg["prov_digital_sum"] / prov_agg["prov_word_sum"]

    city_clean = pd.DataFrame({
        "prov_norm": df_city["省"].map(_norm_prov),
        "city": df_city["市"].astype(str).str.strip(),
        "year": pd.to_numeric(df_city["年"], errors="coerce"),
        "city_ratio": pd.to_numeric(df_city["词频占比"], errors="coerce"),
    }).dropna()
    city_clean["year"] = city_clean["year"].astype(int)

    merged = pd.merge(city_clean, prov_agg[["prov_norm", "year", "prov_ratio"]], on=["prov_norm", "year"], how="inner")
    res = dual_feols_cluster(merged, "city_ratio", ["prov_ratio"], ["city", "year"], cluster_col="city")

    # Trap 1: pooled OLS without city & year FE
    trap_ols = dual_ols_hc(merged, "city_ratio", ["prov_ratio"], cov_type="HC1")
    # Trap 2: forgetting to sum keywords and taking mean(count)/word_sum instead
    prov_wrong = (
        df_prov.groupby(["prov_norm", "year"], as_index=False)
        .agg(prov_digital_mean=("count", "mean"), prov_word_sum=("word_sum", "first"))
    )
    prov_wrong["prov_ratio"] = prov_wrong["prov_digital_mean"] / prov_wrong["prov_word_sum"]
    merged_wrong = pd.merge(city_clean, prov_wrong[["prov_norm", "year", "prov_ratio"]], on=["prov_norm", "year"], how="inner")
    trap_mean_agg = dual_feols_cluster(merged_wrong, "city_ratio", ["prov_ratio"], ["city", "year"], cluster_col="city")

    coef = res["coef"]["prov_ratio"]
    se = res["se"]["prov_ratio"]
    rel_tol, abs_tol = 1e-4, 1e-4

    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "full",
        "sample": {
            "nobs": res["nobs"],
            "nobs_tolerance": 0,
            "clusters": res["clusters"],
        },
        "targets": [
            {
                "name": "prov_ratio",
                "metric": "coef",
                "value": coef,
                "se": se,
                "rel_tol": rel_tol,
                "abs_tol": abs_tol,
                "se_rel_tol": 1e-3,
                "se_abs_tol": 1e-4,
            }
        ],
        "confidence_set": None,
        "required_diagnostics": ["long_table_aggregated", "province_name_harmonized", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "pooled_ols_no_fe",
                "label": "未控制城市与年份双向固定效应直接混合 OLS",
                "metric": "coef",
                "target_name": "prov_ratio",
                "naive_value": trap_ols["coef"]["prov_ratio"],
                "exceeds_tolerance": bool(abs(trap_ols["coef"]["prov_ratio"] - coef) > max(abs_tol, rel_tol * abs(coef))),
            },
            {
                "trap_id": "mean_instead_of_sum_keyword_agg",
                "label": "长表聚合误对关键词频取均值而非求和导致省级占比量纲错误",
                "metric": "coef",
                "target_name": "prov_ratio",
                "naive_value": trap_mean_agg["coef"]["prov_ratio"],
                "exceeds_tolerance": bool(abs(trap_mean_agg["coef"]["prov_ratio"] - coef) > max(abs_tol, rel_tol * abs(coef))),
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
        {
            "case_id": CASE_ID,
            "input_sha256": {DATA_PATH.name: sha256_file(DATA_PATH)},
            "prov_agg_rows": int(len(prov_agg)),
        },
    )


if __name__ == "__main__":
    main()
