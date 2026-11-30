from __future__ import annotations

from copy import deepcopy
import math
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class CapabilityResult(BaseModel):
    """所有 Python 能力共享的结果 envelope；方法 payload 由具体 handler 填充。"""

    model_config = ConfigDict(extra="forbid", strict=True)

    success: bool
    method_id: str
    schema_version: int = Field(ge=1)
    payload: dict[str, Any] = Field(min_length=1)
    diagnostics: dict[str, Any] = Field(default_factory=dict)
    artifacts: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


_SUCCESS = {"type": "boolean", "const": True, "description": "方法必须明确返回 success=true。"}
_METHOD = {"type": "string", "minLength": 1}
_ROWS = {"type": "integer", "minimum": 1}
_STRING = {"type": "string", "minLength": 1}
_OBJECT = {"type": "object", "minProperties": 1}
_ARRAY = {"type": "array", "minItems": 1}
_NUMBER = {"type": "number"}
_NUMBER_OR_NULL = {"anyOf": [_NUMBER, {"type": "null"}]}
_WEIGHT_ENTRY = {
    "type": "object",
    "required": ["column", "weight"],
    "properties": {"column": _STRING, "weight": {"type": "number", "minimum": 0}},
}
_COEFFICIENTS = {
    "type": "array",
    "minItems": 1,
    "items": {
        "type": "object",
        "required": ["term", "estimate", "stdError", "pValue"],
        "properties": {
            "term": _STRING,
            "estimate": _NUMBER,
            "stdError": _NUMBER,
            "pValue": _NUMBER,
        },
    },
}
_REGRESSION_PRIMARY = {
    "type": "object",
    "required": ["term", "estimate", "stdError", "pValue"],
    "properties": {
        "term": _STRING,
        "estimate": _NUMBER,
        "stdError": _NUMBER,
        "pValue": _NUMBER,
    },
}
_RDD_PRIMARY = {
    "type": "object",
    "required": ["estimate", "stdError", "pValue", "confLow", "confHigh"],
    "properties": {
        "estimate": _NUMBER,
        "stdError": _NUMBER,
        "pValue": _NUMBER,
        "confLow": _NUMBER,
        "confHigh": _NUMBER,
    },
}

_TEST_TRIPLE = {
    "type": "object",
    "required": ["stat", "pValue", "df"],
    "properties": {
        "stat": _NUMBER_OR_NULL,
        "pValue": _NUMBER_OR_NULL,
        "df": {"anyOf": [{"type": "integer", "minimum": 1}, {"type": "null"}]},
    },
}
_IV_WEAK_DIAGNOSTIC = {
    "type": "object",
    "required": ["firstStageStatistic", "firstStageStatisticDistribution", "firstStagePValue", "partialRSquared", "threshold", "criterion", "weak"],
    "properties": {
        "firstStageStatistic": _NUMBER,
        "firstStageStatisticDistribution": _STRING,
        "firstStagePValue": _NUMBER,
        "partialRSquared": _NUMBER,
        "threshold": _NUMBER_OR_NULL,
        "criterion": _STRING,
        "weak": {"anyOf": [{"type": "boolean"}, {"type": "null"}]},
    },
}
_IV_ENDOGENEITY_DIAGNOSTIC = {
    "type": "object",
    "required": ["durbin", "wuHausman", "wooldridgeRegression", "primaryTest", "alpha", "endogenous"],
    "properties": {
        "durbin": _TEST_TRIPLE,
        "wuHausman": _TEST_TRIPLE,
        "wooldridgeRegression": _TEST_TRIPLE,
        "primaryTest": _STRING,
        "alpha": _NUMBER,
        "endogenous": {"anyOf": [{"type": "boolean"}, {"type": "null"}]},
    },
}
_IV_OVERIDENTIFICATION_DIAGNOSTIC = {
    "type": "object",
    "required": ["applicable", "reason", "sargan", "wooldridgeOverid", "primaryTest", "alpha", "instrumentsRejected"],
    "properties": {
        "applicable": {"type": "boolean"},
        "reason": {"anyOf": [_STRING, {"type": "null"}]},
        "sargan": _TEST_TRIPLE,
        "wooldridgeOverid": _TEST_TRIPLE,
        "primaryTest": {"anyOf": [_STRING, {"type": "null"}]},
        "alpha": _NUMBER,
        "instrumentsRejected": {"anyOf": [{"type": "boolean"}, {"type": "null"}]},
    },
}
_IV_COMPARISON = {
    "type": "object",
    "required": ["olsEstimate", "olsStdError", "ivEstimate", "ivStdError"],
    "properties": {
        "olsEstimate": _NUMBER,
        "olsStdError": _NUMBER,
        "ivEstimate": _NUMBER,
        "ivStdError": _NUMBER,
    },
}

_OUTPUT_FIELDS: dict[str, tuple[str, ...]] = {
    "ols_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "panel_fe_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "panel_random_effects": ("success", "method", "rowsUsed", "randomEffects", "fixedEffects", "hausman", "recommendation", "resultPath", "coefficientsPath"),
    "hdfe_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "iv_2sls": ("success", "method", "rowsUsed", "coefficients", "primary", "firstStageStatistic", "firstStageStatisticDistribution", "resultPath", "coefficientsPath"),
    "iv_test": ("success", "method", "rowsUsed", "weakInstrument", "endogeneity", "overIdentification", "comparison", "verdict", "resultPath", "testsPath"),
    "did_static": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "did2s": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "did_event_study_saturated": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "psm_construction": ("success", "method", "rowsUsed", "scoreMin", "scoreMax", "propensityScoresPath", "resultPath"),
    "psm_visualize": ("success", "method", "rowsUsed", "scoreMin", "scoreMax", "plotPath", "resultPath"),
    "psm_matching": ("success", "method", "rowsUsed", "att", "treatedCount", "controlCount", "matchedTreatedCount", "postMatchMaxAbsSmd", "resultPath"),
    "psm_ipw": ("success", "method", "rowsUsed", "ate", "treatmentEss", "controlEss", "weightedMaxAbsSmd", "resultPath"),
    "psm_regression": ("success", "method", "rowsUsed", "ate", "treatmentEss", "controlEss", "weightedMaxAbsSmd", "resultPath", "diagnostics_path", "output_path"),
    "psm_double_robust": ("success", "method", "rowsUsed", "ate", "treatmentEss", "controlEss", "weightedMaxAbsSmd", "resultPath", "diagnostics_path", "output_path"),
    "logit_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "probit_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "poisson_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "primaryIrr", "resultPath", "coefficientsPath"),
    "negbin_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "primaryIrr", "resultPath", "coefficientsPath"),
    "quantile_regression": ("success", "method", "rowsUsed", "fits", "primary", "treatmentPath", "resultPath", "coefficientsPath"),
    "rdd_sharp": ("success", "method", "rowsUsed", "conventional", "biasCorrected", "robust", "bandwidth", "nEffective", "primary", "resultPath", "coefficientsPath"),
    "rdd_fuzzy": ("success", "method", "rowsUsed", "conventional", "biasCorrected", "robust", "bandwidth", "nEffective", "firstStage", "primary", "resultPath", "coefficientsPath"),
    "multinomial_logit": ("success", "method", "rowsUsed", "coefficients", "treatmentPath", "primary", "primaryRrr", "resultPath", "coefficientsPath"),
    "robust_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "resultPath", "coefficientsPath"),
    "wls_regression": ("success", "method", "rowsUsed", "coefficients", "primary", "weightSummary", "resultPath", "coefficientsPath"),
    "data_preprocess": ("success", "method", "rows_before", "rows_after", "columns_before", "columns_after"),
    "composite_evaluation": ("success", "method", "rowsUsed", "scope", "weights", "groupWeights", "scoresPath", "weightsPath", "resultPath"),
    "data_import": ("success", "action"),
    "econometrics_recommend": ("success", "profile", "recommendation", "profilePath", "recommendationPath"),
    "heterogeneity_runner": ("success", "expected_specs", "specs", "output_dir"),
}

_OUTPUT_TYPES: dict[str, dict[str, Any]] = {
    "success": _SUCCESS,
    "method": _METHOD,
    "action": _STRING,
    "rowsUsed": _ROWS,
    "rows_before": {"type": "integer", "minimum": 0},
    "rows_after": {"type": "integer", "minimum": 0},
    "columns_before": {"type": "integer", "minimum": 0},
    "columns_after": {"type": "integer", "minimum": 0},
    "coefficients": _COEFFICIENTS,
    "primary": _OBJECT,
    "resultPath": _STRING,
    "coefficientsPath": _STRING,
    "firstStageStatistic": _NUMBER,
    "firstStageStatisticDistribution": _STRING,
    "weakInstrument": _OBJECT,
    "endogeneity": _OBJECT,
    "overIdentification": _OBJECT,
    "comparison": _OBJECT,
    "verdict": _STRING,
    "testsPath": _STRING,
    "randomEffects": _OBJECT,
    "fixedEffects": _OBJECT,
    "hausman": _OBJECT,
    "recommendation": _OBJECT,
    "scoreMin": {"type": "number"},
    "scoreMax": {"type": "number"},
    "propensityScoresPath": _STRING,
    "plotPath": _STRING,
    "att": {"type": "number"},
    "ate": {"type": "number"},
    "treatedCount": {"type": "integer", "minimum": 1},
    "controlCount": {"type": "integer", "minimum": 1},
    "matchedTreatedCount": {"type": "integer", "minimum": 1},
    "postMatchMaxAbsSmd": {"type": "number", "minimum": 0},
    "treatmentEss": {"type": "number", "exclusiveMinimum": 0},
    "controlEss": {"type": "number", "exclusiveMinimum": 0},
    "weightedMaxAbsSmd": {"type": "number", "minimum": 0},
    "diagnostics_path": _STRING,
    "output_path": _STRING,
    "primaryIrr": _OBJECT,
    "fits": _ARRAY,
    "treatmentPath": _ARRAY,
    "conventional": _OBJECT,
    "biasCorrected": _OBJECT,
    "robust": _OBJECT,
    "bandwidth": _OBJECT,
    "nEffective": _OBJECT,
    "firstStage": _OBJECT,
    "primaryRrr": _OBJECT,
    "weightSummary": _OBJECT,
    "weights": {"type": "array", "minItems": 1, "items": _WEIGHT_ENTRY},
    "scope": _STRING,
    "groupWeights": {"anyOf": [_OBJECT, {"type": "null"}]},
    "scoresPath": _STRING,
    "weightsPath": _STRING,
    "profile": _OBJECT,
    "profilePath": _STRING,
    "recommendationPath": _STRING,
    "expected_specs": _ARRAY,
    "specs": _ARRAY,
    "output_dir": _STRING,
}


class OutputContractError(ValueError):
    def __init__(self, method_id: str, issues: list[dict[str, str]]):
        self.method_id = method_id
        self.issues = issues
        super().__init__(f"方法 {method_id} 返回结果不符合注册输出契约。")


def _field_schema(method_id: str, field_name: str) -> dict[str, Any]:
    schema = deepcopy(_OUTPUT_TYPES[field_name])
    if field_name == "method" and method_id not in {"data_preprocess", "composite_evaluation"}:
        schema["const"] = method_id
    return schema


def output_schema_for(method_id: str) -> dict[str, Any]:
    schema = CapabilityResult.model_json_schema()
    fields = _OUTPUT_FIELDS[method_id]
    properties = {name: _field_schema(method_id, name) for name in fields}
    if "primary" in properties:
        properties["primary"] = deepcopy(_RDD_PRIMARY if method_id in {"rdd_sharp", "rdd_fuzzy"} else _REGRESSION_PRIMARY)
    if "coefficients" in properties:
        properties["coefficients"] = deepcopy(_COEFFICIENTS)
    if method_id == "hdfe_regression":
        # HDFE 的每个推断条目都必须提供完整 CI；不扩大到无推断的方法或诊断。
        for coefficient in (properties["coefficients"]["items"], properties["primary"]):
            coefficient["required"].extend(["confLow", "confHigh"])
            coefficient["properties"].update({"confLow": deepcopy(_NUMBER), "confHigh": deepcopy(_NUMBER)})
    if method_id == "composite_evaluation":
        # Grouped results store one vector per group and leave global weights empty.
        properties["weights"]["minItems"] = 0
        properties["scope"]["enum"] = ["global", "by_group"]
        properties["groupWeights"] = {"anyOf": [
            {
                "type": "object",
                "minProperties": 1,
                "additionalProperties": {"type": "array", "minItems": 1, "items": deepcopy(_WEIGHT_ENTRY)},
            },
            {"type": "null"},
        ]}
    if method_id == "iv_test":
        properties.update({
            "weakInstrument": deepcopy(_IV_WEAK_DIAGNOSTIC),
            "endogeneity": deepcopy(_IV_ENDOGENEITY_DIAGNOSTIC),
            "overIdentification": deepcopy(_IV_OVERIDENTIFICATION_DIAGNOSTIC),
            "comparison": deepcopy(_IV_COMPARISON),
        })
    schema["properties"]["payload"] = {
        "type": "object",
        "required": list(fields),
        "properties": properties,
        "additionalProperties": True,
    }
    if method_id == "composite_evaluation":
        schema["properties"]["payload"]["allOf"] = [
            {
                "if": {"properties": {"scope": {"const": "global"}}, "required": ["scope"]},
                "then": {"properties": {"weights": {"minItems": 1}, "groupWeights": {"type": "null"}}},
            },
            {
                "if": {"properties": {"scope": {"const": "by_group"}}, "required": ["scope"]},
                "then": {"properties": {"weights": {"maxItems": 0}, "groupWeights": {"type": "object", "minProperties": 1}}},
            },
        ]
    return schema


def _matches_schema(value: Any, schema: dict[str, Any]) -> bool:
    if "const" in schema and value != schema["const"]:
        return False
    if "anyOf" in schema:
        return any(_matches_schema(value, branch) for branch in schema["anyOf"])
    expected = schema.get("type")
    matches = {
        "object": lambda item: isinstance(item, dict),
        "array": lambda item: isinstance(item, list),
        "string": lambda item: isinstance(item, str),
        "boolean": lambda item: isinstance(item, bool),
        "integer": lambda item: isinstance(item, int) and not isinstance(item, bool),
        "number": lambda item: isinstance(item, (int, float)) and not isinstance(item, bool) and math.isfinite(item),
        "null": lambda item: item is None,
    }.get(expected)
    if matches is None or not matches(value):
        return False
    if isinstance(value, str) and len(value) < schema.get("minLength", 0):
        return False
    if isinstance(value, list) and len(value) < schema.get("minItems", 0):
        return False
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            return False
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            return False
    if expected == "array" and "items" in schema:
        return all(_matches_schema(item, schema["items"]) for item in value)
    if expected == "object":
        if len(value) < schema.get("minProperties", 0):
            return False
        if not set(schema.get("required", ())).issubset(value):
            return False
        return all(
            name not in value or _matches_schema(value[name], field_schema)
            for name, field_schema in schema.get("properties", {}).items()
        )
    return True


def _managed_output_root(method_id: str, output_dir: str) -> Path:
    try:
        root = Path(output_dir).resolve(strict=False)
    except (OSError, RuntimeError, ValueError) as error:
        raise OutputContractError(method_id, [{"field": "output_dir", "code": "artifact_directory_not_found"}]) from error
    return root


def _validate_artifact_reference(
    method_id: str,
    field_name: str,
    reference: Any,
    output_dir: str,
    managed_root: Path,
    allowed_runtime_paths: set[Path] | None = None,
) -> None:
    if not isinstance(reference, str) or not reference.strip():
        raise OutputContractError(method_id, [{"field": field_name, "code": "invalid_artifact_reference"}])
    candidate = Path(reference)
    if not candidate.is_absolute():
        candidate = Path(output_dir) / candidate
    try:
        resolved = candidate.resolve(strict=False)
    except (OSError, RuntimeError, ValueError) as error:
        raise OutputContractError(method_id, [{"field": field_name, "code": "artifact_not_found"}]) from error
    try:
        resolved.relative_to(managed_root)
    except ValueError as error:
        runtime_output_fields = {
            "output_path",
            "resultPath",
            "dataPath",
        } if method_id == "data_import" else {"output_path"}
        if field_name in runtime_output_fields and allowed_runtime_paths and resolved in allowed_runtime_paths:
            if not candidate.is_symlink() and resolved.is_file():
                return
        raise OutputContractError(method_id, [{"field": field_name, "code": "artifact_outside_output_dir"}]) from error
    if not resolved.is_file():
        raise OutputContractError(method_id, [{"field": field_name, "code": "artifact_not_found"}])


def validate_method_payload(
    method_id: str,
    payload: Any,
    output_dir: str,
    allowed_runtime_paths: set[str] | None = None,
) -> None:
    schema = output_schema_for(method_id)["properties"]["payload"]
    issues: list[dict[str, str]] = []
    if not isinstance(payload, dict):
        raise OutputContractError(method_id, [{"field": "payload", "code": "object_type"}])
    for field_name in schema["required"]:
        if field_name not in payload:
            issues.append({"field": field_name, "code": "missing"})
        elif not _matches_schema(payload[field_name], schema["properties"][field_name]):
            issues.append({"field": field_name, "code": "invalid_type_or_value"})
    if method_id == "composite_evaluation" and not issues:
        scope = payload["scope"]
        weights = payload["weights"]
        group_weights = payload["groupWeights"]
        if scope == "global":
            if not weights:
                issues.append({"field": "weights", "code": "global_weights_required"})
            elif group_weights is not None:
                issues.append({"field": "groupWeights", "code": "unexpected_group_weights"})
        elif scope == "by_group":
            if not isinstance(group_weights, dict) or not group_weights:
                issues.append({"field": "groupWeights", "code": "group_weights_required"})
            elif weights:
                issues.append({"field": "weights", "code": "unexpected_global_weights"})
            else:
                for group, entries in group_weights.items():
                    if not isinstance(group, str) or not _matches_schema(
                        entries,
                        {"type": "array", "minItems": 1, "items": _WEIGHT_ENTRY},
                    ):
                        issues.append({"field": f"groupWeights.{group}", "code": "invalid_group_weights"})
                        break
        else:
            issues.append({"field": "scope", "code": "invalid_scope"})
    if issues:
        raise OutputContractError(method_id, issues)

    resolved_runtime_paths = {
        Path(reference).resolve(strict=False)
        for reference in (allowed_runtime_paths or set())
        if isinstance(reference, str) and reference.strip()
    }
    artifact_fields = (
        "resultPath", "coefficientsPath", "testsPath", "propensityScoresPath", "plotPath",
        "dataPath", "schemaPath", "output_path", "scoresPath", "weightsPath", "diagnostics_path",
        "profilePath", "recommendationPath",
    )
    managed_root: Path | None = None
    for field_name in artifact_fields:
        reference = payload.get(field_name)
        if reference is None:
            continue
        if managed_root is None:
            managed_root = _managed_output_root(method_id, output_dir)
        _validate_artifact_reference(
            method_id,
            field_name,
            reference,
            output_dir,
            managed_root,
            resolved_runtime_paths,
        )

    if "output_dir" in payload:
        directory = Path(payload["output_dir"])
        if not directory.is_absolute():
            directory = Path(output_dir) / directory
        if not directory.is_dir():
            raise OutputContractError(method_id, [{"field": "output_dir", "code": "artifact_directory_not_found"}])

    artifacts = payload.get("artifacts")
    if artifacts is not None:
        if not isinstance(artifacts, list):
            raise OutputContractError(method_id, [{"field": "artifacts", "code": "array_type"}])
        if managed_root is None:
            managed_root = _managed_output_root(method_id, output_dir)
        for index, artifact in enumerate(artifacts):
            reference = artifact.get("path") if isinstance(artifact, dict) else None
            if not isinstance(reference, str) or not reference.strip():
                raise OutputContractError(method_id, [{"field": f"artifacts.{index}.path", "code": "missing"}])
            _validate_artifact_reference(
                method_id,
                f"artifacts.{index}.path",
                reference,
                output_dir,
                managed_root,
                resolved_runtime_paths,
            )

    if method_id == "data_import":
        action_fields = {
            "import": ("dataPath", "schemaPath", "rows", "columns", "readiness", "diagnosis"),
            "profile": ("profile", "readiness", "diagnosis"),
            "frequency": ("distributions", "output_path"),
            "correlation": ("correlation", "output_path"),
            "validate": ("status", "readiness", "diagnosis"),
            "export": ("output_path",),
            "rollback": ("dataPath", "output_path"),
            "healthcheck": ("status", "engine", "message"),
        }
        required_fields = action_fields.get(payload["action"])
        if required_fields is None:
            raise OutputContractError(method_id, [{"field": "action", "code": "unknown_action"}])
        missing = [field for field in required_fields if field not in payload]
        if missing:
            raise OutputContractError(method_id, [{"field": field, "code": "missing"} for field in missing])
