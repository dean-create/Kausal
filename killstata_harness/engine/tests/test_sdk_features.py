"""高内聚特征工程 SDK 单元测试（覆盖 11 个算子、CoW 不变性、行序守恒、SampleFlow 与负向门禁）。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.ledger import SampleFlow
from killstata_econometrics_engine.research import (
    bin_quantiles,
    diff,
    industry_year_fe,
    interact,
    lag,
    lead,
    pct_change,
    rolling_stat,
    standardize,
    winsorize,
    within_demean,
)


def _panel_df() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "firm": ["B", "A", "A", "B", "A", "B"],
            "year": [2022, 2021, 2020, 2020, 2022, 2021],
            "x": [30.0, 20.0, 10.0, 100.0, 40.0, 200.0],
            "z": [3.0, 2.0, 1.0, 10.0, 4.0, 20.0],
            "ind": ["10", "20", "20", "10", "20", "10"],
        },
        index=["r5", "r1", "r0", "r3", "r2", "r4"],
    )


class SdkFeaturesTest(unittest.TestCase):
    def test_lag_lead_diff_pct_change_preserve_cow_and_row_order(self):
        df = _panel_df()
        df_snap = df.copy(deep=True)
        with tempfile.TemporaryDirectory() as tmp:
            flow = SampleFlow(df, name="raw", root=tmp)
            out = lag(df, "x", periods=1, by="firm", time="year", flow=flow, reason="1 期滞后")
            self.assertIsNot(out, df)
            pd.testing.assert_frame_equal(df, df_snap)
            self.assertTrue(out.index.equals(df.index))
            self.assertEqual(list(out["x_lag1"].isna()), [False, False, True, True, False, False])
            # firm=A: 2020->10, 2021->20, 2022->40; firm=B: 2020->100, 2021->200, 2022->30
            self.assertEqual(out.loc["r5", "x_lag1"], 200.0)
            self.assertEqual(out.loc["r1", "x_lag1"], 10.0)
            self.assertEqual(out.loc["r2", "x_lag1"], 20.0)

            out_lead = lead(df, ["x"], periods=1, by="firm", time="year", flow=flow)
            self.assertEqual(out_lead.loc["r0", "x_lead1"], 20.0)
            self.assertEqual(out_lead.loc["r3", "x_lead1"], 200.0)
            self.assertTrue(pd.isna(out_lead.loc["r2", "x_lead1"]))

            out_diff = diff(df, "x", periods=1, by="firm", time="year", flow=flow)
            self.assertAlmostEqual(out_diff.loc["r1", "x_d1"], 10.0)
            self.assertAlmostEqual(out_diff.loc["r2", "x_d1"], 20.0)

            out_pct = pct_change(df, "x", periods=1, by="firm", time="year", flow=flow)
            self.assertAlmostEqual(out_pct.loc["r1", "x_pct1"], 1.0)
            self.assertAlmostEqual(out_pct.loc["r4", "x_pct1"], 1.0)
            flow_path = flow.save(Path(tmp) / "sample_flow.json")
            self.assertTrue(flow_path.exists())

    def test_gap_aware_panel_operators(self):
        df = pd.DataFrame(
            {
                "firm": ["A", "A", "A", "B", "B"],
                "year": [2020, 2022, 2023, 2020, 2021],
                "x": [10.0, 20.0, 30.0, 1.0, 2.0],
            },
            index=[10, 20, 30, 40, 50],
        )
        # gap_aware=False 按行位置滞后：2022 取 2020 的 10.0
        non_gap = lag(df, "x", periods=1, by="firm", time="year", gap_aware=False)
        self.assertEqual(non_gap.loc[20, "x_lag1"], 10.0)
        # gap_aware=True 按时间索引对齐：2022 需要 2021，缺失故为 NaN；2023 需要 2022，取 20.0
        gapped = lag(df, "x", periods=1, by="firm", time="year", gap_aware=True)
        self.assertTrue(pd.isna(gapped.loc[20, "x_lag1"]))
        self.assertEqual(gapped.loc[30, "x_lag1"], 20.0)

        gapped_lead = lead(df, "x", periods=1, by="firm", time="year", gap_aware=True)
        self.assertTrue(pd.isna(gapped_lead.loc[10, "x_lead1"]))
        self.assertEqual(gapped_lead.loc[20, "x_lead1"], 30.0)

        gapped_diff = diff(df, "x", periods=1, by="firm", time="year", gap_aware=True)
        self.assertTrue(pd.isna(gapped_diff.loc[20, "x_d1"]))
        self.assertAlmostEqual(gapped_diff.loc[30, "x_d1"], 10.0)

        gapped_pct = pct_change(df, "x", periods=1, by="firm", time="year", gap_aware=True)
        self.assertTrue(pd.isna(gapped_pct.loc[20, "x_pct1"]))
        self.assertAlmostEqual(gapped_pct.loc[30, "x_pct1"], 0.5)

    def test_within_demean_standardize_winsorize_interact_fe_quantiles_rolling(self):
        df = _panel_df()
        dem = within_demean(df, "x", by="firm")
        self.assertTrue(dem.index.equals(df.index))
        # firm A mean = (10+20+40)/3 = 70/3
        self.assertAlmostEqual(dem.loc["r0", "x_within"], 10.0 - 70.0 / 3.0)

        std_z = standardize(df, "x", by="firm", method="zscore")
        grp_a = std_z.loc[std_z["firm"] == "A", "x_z"]
        self.assertAlmostEqual(float(grp_a.mean()), 0.0, places=12)
        self.assertAlmostEqual(float(grp_a.std(ddof=1)), 1.0, places=12)

        std_mm = standardize(df, "x", method="minmax", suffix="_mm")
        self.assertAlmostEqual(float(std_mm["x_mm"].min()), 0.0)
        self.assertAlmostEqual(float(std_mm["x_mm"].max()), 1.0)

        std_rob = standardize(df, "x", method="robust", suffix="_rob")
        self.assertTrue(np.isfinite(std_rob["x_rob"]).all())

        big = pd.DataFrame({"g": ["a"] * 10, "v": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 1000.0]})
        win = winsorize(big, "v", lower=0.1, upper=0.1, by="g")
        self.assertLess(float(win["v_w"].max()), 1000.0)
        self.assertGreater(float(win["v_w"].min()), 1.0)

        inter = interact(df, "x", "z", name="xz", center=True, by="firm")
        self.assertIn("xz", inter.columns)
        self.assertTrue(inter.index.equals(df.index))

        iy_str = industry_year_fe(df, "ind", "year", name="iy")
        self.assertEqual(iy_str.loc["r0", "iy"], "20_2020")
        iy_int = industry_year_fe(df, "ind", "year", name="iy_id", encode_int=True)
        self.assertTrue(pd.api.types.is_integer_dtype(iy_int["iy_id"].dtype))

        qdf = pd.DataFrame({"g": ["A"] * 4 + ["B"] * 4, "v": [1, 2, 3, 4, 10, 20, 30, 40]})
        binned = bin_quantiles(qdf, "v", q=2, by="g", name="v_q", labels=["low", "high"])
        self.assertEqual(list(binned["v_q"]), ["low", "low", "high", "high", "low", "low", "high", "high"])

        roll = rolling_stat(df, "x", window=2, stat="mean", min_periods=2, by="firm", time="year")
        self.assertTrue(pd.isna(roll.loc["r0", "x_roll2_mean"]))
        self.assertAlmostEqual(roll.loc["r1", "x_roll2_mean"], 15.0)
        self.assertAlmostEqual(roll.loc["r2", "x_roll2_mean"], 30.0)

    def test_within_demean_drop_na_groups_updates_sample_flow(self):
        df = pd.DataFrame({"firm": ["A", None, "A"], "x": [1.0, 2.0, 3.0]})
        with tempfile.TemporaryDirectory() as tmp:
            flow = SampleFlow(df, name="raw", root=tmp)
            out = within_demean(df, "x", by="firm", drop_na_groups=True, flow=flow)
            self.assertEqual(len(out), 2)
            self.assertEqual(flow.rows, 2)

            flow_na = SampleFlow(df, name="raw", root=tmp)
            with self.assertRaises(EngineError) as ctx:
                within_demean(df, "x", by="firm", drop_na_groups=False, flow=flow_na)
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

    def test_negative_validation_rejects_bad_inputs(self):
        df = _panel_df()

        # 1. 重复 (by, time) 面板键
        dup = pd.concat([df, df.iloc[[0]]], ignore_index=True)
        with self.assertRaises(EngineError) as ctx_dup:
            lag(dup, "x", by="firm", time="year")
        self.assertEqual(ctx_dup.exception.code, "DATA_PANEL_KEY_NOT_UNIQUE")

        # 2. 有 by 无 time
        with self.assertRaises(EngineError):
            lag(df, "x", by="firm")
        with self.assertRaises(EngineError):
            rolling_stat(df, "x", 2, by="firm")

        # 3. 缺列
        with self.assertRaises(EngineError) as ctx_col:
            lag(df, "missing_col")
        self.assertEqual(ctx_col.exception.code, "DATA_COLUMN_MISSING")

        # 4. 零除拒绝 vs NaN
        zdf = pd.DataFrame({"firm": ["A", "A"], "year": [2020, 2021], "x": [0.0, 5.0]})
        with self.assertRaises(EngineError):
            pct_change(zdf, "x", by="firm", time="year", zero_division="raise")
        pct_nan = pct_change(zdf, "x", by="firm", time="year", zero_division="nan")
        self.assertTrue(pd.isna(pct_nan.loc[1, "x_pct1"]))

        # 5. 零尺度拒绝
        const_df = pd.DataFrame({"x": [5.0, 5.0, 5.0]})
        with self.assertRaises(EngineError):
            standardize(const_df, "x", on_zero_scale="raise")

        # 6. 非法分位点缩尾 / 分箱重复边界 / overwrite=False 冲突 / bool 列
        with self.assertRaises(EngineError):
            winsorize(df, "x", lower=0.6, upper=0.5)
        with self.assertRaises(EngineError):
            bin_quantiles(const_df, "x", q=4, duplicates="raise")
        with self.assertRaises(EngineError):
            lag(df.assign(x_lag1=0.0), "x", by="firm", time="year", overwrite=False)
        with self.assertRaises(EngineError):
            standardize(pd.DataFrame({"flag": [True, False, True]}), "flag")

        # 7. SampleFlow 行数失同步
        with tempfile.TemporaryDirectory() as tmp:
            broken_flow = SampleFlow(df.iloc[:3], name="subset", root=tmp)
            with self.assertRaises(EngineError) as ctx_flow:
                lag(df, "x", by="firm", time="year", flow=broken_flow)
            self.assertEqual(ctx_flow.exception.code, "SAMPLE_FLOW_BROKEN")

    def test_bin_quantiles_by_preserves_duplicate_and_non_monotonic_index(self):
        df = pd.DataFrame(
            {"firm": ["A", "B", "A", "B"], "x": [1.0, 3.0, 2.0, 4.0]},
            index=[0, 0, 1, 1],
        )
        out = bin_quantiles(df, "x", q=2, by="firm")
        self.assertTrue(out.index.equals(df.index))
        self.assertEqual(list(out["x_q2"]), [0, 0, 1, 1])

        out_lbl = bin_quantiles(df, "x", q=2, by="firm", labels=["low", "high"])
        self.assertEqual(list(out_lbl["x_q2"]), ["low", "low", "high", "high"])

        mi = pd.MultiIndex.from_tuples([("g1", 0), ("g1", 0), ("g2", 1), ("g2", 1)])
        df_mi = pd.DataFrame({"firm": ["A", "B", "A", "B"], "x": [10.0, 30.0, 20.0, 40.0]}, index=mi)
        out_mi = bin_quantiles(df_mi, "x", q=2, by="firm")
        self.assertTrue(out_mi.index.equals(mi))
        self.assertEqual(list(out_mi["x_q2"]), [0, 0, 1, 1])


if __name__ == "__main__":
    unittest.main()
