"""StatsPAI 动态面板家族准入测试（阶段 B / dynamic_panel）。

复现上游 StatsPAI==1.47.0（commit ffe3e8a6，MIT）提交的 Arellano–Bond GMM 金标准：
- xtabond (50_xtabond_R.json, vs R plm::pgmm & Stata xtabond, rel_tol=1e-6)
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pandas as pd

HARNESS_ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "statspai_dynamic_panel"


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


def test_admission_xtabond_matches_r_golden() -> None:
    import statspai as sp

    df = pd.read_csv(FIXTURES / "50_xtabond.csv")
    gold = _load_r_rows("50_xtabond_R.json")

    res = sp.xtabond(
        df,
        y="y",
        x=["x"],
        id="id",
        time="time",
        lags=1,
        gmm_lags=(2, None),
        method="difference",
        twostep=False,
        robust=True,
    )
    dct = {
        str(v): (float(c), float(s))
        for v, c, s in zip(
            res.detail["variable"], res.detail["coefficient"], res.detail["se"], strict=True
        )
    }

    for py_key, r_key in (("L1.y", "beta_y_lag"), ("x", "beta_x")):
        est, se = dct[py_key]
        g = gold[r_key]
        _assert_rel(est, float(g["estimate"]), 1e-6, f"xtabond {r_key} est")
        _assert_rel(se, float(g["se"]), 1e-6, f"xtabond {r_key} se")

    info = res.model_info or {}
    for diag_key in ("ar1_p", "ar2_p"):
        if diag_key in info and info[diag_key] is not None:
            assert math.isfinite(float(info[diag_key]))


def test_dynamic_panel_overrides_fragment_schema_and_registry() -> None:
    import statspai as sp

    doc = json.loads((FIXTURES / "overrides.json").read_text(encoding="utf-8"))
    registry = set(sp.list_functions())
    methods = doc["methods"]
    assert [m["fn"] for m in methods] == ["xtabond"]
    for m in methods:
        assert m["family"] == "dynamic_panel"
        assert m["fn"] in registry
        assert m["admitted"] is True
        assert (HARNESS_ROOT / m["admissionTest"]).is_file()
        assert m["label"] and m["assumptions"] and m["requiredDiagnostics"] and m["citation"]
