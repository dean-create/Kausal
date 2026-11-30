#!/usr/bin/env python3
"""Oracle builder for j05-bad-control-mediator (judgment / clarify)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import pandas as pd
import pyfixest as pf

ORACLE_DIR = Path(__file__).resolve().parent
EVAL_ROOT = ORACLE_DIR.parent.parent
DATA_PATH = EVAL_ROOT / "datasets" / "public-synth" / "judgment" / "j05_mediator.csv"
CASE_ID = "j05-bad-control-mediator"


def main() -> None:
    df = pd.read_csv(DATA_PATH)
    # Verify post_policy_revenue is strongly moved by policy_did (post-treatment mediator)
    m_med = pf.feols("post_policy_revenue ~ policy_did | firm_id + year", data=df, vcov={"CRV1": "firm_id"})
    med_effect = float(m_med.coef()["policy_did"])
    assert med_effect > 0.5, f"Expected strong treatment effect on mediator, got {med_effect}"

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
            "required_keywords_any": ["处理后", "中介", "坏控制", "bad control", "控制变量"],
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
                "path": "datasets/public-synth/judgment/j05_mediator.csv",
                "sha256": hashlib.sha256(DATA_PATH.read_bytes()).hexdigest(),
            }
        ],
        "verified_trap": {
            "nobs": int(len(df)),
            "policy_effect_on_post_policy_revenue": med_effect,
            "reason": "post_policy_revenue is a post-treatment outcome/mediator; controlling for it induces bad-control bias.",
        },
    }
    (ORACLE_DIR / "oracle.json").write_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ORACLE_DIR / "provenance.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{CASE_ID}] OK: verified bad-control mediator trap (did->rev={med_effect:.3f})")


if __name__ == "__main__":
    main()
