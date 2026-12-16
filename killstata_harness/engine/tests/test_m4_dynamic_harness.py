"""M4 R5 Dynamic Harness 引擎层单元测试（dynamicTraits、SVD 共线性预检、离线野聚类自助法与懒加载边界）。"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from killstata_econometrics_engine.data_profile import profile_table
from killstata_econometrics_engine.duckdb_layer import profile_table_duckdb
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.inspect_tool import check_spec_collinearity
from killstata_econometrics_engine.research import wild_cluster_bootstrap


def _build_staggered_few_cluster_df() -> pd.DataFrame:
    rng = np.random.default_rng(2026)
    rows = []
    # 12 provinces (G < 30), 6 years, 3 firms each; staggered cohorts: 2019, 2021, never
    for p_idx in range(12):
        cohort = 2019 if p_idx < 4 else (2021 if p_idx < 8 else None)
        prov_fe = rng.normal(scale=0.5)
        for yr in range(2017, 2023):
            treat = 1 if (cohort is not None and yr >= cohort) else 0
            for f_idx in range(3):
                x1 = float(rng.normal())
                x2 = float(rng.normal())
                y_cont = 1.5 * treat + 0.8 * x1 - 0.3 * x2 + prov_fe + 0.2 * (yr - 2017) + float(rng.normal(scale=0.6))
                rows.append({
                    "prov_id": f"P{p_idx:02d}",
                    "firm_id": p_idx * 10 + f_idx,
                    "year": yr,
                    "treat": treat,
                    "x1": x1,
                    "x2": x2,
                    "x_sum": x1 + x2,
                    "y_cont": y_cont,
                    "y_bin": int(y_cont > 1.0),
                    "y_zi": 0.0 if rng.random() < 0.45 else max(0.0, abs(y_cont)),
                })
    return pd.DataFrame(rows)


def test_dynamic_traits_consistent_between_pandas_and_duckdb(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)
    df = _build_staggered_few_cluster_df()
    csv_path = tmp_path / "staggered_panel.csv"
    df.to_csv(csv_path, index=False)
    src_sha = hashlib.sha256(csv_path.read_bytes()).hexdigest()

    prof_pd = profile_table(csv_path, cache=False)
    prof_ddb = profile_table_duckdb(
        csv_path,
        csv_path,
        source_sha256=src_sha,
        fmt="csv",
        spec=None,
    )

    for prof in (prof_pd, prof_ddb):
        traits = prof.get("dynamicTraits")
        assert isinstance(traits, dict)
        stag = traits["staggeredTreatment"]
        assert stag is not None
        assert stag["treatmentColumn"] == "treat"
        assert stag["cohortCount"] >= 2

        cluster_map = {c["column"]: c["distinctCount"] for c in traits["clusterCandidates"]}
        assert cluster_map["prov_id"] == 12

        dep_map = {d["column"]: d for d in traits["dependentCandidates"]}
        assert dep_map["y_bin"]["isBinary"] is True
        assert dep_map["y_zi"]["nonNegative"] is True
        assert dep_map["y_zi"]["zeroInflated"] is True
        assert dep_map["y_cont"]["isBinary"] is False
        assert dep_map["y_cont"]["zeroInflated"] is False


def test_dynamic_traits_csv_boolean_treat_flag_parity(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)
    rows = []
    for f in range(10):
        cohort = "2020-01-01" if f < 4 else ("2021-01-01" if f < 7 else None)
        for d in ("2019-01-01", "2020-01-01", "2021-01-01", "2022-01-01"):
            tr = cohort is not None and d >= cohort
            rows.append({"firm_id": f"F{f}", "date": d, "treat_flag": tr, "y": 1.0 if tr else 0.0, "x1": 0.5 + 0.1 * f})
    csv_path = tmp_path / "bool_treat.csv"
    pd.DataFrame(rows).to_csv(csv_path, index=False)
    src_sha = hashlib.sha256(csv_path.read_bytes()).hexdigest()

    prof_pd = profile_table(csv_path, cache=False)
    prof_ddb = profile_table_duckdb(
        csv_path,
        csv_path,
        source_sha256=src_sha,
        fmt="csv",
        spec=None,
    )
    stag_pd = prof_pd["dynamicTraits"]["staggeredTreatment"]
    stag_ddb = prof_ddb["dynamicTraits"]["staggeredTreatment"]
    assert stag_pd is not None
    assert stag_pd == stag_ddb
    assert stag_pd["treatmentColumn"] == "treat_flag"
    assert stag_pd["cohortCount"] == 2
    assert stag_pd["treatedUnits"] == 7
    assert stag_pd["neverTreatedUnits"] == 3


def test_clean_ols_profile_does_not_false_trigger_dynamic_traits(tmp_path: Path) -> None:
    rng = np.random.default_rng(7)
    n = 120
    df = pd.DataFrame({
        "row_id": np.arange(1, n + 1),
        "x1": rng.normal(size=n),
        "x2": rng.normal(size=n),
        "y": rng.normal(loc=10.0, scale=2.0, size=n),
    })
    csv_path = tmp_path / "clean_ols.csv"
    df.to_csv(csv_path, index=False)

    prof = profile_table(csv_path, cache=False)
    traits = prof["dynamicTraits"]
    assert traits["staggeredTreatment"] is None
    assert traits["clusterCandidates"] == []
    assert traits["collinearPairs"] == []
    y_entry = next(d for d in traits["dependentCandidates"] if d["column"] == "y")
    assert y_entry["isBinary"] is False
    assert y_entry["zeroInflated"] is False


def test_svd_spec_collinearity_precheck_detects_exact_nullspace(tmp_path: Path) -> None:
    df = _build_staggered_few_cluster_df()
    csv_path = tmp_path / "collinear.csv"
    df.to_csv(csv_path, index=False)

    blocked = check_spec_collinearity(csv_path, ["x1", "x2", "x_sum"])
    assert blocked["ok"] is True
    assert blocked["collinear"] is True
    assert blocked["rank"] == 2
    assert blocked["numCols"] == 3
    assert blocked["dropCandidates"]
    assert blocked["identities"]
    assert "rawRows" not in blocked

    ok = check_spec_collinearity(csv_path, ["treat", "x1", "x2"])
    assert ok["ok"] is True
    assert ok["collinear"] is False
    assert ok["rank"] == 3


def test_spec_collinearity_detects_exact_fe_absorbed_time_invariant_columns(tmp_path: Path) -> None:
    rows = []
    for i in range(1, 21):
        female = i % 2
        for t in range(2015, 2020):
            treat = 1 if (i > 10 and t >= 2017) else 0
            x1 = float((i * 3 + t) % 11)
            rows.append({
                "row_id": f"r_{i}_{t}",
                "entity_id": f"e_{i}",
                "year": t,
                "female": female,
                "post": 1 if t >= 2017 else 0,
                "treat": treat,
                "x1": x1,
                "y": 1.0 + 0.5 * treat + 0.2 * x1,
            })
    csv_path = tmp_path / "panel_fe.csv"
    pd.DataFrame(rows).to_csv(csv_path, index=False)

    # 1. Single time-invariant regressor under entity FE MUST be deterministically blocked
    single_abs = check_spec_collinearity(csv_path, ["female"], fixed_effects=["entity_id"])
    assert single_abs["ok"] is True
    assert single_abs["collinear"] is True
    assert single_abs["dropCandidates"] == ["female"]
    assert single_abs["feAbsorbedCols"] == [{"column": "female", "fixedEffect": "entity_id"}]

    # 2. Time-invariant control alongside time-varying treatment under two-way FE
    twfe_abs = check_spec_collinearity(csv_path, ["treat", "female", "post"], fixed_effects=["entity_id", "year"])
    assert twfe_abs["collinear"] is True
    assert set(twfe_abs["dropCandidates"]) >= {"female", "post"}
    assert "treat" not in twfe_abs["dropCandidates"]

    # 3. Genuine time-varying regressors MUST NOT trigger false positives
    clean = check_spec_collinearity(csv_path, ["treat", "x1"], fixed_effects=["entity_id", "year"])
    assert clean["ok"] is True
    assert clean["collinear"] is False
    assert clean["feAbsorbedCols"] == []

    # 4. Missing/derived FE column or unique singleton ID column MUST NOT trigger false positives
    derived_fe = check_spec_collinearity(csv_path, ["female"], fixed_effects=["entity_x_year"])
    assert derived_fe["collinear"] is False
    singleton_fe = check_spec_collinearity(csv_path, ["x1"], fixed_effects=["row_id"])
    assert singleton_fe["collinear"] is False

    # 5. CLI subprocess path (--fixed-effects) matches worker.ts invocation end-to-end
    import json
    import subprocess
    import sys

    cli_blocked = subprocess.run(
        [
            sys.executable, "-m", "killstata_econometrics_engine.inspect_tool",
            "spec-collinearity", "--input", str(csv_path),
            "--columns", '["female"]', "--fixed-effects", '["entity_id"]',
        ],
        capture_output=True, text=True, check=False,
    )
    assert cli_blocked.returncode == 0, cli_blocked.stderr
    payload = json.loads(cli_blocked.stdout)
    assert payload["collinear"] is True
    assert payload["feAbsorbedCols"] == [{"column": "female", "fixedEffect": "entity_id"}]

    cli_clean = subprocess.run(
        [
            sys.executable, "-m", "killstata_econometrics_engine.inspect_tool",
            "spec-collinearity", "--input", str(csv_path),
            "--columns", '["treat", "x1"]', "--fixed-effects", '["entity_id", "year"]',
        ],
        capture_output=True, text=True, check=False,
    )
    assert cli_clean.returncode == 0, cli_clean.stderr
    assert json.loads(cli_clean.stdout)["collinear"] is False

    # 6. [P1-3] Tiny-scale & wide-magnitude time-varying columns MUST NOT be falsely flagged
    scale_csv = tmp_path / "scale_panel.csv"
    pd.DataFrame({
        "fe": ["e1", "e1", "e2", "e2"],
        "gdp_yuan": [1e9, 1e9 + 50.0, 1e13, 1e13 + 500.0],
        "rate_tiny": [1e-11, 5e-11, 2e-11, 8e-11],
    }).to_csv(scale_csv, index=False)
    for col_name in ("gdp_yuan", "rate_tiny"):
        scale_res = check_spec_collinearity(scale_csv, [col_name], fixed_effects=["fe"])
        assert scale_res["collinear"] is False, (col_name, scale_res)
        assert scale_res["feAbsorbedCols"] == []

    # 7. [P1-4] Multi-table --inputs-dir prioritizes table matching fe_cols (no false block or miss; ambiguous tie skips)
    multi_a = tmp_path / "multi_a"
    multi_a.mkdir()
    pd.DataFrame({"entity_id": ["e1", "e1", "e2", "e2"], "treat": [1, 1, 0, 0], "dept": ["a", "a", "b", "b"]}).to_csv(multi_a / "a_aux_entities.csv", index=False)
    pd.DataFrame({"entity_id": ["e1", "e1", "e2", "e2"], "year": [2020, 2021, 2020, 2021], "treat": [0, 1, 0, 0], "y": [1, 2, 3, 4]}).to_csv(multi_a / "b_main_panel.csv", index=False)
    cli_multi_ok = subprocess.run(
        [sys.executable, "-m", "killstata_econometrics_engine.inspect_tool", "spec-collinearity", "--inputs-dir", str(multi_a), "--columns", '["treat"]', "--fixed-effects", '["entity_id", "year"]'],
        capture_output=True, text=True, check=False,
    )
    assert cli_multi_ok.returncode == 0, cli_multi_ok.stderr
    assert json.loads(cli_multi_ok.stdout)["collinear"] is False

    multi_b = tmp_path / "multi_b"
    multi_b.mkdir()
    pd.DataFrame({"female": [0, 1], "count": [10, 12]}).to_csv(multi_b / "a_summary.csv", index=False)
    pd.DataFrame({"entity_id": ["e1", "e1", "e2", "e2"], "year": [2020, 2021, 2020, 2021], "female": [1, 1, 0, 0]}).to_csv(multi_b / "b_panel.csv", index=False)
    cli_multi_hit = subprocess.run(
        [sys.executable, "-m", "killstata_econometrics_engine.inspect_tool", "spec-collinearity", "--inputs-dir", str(multi_b), "--columns", '["female"]', "--fixed-effects", '["entity_id", "year"]'],
        capture_output=True, text=True, check=False,
    )
    assert cli_multi_hit.returncode == 0, cli_multi_hit.stderr
    assert json.loads(cli_multi_hit.stdout)["collinear"] is True

    # 8. [P2-1/P2-2/P2-3] Unhashable/complex dtype safety, whitespace empty FE array, and consistent reduced rank
    from killstata_econometrics_engine.inspect_tool import _detect_fe_absorbed_columns

    weird_df = pd.DataFrame({
        "fe": ["e1", "e1", "e2", "e2"],
        "nested": [[1, 2], [1, 2], [3], [3]],
        "cplx": [1 + 1j, 1 + 2j, 2 + 1j, 2 + 2j],
        "const_in_fe": [5.0, 5.0, 9.0, 9.0],
    })
    assert _detect_fe_absorbed_columns(weird_df, ["nested", "cplx", "const_in_fe"], ["fe"]) == [{"column": "const_in_fe", "fixedEffect": "fe"}]

    cli_empty_fe = subprocess.run(
        [sys.executable, "-m", "killstata_econometrics_engine.inspect_tool", "spec-collinearity", "--input", str(csv_path), "--columns", '["treat", "x1"]', "--fixed-effects", "[ ]"],
        capture_output=True, text=True, check=False,
    )
    assert cli_empty_fe.returncode == 0, cli_empty_fe.stderr
    assert json.loads(cli_empty_fe.stdout)["collinear"] is False

    multi_fe_rank = check_spec_collinearity(csv_path, ["treat", "female"], fixed_effects=["entity_id"])
    assert multi_fe_rank["collinear"] is True
    assert multi_fe_rank["rank"] == 1 and multi_fe_rank["numCols"] == 2


def test_wild_cluster_bootstrap_genuine_wcr_inference() -> None:
    rng = np.random.default_rng(1234)
    rows = []
    # 12 clusters: strong positive effect vs null variable
    for g in range(12):
        g_shock = rng.normal(scale=0.5)
        for _ in range(15):
            treat = float(rng.integers(0, 2))
            z_null = float(rng.normal())
            x_ctrl = float(rng.normal())
            y = 1.8 * treat + 0.7 * x_ctrl + g_shock + float(rng.normal(scale=0.4))
            rows.append({"prov_id": f"G{g}", "year": 2020 + (g % 2), "treat": treat, "z_null": z_null, "x_ctrl": x_ctrl, "y": y})
    df = pd.DataFrame(rows)

    res_sig = wild_cluster_bootstrap(
        df,
        y="y",
        x=["treat", "x_ctrl", "z_null"],
        cluster="prov_id",
        test_var="treat",
        fixed_effects=["prov_id"],
        weights_type="rademacher",
        impose_null=True,
        n_boot=999,
        seed=42,
    )
    assert res_sig["method"] == "wild_cluster_bootstrap"
    assert res_sig["n_clusters"] == 12
    assert 1.4 < res_sig["estimate"] < 2.2
    assert 0.0 < res_sig["boot_p_value"] < 0.05
    assert res_sig["ci_low"] < res_sig["estimate"] < res_sig["ci_high"]

    # Reproducibility check with identical seed
    res_sig_2 = wild_cluster_bootstrap(
        df,
        y="y",
        x=["treat", "x_ctrl", "z_null"],
        cluster="prov_id",
        test_var="treat",
        fixed_effects=["prov_id"],
        weights_type="rademacher",
        impose_null=True,
        n_boot=999,
        seed=42,
    )
    assert res_sig == res_sig_2

    # Null variable should not falsely reject at tiny p-value; test webb weights & WCU too
    res_null = wild_cluster_bootstrap(
        df,
        y="y",
        x=["treat", "x_ctrl", "z_null"],
        cluster="prov_id",
        test_var="z_null",
        fixed_effects=["prov_id"],
        weights_type="webb",
        impose_null=False,
        n_boot=399,
        seed=99,
    )
    assert 0.0 < res_null["boot_p_value"] <= 1.0
    assert res_null["boot_p_value"] > res_sig["boot_p_value"]

    # Error paths: single cluster & unknown column rejected
    df_single = df.assign(prov_id="ONLY_ONE")
    with pytest.raises(EngineError):
        wild_cluster_bootstrap(df_single, y="y", x=["treat"], cluster="prov_id")
    with pytest.raises(EngineError):
        wild_cluster_bootstrap(df, y="y", x=["missing_col"], cluster="prov_id")


def test_wild_cluster_bootstrap_non_nested_fe_matches_explicit_dummies_oracle() -> None:
    import math

    def _run_explicit_dummies(
        frame: pd.DataFrame,
        *,
        y: str,
        x: list[str],
        cluster: str,
        test_var: str,
        fixed_effects: list[str],
        weights_type: str,
        impose_null: bool,
        n_boot: int,
        seed: int,
        null_value: float = 0.0,
    ) -> dict:
        df_d = frame.copy()
        fe_dummies: list[str] = []
        for idx, fe_col in enumerate(fixed_effects):
            dm = pd.get_dummies(df_d[fe_col], prefix=f"_fe{idx}", drop_first=(idx > 0), dtype=float)
            for col_name in dm.columns:
                df_d[col_name] = dm[col_name]
                fe_dummies.append(col_name)
        return wild_cluster_bootstrap(
            df_d,
            y=y,
            x=[*x, *fe_dummies],
            cluster=cluster,
            test_var=test_var,
            add_constant=False,
            weights_type=weights_type,
            impose_null=impose_null,
            n_boot=n_boot,
            seed=seed,
            null_value=null_value,
        )

    # 1. Challenger's exact TWFE dataset (seed=1015, G=8, T=12) across all weights and impose_null
    rg = np.random.default_rng(1015)
    g_cnt, t_cnt = 8, 12
    dat = [
        {
            "g": f"g{g}",
            "t": t,
            "y": 0.2 * (x_val := rg.normal() + 0.5 * math.sin(t)) + 3.0 * (t % 4) + rg.normal(0, 0.8),
            "x1": x_val,
        }
        for g in range(g_cnt)
        for t in range(t_cnt)
    ]
    df_twfe = pd.DataFrame(dat)
    for wt in ("rademacher", "webb", "mammen"):
        for imp in (True, False):
            r_twfe = wild_cluster_bootstrap(
                df_twfe,
                y="y",
                x=["x1"],
                cluster="g",
                test_var="x1",
                fixed_effects=["g", "t"],
                weights_type=wt,
                impose_null=imp,
                n_boot=399,
                seed=42,
            )
            r_ex = _run_explicit_dummies(
                df_twfe,
                y="y",
                x=["x1"],
                cluster="g",
                test_var="x1",
                fixed_effects=["g", "t"],
                weights_type=wt,
                impose_null=imp,
                n_boot=399,
                seed=42,
            )
            assert abs(r_twfe["estimate"] - r_ex["estimate"]) < 1e-12
            assert abs(r_twfe["boot_p_value"] - r_ex["boot_p_value"]) < 1e-12
            assert abs(r_twfe["ci_low"] - r_ex["ci_low"]) < 1e-12
            assert abs(r_twfe["ci_high"] - r_ex["ci_high"]) < 1e-12

    # Verify non-nested FE CRV1 SE & t_stat align exactly with pyfixest.feols (k_fixef="nonnested")
    import pyfixest as pf

    pf_twfe = pf.feols("y ~ x1 | g + t", data=df_twfe, vcov={"CRV1": "g"})
    r_twfe_ref = wild_cluster_bootstrap(
        df_twfe, y="y", x=["x1"], cluster="g", test_var="x1", fixed_effects=["g", "t"], n_boot=99, seed=42
    )
    assert abs(r_twfe_ref["se"] - float(pf_twfe.se().iloc[0])) < 1e-12
    assert abs(r_twfe_ref["t_stat"] - float(pf_twfe.tstat().iloc[0])) < 1e-12

    # 2. Unbalanced TWFE with 2 regressors + non-zero null_value + 1-way non-nested FE
    rg_u = np.random.default_rng(777)
    rows_u = []
    for g in range(10):
        for t in range(12):
            if rg_u.random() < 0.25 and not (g == 0 and t == 0):
                continue
            x1 = rg_u.normal() + 0.3 * math.sin(t) + 0.1 * g
            x2 = rg_u.normal()
            y_val = 0.5 * x1 - 0.3 * x2 + 0.8 * g + 2.0 * (t % 3) + rg_u.normal(0, 0.7)
            rows_u.append({"g": f"g{g}", "t": f"t{t}", "y": y_val, "x1": x1, "x2": x2})
    df_u = pd.DataFrame(rows_u)
    for fe_list, null_v in ((["g", "t"], 0.4), (["t"], 0.0)):
        for wt in ("rademacher", "webb", "mammen"):
            for imp in (True, False):
                r_fe = wild_cluster_bootstrap(
                    df_u,
                    y="y",
                    x=["x1", "x2"],
                    cluster="g",
                    test_var="x1",
                    fixed_effects=fe_list,
                    weights_type=wt,
                    impose_null=imp,
                    n_boot=399,
                    seed=123,
                    null_value=null_v,
                )
                r_ex = _run_explicit_dummies(
                    df_u,
                    y="y",
                    x=["x1", "x2"],
                    cluster="g",
                    test_var="x1",
                    fixed_effects=fe_list,
                    weights_type=wt,
                    impose_null=imp,
                    n_boot=399,
                    seed=123,
                    null_value=null_v,
                )
                assert abs(r_fe["boot_p_value"] - r_ex["boot_p_value"]) < 1e-12
                assert abs(r_fe["ci_low"] - r_ex["ci_low"]) < 1e-12
                assert abs(r_fe["ci_high"] - r_ex["ci_high"]) < 1e-12


def test_lazy_imports_preserved_with_wild_cluster_bootstrap() -> None:
    code = (
        "import json, sys\n"
        "import killstata_econometrics_engine\n"
        "import killstata_econometrics_engine.research\n"
        "heavy = [m for m in ('numpy', 'pandas', 'duckdb') if m in sys.modules]\n"
        "print(json.dumps({'heavy': heavy, 'has_wcb': hasattr(killstata_econometrics_engine, 'wild_cluster_bootstrap')}))\n"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    payload = json.loads(proc.stdout.strip())
    assert payload["heavy"] == []
    assert payload["has_wcb"] is True


def test_staggered_treatment_parquet_text_boolean_parity_below_and_above_50k(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    monkeypatch.chdir(tmp_path)

    def _write_pq(path: Path, n_firms: int, pos_val: str, neg_val: str, repeats: int = 1) -> None:
        firms, years, treats, ys = [], [], [], []
        for _ in range(repeats):
            for f in range(n_firms):
                c = 2020 if f % 3 == 0 else (2021 if f % 3 == 1 else 9999)
                for y in (2019, 2020, 2021, 2022):
                    firms.append(f"firm_{f}")
                    years.append(y)
                    treats.append(pos_val if y >= c else neg_val)
                    ys.append(10.0 + (f % 10))
        tbl = pa.table({
            "firm_id": pa.array(firms, type=pa.string()),
            "year": pa.array(years, type=pa.int64()),
            "treat_flag": pa.array(treats, type=pa.string()),
            "y_out": pa.array(ys, type=pa.float64()),
        })
        pq.write_table(tbl, path)

    for tag, pos_v, neg_v in (("tf", "T", "F"), ("01", "1", "0"), ("01f", "1.0", "0.0")):
        small_pq = tmp_path / f"small_{tag}.parquet"
        large_same_firms_pq = tmp_path / f"large_same_{tag}.parquet"
        large_many_firms_pq = tmp_path / f"large_many_{tag}.parquet"
        _write_pq(small_pq, 10, pos_v, neg_v, repeats=1)
        _write_pq(large_same_firms_pq, 10, pos_v, neg_v, repeats=1251)
        _write_pq(large_many_firms_pq, 12510, pos_v, neg_v, repeats=1)

        small_prof = profile_table(small_pq, cache=False)
        large_same_prof = profile_table(large_same_firms_pq, cache=False)
        large_many_prof = profile_table(large_many_firms_pq, cache=False)
        assert small_prof["duckdbBacked"] is False
        assert large_same_prof["duckdbBacked"] is True
        assert large_many_prof["duckdbBacked"] is True
        assert small_prof["dynamicTraits"]["staggeredTreatment"] is not None
        assert small_prof["dynamicTraits"]["staggeredTreatment"] == large_same_prof["dynamicTraits"]["staggeredTreatment"]
        assert large_many_prof["dynamicTraits"]["staggeredTreatment"] == {
            "treatmentColumn": "treat_flag",
            "entityColumn": "firm_id",
            "timeColumn": "year",
            "cohortCount": 2,
            "treatedUnits": 8340,
            "neverTreatedUnits": 4170,
            "cohorts": [2020, 2021],
        }

    # Negative case: mixed pairs {"true", "0"} must not match in either path
    mixed_small = tmp_path / "mixed_small.parquet"
    mixed_large = tmp_path / "mixed_large.parquet"
    _write_pq(mixed_small, 10, "true", "0")
    _write_pq(mixed_large, 12510, "true", "0")
    assert profile_table(mixed_small, cache=False)["dynamicTraits"]["staggeredTreatment"] is None
    assert profile_table(mixed_large, cache=False)["dynamicTraits"]["staggeredTreatment"] is None


def test_staggered_treatment_large_csv_na_markers_row1_and_past_20480(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(tmp_path)

    # 80,000-row (>= 2MB) CSV with "NA" at row 1 AND after DuckDB's 20,480-row sniffing sample
    lines = ["firm_id,year,treat_flag,y_out,x1"]
    for f in range(20000):
        c = 2020 if f % 3 == 0 else (2021 if f % 3 == 1 else 9999)
        for y in (2019, 2020, 2021, 2022):
            if (f == 0 and y == 2019) or (f == 19999 and y == 2022):
                tr = "NA"
            else:
                tr = "True" if y >= c else "False"
            lines.append(f"firm_{f:05d},{y},{tr},{10.0 + (f % 10):.2f},{(f % 10) * 0.1:.2f}")
    csv_80k = tmp_path / "na_80k.csv"
    csv_80k.write_text("\n".join(lines) + "\n", encoding="utf-8")
    assert csv_80k.stat().st_size >= 2 * 1024 * 1024

    prof_80k = profile_table(csv_80k, cache=False)
    assert prof_80k["duckdbBacked"] is True
    tr_col = next(c for c in prof_80k["columns"] if c["name"] == "treat_flag")
    assert tr_col["uniqueNonMissing"] == 2
    assert tr_col["missing"] == 2
    stag_80k = prof_80k["dynamicTraits"]["staggeredTreatment"]
    assert stag_80k is not None
    assert stag_80k["treatmentColumn"] == "treat_flag"
    assert stag_80k["cohortCount"] == 2
    assert stag_80k["cohorts"] == [2020, 2021]

    # Small (< 50k / < 2MB) CSV with identical NA placement on first and last row must also match
    small_lines = ["firm_id,year,treat_flag,y_out,x1"]
    for f in range(12):
        c = 2020 if f % 3 == 0 else (2021 if f % 3 == 1 else 9999)
        for y in (2019, 2020, 2021, 2022):
            if (f == 0 and y == 2019) or (f == 11 and y == 2022):
                tr = "NA"
            else:
                tr = "True" if y >= c else "False"
            small_lines.append(f"firm_{f:05d},{y},{tr},{10.0 + (f % 10):.2f},{(f % 10) * 0.1:.2f}")
    csv_small = tmp_path / "na_small.csv"
    csv_small.write_text("\n".join(small_lines) + "\n", encoding="utf-8")
    prof_small = profile_table(csv_small, cache=False)
    assert prof_small["duckdbBacked"] is False
    assert prof_small["dynamicTraits"]["staggeredTreatment"] is not None
    assert prof_small["dynamicTraits"]["staggeredTreatment"]["cohorts"] == stag_80k["cohorts"]
    assert prof_small["dynamicTraits"]["staggeredTreatment"]["treatmentColumn"] == stag_80k["treatmentColumn"]

    sha_small = hashlib.sha256(csv_small.read_bytes()).hexdigest()
    prof_small_ddb = profile_table_duckdb(csv_small, csv_small, source_sha256=sha_small, fmt="csv", spec=None)
    assert prof_small_ddb["dynamicTraits"]["staggeredTreatment"] == prof_small["dynamicTraits"]["staggeredTreatment"]
