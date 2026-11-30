"""受管前缀的有界全帧封包；只核机械绑定，不授执行权或来源认证。"""
from __future__ import annotations

import hashlib
import re

import pandas as pd

from .data_changes import _cell, fingerprint_frame
from .errors import EngineError
from .research_identity import _canonical_json, _frame, _text
from .verification_sample import _decode_frame, _dtype, _integer, _json, _same, _SHA

MAX_FRAME_BYTES = 64 * 1024 * 1024
MAX_FRAME_COLUMNS = 512
_PACKET = "schema version rows proof components columns".split()
_PROOF = "schema version rows columns contentHash lineage".split()
_LINEAGE = "schema version components physical_count missing_counts ordered_hash set_hash row_ids".split()


def _need(condition, field):
    if not condition:
        raise EngineError("INVALID_ARGUMENT", "物化帧封包或可信索引不一致；不能复用缓存。", field=field)


def _exact(value, fields, field):
    _need(type(value) is dict and set(value) == set(fields), field)
    return value


def _metadata(packet, raw_size):
    """在pandas分配前核完整形状；数值/身份真值仍须重算全proof。"""
    _exact(packet, _PACKET, "frame")
    _need(packet["schema"] == "killstata_materialized_frame" and type(packet["version"]) is int
          and packet["version"] == 1, "frame.version")
    count = packet["rows"]
    _need(_integer(count) and count <= raw_size, "frame.rows")
    columns = packet["columns"]
    _need(type(columns) is list and 0 < len(columns) <= MAX_FRAME_COLUMNS, "frame.columns")
    declared = []; names = set()
    for column in columns:
        _exact(column, ("name", "dtype", "values"), "frame.columns")
        name = _text(column["name"], "frame.columns.name", 256)
        _need(name not in names and _dtype(column["dtype"]), "frame.columns.dtype")
        _need(type(column["values"]) is list and len(column["values"]) == count, "frame.columns.values")
        names.add(name); declared.append({"name": name, "dtype": column["dtype"]})
    components = packet["components"]
    _need(type(components) is list and 0 < len(components) <= len(columns), "frame.components")
    identities = []; seen = set()
    for component in components:
        _need(type(component) is list and len(component) == 3, "frame.components")
        name = _text(component[0], "frame.components.column", 256)
        source = _text(component[1], "frame.components.source_ref")
        namespace = component[2]
        _need(name in names and name not in seen and type(namespace) is str
              and re.fullmatch(_SHA, namespace) is not None, "frame.components")
        seen.add(name); identities.append({"column": name, "source_ref": source, "namespace": namespace})
    proof = _exact(packet["proof"], _PROOF, "frame.proof")
    _need(proof["schema"] == "killstata_frame_proof" and type(proof["version"]) is int and proof["version"] == 1
          and _integer(proof["rows"]) and proof["rows"] == count and _same(proof["columns"], declared)
          and type(proof["contentHash"]) is str and re.fullmatch(_SHA, proof["contentHash"]) is not None, "frame.proof")
    lineage = _exact(proof["lineage"], _LINEAGE, "frame.lineage")
    _need(lineage["schema"] == "killstata_lineage_fingerprint" and type(lineage["version"]) is int and lineage["version"] == 1
          and _integer(lineage["physical_count"]) and lineage["physical_count"] == count
          and _same(lineage["components"], identities), "frame.lineage")
    _need(type(lineage["missing_counts"]) is list and len(lineage["missing_counts"]) == len(components)
          and all(_integer(v) and v <= count for v in lineage["missing_counts"]), "frame.lineage.missing_counts")
    rows = lineage["row_ids"]
    _need(type(rows) is list and len(rows) == count
          and all(type(v) is str and re.fullmatch(r"lineage:v1:[a-f0-9]{64}", v) is not None for v in rows)
          and len(set(rows)) == count, "frame.lineage.row_ids")
    for key in ("ordered_hash", "set_hash"):
        _need(type(lineage[key]) is str and re.fullmatch(_SHA, lineage[key]) is not None, "frame.lineage." + key)
    return count, components


def freeze_materialized_frame(frame, components) -> bytes:
    """冻结完整列/值/顺序/来源；attrs不参与语义，不能丢弃有意义的index。"""
    try:
        _frame(frame, "frame", allow_empty=True)
        _need(type(frame.index) is pd.RangeIndex and frame.index.start == 0 and frame.index.step == 1
              and frame.index.stop == len(frame) and frame.index.name is None, "frame.index")
        _need(0 < len(frame.columns) <= MAX_FRAME_COLUMNS and len(frame) <= MAX_FRAME_BYTES, "frame.shape")
        _need(type(components) in (list, tuple) and 0 < len(components) <= len(frame.columns), "frame.components")
        proof = fingerprint_frame(frame, components=components)
        packet = {"schema": "killstata_materialized_frame", "version": 1, "rows": len(frame), "proof": proof,
                  "components": [list(c) for c in components],
                  "columns": [{"name": c, "dtype": str(frame[c].dtype), "values": [_cell(v, "frame." + c) for v in frame[c]]}
                              for c in frame.columns]}
        raw = _canonical_json(packet) + b"\n"
        _need(len(raw) <= MAX_FRAME_BYTES, "frame.bytes")
        read_materialized_frame(raw, expected_sha256=hashlib.sha256(raw).hexdigest(), expected_proof=proof)
        return raw
    except EngineError:
        raise
    except (ValueError, TypeError, KeyError, UnicodeError, OverflowError, RecursionError, AttributeError) as error:
        raise EngineError("INVALID_ARGUMENT", "物化帧无法无损封包；不能复用缓存。", field="frame") from error


def read_materialized_frame(raw: bytes, *, expected_sha256: str, expected_proof: dict) -> tuple:
    """expected SHA与完整proof必须来自调用方可信索引，不能取封包自报值。"""
    try:
        _need(type(expected_sha256) is str and re.fullmatch(_SHA, expected_sha256) is not None, "frame.expected_sha256")
        _need(type(raw) is bytes and 0 < len(raw) <= MAX_FRAME_BYTES
              and hashlib.sha256(raw).hexdigest() == expected_sha256, "frame.sha256")
        packet = _json(raw)
        count, components = _metadata(packet, len(raw))
        _need(type(expected_proof) is dict and _same(packet["proof"], expected_proof), "frame.expected_proof")
        frame = _decode_frame(packet["columns"], count)
        proof = fingerprint_frame(frame, components=components)
        _need(_same(proof, packet["proof"]) and _same(proof, expected_proof), "frame.proof")
        return frame, [tuple(c) for c in components]
    except EngineError:
        raise
    except (ValueError, TypeError, KeyError, UnicodeError, OverflowError, RecursionError, AttributeError) as error:
        raise EngineError("INVALID_ARGUMENT", "物化帧无法安全读回；不能复用缓存。", field="frame") from error
