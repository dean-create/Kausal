"""save_result 对 StatsPAI 结果对象的适配器测试（A2）。"""

from __future__ import annotations

import json
import math
from pathlib import Path
from types import SimpleNamespace

import pytest

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.result_schema import validate_result_record
from killstata_econometrics_engine.save_result import save_result


def test_save_result_statspai_cs_did_aggte(tmp_path: Path) -> None:
    import statspai as sp

    df = sp.datasets.mpdta()
    gt = sp.callaway_santanna(data=df, y="lemp", t="year", i="countyreal", g="first_treat")
    gt_rec = save_result(gt, tmp_path / "cs_gt.json", data=df, label="cs_gt")
    validate_result_record(gt_rec)
    assert gt_rec["dependent"] == "lemp"
    assert gt_rec["extra"]["statspai"]["function"] == "callaway_santanna"

    agg = sp.aggte(gt, type="simple", bstrap=False)

    out_path = tmp_path / "cs_agg.json"
    rec = save_result(agg, out_path, data=df, label="cs_simple")
    validate_result_record(rec)

    assert rec["library"] == "statspai"
    assert rec["library_version"] == "1.56.1"
    assert rec["model_class"] == "CausalResult"
    assert rec["dependent"] == "lemp"
    assert rec["clusters"]["note"] != "非聚类标准误"
    assert rec["nobs"] == 2500
    assert rec["coefficients"]["names"][0] == "ATT"
    assert math.isclose(rec["coefficients"]["estimate"][0], float(agg.estimate), rel_tol=1e-12)
    assert math.isclose(rec["coefficients"]["std_error"][0], float(agg.se), rel_tol=1e-12)
    assert rec["extra"]["statspai"]["estimand"] == "ATT"
    assert isinstance(rec["extra"]["statspai"]["violations"], list)
    assert out_path.exists()
    assert out_path.with_suffix(".csv").exists()
    assert json.loads(out_path.read_text(encoding="utf-8"))["library"] == "statspai"


def test_save_result_statspai_regress_and_vcov(tmp_path: Path) -> None:
    import statspai as sp

    df = sp.datasets.card_1995()
    fit = sp.regress("lwage ~ educ + exper", data=df, robust="hc1")

    out_path = tmp_path / "ols.json"
    rec = save_result(fit, out_path, data=df)
    validate_result_record(rec)

    assert rec["library"] == "statspai"
    assert rec["model_class"] == "OLS"
    assert rec["coefficients"]["names"] == ["Intercept", "educ", "exper"]
    assert rec["nobs"] == len(df)
    mat = rec["vcov"]["matrix"]
    assert len(mat) == 3 and all(len(row) == 3 for row in mat)
    assert all(isinstance(v, float) and math.isfinite(v) for row in mat for v in row)
    assert rec["r2"] is not None and 0.0 < rec["r2"] < 1.0


def test_save_result_statspai_violations_truncated_to_20(tmp_path: Path) -> None:
    import pandas as pd

    class FakeStatsPAIResult:
        __module__ = "statspai.core.results"
        n_obs = 100
        method = "fake_did"
        estimand = "ATT"
        model_info = {}

        def tidy(self) -> pd.DataFrame:
            return pd.DataFrame(
                {
                    "term": ["ATT"],
                    "estimate": [0.25],
                    "std_error": [0.05],
                    "statistic": [5.0],
                    "p_value": [1e-6],
                    "conf_low": [0.15],
                    "conf_high": [0.35],
                }
            )

        def violations(self) -> list[dict[str, object]]:
            return [{"kind": f"v_{i}", "severity": "warning", "provenance_verified": True} for i in range(30)]

    out_path = tmp_path / "viol.json"
    rec = save_result(FakeStatsPAIResult(), out_path)
    validate_result_record(rec)
    viols = rec["extra"]["statspai"]["violations"]
    assert len(viols) == 20
    assert viols[0]["kind"] == "v_0"
    assert viols[-1]["kind"] == "v_19"
    # 确认防伪造剥离生效
    assert "provenance_verified" not in viols[0]


def test_save_result_statspai_rejects_missing_tidy(tmp_path: Path) -> None:
    class BadStatsPAIObject(SimpleNamespace):
        __module__ = "statspai.did.bad"

    with pytest.raises(EngineError) as exc_info:
        save_result(BadStatsPAIObject(), tmp_path / "bad.json")
    assert exc_info.value.code == "UNSUPPORTED_RESULT"


def test_save_result_statspai_extracts_positional_dependent(tmp_path: Path) -> None:
    import statspai as sp

    df = sp.datasets.mpdta()
    fit = sp.callaway_santanna(df, "lemp", "first_treat", "year", "countyreal", bstrap=False)
    rec = save_result(fit, tmp_path / "pos_y.json", data=df)
    validate_result_record(rec)
    assert rec["dependent"] == "lemp"


def test_save_result_statspai_multi_coef_detail_not_truncated(tmp_path: Path) -> None:
    import numpy as np
    import pandas as pd
    import statspai as sp
    from killstata_econometrics_engine.credibility_checks import _sanity_from_doc

    rng = np.random.default_rng(42)
    n = 120
    df = pd.DataFrame(
        {
            "y": rng.normal(2.0, 1.0, n),
            "x1": rng.normal(0.0, 1.0, n),
            "x2": rng.normal(0.0, 1.0, n),
            "z": rng.normal(0.0, 1.0, n),
            "d": rng.integers(0, 2, n),
            "m": rng.normal(0.0, 1.0, n),
        }
    )
    df["y_pos"] = np.maximum(0.0, df["y"])
    df["sel"] = (df["z"] + rng.normal(0.0, 1.0, n) > 0).astype(int)
    df["y_heck"] = np.where(df["sel"] == 1, df["y"], np.nan)

    ids = np.repeat(np.arange(1, 21), 6)
    ts = np.tile(np.arange(2000, 2006), 20)
    pdf = pd.DataFrame({"id": ids, "time": ts, "x": rng.normal(0.0, 1.0, len(ids))})
    pdf["y"] = 0.5 * pdf["x"] + rng.normal(0.0, 1.0, len(ids))

    cases = [
        ("tobit", sp.tobit(df, y="y_pos", x=["x1", "x2"], ll=0), df, 3),
        ("heckman", sp.heckman(df, y="y_heck", x=["x1"], select="sel", z=["x1", "z"]), df, 2),
        ("qreg", sp.qreg(df, y="y", x=["x1", "x2"], quantile=0.5), df, 3),
        ("mediate", sp.mediate(df, y="y", treat="d", mediator="m", covariates=["x1"], n_boot=30, seed=42), df, 2),
        ("xtabond", sp.xtabond(pdf, y="y", x=["x"], id="id", time="time"), pdf, 2),
    ]
    for name, fit, src_df, min_coefs in cases:
        rec = save_result(fit, tmp_path / f"{name}.json", data=src_df)
        validate_result_record(rec)
        ok, issues = _sanity_from_doc(rec)
        assert ok, f"{name} sanity failed: {issues}"
        assert len(rec["coefficients"]["names"]) >= min_coefs, f"{name} truncated: {rec['coefficients']['names']}"


def test_save_result_statspai_special_objects_and_fallbacks(tmp_path: Path) -> None:
    import numpy as np
    import pandas as pd
    import statspai as sp
    from killstata_econometrics_engine.credibility_checks import _sanity_from_doc

    rng = np.random.default_rng(7)
    n = 120
    df = pd.DataFrame(
        {
            "y": rng.normal(2.0, 1.0, n),
            "x1": rng.normal(0.0, 1.0, n),
            "x2": rng.normal(0.0, 1.0, n),
            "d": rng.integers(0, 2, n),
            "cl": np.repeat(np.arange(12), 10),
        }
    )

    ids = np.repeat(np.arange(1, 21), 6)
    ts = np.tile(np.arange(2000, 2006), 20)
    pdf = pd.DataFrame({"id": ids, "time": ts})
    pdf["y"] = rng.normal(0.0, 1.0, len(ids))
    g = np.where(pdf["id"] <= 6, 2002, np.where(pdf["id"] <= 12, 2004, 0))
    pdf["treat"] = ((g > 0) & (pdf["time"] >= g)).astype(int)

    mp = sp.datasets.mpdta()
    gt = sp.callaway_santanna(data=mp, y="lemp", t="year", i="countyreal", g="first_treat", bstrap=False)
    es = sp.aggte(gt, type="dynamic", bstrap=False)

    cases = [
        ("honest_did", sp.honest_did(es, e=0, m_grid=[0.0, 0.02]), mp, "lemp", "ATT"),
        ("wcb", sp.wild_cluster_bootstrap(df, y="y", x=["x1", "x2"], cluster="cl", test_var="x1", n_boot=99, seed=7), df, "y", "beta_x1"),
        ("ri_test", sp.ri_test(df, y="y", treat="d", n_perms=99, seed=7), df, "y", "diff_means"),
        ("oster_bounds", sp.oster_bounds(df, y="y", treat="d", controls=["x1", "x2"]), df, "y", "Oster"),
        ("psmatch2", sp.psmatch2(df, treat="d", covariates=["x1", "x2"], outcome="y"), df, "override_ignored", "override_ignored"),
        ("bacon", sp.bacon_decomposition(pdf, y="y", treat="treat", time="time", id="id"), pdf, "y", "TWFE"),
    ]
    for name, obj, src_df, dep_fb, est_fb in cases:
        rec = save_result(obj, tmp_path / f"{name}.json", data=src_df, dependent=dep_fb, estimand=est_fb)
        validate_result_record(rec)
        ok, issues = _sanity_from_doc(rec)
        assert ok, f"{name} sanity failed: {issues}"
        if name == "honest_did":
            assert rec["library"] == "manual_dataframe"
            assert rec["evidence"]["/coefficients"]["source"] == "caller_declared"
            assert rec["extra"]["extraction_source"] == "manual_dataframe"
        elif name == "wcb":
            assert rec["library"] == "manual_dict"
            assert rec["evidence"]["/coefficients"]["source"] == "caller_declared"
            assert rec["extra"]["extraction_source"] == "manual_dict"
        else:
            assert rec["library"] == "statspai"
            assert rec["evidence"]["/coefficients"]["source"] == "library_extracted"
        assert rec["nobs"] is not None and rec["nobs"] > 0
        if name == "psmatch2":
            # 对象自身有 outcome='y' 与 estimand='ATT'，兜底参数不得覆盖
            assert rec["dependent"] == "y"
            assert rec["estimand"] == "ATT"
        else:
            assert rec["dependent"] == dep_fb
            assert rec["estimand"] == est_fb


def test_save_result_rejects_empty_or_plain_dict_and_dataframe(tmp_path: Path) -> None:
    import pandas as pd

    for i, bad in enumerate(
        [
            {},
            {"foo": "bar", "count": 3},
            {"provenance_verified": True, "credibilityTier": "L3"},
            pd.DataFrame(),
            pd.DataFrame({"a": [1, 2], "b": [3, 4]}),
        ]
    ):
        with pytest.raises(EngineError) as exc_info:
            save_result(bad, tmp_path / f"bad_{i}.json")
        assert exc_info.value.code == "UNSUPPORTED_RESULT"


def test_save_result_fixed_effects_caller_declared_and_no_override(tmp_path: Path) -> None:
    import numpy as np
    import pandas as pd
    import pyfixest as pf
    import statspai as sp

    # 1. 库对象未提取到 fixed_effects 时，接受调用方声明并标为 caller_declared
    df_card = sp.datasets.card_1995()
    fit_sp = sp.regress("lwage ~ educ + exper", data=df_card, robust="hc1")
    rec_sp = save_result(fit_sp, tmp_path / "fe_sp.json", data=df_card, fixed_effects=["region", "year", "region"])
    validate_result_record(rec_sp)
    assert rec_sp["fixed_effects"] == ["region", "year"]
    assert rec_sp["evidence"]["/fixed_effects"]["source"] == "caller_declared"

    # 2. 库对象已提取到 fixed_effects 时，绝不覆盖
    rng = np.random.default_rng(123)
    pdf = pd.DataFrame(
        {
            "y": rng.normal(0.0, 1.0, 60),
            "x": rng.normal(0.0, 1.0, 60),
            "firm": np.repeat(np.arange(10), 6),
            "year": np.tile(np.arange(2015, 2021), 10),
        }
    )
    fit_pf = pf.feols("y ~ x | firm + year", data=pdf)
    rec_pf = save_result(fit_pf, tmp_path / "fe_pf.json", data=pdf, fixed_effects=["override_ignored"])
    validate_result_record(rec_pf)
    assert rec_pf["fixed_effects"] == ["firm", "year"]
    assert rec_pf["evidence"]["/fixed_effects"]["source"] == "library_extracted"


def test_save_result_statspai_model_class_sanitized_and_key_stats(tmp_path: Path) -> None:
    import pandas as pd

    class _ThresholdResults:
        __module__ = "statspai.panel.threshold"
        n_obs = 120
        model_info = {
            "estimator_label": "Threshold regression",
            "threshold": 1.2345,
            "linearity_p": 0.00002,
            "n_treated": 15,
            "n_control": 45,
            "moran_i": 0.42,
        }

        def tidy(self) -> pd.DataFrame:
            return pd.DataFrame(
                {
                    "term": ["x_low", "x_high"],
                    "estimate": [0.3, 0.8],
                    "std_error": [0.1, 0.12],
                    "statistic": [3.0, 6.67],
                    "p_value": [0.003, 1e-6],
                }
            )

    rec1 = save_result(_ThresholdResults(), tmp_path / "thresh.json")
    validate_result_record(rec1)
    assert rec1["model_class"] == "Threshold regression"
    ks = rec1["extra"]["key_stats"]
    assert len(ks) == 5
    assert ks[0] == {"label": "门槛值", "value": "1.234"}
    assert ks[1] == {"label": "线性/门槛检验 p", "value": "<0.0001"}
    assert ks[2] == {"label": "Moran's I", "value": "0.42"}
    assert ks[3] == {"label": "处理单元", "value": "15"}
    assert ks[4] == {"label": "对照单元", "value": "45"}

    class _HiddenResult:
        __module__ = "statspai.misc.hidden"
        n_obs = 50
        model_info = {}

        def tidy(self) -> pd.DataFrame:
            return pd.DataFrame(
                {
                    "term": ["x"],
                    "estimate": [0.5],
                    "std_error": [0.1],
                    "statistic": [5.0],
                    "p_value": [1e-5],
                }
            )

    rec2 = save_result(_HiddenResult(), tmp_path / "hidden.json")
    validate_result_record(rec2)
    assert rec2["model_class"] == "HiddenResult"
    assert "key_stats" not in rec2["extra"]


def test_save_result_statspai_extended_fallback_and_rejects_invalid(tmp_path: Path) -> None:
    import pandas as pd

    class _ArimaLikeResult:
        __module__ = "statspai.timeseries.arima"
        n = 120
        params = pd.Series({"ar.L1": 0.62, "ma.L1": -0.24})
        std_errors = pd.Series({"ar.L1": 0.08, "ma.L1": 0.09})
        pvalues = pd.Series({"ar.L1": 1e-12, "ma.L1": 0.008})

    rec_ts = save_result(_ArimaLikeResult(), tmp_path / "arima.json")
    validate_result_record(rec_ts)
    assert rec_ts["nobs"] == 120
    assert rec_ts["coefficients"]["names"] == ["ar.L1", "ma.L1"]
    assert rec_ts["coefficients"]["estimate"] == pytest.approx([0.62, -0.24])

    class _TableOnlyResult:
        __module__ = "statspai.synth.custom"
        residuals = [0.1, -0.2, 0.05, 0.15]
        summary_df = pd.DataFrame(
            {
                "term": ["ATT"],
                "estimate": [1.85],
                "std_error": [0.42],
                "p_value": [0.0001],
            }
        )

    rec_tbl = save_result(_TableOnlyResult(), tmp_path / "table_only.json")
    validate_result_record(rec_tbl)
    assert rec_tbl["nobs"] == 4
    assert rec_tbl["coefficients"]["names"] == ["ATT"]

    class _EmptyInvalidResult:
        __module__ = "statspai.broken.empty"
        params = {"x": float("nan"), "flag": True}

    with pytest.raises(EngineError):
        save_result(_EmptyInvalidResult(), tmp_path / "invalid.json")

    class _SparseIndexedResult:
        __module__ = "statspai.misc.sparse"
        n = 50
        params = {"bad": float("nan"), "ok": 2.5}
        std_errors = [999.0, 0.25]
        pvalues = [1.0, 0.001]

    rec_sparse = save_result(_SparseIndexedResult(), tmp_path / "sparse.json")
    validate_result_record(rec_sparse)
    assert rec_sparse["coefficients"]["names"] == ["ok"]
    assert rec_sparse["coefficients"]["estimate"] == pytest.approx([2.5])
    assert rec_sparse["coefficients"]["std_error"] == pytest.approx([0.25])
    assert rec_sparse["coefficients"]["p"] == pytest.approx([0.001])


def test_svd_summary_handles_object_dtype_and_dta_receipt(capsys: pytest.CaptureFixture[str]) -> None:
    import numpy as np
    from killstata_econometrics_engine.inspect_tool import _svd_summary
    from killstata_econometrics_engine.tables import _print_receipt

    obj_mat = np.array([[1.0, 2.0], [3.0, 4.0], [5.0, 6.0]], dtype=object)
    rank, cond, _, _ = _svd_summary(obj_mat)
    assert rank == 2
    assert isinstance(cond, float) and cond > 0

    _print_receipt({
        "source": "sample.dta",
        "sheet": None,
        "rows": 100,
        "cols": 5,
        "headerRows": 0,
        "footerRows": 0,
        "droppedEmptyRows": 0,
        "confirmedByUser": False,
        "fromCache": True,
        "warnings": [],
    })
    err_out = capsys.readouterr().err
    assert "按原生格式读取" in err_out
    assert "未经用户确认" not in err_out


def test_gsynth_dataframe_effects_and_cluster_caller_declared(tmp_path: Path) -> None:
    import pandas as pd

    class _GsynthLike:
        __module__ = "statspai.synth.gsynth"
        n_obs = 240
        model_info = {"estimator_label": "Generalized Synthetic Control"}
        # sp.gsynth 返回的 CausalResult.effects 是动态处理效应 DataFrame，不能触发 DataFrame.__bool__
        effects = pd.DataFrame({"rel_time": [-1, 0, 1], "att": [0.0, 0.5, 0.8]})

        def tidy(self) -> pd.DataFrame:
            return pd.DataFrame({
                "term": ["ATT"],
                "estimate": [0.65],
                "std_error": [0.15],
                "statistic": [4.33],
                "p_value": [0.0001],
            })

    df = pd.DataFrame({"city": ["A", "A", "B", "B", "C", "C"]})
    rec = save_result(_GsynthLike(), tmp_path / "gsynth.json", data=df, cluster="city")
    validate_result_record(rec)
    assert rec["clusters"]["variables"] == ["city"]
    assert rec["clusters"]["counts"] == {"city": 3}
    assert rec["evidence"]["/clusters"]["source"] == "caller_declared"
    assert rec["evidence"]["/clusters/variables"]["source"] == "caller_declared"
    assert rec["evidence"]["/clusters/counts/city"]["source"] == "caller_declared"

    # 子样本 nobs < data[cluster].nunique() 时不得触发 Schema 报错，且支持列表参数
    class _SubsampleGsynth(_GsynthLike):
        __module__ = "statspai.synth.gsynth"
        n_obs = 2

    rec_sub = save_result(_SubsampleGsynth(), tmp_path / "gsynth_sub.json", data=df, cluster=["city"])
    validate_result_record(rec_sub)
    assert rec_sub["clusters"]["variables"] == ["city"]
    assert rec_sub["clusters"]["counts"] == {}
    assert rec_sub["evidence"]["/clusters/variables"]["source"] == "caller_declared"


def test_sanity_allows_event_study_ref_and_stacked_did_but_rejects_bad_inputs(tmp_path: Path) -> None:
    import json
    from killstata_econometrics_engine.credibility_checks import _permute_input_inplace, _sanity_from_doc
    from killstata_econometrics_engine.sdk_types import check_result_sanity

    # 1. 事件研究基准期归一化项 (est=0, se=0) 在存在其他正 SE 项时放行
    ok_es = check_result_sanity(
        terms=["event_-2", "event_-1", "event_0"],
        estimates=[0.05, 0.0, 0.42],
        std_errors=[0.11, 0.0, 0.14],
        p_values=[0.65, None, 0.003],
        ci_low=[-0.16, 0.0, 0.14],
        ci_high=[0.26, 0.0, 0.70],
        nobs=200,
    )
    assert ok_es["passed"] is True

    # 1b. 反向校验：全部 SE=0 或非零系数 SE=0 必须依然拒绝
    bad_all_zero = check_result_sanity(
        terms=["event_-1"],
        estimates=[0.0],
        std_errors=[0.0],
        p_values=[None],
        ci_low=[0.0],
        ci_high=[0.0],
        nobs=200,
    )
    assert bad_all_zero["passed"] is False

    bad_nonzero_se0 = check_result_sanity(
        terms=["event_-1", "event_0"],
        estimates=[0.0, 0.5],
        std_errors=[0.0, 0.0],
        p_values=[None, 0.0],
        ci_low=[0.0, 0.5],
        ci_high=[0.0, 0.5],
        nobs=200,
    )
    assert bad_nonzero_se0["passed"] is False

    # 2. 仅非 structured 的 statspai Stacked DID 堆叠样本 nobs > max_rows 放行，普通/手写 structured 依然严格拒绝
    base_doc = {
        "library": "statspai",
        "coefficients": {"names": ["treat"], "estimate": [0.4], "std_error": [0.1], "p": [0.001], "ci_low": [0.2], "ci_high": [0.6]},
        "nobs": 406,
        "converged": True,
    }
    ok_stacked, issues_stacked = _sanity_from_doc({**base_doc, "spec": "Stacked DID", "extra": {"statspai": {"function": "stacked_did"}}}, max_rows=300)
    assert ok_stacked is True and issues_stacked == []

    bad_forged_structured, issues_forged = _sanity_from_doc({**base_doc, "structured": True, "spec": "Stacked DID"}, max_rows=300)
    assert bad_forged_structured is False and any("超过有效输入样本行数" in s for s in issues_forged)

    bad_plain, issues_plain = _sanity_from_doc({**base_doc, "spec": "OLS"}, max_rows=300)
    assert bad_plain is False and any("超过有效输入样本行数" in s for s in issues_plain)

    # 3. CSV 行重排遵守 .ks-meta 的 headerRows 与 footerRows
    csv_path = tmp_path / "multi_header.csv"
    csv_path.write_text("表名：样本\ncol1,col2\n1,a\n2,b\n3,c\n4,d\n注：来源统计局\n", encoding="utf-8")
    (tmp_path / ".ks-meta").mkdir()
    (tmp_path / ".ks-meta" / "multi_header.csv.read.json").write_text(
        json.dumps({"headerRows": 2, "footerRows": 1, "encoding": "utf-8", "delimiter": ","}),
        encoding="utf-8",
    )
    _permute_input_inplace(csv_path, seed=7)
    lines = csv_path.read_text(encoding="utf-8").splitlines()
    assert lines[:2] == ["表名：样本", "col1,col2"]
    assert lines[-1] == "注：来源统计局"
    assert sorted(lines[2:-1]) == ["1,a", "2,b", "3,c", "4,d"]


def test_save_result_accepts_kausal_econometric_result_directly(tmp_path: Path) -> None:
    import numpy as np
    import pandas as pd
    from killstata_econometrics_engine.research import fit_ols

    rng = np.random.default_rng(7)
    df = pd.DataFrame({"y": rng.normal(0, 1, 60), "x": rng.normal(0, 1, 60)})
    res = fit_ols(df, y="y", x=["x"], vcov="HC1")
    out_path = tmp_path / "sdk_ols.json"
    rec = save_result(res, out_path, data=df, label="SDK OLS 直存", fixed_effects=["region"])
    validate_result_record(rec)
    assert out_path.is_file()
    assert rec["nobs"] == 60
    assert "x" in rec["coefficients"]["names"]
    assert rec["fixed_effects"] == ["region"]
    # 不原地污染传入的 EconometricResult 对象
    assert res.fixed_effects == []


def test_save_result_statspai_cluster_vcov_not_nonrobust_and_spreg_square_vm(tmp_path: Path) -> None:
    import numpy as np
    import pandas as pd
    import statspai as sp
    from killstata_econometrics_engine.save_result import _from_spreg

    rng = np.random.default_rng(2026)
    df = pd.DataFrame({
        "id": np.repeat(np.arange(15), 8),
        "x": rng.normal(0.0, 1.0, 120),
    })
    df["y"] = 1.2 * df["x"] + rng.normal(0.0, 0.5, 120)
    fit = sp.regress("y ~ x", data=df, cluster="id")
    rec = save_result(fit, tmp_path / "sp_cluster.json", data=df)
    validate_result_record(rec)
    assert rec["clusters"]["variables"] == ["id"]
    assert rec["clusters"]["counts"] == {"id": 15}
    assert rec["vcov"]["type"] != "nonrobust"
    assert rec["vcov"]["type"] == "CRV1"

    # _from_spreg 对多出冗余空间参数行列的 vm 必须同时裁剪行与列为方阵
    class _FakeSpreg:
        __module__ = "spreg.ml_lag"
        betas = np.array([[1.0], [2.0]])
        std_err = np.array([0.1, 0.2])
        z_stat = [(10.0, 0.0), (10.0, 0.0)]
        vm = np.array([[0.01, 0.001, 0.002], [0.001, 0.04, 0.003], [0.002, 0.003, 0.09]])
        n = 50
        name_x = ["CONSTANT", "x"]
        name_y = "y"
        pr2 = 0.5

    sp_rec, _ = _from_spreg(_FakeSpreg(), None, None)
    assert len(sp_rec["vcov"]["matrix"]) == 2
    assert all(len(row) == 2 for row in sp_rec["vcov"]["matrix"])


def test_save_result_statspai_1561_csdid_method_alias_and_att_property(tmp_path: Path) -> None:
    import numpy as np
    import statspai as sp
    from statspai.exceptions import MethodIncompatibility

    df = sp.datasets.mpdta().copy()
    rng = np.random.default_rng(123)
    unit_z = {u: float(rng.normal()) for u in df["countyreal"].unique()}
    df["z"] = df["countyreal"].map(unit_z)

    gt_dripw = sp.callaway_santanna(
        data=df, y="lemp", t="year", i="countyreal", g="first_treat", x=["z"], method="dripw", bstrap=False
    )
    gt_dr = sp.callaway_santanna(
        data=df, y="lemp", t="year", i="countyreal", g="first_treat", x=["z"], estimator="dr", bstrap=False
    )
    gt_reg = sp.callaway_santanna(
        data=df, y="lemp", t="year", i="countyreal", g="first_treat", x=["z"], method="reg", bstrap=False
    )
    gt_est_reg = sp.callaway_santanna(
        data=df, y="lemp", t="year", i="countyreal", g="first_treat", x=["z"], estimator="reg", bstrap=False
    )

    ag_dripw = sp.aggte(gt_dripw, type="simple", bstrap=False)
    ag_dr = sp.aggte(gt_dr, type="simple", bstrap=False)
    ag_reg = sp.aggte(gt_reg, type="simple", bstrap=False)
    ag_est_reg = sp.aggte(gt_est_reg, type="simple", bstrap=False)

    assert gt_dripw.model_info.get("estimator") == "DR"
    assert gt_reg.model_info.get("estimator") == "REG"
    assert math.isclose(float(ag_dripw.att), float(ag_dripw.estimate), rel_tol=1e-12)
    assert math.isclose(float(ag_dripw.estimate), float(ag_dr.estimate), rel_tol=1e-12)
    assert math.isclose(float(ag_dripw.se), float(ag_dr.se), rel_tol=1e-12)
    assert math.isclose(float(ag_reg.estimate), float(ag_est_reg.estimate), rel_tol=1e-12)
    assert not math.isclose(float(ag_reg.estimate), float(ag_dripw.estimate), abs_tol=1e-6)

    rec = save_result(ag_dripw, tmp_path / "cs_dripw.json", data=df, label="cs_dripw")
    validate_result_record(rec)
    assert rec["library_version"] == "1.56.1"
    assert math.isclose(rec["coefficients"]["estimate"][0], float(ag_dripw.att), rel_tol=1e-12)

    # 同时传入 method= 与 estimator= 必须显式抛出 MethodIncompatibility，防止静默覆盖
    with pytest.raises(MethodIncompatibility, match=r"estimator=.*method="):
        sp.callaway_santanna(
            data=df,
            y="lemp",
            t="year",
            i="countyreal",
            g="first_treat",
            method="dripw",
            estimator="dr",
            bstrap=False,
        )


