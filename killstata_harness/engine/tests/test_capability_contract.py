import unittest
import tempfile
from copy import deepcopy
from pathlib import Path

from pydantic import BaseModel

from killstata_econometrics_engine.registry import METHODS, describe_method
from killstata_econometrics_engine.result_models import OutputContractError, output_schema_for, validate_method_payload


class CapabilityContractTests(unittest.TestCase):
    def test_every_registered_method_exports_one_complete_python_descriptor(self):
        required = {
            "tool_id",
            "name",
            "description",
            "input_schema",
            "accepted_input_aliases",
            "output_schema",
            "permission",
            "category",
            "executor",
        }
        for spec in METHODS.values():
            descriptor = spec.to_descriptor()
            self.assertEqual(set(descriptor), required)
            self.assertEqual(descriptor["tool_id"], spec.method_id)
            self.assertEqual(descriptor["executor"], "python")
            self.assertIsInstance(descriptor["input_schema"], dict)
            self.assertEqual(descriptor["input_schema"], spec.input_schema)
            self.assertEqual(descriptor["output_schema"], spec.output_schema)
            self.assertIsInstance(spec.input_model, type)
            self.assertTrue(issubclass(spec.input_model, BaseModel))

    def test_permission_values_are_explicit_and_conservative(self):
        allowed_effects = {"read_only", "writes_state", "writes_files", "external"}
        for spec in METHODS.values():
            permission = spec.to_descriptor()["permission"]
            self.assertIn(permission["effect"], allowed_effects)
            self.assertIsInstance(permission["destructive"], bool)
            self.assertIsInstance(permission["parallel_safe"], bool)
            self.assertIsInstance(permission["requires_confirmation"], bool)

    def test_file_producing_diagnostics_and_data_methods_are_not_advertised_as_read_only(self):
        for method_id in (
            "iv_test",
            "psm_construction",
            "psm_visualize",
            "econometrics_recommend",
            "data_import",
            "data_preprocess",
            "composite_evaluation",
        ):
            with self.subTest(method_id=method_id):
                permission = METHODS[method_id].to_descriptor()["permission"]
                self.assertEqual(permission["effect"], "writes_files")
                self.assertFalse(permission["parallel_safe"])

    def test_describe_exposes_the_same_descriptor_without_a_second_schema(self):
        spec = METHODS["ols_regression"]
        described = describe_method(spec.method_id)
        descriptor = spec.to_descriptor()
        for key in descriptor:
            self.assertEqual(described[key], descriptor[key])

    def test_method_output_schemas_require_method_specific_result_evidence(self):
        ols_payload = METHODS["ols_regression"].output_schema["properties"]["payload"]
        iv_payload = METHODS["iv_test"].output_schema["properties"]["payload"]

        self.assertTrue({"success", "method", "rowsUsed", "coefficients", "primary", "resultPath"}.issubset(ols_payload["required"]))
        self.assertTrue({"weakInstrument", "endogeneity", "overIdentification", "verdict"}.issubset(iv_payload["required"]))
        self.assertNotEqual(ols_payload["required"], iv_payload["required"])
        self.assertEqual(ols_payload["properties"]["coefficients"]["items"]["properties"]["estimate"]["type"], "number")
        self.assertEqual(ols_payload["properties"]["primary"]["properties"]["estimate"]["type"], "number")
        self.assertTrue({"firstStageStatistic", "firstStageStatisticDistribution", "criterion"}.issubset(iv_payload["properties"]["weakInstrument"]["required"]))

    def test_method_output_validator_rejects_empty_nested_iv_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "results.json").write_text("{}", encoding="utf-8")
            (root / "tests.csv").write_text("test\n", encoding="utf-8")
            payload = {
                "success": True,
                "method": "iv_test",
                "rowsUsed": 20,
                "weakInstrument": {},
                "endogeneity": {
                    "durbin": {"stat": None, "pValue": None, "df": None},
                    "wuHausman": {"stat": None, "pValue": None, "df": None},
                    "wooldridgeRegression": {"stat": None, "pValue": None, "df": None},
                    "primaryTest": "durbin",
                    "alpha": 0.05,
                    "endogenous": None,
                },
                "overIdentification": {
                    "applicable": False,
                    "reason": "just identified",
                    "sargan": {"stat": None, "pValue": None, "df": None},
                    "wooldridgeOverid": {"stat": None, "pValue": None, "df": None},
                    "primaryTest": None,
                    "alpha": 0.05,
                    "instrumentsRejected": None,
                },
                "comparison": {"olsEstimate": 1.0, "olsStdError": 0.1, "ivEstimate": 1.1, "ivStdError": 0.2},
                "verdict": "completed",
                "resultPath": str(root / "results.json"),
                "testsPath": str(root / "tests.csv"),
            }

            with self.assertRaises(OutputContractError) as caught:
                validate_method_payload("iv_test", payload, str(root))

        self.assertEqual(caught.exception.issues, [{"field": "weakInstrument", "code": "invalid_type_or_value"}])

    def test_hdfe_output_schema_requires_confidence_intervals_in_each_inference_entry(self):
        schema = output_schema_for("hdfe_regression")["properties"]["payload"]["properties"]
        for coefficient in (schema["coefficients"]["items"], schema["primary"]):
            self.assertTrue({"confLow", "confHigh"}.issubset(coefficient["required"]))
            for endpoint in ("confLow", "confHigh"):
                self.assertEqual(coefficient["properties"][endpoint], {"type": "number"})

    def test_hdfe_rejects_missing_or_nonfinite_intervals_without_artifact_failures_masking_them(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("results.json", "coefficients.csv"):
                (root / name).write_text("fixture", encoding="utf-8")
            coefficient = {
                "term": "x", "estimate": 1.0, "stdError": 0.1, "pValue": 0.01,
                "confLow": 0.8, "confHigh": 1.2,
            }
            payload = {
                "success": True, "method": "hdfe_regression", "rowsUsed": 20,
                "coefficients": [dict(coefficient), {**coefficient, "term": "z"}],
                "primary": dict(coefficient),
                "resultPath": str(root / "results.json"),
                "coefficientsPath": str(root / "coefficients.csv"),
            }
            validate_method_payload("hdfe_regression", payload, str(root))
            missing = object()
            for location in ("primary", 0, 1):
                for endpoint in ("confLow", "confHigh"):
                    for invalid in (missing, None, float("nan"), float("inf"), -float("inf"), True, "0.8"):
                        with self.subTest(location=location, endpoint=endpoint, invalid=invalid):
                            altered = deepcopy(payload)
                            field = "primary" if location == "primary" else "coefficients"
                            entry = altered[field] if field == "primary" else altered[field][location]
                            if invalid is missing:
                                entry.pop(endpoint)
                            else:
                                entry[endpoint] = invalid
                            with self.assertRaises(OutputContractError) as caught:
                                validate_method_payload("hdfe_regression", altered, str(root))
                            self.assertEqual(caught.exception.issues, [{"field": field, "code": "invalid_type_or_value"}])

    def test_hdfe_ci_contract_preserves_methods_and_diagnostics_without_inference(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("results.json", "propensity.csv"):
                (root / name).write_text("fixture", encoding="utf-8")
            validate_method_payload("data_import", {
                "success": True, "action": "healthcheck", "status": "ready", "engine": "pandas", "message": "ready",
            }, str(root))
            validate_method_payload("data_preprocess", {
                "success": True, "method": "filter", "rows_before": 20, "rows_after": 10,
                "columns_before": 3, "columns_after": 3,
            }, str(root))
            validate_method_payload("psm_construction", {
                "success": True, "method": "psm_construction", "rowsUsed": 20,
                "scoreMin": 0.2, "scoreMax": 0.8,
                "resultPath": str(root / "results.json"), "propensityScoresPath": str(root / "propensity.csv"),
            }, str(root))

    def test_method_output_validator_rejects_empty_panel_and_fuzzy_rdd_nested_results(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "results.json").write_text("{}", encoding="utf-8")
            (root / "coefficients.csv").write_text("term\n", encoding="utf-8")

            panel_payload = {
                "success": True,
                "method": "panel_random_effects",
                "rowsUsed": 20,
                "randomEffects": {"coefficients": [{"term": "x"}]},
                "fixedEffects": {"coefficients": [{"term": "x"}]},
                "hausman": {"statistic": 1.0},
                "recommendation": {"preferred": "random_effects"},
                "resultPath": str(root / "results.json"),
                "coefficientsPath": str(root / "coefficients.csv"),
            }
            for field_name in ("randomEffects", "fixedEffects", "hausman", "recommendation"):
                with self.subTest(method_id="panel_random_effects", field_name=field_name):
                    with self.assertRaises(OutputContractError) as caught:
                        validate_method_payload(
                            "panel_random_effects",
                            {**panel_payload, field_name: {}},
                            str(root),
                        )
                    self.assertEqual(caught.exception.issues, [{
                        "field": field_name,
                        "code": "invalid_type_or_value",
                    }])

            rdd_row = {"estimate": 1.0, "stdError": 0.1, "pValue": 0.01, "confLow": 0.8, "confHigh": 1.2}
            fuzzy_payload = {
                "success": True,
                "method": "rdd_fuzzy",
                "rowsUsed": 20,
                "conventional": dict(rdd_row),
                "biasCorrected": dict(rdd_row),
                "robust": dict(rdd_row),
                "bandwidth": {"h": 1.0, "b": 1.0},
                "nEffective": {"left": 10, "right": 10},
                "firstStage": {"primary": dict(rdd_row)},
                "primary": dict(rdd_row),
                "resultPath": str(root / "results.json"),
                "coefficientsPath": str(root / "coefficients.csv"),
            }
            with self.assertRaises(OutputContractError) as caught:
                validate_method_payload("rdd_fuzzy", {**fuzzy_payload, "firstStage": {}}, str(root))
            self.assertEqual(caught.exception.issues, [{
                "field": "firstStage",
                "code": "invalid_type_or_value",
            }])

    def test_artifact_references_must_resolve_inside_managed_output_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output_dir = root / "output"
            output_dir.mkdir()
            inside_coefficients = output_dir / "coefficients.csv"
            inside_coefficients.write_text("term\n", encoding="utf-8")
            outside = root / "outside.txt"
            outside.write_text("outside", encoding="utf-8")
            external_link = output_dir / "external-link.txt"
            external_link.symlink_to(outside)

            references = {
                "absolute_external_file": str(outside),
                "path_traversal": str(Path("..") / outside.name),
                "external_symlink": str(external_link),
            }
            base_payload = {
                "success": True,
                "method": "ols_regression",
                "rowsUsed": 5,
                "coefficients": [{"term": "x", "estimate": 1.0, "stdError": 0.1, "pValue": 0.01}],
                "primary": {"term": "x", "estimate": 1.0, "stdError": 0.1, "pValue": 0.01},
                "coefficientsPath": str(inside_coefficients),
            }
            for case, reference in references.items():
                with self.subTest(case=case):
                    with self.assertRaises(OutputContractError) as caught:
                        validate_method_payload(
                            "ols_regression",
                            {**base_payload, "resultPath": reference},
                            str(output_dir),
                        )
                    self.assertEqual(caught.exception.issues, [{
                        "field": "resultPath",
                        "code": "artifact_outside_output_dir",
                    }])

    def test_composite_output_contract_distinguishes_global_and_group_weights(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("scores.parquet", "weights.csv", "results.json"):
                (root / name).write_text("verified fixture", encoding="utf-8")
            common = {
                "success": True,
                "method": "entropy_weight",
                "rowsUsed": 6,
                "scoresPath": str(root / "scores.parquet"),
                "weightsPath": str(root / "weights.csv"),
                "resultPath": str(root / "results.json"),
            }

            with self.assertRaises(OutputContractError) as caught:
                validate_method_payload("composite_evaluation", {
                    **common,
                    "scope": "global",
                    "weights": [],
                    "groupWeights": None,
                }, str(root))
            self.assertEqual(caught.exception.issues, [{"field": "weights", "code": "global_weights_required"}])

            validate_method_payload("composite_evaluation", {
                **common,
                "scope": "by_group",
                "weights": [],
                "groupWeights": {
                    "year=2020": [{"column": "benefit", "weight": 0.4}, {"column": "cost", "weight": 0.6}],
                    "year=2021": [{"column": "benefit", "weight": 0.7}, {"column": "cost", "weight": 0.3}],
                },
            }, str(root))

    def test_composite_output_schema_exposes_conditional_global_and_group_weights(self):
        payload_schema = output_schema_for("composite_evaluation")["properties"]["payload"]
        self.assertEqual(payload_schema["properties"]["scope"]["enum"], ["global", "by_group"])
        by_scope = {
            clause["if"]["properties"]["scope"]["const"]: clause["then"]["properties"]
            for clause in payload_schema["allOf"]
        }
        self.assertEqual(by_scope["global"]["weights"]["minItems"], 1)
        self.assertEqual(by_scope["global"]["groupWeights"]["type"], "null")
        self.assertEqual(by_scope["by_group"]["weights"]["maxItems"], 0)
        self.assertEqual(by_scope["by_group"]["groupWeights"]["type"], "object")
        self.assertEqual(
            payload_schema["properties"]["groupWeights"]["anyOf"][0]["additionalProperties"],
            {"type": "array", "minItems": 1, "items": {
                "type": "object",
                "required": ["column", "weight"],
                "properties": {"column": {"type": "string", "minLength": 1}, "weight": {"type": "number", "minimum": 0}},
            }},
        )


if __name__ == "__main__":
    unittest.main()
