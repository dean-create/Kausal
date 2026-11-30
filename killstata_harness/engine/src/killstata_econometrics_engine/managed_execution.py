"""固定入口的执行观测；私有批准与完成回执由 Gateway 独立核对。"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat

from .errors import EngineError
from .fs_safety import safe_open_read_flags
from .result_schema import DEFAULT_MAX_BYTES, validate_result_record
from .research_identity import _canonical_json

_UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


def _invalid(message: str, field="manifest"):
    raise EngineError("INVALID_ARGUMENT", message, field=field)


def _directories(directory: Path):
    for item in [*reversed(directory.parents), directory]:
        mode = item.lstat().st_mode
        if not stat.S_ISDIR(mode) or stat.S_ISLNK(mode):
            _invalid("固定入口路径不能含链接或非目录。", "path")


def _stamp(s):
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_mode


def _read(file: Path, *, max_bytes=2 * 1024 * 1024):
    _directories(file.parent)
    before = file.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_size > max_bytes:
        _invalid("执行清单须为有界普通文件。")
    with os.fdopen(os.open(file, safe_open_read_flags()), "rb") as handle:
        if _stamp(before) != _stamp(os.fstat(handle.fileno())):
            _invalid("执行清单发生变化。")
        raw = handle.read(before.st_size + 1)
        if len(raw) != before.st_size or _stamp(before) != _stamp(os.fstat(handle.fileno())) or _stamp(before) != _stamp(file.lstat()):
            _invalid("执行清单发生变化。")
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                _invalid("执行清单含重复字段。")
            result[key] = value
        return result
    def finite(text):
        value = float(text)
        if not math.isfinite(value):
            _invalid("执行清单不能含非有限数值。")
        return value
    return raw, json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_float=finite,
                           parse_constant=lambda _: _invalid("执行清单不能含非有限数值。"))


def _manifest(file: Path, output: Path):
    if not file.is_absolute() or not output.is_absolute() or file.name != "execution.json" or len(file.parents) < 4:
        _invalid("需要固定运行目录内的绝对执行清单。", "path")
    root, run = file.parents[3], file.parent.name
    if (not re.fullmatch(_UUID, root.name) or not re.fullmatch(_UUID, run)
            or file != root / "inputs" / ".ks-managed" / run / "execution.json"
            or output != root / "repro" / ("managed-" + run) / "outputs"):
        _invalid("执行清单与输出必须属于同一工作区/运行。", "path")
    raw, value = _read(file)
    fields = {"schema", "version", "workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256", "spec"}
    if type(value) is dict and value.get("version") in (2, 3):
        fields.add("preview")
    if type(value) is dict and value.get("version") == 3:
        fields.add("resultKind")
    if (type(value) is not dict or set(value) != fields or value["schema"] != "killstata_managed_execution"
            or type(value["version"]) is not int or value["version"] not in (1, 2, 3) or value["workspaceId"] != root.name
            or value["runId"] != run or type(value["specRevision"]) is not int or value["specRevision"] != 1):
        _invalid("执行清单格式或身份无效。")
    if value["version"] == 3 and value["resultKind"] != "arci":
        _invalid("执行清单结果类型无效。", "resultKind")
    for key, pattern in [("threadId", _UUID), ("specId", r"[0-9a-f]{16}"), ("codeSHA256", r"[0-9a-f]{64}")]:
        if not isinstance(value[key], str) or not re.fullmatch(pattern, value[key]):
            _invalid("执行清单身份无效。", key)
    turn = value["turnId"]
    if not isinstance(turn, str) or not turn or len(turn.encode("utf-8")) > 128 or any(ord(c) < 32 or ord(c) == 127 for c in turn):
        _invalid("执行清单回合身份无效。", "turnId")
    _directories(root / "repro")
    if os.path.lexists(output.parent):
        _invalid("运行目录已存在，不能覆盖或自动重试。", "output")
    return raw, value


def _expected_preview(file: Path, run):
    declaration = run["preview"]
    if (type(declaration) is not dict or set(declaration) != {"preparedRunId", "sha256", "bytes"}
            or not isinstance(declaration["preparedRunId"], str) or not re.fullmatch(_UUID, declaration["preparedRunId"])
            or not isinstance(declaration["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", declaration["sha256"])
            or type(declaration["bytes"]) is not int or not 0 < declaration["bytes"] <= DEFAULT_MAX_BYTES):
        _invalid("批准预览引用无效。", "preview")
    raw, envelope = _read(file, max_bytes=DEFAULT_MAX_BYTES)
    if len(raw) != declaration["bytes"] or hashlib.sha256(raw).hexdigest() != declaration["sha256"]:
        _invalid("批准预览原始字节不一致。", "preview")
    fields = {"schema", "version", "workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256", "preview"}
    if (type(envelope) is not dict or set(envelope) != fields
            or envelope["schema"] != "killstata_managed_preview_observations"
            or type(envelope["version"]) is not int or envelope["version"] != 1
            or any(envelope[key] != run[key] for key in ("workspaceId", "threadId", "codeSHA256"))
            or envelope["preparedRunId"] != declaration["preparedRunId"]):
        _invalid("批准预览归属或实现不一致。", "preview")
    turn = envelope["turnId"]
    if not isinstance(turn, str) or not turn or len(turn.encode("utf-8")) > 128 or any(ord(c) < 32 or ord(c) == 127 for c in turn):
        _invalid("批准预览回合身份无效。", "preview.turnId")
    preview = envelope["preview"]
    if (type(preview) is not dict or preview.get("status") != "ready"
            or _canonical_json(preview.get("plan")) != _canonical_json(run["spec"]["execution"])):
        _invalid("批准预览未就绪或执行方案不一致。", "preview")
    return raw, preview


def _recheck_preview(file, raw):
    if _read(file, max_bytes=DEFAULT_MAX_BYTES)[0] != raw:
        _invalid("执行期间批准预览发生变化。", "preview")


def _write_json(file: Path, value):
    raw = (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode("utf-8")
    if len(raw) > DEFAULT_MAX_BYTES:
        _invalid("运行观测超过结果文件上限。", file.name)
    with file.open("xb") as handle:
        handle.write(raw)
    return {"path": file.name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}


def _arci_roles(spec):
    from .managed_data import _plan
    from .managed_fit import _object, _name, _names

    _object(spec, "dependent explanatory controls sample fixedEffects clusterBy inference identification execution", "spec")
    y = _name(spec["dependent"], "spec.dependent")
    x = _names(spec["explanatory"], "spec.explanatory", 1, 1)[0]
    w = _names(spec["controls"], "spec.controls", 1, 1)[0]
    _names(spec["fixedEffects"], "spec.fixedEffects", 0, 0); _names(spec["clusterBy"], "spec.clusterBy", 0, 0)
    for key in ("sample", "inference", "identification"): _name(spec[key], "spec." + key, 600)
    model = _plan(spec["execution"])["model"]
    if model["engine"] != "killstata.ar_f@1" or len({y, x, w, model["instrument"]}) != 4:
        _invalid("AR-F需要四个明确且不同的原始角色列。", "spec")
    return {"dependent": y, "endogenous": x, "instrument": model["instrument"], "control": w}


def _arci_artifact(result, fit, roles, prepared, output):
    from .ar_f_result import validate_ar_f_result

    validate_ar_f_result(result)
    if (_canonical_json(result) != _canonical_json(fit["result"]) or fit["roles"] != roles
            or result["nobs"] != fit["physical_count"] or result["nobs"] != len(prepared["data"])):
        _invalid("AR-F结果与本次全行观测不一致。", "result")
    artifact = _write_json(output / "model.result.json", result)
    with (output / "model.result.csv").open("x", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle); writer.writerow(["lower", "upper", "lowerClosed", "upperClosed"])
        for interval in result["confidenceSet"]["intervals"]:
            writer.writerow(["" if interval[key] is None else repr(interval[key]) for key in ("lower", "upper")]
                            + ["true" if interval[key] else "false" for key in ("lowerClosed", "upperClosed")])
    return artifact


def _arci_environment():
    import platform
    import numpy as np
    import pandas as pd
    import scipy

    return {"python": platform.python_version(), "numpy": np.__version__, "pandas": pd.__version__, "scipy": scipy.__version__}


def _run_managed_execution(manifest_path, output_directory):
    """只执行有限计划；返回可核对事实，不签发批准或 completed 凭证。"""
    file, output = Path(manifest_path), Path(output_directory)
    try:
        raw, run = _manifest(file, output)
        from .managed_data import prepare_managed_data

        spec = run["spec"]
        if type(spec) is not dict or "execution" not in spec:
            _invalid("固定入口缺少完整执行规格。", "spec")
        if type(spec["execution"]) is dict and "codeRef" in spec["execution"]:
            _invalid("当前固定入口尚不执行候选codeRef，未准备数据或估计。", "spec.execution.codeRef")
        arci = run["version"] == 3
        model = spec["execution"].get("model") if type(spec["execution"]) is dict else None
        if arci != (type(model) is dict and model.get("engine") == "killstata.ar_f@1"):
            _invalid("执行版本与明确模型类型不一致。", "spec.execution.model")
        if arci: roles = _arci_roles(spec)
        cache = None
        if run["version"] in (2, 3):
            from .data_changes import prepare_managed_data_with_preview
            from .prefix_cache import open_prefix_cache

            expected_file = file.with_name("expected-preview.json")
            expected_raw, expected = _expected_preview(expected_file, run)
            cache = open_prefix_cache(file, output, run["codeSHA256"])
            options = {"prefix_cache": cache} if cache is not None else {}
            prepared, preview = prepare_managed_data_with_preview(file.with_name("manifest.json"), spec["execution"], **options)
            if prepared is None or preview["status"] != "ready" or _canonical_json(preview) != _canonical_json(expected):
                _invalid("实际候选表预览与批准预览不一致；没有执行估计。", "preview")
            _recheck_preview(expected_file, expected_raw)
            if cache is not None: cache.assert_current()
        else:
            prepared = prepare_managed_data(file.with_name("manifest.json"), spec["execution"])
        if arci:
            from .managed_arci import fit_managed_ar_f
            result, fit = fit_managed_ar_f(prepared["data"], roles=roles, components=prepared["components"], alpha=.05)
        else:
            from .managed_fit import fit_managed_feols
            from .save_result import save_result
            result, fit = fit_managed_feols(prepared["data"], spec=spec, components=prepared["components"])
        if cache is not None: cache.assert_current()
        if fit["expected"] != fit["actual"]:
            _invalid("预期来源与实际估计样本不一致。", "fit")
        if _read(file)[0] != raw:
            _invalid("执行期间清单发生变化。")
        if run["version"] in (2, 3):
            _recheck_preview(expected_file, expected_raw)
        _directories(output.parent.parent)  # 拟合可能耗时，落盘前重新核对 repro 祖先。
        output.parent.mkdir()  # 独占本次运行；失败保留过程，不覆盖旧运行。
        output.mkdir()
        if arci:
            artifact = _arci_artifact(result, fit, roles, prepared, output)
        else:
            record = save_result(result, output / "native.result.json", csv_table=False)
            if any(record.get(key) != value for key, value in fit["extracted"].items()) or record["nobs"] != fit["statistical_nobs"]:
                _invalid("保存结果与本次拟合观测不一致。", "result")
            # 固定入口的标签映射不改变数学量；JSON 引号区分原列名与截距。
            columns = {item["internal"]: item["original"] for item in fit["column_map"]}
            terms = {item["term"]: json.dumps(item["column"], ensure_ascii=False) if item["column"] is not None else "Intercept" for item in fit["term_map"]}
            record["dependent"] = columns[record["dependent"]]
            record["spec"] = json.dumps({key: spec[key] for key in ("dependent", "explanatory", "controls", "fixedEffects", "clusterBy")}, ensure_ascii=False)
            for name in ("coefficients", "vcov"):
                record[name]["names"] = [terms[name] for name in record[name]["names"]]
            record["fixed_effects"] = [columns[name] for name in record["fixed_effects"]]
            record["clusters"]["variables"] = [columns[name] for name in record["clusters"]["variables"]]
            record["clusters"]["counts"] = {columns[name]: count for name, count in record["clusters"]["counts"].items()}
            record["identity"] = {"run_id": run["runId"], "spec_id": run["specId"], "spec_revision": 1,
                                  "inputs": [{"source_ref": item["name"], "content_sha256": item["receipt"]["sha256"], "read_sha256": item["receipt"]["rowIdentity"]["readSha256"]} for item in prepared["reads"]],
                                  "code_sha256": run["codeSHA256"]}
            count = fit["physical_count"] if fit["physical_count"] == record["nobs"] else None
            reason = "固定入口已观测完整来源与实际行；Gateway尚未独立核对运行回执。"
            if count is None:
                reason += f"统计N={record['nobs']}与物理行数={fit['physical_count']}分别记录，count保持null。"
            record["analysis_sample"] = {"count": count, "identity_columns": [c[0] for c in prepared["components"]],
                                         "ordered_hash": fit["actual"]["ordered_hash"], "set_hash": fit["actual"]["set_hash"],
                                         "source_refs": list(dict.fromkeys(c[1] for c in prepared["components"])), "derivation_refs": ["run.observed.json"],
                                         "alignment": "unknown", "reason": reason}
            changed = ["/identity", "/analysis_sample", "/spec", "/dependent", "/coefficients/names", "/vcov/names", "/fixed_effects", "/clusters/variables", "/clusters/counts"]
            record["evidence"] = {key: value for key, value in record["evidence"].items() if not any(key == p or key.startswith(p + "/") for p in changed)}
            record["evidence"].update({p: {"source": "caller_declared" if p == "/identity" else "managed_execution", "reason": reason} for p in changed})
            record["evidence"]["/analysis_sample/alignment"] = {"source": "unknown", "reason": reason}
            if count is None:
                record["evidence"]["/analysis_sample/count"] = {"source": "unknown", "reason": reason}
            validate_result_record(record)
            artifact = _write_json(output / "model.result.json", record)
            with (output / "model.result.csv").open("x", newline="", encoding="utf-8") as handle:
                writer = csv.writer(handle); vectors = ("estimate", "std_error", "t", "p", "ci_low", "ci_high")
                writer.writerow(["term", *vectors])
                for i, term in enumerate(record["coefficients"]["names"]):
                    writer.writerow([term, *("" if record["coefficients"][key][i] is None else repr(record["coefficients"][key][i]) for key in vectors)])
        if spec["execution"].get("steps"):
            internal_cols = {c[0] for c in prepared["components"]}
            export_cols = [
                col for col in prepared["data"].columns
                if not (isinstance(col, str) and col.startswith("__ks_managed_row_")) and col not in internal_cols
            ]
            with (output / "prepared_panel.csv").open("x", newline="", encoding="utf-8") as handle:
                prepared["data"][export_cols].to_csv(handle, index=False)
        observed = {"schema": "killstata_managed_execution_observations", "version": run["version"],
                    **{key: run[key] for key in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256")},
                    "reads": prepared["reads"], "steps": prepared["steps"], "fit": fit, "result": artifact}
        if arci:
            observed.update(resultKind="arci", environment=_arci_environment())
        if run["version"] in (2, 3):
            _recheck_preview(expected_file, expected_raw)
            observed["preview"] = _write_json(output / "data.preview.observed.json", preview)
        reference = cache.finish(preview) if cache is not None else None
        _write_json(output / "run.observed.json", observed)  # 最后发布，仅观测，不是私有完成收据。
        return observed, reference
    except EngineError:
        raise
    except (OSError, ValueError, TypeError, KeyError, UnicodeError) as error:
        raise EngineError("INVALID_ARGUMENT", "固定执行失败，未签发完成回执。", field="execution") from error


def run_managed_execution(manifest_path, output_directory):
    return _run_managed_execution(manifest_path, output_directory)[0]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        result, cache_reference = _run_managed_execution(args.manifest, args.output)
        print(json.dumps({"runId": result["runId"], "result": result["result"],
                          **({"prefixCache": cache_reference} if cache_reference is not None else {})}, ensure_ascii=False))
        return 0
    except EngineError as error:
        print(json.dumps(error.as_dict(), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
