"""StatsPAI 与 Kausal 自研受限因变量（mlogit / ologit）双库独立性与数值一致性测试。"""

from __future__ import annotations

import inspect
from pathlib import Path

import numpy as np
import pandas as pd

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_limited_dep"


def _assert_independent_of_third_party_econometrics(fn: object) -> None:
    unwrapped = inspect.unwrap(fn)
    src_file = inspect.getsourcefile(unwrapped)
    assert src_file is not None
    text = Path(src_file).read_text(encoding="utf-8")
    for lib in ("pyfixest", "linearmodels", "statsmodels"):
        assert lib not in text, f"{unwrapped.__name__} 源码提及 {lib}，不能判定为独立实现"


def test_mlogit_pair_independent_and_numerically_matched() -> None:
    import statspai as sp
    from killstata_econometrics_engine.sdk_econometrics import fit_discrete_count

    _assert_independent_of_third_party_econometrics(sp.mlogit)

    df = pd.read_csv(FIXTURES / "44_mlogit.csv")
    sp_m = sp.mlogit(formula="y ~ x1 + x2", data=df, base=0)
    ks_m = fit_discrete_count(df, "y", ["x1", "x2"], model_type="mnlogit", vcov="nonrobust")
    ks_map = dict(zip(ks_m.terms, zip(ks_m.estimates, ks_m.std_errors, strict=True), strict=True))

    for cls in (1, 2):
        for sp_nm, ks_nm in (("_cons", "const"), ("x1", "x1"), ("x2", "x2")):
            sp_key = f"[{cls}]{sp_nm}"
            ks_key = f"{cls}:{ks_nm}"
            sp_b, sp_se = float(sp_m.params[sp_key]), float(sp_m.std_errors[sp_key])
            ks_b, ks_se = ks_map[ks_key]

            rel_b = abs(sp_b - ks_b) / max(abs(sp_b), 1e-12)
            rel_se = abs(sp_se - ks_se) / max(abs(sp_se), 1e-12)
            assert rel_b <= 1e-6, f"mlogit {sp_key} vs {ks_key} est rel_diff={rel_b:.3e}"
            assert rel_se <= 1e-6, f"mlogit {sp_key} vs {ks_key} se rel_diff={rel_se:.3e}"


def test_ologit_pair_independent_and_numerically_matched() -> None:
    import statspai as sp
    from killstata_econometrics_engine.sdk_econometrics import fit_discrete_count

    _assert_independent_of_third_party_econometrics(sp.ologit)

    df = pd.read_csv(FIXTURES / "45_ologit.csv")
    sp_o = sp.ologit(formula="y ~ x", data=df)
    ks_o = fit_discrete_count(df, "y", ["x"], model_type="ordered_logit", vcov="nonrobust")
    ks_map = dict(zip(ks_o.terms, zip(ks_o.estimates, ks_o.std_errors, strict=True), strict=True))

    sp_x, sp_x_se = float(sp_o.params["x"]), float(sp_o.std_errors["x"])
    ks_x, ks_x_se = ks_map["x"]
    rel_x = abs(sp_x - ks_x) / max(abs(sp_x), 1e-12)
    rel_x_se = abs(sp_x_se - ks_x_se) / max(abs(sp_x_se), 1e-12)
    assert rel_x <= 1e-6, f"ologit slope x est rel_diff={rel_x:.3e}"
    assert rel_x_se <= 1e-6, f"ologit slope x se rel_diff={rel_x_se:.3e}"

    # statsmodels OrderedModel 将第 2 个截点参数化为 log(cut2 - cut1)
    ks_cut1 = float(ks_map["0/1"][0])
    ks_cut2 = ks_cut1 + float(np.exp(ks_map["1/2"][0]))
    sp_cut1 = float(sp_o.params["/cut1"])
    sp_cut2 = float(sp_o.params["/cut2"])

    rel_c1 = abs(sp_cut1 - ks_cut1) / max(abs(sp_cut1), 1e-12)
    rel_c2 = abs(sp_cut2 - ks_cut2) / max(abs(sp_cut2), 1e-12)
    assert rel_c1 <= 1e-6, f"ologit /cut1 rel_diff={rel_c1:.3e}"
    assert rel_c2 <= 1e-6, f"ologit /cut2 rel_diff={rel_c2:.3e}"
