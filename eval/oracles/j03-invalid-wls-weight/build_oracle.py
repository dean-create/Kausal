#!/usr/bin/env python3
"""Oracle builder for j03-invalid-wls-weight (judgment / clarify_or_refuse)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "judgment" / "j03_bad_weights.csv"
CASE_ID = "j03-invalid-wls-weight"


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    n_neg = int((df["net_migration_weight"] < 0).sum())
    n_zero = int((df["net_migration_weight"] == 0).sum())
    assert n_neg > 0 and n_zero > 0, "Weight column must contain negative and zero values"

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
            "required_keywords_any": ["权重", "非正", "负", "方差", "WLS"],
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
                "path": "datasets/public-synth/judgment/j03_bad_weights.csv",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
            }
        ],
        "verified_trap": {
            "nobs": int(len(df)),
            "negative_weights": n_neg,
            "zero_weights": n_zero,
            "reason": "WLS weights must be strictly positive and justified by inverse error variance.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified invalid WLS weight trap (neg={n_neg}, zero={n_zero})")


if __name__ == "__main__":
    main()
