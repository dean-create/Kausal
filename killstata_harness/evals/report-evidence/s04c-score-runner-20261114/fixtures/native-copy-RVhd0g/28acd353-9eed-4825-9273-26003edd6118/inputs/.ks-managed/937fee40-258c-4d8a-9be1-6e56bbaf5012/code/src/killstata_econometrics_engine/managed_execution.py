"""固定入口的执行观测；私有批准与完成回执由 Gateway 独立核对。"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import stat

from .errors import EngineError
from .result_schema import DEFAULT_MAX_BYTES, validate_result_record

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


def _read(file: Path):
    _directories(file.parent)
    before = file.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_size > 2 * 1024 * 1024:
        _invalid("执行清单须为有界普通文件。")
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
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
    return raw, json.loads(raw.decode("utf-8"), object_pairs_hook=pairs,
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
    if (type(value) is not dict or set(value) != fields or value["schema"] != "killstata_managed_execution"
            or type(value["version"]) is not int or value["version"] != 1 or value["workspaceId"] != root.name
            or value["runId"] != run or type(value["specRevision"]) is not int or value["specRevision"] != 1):
        _invalid("执行清单格式或身份无效。")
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


def _write_json(file: Path, value):
    raw = (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode("utf-8")
    if len(raw) > DEFAULT_MAX_BYTES:
        _invalid("运行观测超过结果文件上限。", file.name)
    with file.open("xb") as handle:
        handle.write(raw)
    return {"path": file.name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}


def run_managed_execution(manifest_path, output_directory):
    """只执行有限计划；返回可核对事实，不签发批准或 completed 凭证。"""
    file, output = Path(manifest_path), Path(output_directory)
    try:
        raw, run = _manifest(file, output)
        from .managed_data import prepare_managed_data
        from .managed_fit import fit_managed_feols
        from .save_result import save_result

        spec = run["spec"]
        if type(spec) is not dict or "execution" not in spec:
            _invalid("固定入口缺少完整执行规格。", "spec")
        prepared = prepare_managed_data(file.with_name("manifest.json"), spec["execution"])
        result, fit = fit_managed_feols(prepared["data"], spec=spec, components=prepared["components"])
        if fit["expected"] != fit["actual"]:
            _invalid("预期来源与实际估计样本不一致。", "fit")
        if _read(file)[0] != raw:
            _invalid("执行期间清单发生变化。")
        _directories(output.parent.parent)  # 拟合可能耗时，落盘前重新核对 repro 祖先。
        output.parent.mkdir()  # 独占本次运行；失败保留过程，不覆盖旧运行。
        output.mkdir()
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
        observed = {"schema": "killstata_managed_execution_observations", "version": 1,
                    **{key: run[key] for key in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256")},
                    "reads": prepared["reads"], "steps": prepared["steps"], "fit": fit, "result": artifact}
        _write_json(output / "run.observed.json", observed)  # 最后发布，仅观测，不是私有完成收据。
        return observed
    except EngineError:
        raise
    except (OSError, ValueError, TypeError, KeyError, UnicodeError) as error:
        raise EngineError("INVALID_ARGUMENT", "固定执行失败，未签发完成回执。", field="execution") from error


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        result = run_managed_execution(args.manifest, args.output)
        print(json.dumps({"runId": result["runId"], "result": result["result"]}, ensure_ascii=False))
        return 0
    except EngineError as error:
        print(json.dumps(error.as_dict(), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
