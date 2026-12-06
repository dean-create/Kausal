"""StatsPAI 双重机器学习（dml）家族准入测试。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 2 个 DML 方法金标准：
- dml:
  - PLR (08_dml_Stata.json / 08_dml_R.json, rel_tol=1e-10)
  - IRM / PLIV / IIVM (71_dml_family_R.json, live R DoubleML 1.0.2; PLIV rel_tol=1e-6, IRM/IIVM rel_tol=1e-4)
- dml_panel:
  - within transform vs R fixest::demean 0.14.0 (ml_causal_panel_R.json, atol=1e-10)
  - balanced_unit / balanced_twoway / unbal_twoway vs DoubleML 0.11.3 (ml_causal_doubleml.json, rel_tol=1e-10)
  - unbal_twoway vs R ddml::ddml_plm 0.3.1 + CR1 SE factor (ml_causal_panel_R.json, rel_tol=1e-10)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.linear_model import LinearRegression, LogisticRegression

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_dml"


def _load_rows(filename: str) -> dict[str, dict]:
    doc = json.loads((FIXTURES / filename).read_text(encoding="utf-8"))
    return {row["statistic"]: row for row in doc["rows"]}


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, (
        f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"
    )


def _unpenalized_logit() -> LogisticRegression:
    return LogisticRegression(C=np.inf, max_iter=5000, tol=1e-10)


def test_statspai_pinned_version() -> None:
    import statspai as sp

    assert sp.__version__ == "1.47.0"


def test_admission_dml_plr_matches_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "08_dml.csv")
    gold_stata = _load_rows("08_dml_Stata.json")["theta_DML_PLR"]
    gold_r = _load_rows("08_dml_R.json")["theta_DML_PLR"]

    fit = sp.dml(
        data=df,
        y="lwage",
        d="educ",
        X=["exper", "expersq", "black", "south", "smsa"],
        model="plr",
        model_y=LinearRegression(),
        model_d=LinearRegression(),
        n_folds=5,
        fold_indices=df["fold_id"].to_numpy(),
    )
    assert int(fit.n_obs) == int(gold_stata["n"]) == 3010
    for tag, g in (("Stata", gold_stata), ("R", gold_r)):
        _assert_rel(float(fit.estimate), float(g["estimate"]), 1e-10, f"dml_plr {tag} estimate")
        _assert_rel(float(fit.se), float(g["se"]), 1e-10, f"dml_plr {tag} se")
        _assert_rel(float(fit.ci[0]), float(g["ci_lo"]), 1e-10, f"dml_plr {tag} ci_lo")
        _assert_rel(float(fit.ci[1]), float(g["ci_hi"]), 1e-10, f"dml_plr {tag} ci_hi")


def test_admission_dml_irm_pliv_iivm_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "71_dml_family.csv")
    gold = _load_rows("71_dml_family_R.json")
    covs = ["x1", "x2", "x3", "x4", "x5"]
    folds = df["fold_id"].to_numpy()

    irm = sp.dml(
        data=df,
        y="y_irm",
        d="d_bin",
        X=covs,
        model="irm",
        model_y=LinearRegression(),
        model_d=_unpenalized_logit(),
        n_folds=5,
        fold_indices=folds,
        trimming_threshold=1e-12,
        normalize_ipw=False,
    )
    pliv = sp.dml(
        data=df,
        y="y_pliv",
        d="d_cont",
        X=covs,
        model="pliv",
        instrument="z_c",
        model_y=LinearRegression(),
        model_d=LinearRegression(),
        ml_r=LinearRegression(),
        n_folds=5,
        fold_indices=folds,
    )
    iivm = sp.dml(
        data=df,
        y="y_iivm",
        d="d_iv",
        X=covs,
        model="iivm",
        instrument="z_b",
        model_y=LinearRegression(),
        model_d=_unpenalized_logit(),
        ml_r=_unpenalized_logit(),
        n_folds=5,
        fold_indices=folds,
        trimming_threshold=1e-12,
        normalize_ipw=False,
    )

    specs = [
        ("theta_DML_IRM", irm, 1e-4),
        ("theta_DML_PLIV", pliv, 1e-6),
        ("theta_DML_IIVM", iivm, 1e-4),
    ]
    for key, fit, tol in specs:
        g = gold[key]
        assert int(fit.n_obs) == int(g["n"]) == 2000
        _assert_rel(float(fit.estimate), float(g["estimate"]), tol, f"{key} estimate")
        _assert_rel(float(fit.se), float(g["se"]), tol, f"{key} se")
        _assert_rel(float(fit.ci[0]), float(g["ci_lo"]), tol, f"{key} ci_lo")
        _assert_rel(float(fit.ci[1]), float(g["ci_hi"]), tol, f"{key} ci_hi")


def test_admission_dml_panel_within_transform_matches_fixest() -> None:
    import statspai as sp

    _ = sp.dml_panel  # ensure lazy module is materialized
    wt = sys.modules["statspai.dml.panel_dml"]._within_transform

    rref = json.loads((FIXTURES / "ml_causal_panel_R.json").read_text(encoding="utf-8"))
    bal = pd.read_csv(FIXTURES / "ml_causal_panel.csv")
    unb = pd.read_csv(FIXTURES / "ml_causal_panel_unbal.csv")

    cases = [
        ("balanced_unit", bal, False),
        ("balanced_twoway", bal, True),
        ("unbal_unit", unb, False),
        ("unbal_twoway", unb, True),
    ]
    for key, df, twoway in cases:
        for col in ("y", "d", "x1", "x2", "x3"):
            got = wt(
                df[col].to_numpy(),
                df["unit"].to_numpy(),
                df["time"].to_numpy() if twoway else None,
            )
            np.testing.assert_allclose(got, rref["demeaned"][key][col], rtol=0, atol=1e-10)


def test_admission_dml_panel_matches_doubleml_and_ddml() -> None:
    import statspai as sp

    bal = pd.read_csv(FIXTURES / "ml_causal_panel.csv")
    unb = pd.read_csv(FIXTURES / "ml_causal_panel_unbal.csv")
    dref = json.loads((FIXTURES / "ml_causal_doubleml.json").read_text(encoding="utf-8"))
    rref = json.loads((FIXTURES / "ml_causal_panel_R.json").read_text(encoding="utf-8"))

    for key, df, twoway in (
        ("balanced_unit", bal, False),
        ("balanced_twoway", bal, True),
        ("unbal_twoway", unb, True),
    ):
        res = sp.dml_panel(
            df,
            y="y",
            treat="d",
            covariates=["x1", "x2", "x3"],
            unit="unit",
            time="time",
            include_time_fe=twoway,
            ml_g="linear",
            ml_m="linear",
            fold_indices="fold",
        )
        _assert_rel(float(res.estimate), float(dref[key]["coef"]), 1e-10, f"dml_panel {key} coef")
        _assert_rel(float(res.se), float(dref[key]["se"]), 1e-10, f"dml_panel {key} se")

    res_unb = sp.dml_panel(
        unb,
        y="y",
        treat="d",
        covariates=["x1", "x2", "x3"],
        unit="unit",
        time="time",
        include_time_fe=True,
        ml_g="linear",
        ml_m="linear",
        fold_indices="fold",
    )
    ddml_ref = rref["ddml_panel"]
    _assert_rel(float(res_unb.estimate), float(ddml_ref["coef"]), 1e-10, "dml_panel ddml coef")
    g_clusters = int(ddml_ref["n_clusters"])
    n_obs = int(res_unb.n_obs)
    cr1 = float(np.sqrt(g_clusters / (g_clusters - 1) * (n_obs - 1) / (n_obs - 2)))
    _assert_rel(float(ddml_ref["se"]) / float(res_unb.se), cr1, 1e-10, "dml_panel ddml CR1 se ratio")


def test_dml_overrides_fragment_valid() -> None:
    import statspai as sp

    reg = set(sp.list_functions())
    frag = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    methods = frag["methods"]
    assert [m["fn"] for m in methods] == ["dml", "dml_panel"]
    for m in methods:
        assert m["family"] == "dml"
        assert m["fn"] in reg
        for comp in m.get("companions", []):
            assert comp in reg
        assert m["admitted"] is True
        assert m["admissionTest"] == "engine/tests/test_statspai_admission_dml.py"
        assert m["verifier"] is None
        assert m["label"] and m["assumptions"] and m["requiredDiagnostics"] and m["citation"]
