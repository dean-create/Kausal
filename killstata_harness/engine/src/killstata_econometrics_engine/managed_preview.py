"""固定预览入口；只记录数据诊断，私有批准由 Gateway 独立核对。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re

from .errors import EngineError
from .managed_execution import _directories, _invalid, _read, _UUID, _write_json


def _manifest(file: Path, output: Path):
    if (not file.is_absolute() or not output.is_absolute() or ".." in file.parts or ".." in output.parts
            or "\\" in str(file) or "\\" in str(output) or file.name != "preview-execution.json" or len(file.parents) < 4):
        _invalid("需要固定准备目录内的绝对预览清单。", "path")
    root, prepared = file.parents[3], file.parent.name
    if (not re.fullmatch(_UUID, root.name) or not re.fullmatch(_UUID, prepared)
            or file != root / "inputs" / ".ks-managed" / prepared / "preview-execution.json"
            or output != root / "repro" / ("preview-" + prepared)):
        _invalid("预览清单与输出必须属于同一工作区/准备运行。", "path")
    raw, value = _read(file)
    fields = {"schema", "version", "workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256", "spec"}
    if (type(value) is not dict or set(value) != fields or value["schema"] != "killstata_managed_preview"
            or type(value["version"]) is not int or value["version"] != 1 or value["workspaceId"] != root.name
            or value["preparedRunId"] != prepared):
        _invalid("预览清单格式或身份无效。")
    for key, pattern in [("threadId", _UUID), ("codeSHA256", r"[0-9a-f]{64}")]:
        if not isinstance(value[key], str) or not re.fullmatch(pattern, value[key]):
            _invalid("预览清单身份无效。", key)
    turn = value["turnId"]
    if not isinstance(turn, str) or not turn or len(turn.encode("utf-8")) > 128 or any(ord(c) < 32 or ord(c) == 127 for c in turn):
        _invalid("预览清单回合身份无效。", "turnId")
    if type(value["spec"]) is not dict or "execution" not in value["spec"]:
        _invalid("固定入口缺少完整预览规格。", "spec")
    _directories(output.parent)
    if os.path.lexists(output):
        _invalid("预览目录已存在，不能覆盖或自动重试。", "output")
    return raw, value


def _run_managed_preview(manifest_path, output_directory):
    """返回预览观测；ready/failed均非批准、completed或估计样本认证。"""
    try:
        file, output = Path(manifest_path), Path(output_directory)
        raw, run = _manifest(file, output)
        from .data_changes import preview_managed_data
        from .prefix_cache import open_prefix_cache

        cache = open_prefix_cache(file, output, run["codeSHA256"])
        options = {"prefix_cache": cache} if cache is not None else {}
        preview = preview_managed_data(file.with_name("manifest.json"), run["spec"]["execution"], **options)
        if cache is not None: cache.assert_current()
        if _read(file)[0] != raw:
            _invalid("预览期间清单发生变化。")
        _directories(output.parent)  # 计算后重新核对repro祖先，最后独占发布观测。
        output.mkdir()
        observed = {"schema": "killstata_managed_preview_observations", "version": 1,
                    **{key: run[key] for key in ("workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256")},
                    "preview": preview}
        _write_json(output / "preview.observed.json", observed)
        reference = cache.finish(preview) if cache is not None else None
        return observed, reference
    except EngineError:
        raise
    except (OSError, ValueError, TypeError, UnicodeError) as error:
        raise EngineError("INVALID_ARGUMENT", "固定预览失败，未签发批准或完成回执。", field="preview") from error


def run_managed_preview(manifest_path, output_directory):
    return _run_managed_preview(manifest_path, output_directory)[0]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        result, cache_reference = _run_managed_preview(args.manifest, args.output)
        raw = (Path(args.output) / "preview.observed.json").read_bytes()
        print(json.dumps({"preparedRunId": result["preparedRunId"], "status": result["preview"]["status"],
                          "preview": {"path": "preview.observed.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)},
                          **({"prefixCache": cache_reference} if cache_reference is not None else {})}, ensure_ascii=False))
        return 0
    except (EngineError, OSError) as error:
        if not isinstance(error, EngineError):
            error = EngineError("INVALID_ARGUMENT", "无法读取本次预览观测。", field="preview")
        print(json.dumps(error.as_dict(), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
