"""StatsPAI 空间计量（spatial）家族准入测试。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 3 个空间计量 R 金标准：
- sdm (65_spatial_R.json, spatialreg::lagsarlm(Durbin=TRUE), rel_tol=1e-6)
- sar_gmm (66_spatial_gmm_R.json, spatialreg::stsls(W2X=FALSE), rel_tol=1e-6)
- sem_gmm (66_spatial_gmm_R.json, spatialreg::GMerrorsar, point-only rel_tol=1e-6)
"""

from __future__ import annotations

import json
import warnings
from pathlib import Path

import numpy as np
import pandas as pd

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_spatial"


def _load_r_rows(filename: str) -> dict[str, dict]:
    doc = json.loads((FIXTURES / filename).read_text(encoding="utf-8"))
    return {row["statistic"]: row for row in doc["rows"]}


def _rook_w(grid_row: np.ndarray, grid_col: np.ndarray) -> np.ndarray:
    dr = np.abs(grid_row[:, None] - grid_row[None, :])
    dc = np.abs(grid_col[:, None] - grid_col[None, :])
    return ((dr + dc) == 1).astype(float)


def _assert_rel(actual: float, expected: float, rel_tol: float, label: str) -> None:
    denom = max(abs(expected), 1e-12)
    rel_err = abs(actual - expected) / denom
    assert rel_err <= rel_tol, (
        f"{label}: actual={actual}, expected={expected}, rel_err={rel_err:.3e} > {rel_tol:.3e}"
    )


def test_statspai_pinned_version() -> None:
    import statspai as sp

    assert sp.__version__ == "1.47.0"


def test_admission_sdm_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "65_spatial.csv")
    gold = _load_r_rows("65_spatial_R.json")
    W = _rook_w(df["grid_row"].to_numpy(), df["grid_col"].to_numpy())

    fit = sp.sdm(W, data=df, formula="y ~ x1 + x2")
    assert int(fit.nobs) == 144

    for term in ("const", "x1", "x2", "W_x1", "W_x2", "rho"):
        g = gold[f"sdm_{term}"]
        _assert_rel(float(fit.params[term]), float(g["estimate"]), 1e-6, f"sdm_{term} estimate")
        _assert_rel(float(fit.std_errors[term]), float(g["se"]), 1e-6, f"sdm_{term} se")


def test_admission_sar_gmm_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "66_spatial_gmm.csv")
    gold = _load_r_rows("66_spatial_gmm_R.json")
    W = _rook_w(df["grid_row"].to_numpy(), df["grid_col"].to_numpy())

    fit = sp.sar_gmm(W, data=df, formula="y ~ x1 + x2", w_lags=1)
    assert int(fit.nobs) == 144

    for term in ("const", "x1", "x2", "rho"):
        g = gold[f"sar_gmm_{term}"]
        _assert_rel(float(fit.params[term]), float(g["estimate"]), 1e-6, f"sar_gmm_{term} estimate")
        _assert_rel(float(fit.std_errors[term]), float(g["se"]), 1e-6, f"sar_gmm_{term} se")


def test_admission_sem_gmm_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "66_spatial_gmm.csv")
    gold = _load_r_rows("66_spatial_gmm_R.json")
    W = _rook_w(df["grid_row"].to_numpy(), df["grid_col"].to_numpy())

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        fit = sp.sem_gmm(W, data=df, formula="y ~ x1 + x2")
    assert int(fit.nobs) == 144

    # Upstream 66_spatial_gmm_R.json records point estimates only for sem_gmm
    # because coefficient-SE variance conventions differ and lambda SE is not returned.
    for term in ("const", "x1", "x2", "lambda"):
        g = gold[f"sem_gmm_{term}"]
        assert g["se"] is None
        _assert_rel(float(fit.params[term]), float(g["estimate"]), 1e-6, f"sem_gmm_{term} estimate")


def test_spatial_overrides_fragment_valid() -> None:
    import statspai as sp

    reg = set(sp.list_functions())
    frag = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    methods = frag["methods"]
    assert [m["fn"] for m in methods] == ["sdm", "sar_gmm", "sem_gmm"]
    for m in methods:
        assert m["family"] == "spatial"
        assert m["fn"] in reg
        for comp in m.get("companions", []):
            assert comp in reg
        assert m["admitted"] is True
        assert m["admissionTest"] == "engine/tests/test_statspai_admission_spatial.py"
        assert m["verifier"] is None
        assert m["label"] and m["assumptions"] and m["requiredDiagnostics"] and m["citation"]
