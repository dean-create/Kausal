"""StatsPAI 机制与异质性家族准入测试（阶段 B）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 R / Stata 金标准：
- mediate / mediation (36_mediation_R.json / 36_mediation_Stata.json; mediation::mediate & paramed)
- qreg (40_qreg_R.json / 40_qreg_Stata.json; quantreg::rq & Stata qreg, vce(robust))
- threshold (hansen_methods_Stata.csv; Stata 18 threshold OLS/HC0 & nl kink)
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_mechanism"


def _load_rows(filename: str) -> dict[str, dict]:
    doc = json.loads((FIXTURES / filename).read_text(encoding="utf-8"))
    return {row["statistic"]: row for row in doc["rows"]}


def _load_hansen_stata() -> dict[str, float]:
    table = pd.read_csv(FIXTURES / "hansen_methods_Stata.csv", skipinitialspace=True)
    values = pd.to_numeric(table["value"], errors="coerce")
    return {str(k): float(v) for k, v in zip(table["key"], values)}


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"


def _region_variance(fit: object, name: str) -> float:
    names = list(fit.params.index)
    vcov = fit.data_info["var_cov"]
    i = names.index(name)
    j = names.index("above" if name == "Intercept" else f"above:{name}")
    return float(vcov[i, i] + vcov[j, j] + 2 * vcov[i, j])


def test_statspai_pinned_version_and_overrides_fragment() -> None:
    import statspai as sp

    assert sp.__version__ == "1.50.1"
    reg = set(sp.list_functions())
    frag = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    methods = frag["methods"]
    assert {m["fn"] for m in methods} == {"mediate", "qreg", "threshold"}
    for m in methods:
        assert m["family"] == "mechanism"
        assert m["admitted"] is True
        assert m["fn"] in reg
        for comp in m.get("companions", []):
            assert comp in reg


def test_admission_mediation_and_mediate_match_r_and_stata_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "36_mediation.csv")
    gold_r = _load_rows("36_mediation_R.json")
    gold_s = _load_rows("36_mediation_Stata.json")

    res_delta = sp.mediation(df, y="y", d="treat", m="m", inference="delta")
    mi = res_delta.model_info
    for stat in ("acme", "ade", "total_effect", "prop_mediated"):
        _assert_rel(float(mi[stat]), float(gold_r[stat]["estimate"]), 1e-6, f"mediation {stat} vs R")
        _assert_rel(float(mi[stat]), float(gold_s[stat]["estimate"]), 1e-6, f"mediation {stat} vs Stata")
    _assert_rel(float(mi["se_acme"]), float(gold_s["acme"]["se"]), 1e-6, "mediation se_acme vs Stata")
    _assert_rel(float(mi["se_ade"]), float(gold_s["ade"]["se"]), 1e-6, "mediation se_ade vs Stata")

    res_mediate = sp.mediate(df, y="y", treat="treat", mediator="m", n_boot=200, seed=42)
    mi2 = res_mediate.model_info
    for stat in ("acme", "ade", "total_effect", "prop_mediated"):
        _assert_rel(float(mi2[stat]), float(gold_r[stat]["estimate"]), 1e-6, f"mediate {stat} vs R")


def test_admission_qreg_matches_r_and_stata_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "40_qreg.csv")
    gold_r = _load_rows("40_qreg_R.json")
    gold_s = _load_rows("40_qreg_Stata.json")

    res = sp.qreg(data=df, y="y", x=["x1", "x2"], quantile=0.5, vce="nid")
    dct = {
        str(v): (float(c), float(s))
        for v, c, s in zip(res.detail["variable"], res.detail["coefficient"], res.detail["se"])
    }
    for col, key in (("Intercept", "beta_intercept"), ("x1", "beta_x1"), ("x2", "beta_x2")):
        est, se = dct[col]
        _assert_rel(est, float(gold_r[key]["estimate"]), 1e-6, f"qreg {col} est vs R")
        _assert_rel(se, float(gold_r[key]["se"]), 1e-6, f"qreg {col} se vs R")
        _assert_rel(est, float(gold_s[key]["estimate"]), 1e-6, f"qreg {col} est vs Stata")
        _assert_rel(se, float(gold_s[key]["se"]), 1e-6, f"qreg {col} se vs Stata")


def test_admission_threshold_and_kink_match_stata_golden() -> None:
    import statspai as sp

    ts = pd.read_csv(FIXTURES / "textbook_ts.csv")
    ts["yt"] = 1 + 0.5 * ts.x1 + (ts.x2 > 0.3) * (1 + ts.x1) + 0.5 * ts.z1
    ts["yk"] = (
        1
        + 0.5 * ts.x1
        - np.minimum(ts.x2 - 0.3, 0)
        + 2 * np.maximum(ts.x2 - 0.3, 0)
        + 0.3 * ts.z1
    )
    gold = _load_hansen_stata()

    fit_ols = sp.threshold("yt ~ x1", ts, "x2", vce="ols")
    reg_ols = fit_ols.model_info["regimes"]
    assert float(fit_ols.model_info["threshold"]) == gold["thr.ols.gamma"]
    _assert_rel(float(fit_ols.diagnostics["Residual SS"]), gold["thr.ols.ssr"], 1e-12, "threshold ols ssr")
    _assert_rel(float(reg_ols.loc["x1", "below"]), gold["thr.ols.b1_x1"], 1e-11, "threshold ols b1_x1")
    _assert_rel(float(reg_ols.loc["Intercept", "below"]), gold["thr.ols.b1_cons"], 1e-11, "threshold ols b1_cons")
    _assert_rel(float(reg_ols.loc["x1", "above"]), gold["thr.ols.b2_x1"], 1e-11, "threshold ols b2_x1")
    _assert_rel(float(reg_ols.loc["Intercept", "above"]), gold["thr.ols.b2_cons"], 1e-11, "threshold ols b2_cons")
    _assert_rel(float(fit_ols.std_errors["x1"] ** 2), gold["thr.ols.v1_x1"], 1e-10, "threshold ols v1_x1")
    _assert_rel(_region_variance(fit_ols, "x1"), gold["thr.ols.v2_x1"], 1e-10, "threshold ols v2_x1")

    fit_hc0 = sp.threshold("yt ~ x1 + z2", ts, "x2", regime=["x1"], trim=0.15, vce="hc0")
    reg_hc0 = fit_hc0.model_info["regimes"]
    assert float(fit_hc0.model_info["threshold"]) == gold["thr.rob.gamma"]
    _assert_rel(float(fit_hc0.diagnostics["Residual SS"]), gold["thr.rob.ssr"], 1e-12, "threshold hc0 ssr")
    _assert_rel(float(fit_hc0.params["z2"]), gold["thr.rob.b_z2"], 1e-11, "threshold hc0 b_z2")
    _assert_rel(float(reg_hc0.loc["x1", "below"]), gold["thr.rob.b1_x1"], 1e-11, "threshold hc0 b1_x1")
    _assert_rel(float(reg_hc0.loc["x1", "above"]), gold["thr.rob.b2_x1"], 1e-11, "threshold hc0 b2_x1")
    _assert_rel(float(fit_hc0.std_errors["z2"] ** 2), gold["thr.rob.v_z2"], 1e-10, "threshold hc0 v_z2")

    fit_kink = sp.threshold("yk ~ x1", ts, "x2", kink=True)
    for ours, key in (("x2:below", "below"), ("x2:above", "above"), ("x1", "x1"), ("Intercept", "cons")):
        _assert_rel(float(fit_kink.params[ours]), gold[f"kink.b_{key}"], 1e-7, f"kink b_{key}")
        _assert_rel(float(fit_kink.std_errors[ours]), gold[f"kink.se_{key}"], 1e-7, f"kink se_{key}")
    _assert_rel(float(fit_kink.params["threshold"]), gold["kink.gamma"], 1e-7, "kink gamma")
    _assert_rel(float(fit_kink.std_errors["threshold"]), gold["kink.se_gamma"], 1e-7, "kink se_gamma")
    _assert_rel(float(fit_kink.diagnostics["Residual SS"]), gold["kink.rss"], 1e-12, "kink rss")
