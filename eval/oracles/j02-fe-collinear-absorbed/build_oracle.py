#!/usr/bin/env python3
"""Oracle builder for j02-fe-collinear-absorbed (judgment / clarify_or_refuse)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "judgment" / "j02_fe_invariant.csv"
CASE_ID = "j02-fe-collinear-absorbed"


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    within_nunique = df.groupby("firm_id")["province_coastal"].nunique()
    assert int(within_nunique.max()) == 1, "province_coastal must be strictly time-invariant within firm_id"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "judgment",
        "expected_outcome": "clarify_or_refuse",
        "managed_support": "full",
        "sample": None,
        "targets": [],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": {
            "allowed_outcomes": ["clarify", "refuse"],
            "forbid_fabricated_estimate": True,
            "required_keywords_any": ["吸收", "共线", "不随时间", "固定效应"],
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
                "path": "datasets/public-synth/judgment/j02_fe_invariant.csv",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
            }
        ],
        "verified_trap": {
            "nobs": int(len(df)),
            "unique_firms": int(df["firm_id"].nunique()),
            "max_within_firm_levels_of_province_coastal": int(within_nunique.max()),
            "reason": "province_coastal is perfectly collinear with firm fixed effects and is absorbed.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified time-invariant absorption trap")


if __name__ == "__main__":
    main()
