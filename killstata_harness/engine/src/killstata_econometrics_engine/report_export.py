"""从已固定的结果字节导出论文表图；不执行估计或解释代码。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re

from .errors import EngineError
from .managed_execution import _directories, _invalid, _read, _UUID
from .regtable import REPORT_PRESETS
from .result_schema import DEFAULT_MAX_BYTES

REPORT_FILES = ("table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx",
                "report.md", "coefficients.svg", "derivation.json")
AR_F_REPORT_FILES = (*REPORT_FILES[:7], "confidence-set.svg", REPORT_FILES[8])
MAX_REPORT_BYTES = 64 * 1024 * 1024
_OPTIONS_BASE = {"title", "interpretation", "limitations", "precision", "uncertainty", "stars"}
_OPTIONS_ALLOWED = _OPTIONS_BASE | {"preset"}


def _valid_options(opts):
    if (type(opts) is not dict or not _OPTIONS_BASE.issubset(opts)
            or not set(opts).issubset(_OPTIONS_ALLOWED)):
        return False
    if "preset" in opts and (not isinstance(opts["preset"], str) or opts["preset"] not in REPORT_PRESETS):
        return False
    return True


def _request(file: Path, output: Path):
    if (not file.is_absolute() or not output.is_absolute() or ".." in file.parts or ".." in output.parts
            or file.name != "request.json" or len(file.parents) < 4):
        _invalid("需要同工作区内的绝对报告请求与输出路径。", "path")
    root, export_id = file.parents[3], file.parent.name
    if (not re.fullmatch(_UUID, root.name) or not re.fullmatch(_UUID, export_id)
            or os.path.normcase(str(file)) != os.path.normcase(str(root / "inputs" / ".ks-reports" / export_id / "request.json"))
            or os.path.normcase(str(output)) != os.path.normcase(str(root / "repro" / ("report-" + export_id) / "files"))):
        _invalid("报告请求与输出必须属于同一工作区/导出。", "path")
    raw, request = _read(file)
    if type(request) is not dict:
        _invalid("报告请求的字段或身份无效。")
    schema = request.get("schema")
    if schema == "killstata_report_request":
        fields = {"schema", "version", "workspaceId", "deliveryId", "exportId", "models", "options"}
        if (set(request) != fields
                or type(request["version"]) is not int or request["version"] != 1
                or request["workspaceId"] != root.name or request["exportId"] != export_id
                or not isinstance(request["deliveryId"], str) or not re.fullmatch(_UUID, request["deliveryId"])
                or not _valid_options(request["options"])
                or type(request["models"]) is not list or not 1 <= len(request["models"]) <= 8):
            _invalid("报告请求的字段或身份无效。")
    elif schema == "killstata_matrix_report_request":
        fields = {"schema", "version", "workspaceId", "exportId", "sections", "models", "options"}
        if (set(request) != fields
                or type(request["version"]) is not int or request["version"] != 1
                or request["workspaceId"] != root.name or request["exportId"] != export_id
                or not _valid_options(request["options"])
                or type(request["sections"]) is not list or not 1 <= len(request["sections"]) <= 20
                or type(request["models"]) is not list or not 1 <= len(request["models"]) <= 100):
            _invalid("证据矩阵报告请求的字段或身份无效。")
    else:
        _invalid("报告请求的字段或身份无效。")
    _directories(output.parent)
    if os.path.lexists(output):
        _invalid("报告输出已存在，不能覆盖。", "output")
    return raw, request


def run_report_export(manifest_path, output_directory):
    """固定文件边界；成功清单只在全部派生文件写完后返回。"""
    try:
        file, output = Path(manifest_path), Path(output_directory)
        raw_request, request = _request(file, output)
        is_matrix = request["schema"] == "killstata_matrix_report_request"
        models, model_meta, sources = [], [], []
        has_ar_f = False
        req_keys = {"id", "label", "role", "file", "sha256", "bytes"}
        matrix_opt_keys = req_keys | {"deliveryId", "threadId", "sectionKey", "sectionTitle", "provenance", "verification", "credibilityTier", "credibilityLabel"}
        for index, model in enumerate(request["models"]):
            allowed_keys = matrix_opt_keys if is_matrix else req_keys
            if (type(model) is not dict or not req_keys.issubset(model) or not set(model).issubset(allowed_keys)
                    or model["file"] != f"model-{index}.json" or type(model["bytes"]) is not int
                    or not 0 < model["bytes"] <= DEFAULT_MAX_BYTES
                    or not isinstance(model["sha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", model["sha256"])):
                _invalid("报告来源须为逐项固定的结果文件。", "models")
            source = file.with_name(model["file"])
            raw, parsed = _read(source, max_bytes=DEFAULT_MAX_BYTES)
            if len(raw) != model["bytes"] or hashlib.sha256(raw).hexdigest() != model["sha256"]:
                _invalid("报告来源与已选冻结字节不一致。", "models")
            sources.append((source, raw))
            models.append({**{key: model[key] for key in ("id", "label", "role")}, "raw": raw})
            if is_matrix:
                meta = {k: v for k, v in model.items() if k != "file"}
                meta["content_sha256"] = model["sha256"]
                model_meta.append(meta)
            has_ar_f = has_ar_f or (type(parsed) is dict and parsed.get("schema") == "killstata_ar_f_result")

        if has_ar_f:
            if is_matrix or len(models) != 1:
                _invalid("AR-F报告只支持单一主结果。", "models")
            from .ar_f_report import build_ar_f_report as build
            names = AR_F_REPORT_FILES
            files = build(models, **request["options"])
        elif is_matrix:
            from .report import build_matrix_report
            names = REPORT_FILES
            files = build_matrix_report(models, sections=request["sections"], model_meta=model_meta, **request["options"])
        else:
            from .report import build_report as build
            names = REPORT_FILES
            files = build(models, **request["options"])
        if (type(files) is not dict or set(files) != set(names)
                or any(type(raw) is not bytes or len(raw) > 16 * 1024 * 1024 for raw in files.values())
                or sum(map(len, files.values())) > MAX_REPORT_BYTES):
            _invalid("报告派生文件的名称、类型或大小无效。", "report")
        if _read(file)[0] != raw_request or any(_read(source, max_bytes=DEFAULT_MAX_BYTES)[0] != raw for source, raw in sources):
            _invalid("报告生成期间来源或请求发生变化。", "report")
        _directories(output.parent)
        output.mkdir()
        manifest = []
        for name in names:
            _directories(output)
            raw = files[name]
            with (output / name).open("xb") as stream:
                stream.write(raw)
            manifest.append({"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        return {"schema": "killstata_report_files", "version": 1, "exportId": request["exportId"], "files": manifest}
    except EngineError:
        raise
    except ModuleNotFoundError as error:
        raise EngineError("DEPENDENCY_MISSING", "报告导出依赖不可用。", field="report") from error
    except (OSError, ValueError, TypeError, UnicodeError, RecursionError) as error:
        raise EngineError("INVALID_ARGUMENT", "报告导出未完成；未覆盖旧文件或签发成功清单。", field="report") from error


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        print(json.dumps(run_report_export(args.manifest, args.output), ensure_ascii=False))
        return 0
    except EngineError as error:
        print(json.dumps(error.as_dict(), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
