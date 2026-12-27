"""Regression tests for Wave 6 core Python econometrics upgrades.

Covers:
- pyreadstat==1.3.9: GHSA-v7vq-j262-hqwj malformed header OOM protection,
  #360 non-multiple chunk limit, #365 chunksize<=0 ValueError.
- rdrobust==2.1.4: #33 zero-weight exclusion before bandwidth selection,
  CR1 effective-sample fit_rdd & save_result compatibility, #31 single-bin rdplot.
- statspai==1.65.1: row-order/index invariance (L2), clustered ddd t(G-1),
  fepois log link/normal CI, HonestDiD sp.sensitivity_rr, Chinese/non-Latin formula columns,
  two-step Heckman, gee(time=), and factor(lower=).
"""

from __future__ import annotations

import importlib.metadata as importlib_metadata
import math
import struct
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from scipy import stats

from killstata_econometrics_engine.result_schema import validate_result_record
from killstata_econometrics_engine.save_result import save_result
from killstata_econometrics_engine.sdk_econometrics import fit_rdd


def test_pinned_upgrade_package_versions() -> None:
    import statspai as sp

    assert importlib_metadata.version("pyreadstat") == "1.3.9"
    assert importlib_metadata.version("rdrobust") == "2.1.4"
    assert importlib_metadata.version("statspai") == "1.65.1"
    assert sp.__version__ == "1.65.1"


def test_pyreadstat_139_chunk_limit_chunksize_validation_and_malformed_header_guard(tmp_path: Path) -> None:
    import pyreadstat

    df = pd.DataFrame({"id": np.arange(25, dtype=np.int64), "val": np.linspace(0.0, 1.0, 25)})
    dta_path = tmp_path / "sample.dta"
    sav_path = tmp_path / "sample.sav"
    pyreadstat.write_dta(df, str(dta_path), version=15)
    pyreadstat.write_sav(df, str(sav_path))

    # #360: limit not divisible by chunksize stops strictly at limit
    chunks = list(pyreadstat.read_file_in_chunks(pyreadstat.read_dta, str(dta_path), chunksize=10, limit=13))
    assert [len(chunk) for chunk, _ in chunks] == [10, 3]
    combined = pd.concat([chunk for chunk, _ in chunks], ignore_index=True)
    assert list(combined["id"]) == list(range(13))

    # #365: chunksize <= 0 must raise ValueError
    for bad_chunksize in (0, -5):
        with pytest.raises(ValueError, match="chunksize"):
            list(pyreadstat.read_file_in_chunks(pyreadstat.read_dta, str(dta_path), chunksize=bad_chunksize))

    # GHSA-v7vq-j262-hqwj: forged Stata 118 header declaring 500M rows fails safely without OOM
    raw_dta = bytearray(dta_path.read_bytes())
    n_start = raw_dta.find(b"<N>")
    n_end = raw_dta.find(b"</N>", n_start)
    assert n_start != -1 and n_end != -1
    field_len = n_end - (n_start + 3)
    assert field_len in (4, 8)
    raw_dta[n_start + 3 : n_end] = struct.pack("<Q" if field_len == 8 else "<I", 500_000_000)
    forged_dta = tmp_path / "forged_huge_n.dta"
    forged_dta.write_bytes(bytes(raw_dta))
    with pytest.raises(pyreadstat.ReadstatError):
        pyreadstat.read_dta(str(forged_dta))

    # GHSA-v7vq-j262-hqwj: forged SPSS $FL2 header claiming 500M rows must not OOM
    raw_sav = bytearray(sav_path.read_bytes())
    assert raw_sav[:4] == b"$FL2"
    raw_sav[68:72] = struct.pack("<i", 500_000_000)
    forged_sav = tmp_path / "forged_huge_n.sav"
    forged_sav.write_bytes(bytes(raw_sav))
    sav_df, _ = pyreadstat.read_sav(str(forged_sav))
    assert len(sav_df) == 25


def test_rdrobust_214_cr1_fit_rdd_zero_weight_and_single_bin_rdplot(tmp_path: Path) -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import rdrobust

    rng = np.random.default_rng(20261224)
    n = 600
    x = rng.uniform(-1.0, 1.0, size=n)
    cl = rng.integers(0, 30, size=n)
    cov = rng.normal(0.0, 1.0, size=n)
    y = 1.0 + 0.6 * x + 2.0 * (x >= 0.0) + 0.3 * cov + rng.normal(0.0, 0.4, size=n)

    # CR1 via fit_rdd + cross_check + save_result round-trip
    df_rd = pd.DataFrame({"y": y, "x": x, "cl": cl, "cov": cov})
    res_cr1 = fit_rdd(df_rd, "y", "x", cutoff=0.0, cluster="cl", cross_check=True)
    assert res_cr1.library == "rdrobust"
    assert res_cr1.library_version == "2.1.4"
    assert res_cr1.vcov_type == "CR1"
    assert res_cr1.cross_check_report["verified"] is True
    assert res_cr1.cross_check_report["max_abs_diff"] < 1e-6

    out_cr1 = tmp_path / "rdd_cr1.json"
    res_cr1.save(out_cr1)
    assert out_cr1.is_file()

    # Direct rdrobust object extraction via save_result
    raw_rd = rdrobust.rdrobust(y, x, cluster=cl, vce="cr1")
    rec_raw = save_result(raw_rd, tmp_path / "rdd_raw_cr1.json", data=df_rd, label="rdd_raw_cr1")
    validate_result_record(rec_raw)
    assert rec_raw["library"] == "rdrobust"
    assert rec_raw["library_version"] == "2.1.4"
    assert rec_raw["coefficients"]["names"] == ["Conventional", "Bias-Corrected", "Robust"]
    assert all(math.isfinite(float(v)) and float(v) > 0.0 for v in rec_raw["coefficients"]["std_error"])

    # #33: zero-weight observations excluded before bandwidth selection match physically dropped rows
    weights = np.ones(n, dtype=float)
    weights[:100] = 0.0
    r_zero = rdrobust.rdrobust(y, x, weights=weights)
    r_drop = rdrobust.rdrobust(y[100:], x[100:], weights=np.ones(n - 100, dtype=float))
    assert math.isclose(float(r_zero.bws.loc["h"].iloc[0]), float(r_drop.bws.loc["h"].iloc[0]), abs_tol=1e-12)
    assert math.isclose(float(r_zero.coef.loc["Conventional"].iloc[0]), float(r_drop.coef.loc["Conventional"].iloc[0]), abs_tol=1e-12)
    assert math.isclose(float(r_zero.se.loc["Conventional"].iloc[0]), float(r_drop.se.loc["Conventional"].iloc[0]), abs_tol=1e-12)

    # #31: single-bin rdplot with covariates runs cleanly
    plot_out = rdrobust.rdplot(y, x, covs=cov, nbins=1, hide=True)
    plt.close("all")
    assert plot_out is not None


def test_statspai_162_invariance_clustered_ddd_fepois_and_sensitivity_rr() -> None:
    import statspai as sp

    # 1. Row-order & custom index invariance (L2 strengthening)
    df_mp = sp.datasets.mpdta().copy()
    df_shuf = df_mp.sample(frac=1.0, random_state=2026).set_index(np.arange(10_000, 10_000 + len(df_mp)))
    r_orig = sp.aggte(
        sp.callaway_santanna(df_mp, y="lemp", g="first_treat", t="year", i="countyreal", bstrap=False),
        type="simple",
        bstrap=False,
    )
    r_shuf = sp.aggte(
        sp.callaway_santanna(df_shuf, y="lemp", g="first_treat", t="year", i="countyreal", bstrap=False),
        type="simple",
        bstrap=False,
    )
    assert math.isclose(float(r_orig.estimate), float(r_shuf.estimate), abs_tol=1e-12)
    assert math.isclose(float(r_orig.se), float(r_shuf.se), abs_tol=1e-12)

    # 2. Clustered ddd uses exact t(G - 1) p-values
    rng = np.random.default_rng(1620)
    rows = []
    n_clusters = 20
    for unit in range(1, n_clusters + 1):
        treat = 1 if unit <= 10 else 0
        subgrp = 1 if unit % 2 == 0 else 0
        for period in (0, 1):
            y_val = 1.0 + 0.5 * treat + 0.3 * period + 0.4 * subgrp + 1.2 * (treat * period * subgrp) + float(rng.normal(0.0, 0.5))
            rows.append({"id": unit, "t": period, "g": treat, "s": subgrp, "y": y_val})
    df_ddd = pd.DataFrame(rows)
    res_ddd = sp.ddd(df_ddd, y="y", treat="g", time="t", subgroup="s", cluster="id")
    t_stat = float(res_ddd.estimate) / float(res_ddd.se)
    expected_p_t = float(2.0 * stats.t.sf(abs(t_stat), df=n_clusters - 1))
    assert math.isclose(float(res_ddd.pvalue), expected_p_t, abs_tol=1e-12)

    # 3. fepois records log link and finite confidence interval
    df_pois = pd.DataFrame({"id": np.repeat(np.arange(30), 4), "x": rng.normal(size=120)})
    df_pois["y"] = rng.poisson(np.exp(0.5 + 0.4 * df_pois["x"]))
    res_fp = sp.fepois("y ~ x | id", data=df_pois)
    assert res_fp.model_info.get("link") == "log"
    ci_fp = res_fp.conf_int()
    assert math.isfinite(float(ci_fp.iloc[0, 0])) and math.isfinite(float(ci_fp.iloc[0, 1]))
    assert float(ci_fp.iloc[0, 0]) < float(ci_fp.iloc[0, 1])

    # 4. HonestDiD sp.sensitivity_rr: CausalResult + raw array, determinism, monotonicity, and error rejection
    ag_dyn = sp.aggte(
        sp.callaway_santanna(df_mp, y="lemp", g="first_treat", t="year", i="countyreal", bstrap=False),
        type="dynamic",
        bstrap=False,
    )
    rr_dyn = sp.sensitivity_rr(ag_dyn, Mbar=[0.0, 0.5, 1.0, 2.0], honestdid_method="Conditional")
    assert math.isfinite(float(rr_dyn.att))
    assert len(rr_dyn.ci_lower) == 4 and len(rr_dyn.ci_upper) == 4
    assert rr_dyn.table is not None and list(rr_dyn.table.columns) == ["M", "ci_lower", "ci_upper", "rejects_zero"]

    betahat = np.array([0.01, -0.02, 0.50, 0.40, 0.30], dtype=float)
    sigma = np.diag([0.05**2, 0.05**2, 0.10**2, 0.10**2, 0.10**2])
    mbar_grid = [0.0, 0.5, 1.0, 2.0]
    rr1 = sp.sensitivity_rr(betahat, Mbar=mbar_grid, sigma=sigma, num_pre_periods=2, honestdid_method="Conditional")
    rr2 = sp.sensitivity_rr(betahat, Mbar=mbar_grid, sigma=sigma, num_pre_periods=2, honestdid_method="Conditional")
    np.testing.assert_allclose(rr1.ci_lower, rr2.ci_lower, rtol=0.0, atol=1e-12)
    np.testing.assert_allclose(rr1.ci_upper, rr2.ci_upper, rtol=0.0, atol=1e-12)
    assert rr1.breakdown_mbar == rr2.breakdown_mbar
    # Wider Mbar yields wider (weakly monotonic) confidence sets
    assert np.all(np.diff(rr1.ci_lower) <= 1e-12)
    assert np.all(np.diff(rr1.ci_upper) >= -1e-12)
    # Breakdown Mbar equals first grid point whose confidence interval covers zero
    covers_zero = (rr1.ci_lower <= 0.0) & (rr1.ci_upper >= 0.0)
    assert bool(np.any(covers_zero))
    assert math.isclose(float(rr1.breakdown_mbar), float(mbar_grid[int(np.argmax(covers_zero))]), abs_tol=1e-12)

    # Error-path checks: invalid inputs must be explicitly rejected
    with pytest.raises(ValueError, match="method must be"):
        sp.sensitivity_rr(betahat, sigma=sigma, num_pre_periods=2, method="bogus_method")
    with pytest.raises(Exception, match="sigma"):
        sp.sensitivity_rr(betahat, num_pre_periods=2)
    with pytest.raises(Exception, match="num_pre_periods"):
        sp.sensitivity_rr(betahat, sigma=sigma, num_pre_periods=0)


def test_statspai_1651_chinese_formula_heckman_and_gee_factor_options() -> None:
    import statspai as sp

    rng = np.random.default_rng(20261227)

    # 1. Chinese/non-Latin formula column names (4bb69dfc) match ASCII-renamed OLS exactly
    n = 120
    treat = rng.integers(0, 2, size=n).astype(float)
    ctrl = rng.normal(size=n)
    y_zh = 1.0 + 2.5 * treat + 0.8 * ctrl + rng.normal(scale=0.1, size=n)
    df_zh = pd.DataFrame({"人均GDP": y_zh, "政策处理": treat, "控制变量": ctrl})
    df_en = pd.DataFrame({"y": y_zh, "treat": treat, "ctrl": ctrl})
    r_zh = sp.regress("人均GDP ~ 政策处理 + 控制变量", data=df_zh)
    r_en = sp.regress("y ~ treat + ctrl", data=df_en)
    assert math.isclose(float(r_zh.params["政策处理"]), float(r_en.params["treat"]), rel_tol=1e-12)
    assert math.isclose(float(r_zh.params["控制变量"]), float(r_en.params["ctrl"]), rel_tol=1e-12)
    assert math.isclose(float(r_zh.std_errors["政策处理"]), float(r_en.std_errors["treat"]), rel_tol=1e-12)

    # 2. Two-step Heckman sample & SE fix (57f4f52e): missing y/x on selected rows must be dropped from stage-1 too
    n_hk = 400
    z = rng.normal(size=n_hk)
    x = rng.normal(size=n_hk)
    u1 = rng.normal(size=n_hk)
    u2 = 0.6 * u1 + math.sqrt(1.0 - 0.36) * rng.normal(size=n_hk)
    sel = (0.3 + 0.8 * z + 0.4 * x + u2 > 0.0).astype(int)
    y_hk = np.where(sel == 1, 1.0 + 2.0 * x + u1, np.nan)
    df_hk = pd.DataFrame({"y": y_hk, "x": x, "z": z, "sel": sel})
    sel_idx = df_hk.index[df_hk["sel"] == 1].tolist()
    df_hk.loc[sel_idx[:5], "y"] = np.nan
    df_hk.loc[sel_idx[5:10], "x"] = np.nan
    df_hk_clean = df_hk.drop(index=sel_idx[:10]).reset_index(drop=True)

    r_hk = sp.heckman(df_hk, y="y", x=["x"], select="sel", z=["x", "z"], method="twostep")
    r_hk_clean = sp.heckman(df_hk_clean, y="y", x=["x"], select="sel", z=["x", "z"], method="twostep")
    assert int(r_hk.nobs) == len(df_hk_clean) == n_hk - 10
    assert "mills:lambda" in r_hk.params.index
    assert math.isclose(float(r_hk.params["x"]), float(r_hk_clean.params["x"]), rel_tol=1e-12)
    assert math.isclose(float(r_hk.std_errors["x"]), float(r_hk_clean.std_errors["x"]), rel_tol=1e-12)
    assert math.isclose(float(r_hk.params["x"]), 2.0, abs_tol=0.35)
    # Two-step Greene SE accounts for generated-regressor IMR uncertainty, differing from naive OLS on selected rows
    r_ols_sel = sp.regress("y ~ x", data=df_hk_clean[df_hk_clean["sel"] == 1])
    assert not math.isclose(float(r_hk.std_errors["x"]), float(r_ols_sel.std_errors["x"]), rel_tol=1e-3)

    # 3. Runtime verification of 1.63–1.65 Stata parity features: GEE(time=, gaps=), factor(lower=, n_starts=),
    #    regress(collinear="stata"), and logit complete-separation rejection
    gee_rows = []
    for i in range(60):
        ui = float(rng.normal(scale=0.5))
        for t in (1, 2, 3, 4):
            if i % 6 == 0 and t == 2:
                continue
            xv = float(rng.normal())
            yv = 1.0 + 2.0 * xv + ui + float(rng.normal(scale=0.5))
            gee_rows.append({"id": i, "t": t, "x": xv, "y": yv})
    r_gee = sp.gee("y ~ x", data=pd.DataFrame(gee_rows), id="id", time="t", corstr="unstructured", gaps="drop")
    assert int(r_gee.nobs) == len(gee_rows)
    assert math.isclose(float(r_gee.params["x"]), 2.0, abs_tol=0.25)

    f_latent = rng.normal(size=200)
    df_fac = pd.DataFrame({f"v{k}": 0.8 * f_latent + rng.normal(scale=0.4, size=200) for k in range(4)})
    r_fac = sp.factor(df_fac, variables=["v0", "v1", "v2", "v3"], n_factors=1, method="ml", lower=1e-4, n_starts=3)
    assert r_fac.loadings.shape == (4, 1)
    assert all(float(u) >= 1e-4 and math.isfinite(float(u)) for u in r_fac.uniqueness.values)

    x1 = rng.normal(size=100)
    df_col = pd.DataFrame({"y": 1.0 + 3.0 * x1 + rng.normal(scale=0.1, size=100), "x1": x1, "x2": 2.0 * x1})
    r_col = sp.regress("y ~ x1 + x2", data=df_col, collinear="stata")
    assert len(r_col.params) == 2 and "x2" in r_col.params.index and "x1" not in r_col.params.index
    assert math.isclose(float(r_col.params["x2"]), 1.5, abs_tol=0.1)

    x_sep = np.linspace(-3.0, 3.0, 40)
    df_sep = pd.DataFrame({"y": (x_sep > 0.0).astype(int), "x": x_sep})
    with pytest.raises(Exception, match="separates|perfectly"):
        sp.logit("y ~ x", data=df_sep)
