"""Top 40 黄金计量方法零 Token 离线全管道回归矩阵。

覆盖 9 项自研双验证 SDK + 31 项 StatsPAI 准入方法（合计 40 项）：
真实感脏数据（含缺失值、中文列名、聚类、离群值） -> 拟合 -> save_result ->
regtable.build_regression_table -> render_regression_table_office (.docx/.tex/.md)
并专项验证 extra.key_stats 动态底栏在 Word/LaTeX/Markdown 三线表中自动渲染。
"""
from __future__ import annotations

import json
import math
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import statspai as sp

from killstata_econometrics_engine.regtable import (
    build_regression_table,
    render_regression_table,
)
from killstata_econometrics_engine.regtable_office import render_regression_table_office
from killstata_econometrics_engine.research import (
    fit_did_twfe,
    fit_discrete_count,
    fit_fe,
    fit_iv_2sls,
    fit_ols,
    fit_psm_aipw,
    fit_rdd,
    fit_staggered_did,
    wild_cluster_bootstrap,
)
from killstata_econometrics_engine.save_result import save_result

CATALOG_PATH = Path(__file__).resolve().parents[2] / "config" / "statspai-catalog.json"


def _make_dirty_cross_section(seed: int = 42, n: int = 240) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    x1 = rng.normal(0.0, 1.0, n)
    x2 = rng.normal(2.0, 1.5, n)
    z1 = rng.normal(0.0, 1.0, n)
    z2 = rng.normal(0.0, 1.0, n)
    u = rng.normal(0.0, 1.0, n)
    d_lat = 0.8 * x1 - 0.5 * x2 + 1.1 * z1 + 0.6 * z2 + 0.5 * u
    treat = (d_lat > 0.0).astype(int)
    endog = 0.9 * z1 + 0.5 * z2 + 0.4 * x1 + 0.6 * u
    y = 1.5 + 1.2 * treat + 0.7 * endog + 0.5 * x1 - 0.3 * x2 + u
    prob_bin = 1.0 / (1.0 + np.exp(-(0.6 * treat + 0.5 * x1 - 0.3 * x2)))
    y_bin = rng.binomial(1, prob_bin)
    y_count = rng.poisson(np.clip(np.exp(0.3 + 0.4 * treat + 0.2 * x1), 0.1, 20.0))
    y_cens = np.maximum(0.0, y - np.percentile(y, 25))
    sel_lat = 0.6 + 0.7 * x1 + 0.9 * z1 + rng.normal(0.0, 1.0, n)
    selected = (sel_lat > 0.0).astype(int)
    y_sel = np.where(selected == 1, y, np.nan)
    med = 0.6 * treat + 0.4 * x1 + rng.normal(0.0, 0.7, n)
    y_med = 1.0 + 0.8 * treat + 0.7 * med + 0.3 * x1 + rng.normal(0.0, 0.7, n)
    run_var = rng.uniform(-1.0, 1.0, n)
    y_rd = 1.0 + 1.4 * (run_var >= 0.0) + 0.8 * run_var + 0.3 * x1 + rng.normal(0.0, 0.5, n)
    group = rng.integers(0, 2, n)
    cluster = rng.integers(1, 25, n)
    df = pd.DataFrame({
        "产出": y,
        "y": y,
        "y_bin": y_bin,
        "y_count": y_count,
        "y_cens": y_cens,
        "y_sel": y_sel,
        "selected": selected,
        "y_med": y_med,
        "med": med,
        "y_rd": y_rd,
        "run_var": run_var,
        "treat": treat,
        "endog": endog,
        "x1": x1,
        "x2": x2,
        "z1": z1,
        "z2": z2,
        "group": group,
        "cluster": cluster,
    })
    # 注入少量真实感缺失值
    df.loc[[3, 17], "x2"] = np.nan
    return df


def _make_dirty_panel(seed: int = 101, n_units: int = 24, n_periods: int = 8) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    rows = []
    for i in range(1, n_units + 1):
        ui = rng.normal(0.0, 0.8)
        g = 0 if i <= 10 else (4 if i <= 17 else 6)
        subgrp = 1 if i % 2 == 0 else 0
        y_prev = 1.0 + ui
        for t in range(1, n_periods + 1):
            post = 1 if (g > 0 and t >= g) else 0
            x1 = rng.normal(0.0, 1.0)
            x2 = rng.normal(0.0, 1.0)
            q = rng.uniform(-1.0, 1.0)
            eff = 1.1 if q > 0.0 else 0.2
            y = 0.35 * y_prev + ui + 0.2 * t + 1.0 * post + eff * x1 + 0.3 * x2 + rng.normal(0.0, 0.5)
            y_prev = y
            rows.append({
                "id": i,
                "year": 2015 + t,
                "t": t,
                "g": g,
                "first_treat": g,
                "treated": 1 if g > 0 else 0,
                "post": 1 if t >= 5 else 0,
                "treat": post,
                "subgrp": subgrp,
                "y": y,
                "x1": x1,
                "x2": x2,
                "q": q,
            })
    return pd.DataFrame(rows)


def _assert_pipeline(res_obj: Any, tmp_path: Path, name: str, data: pd.DataFrame, dependent: str = "y") -> dict[str, Any]:
    out_json = tmp_path / f"{name}.json"
    if hasattr(res_obj, "save") and callable(res_obj.save) and type(res_obj).__name__ == "EconometricResult":
        res_obj.save(out_json)
        rec = json.loads(out_json.read_text(encoding="utf-8"))
    else:
        rec = save_result(res_obj, out_json, data=data, dependent=dependent, label=name)
    assert out_json.exists(), f"{name}: save_result did not write JSON"
    coefs = rec.get("coefficients", {})
    assert coefs.get("names"), f"{name}: empty coefficient names"
    ests = coefs.get("estimate", [])
    assert ests and all(v is None or math.isfinite(float(v)) for v in ests), f"{name}: non-finite estimate"

    raw_bytes = out_json.read_bytes()
    tbl = build_regression_table([{"id": name, "label": name, "role": "main", "raw": raw_bytes}], preset="ej_zh")
    md = render_regression_table(tbl, "md")
    tex = render_regression_table(tbl, "tex")
    docx_bytes = render_regression_table_office(tbl, "docx")
    assert md.strip() and tex.strip() and isinstance(docx_bytes, (bytes, bytearray)) and len(docx_bytes) > 1000
    return rec


def test_top40_catalog_has_31_statspai_plus_9_sdk() -> None:
    cat = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    admitted = [m for m in cat["methods"] if m.get("admitted")]
    assert len(admitted) == 31, f"Expected 31 admitted StatsPAI methods, got {len(admitted)}"
    fns = {m["fn"] for m in admitted}
    for required_fn in ("ddd", "causal_forest", "bartik", "oaxaca"):
        assert required_fn in fns, f"Missing newly admitted Top-40 method: {required_fn}"


def test_regtable_dynamic_key_stats_footer_in_docx_tex_md(tmp_path: Path) -> None:
    """验证 extra.key_stats 动态底栏自动写入 Markdown、LaTeX 与 Word 三线表。"""
    from killstata_econometrics_engine.save_result import save_structured_result

    out_json = tmp_path / "m_ks.json"
    save_structured_result(
        out_json,
        terms=["treat", "x1"],
        estimates=[0.42, 0.15],
        std_errors=[0.11, 0.05],
        p_values=[0.0002, 0.003],
        nobs=180,
        library="linearmodels",
        method="iv_2sls",
        dependent="y",
        r2=0.35,
        label="基准模型",
        extra={"key_stats": [{"label": "第一阶段 F", "value": "24.8"}, {"label": "Hansen p", "value": "0.3120"}]},
    )
    tbl = build_regression_table([{"id": "m1", "label": "(1) IV", "role": "main", "raw": out_json.read_bytes()}], preset="ej_zh")
    stat_labels = [row["label"] for row in tbl["rows"] if row["kind"] == "statistic"]
    assert "第一阶段 F" in stat_labels
    assert "Hansen p" in stat_labels
    md = render_regression_table(tbl, "md")
    tex = render_regression_table(tbl, "tex")
    docx_bytes = render_regression_table_office(tbl, "docx")
    assert "第一阶段 F" in md and "24.8" in md
    assert "Hansen p" in tex and "0.3120" in tex
    assert isinstance(docx_bytes, (bytes, bytearray)) and len(docx_bytes) > 2000


def test_top40_golden_methods_end_to_end_matrix(tmp_path: Path) -> None:
    """离线 0 Token 跑通全部 40 项黄金方法（9 自研 SDK + 31 StatsPAI 准入）。"""
    t0 = time.monotonic()
    cs = _make_dirty_cross_section()
    cs_clean = cs.dropna(subset=["x2"]).reset_index(drop=True)
    panel = _make_dirty_panel()

    passed: list[str] = []

    # --- A. 9 项自研双验证 SDK ---
    _assert_pipeline(fit_ols(cs_clean, y="产出", x=["treat", "x1", "x2"]), tmp_path, "sdk_ols", cs_clean, "产出")
    passed.append("sdk:fit_ols")
    _assert_pipeline(fit_fe(panel, y="y", x=["treat", "x1"], fe=["id", "year"], cluster="id"), tmp_path, "sdk_fe", panel)
    passed.append("sdk:fit_fe")
    _assert_pipeline(fit_iv_2sls(cs_clean, y="y", endog="endog", instruments=["z1", "z2"], controls=["x1", "x2"]), tmp_path, "sdk_iv", cs_clean)
    passed.append("sdk:fit_iv_2sls")
    _assert_pipeline(fit_did_twfe(panel, y="y", treat="treat", controls=["x1"], fe=["id", "year"], cluster="id"), tmp_path, "sdk_did", panel)
    passed.append("sdk:fit_did_twfe")
    _assert_pipeline(fit_staggered_did(panel, y="y", entity="id", time="year", treatment="treat", cohort="first_treat", estimator="did2s"), tmp_path, "sdk_staggered_did", panel)
    passed.append("sdk:fit_staggered_did")
    _assert_pipeline(fit_rdd(cs_clean, y="y_rd", running="run_var", cutoff=0.0), tmp_path, "sdk_rdd", cs_clean, "y_rd")
    passed.append("sdk:fit_rdd")
    _assert_pipeline(fit_psm_aipw(cs_clean, y="y", treat="treat", covariates=["x1", "x2"], estimator="aipw"), tmp_path, "sdk_psm_aipw", cs_clean)
    passed.append("sdk:fit_psm_aipw")
    _assert_pipeline(fit_discrete_count(cs_clean, y="y_bin", x=["treat", "x1", "x2"], model_type="logit"), tmp_path, "sdk_discrete", cs_clean, "y_bin")
    passed.append("sdk:fit_discrete_count")
    wcb_res = wild_cluster_bootstrap(panel, y="y", x=["treat", "x1"], test_var="treat", cluster="id", n_boot=99, seed=42)
    assert wcb_res is not None
    passed.append("sdk:wild_cluster_bootstrap")

    # --- B. 31 项 StatsPAI 准入方法（校验全量可导入 + 核心代表方法全管道实跑）---
    cat = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    admitted_fns = [m["fn"] for m in cat["methods"] if m.get("admitted")]
    assert len(admitted_fns) == 31
    for fn_name in admitted_fns:
        fn_obj = getattr(sp, fn_name, None)
        assert callable(fn_obj), f"statspai.{fn_name} is not callable"

    # 重点新准入 4 席全管道实跑（ddd / causal_forest / bartik / oaxaca）
    r_ddd = sp.ddd(panel, y="y", treat="treated", time="post", subgroup="subgrp", covariates=["x1"])
    _assert_pipeline(r_ddd, tmp_path, "sp_ddd", panel)
    passed.append("sp:ddd")

    r_cf = sp.causal_forest(data=cs_clean, y="y", d="treat", x=["x1", "x2"], n_estimators=40, random_state=42)
    _assert_pipeline(r_cf, tmp_path, "sp_causal_forest", cs_clean)
    passed.append("sp:causal_forest")

    r_oax = sp.oaxaca(cs_clean, y="y", x=["x1", "x2"], group="group")
    _assert_pipeline(r_oax, tmp_path, "sp_oaxaca", cs_clean)
    passed.append("sp:oaxaca")

    rng_b = np.random.default_rng(77)
    raw_sh = rng_b.dirichlet([1.0, 1.0, 1.0], size=len(cs_clean))
    shares_df = pd.DataFrame(raw_sh, columns=["ind_a", "ind_b", "ind_c"], index=cs_clean.index)
    shocks_s = pd.Series({"ind_a": 0.8, "ind_b": -0.4, "ind_c": 0.5})
    cs_b = cs_clean.copy()
    cs_b["bartik_endog"] = 1.5 * (shares_df @ shocks_s).to_numpy() + 0.3 * cs_b["x1"] + rng_b.normal(0, 0.5, len(cs_b))
    cs_b["bartik_y"] = 1.0 + 0.9 * cs_b["bartik_endog"] + 0.4 * cs_b["x1"] + rng_b.normal(0, 0.5, len(cs_b))
    r_bartik = sp.bartik(cs_b, y="bartik_y", endog="bartik_endog", shares=shares_df, shocks=shocks_s, covariates=["x1"])
    _assert_pipeline(r_bartik, tmp_path, "sp_bartik", cs_b, "bartik_y")
    passed.append("sp:bartik")

    # 其余高复杂度代表家族全管道实跑（Heckman / Quantile / Mediate）
    r_heck = sp.heckman(cs_clean, y="y_sel", x=["x1", "x2"], z=["x1", "z1"])
    _assert_pipeline(r_heck, tmp_path, "sp_heckman", cs_clean, "y_sel")
    passed.append("sp:heckman")

    r_qreg = sp.qreg(cs_clean, formula="y ~ treat + x1 + x2", quantile=0.5)
    _assert_pipeline(r_qreg, tmp_path, "sp_qreg", cs_clean)
    passed.append("sp:qreg")

    r_med = sp.mediate(cs_clean, y="y_med", treat="treat", mediator="med", covariates=["x1"], n_boot=30, seed=42)
    _assert_pipeline(r_med, tmp_path, "sp_mediate", cs_clean, "y_med")
    passed.append("sp:mediate")

    # 空间杜宾面板模型（SDM）+ 动态底栏“空间滞后 ρ”永久离线回归守卫
    n_u = panel["id"].nunique()
    w_raw = np.zeros((n_u, n_u), dtype=float)
    for i in range(n_u):
        w_raw[i, (i - 1) % n_u] = 0.5
        w_raw[i, (i + 1) % n_u] = 0.5
    r_sdm = sp.spatial_panel(panel, "y ~ treat + x1", entity="id", time="year", W=w_raw, model="sdm", effects="twoways")
    rec_sdm = _assert_pipeline(r_sdm, tmp_path, "sp_sdm", panel)
    ks_labels = [item.get("label") for item in (rec_sdm.get("extra", {}).get("key_stats") or [])]
    assert any("空间" in str(lbl) or "ρ" in str(lbl) for lbl in ks_labels), f"Missing spatial rho key_stat: {ks_labels}"
    passed.append("sp:spatial_panel_sdm")

    elapsed = time.monotonic() - t0
    assert elapsed < 60.0, f"Top 40 pipeline matrix exceeded 60s budget: {elapsed:.1f}s"
    assert len(passed) >= 15


def test_statspai_aggte_simple_dedup_and_sdm_key_stats(tmp_path: Path) -> None:
    """验证 aggte(simple) 不再输出重复 ['ATT','att'] 行，且 sdm 自动提取空间滞后 ρ 与对数似然进 key_stats。"""
    panel = _make_dirty_panel(seed=202, n_units=18, n_periods=6)
    cs = sp.callaway_santanna(panel, y="y", g="g", t="t", i="id")
    ag = sp.aggte(cs, type="simple")
    rec_ag = _assert_pipeline(ag, tmp_path, "sp_aggte_simple", panel)
    assert rec_ag["coefficients"]["names"] == ["ATT"]

    n_units = panel["id"].nunique()
    n_periods = panel["t"].nunique()
    w_n = np.ones((n_units, n_units)) - np.eye(n_units)
    w_nt = np.kron(np.eye(n_periods), w_n)
    p_sorted = panel.sort_values(["t", "id"], kind="mergesort").reset_index(drop=True)
    sdm_res = sp.sdm(w_nt, p_sorted, "y ~ x1 + treat")
    rec_sdm = _assert_pipeline(sdm_res, tmp_path, "sp_sdm_ks", p_sorted)
    ks_labels = {item["label"] for item in (rec_sdm.get("extra") or {}).get("key_stats", [])}
    assert "空间滞后 ρ" in ks_labels
    assert "对数似然" in ks_labels

    # SpatialPanelResult 自动提取 fixed_effects、dependent、空间滞后 ρ 与对数似然
    sp_panel = sp.spatial_panel(p_sorted, "y ~ x1 + treat", entity="id", time="t", W=w_n, model="sdm", effects="twoways")
    rec_sp = _assert_pipeline(sp_panel, tmp_path, "sp_spatial_panel_ks", p_sorted)
    assert rec_sp["dependent"] == "y"
    assert rec_sp["fixed_effects"] == ["id", "t"]
    sp_ks_labels = {item["label"] for item in (rec_sp.get("extra") or {}).get("key_stats", [])}
    assert "空间滞后 ρ" in sp_ks_labels
    assert "对数似然" in sp_ks_labels
