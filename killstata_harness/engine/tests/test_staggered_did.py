"""交错 DID 辅助函数 sun_abraham_es 与 cluster_wald_f 的独立矩阵核验单测。"""
from __future__ import annotations

import csv
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd
import pyfixest as pf
from scipy import stats

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import cluster_wald_f, sun_abraham_es


def _make_staggered_panel(seed: int = 2026) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    n_units = 60
    years = np.arange(2010, 2018)  # 8 期
    # 20 个从未处理 (g=0), 20 个 2013 处理, 20 个 2015 处理
    cohorts = np.array([0] * 20 + [2013] * 20 + [2015] * 20)
    unit_fe = rng.normal(0.0, 1.5, size=n_units)
    year_fe = np.linspace(-0.8, 0.8, len(years))

    rows = []
    for u in range(n_units):
        g = int(cohorts[u])
        for ti, yr in enumerate(years):
            # 构造与处理队列及处理后时间强相关的混杂控制变量 c1（使有无控制差异显著）
            treated_now = 1.0 if (g > 0 and yr >= g) else 0.0
            c1 = 1.8 * treated_now + 0.4 * (g == 2013) + rng.normal(0.0, 0.6)
            c2 = rng.normal(0.0, 1.0)
            # 异质性处理效应：2013 队列 +2.0，2015 队列 +4.0
            tau = 0.0
            if g == 2013 and yr >= g:
                tau = 2.0 + 0.3 * (yr - g)
            elif g == 2015 and yr >= g:
                tau = 4.0 + 0.5 * (yr - g)
            y = unit_fe[u] + year_fe[ti] + tau + 3.0 * c1 - 1.2 * c2 + rng.normal(0.0, 0.4)
            rows.append({
                "city": f"C{u:02d}",
                "year": int(yr),
                "first_treat": g,
                "c1": c1,
                "c2": c2,
                "y": y,
            })
    return pd.DataFrame(rows)


def _manual_fe_ols_crv1(
    df: pd.DataFrame,
    y_col: str,
    x_cols: list[str],
    id_col: str,
    t_col: str,
    cluster_col: str,
) -> tuple[np.ndarray, np.ndarray, int]:
    """独立纯 NumPy 双向 FE OLS + CRV1 聚类协方差阵（对齐 pyfixest 默认 ssc）。"""
    y = df[y_col].to_numpy(dtype=np.float64)
    x = df[x_cols].to_numpy(dtype=np.float64)
    # 构造显式单位与时间固定效应虚拟变量（时间去掉首期防共线）
    u_dummies = pd.get_dummies(df[id_col], drop_first=False, dtype=float).to_numpy()
    t_dummies = pd.get_dummies(df[t_col], drop_first=True, dtype=float).to_numpy()
    fe = np.hstack([u_dummies, t_dummies])

    # FWL 投影去除双向固定效应
    q_fe, _ = np.linalg.qr(fe, mode="reduced")
    x_tilde = x - q_fe @ (q_fe.T @ x)
    y_tilde = y - q_fe @ (q_fe.T @ y)

    xtx_inv = np.linalg.inv(x_tilde.T @ x_tilde)
    beta = xtx_inv @ (x_tilde.T @ y_tilde)
    resid = y_tilde - x_tilde @ beta

    # CRV1 肉矩阵 sum_g (X_g' e_g)(X_g' e_g)'
    clusters = df[cluster_col].to_numpy()
    unique_g = pd.unique(clusters)
    g_cnt = len(unique_g)
    k = x.shape[1]
    n = len(df)
    meat = np.zeros((k, k), dtype=np.float64)
    for g_val in unique_g:
        mask = clusters == g_val
        score = x_tilde[mask].T @ resid[mask]
        meat += np.outer(score, score)

    # pyfixest 默认 CRV1 有限样本修正：k_fixef="nonnested"（此处单位 FE 嵌套在 cluster=city 内，
    # 仅时间 FE 非嵌套，pyfixest 按唯一时间期数 T 计入 df_k = k + T）
    k_nonnested_fe = int(df[t_col].nunique())
    df_k = k + k_nonnested_fe
    ssc = (g_cnt / (g_cnt - 1.0)) * ((n - 1.0) / (n - df_k))
    vcov = ssc * (xtx_inv @ meat @ xtx_inv)
    return beta, vcov, g_cnt


class StaggeredDidTests(unittest.TestCase):
    def test_sun_abraham_es_matches_manual_matrix_with_controls_and_differs_from_no_controls(self):
        df = _make_staggered_panel(seed=2026)
        with tempfile.TemporaryDirectory() as tmp:
            csv_file = Path(tmp) / "sa_coefs.csv"
            res_ctrl = sun_abraham_es(
                df,
                yname="y",
                idname="city",
                tname="year",
                gname="first_treat",
                controls=["c1", "c2"],
                cluster="city",
                ref_period=-1,
                csv_path=csv_file,
            )
            res_no_ctrl = sun_abraham_es(
                df,
                yname="y",
                idname="city",
                tname="year",
                gname="first_treat",
                controls=None,
                cluster="city",
                ref_period=-1,
            )

            # 1) 独立手工矩阵复算（与 sun_abraham_es 同一组队列×相对期交互项 + 控制项）
            work = df.copy()
            dummy_cols: list[tuple[str, int, int]] = []
            for g in (2013, 2015):
                rels = sorted(set(work.loc[work["first_treat"] == g, "year"] - g))
                for rel in rels:
                    if rel == -1:
                        continue
                    cname = f"d_{g}_{rel}"
                    work[cname] = ((work["first_treat"] == g) & ((work["year"] - g) == rel)).astype(float)
                    dummy_cols.append((cname, g, rel))
            x_cols = [c for c, _, _ in dummy_cols] + ["c1", "c2"]
            beta_m, vcov_m, g_cnt = _manual_fe_ols_crv1(work, "y", x_cols, "city", "year", "city")
            df_t = g_cnt - 1
            col_idx = {c: i for i, c in enumerate(x_cols)}

            es_df = res_ctrl["event_study"].set_index("rel_time")
            rels_all = sorted({rel for _, _, rel in dummy_cols})
            self.assertEqual(list(es_df.index), rels_all)

            for rel in rels_all:
                cells = [(c, int(work[c].sum())) for c, _, r in dummy_cols if r == rel]
                tot = sum(cnt for _, cnt in cells)
                w = np.zeros(len(x_cols), dtype=np.float64)
                for c, cnt in cells:
                    w[col_idx[c]] = cnt / tot
                est_manual = float(w @ beta_m)
                se_manual = float(np.sqrt(w @ vcov_m @ w))
                t_manual = est_manual / se_manual
                p_manual = float(stats.t.sf(abs(t_manual), df=df_t) * 2.0)
                crit = float(stats.t.ppf(0.975, df=df_t))

                row = es_df.loc[rel]
                self.assertLess(abs(row["estimate"] - est_manual), 1e-12)
                self.assertLess(abs(row["std_error"] - se_manual), 1e-12)
                self.assertLess(abs(row["t_stat"] - t_manual), 1e-11)
                self.assertLess(abs(row["p_value"] - p_manual), 1e-12)
                self.assertLess(abs(row["ci_low"] - (est_manual - crit * se_manual)), 1e-12)
                self.assertLess(abs(row["ci_high"] - (est_manual + crit * se_manual)), 1e-12)

            # 总体事后 ATT 手工核验（误差 < 1e-12）
            post_cells = [(c, int(work[c].sum())) for c, _, r in dummy_cols if r >= 0]
            tot_post = sum(cnt for _, cnt in post_cells)
            w_att = np.zeros(len(x_cols), dtype=np.float64)
            for c, cnt in post_cells:
                w_att[col_idx[c]] = cnt / tot_post
            att_manual = float(w_att @ beta_m)
            att_se_manual = float(np.sqrt(w_att @ vcov_m @ w_att))
            self.assertLess(abs(res_ctrl["att"]["estimate"] - att_manual), 1e-12)
            self.assertLess(abs(res_ctrl["att"]["std_error"] - att_se_manual), 1e-12)

            # 控制变量 c1 系数准确恢复（真值 3.0）
            self.assertAlmostEqual(res_ctrl["control_estimates"]["c1"]["estimate"], 3.0, delta=0.25)
            # 2) 与无控制结果显著区分（混杂偏差约 3.0 * 1.8 = 5.4）
            self.assertGreater(abs(res_no_ctrl["att"]["estimate"] - res_ctrl["att"]["estimate"]), 4.0)

            # 3) 导出 CSV 完整性校验
            self.assertTrue(csv_file.is_file())
            with csv_file.open("r", encoding="utf-8", newline="") as handle:
                rows = list(csv.reader(handle))
            self.assertEqual(rows[0], ["term", "estimate", "std_error", "t", "p", "ci_low", "ci_high"])
            terms = [r[0] for r in rows[1:]]
            self.assertEqual(terms[0], "ATT")
            self.assertIn("rel_time=0", terms)
            self.assertIn("c1", terms)
            self.assertIn("c2", terms)

    def test_sun_abraham_es_chinese_columns_and_not_yet_treated_fallback(self):
        df = _make_staggered_panel(seed=7).rename(
            columns={"city": "城市", "year": "年份", "first_treat": "首次政策年", "c1": "经济发展", "y": "绿色TFP"}
        )
        # 去掉从未处理组，测试以最晚队列(2015)作尚未处理对照
        df_nyt = df[df["首次政策年"] > 0].copy()
        res = sun_abraham_es(
            df_nyt,
            yname="绿色TFP",
            idname="城市",
            tname="年份",
            gname="首次政策年",
            controls=["经济发展"],
        )
        self.assertEqual(res["control_group"], "not_yet_treated_last_cohort(2015)")
        self.assertEqual(res["cohorts"], [2013])
        self.assertIsNotNone(res["att"])
        self.assertIsNotNone(res["pretrend_wald"])

    def test_cluster_wald_f_matches_exact_quadratic_form_f_and_chi2(self):
        df = _make_staggered_panel(seed=99)
        df["d_m3"] = ((df["first_treat"] > 0) & ((df["year"] - df["first_treat"]) == -3)).astype(float)
        df["d_m2"] = ((df["first_treat"] > 0) & ((df["year"] - df["first_treat"]) == -2)).astype(float)
        df["d_p0"] = ((df["first_treat"] > 0) & ((df["year"] - df["first_treat"]) == 0)).astype(float)
        mod = pf.feols("y ~ d_m3 + d_m2 + d_p0 + c1 | city + year", df, vcov={"CRV1": "city"})

        terms = ["d_m3", "d_m2"]
        res = cluster_wald_f(mod, terms)

        # 手工提取子向量与子协方差矩阵精确校验
        names = [str(n) for n in mod._coefnames]
        idx = [names.index(t) for t in terms]
        beta_s = np.asarray(mod.coef(), dtype=np.float64)[idx]
        v_ss = np.asarray(mod._vcov, dtype=np.float64)[np.ix_(idx, idx)]
        w_exact = float(beta_s @ np.linalg.solve(v_ss, beta_s))
        q = 2
        g_cnt = 60
        f_exact = w_exact / q
        p_f_exact = float(stats.f.sf(f_exact, q, g_cnt - 1))
        p_chi2_exact = float(stats.chi2.sf(w_exact, q))

        self.assertEqual(res["df_num"], q)
        self.assertEqual(res["df_denom"], g_cnt - 1)
        self.assertEqual(res["df_chi2"], q)
        self.assertEqual(res["n_clusters"], g_cnt)
        self.assertLess(abs(res["chi2_stat"] - w_exact), 1e-12)
        self.assertLess(abs(res["f_stat"] - f_exact), 1e-12)
        self.assertLess(abs(res["p_f"] - p_f_exact), 1e-12)
        self.assertLess(abs(res["p_chi2"] - p_chi2_exact), 1e-12)
        # 确保 F != chi2（当 q > 1 且 W > 0）
        self.assertAlmostEqual(res["chi2_stat"], res["f_stat"] * q, places=12)

        # 显式覆盖 n_clusters
        res_override = cluster_wald_f(mod, terms, n_clusters=30)
        self.assertEqual(res_override["df_denom"], 29)
        self.assertAlmostEqual(res_override["p_f"], float(stats.f.sf(f_exact, q, 29)), places=12)

    def test_invalid_inputs_are_rejected(self):
        df = _make_staggered_panel(seed=1)
        mod = pf.feols("y ~ c1 + c2 | city + year", df, vcov={"CRV1": "city"})
        for bad_terms in ([], ["missing_term"], ["c1", "c1"], "c1"):
            with self.subTest(bad_terms=bad_terms), self.assertRaises(EngineError):
                cluster_wald_f(mod, bad_terms)  # type: ignore[arg-type]
        for bad_g in (1, 0, -5, True, 3.5):
            with self.subTest(bad_g=bad_g), self.assertRaises(EngineError):
                cluster_wald_f(mod, ["c1"], n_clusters=bad_g)  # type: ignore[arg-type]
        with self.assertRaises(EngineError):
            sun_abraham_es(df, yname="nope", idname="city", tname="year", gname="first_treat")
        with self.assertRaises(EngineError):
            sun_abraham_es(df, yname="y", idname="city", tname="year", gname="first_treat", controls="c1")  # type: ignore[arg-type]
        with self.assertRaises(EngineError):
            sun_abraham_es(df, yname="y", idname="city", tname="year", gname="first_treat", controls=["y"])

    def test_sun_abraham_handles_object_dtype_entity_and_cluster(self):
        df = _make_staggered_panel(seed=77)
        df["city_obj"] = df["city"].map(lambda v: f"city_{v}").astype(object)
        df["cl_obj"] = (pd.factorize(df["city"])[0] % 30).astype(object)
        # Add one missing entity row (mimicking .dta tail NA)
        na_row = df.iloc[[0]].copy()
        na_row["city_obj"] = None
        df_with_na = pd.concat([df, na_row], ignore_index=True)
        df_with_na["city_obj"] = df_with_na["city_obj"].astype(object)
        df_with_na["cl_obj"] = df_with_na["cl_obj"].astype(object)

        res = sun_abraham_es(
            df_with_na,
            yname="y",
            idname="city_obj",
            tname="year",
            gname="first_treat",
            controls=["c1"],
            cluster="cl_obj",
        )
        self.assertEqual(res["nobs"], len(df))
        self.assertEqual(res["n_clusters"], 30)
        self.assertEqual(res["dropped_missing_rows"], 1)
        self.assertIsNotNone(res["att"])


if __name__ == "__main__":
    unittest.main()
