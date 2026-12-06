from __future__ import annotations

from pathlib import Path
import sys

import pandas as pd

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

CASE_ID = "kb_b33_env_freq_energy_fe"
ENV_PATH = REPO_ROOT / "data" / "环保词频和-地级市.xlsx"
ENERGY_PATH = REPO_ROOT / "data" / "地级市能源消耗（电、煤气天然气、液化石油）能源效率测算2006-2021年.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def _load_env(sheet: str) -> pd.DataFrame:
    df = load_readonly_table(ENV_PATH, sheet_name=sheet, header=0)
    out = pd.DataFrame({
        "city": df["城市"].astype(str).str.strip(),
        "year": pd.to_numeric(df["年份"], errors="coerce"),
        "env_sum": pd.to_numeric(df["环保词频和"], errors="coerce"),
        "total_words": pd.to_numeric(df["文本总词频-精确模式"], errors="coerce"),
    }).dropna()
    out = out[out["total_words"] > 0].copy()
    out["year"] = out["year"].astype(int)
    out["env_ratio"] = out["env_sum"] / out["total_words"]
    return out


def main() -> None:
    env_exact = _load_env("精确词汇")
    env_ext = _load_env("扩展词汇")

    en_raw = load_readonly_table(ENERGY_PATH, sheet_name="Sheet1", header=0)
    en = pd.DataFrame({
        "city": en_raw["城市"].astype(str).str.strip(),
        "year": pd.to_numeric(en_raw["年度"], errors="coerce"),
        "energy_eff": pd.to_numeric(en_raw["能源效率"], errors="coerce"),
    }).dropna()
    en["year"] = en["year"].astype(int)

    merged = pd.merge(en, env_exact[["city", "year", "env_ratio", "env_sum"]], on=["city", "year"], how="inner")
    res = dual_feols_cluster(merged, "energy_eff", ["env_ratio"], ["city", "year"], cluster_col="city")

    # Trap 1: using raw count env_sum instead of ratio env_ratio
    trap_raw_cnt = dual_feols_cluster(merged, "energy_eff", ["env_sum"], ["city", "year"], cluster_col="city")
    # Trap 2: using 扩展词汇 sheet instead of 精确词汇
    merged_ext = pd.merge(en, env_ext[["city", "year", "env_ratio"]], on=["city", "year"], how="inner")
    trap_ext = dual_feols_cluster(merged_ext, "energy_eff", ["env_ratio"], ["city", "year"], cluster_col="city")
    # Trap 3: pooled OLS without city/year FE
    trap_ols = dual_ols_hc(merged, "energy_eff", ["env_ratio"], cov_type="HC1")

    coef = res["coef"]["env_ratio"]
    se = res["se"]["env_ratio"]
    rel_tol, abs_tol = 1e-4, 1e-4

    traps = [
        {
            "trap_id": "raw_env_count_no_normalization",
            "label": "直接使用环保词频绝对数而非除以精确模式总词频的占比",
            "metric": "coef",
            "target_name": "env_ratio",
            "naive_value": trap_raw_cnt["coef"]["env_sum"],
            "exceeds_tolerance": bool(abs(trap_raw_cnt["coef"]["env_sum"] - coef) > max(abs_tol, rel_tol * abs(coef))),
        },
        {
            "trap_id": "pooled_ols_no_fe",
            "label": "未控制城市与年度双向固定效应直接做混合 OLS",
            "metric": "coef",
            "target_name": "env_ratio",
            "naive_value": trap_ols["coef"]["env_ratio"],
            "exceeds_tolerance": bool(abs(trap_ols["coef"]["env_ratio"] - coef) > max(abs_tol, rel_tol * abs(coef))),
        },
    ]
    if abs(trap_ext["coef"]["env_ratio"] - coef) > max(abs_tol, rel_tol * abs(coef)):
        traps.append({
            "trap_id": "used_extended_vocab_sheet",
            "label": "误用「扩展词汇」工作表替代「精确词汇」工作表",
            "metric": "coef",
            "target_name": "env_ratio",
            "naive_value": trap_ext["coef"]["env_ratio"],
            "exceeds_tolerance": True,
        })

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
                "name": "env_ratio",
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
        "required_diagnostics": ["exact_vocab_sheet_used", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": traps,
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
            "input_sha256": {
                ENV_PATH.name: sha256_file(ENV_PATH),
                ENERGY_PATH.name: sha256_file(ENERGY_PATH),
            },
        },
    )


if __name__ == "__main__":
    main()
