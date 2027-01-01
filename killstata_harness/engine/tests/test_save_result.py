"""save_result：合成数据，只验证保存内容与库自身数值一致、可复现、取不到的信息如实标注。不评价研究质量。"""
import json
import tempfile
import unittest
import warnings
from importlib import metadata
from pathlib import Path

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import load_result, save_result
from killstata_econometrics_engine.result_schema import validate_result_record

warnings.filterwarnings("ignore")


def panel(n=40, t=6, seed=0, missing=True) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    df = pd.DataFrame({"entity": np.repeat(np.arange(n), t), "year": np.tile(np.arange(t), n)})
    df["x"] = rng.normal(size=len(df)); df["c1"] = rng.normal(size=len(df))
    df["z1"] = df.x + rng.normal(size=len(df)); df["y"] = 2 * df.x + df.c1 + rng.normal(size=len(df))
    if missing:
        df.loc[[3, 50], "y"] = np.nan
    return df


class SaveResultTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()); self.df = panel()

    def assertMatrix(self, a, b):
        np.testing.assert_allclose(np.asarray(a, dtype=float), np.asarray(b, dtype=float), rtol=1e-12, atol=1e-12)

    def test_pyfixest_twfe_cluster(self):
        import pyfixest as pf
        m = pf.feols("y ~ x + c1 | entity + year", self.df, vcov={"CRV1": "entity"})
        rec = save_result(m, self.tmp / "m.json", data=self.df, label="主规格")
        self.assertEqual(rec["library"], "pyfixest"); self.assertEqual(rec["library_version"], metadata.version("pyfixest"))
        self.assertEqual(rec["coefficients"]["names"], ["x", "c1"])
        self.assertMatrix(rec["coefficients"]["estimate"], m.coef().values); self.assertMatrix(rec["coefficients"]["std_error"], m.se().values)
        self.assertMatrix(rec["vcov"]["matrix"], m._vcov)  # 协方差矩阵与库内一致
        self.assertEqual(rec["nobs"], 238)  # 2 行缺失被排除
        self.assertEqual(rec["clusters"]["counts"], {"entity": 40}); self.assertEqual(rec["fixed_effects"], ["entity", "year"])
        self.assertEqual(rec["df"]["t_dist"], 39.0)
        mask = rec["sample"]["mask"]; self.assertEqual(len(mask), len(self.df)); self.assertEqual(sum(mask), 238)
        self.assertFalse(mask[3]); self.assertFalse(mask[50])  # 缺失的行不在样本里
        self.assertIsNone(rec["sample"]["mask_note"])

    def test_pyfixest_unclustered_says_so(self):
        import pyfixest as pf
        rec = save_result(pf.feols("y ~ x", self.df, vcov="hetero"), self.tmp / "h.json", data=self.df)
        self.assertEqual(rec["clusters"]["counts"], {}); self.assertEqual(rec["clusters"]["note"], "非聚类标准误")

    def test_linearmodels_panel(self):
        from linearmodels.panel import PanelOLS
        d = self.df.dropna().set_index(["entity", "year"])
        r = PanelOLS(d["y"], d[["x", "c1"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True)
        rec = save_result(r, self.tmp / "lm.json", data=d, cluster=d.index.get_level_values(0))
        self.assertEqual(rec["library"], "linearmodels")
        self.assertMatrix(rec["coefficients"]["estimate"], r.params.values); self.assertMatrix(rec["vcov"]["matrix"], r.cov.values)
        self.assertEqual(rec["nobs"], 238); self.assertEqual(rec["df"]["resid"], float(r.df_resid))
        self.assertEqual(sum(rec["clusters"]["counts"].values()), 40); self.assertEqual(sum(rec["sample"]["mask"]), 238)

    def test_linearmodels_panel_without_actual_groups_is_explicit_not_guessed(self):
        from linearmodels.panel import PanelOLS
        d = self.df.dropna().set_index(["entity", "year"])
        r = PanelOLS(d["y"], d[["x"]], entity_effects=True).fit(cov_type="clustered", cluster_entity=True)
        r.cov  # 先固定库原协方差；下面只移除元数据证据，不改变已拟合数值。
        r._deferred_cov.__self__._clusters = None
        rec = save_result(r, self.tmp / "lm2.json", data=d, cluster=d.index.get_level_values(1))
        self.assertEqual(rec["clusters"]["counts"], {}); self.assertIn("无法确定聚类数", rec["clusters"]["note"])  # 如实说明，不编造

    def test_linearmodels_iv_clusters_from_result(self):
        from linearmodels.iv import IV2SLS
        d = self.df.dropna().reset_index(drop=True)
        r = IV2SLS.from_formula("y ~ 1 + c1 + [x ~ z1]", d).fit(cov_type="clustered", clusters=d["entity"])
        rec = save_result(r, self.tmp / "iv.json", data=d)
        self.assertMatrix(rec["vcov"]["matrix"], r.cov.values); self.assertEqual(sum(rec["clusters"]["counts"].values()), 40)

    def test_statsmodels_ols_cluster(self):
        import statsmodels.formula.api as smf
        d = self.df
        o = smf.ols("y ~ x + c1", d).fit(cov_type="cluster", cov_kwds={"groups": d.dropna(subset=["y"])["entity"]})
        rec = save_result(o, self.tmp / "sm.json", data=d)
        self.assertEqual(rec["library"], "statsmodels"); self.assertEqual(rec["library_version"], metadata.version("statsmodels"))
        self.assertMatrix(rec["vcov"]["matrix"], o.cov_params().values); self.assertEqual(rec["nobs"], 238); self.assertEqual(sum(rec["clusters"]["counts"].values()), 40)
        self.assertEqual(sum(rec["sample"]["mask"]), 238)

    def test_same_program_gives_byte_identical_file(self):
        """没有时间戳：同一程序重跑得到逐字节相同的文件，复现检查才能通过。"""
        import pyfixest as pf
        a, b = self.tmp / "a.json", self.tmp / "b.json"
        for path in (a, b):
            save_result(pf.feols("y ~ x + c1 | entity + year", self.df, vcov={"CRV1": "entity"}), path, data=self.df)
        self.assertEqual(a.read_bytes(), b.read_bytes()); self.assertEqual(a.with_suffix(".csv").read_bytes(), b.with_suffix(".csv").read_bytes())
        self.assertNotIn("saved_at", json.loads(a.read_text())); self.assertNotIn("timestamp", a.read_text())

    def test_roundtrip_and_csv(self):
        import pyfixest as pf
        rec = save_result(pf.feols("y ~ x | entity", self.df, vcov={"CRV1": "entity"}), self.tmp / "r.json", data=self.df)
        self.assertEqual(load_result(self.tmp / "r.json"), json.loads(json.dumps(rec)))
        header = (self.tmp / "r.csv").read_text().splitlines()[0]; self.assertEqual(header, "term,estimate,std_error,t,p,ci_low,ci_high")

    def test_mask_note_when_data_index_does_not_match(self):
        import pyfixest as pf
        m = pf.feols("y ~ x", self.df, vcov="hetero")
        rec = save_result(m, self.tmp / "n.json", data=self.df.iloc[:50])  # 传了不匹配的 data
        self.assertIsNone(rec["sample"]["mask"]); self.assertIn("不匹配", rec["sample"]["mask_note"]); self.assertIsNotNone(rec["sample"]["index"])  # 退回保存行标识
        rec2 = save_result(m, self.tmp / "n2.json")  # 没传 data
        self.assertIn("未提供 data", rec2["sample"]["mask_note"])

    def test_unsupported_object_and_bad_file_rejected(self):
        with self.assertRaises(EngineError) as c: save_result(object(), self.tmp / "x.json")
        self.assertEqual(c.exception.code if hasattr(c.exception, "code") else "UNSUPPORTED_RESULT", "UNSUPPORTED_RESULT")
        (self.tmp / "old.json").write_text(json.dumps({"schema_version": 99}))
        with self.assertRaises(EngineError): load_result(self.tmp / "old.json")
        self.assertFalse((self.tmp / "x.json").exists())  # 失败时不留文件

    def test_nonfinite_values_become_null_not_invalid_json(self):
        import pyfixest as pf
        d = self.df.copy(); d["const"] = 1.0
        rec = save_result(pf.feols("y ~ x", d, vcov="hetero"), self.tmp / "f.json", data=d)
        json.loads((self.tmp / "f.json").read_text())  # 必须是合法 JSON（无 NaN 字面量）
        self.assertTrue(all(v is None or isinstance(v, float) for v in rec["coefficients"]["p"]))

    def test_statsmodels_rlm_huber(self):
        import statsmodels.api as sm
        d = self.df.dropna(subset=["y"]).reset_index(drop=True)
        X = sm.add_constant(d[["x", "c1"]])
        rlm = sm.RLM(d["y"], X, M=sm.robust.norms.HuberT()).fit()
        self.assertFalse(hasattr(rlm, "cov_type"))
        out = self.tmp / "rlm.json"
        rec = save_result(rlm, out, data=d, label="RLM Huber")
        self.assertEqual(validate_result_record(rec), 2)
        self.assertEqual(rec["library"], "statsmodels")
        self.assertEqual(rec["model_class"], "RLM")
        self.assertEqual(rec["vcov"]["type"], "H1")
        self.assertEqual(rec["clusters"], {"variables": [], "counts": {}, "note": "非聚类标准误"})
        self.assertEqual(rec["coefficients"]["names"], ["const", "x", "c1"])
        self.assertMatrix(rec["coefficients"]["estimate"], rlm.params.values)
        self.assertMatrix(rec["coefficients"]["std_error"], rlm.bse.values)
        self.assertMatrix(rec["vcov"]["matrix"], rlm.cov_params().values)
        self.assertEqual(rec["nobs"], len(d))
        self.assertEqual(sum(rec["sample"]["mask"]), len(d))
        self.assertEqual(load_result(out), json.loads(json.dumps(rec)))

        rlm_h2 = sm.RLM(d["y"].to_numpy(), X.to_numpy(), M=sm.robust.norms.HuberT()).fit(cov="H2")
        rec_h2 = save_result(rlm_h2, self.tmp / "rlm_h2.json")
        self.assertEqual(validate_result_record(rec_h2), 2)
        self.assertEqual(rec_h2["vcov"]["type"], "H2")
        self.assertMatrix(rec_h2["coefficients"]["estimate"], rlm_h2.params)

    def test_statsmodels_mnlogit_2d_params_and_vcov_alignment(self):
        import statsmodels.api as sm
        d = self.df.dropna(subset=["y"]).reset_index(drop=True)
        X = sm.add_constant(d[["x", "c1"]])
        y_num = pd.Series(
            np.where(d["y"] < -1.0, 1, np.where(d["y"] < 0.0, 2, np.where(d["y"] < 1.0, 3, 4))),
            index=d.index,
            name="mode",
        )
        mnl = sm.MNLogit(y_num, X).fit(disp=False)
        out = self.tmp / "mnl.json"
        rec = save_result(mnl, out, data=d, label="MNLogit")
        self.assertEqual(validate_result_record(rec), 2)
        expected_names = [
            "2:const", "2:x", "2:c1",
            "3:const", "3:x", "3:c1",
            "4:const", "4:x", "4:c1",
        ]
        self.assertEqual(rec["coefficients"]["names"], expected_names)
        self.assertEqual(rec["vcov"]["names"], expected_names)
        self.assertMatrix(rec["coefficients"]["estimate"], mnl.params.to_numpy().T.ravel())
        self.assertMatrix(rec["coefficients"]["std_error"], mnl.bse.to_numpy().T.ravel())
        self.assertMatrix(rec["coefficients"]["t"], mnl.tvalues.to_numpy().T.ravel())
        self.assertMatrix(rec["coefficients"]["p"], mnl.pvalues.to_numpy().T.ravel())
        ci = mnl.conf_int().to_numpy()
        self.assertMatrix(rec["coefficients"]["ci_low"], ci[:, 0])
        self.assertMatrix(rec["coefficients"]["ci_high"], ci[:, 1])
        cov = np.asarray(rec["vcov"]["matrix"], dtype=float)
        self.assertMatrix(cov, mnl.cov_params().to_numpy())
        self.assertMatrix(cov, cov.T)  # 对称性
        self.assertMatrix(np.sqrt(np.diag(cov)), rec["coefficients"]["std_error"])  # 与展平顺序严格对齐
        self.assertEqual(rec["evidence"]["/coefficients"]["source"], "library_extracted")
        self.assertNotIn("/coefficients/names", rec["evidence"])
        self.assertEqual(load_result(out), json.loads(json.dumps(rec)))

        # numpy 输入：conf_int 为 3D (J-1, k, 2)
        mnl_np = sm.MNLogit(y_num.to_numpy(), X.to_numpy()).fit(disp=False)
        rec_np = save_result(mnl_np, self.tmp / "mnl_np.json")
        self.assertEqual(validate_result_record(rec_np), 2)
        self.assertEqual(
            rec_np["coefficients"]["names"],
            ["2:const", "2:x1", "2:x2", "3:const", "3:x1", "3:x2", "4:const", "4:x1", "4:x2"],
        )
        ci_np = np.asarray(mnl_np.conf_int()).reshape(-1, 2)
        self.assertMatrix(rec_np["coefficients"]["ci_low"], ci_np[:, 0])
        self.assertMatrix(rec_np["coefficients"]["ci_high"], ci_np[:, 1])
        self.assertMatrix(np.sqrt(np.diag(np.asarray(rec_np["vcov"]["matrix"], dtype=float))), rec_np["coefficients"]["std_error"])

        # 字符串类别与聚类标准误
        y_str = pd.Series(np.where(d["y"] < -0.5, "car", np.where(d["y"] < 0.5, "bus", "train")), index=d.index)
        mnl_str = sm.MNLogit(y_str, X).fit(disp=False, cov_type="cluster", cov_kwds={"groups": d["entity"]})
        rec_str = save_result(mnl_str, self.tmp / "mnl_str.json", data=d)
        self.assertEqual(validate_result_record(rec_str), 2)
        self.assertEqual(rec_str["coefficients"]["names"], ["car:const", "car:x", "car:c1", "train:const", "train:x", "train:c1"])
        self.assertEqual(rec_str["clusters"]["counts"], {"(groups)": 40})

    def test_pyfixest_did2s_cluster(self):
        from dataclasses import replace
        import pyfixest as pf
        rng = np.random.default_rng(17)
        n, t = 40, 8
        df = pd.DataFrame({
            "unit_id": np.repeat(np.arange(n), t),
            "year": np.tile(np.arange(2000, 2000 + t), n),
        })
        first_treat = np.where(np.arange(n) % 2 == 0, 2004, 0)
        df["treated"] = ((first_treat[df["unit_id"]] > 0) & (df["year"] >= first_treat[df["unit_id"]])).astype(int)
        df["y"] = 2.0 * df["treated"] + 0.1 * df["unit_id"] + 0.2 * (df["year"] - 2000) + rng.normal(size=len(df))

        m = pf.did2s(
            df,
            yname="y",
            first_stage="~ 0 | unit_id + year",
            second_stage="~ i(treated)",
            treatment="treated",
            cluster="unit_id",
        )
        out = self.tmp / "did2s.json"
        rec = save_result(m, out, data=df, cluster="invented", label="DID2S")
        self.assertEqual(validate_result_record(rec), 2)
        self.assertEqual(rec["vcov"]["type"], "CRV")
        self.assertEqual(rec["vcov"]["detail"], "CRV1 (GMM)")
        self.assertNotEqual(rec["clusters"]["note"], "非聚类标准误")
        self.assertEqual(rec["clusters"]["variables"], ["unit_id"])
        self.assertEqual(rec["clusters"]["counts"], {"unit_id": 40})
        self.assertIsNone(rec["clusters"]["note"])
        self.assertEqual(rec["evidence"]["/clusters/variables"]["source"], "library_extracted")
        self.assertEqual(rec["evidence"]["/clusters/counts/unit_id"]["source"], "library_extracted")
        self.assertEqual(load_result(out), json.loads(json.dumps(rec)))

        # 若 clustervar 未保留但标量 G 有效，仍按匿名维度提取实际聚类数
        m_anon = pf.did2s(
            df,
            yname="y",
            first_stage="~ 0 | unit_id + year",
            second_stage="~ i(treated)",
            treatment="treated",
            cluster="unit_id",
        )
        m_anon.variance_covariance = replace(
            m_anon.variance_covariance,
            spec=replace(m_anon.variance_covariance.spec, clustervar=()),
        )
        rec_anon = save_result(m_anon, self.tmp / "did2s_anon.json", data=df, cluster="invented")
        self.assertEqual(validate_result_record(rec_anon), 2)
        self.assertEqual(rec_anon["clusters"]["variables"], ["(clusters)"])
        self.assertEqual(rec_anon["clusters"]["counts"], {"(clusters)": 40})
        self.assertEqual(rec_anon["evidence"]["/clusters/variables"]["source"], "unknown")
        self.assertEqual(rec_anon["evidence"]["/clusters/counts/(clusters)"]["source"], "library_extracted")

        # 若 G 不可验证（如空元组/None 或超过 nobs），不得伪造组数，也不可退回“非聚类标准误”
        m_bad_g = pf.did2s(
            df,
            yname="y",
            first_stage="~ 0 | unit_id + year",
            second_stage="~ i(treated)",
            treatment="treated",
            cluster="unit_id",
        )
        m_bad_g.variance_covariance = replace(
            m_bad_g.variance_covariance,
            G=(),
            spec=replace(m_bad_g.variance_covariance.spec, clustervar=()),
        )
        rec_bad = save_result(m_bad_g, self.tmp / "did2s_bad_g.json", data=df, cluster="unit_id")
        self.assertEqual(validate_result_record(rec_bad), 2)
        self.assertEqual(rec_bad["clusters"]["variables"], [])
        self.assertEqual(rec_bad["clusters"]["counts"], {})
        self.assertNotEqual(rec_bad["clusters"]["note"], "非聚类标准误")
        self.assertIn("无法确定聚类数", rec_bad["clusters"]["note"])

    def test_large_sample_omits_inline_mask_to_prevent_json_bloat(self):
        import statsmodels.api as sm
        from killstata_econometrics_engine.save_result import save_structured_result

        n = 105_000
        rng = np.random.default_rng(7)
        x = rng.normal(size=n)
        y = 1.2 * x + rng.normal(size=n)
        df = pd.DataFrame({"y": y, "x": x})
        fit = sm.OLS(df["y"], sm.add_constant(df[["x"]])).fit()
        out_fit = self.tmp / "large_ols.json"
        rec_fit = save_result(fit, out_fit, data=df, dependent="y", estimand="Coefficient")
        self.assertEqual(validate_result_record(rec_fit), 2)
        self.assertIsNone(rec_fit["sample"]["mask"])
        self.assertEqual(rec_fit["sample"]["nobs"], n)
        self.assertEqual(rec_fit["sample"]["used_rows"], n)
        self.assertIn("已省略逐行掩码", rec_fit["sample"]["mask_note"])
        self.assertLess(out_fit.stat().st_size, 50_000)

        # 未传 data 时 MultiIndex 超过 10,000 行也必须省略 sample.index 且 mask_note 不得自相矛盾
        n_idx = 15_000
        mi = pd.MultiIndex.from_arrays([np.arange(n_idx) // 10, np.arange(n_idx) % 10], names=["firm", "year"])
        df_mi = pd.DataFrame({"y": y[:n_idx], "x": x[:n_idx]}, index=mi)
        fit_mi = sm.OLS(df_mi["y"], sm.add_constant(df_mi[["x"]])).fit()
        out_mi = self.tmp / "large_index.json"
        rec_mi = save_result(fit_mi, out_mi, data=None, dependent="y", estimand="Coefficient")
        self.assertEqual(validate_result_record(rec_mi), 2)
        self.assertIsNone(rec_mi["sample"]["index"])
        self.assertIn("已省略逐行标识", rec_mi["sample"]["mask_note"])
        self.assertLess(out_mi.stat().st_size, 50_000)

        out_struct = self.tmp / "large_struct.json"
        rec_struct = save_structured_result(
            out_struct, terms=["x"], estimates=[1.2], std_errors=[0.01], nobs=n,
            sample_mask=[True] * n, library="custom", method="ols", dependent="y", converged=True,
        )
        self.assertEqual(validate_result_record(rec_struct), 2)
        self.assertIsNone(rec_struct["sample"]["mask"])
        self.assertEqual(rec_struct["sample"]["used_rows"], n)
        self.assertLess(out_struct.stat().st_size, 50_000)

        # 大样本按条件筛选子样本并省略逐行掩码时，verify_free_ols 优雅降级为 not_applicable，不得误报 sample.count_or_roles
        from killstata_econometrics_engine.verification_oracles import verify_free_ols

        sub_df = df.iloc[:80_000].copy()
        fit_sub = sm.OLS(sub_df["y"], sm.add_constant(sub_df[["x"]])).fit()
        out_sub = self.tmp / "large_sub.json"
        rec_sub = save_result(fit_sub, out_sub, data=df, dependent="y", estimand="Coefficient")
        self.assertIsNone(rec_sub["sample"]["mask"])
        rep_sub = verify_free_ols(
            df,
            {"dependent": "y"},
            out_sub.read_bytes(),
            verification_id="11111111-1111-4111-8111-111111111111",
            source_meta={
                "workspaceId": "11111111-1111-4111-8111-111111111111",
                "threadId": "11111111-1111-4111-8111-111111111111",
                "runId": "11111111-1111-4111-8111-111111111111",
                "specId": "1" * 16,
                "inputSHA256": "a" * 64,
                "resultSHA256": "b" * 64,
                "specSHA256": "c" * 64,
            },
            sample_proof={
                "physicalCount": 80_000,
                "statisticalNobs": 80_000,
                "orderedHash": "d" * 64,
                "setHash": "e" * 64,
                "matrixHash": "f" * 64,
            },
        )
        self.assertEqual(rep_sub["executionOutcome"], "not_applicable")
        self.assertTrue(all(it["status"] != "different" for it in rep_sub["items"]))


if __name__ == "__main__":
    unittest.main()
