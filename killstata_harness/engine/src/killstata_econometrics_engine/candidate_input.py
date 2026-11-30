"""Trusted candidate input preparation and isolated AR-F reference; no candidate imports or authority grants."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re

from .errors import EngineError
from .managed_execution import (_arci_environment, _arci_roles, _directories, _expected_preview,
                                _read, _recheck_preview, _UUID, _write_json)
from .research_identity import _canonical_json, _framed, _text

_ROLES = ("dependent", "endogenous", "instrument", "control")
_MAX_FRAME = 64 * 1024 * 1024


def _need(condition, field):
    if not condition:
        raise EngineError("INVALID_ARGUMENT", "候选输入准备或参考请求无效，未授予完成或核验资格。", field=field)


def _fields(value, names, field):
    _need(type(value) is dict and set(value) == set(names.split()), field)
    return value


def _roles(value):
    _fields(value, "dependent endogenous instrument control", "roles")
    roles = {key: _text(value[key], "roles." + key, 256) for key in _ROLES}
    _need(len(set(roles.values())) == 4, "roles")
    return roles


def _stable(file, maximum):
    _need(file.lstat().st_nlink == 1, "file")
    return _read(file, max_bytes=maximum)


def _write_bytes(file, raw):
    _need(type(raw) is bytes and 0 < len(raw) <= _MAX_FRAME, "frame.bytes")
    _directories(file.parent)
    with file.open("xb") as stream: stream.write(raw)
    return {"path": file.name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}


def prepare_candidate_input(manifest_path, output_directory):
    """Reproduce the approved full preview once; disclose only four numeric columns to the candidate."""
    from .ar_f import _vector
    from .data_changes import _cell, prepare_managed_data_with_preview
    from .materialized_frame import freeze_materialized_frame
    import numpy as np

    file, output = Path(manifest_path), Path(output_directory)
    _need(file.is_absolute() and output.is_absolute() and file.name == "candidate-execution.json" and len(file.parents) >= 4, "manifest.path")
    workspace, run_id = file.parents[3], file.parent.name
    _need(re.fullmatch(_UUID, workspace.name) and re.fullmatch(_UUID, run_id)
          and file == workspace / "inputs/.ks-managed" / run_id / "candidate-execution.json"
          and output == workspace / "repro" / ("candidate-" + run_id + "-prepared"), "manifest.path")
    raw, run = _stable(file, 2 * 1024 * 1024)
    _fields(run, "schema version workspaceId threadId turnId runId specId specRevision codeSHA256 spec preview", "manifest")
    _need(run["schema"] == "killstata_candidate_prepare" and type(run["version"]) is int and run["version"] == 1
          and run["workspaceId"] == workspace.name and run["runId"] == run_id and type(run["specRevision"]) is int and run["specRevision"] == 1, "manifest")
    for key, pattern in (("threadId", _UUID), ("specId", r"[a-f0-9]{16}"), ("codeSHA256", r"[a-f0-9]{64}")):
        _need(type(run[key]) is str and re.fullmatch(pattern, run[key]), key)
    _text(run["turnId"], "turnId", 128)
    roles = _arci_roles(run["spec"]); _need("codeRef" in run["spec"]["execution"], "spec.execution.codeRef")
    _directories(output.parent); _need(not os.path.lexists(output), "output")
    expected_file = file.with_name("expected-preview.json"); expected_raw, expected = _expected_preview(expected_file, run)
    cache = None; sidecar = file.with_name("prefix-cache.json")
    if os.path.lexists(sidecar):
        # This new entrypoint has checked its own canonical context; retain all original cache source/hash guards.
        from .prefix_cache import _PrefixCache
        cache = _PrefixCache(sidecar, output, run, run_id, run["codeSHA256"])
    options = {"prefix_cache": cache} if cache is not None else {}
    prepared, preview = prepare_managed_data_with_preview(file.with_name("manifest.json"), run["spec"]["execution"], **options)
    _need(prepared is not None and preview["status"] == "ready" and _canonical_json(preview) == _canonical_json(expected), "preview")
    _recheck_preview(expected_file, expected_raw)
    if cache is not None: cache.assert_current()
    data, components = prepared["data"], prepared["components"]; columns = [roles[key] for key in _ROLES]
    _need(len(data) > 3 and not set(columns) & {item[0] for item in components} and all(name in data.columns for name in columns), "frame")
    vectors = [_vector(data[name].to_numpy(copy=True), name) for name in columns]
    packet_columns = []
    for name in columns:
        dtype = str(data[name].dtype); _need(dtype in ("int64", "Int64", "float64", "Float64", "object"), "frame.dtype")
        values = [_cell(value, "frame." + name) for value in data[name]]
        _need(all(value[0] in ("int64", "float64") and (value[0] != "float64" or value[1] == "finite") for value in values), "frame.values")
        packet_columns.append({"name": name, "dtype": dtype, "values": values})
    packet = {"schema": "killstata_candidate_frame", "version": 1, "rows": len(data), "roles": roles, "columns": packet_columns}
    frame_raw = _canonical_json(packet) + b"\n"
    reference = data[columns + [item[0] for item in components]].copy(deep=True).reset_index(drop=True); reference.attrs = {}
    reference_raw = freeze_materialized_frame(reference, components)
    matrix = np.column_stack(vectors).astype("<f8")
    header = {"roles": roles, "rows": len(data), "columns": columns, "dtype": "float64-le"}
    matrix_sha = hashlib.sha256(b"KillStata.ar-f-matrix.v1\0" + _framed(_canonical_json(header)) + matrix.tobytes(order="C")).hexdigest()
    _need(_stable(file, 2 * 1024 * 1024)[0] == raw, "manifest.changed"); _recheck_preview(expected_file, expected_raw)
    if cache is not None: cache.assert_current()
    _directories(output.parent); output.mkdir()
    report = {"schema": "killstata_candidate_prepared", "version": 1,
              **{key: run[key] for key in ("workspaceId", "threadId", "turnId", "runId", "specId", "codeSHA256")},
              "preview": {"schema": "killstata_managed_preview_observations", "version": 1,
                          **{key: run[key] for key in ("workspaceId", "threadId", "turnId", "codeSHA256")}, "preparedRunId": run_id, "preview": preview},
              "frame": _write_bytes(output / "frame.json", frame_raw), "referenceFrame": _write_bytes(output / "reference-frame.json", reference_raw),
              "matrixSHA256": matrix_sha, "environment": _arci_environment()}
    _recheck_preview(expected_file, expected_raw); _need(_stable(file, 2 * 1024 * 1024)[0] == raw, "manifest.changed")
    if cache is not None: cache.assert_current()
    _write_json(output / "prepared.json", report)
    return report


def run_reference(manifest_path, output_directory):
    from .materialized_frame import read_materialized_frame
    from .managed_arci import fit_managed_ar_f
    from .ar_f_result import validate_ar_f_result

    file, output = Path(manifest_path), Path(output_directory)
    _need(file.is_absolute() and file.name == "reference-request.json" and file.parent.name == "inputs" and output == file.parent.parent / "repro", "reference.path")
    _directories(output); raw_request, request = _stable(file, 2 * 1024 * 1024)
    _fields(request, "schema version roles frame", "reference")
    _need(request["schema"] == "killstata_candidate_reference_request" and type(request["version"]) is int and request["version"] == 1, "reference")
    roles = _roles(request["roles"]); pin = _fields(request["frame"], "path sha256 bytes", "reference.frame")
    _need(pin["path"] == "reference-frame.json" and type(pin["sha256"]) is str and re.fullmatch(r"[a-f0-9]{64}", pin["sha256"])
          and type(pin["bytes"]) is int and 0 < pin["bytes"] <= _MAX_FRAME, "reference.frame")
    for name in ("reference.result.json", "reference.observed.json"):
        _need(not os.path.lexists(output / name), "reference.output")
    frame_file = file.parent / pin["path"]; raw, packet = _stable(frame_file, _MAX_FRAME)
    _need(len(raw) == pin["bytes"] and hashlib.sha256(raw).hexdigest() == pin["sha256"], "reference.frame")
    data, components = read_materialized_frame(raw, expected_sha256=pin["sha256"], expected_proof=packet["proof"])
    _need(list(data.columns) == [roles[key] for key in _ROLES] + [item[0] for item in components], "reference.columns")
    result, fit = fit_managed_ar_f(data, roles=roles, components=components, alpha=.05); validate_ar_f_result(result)
    _need(_stable(file, 2 * 1024 * 1024)[0] == raw_request and _stable(frame_file, _MAX_FRAME)[0] == raw, "reference.changed")
    observed = {"schema": "killstata_candidate_reference_observations", "version": 1, "roles": roles, "frame": pin, "fit": fit,
                "result": _write_json(output / "reference.result.json", result), "environment": _arci_environment()}
    _write_json(output / "reference.observed.json", observed)
    return observed


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("phase", choices=("prepare", "reference")); parser.add_argument("--manifest", required=True); parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        if args.phase == "prepare": prepare_candidate_input(args.manifest, args.output)
        else: run_reference(args.manifest, args.output)
        name = "prepared.json" if args.phase == "prepare" else "reference.observed.json"; raw = (Path(args.output) / name).read_bytes()
        print(json.dumps({"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})); return 0
    except EngineError as error:
        print(json.dumps(error.as_dict(), ensure_ascii=False)); return 1
    except (OSError, TypeError, ValueError, KeyError, UnicodeError, RecursionError, OverflowError):
        print(json.dumps(EngineError("INVALID_ARGUMENT", "候选输入准备或参考请求失败，未授予完成或核验资格。", field="candidate_input").as_dict(), ensure_ascii=False)); return 1


if __name__ == "__main__": raise SystemExit(main())
