"""固定入口的私有物化前缀旁证；缓存不授批准，不改变语义预览。"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import os
from pathlib import Path
import platform
import re
import sys

import numpy as np
import pandas as pd

from .data_changes import fingerprint_frame
from .errors import EngineError
from .fs_safety import is_nt, is_secure_dir_stat, is_secure_file_stat, safe_open_read_flags, write_exclusive_in_dir
from .managed_execution import _read, _stamp, _UUID
from .materialized_frame import freeze_materialized_frame, read_materialized_frame, MAX_FRAME_BYTES
from .research_identity import _canonical_json
from .result_schema import DEFAULT_MAX_BYTES

MAX_CACHE_BYTES = 64 * 1024 * 1024
_SHA = r"[a-f0-9]{64}"
_VARIABLES = "PYTHONHASHSEED TZ LANG LC_ALL OMP_NUM_THREADS OPENBLAS_NUM_THREADS MKL_NUM_THREADS NUMEXPR_NUM_THREADS VECLIB_MAXIMUM_THREADS".split()
_STEP_FIELDS = "index parameters parametersHash prefixHash directInputs before effective after changed identityDelta".split()


def _need(condition, field):
    if not condition:
        raise EngineError("INVALID_ARGUMENT", "固定前缀缓存、当前输入或旁证发生变化；没有复用该缓存。", field="prefixCache." + field)


def _exact(value, fields, field):
    _need(type(value) is dict and set(value) == set(fields), field)
    return value


def _sha(value):
    return type(value) is str and re.fullmatch(_SHA, value) is not None


def _uuid(value):
    return type(value) is str and re.fullmatch(_UUID, value) is not None


def _same(left, right):
    return _canonical_json(left) == _canonical_json(right)


def _key(prefix, code, python, environment):
    _need(all(_sha(value) for value in (prefix, code, python, environment)), "key")
    return hashlib.sha256(b"KillStata.materialized-prefix.v1\0" + _canonical_json([prefix, code, python, environment])).hexdigest()


def _directories(directory):
    result = {}
    for current in [*reversed(directory.parents), directory]:
        value = current.lstat()
        _need(is_secure_dir_stat(value), "path")
        result[current] = (value.st_dev, value.st_ino, value.st_mode)
    return result


def _read_staged(file, maximum):
    directories = _directories(file.parent)
    before = file.lstat()
    _need(is_secure_file_stat(before, 0o444) and 0 < before.st_size <= maximum, "file")
    with os.fdopen(os.open(file, safe_open_read_flags()), "rb") as handle:
        _need(_stamp(before) == _stamp(os.fstat(handle.fileno())), "changed")
        raw = handle.read(before.st_size + 1)
        _need(len(raw) == before.st_size and _stamp(before) == _stamp(os.fstat(handle.fileno()))
              and _stamp(before) == _stamp(file.lstat()) and directories == _directories(file.parent), "changed")
    return raw, (_stamp(before), directories)


def _environment():
    executable = Path(sys.executable).resolve(strict=True)
    before = executable.stat()
    with executable.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
        _need(_stamp(before) == _stamp(os.fstat(handle.fileno())) == _stamp(executable.stat()), "python")
    return {"pythonVersion": sys.version, "pythonImplementation": platform.python_implementation(), "pythonSHA256": digest,
            "platform": {"system": platform.system(), "release": platform.release(), "machine": platform.machine(), "byteorder": sys.byteorder},
            "pandasVersion": pd.__version__, "numpyVersion": np.__version__, "variables": {key: os.environ.get(key) for key in _VARIABLES}}


def open_prefix_cache(manifest_file, output_directory, codeSHA256):
    """只读固定清单同级sidecar；旧入口缺少它时完整沿用原计算。"""
    file, output = Path(manifest_file), Path(output_directory)
    try:
        _need(file.is_absolute() and output.is_absolute() and len(file.parents) >= 4 and ".." not in file.parts and ".." not in output.parts
              and (is_nt() or ("\\" not in str(file) and "\\" not in str(output)))
              and file.name in ("preview-execution.json", "execution.json"), "path")
        _directories(file.parent)
        sidecar = file.with_name("prefix-cache.json")
        if not os.path.lexists(sidecar): return None
        _, run = _read(file)
        _need(type(run) is dict, "manifest")
        preview = file.name == "preview-execution.json"
        run_id = run.get("preparedRunId") if preview else run.get("runId")
        workspace = file.parents[3]
        execution = type(run.get("version")) is int and run["version"] == 2 and "resultKind" not in run
        if not preview and type(run.get("version")) is int and run["version"] == 3 and run.get("resultKind") == "arci":
            from .managed_data import _plan
            execution = _plan(run["spec"]["execution"])["model"]["engine"] == "killstata.ar_f@1"
        _need(_uuid(run_id) and _uuid(run.get("workspaceId")) and _uuid(run.get("threadId"))
              and file == workspace / "inputs" / ".ks-managed" / run_id / file.name
              and workspace.name == run["workspaceId"] and _sha(codeSHA256) and run.get("codeSHA256") == codeSHA256
              and (preview or execution), "identity")
        expected_output = workspace / "repro" / ("preview-" + run_id) if preview else workspace / "repro" / ("managed-" + run_id) / "outputs"
        _need(output == expected_output, "output")
        return _PrefixCache(sidecar, output, run, run_id, codeSHA256)
    except EngineError:
        raise
    except (OSError, ValueError, TypeError, KeyError, UnicodeError, RecursionError) as error:
        raise EngineError("INVALID_ARGUMENT", "无法稳定读取固定前缀缓存；没有执行估计。", field="prefixCache") from error


class _PrefixCache:
    def __init__(self, sidecar, output, run, run_id, code):
        self.sidecar, self.output, self.code = sidecar, output, code
        self.environment = _environment()
        self.environment_sha = hashlib.sha256(_canonical_json(self.environment)).hexdigest()
        self.python_sha = self.environment["pythonSHA256"]
        self.identity = {"workspaceId": run["workspaceId"], "threadId": run["threadId"], "runId": run_id}
        ancestor = output.parent
        while not os.path.lexists(ancestor): ancestor = ancestor.parent
        self.output_ancestors = _directories(ancestor)
        raw, snapshot = _read_staged(sidecar, DEFAULT_MAX_BYTES)
        _, doc = _read(sidecar, max_bytes=DEFAULT_MAX_BYTES)
        _exact(doc, "schema version workspaceId threadId runId codeSHA256 pythonSHA256 entries".split(), "input")
        _need(doc["schema"] == "killstata_prefix_cache_input" and type(doc["version"]) is int and doc["version"] == 2
              and all(doc[key] == value for key, value in self.identity.items())
              and doc["codeSHA256"] == code and doc["pythonSHA256"] == self.python_sha, "input.identity")
        entries = doc["entries"]
        _need(type(entries) is list and len(entries) <= 30, "entries")
        self.snapshots = {sidecar: (hashlib.sha256(raw).hexdigest(), len(raw), snapshot)}
        self.candidates = {}; total = 0
        for entry in entries:
            _exact(entry, "key prefixHash environmentSHA256 packet step source".split(), "entry")
            key = entry["key"]
            _need(key == _key(entry["prefixHash"], code, self.python_sha, entry["environmentSHA256"])
                  and key not in self.candidates, "entry.key")
            for field, suffix in (("packet", "frame"), ("step", "step")):
                reference = _exact(entry[field], ("path", "sha256", "bytes"), "entry." + field)
                _need(reference["path"] == "prefix-cache/" + key + "." + suffix + ".json" and _sha(reference["sha256"])
                      and type(reference["bytes"]) is int and 0 < reference["bytes"] <= MAX_FRAME_BYTES, "entry." + field)
                total += reference["bytes"]; _need(total <= MAX_CACHE_BYTES, "entry.size")
                file = sidecar.parent / reference["path"]; contents, snapshot = _read_staged(file, MAX_FRAME_BYTES)
                _need(len(contents) == reference["bytes"] and hashlib.sha256(contents).hexdigest() == reference["sha256"], "entry.sha256")
                self.snapshots[file] = (reference["sha256"], reference["bytes"], snapshot)
            step_file = sidecar.parent / entry["step"]["path"]
            _, step = _read(step_file, max_bytes=DEFAULT_MAX_BYTES)
            _exact(step, _STEP_FIELDS, "entry.step")
            _need(type(step["index"]) is int and 0 <= step["index"] < 30 and step["prefixHash"] == entry["prefixHash"]
                  and _sha(step["parametersHash"]), "entry.step")
            effective = _exact(step["effective"], ("cutoffs",), "entry.effective")
            _need(type(effective["cutoffs"]) is list and len(effective["cutoffs"]) <= 30, "entry.effective")
            changed = _exact(step["changed"], ("rows", "cells", "columns"), "entry.changed")
            _need(all(type(changed[key]) is int and 0 <= changed[key] <= 2**53 - 1 for key in ("rows", "cells"))
                  and type(changed["columns"]) is dict and len(changed["columns"]) <= 30
                  and all(type(value) is int and 0 <= value <= 2**53 - 1 for value in changed["columns"].values()), "entry.changed")
            _exact(step["after"], ("proof", "mapping", "statistics"), "entry.after")
            source = _exact(entry["source"], ("workspaceId", "threadId", "preparedRunId"), "entry.source")
            _need(all(_uuid(source[key]) for key in source), "entry.source")
            self.candidates[key] = deepcopy(entry), step
        self.entries = []; self.packets = {}; self.packet_bytes = 0; self.restored = {}
        self.assert_current()

    def assert_current(self):
        try:
            _need(all(_directories(file).get(file) == value for file, value in self.output_ancestors.items()), "output.changed")
            for file, (sha, size, snapshot) in self.snapshots.items():
                raw, actual = _read_staged(file, max(size, 1))
                _need(actual == snapshot and len(raw) == size and hashlib.sha256(raw).hexdigest() == sha, "changed")
        except OSError as error:
            raise EngineError("INVALID_ARGUMENT", "暂存前缀缓存路径或字节发生变化；拒绝本次复用。", field="prefixCache.changed") from error

    def restore(self, pending, frames):
        self.assert_current()
        key = _key(pending["prefixHash"], self.code, self.python_sha, self.environment_sha)
        candidate = self.candidates.get(key)
        if candidate is None: return None
        entry, step = candidate
        _need(entry["environmentSHA256"] == self.environment_sha and all(_same(step[field], pending[field])
              for field in ("index", "parameters", "parametersHash", "prefixHash", "directInputs", "before")), "step.before")
        for name, (frame, components) in frames.items():
            _need(_same(fingerprint_frame(frame, components=components), pending["before"][name]["proof"]), "step.input")
        packet = entry["packet"]; raw, _ = _read_staged(self.sidecar.parent / packet["path"], MAX_FRAME_BYTES)
        frame, components = read_materialized_frame(raw, expected_sha256=packet["sha256"], expected_proof=step["after"]["proof"])
        from .managed_data import _fact
        fact = {"parameters": deepcopy(pending["parameters"]), "before": {name: _fact(*value) for name, value in frames.items()},
                "after": _fact(frame, components), "changed": deepcopy(step["changed"])}
        self.restored[pending["index"]] = candidate
        self.assert_current()
        return (frame, components), fact, deepcopy(step["effective"])

    def record(self, semantic_step, frame, components):
        index, prefix = semantic_step["index"], semantic_step["prefixHash"]
        _need(index == len(self.entries), "step.order")
        key = _key(prefix, self.code, self.python_sha, self.environment_sha)
        entry = {"index": index, "status": "computed", "key": key, "prefixHash": prefix,
                 "packet": None, "step": None, "reason": None, "source": None}
        restored = self.restored.get(index)
        if restored is not None:
            original, step = restored
            _need(_same(semantic_step, step), "step.after")
            entry.update(status="reused", source=deepcopy(original["source"]))
            self.packet_bytes += original["packet"]["bytes"] + original["step"]["bytes"]
        else:
            try:
                raw = freeze_materialized_frame(frame, components)
                step_raw = _canonical_json(semantic_step) + b"\n"
            except EngineError as error:
                entry.update(status="uncached", reason="size_limit" if error.field == "frame.bytes" else "unsupported_frame")
            else:
                pair_bytes = len(raw) + len(step_raw)
                if pair_bytes + self.packet_bytes > MAX_CACHE_BYTES:
                    entry.update(status="uncached", reason="size_limit")
                else:
                    entry["packet"] = {"path": "prefix-cache/" + key + ".frame.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
                    entry["step"] = {"path": "prefix-cache/" + key + ".step.json", "sha256": hashlib.sha256(step_raw).hexdigest(), "bytes": len(step_raw)}
                    self.packets[key] = raw, step_raw; self.packet_bytes += pair_bytes
        self.entries.append(entry)

    def finish(self, preview):
        self.assert_current()
        _need(len(self.entries) == len(preview["steps"]), "report.steps")
        report = {"schema": "killstata_prefix_cache_report", "version": 2, **self.identity,
                  "codeSHA256": self.code, "pythonSHA256": self.python_sha, "environment": self.environment,
                  "environmentSHA256": self.environment_sha, "entries": self.entries}
        directories = _directories(self.output)
        if self.packets:
            (self.output / "prefix-cache").mkdir()
        packet_directories = _directories(self.output / "prefix-cache") if self.packets else None
        def write(file, raw):
            _need(_directories(self.output) == directories, "output.changed")
            expected = packet_directories if file.parent != self.output else directories
            _need(_directories(file.parent) == expected, "output.changed")
            try:
                write_exclusive_in_dir(
                    file,
                    raw,
                    expected[file.parent],
                    mode=0o600,
                    verify_parent=lambda: _need(_directories(file.parent) == expected, "output.changed"),
                )
            except OSError as error:
                raise EngineError("INVALID_ARGUMENT", "输出目录身份或状态发生变化；拒绝写入。", field="prefixCache.output.changed") from error
            return {"path": file.relative_to(self.output).as_posix(), "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
        for key, (raw, step_raw) in self.packets.items():
            write(self.output / "prefix-cache" / (key + ".frame.json"), raw)
            write(self.output / "prefix-cache" / (key + ".step.json"), step_raw)
        self.assert_current()
        return write(self.output / "prefix-cache.report.json", _canonical_json(report) + b"\n")
