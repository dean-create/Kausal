import tempfile
import unittest
from pathlib import Path

import pandas as pd

from killstata_econometrics_engine.preflight import preflight_method
from killstata_econometrics_engine.diagnosis import diagnose_dataframe


class PreflightTests(unittest.TestCase):
    def test_preflight_fingerprint_matches_the_current_table_content(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "current.csv"
            frame = pd.DataFrame({"outcome": [1.0, 2.0, 3.0], "predictor": [2.0, 1.0, 4.0]})
            frame.to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )
            diagnosis = diagnose_dataframe(frame, dataset_id="ds", stage_id="stage_000")

            self.assertEqual(result.data_fingerprint, diagnosis.data_fingerprint)

    def test_wls_weight_column_is_not_treated_as_a_model_regressor(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "wls_weight_correlated_with_predictor.csv"
            pd.DataFrame({
                "outcome": [0.0, 1.0, 4.0, 9.0, 16.0],
                "predictor": [0.0, 1.0, 2.0, 3.0, 4.0],
                "precision_weight": [1.0, 2.0, 3.0, 4.0, 5.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "wls_regression",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "predictor",
                    "weightsVar": "precision_weight",
                    "covariates": [],
                },
            )

            self.assertTrue(result.executable, result)
            self.assertFalse(any(issue.code == "DESIGN_MATRIX_RANK_DEFICIENT" for issue in result.issues))

    def test_perfectly_predicted_outcome_does_not_make_ols_design_matrix_rank_deficient(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "perfect_fit.csv"
            pd.DataFrame({
                "outcome": [1.0, 3.0, 5.0, 7.0],
                "predictor": [0.0, 1.0, 2.0, 3.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )

            self.assertTrue(result.executable, result)
            self.assertFalse(any(issue.code == "DESIGN_MATRIX_RANK_DEFICIENT" for issue in result.issues))

    def test_wls_zero_weight_requires_user_decision_before_estimation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "zero_wls_weight.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0],
                "predictor": [0.0, 1.0, 2.0, 3.0],
                "precision_weight": [1.0, 0.0, 2.0, 3.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "wls_regression",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "predictor",
                    "weightsVar": "precision_weight",
                    "covariates": [],
                },
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "WLS_WEIGHT_NOT_POSITIVE" for issue in result.issues))
            self.assertTrue(result.repair_plan)
            self.assertTrue(all(repair.requires_confirmation for repair in result.repair_plan))
            issue_by_code = {issue.code: issue for issue in result.issues}
            for repair in result.repair_plan:
                self.assertIn(repair.issue_code, issue_by_code)
                self.assertEqual(repair.evidence, issue_by_code[repair.issue_code].evidence)
            repair = result.repair_plan[0]
            self.assertEqual(repair.affected_columns, ["precision_weight"])
            self.assertEqual(repair.row_impact, {
                "missingRows": 0,
                "nonfiniteRows": 0,
                "nonpositiveRows": 1,
            })

    def test_preflight_returns_a_user_decision_for_an_empty_dataset(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "empty.csv"
            pd.DataFrame({"outcome": [None, None], "predictor": [None, None]}).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DATA_NO_USABLE_ROWS" for issue in result.issues))
            self.assertTrue(all(repair.requires_confirmation for repair in result.repair_plan))

    def test_preflight_requires_a_user_decision_when_model_variables_have_no_complete_cases(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "no_complete_cases.csv"
            pd.DataFrame({
                "outcome": [1.0, None, 3.0],
                "predictor": [None, 2.0, None],
            }).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DATA_NO_USABLE_CASES" for issue in result.issues))
            self.assertTrue(any(repair.semantic_impact == "sample" for repair in result.repair_plan))
            self.assertFalse(any(
                repair.operation is not None and repair.operation.method_id == "listwise_deletion"
                for repair in result.repair_plan
            ))

    def test_partial_missingness_requires_an_exact_user_approved_complete_case_operation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "partial_missing_cases.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
                "predictor": [0.0, 1.0, 0.0, 1.0, 2.0, 3.0],
                "control": [3.0, 1.0, None, 4.0, None, 2.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": ["control"]},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "DATA_INCOMPLETE_SAMPLE"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence, {
                "columns": ["outcome", "predictor", "control"],
                "beforeRows": 6,
                "completeRows": 4,
                "droppedRows": 2,
                "missingCounts": {"control": 2},
            })
            repair = next((item for item in result.repair_plan if item.issue_code == "DATA_INCOMPLETE_SAMPLE"), None)
            self.assertIsNotNone(repair, result.repair_plan)
            self.assertEqual(repair.semantic_impact, "sample")
            self.assertTrue(repair.requires_confirmation)
            self.assertEqual(repair.affected_columns, ["outcome", "predictor", "control"])
            self.assertEqual(repair.row_impact, {"beforeRows": 6, "completeRows": 4, "droppedRows": 2})
            self.assertEqual(repair.operation.model_dump(mode="json"), {
                "tool_id": "data_preprocess",
                "method_id": "listwise_deletion",
                "arguments": {"method": "listwise_deletion", "columns": ["outcome", "predictor", "control"]},
                "required_user_fields": [],
            })

    def test_logit_and_probit_require_a_binary_zero_one_outcome(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "continuous_binary_model_outcome.csv"
            pd.DataFrame({
                "outcome": [1.2, 2.4, 3.6, 4.8],
                "predictor": [0.0, 1.0, 2.0, 3.0],
            }).to_csv(path, index=False)

            for method_id in ("logit_regression", "probit_regression"):
                with self.subTest(method_id=method_id):
                    result = preflight_method(
                        method_id,
                        str(path),
                        {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
                    )

                    self.assertFalse(result.executable, result)
                    self.assertEqual(result.status, "requires_user_decision")
                    issue = next((item for item in result.issues if item.code == "BINARY_OUTCOME_NOT_01"), None)
                    self.assertIsNotNone(issue, result.issues)
                    self.assertEqual(issue.evidence["column"], "outcome")
                    self.assertEqual(issue.evidence["observedValueCount"], 4)
                    self.assertTrue(result.repair_plan)
                    self.assertTrue(all(repair.requires_confirmation for repair in result.repair_plan))

    def test_negative_binomial_rejects_non_integer_nonnegative_outcomes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "continuous_nonnegative_outcome.csv"
            pd.DataFrame({
                "outcome": [0.5, 1.5, 2.0, 3.5],
                "predictor": [0.0, 1.0, 2.0, 3.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "negbin_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "COUNT_OUTCOME_NOT_INTEGER" for issue in result.issues))
            self.assertTrue(all(repair.requires_confirmation for repair in result.repair_plan))

    def test_panel_estimators_require_explicit_entity_and_time_roles(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "panel_keys.csv"
            pd.DataFrame({
                # Include variation beyond additive entity/time effects; this case tests
                # key-role validation, not a model whose outcome is fully absorbed.
                "outcome": [1.0, 2.0, 4.0, 4.0, 6.0, 7.0],
                "predictor": [0.0, 0.0, 1.0, 0.0, 1.0, 0.0],
                "unit": ["a", "a", "a", "b", "b", "b"],
                "period": [1, 2, 3, 1, 2, 3],
            }).to_csv(path, index=False)

            for method_id in ("panel_fe_regression", "panel_random_effects"):
                with self.subTest(method_id=method_id):
                    base = {
                        "dependentVar": "outcome",
                        "treatmentVar": "predictor",
                        "covariates": [],
                    }
                    missing_both = preflight_method(method_id, str(path), base)
                    self.assertFalse(missing_both.executable, missing_both)
                    self.assertEqual(missing_both.status, "requires_user_decision")
                    issue = next((item for item in missing_both.issues if item.code == "PANEL_KEYS_REQUIRED"), None)
                    self.assertIsNotNone(issue, missing_both.issues)
                    self.assertEqual(issue.evidence["missingKeys"], ["entityVar", "timeVar"])
                    self.assertTrue(missing_both.repair_plan)

                    missing_time = preflight_method(method_id, str(path), {**base, "entityVar": "unit"})
                    self.assertFalse(missing_time.executable, missing_time)
                    missing_issue = next((item for item in missing_time.issues if item.code == "PANEL_KEYS_REQUIRED"), None)
                    self.assertIsNotNone(missing_issue, missing_time.issues)
                    self.assertEqual(missing_issue.evidence["missingKeys"], ["timeVar"])

                    valid = preflight_method(method_id, str(path), {**base, "entityVar": "unit", "timeVar": "period"})
                    self.assertTrue(valid.executable, valid)

    def test_panel_estimators_require_complete_entity_and_time_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "panel_missing_key.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0],
                "predictor": [0.0, 1.0, 0.0, 1.0],
                "unit": ["a", None, "b", "b"],
                "period": [1, 1, 1, 2],
            }).to_csv(path, index=False)

            for method_id in ("panel_fe_regression", "panel_random_effects"):
                with self.subTest(method_id=method_id):
                    result = preflight_method(
                        method_id,
                        str(path),
                        {
                            "dependentVar": "outcome",
                            "treatmentVar": "predictor",
                            "entityVar": "unit",
                            "timeVar": "period",
                            "covariates": [],
                        },
                    )

                    self.assertFalse(result.executable, result)
                    self.assertEqual(result.status, "requires_user_decision")
                    issue = next((item for item in result.issues if item.code == "DATA_PANEL_KEY_MISSING"), None)
                    self.assertIsNotNone(issue, result.issues)
                    self.assertEqual(issue.evidence["entityVar"], "unit")
                    self.assertEqual(issue.evidence["missingEntityRows"], 1)
                    self.assertTrue(result.repair_plan)

    def test_panel_estimators_reject_duplicate_entity_time_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "panel_duplicate_key.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0],
                "predictor": [0.0, 1.0, 0.0, 1.0],
                "unit": ["a", "a", "b", "b"],
                "period": [1, 1, 1, 2],
            }).to_csv(path, index=False)

            result = preflight_method(
                "panel_fe_regression",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "predictor",
                    "entityVar": "unit",
                    "timeVar": "period",
                    "covariates": [],
                },
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "DATA_PANEL_KEY_NOT_UNIQUE"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence["duplicateRows"], 1)
            self.assertTrue(result.repair_plan)
            repair = next(option for option in result.repair_plan if option.repair_id == "confirm_panel_key")
            self.assertIsNone(repair.operation)
            self.assertIn("聚合", repair.description_zh)
            self.assertTrue(repair.requires_confirmation)

    def test_panel_fe_preflight_blocks_when_every_entity_has_only_one_period(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cross_section_mislabeled_as_panel.csv"
            pd.DataFrame({
                "entity": [f"unit-{index}" for index in range(8)],
                "year": list(range(2010, 2018)),
                "outcome": [float(index * 2 + 1) for index in range(8)],
                "treatment": [float(index) for index in range(8)],
            }).to_csv(path, index=False)

            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(issue.code == "PANEL_FE_NO_WITHIN_ENTITY_REPEATS" for issue in result.issues), result.issues)

    def test_panel_fe_preflight_blocks_fewer_than_two_entities(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "one_panel_entity.csv"
            pd.DataFrame({
                "entity": ["unit-a"] * 8,
                "year": list(range(2010, 2018)),
                "outcome": [float(index + 1) for index in range(8)],
                "treatment": [float(index % 2) for index in range(8)],
            }).to_csv(path, index=False)

            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(issue.code == "PANEL_FE_ENTITY_COUNT_INSUFFICIENT" for issue in result.issues), result.issues)

    def test_panel_fe_preflight_allows_a_four_level_outcome(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "concentrated_panel_outcome.csv"
            pd.DataFrame({
                "entity": ["a"] * 4 + ["b"] * 4,
                "year": list(range(2010, 2014)) * 2,
                "outcome": [1.0, 2.0, 3.0, 4.0, 2.0, 3.0, 4.0, 1.0],
                "treatment": [0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0],
            }).to_csv(path, index=False)

            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
            })

        self.assertTrue(result.executable, result)
        self.assertFalse(any(issue.code == "PANEL_FE_OUTCOME_CONSTANT" for issue in result.issues), result.issues)

    def test_panel_fe_preflight_blocks_a_treatment_absorbed_by_entity_effects(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "time_invariant_treatment.csv"
            rows = []
            entity_effects = {"a": 2.0, "b": 5.0, "c": 9.0, "d": 14.0}
            for entity_index, (entity, entity_effect) in enumerate(entity_effects.items()):
                for time_index, (year, time_effect) in enumerate(zip(range(2018, 2022), (0.0, 1.0, 3.0, 6.0))):
                    rows.append({
                        "entity": entity,
                        "year": year,
                        "outcome": entity_effect + time_effect + entity_index * time_index,
                        "treatment": float(entity in {"c", "d"}),
                    })
            pd.DataFrame(rows).to_csv(path, index=False)

            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
                "covariance": "unadjusted",
            })

        self.assertFalse(result.executable, result)
        self.assertEqual(result.status, "requires_user_decision")
        issue = next((issue for issue in result.issues if issue.code == "PANEL_FE_REGRESSOR_WITHIN_VARIATION_INSUFFICIENT"), None)
        self.assertIsNotNone(issue, result.issues)
        self.assertEqual(issue.evidence["columns"], ["treatment"])
        self.assertIn("数值", issue.summary_zh)
        repair = next((option for option in result.repair_plan if option.issue_code == issue.code), None)
        self.assertIsNotNone(repair, result.repair_plan)
        self.assertIsNone(repair.operation)
        self.assertTrue(repair.requires_confirmation)

    def test_panel_fe_preflight_blocks_an_outcome_absorbed_by_both_fixed_effects(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "outcome_absorbed_by_fixed_effects.csv"
            entity_effects = {"a": 2.0, "b": 5.0, "c": 9.0, "d": 14.0}
            time_effects = (0.0, 1.0, 3.0, 6.0)
            rows = []
            for entity_index, (entity, entity_effect) in enumerate(entity_effects.items()):
                for time_index, (year, time_effect) in enumerate(zip(range(2018, 2022), time_effects)):
                    rows.append({
                        "entity": entity,
                        "year": year,
                        "outcome": entity_effect + time_effect,
                        "treatment": float((entity_index + time_index) % 2),
                    })
            pd.DataFrame(rows).to_csv(path, index=False)

            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
                "covariance": "unadjusted",
            })

        self.assertFalse(result.executable, result)
        issue = next((issue for issue in result.issues if issue.code == "PANEL_FE_OUTCOME_WITHIN_VARIATION_INSUFFICIENT"), None)
        self.assertIsNotNone(issue, result.issues)
        self.assertEqual(issue.evidence["columns"], ["outcome"])
        self.assertIn("数值", issue.summary_zh)

    def test_panel_fe_preflight_blocks_within_variation_below_numeric_resolution(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "large_level_small_within_change.csv"
            rows = []
            for entity_index, entity in enumerate(("a", "b", "c", "d")):
                for time_index, year in enumerate(range(2018, 2022)):
                    rows.append({
                        "entity": entity,
                        "year": year,
                        "outcome": 3.0 * entity_index * time_index,
                        "treatment": 1e12 + entity_index * time_index * 0.5,
                    })
            pd.DataFrame(rows).to_csv(path, index=False)

            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
                "covariance": "unadjusted",
            })

        self.assertFalse(result.executable, result)
        issue = next((issue for issue in result.issues if issue.code == "PANEL_FE_REGRESSOR_WITHIN_VARIATION_INSUFFICIENT"), None)
        self.assertIsNotNone(issue, result.issues)
        self.assertIn("数值", issue.summary_zh)

    def test_panel_fe_preflight_blocks_a_constant_outcome(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "constant_panel_outcome.csv"
            pd.DataFrame({
                "entity": ["a"] * 4 + ["b"] * 4,
                "year": list(range(2010, 2014)) * 2,
                "outcome": [1.0] * 8,
                "treatment": [0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0],
            }).to_csv(path, index=False)
            result = preflight_method("panel_fe_regression", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "treatment",
                "entityVar": "entity",
                "timeVar": "year",
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(issue.code == "PANEL_FE_OUTCOME_CONSTANT" for issue in result.issues), result.issues)

    def test_binary_logit_outcome_and_continuous_nonnegative_poisson_outcome_remain_ready(self):
        with tempfile.TemporaryDirectory() as directory:
            logit_path = Path(directory) / "binary_logit.csv"
            pd.DataFrame({
                "outcome": [0, 1, 0, 1],
                "predictor": [0.0, 1.0, 2.0, 3.0],
            }).to_csv(logit_path, index=False)
            logit = preflight_method(
                "logit_regression",
                str(logit_path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )
            self.assertTrue(logit.executable, logit)

            poisson_path = Path(directory) / "continuous_nonnegative_poisson.csv"
            pd.DataFrame({
                "outcome": [0.2, 1.4, 3.1, 6.0],
                "predictor": [0.0, 1.0, 2.0, 3.0],
            }).to_csv(poisson_path, index=False)
            poisson = preflight_method(
                "poisson_regression",
                str(poisson_path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )
            self.assertTrue(poisson.executable, poisson)

    def test_poisson_negative_outcome_requires_a_user_decision_before_estimation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "negative_poisson_outcome.csv"
            pd.DataFrame({
                "outcome": [-1.0, 0.0, 1.0, 2.0],
                "predictor": [0.0, 1.0, 2.0, 3.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "poisson_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "POISSON_OUTCOME_NEGATIVE"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence["column"], "outcome")
            self.assertEqual(issue.evidence["negativeRows"], 1)
            self.assertTrue(result.repair_plan)
            self.assertTrue(all(repair.requires_confirmation for repair in result.repair_plan))

    def test_rdd_requires_a_user_decision_when_cluster_ids_are_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fuzzy_rdd_missing_cluster.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 1.5, 2.5, 2.0, 3.0],
                "score": [-3.0, -1.0, -0.5, 0.5, 1.0, 3.0],
                "takeup": [0.0, 0.0, 0.2, 0.8, 1.0, 1.0],
                "school": [1, 1, None, 2, 3, 3],
            }).to_csv(path, index=False)

            result = preflight_method(
                "rdd_fuzzy",
                str(path),
                {
                    "dependentVar": "outcome",
                    "runningVar": "score",
                    "fuzzyVar": "takeup",
                    "clusterVar": "school",
                    "cutoff": 0,
                },
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "RDD_CLUSTER_ID_MISSING" for issue in result.issues))
            self.assertTrue(result.repair_plan)

    def test_rdd_requires_numeric_outcome_and_running_variables(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rdd_text_outcome.csv"
            pd.DataFrame({
                "outcome": ["low", "medium", "high", "very high"],
                "score": [-2.0, -1.0, 1.0, 2.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "rdd_sharp",
                str(path),
                {"dependentVar": "outcome", "runningVar": "score", "cutoff": 0.0},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "DATA_NUMERIC_REQUIRED"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence["columns"], ["outcome"])
            self.assertTrue(result.repair_plan)

    def test_rdd_requires_observations_on_both_sides_of_the_declared_cutoff(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rdd_one_sided_support.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0],
                "score": [1.0, 2.0, 3.0, 4.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "rdd_sharp",
                str(path),
                {"dependentVar": "outcome", "runningVar": "score", "cutoff": 0.0},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "RDD_CUTOFF_SUPPORT_INCOMPLETE"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence["leftRows"], 0)
            self.assertEqual(issue.evidence["rightRows"], 4)
            self.assertTrue(result.repair_plan)

    def test_static_did_requires_complete_binary_group_column(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "staggered_panel.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 1.5, 2.5, 1.2, 2.2],
                "time": [2012, 2012, 2013, 2013, None, None],
                "did": [0, 1, 0, 1, 0, 1],
            }).to_csv(path, index=False)

            result = preflight_method(
                "did_static",
                str(path),
                {"dependentVar": "outcome", "groupVar": "time", "postVar": "did"},
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DID_GROUP_NOT_BINARY" for issue in result.issues))
            self.assertTrue(result.repair_plan)
            self.assertTrue(any("did" in repair.description_zh for repair in result.repair_plan))

    def test_static_did_requires_all_four_group_by_post_cells(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing_cell.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 1.5, 2.5],
                "treated": [0, 0, 1, 1],
                "post": [0, 1, 0, 0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "did_static",
                str(path),
                {"dependentVar": "outcome", "groupVar": "treated", "postVar": "post"},
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DID_TWO_BY_TWO_CELLS_INCOMPLETE" for issue in result.issues))
            self.assertTrue(result.repair_plan)

    def test_static_did_rejects_non_binary_post_column(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "invalid_post.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 1.5, 2.5],
                "treated": [0, 0, 1, 1],
                "post": [0, 1, 2, 1],
            }).to_csv(path, index=False)

            result = preflight_method(
                "did_static",
                str(path),
                {"dependentVar": "outcome", "groupVar": "treated", "postVar": "post"},
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DID_POST_NOT_BINARY" for issue in result.issues))
            self.assertTrue(result.repair_plan)

    def test_static_did_allows_complete_binary_two_by_two_design(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "complete_2x2.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 1.5, 2.5],
                "treated": [0, 0, 1, 1],
                "post": [0, 1, 0, 1],
            }).to_csv(path, index=False)

            result = preflight_method(
                "did_static",
                str(path),
                {"dependentVar": "outcome", "groupVar": "treated", "postVar": "post"},
            )

            self.assertTrue(result.executable, result)
            self.assertEqual(result.status, "ready")

    def test_event_study_preflight_requires_a_user_decision_for_missing_never_treated_cohort(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "staggered_panel.csv"
            rows = []
            for unit, cohort in (("a", 2012), ("b", 2013), ("c", None)):
                for year in (2011, 2012, 2013):
                    treated = int(cohort is not None and year >= cohort)
                    rows.append({
                        "unit": unit,
                        "year": year,
                        "cohort": cohort,
                        "treated": treated,
                        "outcome": float(year + treated),
                    })
            pd.DataFrame(rows).to_csv(path, index=False)

            result = preflight_method(
                "did_event_study_saturated",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "treated",
                    "entityVar": "unit",
                    "timeVar": "year",
                    "cohortVar": "cohort",
                    "clusterVar": "unit",
                    "covariates": [],
                },
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DATA_COHORT_MISSING" for issue in result.issues))
            self.assertTrue(result.repair_plan)

    def test_event_study_preflight_accepts_confirmed_zero_sentinel_only_when_treatment_matches(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "staggered_panel.csv"
            rows = []
            for unit, cohort in (("a", 2012), ("b", 2013), ("c", None)):
                for year in (2011, 2012, 2013):
                    treated = int(cohort is not None and year >= cohort)
                    rows.append({
                        "unit": unit,
                        "year": year,
                        "cohort": cohort,
                        "treated": treated,
                        "outcome": float(year + treated),
                    })
            frame = pd.DataFrame(rows)
            frame.to_csv(path, index=False)
            arguments = {
                "dependentVar": "outcome",
                "treatmentVar": "treated",
                "entityVar": "unit",
                "timeVar": "year",
                "cohortVar": "cohort",
                "clusterVar": "unit",
                "neverTreatedCohortValue": 0,
                "covariates": [],
            }

            ready = preflight_method("did_event_study_saturated", str(path), arguments)
            self.assertTrue(ready.executable, ready)
            self.assertEqual(ready.normalized_arguments["neverTreatedCohortValue"], 0)

            frame.loc[(frame["unit"] == "a") & (frame["year"] == 2012), "treated"] = 0
            frame.to_csv(path, index=False)
            inconsistent = preflight_method("did_event_study_saturated", str(path), arguments)
            self.assertFalse(inconsistent.executable)
            self.assertEqual(inconsistent.status, "requires_user_decision")
            self.assertTrue(any(issue.code == "DATA_TREATMENT_COHORT_MISMATCH" for issue in inconsistent.issues))

    def test_psm_preflight_requests_design_choice_for_repeated_analysis_units(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "panel.csv"
            pd.DataFrame({
                "region": ["a", "a", "b", "b"],
                "year": [2020, 2021, 2020, 2021],
                "outcome": [1.0, 2.0, 1.5, 2.5],
                "treated": [0, 1, 0, 1],
                "x": [3.0, 4.0, 5.0, 6.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "psm_matching",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "treated",
                    "analysisUnitVar": "region",
                    "preTreatmentAggregation": "not_applicable",
                    "covariates": ["x"],
                },
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(item.code == "DATA_ANALYSIS_UNIT_NOT_UNIQUE" for item in result.issues))
            self.assertTrue(result.repair_plan)
            self.assertEqual(list(Path(directory).glob("*")), [path])

    def test_psm_preflight_rejects_missing_analysis_unit_identifiers(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cross_section.csv"
            pd.DataFrame({
                "region": [None, "b", "c"],
                "outcome": [1.0, 2.0, 1.5],
                "treated": [0, 1, 0],
                "x": [3.0, 4.0, 5.0],
            }).to_csv(path, index=False)

            result = preflight_method(
                "psm_matching",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "treated",
                    "analysisUnitVar": "region",
                    "preTreatmentAggregation": "not_applicable",
                    "covariates": ["x"],
                },
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(item.code == "DATA_ANALYSIS_UNIT_MISSING" for item in result.issues))
            self.assertTrue(result.repair_plan)

    def test_psm_propensity_diagnostics_require_a_decision_before_dropping_missing_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "psm_diagnostic_missing_covariate.csv"
            pd.DataFrame({
                "unit": [f"u{index}" for index in range(8)],
                "treated": [0, 1, 0, 1, 0, 1, 0, 1],
                "x": [1.0, 2.0, None, 4.0, 5.0, 6.0, 7.0, 8.0],
            }).to_csv(path, index=False)

            for method_id in ("psm_construction", "psm_visualize"):
                with self.subTest(method_id=method_id):
                    result = preflight_method(method_id, str(path), {
                        "treatmentVar": "treated",
                        "analysisUnitVar": "unit",
                        "covariates": ["x"],
                    })

                    self.assertFalse(result.executable, result)
                    self.assertEqual(result.status, "requires_user_decision")
                    issue = next((item for item in result.issues if item.code == "DATA_INCOMPLETE_SAMPLE"), None)
                    self.assertIsNotNone(issue, result.issues)
                    self.assertEqual(issue.evidence["beforeRows"], 8)
                    self.assertEqual(issue.evidence["completeRows"], 7)
                    self.assertEqual(issue.evidence["droppedRows"], 1)
                    repair = next(option for option in result.repair_plan if option.issue_code == issue.code)
                    self.assertEqual(repair.operation.method_id, "listwise_deletion")
                    self.assertTrue(repair.requires_confirmation)

    def test_iv_diagnostic_requires_a_decision_before_dropping_missing_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "iv_diagnostic_missing_covariate.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
                "endogenous": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
                "instrument": [0.0, 1.0, 2.0, 3.0, 4.0, 5.0],
                "control": [2.0, None, 4.0, 5.0, 6.0, 7.0],
            }).to_csv(path, index=False)

            result = preflight_method("iv_test", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "endogenous",
                "instrumentVars": ["instrument"],
                "covariates": ["control"],
                "covariance": "robust",
            })

        self.assertFalse(result.executable, result)
        self.assertEqual(result.status, "requires_user_decision")
        issue = next((item for item in result.issues if item.code == "DATA_INCOMPLETE_SAMPLE"), None)
        self.assertIsNotNone(issue, result.issues)
        self.assertEqual(issue.evidence["beforeRows"], 6)
        self.assertEqual(issue.evidence["completeRows"], 5)
        self.assertEqual(issue.evidence["droppedRows"], 1)
        repair = next(option for option in result.repair_plan if option.issue_code == issue.code)
        self.assertEqual(repair.operation.method_id, "listwise_deletion")
        self.assertTrue(repair.requires_confirmation)

    def test_rank_failure_is_reported_without_writing_an_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.csv"
            pd.DataFrame({"y": [1.0, 2.0, 3.0], "x": [1.0, 2.0, 3.0], "z": [2.0, 4.0, 6.0]}).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "y", "treatmentVar": "x", "covariates": ["z"]},
            )

            self.assertFalse(result.executable)
            self.assertEqual(result.status, "requires_user_decision")
            self.assertTrue(any(item.code == "DESIGN_MATRIX_RANK_DEFICIENT" for item in result.issues))
            self.assertTrue(result.repair_plan)
            self.assertEqual(list(Path(directory).glob("*")), [path])

    def test_preflight_rejects_a_constant_model_regressor_even_when_it_is_the_only_regressor(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "constant_regressor.csv"
            pd.DataFrame({"outcome": [1.0, 3.0, 2.0, 5.0], "predictor": [1.0, 1.0, 1.0, 1.0]}).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "DATA_MODEL_VARIABLE_CONSTANT"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence["columns"], ["predictor"])
            self.assertTrue(result.repair_plan)

    def test_hdfe_preflight_rejects_constant_fixed_effect_dimension(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "constant_fixed_effect.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 5.0],
                "predictor": [0.0, 1.0, 2.0, 3.0],
                "unit": ["all", "all", "all", "all"],
            }).to_csv(path, index=False)

            result = preflight_method(
                "hdfe_regression",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "predictor",
                    "fixedEffects": ["unit"],
                    "covariates": [],
                },
            )

            self.assertFalse(result.executable, result)
            self.assertEqual(result.status, "requires_user_decision")
            issue = next((item for item in result.issues if item.code == "DATA_FIXED_EFFECT_NO_VARIATION"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertEqual(issue.evidence["columns"], ["unit"])
            self.assertTrue(result.repair_plan)

    def test_rank_failure_reports_auditable_exact_linear_relationship(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "composite_index_components.csv"
            frame = pd.DataFrame({
                "investment": [1.0, 2.0, 1.0, 3.0, 2.0, 4.0],
                "insurance": [1.0, 0.0, 2.0, 1.0, 3.0, 0.0],
                "bond": [0.0, 1.0, 0.0, 2.0, 1.0, 3.0],
                "support": [2.0, 1.0, 3.0, 0.0, 2.0, 1.0],
                "outcome": [4.0, 3.0, 5.0, 8.0, 4.0, 7.0],
            })
            frame["credit"] = frame[["investment", "insurance", "bond", "support"]].sum(axis=1)
            frame.to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {
                    "dependentVar": "outcome",
                    "treatmentVar": "credit",
                    "covariates": ["investment", "insurance", "bond", "support"],
                },
            )

            issue = next((item for item in result.issues if item.code == "DESIGN_MATRIX_RANK_DEFICIENT"), None)
            self.assertIsNotNone(issue, result.issues)
            self.assertIn("credit = investment + insurance + bond + support", issue.summary_zh)
            relation = issue.evidence["linearDependency"]
            self.assertEqual(relation["dependentColumn"], "credit")
            self.assertEqual(
                [term["column"] for term in relation["terms"]],
                ["investment", "insurance", "bond", "support"],
            )
            self.assertLessEqual(relation["maxAbsResidual"], 1e-10)

    def test_ready_preflight_preserves_normalized_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.csv"
            pd.DataFrame({"y": [1.0, 2.0, 3.0], "x": [0.0, 1.0, 0.0]}).to_csv(path, index=False)

            result = preflight_method(
                "ols_regression",
                str(path),
                {"dependentVar": "y", "treatmentVar": "x", "covariates": [], "covariance": "HC1"},
            )

            self.assertTrue(result.executable)
            self.assertEqual(result.status, "ready")
            self.assertEqual(result.normalized_arguments["covariance"], "HC1")

    def test_preflight_blocks_infinite_model_values_without_calling_them_rank_deficiency(self):
        cases = (
            ([0.0, 1.0, float("inf"), 2.0], 1, 0),
            ([0.0, 1.0, float("-inf"), 2.0], 0, 1),
            ([float("inf")] * 4, 4, 0),
        )
        for predictor, positive_rows, negative_rows in cases:
            with self.subTest(predictor=predictor), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "infinite_model_value.csv"
                pd.DataFrame({
                    "outcome": [1.0, 2.0, 3.0, 4.0],
                    "predictor": predictor,
                    "unselected_column": [float("inf")] * 4,
                }).to_csv(path, index=False)

                result = preflight_method(
                    "ols_regression",
                    str(path),
                    {"dependentVar": "outcome", "treatmentVar": "predictor", "covariates": []},
                )

                self.assertFalse(result.executable, result)
                self.assertEqual(result.status, "requires_user_decision")
                issue = next((item for item in result.issues if item.code == "DATA_SELECTED_NONFINITE_VALUES"), None)
                self.assertIsNotNone(issue, result.issues)
                self.assertEqual(issue.evidence, {
                    "columns": ["predictor"],
                    "counts": {"predictor": {"positiveInfinityRows": positive_rows, "negativeInfinityRows": negative_rows}},
                })
                self.assertFalse(any(item.code == "DESIGN_MATRIX_RANK_DEFICIENT" for item in result.issues))
                self.assertFalse(any(item.code == "DATA_MODEL_VARIABLE_CONSTANT" for item in result.issues))
                repair = next(item for item in result.repair_plan if item.issue_code == "DATA_SELECTED_NONFINITE_VALUES")
                self.assertTrue(repair.requires_confirmation)
                self.assertIsNone(repair.operation)
                self.assertEqual(repair.row_impact, {
                    "nonfiniteCountsByColumn": issue.evidence["counts"],
                })

    def test_nonfinite_blocker_does_not_hide_independent_wls_or_panel_key_issues(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            wls_path = root / "wls_multiple_blockers.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0],
                "predictor": [0.0, 1.0, float("inf"), 2.0],
                "weight": [1.0, 0.0, 2.0, 3.0],
            }).to_csv(wls_path, index=False)
            wls = preflight_method("wls_regression", str(wls_path), {
                "dependentVar": "outcome", "treatmentVar": "predictor", "weightsVar": "weight", "covariates": [],
            })
            wls_codes = {issue.code for issue in wls.issues}
            self.assertIn("DATA_SELECTED_NONFINITE_VALUES", wls_codes)
            self.assertIn("WLS_WEIGHT_NOT_POSITIVE", wls_codes)

            panel_path = root / "panel_multiple_blockers.csv"
            pd.DataFrame({
                "outcome": [1.0, 2.0, 3.0, 4.0],
                "predictor": [0.0, 1.0, float("inf"), 2.0],
                "unit": ["a", None, "b", "b"],
                "period": [1, 1, 1, 2],
            }).to_csv(panel_path, index=False)
            panel = preflight_method("panel_fe_regression", str(panel_path), {
                "dependentVar": "outcome", "treatmentVar": "predictor", "entityVar": "unit", "timeVar": "period", "covariates": [],
            })
            panel_codes = {issue.code for issue in panel.issues}
            self.assertIn("DATA_SELECTED_NONFINITE_VALUES", panel_codes)
            self.assertIn("DATA_PANEL_KEY_MISSING", panel_codes)

    def test_did2s_allows_negative_infinity_only_for_the_relative_time_sentinel(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_relative_time.csv"
            frame = pd.DataFrame({
                "outcome": [1.0, 2.0, 1.5, 2.5, 0.5, 1.5],
                "did": [0, 1, 0, 1, 0, 0],
                "unit": ["a", "a", "b", "b", "c", "c"],
                "year": [2010, 2011, 2010, 2011, 2010, 2011],
                "cohort": [2011, 2011, 2011, 2011, None, None],
                "relative_time": [-1.0, 0.0, -1.0, 0.0, float("-inf"), float("-inf")],
            })
            frame.to_csv(path, index=False)
            arguments = {
                "dependentVar": "outcome",
                "treatmentVar": "did",
                "entityVar": "unit",
                "timeVar": "year",
                "cohortVar": "cohort",
                "relativeTimeVar": "relative_time",
                "clusterVar": "unit",
                "referencePeriod": -1,
                "covariates": [],
            }

            valid = preflight_method("did2s", str(path), arguments)
            self.assertTrue(valid.executable, valid)
            self.assertFalse(any(issue.code == "DATA_SELECTED_NONFINITE_VALUES" for issue in valid.issues))

            frame["relative_time"] = [-1.0, 0.0, -1.0, 0.0, float("inf"), float("inf")]
            frame.to_csv(path, index=False)
            invalid = preflight_method("did2s", str(path), arguments)
            self.assertFalse(invalid.executable, invalid)
            issue = next((item for item in invalid.issues if item.code == "DATA_SELECTED_NONFINITE_VALUES"), None)
            self.assertIsNotNone(issue, invalid.issues)
            self.assertEqual(issue.evidence["counts"]["relative_time"]["positiveInfinityRows"], 2)

    def test_did2s_blocks_negative_infinity_when_the_entity_was_treated(self):
        valid = pd.DataFrame({
            "outcome": [1.0, 2.0, 1.5, 2.5, 0.5, 1.5],
            "did": [0, 1, 0, 1, 0, 0],
            "unit": ["a", "a", "b", "b", "c", "c"],
            "year": [2010, 2011, 2010, 2011, 2010, 2011],
            "cohort": [2011, 2011, 2011, 2011, None, None],
            "relative_time": [-1.0, 0.0, -1.0, 0.0, float("-inf"), float("-inf")],
        })
        arguments = {
            "dependentVar": "outcome",
            "treatmentVar": "did",
            "entityVar": "unit",
            "timeVar": "year",
            "cohortVar": "cohort",
            "relativeTimeVar": "relative_time",
            "clusterVar": "unit",
            "referencePeriod": -1,
            "covariates": [],
        }
        cases = (
            ("cohort_present", valid.assign(relative_time=[float("-inf"), 0.0, -1.0, 0.0, float("-inf"), float("-inf")] ), arguments),
            ("treated_sentinel", valid.assign(did=[0, 1, 0, 1, 1, 0]), arguments),
        )

        for label, frame, method_arguments in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "did2s_unverified_sentinel.csv"
                frame.to_csv(path, index=False)
                result = preflight_method("did2s", str(path), method_arguments)

                self.assertFalse(result.executable, result)
                issue = next((item for item in result.issues if item.code == "DID2S_NEVER_TREATED_SENTINEL_UNVERIFIED"), None)
                self.assertIsNotNone(issue, result.issues)
                self.assertTrue(result.repair_plan)
                self.assertTrue(all(repair.operation is None for repair in result.repair_plan if repair.issue_code == issue.code))

    def test_did2s_preflight_blocks_relative_time_that_disagrees_with_first_treatment(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 1.5, 2.5],
            "did": [0, 1, 0, 1],
            "unit": ["a", "a", "b", "b"],
            "year": [2010, 2011, 2010, 2011],
            "relative_time": [0.0, 0.0, -1.0, 0.0],
        })
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_misaligned_relative_time.csv"
            frame.to_csv(path, index=False)
            result = preflight_method("did2s", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "did",
                "entityVar": "unit",
                "timeVar": "year",
                "relativeTimeVar": "relative_time",
                "clusterVar": "unit",
                "referencePeriod": -1,
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(issue.code == "DID2S_RELATIVE_TIME_MISMATCH" for issue in result.issues), result.issues)

    def test_did2s_preflight_blocks_treatment_reversal_before_estimation(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 3.0, 1.5, 2.5, 3.5],
            "did": [0, 1, 0, 0, 1, 1],
            "unit": ["a", "a", "a", "b", "b", "b"],
            "year": [2010, 2011, 2012, 2010, 2011, 2012],
            "relative_time": [-1.0, 0.0, 1.0, -1.0, 0.0, 1.0],
        })
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_treatment_reversal.csv"
            frame.to_csv(path, index=False)
            result = preflight_method("did2s", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "did",
                "entityVar": "unit",
                "timeVar": "year",
                "relativeTimeVar": "relative_time",
                "clusterVar": "unit",
                "referencePeriod": -1,
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(issue.code == "DID2S_TREATMENT_NOT_ABSORBING" for issue in result.issues), result.issues)

    def test_did2s_preflight_requires_numeric_time(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 1.5, 2.5],
            "did": [0, 1, 0, 1],
            "unit": ["a", "a", "b", "b"],
            "year": ["FY2010", "FY2011", "FY2010", "FY2011"],
            "relative_time": [-1.0, 0.0, -1.0, 0.0],
            "cluster": ["a", "a", "b", "b"],
        })
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_non_numeric_time.csv"
            frame.to_csv(path, index=False)
            result = preflight_method("did2s", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "did",
                "entityVar": "unit",
                "timeVar": "year",
                "relativeTimeVar": "relative_time",
                "clusterVar": "cluster",
                "referencePeriod": -1,
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        issue = next((item for item in result.issues if item.code == "DATA_NUMERIC_REQUIRED"), None)
        self.assertIsNotNone(issue, result.issues)
        self.assertIn("year", issue.evidence["columns"])

    def test_did2s_preflight_requires_at_least_two_clusters(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 1.5, 2.5],
            "did": [0, 1, 0, 1],
            "unit": ["a", "a", "b", "b"],
            "year": [2010, 2011, 2010, 2011],
            "relative_time": [-1.0, 0.0, -1.0, 0.0],
            "cluster": ["one", "one", "one", "one"],
        })
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_single_cluster.csv"
            frame.to_csv(path, index=False)
            result = preflight_method("did2s", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "did",
                "entityVar": "unit",
                "timeVar": "year",
                "relativeTimeVar": "relative_time",
                "clusterVar": "cluster",
                "referencePeriod": -1,
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(item.code == "DID2S_CLUSTER_COUNT_INSUFFICIENT" for item in result.issues), result.issues)

    def test_did2s_preflight_requires_reference_period_in_relative_time_data(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 1.5, 2.5],
            "did": [0, 1, 0, 1],
            "unit": ["a", "a", "b", "b"],
            "year": [2010, 2011, 2010, 2011],
            "relative_time": [-1.0, 0.0, -1.0, 0.0],
            "cluster": ["a", "a", "b", "b"],
        })
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_missing_reference_period.csv"
            frame.to_csv(path, index=False)
            result = preflight_method("did2s", str(path), {
                "dependentVar": "outcome",
                "treatmentVar": "did",
                "entityVar": "unit",
                "timeVar": "year",
                "relativeTimeVar": "relative_time",
                "clusterVar": "cluster",
                "referencePeriod": -2,
                "covariates": [],
            })

        self.assertFalse(result.executable, result)
        self.assertTrue(any(item.code == "DID2S_REFERENCE_PERIOD_MISSING" for item in result.issues), result.issues)

    def test_did2s_preflight_verifies_relative_time_from_treatment_history_without_cohort_column(self):
        frame = pd.DataFrame({
            "outcome": [1.0, 2.0, 1.5, 2.5, 0.5, 1.5],
            "did": [0, 1, 0, 1, 0, 0],
            "unit": ["a", "a", "b", "b", "c", "c"],
            "year": [2010, 2011, 2010, 2011, 2010, 2011],
            "relative_time": [-1.0, 0.0, -1.0, 0.0, float("-inf"), float("-inf")],
        })
        arguments = {
            "dependentVar": "outcome",
            "treatmentVar": "did",
            "entityVar": "unit",
            "timeVar": "year",
            "relativeTimeVar": "relative_time",
            "clusterVar": "unit",
            "referencePeriod": -1,
            "covariates": [],
        }

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "did2s_without_cohort.csv"
            frame.to_csv(path, index=False)

            result = preflight_method("did2s", str(path), arguments)

        self.assertTrue(result.executable, result)
        self.assertEqual(result.status, "ready")
        self.assertFalse(any(issue.code.startswith("DID2S_") for issue in result.issues))


if __name__ == "__main__":
    unittest.main()
