from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


_FORBIDDEN_REPAIR_RUNTIME_FIELDS = {
    "datasetId", "dataset_id", "stageId", "stage_id", "runId", "run_id",
    "branch", "branch_id", "inputPath", "input_path", "outputPath", "output_path",
    "outputDir", "output_dir", "dataPath", "data_path", "runtime", "sourceAsset", "source_asset",
}


def _contains_repair_runtime_field(value: Any) -> bool:
    if isinstance(value, dict):
        return any(
            key in _FORBIDDEN_REPAIR_RUNTIME_FIELDS or _contains_repair_runtime_field(nested)
            for key, nested in value.items()
        )
    if isinstance(value, list):
        return any(_contains_repair_runtime_field(item) for item in value)
    return False


class DataIssue(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    code: str
    severity: Literal["info", "warning", "blocking"]
    summary_zh: str
    evidence: dict[str, Any] = Field(default_factory=dict)


class MethodCompatibility(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    method_id: str
    status: Literal["compatible", "repairable", "requires_semantic_input", "incompatible"]
    reasons_zh: list[str] = Field(default_factory=list)
    required_repairs: list[str] = Field(default_factory=list)


class DataColumnFact(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    name: str
    data_type: Literal["numeric", "categorical", "datetime", "other"]
    missing_count: int = Field(ge=0)
    finite_count: int | None = Field(default=None, ge=0)
    non_finite_count: int | None = Field(default=None, ge=0)
    unique_count: int = Field(ge=0)
    constant: bool
    category_count: int | None = Field(default=None, ge=0)
    binary: bool | None = None
    integer_like: bool | None = None
    nonnegative: bool | None = None


class ExactLinearDependency(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    columns: list[str]
    relation: str
    rank: int = Field(ge=0)
    design_columns: int = Field(ge=0)


class DataPanelCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)

    entity_vars: list[str] = Field(alias="entityVars")
    time_var: str = Field(alias="timeVar")
    duplicate_rows: int = Field(alias="duplicateRows", ge=0)
    entity_count: int = Field(alias="entityCount", ge=0)
    time_count: int = Field(alias="timeCount", ge=0)
    unique: bool
    suggested_action: Literal["use_as_is", "combine_columns", "aggregate", "resolve_missing"] = Field(alias="suggestedAction")
    entity_missing_count: int = Field(default=0, alias="entityMissingCount", ge=0)
    time_missing_count: int = Field(default=0, alias="timeMissingCount", ge=0)


class DataDiagnosisReport(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    version: Literal[2] = 2
    dataset_id: str
    stage_id: str
    data_fingerprint: str
    rows: int = Field(ge=0)
    columns: list[str]
    column_facts: list[DataColumnFact] = Field(default_factory=list)
    issues: list[DataIssue] = Field(default_factory=list)
    panel_candidates: list[DataPanelCandidate] = Field(default_factory=list)
    exact_linear_dependencies: list[ExactLinearDependency] = Field(default_factory=list)
    method_compatibility: list[MethodCompatibility] = Field(default_factory=list)
    recommended_method_ids: list[str] = Field(default_factory=list, max_length=3)


class RepairOperationHint(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    tool_id: Literal["analysis_prepare", "data_preprocess"] = Field(description="获批后允许继续调用的稳定 Harness 工具。")
    method_id: str = Field(min_length=1, description="由该工具/Python Registry 识别的操作 ID；不是新的模型工具。")
    arguments: dict[str, Any] = Field(default_factory=dict, description="从当前 preflight 证据可确定的参数模板；用户必填项见 required_user_fields。")
    required_user_fields: list[str] = Field(default_factory=list, description="执行前必须由用户明确提供或确认的参数路径。")

    @model_validator(mode="after")
    def validate_operation_template(self) -> "RepairOperationHint":
        if any(not field.strip() for field in self.required_user_fields):
            raise ValueError("required_user_fields 不能包含空字段")
        if len(set(self.required_user_fields)) != len(self.required_user_fields):
            raise ValueError("required_user_fields 不能重复")
        if _contains_repair_runtime_field(self.arguments):
            raise ValueError("RepairOperationHint 不能包含 Harness 注入的数据血缘或路径")
        if self.tool_id == "data_preprocess":
            if self.arguments.get("method") != self.method_id:
                raise ValueError("data_preprocess operation 的 arguments.method 必须等于 method_id")
        return self


class RepairOption(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    issue_code: str
    evidence: dict[str, Any] = Field(default_factory=dict)
    repair_id: str
    label_zh: str
    description_zh: str
    affected_columns: list[str] = Field(default_factory=list)
    row_impact: dict[str, Any] = Field(default_factory=dict)
    semantic_impact: Literal["none", "measurement", "sample", "identification"]
    requires_confirmation: bool
    resulting_method_ids: list[str] = Field(default_factory=list)
    operation: RepairOperationHint | None = Field(description="仅当存在受支持且已绑定证据的后续工具动作时提供模板；否则为 null，表示需先取得更多用户决策。")


class MethodPreflightResult(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    method_id: str
    executable: bool
    status: Literal["ready", "repairable", "requires_user_decision", "incompatible"]
    normalized_arguments: dict[str, Any]
    data_fingerprint: str
    issues: list[DataIssue] = Field(default_factory=list)
    repair_plan: list[RepairOption] = Field(default_factory=list)

    @model_validator(mode="after")
    def repair_options_match_issues(self) -> "MethodPreflightResult":
        for option in self.repair_plan:
            if not any(
                issue.code == option.issue_code and issue.evidence == option.evidence
                for issue in self.issues
            ):
                raise ValueError("每个 RepairOption 必须绑定本次 preflight 返回的 issue_code 和原始数据证据。")
            if (
                option.operation is not None and
                option.operation.tool_id == "analysis_prepare" and
                option.operation.method_id not in option.resulting_method_ids
            ):
                raise ValueError("analysis_prepare RepairOperation 必须针对 RepairOption 声明的结果方法。")
        return self
