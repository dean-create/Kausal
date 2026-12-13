"""DuckDB 大面板特征加速与 pandas 数值一致性/防注入/边界/性能测试。"""
from __future__ import annotations

import time
import unittest

import numpy as np
import pandas as pd

from killstata_econometrics_engine.duckdb_features import fast_merge, quote_ident
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.sdk_features import (
    bin_quantiles,
    diff,
    lag,
    lead,
    pct_change,
    winsorize,
    within_demean,
)


class TestDuckdbFeatures(unittest.TestCase):
    def _sample_panel(self) -> pd.DataFrame:
        rng = np.random.default_rng(2026)
        rows = []
        for fid in range(1, 21):
            for yr in range(2015, 2023):
                val = float(rng.normal(10.0 + fid, 3.0))
                if fid == 3 and yr == 2018:
                    val = np.nan
                rows.append({"firm": fid, "year": yr, "x": val, "中文列": val * 1.5 - 2.0})
        df = pd.DataFrame(rows)
        # 打乱行序，验证还原原行序
        return df.sample(frac=1.0, random_state=7).reset_index(drop=True)

    def _assert_close(self, s_pd: pd.Series, s_dk: pd.Series) -> None:
        self.assertEqual(list(s_pd.index), list(s_dk.index))
        a = pd.to_numeric(s_pd, errors="coerce").to_numpy(dtype=np.float64)
        b = pd.to_numeric(s_dk, errors="coerce").to_numpy(dtype=np.float64)
        np.testing.assert_array_equal(np.isnan(a), np.isnan(b))
        valid = ~np.isnan(a)
        if bool(valid.any()):
            max_err = float(np.max(np.abs(a[valid] - b[valid])))
            self.assertLess(max_err, 1e-12, f"max_err={max_err}")

    def test_numeric_parity_all_operators(self) -> None:
        df = self._sample_panel()
        for fn, kwargs in [
            (winsorize, {"cols": ["x", "中文列"], "lower": 0.05, "upper": 0.05, "by": "firm"}),
            (winsorize, {"cols": "x", "lower": 0.02, "upper": 0.03}),
            (within_demean, {"cols": ["x", "中文列"], "by": "firm"}),
            (lag, {"cols": ["x", "中文列"], "periods": 1, "by": "firm", "time": "year"}),
            (lag, {"cols": "x", "periods": 2, "by": "firm", "time": "year", "gap_aware": True}),
            (lead, {"cols": "x", "periods": 1, "by": "firm", "time": "year"}),
            (lead, {"cols": "x", "periods": 1, "by": "firm", "time": "year", "gap_aware": True}),
            (diff, {"cols": "x", "periods": 1, "by": "firm", "time": "year"}),
            (pct_change, {"cols": "x", "periods": 1, "by": "firm", "time": "year"}),
        ]:
            out_pd = fn(df, **kwargs, engine="pandas")
            out_dk = fn(df, **kwargs, engine="duckdb")
            self.assertEqual(list(out_pd.columns), list(out_dk.columns))
            for col in out_pd.columns:
                if col not in df.columns:
                    self._assert_close(out_pd[col], out_dk[col])

        # bin_quantiles 数值一致性（全局与分组）
        for kw in [{"q": 4}, {"q": 4, "by": "firm"}]:
            bq_pd = bin_quantiles(df, "x", **kw, engine="pandas")
            bq_dk = bin_quantiles(df, "x", **kw, engine="duckdb")
            self.assertTrue(bq_pd["x_q4"].equals(bq_dk["x_q4"]))

    def test_sql_injection_column_names_safe(self) -> None:
        evil_col = 'x"; DROP TABLE t; --'
        evil_by = 'g" OR 1=1; --'
        self.assertEqual(quote_ident(evil_col), '"x""; DROP TABLE t; --"')
        df = pd.DataFrame({
            evil_by: ["A", "A", "A", "B", "B", "B"],
            "t": [1, 2, 3, 1, 2, 3],
            evil_col: [1.0, 2.0, 100.0, 3.0, 4.0, 5.0],
        })
        w_pd = winsorize(df, evil_col, lower=0.1, upper=0.1, by=evil_by, engine="pandas")
        w_dk = winsorize(df, evil_col, lower=0.1, upper=0.1, by=evil_by, engine="duckdb")
        self._assert_close(w_pd[f"{evil_col}_w"], w_dk[f"{evil_col}_w"])

        d_pd = within_demean(df, evil_col, by=evil_by, engine="pandas")
        d_dk = within_demean(df, evil_col, by=evil_by, engine="duckdb")
        self._assert_close(d_pd[f"{evil_col}_within"], d_dk[f"{evil_col}_within"])

        l_pd = lag(df, evil_col, 1, by=evil_by, time="t", engine="pandas")
        l_dk = lag(df, evil_col, 1, by=evil_by, time="t", engine="duckdb")
        self._assert_close(l_pd[f"{evil_col}_lag1"], l_dk[f"{evil_col}_lag1"])

    def test_all_nan_group_boundary(self) -> None:
        df = pd.DataFrame({
            "g": ["A", "A", "A", "B", "B", None, None],
            "x": [1.0, 2.0, 10.0, np.nan, np.nan, 5.0, 15.0],
        })
        w_pd = winsorize(df, "x", lower=0.1, upper=0.1, by="g", engine="pandas")
        w_dk = winsorize(df, "x", lower=0.1, upper=0.1, by="g", engine="duckdb")
        self._assert_close(w_pd["x_w"], w_dk["x_w"])

        # within_demean drop_na_groups=True 且含全 NaN 数值分组
        d_pd = within_demean(df, "x", by="g", drop_na_groups=True, engine="pandas")
        d_dk = within_demean(df, "x", by="g", drop_na_groups=True, engine="duckdb")
        self._assert_close(d_pd["x_within"], d_dk["x_within"])

        bq_pd = bin_quantiles(df, "x", q=2, by="g", engine="pandas")
        bq_dk = bin_quantiles(df, "x", q=2, by="g", engine="duckdb")
        self.assertTrue(bq_pd["x_q2"].equals(bq_dk["x_q2"]))

    def test_fast_merge_parity_and_injection(self) -> None:
        k_col = 'id"; DROP TABLE __ks_left__; --'
        left = pd.DataFrame({k_col: [1, 2, 3, 4], "v": [10.0, 20.0, 30.0, 40.0]})
        right = pd.DataFrame({k_col: [2, 3, 5], "v": [200.0, 300.0, 500.0], "z": ["b", "c", "e"]})
        m_dk = fast_merge(left, right, on=k_col, how="left").sort_values(k_col).reset_index(drop=True)
        m_pd = left.merge(right, on=k_col, how="left").sort_values(k_col).reset_index(drop=True)
        self.assertEqual(list(m_dk.columns), list(m_pd.columns))
        self._assert_close(m_pd["v_x"], m_dk["v_x"])
        self._assert_close(m_pd["v_y"], m_dk["v_y"])

    def test_200k_rows_performance_and_auto_switch(self) -> None:
        rng = np.random.default_rng(42)
        n = 200_000
        df = pd.DataFrame({
            "firm": rng.integers(0, 5000, size=n),
            "x": rng.normal(0.0, 1.0, size=n),
        })
        t0 = time.perf_counter()
        out_dk = winsorize(df, "x", lower=0.01, upper=0.01, by="firm", engine="auto")
        t_dk = time.perf_counter() - t0

        t1 = time.perf_counter()
        out_pd = winsorize(df, "x", lower=0.01, upper=0.01, by="firm", engine="pandas")
        t_pd = time.perf_counter() - t1

        self._assert_close(out_pd["x_w"], out_dk["x_w"])
        # 20 万行 DuckDB 分组缩尾应在数秒内完成且显著快于 pandas apply/transform
        self.assertLess(t_dk, t_pd)

    def test_bin_quantiles_custom_interior_endpoints_matches_pandas_na(self) -> None:
        df = pd.DataFrame({
            "g": ["A"] * 10 + ["B"] * 10,
            "x": list(range(1, 11)) + list(range(101, 111)),
        })
        pd_global = bin_quantiles(df, "x", q=[0.25, 0.5, 0.75], name="x_q", engine="pandas")["x_q"]
        dk_global = bin_quantiles(df, "x", q=[0.25, 0.5, 0.75], name="x_q", engine="duckdb")["x_q"]
        self.assertEqual(pd_global.isna().tolist(), dk_global.isna().tolist())
        self.assertEqual(pd_global.dropna().tolist(), dk_global.dropna().tolist())

        pd_grp = bin_quantiles(df, "x", q=[0.25, 0.5, 0.75], by="g", name="x_q", engine="pandas")["x_q"]
        dk_grp = bin_quantiles(df, "x", q=[0.25, 0.5, 0.75], by="g", name="x_q", engine="duckdb")["x_q"]
        self.assertEqual(pd_grp.isna().tolist(), dk_grp.isna().tolist())
        self.assertEqual(pd_grp.dropna().tolist(), dk_grp.dropna().tolist())

    def test_gap_aware_rejects_float_time_on_duckdb(self) -> None:
        df = pd.DataFrame({"firm": [1, 1, 1], "t": [2020.5, 2021.5, 2022.5], "x": [1.0, 2.0, 3.0]})
        with self.assertRaises(EngineError):
            lag(df, "x", 1, by="firm", time="t", gap_aware=True, engine="duckdb")
        with self.assertRaises(EngineError):
            diff(df, "x", 1, by="firm", time="t", gap_aware=True, engine="duckdb")

    def test_bin_quantiles_duplicates_drop_validates_labels_and_high_cardinality_groups(self) -> None:
        # 1. duplicates="drop" 缩减箱数后与 labels 长度不一致时，DuckDB 必须与 pandas 一致抛 EngineError
        df_dup = pd.DataFrame({"x": [0.0, 0.0, 0.0, 0.0, 1.0, 2.0], "g": ["A"] * 6})
        for by_arg in (None, "g"):
            with self.assertRaises(EngineError):
                bin_quantiles(df_dup, "x", q=4, by=by_arg, labels=["L1", "L2", "L3", "L4"], duplicates="drop", engine="pandas")
            with self.assertRaises(EngineError):
                bin_quantiles(df_dup, "x", q=4, by=by_arg, labels=["L1", "L2", "L3", "L4"], duplicates="drop", engine="duckdb")

        # 2. 高基数分组（G=2000, N=40000）走 O(N log N) 分片实现，与 pandas 完全一致且高效完成
        rng = np.random.default_rng(202612)
        n_rows = 40_000
        df_hi = pd.DataFrame({
            "g": rng.integers(0, 2000, size=n_rows),
            "x": rng.normal(0.0, 1.0, size=n_rows),
        })
        t0 = time.perf_counter()
        dk_hi = bin_quantiles(df_hi, "x", q=4, by="g", engine="duckdb")["x_q4"]
        elapsed = time.perf_counter() - t0
        pd_hi = bin_quantiles(df_hi, "x", q=4, by="g", engine="pandas")["x_q4"]
        self.assertTrue(pd_hi.equals(dk_hi))
        self.assertLess(elapsed, 5.0)


if __name__ == "__main__":
    unittest.main()
