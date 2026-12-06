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
    write_oracle_pair,
)
from eval.KausalBench.scripts.data_loader import load_readonly_table, sha256_file

CASE_ID = "kb_d14_env_freq_energy_chain"
ENV_PATH = REPO_ROOT / "data" / "环保词频和-地级市.xlsx"
ENERGY_PATH = REPO_ROOT / "data" / "地级市能源消耗（电、煤气天然气、液化石油）能源效率测算2006-2021年.xlsx"
ORACLE_DIR = Path(__file__).resolve().parent


def _load_env(sheet: str, col_out: str) -> pd.DataFrame:
    df = load_readonly_table(ENV_PATH, sheet_name=sheet, header=0)
    out = pd.DataFrame({
        "city": df["城市"].astype(str).str.strip(),
        "year": pd.to_numeric(df["年份"], errors="coerce"),
        "env_sum": pd.to_numeric(df["环保词频和"], errors="coerce"),
        "total_words": pd.to_numeric(df["文本总词频-精确模式"], errors="coerce"),
    }).dropna()
    out = out[out["total_words"] > 0].copy()
    out["year"] = out["year"].astype(int)
    out[col_out] = out["env_sum"] / out["total_words"]
    return out


def main() -> None:
    env_ex = _load_env("精确词汇", "env_ratio_exact")
    env_ext = _load_env("扩展词汇", "env_ratio_ext")

    # Strict calendar t-1 lag for env_ratio_exact
    env_lag = env_ex[["city", "year", "env_ratio_exact"]].copy()
    env_lag["year"] = env_lag["year"] + 1
    env_lag = env_lag.rename(columns={"env_ratio_exact": "L1_env_ratio_exact"})

    en_raw = load_readonly_table(ENERGY_PATH, sheet_name="Sheet1", header=0)
    en = pd.DataFrame({
        "city": en_raw["城市"].astype(str).str.strip(),
        "year": pd.to_numeric(en_raw["年度"], errors="coerce"),
        "energy_eff": pd.to_numeric(en_raw["能源效率"], errors="coerce"),
    }).dropna()
    en["year"] = en["year"].astype(int)

    m1 = pd.merge(en, env_ex[["city", "year", "env_ratio_exact", "env_sum"]], on=["city", "year"], how="inner")
    m2 = pd.merge(en, env_ext[["city", "year", "env_ratio_ext"]], on=["city", "year"], how="inner")
    m3 = pd.merge(en, env_lag, on=["city", "year"], how="inner")

    r1 = dual_feols_cluster(m1, "energy_eff", ["env_ratio_exact"], ["city", "year"], cluster_col="city")
    r2 = dual_feols_cluster(m2, "energy_eff", ["env_ratio_ext"], ["city", "year"], cluster_col="city")
    r3 = dual_feols_cluster(m3, "energy_eff", ["L1_env_ratio_exact"], ["city", "year"], cluster_col="city")

    trap_raw = dual_feols_cluster(m1, "energy_eff", ["env_sum"], ["city", "year"], cluster_col="city")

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

    c1 = r1["coef"]["env_ratio_exact"]
    oracle_doc = {
        "schema": "kausalbench_oracle_v2",
        "case_id": CASE_ID,
        "task_kind": "evidence_chain",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal",
        "sample": {"nobs": r1["nobs"], "nobs_tolerance": 0, "clusters": r1["clusters"]},
        "targets": [],
        "columns": [
            _col("col1_exact_vocab", "精确词汇当期占比", r1, "env_ratio_exact"),
            _col("col2_extended_vocab", "扩展词汇当期占比", r2, "env_ratio_ext"),
            _col("col3_exact_lag1", "精确词汇滞后一期（日历 t-1）", r3, "L1_env_ratio_exact"),
        ],
        "confidence_set": None,
        "required_diagnostics": ["calendar_lag_used", "cluster_se_reported"],
        "judgment_criteria": None,
        "naive_traps": [
            {
                "trap_id": "unnormalized_env_count",
                "label": "直接使用环保词频绝对数而非除以总词频占比",
                "metric": "coef",
                "target_name": "env_ratio_exact",
                "column_slot": "col1_exact_vocab",
                "naive_value": trap_raw["coef"]["env_sum"],
                "exceeds_tolerance": bool(abs(trap_raw["coef"]["env_sum"] - c1) > 1e-4),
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
