"""严格读写 AR-F 数值声明；不认证执行、实际样本或研究结论。"""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
from typing import Any, Literal

from .errors import EngineError

__all__ = ["DEFAULT_MAX_BYTES", "ArFDocument", "validate_ar_f_result",
           "read_ar_f_result_bytes", "read_ar_f_result_document", "save_ar_f_result"]
DEFAULT_MAX_BYTES = 1024 * 1024
_MAX_INTEGER = 2**53 - 1
_FIELDS = {"schema", "version", "nobs", "alpha", "dfn", "dfd", "confidenceSet"}
_INTERVAL_FIELDS = {"lower", "upper", "lowerClosed", "upperClosed"}


@dataclass(frozen=True)
class ArFDocument:
    data: dict[str, Any]
    content_sha256: str
    # 初始化参数与数值声明均不能覆盖此标志。
    provenance_verified: Literal[False] = field(default=False, init=False)


def _invalid(path: str, message: str) -> None:
    raise EngineError("INVALID_RESULT_FILE", message, field=path or "json")


def _need(condition: bool, path: str, message: str) -> None:
    if not condition:
        _invalid(path, message)


def _key(path: str, name: str | int) -> str:
    return path + "/" + str(name).replace("~", "~0").replace("/", "~1")


def _object(value: Any, path: str, required: set[str]) -> dict:
    _need(type(value) is dict, path, "AR-F字段必须是对象。")
    _need(all(type(name) is str for name in value), path, "AR-F对象字段名必须是文本。")
    for name in sorted(required - value.keys()):
        _invalid(_key(path, name), "AR-F声明缺少必需字段。")
    for name in sorted(value.keys() - required):
        _invalid(_key(path, name), "AR-F声明含不支持的字段。")
    return value


def _number(value: Any, path: str) -> float:
    _need(type(value) in (int, float), path, "AR-F数值必须有限，不能以布尔或文本代替。")
    try:
        number = float(value)
    except OverflowError:
        _invalid(path, "AR-F数值超出有限浮点边界。")
    _need(math.isfinite(number), path, "AR-F数值必须有限。")
    # 比较与写回必须保留同一数值；端点不设安全整数上限。
    _need(type(value) is not int or int(number) == value,
          path, "AR-F整数必须能无损表示为float64。")
    return number


def _integer(value: Any, path: str, minimum: int) -> None:
    number = _number(value, path)
    _need(number.is_integer() and minimum <= number <= _MAX_INTEGER,
          path, "AR-F计数必须是指定范围内的安全整数。")


def _interval(value: Any, path: str) -> tuple[float | None, float | None]:
    item = _object(value, path, _INTERVAL_FIELDS)
    ends = []
    for name in ("lower", "upper"):
        end = item[name]
        ends.append(None if end is None else _number(end, _key(path, name)))
        closed = item[name + "Closed"]
        _need(type(closed) is bool and closed == (end is not None),
              _key(path, name + "Closed"), "有限端点必须闭合，无穷端点必须开放。")
    lower, upper = ends
    _need(lower is None or upper is None or lower <= upper, path, "AR-F区间端点顺序无效。")
    return lower, upper


def validate_ar_f_result(record: Any) -> dict[str, Any]:
    """校验闭字段与规范置信集，返回原对象；不修改声明或认证来源。"""
    item = _object(record, "", _FIELDS)
    _need(type(item["schema"]) is str and item["schema"] == "killstata_ar_f_result",
          "/schema", "只支持AR-F数值声明schema。")
    for name, expected in (("version", 1), ("alpha", .05), ("dfn", 1)):
        _need(_number(item[name], "/" + name) == expected, "/" + name, "AR-F声明常量不受支持。")
    _integer(item["nobs"], "/nobs", 4)
    _integer(item["dfd"], "/dfd", 1)
    _need(item["dfd"] == item["nobs"] - 3, "/dfd", "AR-F分母自由度必须等于nobs减3。")
    confidence = _object(item["confidenceSet"], "/confidenceSet", {"intervals"})
    intervals = confidence["intervals"]
    _need(type(intervals) is list and len(intervals) <= 2,
          "/confidenceSet/intervals", "AR-F置信集必须是最多两段的显式数组。")
    bounds = [_interval(value, _key("/confidenceSet/intervals", index)) for index, value in enumerate(intervals)]
    if len(bounds) == 2:
        (left_lower, left_upper), (right_lower, right_upper) = bounds
        _need(left_lower is None and left_upper is not None and right_lower is not None and right_upper is None,
              "/confidenceSet/intervals", "AR-F两段置信集必须是外端无界的两条射线。")
        _need(left_upper < right_lower, "/confidenceSet/intervals", "AR-F区间不能重叠、乱序或相邻可合并。")
    return record


def _pairs(items: list[tuple[str, Any]]) -> dict:
    result = {}
    for name, value in items:
        _need(name not in result, "json", "JSON含重复对象字段。")
        result[name] = value
    return result


def _unicode(value: Any) -> None:
    pending = [value]
    while pending:
        item = pending.pop()
        if type(item) is str:
            item.encode("utf-8")
        elif type(item) is dict:
            pending.extend(item.keys()); pending.extend(item.values())
        elif type(item) is list:
            pending.extend(item)


def _float(token: str) -> float:
    number = float(token)
    _need(math.isfinite(number), "json", "JSON浮点数必须有限。")
    return number


def read_ar_f_result_bytes(raw: bytes) -> ArFDocument:
    """从同一不可变字节解析与求hash；不接受自报来源或认证标志。"""
    if type(raw) is not bytes:
        raise EngineError("INVALID_ARGUMENT", "raw必须是不可变bytes。", field="raw")
    _need(len(raw) <= DEFAULT_MAX_BYTES, "raw", "AR-F文件超过1MiB读取上限。")
    try:
        record = json.loads(raw.decode("utf-8"), object_pairs_hook=_pairs, parse_float=_float,
                            parse_constant=lambda _: _invalid("json", "JSON不能包含NaN或Infinity。"))
        _unicode(record)
    except json.JSONDecodeError as error:
        raise EngineError("INVALID_RESULT_FILE", "AR-F结果JSON语法无效。", field="json",
                          details={"line": error.lineno, "column": error.colno}) from error
    except (UnicodeError, ValueError, RecursionError) as error:
        raise EngineError("INVALID_RESULT_FILE", "AR-F文件不是有效的有界UTF-8 JSON。", field="json") from error
    validate_ar_f_result(record)
    return ArFDocument(data=record, content_sha256=hashlib.sha256(raw).hexdigest())


def _path(value: str | os.PathLike[str]) -> Path:
    try:
        raw = os.fspath(value)
    except TypeError as error:
        raise EngineError("INVALID_ARGUMENT", "path必须是非空文本路径。", field="path") from error
    if type(raw) is not str or not raw.strip() or "\x00" in raw:
        raise EngineError("INVALID_ARGUMENT", "path必须是非空文本路径。", field="path")
    return Path(raw)


def read_ar_f_result_document(path: str | os.PathLike[str]) -> ArFDocument:
    source = _path(path)
    with open(source, "rb") as stream:
        raw = stream.read(DEFAULT_MAX_BYTES + 1)
    _need(len(raw) <= DEFAULT_MAX_BYTES, "path", "AR-F文件超过1MiB读取上限。")
    return read_ar_f_result_bytes(raw)


def save_ar_f_result(record: dict[str, Any], path: str | os.PathLike[str]) -> ArFDocument:
    """校验后独占新建文件，保留数值精度；不覆盖或创建父目录。"""
    validate_ar_f_result(record)
    raw = (json.dumps(record, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False) + "\n").encode("utf-8")
    document = read_ar_f_result_bytes(raw)
    with open(_path(path), "xb") as stream:
        stream.write(raw)
    return document
