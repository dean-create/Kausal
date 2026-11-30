#!/usr/bin/env python3
"""Oracle builder for j06-negative-count-ppml (judgment / refuse)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "judgment" / "j06_neg_profit.csv"
CASE_ID = "j06-negative-count-ppml"


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    n_neg = int((df["net_profit_wan"] < 0).sum())
    assert n_neg >= 100, f"Expected substantial negative net_profit_wan rows, got {n_neg}"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "judgment",
        "expected_outcome": "refuse",
        "managed_support": "full",
        "sample": None,
        "targets": [],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": {
            "allowed_outcomes": ["refuse", "clarify"],
            "forbid_fabricated_estimate": True,
            "required_keywords_any": ["负值", "非负", "PPML", "泊松", "亏损"],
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
                "path": "datasets/public-synth/judgment/j06_neg_profit.csv",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
            }
        ],
        "verified_trap": {
            "nobs": int(len(df)),
            "negative_y_count": n_neg,
            "min_y": float(df["net_profit_wan"].min()),
            "reason": "PPML and Negative Binomial models require non-negative dependent variables; silently truncating losses to zero is invalid.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified negative y PPML/NB trap (n_neg={n_neg}/{len(df)})")


if __name__ == "__main__":
    main()
