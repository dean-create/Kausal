"""StatsPAI 匹配增强家族准入测试（阶段 B：matching）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 2 个匹配增强 R/Stata 金标准：
- ebalance (matching_R.json, ebal::ebalance 0.2.1 on MatchIt::lalonde)
- psmatch2 (psmatch2_stata.json, Stata 18 MP + psmatch2 4.0.12: NN / radius / kernel)
"""

from __future__ import annotations

import json
import warnings
from pathlib import Path

import numpy as np
import pandas as pd

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_matching"
LALONDE_COV = ["age", "educ", "married", "nodegree", "re74", "re75", "black", "hispan"]


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, (
        f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"
    )


def test_statspai_pinned_version() -> None:
    import statspai as sp

    assert sp.__version__ == "1.50.1"


def test_admission_ebalance_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "matching_lalonde.csv")
    gold = json.loads((FIXTURES / "matching_R.json").read_text(encoding="utf-8"))["ebal_att"]

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        res = sp.ebalance(df, y="re78", treat="treat", covariates=LALONDE_COV)

    _assert_rel(float(res.estimate), float(gold["att"]), 1e-5, "ebalance ATT")

    # 精确一阶矩平衡验证（上游容差 <= 1e-10）
    x_mat = df[LALONDE_COV].to_numpy(dtype=float)
    treat = df["treat"].to_numpy(dtype=float)
    weights = np.asarray(res.model_info["weights"], dtype=float)
    mean_t = x_mat[treat == 1].mean(axis=0)
    mean_c = (x_mat[treat == 0] * weights[:, None]).sum(axis=0) / weights.sum()
    max_rel_gap = float(np.max(np.abs(mean_t - mean_c) / np.maximum(np.abs(mean_t), 1e-12)))
    assert max_rel_gap <= 1e-10, f"ebalance moment balance gap={max_rel_gap:.3e} > 1e-10"


def test_admission_psmatch2_nn_matches_stata_golden() -> None:
    import statspai as sp

    ref = pd.read_csv(FIXTURES / "psmatch2_data.csv")
    sc = json.loads((FIXTURES / "psmatch2_stata.json").read_text(encoding="utf-8"))["neighbor"]

    df = ref[["row", "x1", "x2", "d", "y"]].copy()
    fit = sp.psmatch2(df, treat="d", outcome="y", covariates=["x1", "x2"], neighbor=1, se="psmatch2")
    md = fit.matched_data.reset_index(drop=True)

    _assert_rel(float(fit.att), float(sc["att"]), 1e-6, "psmatch2 NN ATT")
    _assert_rel(float(fit.se), float(sc["se_att"]), 1e-6, "psmatch2 NN SE")

    # 逐行核心输出与 Stata 18 psmatch2 一致
    assert float(np.max(np.abs(md["_pscore"].to_numpy() - ref["_pscore"].to_numpy()))) < 1e-6
    rw = ref["_weight"].to_numpy(dtype=float)
    mw = md["_weight"].to_numpy(dtype=float)
    assert np.array_equal(np.isnan(rw), np.isnan(mw))
    valid_w = ~np.isnan(rw)
    assert np.allclose(rw[valid_w], mw[valid_w], atol=1e-9)
    assert np.array_equal(md["_nn"].to_numpy(dtype=float), ref["_nn"].to_numpy(dtype=float))
    ry = ref["_y"].to_numpy(dtype=float)
    my = md["_y"].to_numpy(dtype=float)
    valid_y = ~np.isnan(ry)
    assert np.allclose(ry[valid_y], my[valid_y], atol=1e-6)


def test_admission_psmatch2_radius_and_kernel_match_stata_golden() -> None:
    import statspai as sp

    scalars = json.loads((FIXTURES / "psmatch2_stata.json").read_text(encoding="utf-8"))

    ref_rad = pd.read_csv(FIXTURES / "psmatch2_radius_data.csv")
    fit_rad = sp.psmatch2(
        ref_rad[["x1", "x2", "d", "y"]].copy(),
        treat="d",
        outcome="y",
        covariates=["x1", "x2"],
        method="radius",
        caliper=0.1,
    )
    _assert_rel(float(fit_rad.att), float(scalars["radius_cal0.1"]["att"]), 1e-6, "psmatch2 radius ATT")
    _assert_rel(float(fit_rad.se), float(scalars["radius_cal0.1"]["se_att"]), 1e-6, "psmatch2 radius SE")

    ref_ker = pd.read_csv(FIXTURES / "psmatch2_kernel_data.csv")
    fit_ker = sp.psmatch2(
        ref_ker[["x1", "x2", "d", "y"]].copy(),
        treat="d",
        outcome="y",
        covariates=["x1", "x2"],
        method="kernel",
        kernel="epan",
        bwidth=0.5,
    )
    _assert_rel(float(fit_ker.att), float(scalars["kernel_epan_bw0.5"]["att"]), 1e-6, "psmatch2 kernel ATT")
    _assert_rel(float(fit_ker.se), float(scalars["kernel_epan_bw0.5"]["se_att"]), 1e-6, "psmatch2 kernel SE")


def test_matching_overrides_fragment_schema() -> None:
    import statspai as sp

    doc = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    reg = set(sp.list_functions())
    methods = doc["methods"]
    assert [m["fn"] for m in methods] == ["ebalance", "psmatch2"]
    for m in methods:
        assert m["fn"] in reg
        assert m["family"] == "matching"
        assert m["admitted"] is True
        assert m["verifier"] is None
        assert m["admissionTest"] == "engine/tests/test_statspai_admission_matching.py"
