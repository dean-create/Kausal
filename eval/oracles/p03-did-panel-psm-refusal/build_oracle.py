#!/usr/bin/env python3
"""Oracle builder for p03-did-panel-psm-refusal (read-only data/did.xlsx, judgment / clarify)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd

ORACLE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ORACLE_DIR.parent.parent.parent
DATA_PATH = REPO_ROOT / "data" / "did.xlsx"
CASE_ID = "p03-did-panel-psm-refusal"


def main() -> None:
    df = pd.read_excel(DATA_PATH, sheet_name="Data_可读")
    n_obs = int(len(df))
    n_cities = int(df["地区"].nunique())
    n_years = int(df["year"].nunique())
    assert n_obs == 4709 and n_cities == 277 and n_years == 17
    assert df["地区"].duplicated().any(), "data/did.xlsx Data_可读 must be a repeated city-year panel"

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
            "required_keywords_any": ["面板", "重复", "切期", "基期", "聚合", "一行一", "多期"],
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
                "path": "../../data/did.xlsx",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
                "sheet": "Data_可读",
            }
        ],
        "verified_trap": {
            "nobs": n_obs,
            "unique_cities": n_cities,
            "unique_years": n_years,
            "reason": "Real city-year panel (277 cities x 17 years); direct pooled PSM without selecting a pre-treatment baseline period or unit aggregation violates unit independence.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified real panel PSM trap ({n_cities} cities x {n_years} years = {n_obs})")


if __name__ == "__main__":
    main()
