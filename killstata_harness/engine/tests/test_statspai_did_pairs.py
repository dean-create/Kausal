"""StatsPAI 与 Kausal 自研现代 DID 双库独立性与数值一致性测试（A5）。"""

from __future__ import annotations

import inspect
from pathlib import Path

import pandas as pd

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_did"


def _assert_independent_of_third_party_econometrics(fn: object) -> None:
    unwrapped = inspect.unwrap(fn)
    src_file = inspect.getsourcefile(unwrapped)
    assert src_file is not None
    text = Path(src_file).read_text(encoding="utf-8")
    for lib in ("pyfixest", "linearmodels", "statsmodels"):
        assert lib not in text, f"{unwrapped.__name__} 源码提及 {lib}，不能判定为独立实现"


def test_sun_abraham_pair_independent_and_numerically_matched() -> None:
    import statspai as sp
    from killstata_econometrics_engine.staggered_did import sun_abraham_es

    _assert_independent_of_third_party_econometrics(sp.sun_abraham)

    df = pd.read_csv(FIXTURES / "05_sunab.csv")
    sp_sa = sp.sun_abraham(
        df,
        y="lemp",
        g="first_treat",
        t="year",
        i="countyreal",
        aggregation="fixest_att",
        crit_dist="normal",
    )
    ks_sa = sun_abraham_es(
        df,
        yname="lemp",
        idname="countyreal",
        tname="year",
        gname="first_treat",
        cluster="countyreal",
        ref_period=-1,
    )

    sp_att = float(sp_sa.estimate)
    ks_att = float(ks_sa["att"]["estimate"])
    rel_att = abs(sp_att - ks_att) / max(abs(sp_att), 1e-12)
    assert rel_att <= 1e-6, f"Sun-Abraham ATT rel_diff={rel_att:.3e}"

    sp_se = float(sp_sa.se)
    ks_se = float(ks_sa["att"]["std_error"])
    rel_se = abs(sp_se - ks_se) / max(abs(sp_se), 1e-12)
    assert rel_se <= 1e-6, f"Sun-Abraham SE rel_diff={rel_se:.3e}"


def test_bjs_did_imputation_vs_did2s_independent_and_point_estimate_matched() -> None:
    import statspai as sp
    from killstata_econometrics_engine.sdk_econometrics import fit_staggered_did

    _assert_independent_of_third_party_econometrics(sp.did_imputation)

    df = pd.read_csv(FIXTURES / "16_bjs.csv")
    sp_bjs = sp.did_imputation(
        df,
        y="lemp",
        group="countyreal",
        time="year",
        first_treat="first_treat",
    )
    df2 = df.copy()
    df2["treated_post"] = ((df2["first_treat"] > 0) & (df2["year"] >= df2["first_treat"])).astype(int)
    ks_d2s = fit_staggered_did(
        df2,
        y="lemp",
        entity="countyreal",
        time="year",
        estimator="did2s",
        treatment="treated_post",
        cluster="countyreal",
    )

    sp_est = float(sp_bjs.estimate)
    ks_est = float(ks_d2s.estimates[0])
    rel_diff = abs(sp_est - ks_est) / max(abs(sp_est), 1e-12)
    assert rel_diff <= 1e-6, f"BJS vs DID2S point estimate rel_diff={rel_diff:.3e}"
