"""StatsPAI 与 Kausal 自研稳健推断（Wild Cluster Bootstrap）独立性与数值一致性测试。"""

from __future__ import annotations

import inspect
from pathlib import Path

import pandas as pd
import pytest

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_robustness"


def _assert_independent_of_third_party_econometrics(fn: object) -> None:
    unwrapped = inspect.unwrap(fn)
    src_file = inspect.getsourcefile(unwrapped)
    assert src_file is not None
    text = Path(src_file).read_text(encoding="utf-8")
    for lib in ("pyfixest", "linearmodels", "statsmodels"):
        assert lib not in text, f"{unwrapped.__name__} 源码提及 {lib}，不能判定为独立实现"


@pytest.mark.parametrize(
    "var,h0",
    [
        ("d", 0.0),
        ("x1", 0.0),
        ("d", 0.2),
    ],
)
def test_wild_cluster_bootstrap_pair_independent_and_t_stat_matched(var: str, h0: float) -> None:
    import statspai as sp
    from killstata_econometrics_engine.sdk_econometrics import wild_cluster_bootstrap as ks_wcb

    _assert_independent_of_third_party_econometrics(sp.wild_cluster_bootstrap)

    reg = pd.read_csv(FIXTURES / "inference_sens_reg.csv")
    sp_out = sp.wild_cluster_bootstrap(
        reg,
        "y",
        ["d", "x1", "x2"],
        "s12",
        test_var=var,
        h0=h0,
        n_boot=9999,
        seed=1,
    )
    ks_out = ks_wcb(
        reg,
        y="y",
        x=["d", "x1", "x2"],
        cluster="s12",
        test_var=var,
        null_value=h0,
        n_boot=999,
        seed=42,
    )

    sp_t = float(sp_out["t_stat"])
    ks_t = float(ks_out["t_stat"])
    rel_t = abs(sp_t - ks_t) / max(abs(sp_t), 1e-12)
    assert rel_t <= 1e-6, f"WCB t_stat ({var}, h0={h0}) rel_diff={rel_t:.3e}"
    assert int(sp_out["n_clusters"]) == int(ks_out["n_clusters"]) == 12
