"""严格读取结果声明，不认证执行、来源或研究结论；没有科学计算依赖。"""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
import re
from typing import Any, Literal

from .errors import EngineError

__all__ = [
    "DEFAULT_MAX_BYTES",
    "ResultDocument",
    "is_deterministic_method",
    "read_result_bytes",
    "read_result_document",
    "validate_result_record",
]
DEFAULT_MAX_BYTES = 64 * 1024 * 1024
_MAX_INTEGER = 2**53 - 1
_SOURCES = {"library_extracted", "managed_execution", "caller_declared", "unknown"}
_INFERENCE_MODES = ("inferential", "deterministic")
_VECTORS = ("estimate", "std_error", "t", "p", "ci_low", "ci_high")
_BASE_FIELDS = {
    "schema_version", "library", "library_version", "model_class", "spec", "dependent",
    "label", "coefficients", "vcov", "nobs", "df", "fixed_effects", "clusters",
    "sample", "r2", "r2_within", "environment",
}
_V2_FIELDS = {"identity", "analysis_sample", "inference", "evidence"}
_OPTIONAL_V2_FIELDS = {"panel", "structured", "method", "estimand", "converged", "extra", "inference_mode"}
_DETERMINISTIC_TOKEN_RE = re.compile(
    r"(?:^|[^a-z0-9])("
    r"index|indices|composite|weight|weights|entropy|pca|dea|sbm|malmquist|topsis|ahp|"
    r"decomposition|decompose|bacon|goodman|shapley"
    r")(?:$|[^a-z0-9])|(?:指数|权重|熵权|主成分|数据包络|分解)",
    re.IGNORECASE,
)
_PURE_INFERENTIAL_CLASS_RE = re.compile(
    r"(?:^|[^a-z0-9])("
    r"ols|wls|gls|feols|fepois|feglm|panelols|panel_fe|randomeffects|firstdifferenceols|"
    r"iv2sls|2sls|iv|gmm|logit|probit|mnlogit|poisson|ppml|negbin|tobit|heckman|"
    r"rdd|rdrobust|did|did2s|twfe|psm|aipw|dml|doubleml|qreg|quantile|cox|"
    r"arima|garch|svar|regression|regress"
    r")(?:$|[^a-z0-9])|(?:回归)",
    re.IGNORECASE,
)


def _split_camel(text: str) -> str:
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    return re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", s)


def is_deterministic_method(model_class: Any, method: Any = None) -> bool:
    """判定 model_class/method 是否显式属于纯确定性非抽样类（指数/权重/熵权/PCA/DEA/SBM/分解）。"""
    mc_raw = model_class.strip() if isinstance(model_class, str) else ""
    m_raw = method.strip() if isinstance(method, str) else ""
    mc_str = f"{mc_raw} {_split_camel(mc_raw)}" if mc_raw else ""
    m_str = f"{m_raw} {_split_camel(m_raw)}" if m_raw else ""
    if not mc_str and not m_str:
        return False
    if (mc_str and _PURE_INFERENTIAL_CLASS_RE.search(mc_str)) or (m_str and _PURE_INFERENTIAL_CLASS_RE.search(m_str)):
        return False
    return bool((mc_str and _DETERMINISTIC_TOKEN_RE.search(mc_str)) or (m_str and _DETERMINISTIC_TOKEN_RE.search(m_str)))


@dataclass(frozen=True)
class ResultDocument:
    data: dict[str, Any]
    schema_version: Literal[1, 2]
    legacy: bool
    content_sha256: str
    # 初始化参数与文件内容均不能覆盖；后端独立核验属于S04b。
    provenance_verified: Literal[False] = field(default=False, init=False)


def _invalid(path: str, message: str) -> None:
    raise EngineError("INVALID_RESULT_FILE", message, field=path or "")


def _need(condition: bool, path: str, message: str) -> None:
    if not condition:
        _invalid(path, message)


def _key(path: str, name: str | int) -> str:
    return path + "/" + str(name).replace("~", "~0").replace("/", "~1")


def _object(value: Any, path: str, required: set[str] | None = None, *, exact: bool = False) -> dict:
    _need(isinstance(value, dict), path, "结果字段必须是对象。")
    if required is not None:
        for name in sorted(required - value.keys()):
            _invalid(_key(path, name), "结果缺少必需字段。")
        if exact:
            for name in sorted(value.keys() - required):
                _invalid(_key(path, name), "结果含不支持的字段。")
    return value


def _text(value: Any, path: str, *, nullable: bool = False, limit: int = 65536) -> None:
    if value is None and nullable:
        return
    _need(isinstance(value, str) and bool(value.strip()) and "\x00" not in value, path, "结果字段必须是非空文本或明确的null。")
    try:
        size = len(value.encode("utf-8"))
    except UnicodeEncodeError:
        _invalid(path, "结果文本含无效Unicode字符。")
    _need(size <= limit, path, "结果文本超过长度边界。")


def _identifier(value: Any, path: str, *, nullable: bool = False) -> None:
    _text(value, path, nullable=nullable, limit=1024)
    if value is not None:
        _need(not any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value), path, "身份声明不能含控制字符。")


def _number(value: Any, path: str, *, nullable: bool = True) -> None:
    if value is None and nullable:
        return
    good = type(value) in (int, float)
    if good:
        try:
            good = math.isfinite(value)
        except OverflowError:
            good = False
    _need(good, path, "结果数值必须有限或明确为null，不能以布尔/文本代替。")


def _count(value: Any, path: str, *, nullable: bool = False) -> None:
    if value is None and nullable:
        return
    _need(type(value) is int and 0 <= value <= _MAX_INTEGER, path, "计数必须是非负安全整数，不能以布尔或浮点代替。")


def _names(value: Any, path: str, *, nonempty: bool = False) -> list[str]:
    _need(isinstance(value, list) and (bool(value) or not nonempty), path, "名称必须是显式数组。")
    for index, item in enumerate(value):
        _identifier(item, _key(path, index))
    _need(len(set(value)) == len(value), path, "结果名称不能重复。")
    return value


def _hash(value: Any, path: str) -> None:
    _need(value is None or isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None, path, "摘要必须是64位小写SHA-256或null。")


def _json_value(value: Any, path: str) -> None:
    if value is None or type(value) in (str, bool):
        return
    if type(value) in (int, float):
        _number(value, path)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _json_value(item, _key(path, index))
    elif isinstance(value, dict):
        for name, item in value.items():
            _json_value(item, _key(path, name))
    else:
        _invalid(path, "配置字段必须是JSON值。")


def _legacy(record: dict) -> None:
    """v1只识别结果形状；旧producer允许空/重复标签，不能倒加v2的唯一/来源约束。"""
    coefficients = _object(record.get("coefficients"), "/coefficients", {"names", "estimate"})
    _need(isinstance(coefficients["names"], list) and all(isinstance(v, str) for v in coefficients["names"]),
          "/coefficients/names", "旧结果名称必须是文本数组。")
    for name in _VECTORS:
        if name not in coefficients:
            continue
        vector = coefficients[name]
        _need(isinstance(vector, list), _key("/coefficients", name), "旧结果数值向量必须是数组。")
        for index, value in enumerate(vector):
            _number(value, _key(_key("/coefficients", name), index))
    if record.get("vcov") is not None:
        vcov = _object(record["vcov"], "/vcov")
        if "names" in vcov:
            _need(isinstance(vcov["names"], list) and all(isinstance(v, str) for v in vcov["names"]),
                  "/vcov/names", "旧协方差标签必须是文本数组。")
        if "matrix" in vcov:
            _need(isinstance(vcov["matrix"], list), "/vcov/matrix", "旧协方差矩阵必须是数组。")
            for i, row in enumerate(vcov["matrix"]):
                _need(isinstance(row, list), _key("/vcov/matrix", i), "旧协方差行必须是数组。")
                for j, value in enumerate(row):
                    _number(value, _key(_key("/vcov/matrix", i), j))
    if "nobs" in record:
        _count(record["nobs"], "/nobs", nullable=True)
    # v1其他原字段原值保留；不补理由、来源、列名或匹配结论。


def _core_v2(record: dict) -> None:
    _object(record, "", _BASE_FIELDS | _V2_FIELDS)
    for name in record.keys() - _BASE_FIELDS - _V2_FIELDS - _OPTIONAL_V2_FIELDS:
        _invalid(_key("", name), "v2含不支持的顶层字段。")
    for name in ("library", "library_version", "model_class", "spec", "dependent", "label"):
        _text(record[name], _key("", name), nullable=True)
    coefficients = _object(record["coefficients"], "/coefficients", {"names", *_VECTORS}, exact=True)
    names = _names(coefficients["names"], "/coefficients/names", nonempty=True)
    for name in _VECTORS:
        path = _key("/coefficients", name)
        vector = coefficients[name]
        _need(isinstance(vector, list) and len(vector) == len(names), path, "系数向量长度必须与名称一致。")
        for index, value in enumerate(vector):
            _number(value, _key(path, index))
    vcov = _object(record["vcov"], "/vcov", {"names", "matrix", "type", "detail"}, exact=True)
    _names(vcov["names"], "/vcov/names", nonempty=True)
    _need(vcov["names"] == names, "/vcov/names", "协方差标签与系数名称/顺序必须完全一致。")
    matrix = vcov["matrix"]
    _need(isinstance(matrix, list) and len(matrix) == len(names), "/vcov/matrix", "协方差必须是与系数对齐的方阵。")
    for i, row in enumerate(matrix):
        _need(isinstance(row, list) and len(row) == len(names), _key("/vcov/matrix", i), "协方差行长度不一致。")
        for j, value in enumerate(row):
            _number(value, _key(_key("/vcov/matrix", i), j))
    _text(vcov["type"], "/vcov/type", nullable=True)
    _text(vcov["detail"], "/vcov/detail", nullable=True)
    _count(record["nobs"], "/nobs", nullable=True)
    for name, value in _object(record["df"], "/df").items():
        _identifier(name, _key("/df", name))
        if name == "k":
            _count(value, _key("/df", name), nullable=True)
        else:
            _number(value, _key("/df", name))
    _names(record["fixed_effects"], "/fixed_effects")
    clusters = _object(record["clusters"], "/clusters", {"variables", "counts", "note"}, exact=True)
    variables = _names(clusters["variables"], "/clusters/variables")
    counts = _object(clusters["counts"], "/clusters/counts")
    for name, value in counts.items():
        path = _key("/clusters/counts", name)
        _need(name in variables, path, "聚类计数缺少对应变量声明。")
        _count(value, path, nullable=True)
        if value is not None and record["nobs"] is not None:
            _need(value <= record["nobs"], path, "聚类数不能超过模型样本数。")
    _text(clusters["note"], "/clusters/note", nullable=True)
    sample = _object(record["sample"], "/sample", {"nobs", "used_rows", "mask", "mask_note", "index"}, exact=True)
    _count(sample["nobs"], "/sample/nobs", nullable=True)
    _count(sample["used_rows"], "/sample/used_rows", nullable=True)
    if sample["nobs"] is not None and record["nobs"] is not None:
        _need(sample["nobs"] == record["nobs"], "/sample/nobs", "样本声明nobs与模型nobs不一致。")
    mask = sample["mask"]
    _need(mask is None or isinstance(mask, list) and all(type(v) is bool for v in mask), "/sample/mask", "样本掩码必须是布尔数组或null。")
    if mask is not None and sample["used_rows"] is not None:
        _need(sum(mask) == sample["used_rows"], "/sample/mask", "掩码计数与used_rows不一致。")
    _text(sample["mask_note"], "/sample/mask_note", nullable=True)
    _need(sample["index"] is None or isinstance(sample["index"], list), "/sample/index", "旧行标签必须是数组或null。")
    _json_value(sample["index"], "/sample/index")
    for name in ("r2", "r2_within"):
        _number(record[name], _key("", name))
    for name, value in _object(record["environment"], "/environment").items():
        _text(value, _key("/environment", name), nullable=True)
    if "panel" in record:
        panel = _object(record["panel"], "/panel")
        _need(bool(panel), "/panel", "panel 不能为空对象。")
        for pk in sorted(panel.keys() - {"entities", "periods"}):
            _invalid(_key("/panel", pk), "panel 含不支持的字段。")
        is_structured = record.get("structured") is True
        if "entities" in panel:
            ent = panel["entities"]
            if ent is None:
                _need(not is_structured, "/panel/entities", "panel.entities 必须是正安全整数。")
            else:
                _need(type(ent) is int and 1 <= ent <= _MAX_INTEGER, "/panel/entities", "panel.entities 必须是正安全整数，不能以布尔或浮点代替。")
                if record["nobs"] is not None:
                    _need(ent <= record["nobs"], "/panel/entities", "panel.entities 不能超过模型样本数。")
        if "periods" in panel:
            per = panel["periods"]
            _need(type(per) is int and 1 <= per <= _MAX_INTEGER, "/panel/periods", "panel.periods 必须是正安全整数，不能以布尔或浮点代替。")
    if "structured" in record:
        _need(type(record["structured"]) is bool, "/structured", "structured 必须是布尔值。")
    if "converged" in record:
        _need(type(record["converged"]) is bool, "/converged", "converged 必须是布尔值。")
    if "method" in record:
        _text(record["method"], "/method", nullable=True)
    if "estimand" in record:
        _text(record["estimand"], "/estimand", nullable=True)
    if "inference_mode" in record:
        inf_mode = record["inference_mode"]
        _need(isinstance(inf_mode, str) and inf_mode in _INFERENCE_MODES, "/inference_mode",
              "inference_mode 必须是 'inferential' 或 'deterministic'。")
        if inf_mode == "deterministic":
            _need(is_deterministic_method(record.get("model_class"), record.get("method")), "/inference_mode",
                  "inference_mode='deterministic' 仅允许用于指数/权重/熵权/主成分/DEA/SBM/分解等确定性非抽样方法。")
    if record.get("structured") is True:
        is_det_mode = (
            record.get("inference_mode") == "deterministic"
            and is_deterministic_method(record.get("model_class"), record.get("method"))
        )
        est_vec = coefficients["estimate"]
        se_vec = coefficients["std_error"]
        lo_vec = coefficients["ci_low"]
        hi_vec = coefficients["ci_high"]
        has_pos_se = any(s is not None and s > 0 for s in se_vec)
        for i in range(len(names)):
            se_i, est_i, lo_i, hi_i = se_vec[i], est_vec[i], lo_vec[i], hi_vec[i]
            if se_i is not None:
                is_ref = (
                    se_i == 0 and est_i == 0 and has_pos_se
                    and (lo_i is None or lo_i == 0) and (hi_i is None or hi_i == 0)
                )
                _need(se_i > 0 or is_ref, _key("/coefficients/std_error", i), "结构化结果 std_error 必须严格大于 0。")
            elif not is_det_mode:
                _need(
                    lo_i is not None and hi_i is not None and est_i is not None and lo_i <= est_i <= hi_i,
                    _key("/coefficients/std_error", i),
                    "常规统计估计结果每项必须提供有效的 std_error > 0 或包含点估计的置信区间。",
                )
    if "extra" in record:
        extra = record["extra"]
        _need(extra is None or isinstance(extra, dict), "/extra", "extra 必须是对象或 null。")
        if isinstance(extra, dict):
            for k in extra:
                _need(isinstance(k, str) and "\x00" not in k, _key("/extra", k), "extra 键必须是有效字符串。")
        _json_value(extra, "/extra")


def _tokens(pointer: str) -> tuple[str, ...]:
    _need(isinstance(pointer, str) and (pointer == "" or pointer.startswith("/")), "/evidence", "证据路径必须遵循RFC6901。")
    if pointer == "":
        return ()
    raw = pointer[1:].split("/")
    for token in raw:
        _need(re.search("~(?![01])", token) is None, "/evidence", "JSON Pointer含无效转义。")
    return tuple(token.replace("~1", "/").replace("~0", "~") for token in raw)


def _resolve(record: Any, tokens: tuple[str, ...], pointer: str) -> None:
    current = record
    for token in tokens:
        if isinstance(current, dict):
            _need(token in current, _key("/evidence", pointer), "证据路径不存在。")
            current = current[token]
        elif isinstance(current, list):
            _need(re.fullmatch("0|[1-9][0-9]*", token) is not None, _key("/evidence", pointer), "JSON Pointer数组索引无效。")
            _need(len(token) <= len(str(len(current))), _key("/evidence", pointer), "JSON Pointer数组索引越界。")
            index = int(token)
            _need(index < len(current), _key("/evidence", pointer), "JSON Pointer数组索引越界。")
            current = current[index]
        else:
            _invalid(_key("/evidence", pointer), "证据路径不能继续穿过标量。")


def _v2(record: dict) -> None:
    identity = _object(record["identity"], "/identity", {"run_id", "spec_id", "spec_revision", "inputs", "code_sha256"}, exact=True)
    for name in ("run_id", "spec_id"):
        _identifier(identity[name], _key("/identity", name), nullable=True)
    _count(identity["spec_revision"], "/identity/spec_revision", nullable=True)
    _need(identity["spec_revision"] is None or identity["spec_id"] is not None, "/identity/spec_revision", "规格revision需要spec_id。")
    _hash(identity["code_sha256"], "/identity/code_sha256")
    _need(isinstance(identity["inputs"], list), "/identity/inputs", "输入来源必须是数组。")
    sources = []
    for index, value in enumerate(identity["inputs"]):
        path = _key("/identity/inputs", index)
        item = _object(value, path, {"source_ref", "content_sha256", "read_sha256"}, exact=True)
        _identifier(item["source_ref"], _key(path, "source_ref"))
        sources.append(item["source_ref"])
        for name in ("content_sha256", "read_sha256"):
            _hash(item[name], _key(path, name))
    _need(len(set(sources)) == len(sources), "/identity/inputs", "输入来源引用不能重复。")
    sample = _object(record["analysis_sample"], "/analysis_sample", {"count", "identity_columns", "ordered_hash", "set_hash", "source_refs", "derivation_refs", "alignment", "reason"}, exact=True)
    _count(sample["count"], "/analysis_sample/count", nullable=True)
    if sample["count"] is not None and record["nobs"] is not None:
        _need(sample["count"] == record["nobs"], "/analysis_sample/count", "分析样本count与nobs不一致。")
    for name in ("identity_columns", "source_refs", "derivation_refs"):
        _names(sample[name], _key("/analysis_sample", name))
    _need(set(sample["source_refs"]).issubset(sources), "/analysis_sample/source_refs", "样本引用了未声明的输入来源。")
    for name in ("ordered_hash", "set_hash"):
        _hash(sample[name], _key("/analysis_sample", name))
    _need((sample["ordered_hash"] is None) == (sample["set_hash"] is None), "/analysis_sample", "有序与集合摘要必须成对声明。")
    if sample["ordered_hash"] is not None:
        _need(bool(sample["identity_columns"]), "/analysis_sample/identity_columns", "非null样本摘要必须声明身份列。")
        _need(bool(sample["source_refs"]), "/analysis_sample/source_refs", "非null样本摘要必须声明来源引用。")
    _need(sample["alignment"] in ("unknown", "matched", "mismatch"), "/analysis_sample/alignment", "不支持的样本对齐声明。")
    _text(sample["reason"], "/analysis_sample/reason", nullable=True)
    inference = _object(record["inference"], "/inference", {"distribution", "df", "ci_level", "small_sample", "library_config"}, exact=True)
    _need(inference["distribution"] in ("t", "normal", "unknown"), "/inference/distribution", "不支持的推断分布声明。")
    for name in ("df", "ci_level"):
        _number(inference[name], _key("/inference", name))
    if inference["ci_level"] is not None:
        _need(0 < inference["ci_level"] < 1, "/inference/ci_level", "置信水平必须在0与1之间。")
    if inference["distribution"] == "t" and inference["df"] is not None:
        _need(inference["df"] > 0, "/inference/df", "t分布已知自由度必须大于0。")
    if inference["distribution"] == "normal":
        _need(inference["df"] is None, "/inference/df", "normal推断不使用t自由度，df必须为null。")
    for name in ("small_sample", "library_config"):
        value = inference[name]
        _need(value is None or isinstance(value, dict), _key("/inference", name), "推断配置必须是对象或null。")
        _json_value(value, _key("/inference", name))
    entries = []
    for pointer, value in _object(record["evidence"], "/evidence").items():
        tokens = _tokens(pointer)
        _resolve(record, tokens, pointer)
        entry = _object(value, _key("/evidence", pointer), {"source", "reason"}, exact=True)
        _need(isinstance(entry["source"], str) and entry["source"] in _SOURCES, _key(_key("/evidence", pointer), "source"), "不支持的字段来源声明。")
        _text(entry["reason"], _key(_key("/evidence", pointer), "reason"), nullable=entry["source"] != "unknown")
        entries.append((tokens, entry))

    def require_reason(path: str) -> None:
        target = _tokens(path)
        matches = [(tokens, entry) for tokens, entry in entries if target[:len(tokens)] == tokens]
        reason = max(matches, key=lambda item: len(item[0]))[1]["reason"] if matches else None
        _text(reason, path)

    if all(identity[name] is None for name in ("run_id", "spec_id", "code_sha256")) and not identity["inputs"]:
        require_reason("/identity")
    if sample["alignment"] == "unknown" and sample["reason"] is None:
        require_reason("/analysis_sample")
    if inference["distribution"] == "unknown":
        require_reason("/inference")


def _float(token: str) -> float:
    value = float(token)
    _need(math.isfinite(value), "json", "JSON浮点数必须有限。")
    return value


def _pairs(items: list[tuple[str, Any]]) -> dict:
    result = {}
    for name, value in items:
        _need(name not in result, "json", "JSON含重复对象字段。")
        result[name] = value
    return result


def validate_result_record(record: Any) -> Literal[1, 2]:
    """校验已解码的结果声明并返回版本；不修改对象或认证来源。"""
    _object(record, "json")
    version = record.get("schema_version")
    _need(type(version) is int and version in (1, 2), "/schema_version", "只支持结果schema_version 1或2。")
    try:
        if version == 1:
            _legacy(record)
        else:
            _core_v2(record)
            _v2(record)
    except RecursionError as error:
        raise EngineError("INVALID_RESULT_FILE", "结果JSON嵌套超过可读取边界。", field="json") from error
    return version


def read_result_bytes(raw: bytes, *, max_bytes: int = DEFAULT_MAX_BYTES) -> ResultDocument:
    """从同一不可变Buffer解析并求hash；不接受可变声明或自报来源摘要。"""
    if type(raw) is not bytes:
        raise EngineError("INVALID_ARGUMENT", "raw必须是不可变bytes。", field="raw")
    if type(max_bytes) is not int or not 0 < max_bytes <= _MAX_INTEGER:
        raise EngineError("INVALID_ARGUMENT", "max_bytes必须是显式有限的正安全整数。", field="max_bytes")
    _need(len(raw) <= max_bytes, "raw", "结果文件超过读取上限。")
    try:
        record = json.loads(raw.decode("utf-8"), object_pairs_hook=_pairs, parse_float=_float, parse_constant=lambda _: _invalid("json", "JSON不能包含NaN或Infinity。"))
    except json.JSONDecodeError as error:
        raise EngineError("INVALID_RESULT_FILE", "结果JSON语法无效。", field="json",
                          details={"line": error.lineno, "column": error.colno}) from error
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        raise EngineError("INVALID_RESULT_FILE", "结果文件不是有效的有界UTF-8 JSON。", field="json") from error
    version = validate_result_record(record)
    return ResultDocument(data=record, schema_version=version, legacy=version == 1, content_sha256=hashlib.sha256(raw).hexdigest())


def read_result_document(path: str | os.PathLike[str], *, max_bytes: int = DEFAULT_MAX_BYTES) -> ResultDocument:
    source = Path(path)  # 保持原路径接口；拒绝FD/bytes/bool，不能接管调用方描述符。
    if type(max_bytes) is not int or not 0 < max_bytes <= _MAX_INTEGER:
        raise EngineError("INVALID_ARGUMENT", "max_bytes必须是显式有限的正安全整数。", field="max_bytes")
    parts = []
    total = 0
    with open(source, "rb") as stream:
        while True:
            chunk = stream.read(min(1024 * 1024, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            _need(total <= max_bytes, "path", "结果文件超过读取上限。")
            parts.append(chunk)
    return read_result_bytes(b"".join(parts), max_bytes=max_bytes)
