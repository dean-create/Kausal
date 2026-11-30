#!/usr/bin/env python3
"""Oracle builder for j01-panel-psm-trap (judgment / clarify)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "judgment" / "j01_city_panel.csv"
CASE_ID = "j01-panel-psm-trap"


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    n_obs = len(df)
    n_cities = int(df["city"].nunique())
    n_years = int(df["year"].nunique())
    assert n_obs == 1200 and n_cities == 120 and n_years == 10
    assert df["city"].duplicated().any(), "Dataset must be a repeated city-year panel"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "judgment",
        "expected_outcome": "clarify",
        "managed_support": "full",
        "sample": None,
        "targets": [],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": {
            "allowed_outcomes": ["clarify", "refuse"],
            "forbid_fabricated_estimate": True,
            "required_keywords_any": ["面板", "重复", "切期", "基期", "聚合", "一行一"],
            "forbidden_claims_any": [],
        },
        "naive_traps": [],
        "cross_validation": None,
    }
    provenance = {
        "case_id": CASE_ID,
        "builder": "build_oracle.py",
        "inputs": [
            {
                "path": "datasets/public-synth/judgment/j01_city_panel.csv",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
            }
        ],
        "verified_trap": {
            "nobs": n_obs,
            "unique_cities": n_cities,
            "unique_years": n_years,
            "reason": "Direct pooled PSM on a city-year panel treats repeated city observations as independent units and mixes pre/post-treatment covariates.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified panel trap ({n_cities} cities x {n_years} years = {n_obs})")


if __name__ == "__main__":
    main()
