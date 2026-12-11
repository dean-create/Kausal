"""StatsPAI 稳健性与安慰剂家族准入测试（阶段 B）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 R / Stata 金标准：
- ri_test (inference_sens_R.json / inference_sens_stata.json; ri2::conduct_ri & ritest)
- oster_bounds / oster_delta (inference_sens_stata.json / inference_sens_R.json; psacalc & robomit)
- wild_cluster_bootstrap (inference_sens_R.json / inference_sens_stata.json; fwildclusterboot & boottest)
"""

from __future__ import annotations

import json
from pathlib import Path

import pandas as pd
import pytest

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_robustness"
FLOAT_EPS = 2.0**-23
ROUND6_ATOL = 5e-7 + 1e-12


def _load_json(filename: str) -> dict:
    return json.loads((FIXTURES / filename).read_text(encoding="utf-8"))


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"


def test_statspai_pinned_version_and_overrides_fragment() -> None:
    import statspai as sp

    assert sp.__version__ == "1.50.1"
    reg = set(sp.list_functions())
    frag = _load_json("overrides.json")
    methods = frag["methods"]
    assert {m["fn"] for m in methods} == {"ri_test", "oster_bounds", "wild_cluster_bootstrap"}
    for m in methods:
        assert m["family"] == "robustness"
        assert m["admitted"] is True
        assert m["fn"] in reg
        for comp in m.get("companions", []):
            assert comp in reg


@pytest.mark.parametrize(
    "r_key,stata_key,stat",
    [
        ("simple_diff", "ri_simple_diff", "diff_means"),
        ("simple_t", "ri_simple_t", "t"),
        ("simple_ks", "ri_simple_ks", "ks"),
    ],
)
def test_admission_ri_test_simple_matches_r_and_stata_golden(r_key: str, stata_key: str, stat: str) -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "inference_sens_ri_simple.csv")
    ref_r = _load_json("inference_sens_R.json")["ri"][r_key]
    ref_s = _load_json("inference_sens_stata.json")[stata_key]

    out = sp.ri_test(df, "y", "d", stat=stat, n_perms=10000)
    assert out["exact"] is True
    assert int(out["n_perms"]) == int(ref_r["n_assign"]) == int(ref_s["reps"]) == 924
    _assert_rel(float(out["observed"]), float(ref_r["observed"]), 1e-12, f"ri_test {r_key} vs R observed")
    _assert_rel(float(out["observed"]), float(ref_s["observed"]), FLOAT_EPS, f"ri_test {stata_key} vs Stata observed")
    assert float(out["p_value"]) * 924 == pytest.approx(float(ref_r["p_two"]) * 924, abs=1e-9)
    assert float(out["p_one_sided"]) * 924 == pytest.approx(float(ref_r["p_upper"]) * 924, abs=1e-9)
    assert float(out["p_value"]) * 924 == pytest.approx(float(ref_s["p_two"]) * 924, abs=1e-9)


def test_admission_ri_test_cluster_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "inference_sens_ri_cluster.csv")
    ref_r = _load_json("inference_sens_R.json")["ri"]["cluster_diff"]

    out = sp.ri_test(df, "y", "d", n_perms=10000, cluster="cl")
    assert out["exact"] is True
    assert int(out["n_perms"]) == int(ref_r["n_assign"]) == 70
    _assert_rel(float(out["observed"]), float(ref_r["observed"]), 1e-12, "ri_test cluster observed")
    assert float(out["p_value"]) * 70 == pytest.approx(float(ref_r["p_two"]) * 70, abs=1e-9)
    assert float(out["p_one_sided"]) * 70 == pytest.approx(float(ref_r["p_upper"]) * 70, abs=1e-9)


def test_admission_oster_bounds_matches_psacalc_and_robomit_golden() -> None:
    import statspai as sp

    reg = pd.read_csv(FIXTURES / "inference_sens_reg.csv")
    ref_s = _load_json("inference_sens_stata.json")["psacalc"]
    ref_r = _load_json("inference_sens_R.json")["oster"]

    out = sp.oster_bounds(reg, y="y", treat="t", controls=["x1", "x2"])
    assert out["method"] == "exact"
    _assert_rel(float(out["r2_long"]), float(ref_s["r_tilde"]), 1e-12, "oster r2_long")
    _assert_rel(float(out["r_max"]), float(ref_s["rmax13"]), 1e-12, "oster r_max")
    _assert_rel(float(out["delta_for_zero"]), float(ref_s["delta_rm13"]), 1e-12, "oster delta_for_zero")
    _assert_rel(float(out["beta_adjusted"]), float(ref_s["beta_rm13_d1"]), 1e-12, "oster beta_adjusted")
    assert abs(float(out["delta_for_zero"]) - float(ref_r["delta_rm13"])) <= ROUND6_ATOL
    assert abs(float(out["beta_adjusted"]) - float(ref_r["beta_rm13_d1"])) <= ROUND6_ATOL

    for delta, key in ((0.5, "beta_rm13_d05"), (2.0, "beta_rm13_d2")):
        o_d = sp.oster_bounds(reg, y="y", treat="t", controls=["x1", "x2"], delta=delta)
        _assert_rel(float(o_d["beta_adjusted"]), float(ref_s[key]), 1e-12, f"oster beta delta={delta}")

    o_rm1 = sp.oster_bounds(reg, y="y", treat="t", controls=["x1", "x2"], r_max=1.0)
    _assert_rel(float(o_rm1["delta_for_zero"]), float(ref_s["delta_rm1"]), 1e-12, "oster delta r_max=1")
    _assert_rel(float(o_rm1["beta_adjusted"]), float(ref_s["beta_rm1_d1"]), 1e-12, "oster beta r_max=1")


def test_admission_oster_delta_matches_psacalc_golden() -> None:
    import statspai as sp

    reg = pd.read_csv(FIXTURES / "inference_sens_reg.csv")
    ref_s = _load_json("inference_sens_stata.json")["psacalc"]

    out = sp.oster_delta(reg, "y", ["t"], ["x1", "x2"], n_boot=20)
    _assert_rel(float(out.model_info["r_max"]), float(ref_s["rmax13"]), 1e-12, "oster_delta r_max")
    _assert_rel(float(out.model_info["delta_star"]), float(ref_s["delta_rm13"]), 1e-12, "oster_delta delta_star")
    _assert_rel(
        float(out.model_info["beta_star_delta1"]),
        float(ref_s["beta_rm13_d1"]),
        1e-12,
        "oster_delta beta_star_delta1",
    )

    mc = sp.oster_delta(reg, "y", ["t", "x2"], ["x1"], n_boot=20)
    _assert_rel(float(mc.model_info["delta_star"]), float(ref_s["delta_rm13_mc_x2"]), 1e-12, "oster_delta mcontrol delta")
    _assert_rel(
        float(mc.model_info["beta_star_delta1"]),
        float(ref_s["beta_rm13_d1_mc_x2"]),
        1e-12,
        "oster_delta mcontrol beta",
    )


@pytest.mark.parametrize(
    "r_key,stata_key,var,h0",
    [
        ("d_h0", "boottest_d_h0", "d", 0.0),
        ("x1_h0", "boottest_x1_h0", "x1", 0.0),
        ("d_h02", "boottest_d_h02", "d", 0.2),
    ],
)
def test_admission_wild_cluster_bootstrap_matches_r_and_stata_golden(
    r_key: str, stata_key: str, var: str, h0: float
) -> None:
    import statspai as sp

    reg = pd.read_csv(FIXTURES / "inference_sens_reg.csv")
    ref_r = _load_json("inference_sens_R.json")["wild"][r_key]
    ref_s = _load_json("inference_sens_stata.json")[stata_key]

    out = sp.wild_cluster_bootstrap(
        reg,
        "y",
        ["d", "x1", "x2"],
        "s12",
        test_var=var,
        h0=h0,
        n_boot=9999,
        seed=1,
    )
    assert out["enumerated"] is True
    assert int(out["n_boot"]) == int(ref_r["B"]) == int(ref_s["reps"]) == 4096
    _assert_rel(float(out["t_stat"]), float(ref_r["t"]), 1e-10, f"wcb {r_key} t vs R")
    _assert_rel(float(out["t_stat"]), float(ref_s["t"]), 1e-10, f"wcb {stata_key} t vs Stata")
    assert float(out["p_boot"]) * 4096 == pytest.approx(float(ref_r["p"]) * 4096, abs=1e-9)
    assert float(out["p_boot"]) * 4096 == pytest.approx(float(ref_s["p"]) * 4096, abs=1e-9)
