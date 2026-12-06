"""StatsPAI 合成控制家族准入测试（阶段 B：synth）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 3 个合成控制 R 金标准：
- sdid (12_sdid_R.json, synthdid::synthdid_estimate 0.0.9)
- gsynth (19_gsynth_R.json, gsynth::gsynth 1.4.0)
- synth (52_scm_unique_R.json, Synth::synth 1.1-10)
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pandas as pd

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_synth"
PARITY_SEED = 20260401


def _load_r_rows(filename: str) -> dict[str, dict]:
    doc = json.loads((FIXTURES / filename).read_text(encoding="utf-8"))
    return {row["statistic"]: row for row in doc["rows"]}


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, (
        f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"
    )


def test_statspai_pinned_version() -> None:
    import statspai as sp

    assert sp.__version__ == "1.47.0"


def test_admission_sdid_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "12_sdid.csv")
    gold = _load_r_rows("12_sdid_R.json")

    fit = sp.sdid(
        df,
        outcome="cigsale",
        unit="state",
        time="year",
        treated_unit="California",
        treatment_time=1989,
        backend="native",
        seed=PARITY_SEED,
    )

    g_att = gold["att_sdid"]
    _assert_rel(float(fit.estimate), float(g_att["estimate"]), 1e-6, "sdid att_sdid")
    assert int(fit.n_obs) == int(g_att["n"])
    assert math.isfinite(float(fit.se)) and float(fit.se) > 0.0


def test_admission_gsynth_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "19_gsynth.csv")
    gold = _load_r_rows("19_gsynth_R.json")

    fit = sp.gsynth(
        df,
        outcome="gdppc",
        unit="region",
        time="year",
        treated_unit="Basque Country",
        treatment_time=1970,
        backend="native",
        seed=PARITY_SEED,
    )

    _assert_rel(float(fit.estimate), float(gold["att_gsynth"]["estimate"]), 1e-6, "gsynth att_gsynth")
    assert int(fit.model_info["n_factors"]) == int(gold["n_factors"]["estimate"])
    pre_rmse = float(fit.model_info.get("pre_treatment_rmse", fit.model_info.get("pre_rmse")))
    _assert_rel(pre_rmse, float(gold["pre_rmse"]["estimate"]), 1e-6, "gsynth pre_rmse")


def test_admission_synth_unique_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "52_scm_unique.csv")
    gold = _load_r_rows("52_scm_unique_R.json")

    fit = sp.synth(
        df,
        outcome="y",
        unit="region",
        time="year",
        treated_unit="treated",
        treatment_time=20,
        method="classic",
    )

    _assert_rel(float(fit.estimate), float(gold["avg_post_gap"]["estimate"]), 1e-6, "synth avg_post_gap")
    assert float(fit.model_info["pre_treatment_rmse"]) <= 1e-8

    wdf = fit.model_info["weights"]
    wmap = dict(zip(wdf["unit"], wdf["weight"], strict=False))
    for d in range(5):
        actual_w = float(wmap.get(f"donor{d}", 0.0))
        expected_w = float(gold[f"weight_donor{d}"]["estimate"])
        assert abs(actual_w - expected_w) <= 1e-6, (
            f"synth weight_donor{d}: actual={actual_w}, expected={expected_w}"
        )


def test_synth_overrides_fragment_schema() -> None:
    import statspai as sp

    doc = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    reg = set(sp.list_functions())
    methods = doc["methods"]
    assert [m["fn"] for m in methods] == ["sdid", "gsynth", "synth"]
    for m in methods:
        assert m["fn"] in reg
        assert m["family"] == "synth"
        assert m["admitted"] is True
        assert m["verifier"] is None
        assert m["admissionTest"] == "engine/tests/test_statspai_admission_synth.py"
