"""公开研究 API 的契约验收；实现完成后添加，不采用 TDD。"""

import copy
import json
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd
from pydantic import create_model

from killstata_econometrics_engine import describe_method, execute_method
from killstata_econometrics_engine import protocol, registry
from killstata_econometrics_engine.errors import EngineError


FIXTURES = Path(__file__).parent / "fixtures"
CARD = FIXTURES / "card1995.csv"
ARGUMENTS = {"dependentVar": "lwage", "treatmentVar": "educ", "covariates": ["exper", "black"]}


class ResearchAPITests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.output = self.root / "results"

    def execute(self, method_id="ols_regression", *, data_path=CARD, arguments=None, output_dir=None):
        return execute_method(
            method_id,
            data_path=data_path,
            output_dir=self.output if output_dir is None else output_dir,
            arguments=copy.deepcopy(ARGUMENTS) if arguments is None else arguments,
        )

    def test_public_import_keeps_scientific_dependencies_lazy(self):
        result = subprocess.run([
            sys.executable, "-c",
            "import sys; "
            "from killstata_econometrics_engine import ("
            "describe_method, execute_method, EconometricResult, check_result_sanity, "
            "lag, lead, diff, pct_change, within_demean, standardize, winsorize, "
            "interact, industry_year_fe, bin_quantiles, rolling_stat, "
            "fit_ols, fit_fe, fit_iv_2sls, fit_did_twfe, fit_staggered_did, "
            "fit_rdd, fit_psm_aipw, fit_discrete_count, fit_panel, cluster_wald_f, dual_verify"
            "); "
            "from killstata_econometrics_engine import research; "
            "assert research.fit_ols is fit_ols and research.lag is lag; "
            "assert 'numpy' not in sys.modules; assert 'pandas' not in sys.modules",
        ], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_describe_is_the_existing_registry_descriptor(self):
        for item in registry.method_catalog():
            with self.subTest(method=item["method_id"]):
                self.assertEqual(describe_method(item["method_id"]), registry.describe_method(item["method_id"]))

    def test_invalid_method_ids_rejected_for_both_public_functions(self):
        for method_id in (True, False, "", " \n", None, 1, [], {}):
            for function in (describe_method, self.execute):
                with self.subTest(method_id=method_id, function=function.__name__):
                    with self.assertRaises(EngineError) as raised:
                        function(method_id)
                    self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(raised.exception.field, "method_id")
        self.assertFalse(self.output.exists())

    def test_unknown_method_preserves_registry_error(self):
        for function in (describe_method, self.execute):
            with self.assertRaises(EngineError) as raised:
                function("not_a_registered_method")
            self.assertEqual(raised.exception.code, "METHOD_NOT_FOUND")
            self.assertEqual(raised.exception.method_id, "not_a_registered_method")

    def test_card_ols_payload_and_hc1_match_independent_numpy(self):
        arguments = copy.deepcopy(ARGUMENTS)
        result = self.execute(" ols_regression ", data_path=str(CARD), arguments=arguments)
        self.assertEqual(arguments, ARGUMENTS)
        self.assertIsInstance(result, dict)
        self.assertNotIn("payload", result)
        self.assertNotIn("protocol_version", result)
        self.assertNotIn("schema_version", result)
        self.assertEqual(result, json.loads(Path(result["resultPath"]).read_text(encoding="utf-8")))
        self.assertTrue(Path(result["coefficientsPath"]).is_file())

        frame = pd.read_csv(CARD)
        columns = ["educ", "exper", "black"]
        self.assertFalse(frame[["lwage", *columns]].isna().any().any())
        x = np.column_stack([np.ones(len(frame)), frame[columns].to_numpy()])
        y = frame["lwage"].to_numpy()
        beta = np.linalg.lstsq(x, y, rcond=None)[0]
        residuals = y - x @ beta
        bread = np.linalg.inv(x.T @ x)
        meat = x.T @ (x * residuals[:, None] ** 2)
        covariance = bread @ meat @ bread * len(y) / (len(y) - x.shape[1])
        np.testing.assert_allclose([row["estimate"] for row in result["coefficients"]], beta, rtol=1e-10, atol=1e-10)
        np.testing.assert_allclose([row["stdError"] for row in result["coefficients"]], np.sqrt(np.diag(covariance)), rtol=1e-9, atol=1e-10)
        self.assertEqual(result["rowsInput"], len(frame))
        self.assertEqual(result["rowsUsed"], len(frame))
        self.assertEqual(result["droppedRows"], 0)
        self.assertEqual(result["covariance"], "HC1")

    def test_non_dict_arguments_rejected_before_handler(self):
        with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method") as handler:
            for arguments in (False, None, [], "{}", 1):
                with self.subTest(arguments=arguments):
                    with self.assertRaises(EngineError) as raised:
                        execute_method("ols_regression", data_path=CARD, output_dir=self.output, arguments=arguments)
                    self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(raised.exception.field, "arguments")
            handler.assert_not_called()

    def test_invalid_path_types_and_empty_paths_rejected(self):
        for field in ("data_path", "output_dir"):
            for value in (False, True, None, 1, "", "  ", b"data.csv", "bad\x00path"):
                with self.subTest(field=field, value=value):
                    paths = {"data_path": CARD, "output_dir": self.output, field: value}
                    with self.assertRaises(EngineError) as raised:
                        execute_method("ols_regression", arguments=ARGUMENTS, **paths)
                    self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(raised.exception.field, field)

    def test_missing_or_directory_input_and_file_output_rejected(self):
        for source in (self.root / "missing.csv", self.root):
            with self.assertRaises(EngineError) as raised:
                self.execute(data_path=source)
            self.assertEqual(raised.exception.code, "DATA_FILE_NOT_FOUND")
            self.assertEqual(raised.exception.field, "data_path")
        blocker = self.root / "file"
        blocker.write_text("keep", encoding="utf-8")
        for destination in (blocker, blocker / "child"):
            with self.assertRaises(EngineError) as raised:
                self.execute(output_dir=destination)
            self.assertEqual(raised.exception.field, "output_dir")
        self.assertEqual(blocker.read_text(encoding="utf-8"), "keep")
        self.assertFalse(self.output.exists())

    def test_invalid_schema_rejects_bad_types_unknown_fields_and_runtime_injection(self):
        with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method") as handler:
            for changes, field in (
                ({"dependentVar": True}, "dependentVar"),
                ({"covariates": [False]}, "covariates"),
                ({"covariance": "invented"}, "covariance"),
                ({"unexpected": "value"}, "unexpected"),
                ({"dependentVar": None}, "dependentVar"),
                ({"datasetId": "fake"}, "datasetId"),
            ):
                with self.subTest(changes=changes):
                    with self.assertRaises(EngineError) as raised:
                        self.execute(arguments={**ARGUMENTS, **changes})
                    self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(raised.exception.field, field)
                    self.assertTrue(raised.exception.details["validation_errors"])
            handler.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_missing_values_rejected_with_user_decisions_before_estimation(self):
        source = self.root / "missing.csv"
        frame = pd.read_csv(CARD)
        frame.loc[0, "educ"] = float("nan")
        frame.to_csv(source, index=False)
        before = source.read_bytes()
        with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method") as handler:
            with self.assertRaises(EngineError) as raised:
                self.execute(data_path=source)
            handler.assert_not_called()
        self.assertEqual(raised.exception.code, "DATA_INCOMPLETE_SAMPLE")
        preflight = raised.exception.details["preflight"]
        self.assertFalse(preflight["executable"])
        self.assertEqual(preflight["status"], "requires_user_decision")
        issue = next(item for item in preflight["issues"] if item["code"] == "DATA_INCOMPLETE_SAMPLE")
        self.assertEqual(issue["evidence"]["droppedRows"], 1)
        self.assertTrue(any(item["requires_confirmation"] and item["semantic_impact"] == "sample" for item in preflight["repair_plan"]))
        self.assertEqual(source.read_bytes(), before)
        self.assertFalse(self.output.exists())

    def test_preflight_and_estimator_share_stable_source_version(self):
        source = self.root / "source.csv"
        frame = pd.read_csv(CARD)
        frame.to_csv(source, index=False)
        real_preflight = protocol.preflight_method
        snapshots = []

        def change_original_after_preflight(method_id, path, arguments):
            result = real_preflight(method_id, path, arguments)
            snapshots.append(Path(path))
            changed = frame.copy()
            changed["lwage"] += 100
            changed.to_csv(source, index=False)
            return result

        with patch.object(protocol, "preflight_method", side_effect=change_original_after_preflight):
            result = self.execute(data_path=source)
        self.assertEqual(len(snapshots), 1)
        self.assertNotEqual(snapshots[0], source)
        self.assertFalse(snapshots[0].exists())
        self.assertAlmostEqual(result["outcomeMean"], frame["lwage"].mean(), places=10)
        self.assertAlmostEqual(pd.read_csv(source)["lwage"].mean(), frame["lwage"].mean() + 100, places=10)

    def test_invalid_method_outputs_rejected_by_shared_output_contract(self):
        for output in ({}, {"success": True, "method": "ols_regression", "message": "completed"}):
            with self.subTest(output=output):
                with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method", return_value=output):
                    with self.assertRaises(EngineError) as raised:
                        self.execute()
                self.assertEqual(raised.exception.code, "METHOD_OUTPUT_INVALID")
                self.assertTrue(raised.exception.details["schemaErrors"])
        self.assertFalse(self.output.exists())

    def test_backend_engine_error_fields_are_preserved(self):
        expected = EngineError("EXAMPLE_ERROR", "失败证据", retryable=True, method_id="ols_regression", field="covariance", details={"evidence": [1, 2]})
        with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method", side_effect=expected):
            with self.assertRaises(EngineError) as raised:
                self.execute()
        self.assertEqual(raised.exception.as_dict(), expected.as_dict())

    def test_required_runtime_is_derived_from_actual_model_not_method_name(self):
        original = registry.get_method("ols_regression")
        input_model = create_model("RequiredRuntimeArguments", __base__=original.input_model, datasetId=(str, ...))
        spec = replace(original, input_model=input_model, runtime_injected_fields=("datasetId",))
        with patch.dict(registry.METHODS, {"ols_regression": spec}):
            with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method") as handler:
                with self.assertRaises(EngineError) as raised:
                    self.execute()
                handler.assert_not_called()
        self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(raised.exception.field, "datasetId")
        self.assertEqual(raised.exception.details["validation_errors"][0]["type"], "missing")
        self.assertIn("runtime context", str(raised.exception))

    def test_optional_runtime_declaration_does_not_block_context_free_action(self):
        result = self.execute("data_import", arguments={"action": "healthcheck"})
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["engine"], "pandas")
        self.assertNotIn("datasetId", result)
        self.assertNotIn("stageId", result)

    def test_conditional_import_context_missing_rejected_without_placeholder_ids(self):
        for action in ("import", "profile", "export"):
            with self.subTest(action=action):
                with patch("killstata_econometrics_engine.runner_bridge.execute_registered_method") as handler:
                    with self.assertRaises(EngineError) as raised:
                        self.execute("data_import", arguments={"action": action})
                    handler.assert_not_called()
                self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
                self.assertIn("inputPath", str(raised.exception))
                self.assertIn("runtime context", str(raised.exception))
                self.assertTrue(raised.exception.details["validation_errors"])
        self.assertFalse(self.output.exists())

    def test_handler_runtime_requirement_rejected_even_when_schema_optional(self):
        self.assertFalse(registry.get_method("heterogeneity_runner").input_model.model_fields["expectedDataFingerprint"].is_required())
        arguments = {"methodFamily": "fe", "dependentVar": "lwage", "treatmentVar": "educ", "heterogeneityVars": ["black"]}
        with self.assertRaises(EngineError) as raised:
            self.execute("heterogeneity_runner", arguments=arguments)
        self.assertEqual(raised.exception.code, "DATA_FINGERPRINT_MISMATCH")
        self.assertEqual(raised.exception.field, "expectedDataFingerprint")
        self.assertIsNone(raised.exception.details["expected_data_fingerprint"])
        self.assertTrue(raised.exception.details["actual_data_fingerprint"].startswith("sha256:"))
        self.assertIn("runtime context", str(raised.exception))
        self.assertFalse(self.output.exists())

    def test_declared_runtime_cannot_be_supplied_via_arguments(self):
        for field in registry.get_method("heterogeneity_runner").runtime_injected_fields:
            with self.subTest(field=field):
                arguments = {"methodFamily": "fe", "dependentVar": "lwage", "treatmentVar": "educ", field: "fake"}
                with self.assertRaises(EngineError) as raised:
                    self.execute("heterogeneity_runner", arguments=arguments)
                self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
                self.assertEqual(raised.exception.field, field)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
