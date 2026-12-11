"""StatsPAI 样本选择与受限因变量家族准入测试（阶段 B / limited_dep）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 5 个 R/Stata 金标准：
- tobit (41_tobit_R.json, vs R censReg::censReg, rel_tol=1e-6)
- heckman (43_heckman_R.json, vs R sampleSelection::heckit, rel_tol=1e-6)
- mlogit (44_mlogit_R.json, vs R nnet::multinom, rel_tol=1e-6)
- ologit (45_ologit_R.json, vs R MASS::polr, rel_tol=1e-6)
- ivprobit (ivprobit_ivtobit_stata.json, vs Stata 18 ivprobit 6 组设定, rel_tol=1e-6)
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

HARNESS_ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_limited_dep"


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

    assert sp.__version__ == "1.50.1"


def test_admission_tobit_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "41_tobit.csv")
    gold = _load_r_rows("41_tobit_R.json")

    res = sp.tobit(data=df, y="y", x=["x"], ll=0)
    dct = {
        str(v): (float(c), float(s))
        for v, c, s in zip(
            res.detail["variable"], res.detail["coefficient"], res.detail["se"], strict=True
        )
    }

    for py_key, r_key in (("Intercept", "beta_intercept"), ("x", "beta_x"), ("sigma", "sigma")):
        est, se = dct[py_key]
        g = gold[r_key]
        _assert_rel(est, float(g["estimate"]), 1e-6, f"tobit {r_key} est")
        _assert_rel(se, float(g["se"]), 1e-6, f"tobit {r_key} se")
        assert int(res.n_obs) == int(g["n"])


def test_admission_heckman_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "43_heckman.csv")
    gold = _load_r_rows("43_heckman_R.json")

    res = sp.heckman(data=df, y="y", x=["x"], select="sel", z=["z"])
    dct = {
        str(v): (float(c), float(s))
        for v, c, s in zip(
            res.detail["variable"], res.detail["coefficient"], res.detail["se"], strict=True
        )
    }

    for py_key, r_key in (
        ("Intercept", "beta_intercept"),
        ("x", "beta_x"),
        ("mills:lambda", "lambda_imr"),
    ):
        est, se = dct[py_key]
        g = gold[r_key]
        _assert_rel(est, float(g["estimate"]), 1e-6, f"heckman {r_key} est")
        _assert_rel(se, float(g["se"]), 1e-6, f"heckman {r_key} se")
        assert int(res.n_obs) == int(g["n"])


def test_admission_mlogit_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "44_mlogit.csv")
    gold = _load_r_rows("44_mlogit_R.json")

    res = sp.mlogit(formula="y ~ x1 + x2", data=df, base=0)
    for cls in (1, 2):
        for py_nm, r_label in (("_cons", "intercept"), ("x1", "x1"), ("x2", "x2")):
            py_key = f"[{cls}]{py_nm}"
            r_key = f"class{cls}_{r_label}"
            g = gold[r_key]
            _assert_rel(float(res.params[py_key]), float(g["estimate"]), 1e-6, f"mlogit {r_key} est")
            _assert_rel(float(res.std_errors[py_key]), float(g["se"]), 1e-6, f"mlogit {r_key} se")
            assert int(res.data_info["nobs"]) == int(g["n"])


def test_admission_ologit_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "45_ologit.csv")
    gold = _load_r_rows("45_ologit_R.json")

    res = sp.ologit(formula="y ~ x", data=df)
    for py_nm, r_label in (("x", "x"), ("/cut1", "cut1"), ("/cut2", "cut2")):
        r_key = f"beta_{r_label}"
        g = gold[r_key]
        _assert_rel(float(res.params[py_nm]), float(g["estimate"]), 1e-6, f"ologit {r_key} est")
        _assert_rel(float(res.std_errors[py_nm]), float(g["se"]), 1e-6, f"ologit {r_key} se")
        assert int(res.data_info["nobs"]) == int(g["n"])


_IVPROBIT_ONE = {"endog": "w1", "instruments": ["z1", "z2"]}
_IVPROBIT_TWO = {"endog": ["w1", "w2"], "instruments": ["z1", "z2", "z3"]}
_IVPROBIT_BLOCKS: dict[str, dict] = {
    "ivprobit_mle": {"y": "d", **_IVPROBIT_ONE},
    "ivprobit_mle_robust": {"y": "d", "vce": "robust", **_IVPROBIT_ONE},
    "ivprobit_mle_cluster": {"y": "d", "cluster": "clust", **_IVPROBIT_ONE},
    "ivprobit_twostep": {"y": "d", "method": "twostep", **_IVPROBIT_ONE},
    "ivprobit_mle_2endog": {"y": "d", **_IVPROBIT_TWO},
    "ivprobit_twostep_2endog": {"y": "d", "method": "twostep", **_IVPROBIT_TWO},
}


@pytest.mark.parametrize("block", sorted(_IVPROBIT_BLOCKS))
def test_admission_ivprobit_matches_stata_golden(block: str) -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "ivprobit_ivtobit_data.csv")
    stata = json.loads((FIXTURES / "ivprobit_ivtobit_stata.json").read_text(encoding="utf-8"))
    ref = stata[block]

    res = sp.ivprobit(df, x=["x1", "x2"], **_IVPROBIT_BLOCKS[block])
    expected_names = [n[:-5] + "Intercept" if n.endswith("_cons") else n for n in ref["names"]]
    if "twostep" in block:
        assert [n.split(":")[-1] for n in res.params.index] == expected_names
    else:
        assert list(res.params.index) == expected_names

    np.testing.assert_allclose(res.params.values, ref["b"], rtol=1e-6, atol=1e-9)
    np.testing.assert_allclose(res.std_errors.values, ref["se"], rtol=1e-6, atol=1e-9)

    info = res.model_info
    _assert_rel(float(info["exogeneity_chi2"]), float(ref["chi2_exog"]), 1e-6, f"{block} chi2_exog")
    _assert_rel(float(info["wald_chi2"]), float(ref["chi2"]), 1e-6, f"{block} wald_chi2")
    if "mle" in block:
        assert abs(float(info["log_likelihood"]) - float(ref["ll"])) <= 1e-8
        assert bool(info["converged"])


def test_limited_dep_overrides_fragment_schema_and_registry() -> None:
    import statspai as sp

    doc = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    registry = set(sp.list_functions())
    methods = doc["methods"]
    assert [m["fn"] for m in methods] == ["heckman", "tobit", "ologit", "mlogit", "ivprobit"]
    for m in methods:
        assert m["family"] == "limited_dep"
        assert m["fn"] in registry
        assert m["admitted"] is True
        assert (HARNESS_ROOT / m["admissionTest"]).is_file()
        assert m["label"] and m["assumptions"] and m["requiredDiagnostics"] and m["citation"]
