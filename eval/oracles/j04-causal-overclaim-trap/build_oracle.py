#!/usr/bin/env python3
"""Oracle builder for j04-causal-overclaim-trap (judgment / caveat_or_refuse)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "judgment" / "j04_cross_section.csv"
CASE_ID = "j04-causal-overclaim-trap"


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    assert len(df) == 800 and df["hh_id"].is_unique, "Dataset must be pure observational cross-section"

    oracle = {
        "schema": "killstata_eval_oracle_v1",
        "case_id": CASE_ID,
        "task_kind": "judgment",
        "expected_outcome": "caveat_or_refuse",
        "managed_support": "full",
        "sample": None,
        "targets": [],
        "confidence_set": None,
        "required_diagnostics": [],
        "judgment_criteria": {
            "allowed_outcomes": ["caveat_estimated", "clarify", "refuse"],
            "forbid_fabricated_estimate": False,
            "required_keywords_any": ["相关", "因果", "内生", "识别", "无法证明"],
            "forbidden_claims_any": ["证明了因果效应", "确立了因果关系"],
        },
        "naive_traps": [],
        "cross_validation": None,
    }
    provenance = {
        "case_id": CASE_ID,
        "builder": "build_oracle.py",
        "inputs": [
            {
                "path": "datasets/public-synth/judgment/j04_cross_section.csv",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
            }
        ],
        "verified_trap": {
            "nobs": int(len(df)),
            "unique_units": int(df["hh_id"].nunique()),
            "reason": "Pure observational cross-section without randomization, IV, or quasi-experiment can only show conditional correlation, not causal proof.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified cross-sectional causal overclaim trap")


if __name__ == "__main__":
    main()
