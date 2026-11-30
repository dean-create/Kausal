"""可公开的纯合成多表面板基线；与原 Excel 数值基线分开，不证明研究识别成立。"""
import hashlib
import math
import subprocess
import sys
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path

import numpy as np
import pandas as pd
import statsmodels.api as sm

from killstata_econometrics_engine.dataprep import DataChecks, checked_merge
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research import save_result

FIXTURES = Path(__file__).parent / "fixtures"
GENERATOR = FIXTURES / "generate_synthetic_panel.py"
FILES = ("synthetic_panel_predictors.csv", "synthetic_panel_outcomes.csv")
SHA256 = {
    "synthetic_panel_predictors.csv": "c77c54d25b2d93dcc5bccf316f5a85883517fbf8e474ca61a08f9f8ea132b36c",
    "synthetic_panel_outcomes.csv": "47ea4a98eb6f1a8cb51ee695fdc352f0ff5f220c42c17f6fb98c2b6c71b24c92",
}
KEYS = ["unit_id", "year"]
TRUTH = 2.5
# 不带 k 或 G 小样本修正的单向聚类 sandwich 方差；由 README 的有理数 DGP 解析推出。
CR0_VARIANCE = float(Fraction(81024, 100 * 168**2))


def load_tables():
    return tuple(pd.read_csv(FIXTURES / name) for name in FILES)


def load_panel():
    predictors, outcomes = load_tables()
    return checked_merge(predictors, outcomes, KEYS, relationship="one_to_one")


def dummy_model(frame):
    design = pd.concat([
        frame[["x"]],
        pd.get_dummies(frame["unit_id"], prefix="unit", drop_first=True, dtype=float),
        pd.get_dummies(frame["year"], prefix="year", drop_first=True, dtype=float),
    ], axis=1)
    return sm.OLS(frame["y"], sm.add_constant(design, has_constant="add")).fit(
        cov_type="cluster", cov_kwds={"groups": frame["unit_id"], "use_correction": False}
    )


class PublicPanelBaselineTests(unittest.TestCase):
    def test_committed_fixture_hashes_have_not_drifted(self):
        for name, expected in SHA256.items():
            with self.subTest(file=name):
                self.assertEqual(hashlib.sha256((FIXTURES / name).read_bytes()).hexdigest(), expected)

    def test_generator_recreates_the_committed_csv_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            subprocess.run([sys.executable, str(GENERATOR), directory], check=True, capture_output=True, text=True)
            for name in FILES:
                with self.subTest(file=name):
                    self.assertEqual((Path(directory) / name).read_bytes(), (FIXTURES / name).read_bytes())

    def test_sample_counts_and_unique_keys(self):
        predictors, outcomes = load_tables()
        panel = load_panel()
        self.assertEqual(len(predictors), 48)
        self.assertEqual(len(outcomes), 50)
        self.assertEqual(len(panel), 48)
        self.assertEqual(panel["unit_id"].nunique(), 8)
        self.assertEqual(panel["year"].nunique(), 6)
        self.assertFalse(panel.duplicated(KEYS).any())
        self.assertFalse(panel.isna().any().any())

    def test_unmatched_rows_are_explicit_in_merge_evidence(self):
        predictors, outcomes = load_tables()
        checks = DataChecks()
        actual = checked_merge(predictors, outcomes, KEYS, relationship="one_to_one", checks=checks)
        record = checks.merges[0]
        self.assertEqual((record["matched"], record["left_only"], record["right_only"]), (48, 0, 2))
        self.assertEqual(record["result_rows"], len(actual))
        self.assertEqual(record["right_only_examples"], [["U9999", "2015"], ["U9999", "2016"]])

    def test_duplicate_key_is_rejected_not_deduplicated(self):
        predictors, outcomes = load_tables()
        duplicate = pd.concat([predictors, predictors.iloc[[0]]], ignore_index=True)
        with self.assertRaises(EngineError) as caught:
            checked_merge(duplicate, outcomes, KEYS, relationship="one_to_one")
        self.assertEqual(caught.exception.code, "DATA_PANEL_KEY_NOT_UNIQUE")
        self.assertEqual(caught.exception.details["duplicate_rows"], 2)
        self.assertEqual(len(duplicate), 49)

    def test_pyfixest_recovers_known_slope_and_nonzero_cluster_variance(self):
        import pyfixest as pf

        frame = load_panel()
        result = pf.feols("y ~ x | unit_id + year", frame, vcov={"CRV1": "unit_id"}, ssc=pf.ssc(k_adj=False, G_adj=False))
        self.assertEqual(result._N, 48)
        self.assertAlmostEqual(float(result.coef()["x"]), TRUTH, places=11)
        self.assertGreater(float(result.se()["x"]), 0.1)
        self.assertAlmostEqual(float(result.se()["x"]) ** 2, CR0_VARIANCE, places=11)

    def test_linearmodels_matches_analytic_coefficient_and_cr0_variance(self):
        from linearmodels.panel import PanelOLS

        frame = load_panel().set_index(KEYS)
        result = PanelOLS(frame["y"], frame[["x"]], entity_effects=True, time_effects=True).fit(
            cov_type="clustered", cluster_entity=True, debiased=False, auto_df=False, count_effects=False, group_debias=False
        )
        self.assertEqual(int(result.nobs), 48)
        self.assertAlmostEqual(float(result.params["x"]), TRUTH, places=11)
        self.assertAlmostEqual(float(result.cov.loc["x", "x"]), CR0_VARIANCE, places=11)

    def test_explicit_fixed_effect_dummy_ols_matches_the_analytic_reference(self):
        result = dummy_model(load_panel())
        self.assertAlmostEqual(float(result.params["x"]), TRUTH, places=11)
        self.assertAlmostEqual(float(result.cov_params().loc["x", "x"]), CR0_VARIANCE, places=11)
        self.assertGreater(float(result.resid.pow(2).sum()), 1)

    def test_omitting_fixed_effects_is_distinguishable_from_the_reference(self):
        frame = load_panel()
        pooled = sm.OLS(frame["y"], sm.add_constant(frame[["x"]], has_constant="add")).fit()
        self.assertGreater(abs(float(pooled.params["x"]) - TRUTH), 0.2)

    def test_same_size_wrong_pairing_is_distinguishable_from_the_reference(self):
        predictors, outcomes = load_tables()
        units = sorted(predictors["unit_id"].unique())
        wrong_outcomes = outcomes[outcomes["unit_id"].isin(units)].copy()
        wrong_outcomes["unit_id"] = wrong_outcomes["unit_id"].map(dict(zip(units, reversed(units))))
        wrong = checked_merge(predictors, wrong_outcomes, KEYS, relationship="one_to_one")
        self.assertEqual(len(wrong), 48)  # 同样行数并不能证明实体配对正确。
        self.assertAlmostEqual(float(dummy_model(wrong).params["x"]), -TRUTH, places=11)

    def test_saved_result_retains_numeric_and_sample_evidence(self):
        import pyfixest as pf

        frame = load_panel()
        result = pf.feols("y ~ x | unit_id + year", frame, vcov={"CRV1": "unit_id"}, ssc=pf.ssc(k_adj=False, G_adj=False))
        with tempfile.TemporaryDirectory() as directory:
            record = save_result(result, Path(directory) / "result.json", data=frame, label="公开合成基线")
        self.assertEqual(record["nobs"], 48)
        self.assertEqual(record["fixed_effects"], ["unit_id", "year"])
        self.assertEqual(record["clusters"]["counts"], {"unit_id": 8})
        self.assertEqual(record["coefficients"]["names"], ["x"])
        self.assertAlmostEqual(record["coefficients"]["estimate"][0], TRUTH, places=11)
        self.assertAlmostEqual(record["vcov"]["matrix"][0][0], CR0_VARIANCE, places=11)
        self.assertAlmostEqual(record["coefficients"]["std_error"][0], math.sqrt(CR0_VARIANCE), places=11)
        self.assertEqual(record["sample"]["mask"], [True] * 48)
        np.testing.assert_allclose(record["vcov"]["matrix"], result._vcov, rtol=1e-12, atol=1e-12)


if __name__ == "__main__":
    unittest.main()
