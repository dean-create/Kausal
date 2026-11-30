import unittest
import warnings

import numpy as np
import pandas as pd

from killstata_econometrics_engine.diagnosis import diagnose_dataframe
from data_preprocess import build_data_readiness, build_quality_report


class DataReadinessFiniteFactsTests(unittest.TestCase):
    def test_unrelated_nonfinite_column_is_reported_without_blocking_other_methods(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 3.0, 4.0],
            "treatment": [0, 1, 0, 1],
            "unrelated_measure": [1.0, np.inf, -np.inf, np.nan],
        })

        readiness = build_data_readiness(frame)
        unrelated = next(column for column in readiness["columns"] if column["name"] == "unrelated_measure")

        self.assertEqual(unrelated["missingCount"], 1)
        self.assertEqual(unrelated["finiteCount"], 1)
        self.assertEqual(unrelated["nonFiniteCount"], 2)

        diagnosis = diagnose_dataframe(frame, dataset_id="ds_nonfinite", stage_id="stage_000")
        issue = next(issue for issue in diagnosis.issues if issue.code == "NONFINITE_VALUES")
        self.assertEqual(diagnosis.version, 2)
        self.assertEqual(issue.severity, "warning")
        self.assertEqual(issue.evidence, {"column": "unrelated_measure", "rows": 2})
        facts = {column.name: column for column in diagnosis.column_facts}
        self.assertEqual(facts["unrelated_measure"].data_type, "numeric")
        self.assertEqual(facts["unrelated_measure"].missing_count, 1)
        self.assertEqual(facts["unrelated_measure"].finite_count, 1)
        self.assertEqual(facts["unrelated_measure"].non_finite_count, 2)
        self.assertEqual(
            next(item.status for item in diagnosis.method_compatibility if item.method_id == "ols_regression"),
            "compatible",
        )

        _, quality = build_quality_report(frame)
        self.assertEqual(quality["status"], "warn")
        self.assertTrue(any("unrelated_measure" in warning and "非有限" in warning for warning in quality["warnings"]))

    def test_typed_diagnosis_preserves_exact_linear_dependency_evidence(self):
        frame = pd.DataFrame({
            "x": [0.0, 1.0, 0.0, 1.0],
            "x_copy": [0.0, 1.0, 0.0, 1.0],
            "outcome": [1.0, 3.0, 2.0, 5.0],
        })

        diagnosis = diagnose_dataframe(frame, dataset_id="ds_dependency", stage_id="stage_000")

        self.assertTrue(any(set(item.columns) == {"x", "x_copy"} for item in diagnosis.exact_linear_dependencies))

    def test_nonfinite_values_do_not_hide_finite_outliers_or_emit_runtime_warnings(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 3.0, 100.0, np.inf, -np.inf, np.nan],
        })

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            _, quality = build_quality_report(frame, outlier_threshold=1.0)

        self.assertEqual(caught, [])
        self.assertEqual(quality["status"], "warn")
        self.assertEqual(quality["outliers"]["flagged_columns"], [{"column": "outcome", "flagged_rows": 1}])


if __name__ == "__main__":
    unittest.main()
