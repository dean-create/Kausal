"""StatsPAI 现代交错 DID 家族准入测试（A3）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 5 个现代 DID R 金标准：
- callaway_santanna (04_csdid_R.json)
- sun_abraham (05_sunab_R.json)
- did_imputation (16_bjs_R.json)
- bacon_decomposition (20_bacon_R.json)
- honest_did (10_honest_did_R.json)

同时校验 config/statspai-catalog.json 与 build-statspai-catalog.py --check 一致。
"""

from __future__ import annotations

import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
import pandas as pd

HARNESS_ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_did"


def _load_r_rows(filename: str) -> dict[str, dict]:
    doc = json.loads((FIXTURES / filename).read_text(encoding="utf-8"))
    return {row["statistic"]: row for row in doc["rows"]}


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"


def test_statspai_pinned_version() -> None:
    import statspai as sp

    assert sp.__version__ == "1.47.0"


def test_admission_callaway_santanna_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "04_csdid.csv")
    gold = _load_r_rows("04_csdid_R.json")

    fit = sp.callaway_santanna(
        df,
        y="lemp",
        g="first_treat",
        t="year",
        i="countyreal",
        estimator="reg",
        control_group="nevertreated",
        base_period="universal",
    )
    agg = sp.aggte(fit, type="simple", bstrap=False)

    g_simple = gold["simple_ATT"]
    _assert_rel(float(agg.estimate), float(g_simple["estimate"]), 1e-6, "csdid simple_ATT estimate")
    _assert_rel(float(agg.se), float(g_simple["se"]), 1e-6, "csdid simple_ATT se")
    assert int(agg.n_obs) == int(g_simple["n"])


def test_admission_sun_abraham_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "05_sunab.csv")
    gold = _load_r_rows("05_sunab_R.json")

    fit = sp.sun_abraham(
        df,
        y="lemp",
        g="first_treat",
        t="year",
        i="countyreal",
        aggregation="fixest_att",
        crit_dist="normal",
    )
    g_att = gold["weighted_avg_ATT"]
    _assert_rel(float(fit.estimate), float(g_att["estimate"]), 1e-6, "sunab weighted_avg_ATT estimate")
    _assert_rel(float(fit.se), float(g_att["se"]), 1e-6, "sunab weighted_avg_ATT se")
    assert int(fit.n_obs) == int(g_att["n"])


def test_admission_did_imputation_bjs_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "16_bjs.csv")
    gold = _load_r_rows("16_bjs_R.json")

    fit = sp.did_imputation(
        df,
        y="lemp",
        group="countyreal",
        time="year",
        first_treat="first_treat",
    )
    _assert_rel(float(fit.estimate), float(gold["att_bjs"]["estimate"]), 1e-3, "bjs att")
    _assert_rel(float(fit.se), float(gold["se_att"]["estimate"]), 1e-3, "bjs se")


def test_admission_bacon_decomposition_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "20_bacon.csv")
    gold = _load_r_rows("20_bacon_R.json")

    res = sp.bacon_decomposition(df, y="lemp", treat="treat", time="year", id="countyreal")
    _assert_rel(float(res["beta_twfe"]), float(gold["beta_twfe"]["estimate"]), 1e-3, "bacon beta_twfe")
    _assert_rel(float(res["weighted_sum"]), float(gold["weighted_sum"]["estimate"]), 1e-3, "bacon weighted_sum")


def test_admission_honest_did_flci_matches_r_golden() -> None:
    import statspai as sp
    from statspai.core.results import CausalResult

    gold = _load_r_rows("10_honest_did_R.json")
    es = pd.DataFrame(
        {
            "relative_time": [-3, -2, -1, 0, 1, 2],
            "att": [0.01, -0.02, 0.0, 0.5, 0.4, 0.3],
            "se": [0.05, 0.05, 0.05, 0.10, 0.10, 0.10],
        }
    )
    vcov = pd.DataFrame(
        np.diag(es["se"].to_numpy() ** 2),
        index=es["relative_time"],
        columns=es["relative_time"],
    )
    res = CausalResult(
        method="ParityHonestDiDInput",
        estimand="ATT(0)",
        estimate=0.5,
        se=0.10,
        pvalue=0.0,
        ci=(0.30, 0.70),
        alpha=0.05,
        n_obs=1000,
        model_info={"event_study": es, "event_study_vcov": vcov},
    )
    table = sp.honest_did(res, e=0, m_grid=[0.0, 0.05, 0.1, 0.2, 0.5], method="smoothness")
    assert table.attrs.get("interval") == "flci"

    for _, row in table.iterrows():
        m = float(row["M"])
        lo_key = "analytic_ci_lower_M_0" if m == 0.0 else f"ci_lower_M_{m:g}"
        hi_key = "analytic_ci_upper_M_0" if m == 0.0 else f"ci_upper_M_{m:g}"
        _assert_rel(float(row["ci_lower"]), float(gold[lo_key]["estimate"]), 1e-4, lo_key)
        _assert_rel(float(row["ci_upper"]), float(gold[hi_key]["estimate"]), 1e-4, hi_key)

    bm = float(sp.breakdown_m(res, e=0, method="smoothness", alpha=0.05))
    assert math.isfinite(bm) and bm > 0
    if "breakdown_m_e0" in gold:
        _assert_rel(bm, float(gold["breakdown_m_e0"]["estimate"]), 1e-3, "breakdown_m_e0")


def test_statspai_catalog_json_in_sync() -> None:
    script = HARNESS_ROOT / "scripts" / "build-statspai-catalog.py"
    proc = subprocess.run(
        [sys.executable, str(script), "--check"],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, f"catalog --check failed: {proc.stdout}\n{proc.stderr}"
