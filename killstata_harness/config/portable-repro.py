"""Offline, stdlib bootstrap for a fixed managed-v2 reproduction archive.

Hashes are consistency checks, not signatures. Packaged Python is trusted local
code: this process has no OS file/network sandbox and does not certify research.
No model requests, automatic dependency installation, or tolerance relaxation.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import signal
import stat
import subprocess
import sys
import unicodedata
import zipfile

MAX_BYTES = 300 * 1024 * 1024
MAX_FILES = 4096
META_BYTES = 2 * 1024 * 1024
RESULT_BYTES = 64 * 1024 * 1024
CODE_FILE_BYTES = 1024 * 1024
CODE_BYTES = 8 * 1024 * 1024
TIMEOUT = 600
EXPECTED = ("model.result.json", "model.result.csv", "run.observed.json", "data.preview.observed.json")
REPORT_FILES = ("table.json", "table.md", "table.csv", "table.tex", "table.docx", "table.xlsx", "report.md", "coefficients.svg", "derivation.json")
AR_F_REPORT_FILES = (*REPORT_FILES[:7], "confidence-set.svg", REPORT_FILES[-1])
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
SHA = re.compile(r"[0-9a-f]{64}")
NOTICE = "Fixed-byte engineering replay only; hashes are not signatures or scientific validation. Trusted local Python has no OS sandbox."
METADATA = {"README.md", "source/run.json", "source/prepared.json", "source/code-manifest.json", "source/execution.json", "source/expected-preview.json"}


class ReplayError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def need(value, code="archive_invalid"):
    if not value:
        raise ReplayError(code)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def encode(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")


def fields(value, names):
    need(type(value) is dict and set(value) == set(names.split()))
    return value


def count(value, maximum=MAX_BYTES):
    return type(value) is int and 0 <= value <= maximum


def text(value, maximum=4096):
    need(type(value) is str and bool(value) and len(value.encode("utf-8")) <= maximum
         and not any(unicodedata.category(c) in ("Cc", "Cs") for c in value))
    return value


def relative(value):
    text(value)
    need(not value.startswith("/") and not any(c in value for c in "\\:")
         and all(part and part not in (".", "..") for part in value.split("/")))
    return value


def fingerprint(value):
    fields(value, "sha256 bytes")
    need(type(value["sha256"]) is str and SHA.fullmatch(value["sha256"]) and count(value["bytes"]))
    return value


def parse(raw):
    def pairs(items):
        result = {}
        for key, value in items:
            need(key not in result)
            result[key] = value
        return result
    def number(value):
        result = float(value)
        need(math.isfinite(result))
        return result
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_float=number,
                           parse_constant=lambda _: need(False))
        def finite(item, depth=0):
            need(depth <= 128)
            if isinstance(item, (dict, list)):
                for child in item.values() if isinstance(item, dict) else item: finite(child, depth + 1)
        finite(value)
        return value
    except (ValueError, UnicodeError, RecursionError, OverflowError) as error:
        raise ReplayError("archive_invalid") from error


def stamp(value):
    return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns, value.st_mode


def directories(directory):
    identities = []
    for item in [*reversed(directory.parents), directory]:
        value = item.lstat()
        need(stat.S_ISDIR(value.st_mode) and not stat.S_ISLNK(value.st_mode), "source_changed")
        identities.append((str(item), value.st_dev, value.st_ino))
    return identities


def stable(file, maximum=MAX_BYTES, content=False):
    directories(file.parent)
    before = file.lstat()
    need(stat.S_ISREG(before.st_mode) and count(before.st_size, maximum), "source_changed")
    read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(file, read_flags)
    try:
        need(stamp(before) == stamp(os.fstat(fd)), "source_changed")
        hasher, chunks, size = hashlib.sha256(), [], 0
        while chunk := os.read(fd, 64 * 1024):
            size += len(chunk); need(size <= before.st_size and size <= maximum, "source_changed")
            hasher.update(chunk)
            if content: chunks.append(chunk)
        directories(file.parent)
        need(size == before.st_size and stamp(before) == stamp(os.fstat(fd)) == stamp(file.lstat()), "source_changed")
        return {"sha256": hasher.hexdigest(), "bytes": size, "stamp": stamp(before), "raw": b"".join(chunks)}
    finally:
        os.close(fd)


def role(name, version=1, arci=False):
    if name in ("__main__.py", "reproduce.py"): return "bootstrap"
    if version == 3:
        if name in ("README.md", "source/code-manifest.json", "source/run.json"): return "metadata"
        if name.startswith("source/inputs/") or name.startswith("source/workdir/"): return "input"
        if name.startswith("source/code/"): return "code"
        if name.startswith("source/outputs-code/"): return "script"
        if name.startswith("expected/"): return "expected"
        need(False)
    if name in METADATA: return "metadata"
    if name.startswith("source/inputs/"): return "input"
    if name.startswith("source/code/"): return "code"
    if name in {"expected/" + item for item in EXPECTED}: return "expected"
    if version == 2:
        if name in ("report/record.json", "report/renderer-manifest.json"): return "metadata"
        if name.startswith("report/code/"): return "renderer"
        if name in {"report/expected/" + item for item in (AR_F_REPORT_FILES if arci else REPORT_FILES)}: return "derived"
    need(False)


def archive(file):
    original = stable(file, MAX_BYTES)
    content, names, total = {}, set(), 0
    with file.open("rb") as handle:
        need(stamp(os.fstat(handle.fileno())) == original["stamp"], "source_changed")
        with zipfile.ZipFile(handle) as bundle:
            entries = bundle.infolist(); need(1 <= len(entries) <= MAX_FILES)
            need(sum(v.file_size for v in entries) <= MAX_BYTES)
            for info in entries:
                name = relative(info.orig_filename)
                key = unicodedata.normalize("NFC", name).casefold()
                need(info.filename == name and key not in names and not info.is_dir()
                     and not info.flag_bits & 65 and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                     and stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG) and not info.external_attr & 16)
                parts = key.split("/")
                need(not any("/".join(parts[:i]) in names for i in range(1, len(parts))))
                need(not any(previous.startswith(key + "/") for previous in names)); names.add(key)
                need(count(info.file_size))
            for info in entries:
                chunks, length = [], 0
                with bundle.open(info) as stream:
                    while chunk := stream.read(64 * 1024):
                        length += len(chunk); total += len(chunk)
                        need(length <= info.file_size and total <= MAX_BYTES)
                        chunks.append(chunk)
                need(length == info.file_size)
                content[info.filename] = b"".join(chunks)
        need(stamp(os.fstat(handle.fileno())) == original["stamp"], "source_changed")
    current = stable(file, MAX_BYTES); need(current == original, "source_changed")
    need("manifest.json" in content and len(content["manifest.json"]) <= META_BYTES)
    manifest = parse(content["manifest.json"])
    if type(manifest) is dict and manifest.get("version") == 3:
        fields(manifest, "schema version mode workspaceId deliveryId threadId entrypoint support codeDigest environment expected files")
        need(manifest["schema"] == "killstata_portable_reproduction" and type(manifest["version"]) is int and manifest["version"] == 3 and manifest["mode"] == "script")
        for key in ("workspaceId", "deliveryId", "threadId"): need(type(manifest[key]) is str and UUID.fullmatch(manifest[key]))
        need(type(manifest["codeDigest"]) is str and SHA.fullmatch(manifest["codeDigest"]) and type(manifest["files"]) is list and len(manifest["files"]) == len(content) - 1)
        arci = False
    else:
        arci = type(manifest) is dict and manifest.get("resultKind") == "arci"
        fields(manifest, "schema version workspaceId deliveryId threadId runId codeDigest environment expected files" + (" report" if type(manifest) is dict and manifest.get("version") == 2 else "") + (" resultKind" if arci else ""))
        need(manifest["schema"] == "killstata_portable_reproduction" and type(manifest["version"]) is int and manifest["version"] in (1, 2))
        for key in ("workspaceId", "deliveryId", "threadId", "runId"): need(type(manifest[key]) is str and UUID.fullmatch(manifest[key]))
        need(type(manifest["codeDigest"]) is str and SHA.fullmatch(manifest["codeDigest"]) and type(manifest["files"]) is list and len(manifest["files"]) == len(content) - 1)
    selected = set()
    for item in manifest["files"]:
        fields(item, "path sha256 bytes role"); name = relative(item["path"])
        need(name != "manifest.json" and name not in selected and name in content and item["role"] == role(name, manifest["version"], arci))
        fingerprint({key: item[key] for key in ("sha256", "bytes")})
        need(len(content[name]) == item["bytes"] and digest(content[name]) == item["sha256"])
        if item["role"] == "metadata": need(len(content[name]) <= (RESULT_BYTES if name == "source/expected-preview.json" else META_BYTES))
        selected.add(name)
    need(selected == set(content) - {"manifest.json"})
    return manifest, content, original


def script_bindings(manifest, content):
    entrypoint = relative(manifest["entrypoint"])
    need(entrypoint.endswith(".py"))
    need(type(manifest["support"]) is list and len(manifest["support"]) <= 512)
    support_paths = []
    seen_scripts = {entrypoint}
    for item in manifest["support"]:
        rel = relative(item)
        need(rel not in seen_scripts)
        seen_scripts.add(rel)
        support_paths.append(rel)
    script_entries = {"source/outputs-code/" + rel for rel in seen_scripts}
    for name in script_entries:
        need(name in content and count(len(content[name]), CODE_FILE_BYTES))
    actual_script_entries = {name for name in content if name.startswith("source/outputs-code/")}
    need(actual_script_entries == script_entries)

    env_meta = manifest["environment"]
    need(type(env_meta) is dict and len(env_meta) <= 128)
    for k, v in env_meta.items():
        text(k, 128)
        need(type(v) is str and len(v.encode("utf-8")) <= 256
             and not any(unicodedata.category(c) in ("Cc", "Cs") for c in v))

    code_names = sorted(name.removeprefix("source/code/") for name in content if name.startswith("source/code/"))
    need(1 <= len(code_names) <= 512)
    serialized, code_size = [], 0
    for name in code_names:
        relative(name)
        need(name in ("pyproject.toml", "requirements.lock") or (name.startswith("src/") and name.endswith(".py")))
        raw = content["source/code/" + name]
        need(count(len(raw), CODE_FILE_BYTES))
        code_size += len(raw); need(code_size <= CODE_BYTES)
        serialized.append({"path": name, "sha256": digest(raw), "bytes": len(raw)})
    need({"requirements.lock", "src/killstata_econometrics_engine/__init__.py"} <= set(code_names))
    need(digest(b"KillStata.managed-code.v1\0" + encode(serialized).rstrip(b"\n")) == manifest["codeDigest"])

    need(type(manifest["expected"]) is list and 1 <= len(manifest["expected"]) <= 512)
    expected_entries, seen_expected = set(), set()
    for item in manifest["expected"]:
        fields(item, "path sha256 bytes")
        rel = relative(item["path"])
        need(rel not in seen_expected and rel not in seen_scripts); seen_expected.add(rel)
        name = "expected/" + rel; expected_entries.add(name)
        need(name in content and {"sha256": digest(content[name]), "bytes": len(content[name])} == fingerprint({key: item[key] for key in ("sha256", "bytes")}))
    actual_expected_entries = {name for name in content if name.startswith("expected/")}
    need(actual_expected_entries == expected_entries)

    input_entries = {name for name in content if name.startswith("source/inputs/") or name.startswith("source/workdir/")}
    for name in input_entries:
        rel = name.removeprefix("source/inputs/") if name.startswith("source/inputs/") else name.removeprefix("source/workdir/")
        relative(rel)
        if name.startswith("source/inputs/") and rel.startswith(".ks-meta/") and rel.endswith(".read.json"):
            parse(content[name])

    metadata_entries = {name for name in content if name in ("README.md", "source/code-manifest.json", "source/run.json")}
    need("README.md" in metadata_entries)
    allowed = {"manifest.json", "__main__.py", "reproduce.py", *metadata_entries, *input_entries, *("source/code/" + name for name in code_names), *script_entries, *expected_entries}
    need(set(content) == allowed)
    return entrypoint, support_paths


def script_environment(declared_env, lock):
    checked = environment(None, lock)
    py_ver = declared_env.get("python")
    if isinstance(py_ver, str) and re.fullmatch(r"[0-9][A-Za-z0-9.!+_-]*", py_ver):
        need(checked["actual"]["python"] == py_ver, "environment_mismatch")
    ext_checked = {}
    for name, version in declared_env.items():
        if not version:
            continue
        if name.startswith("ext:"):
            pkg_name = re.sub("[-_.]+", "-", name.removeprefix("ext:")).lower()
            need(bool(pkg_name), "environment_mismatch")
            try:
                installed = importlib.metadata.version(pkg_name)
            except importlib.metadata.PackageNotFoundError as error:
                raise ReplayError("environment_mismatch") from error
            need(installed == version, "environment_mismatch")
            ext_checked[pkg_name] = installed
            continue
        key = re.sub("[-_.]+", "-", name).lower()
        if key in checked["lockedDependencies"]:
            need(checked["lockedDependencies"][key] == version, "environment_mismatch")
    return {**checked, "extensions": ext_checked, "declared": declared_env}


def _parse_cross_os_abs_path(raw_root):
    value = text(raw_root)
    need(not any(ord(c) < 32 or ord(c) == 127 for c in value))
    pure = PurePosixPath(value) if value.startswith("/") else PureWindowsPath(value)
    need(pure.is_absolute() and str(pure) == value and ".." not in pure.parts)
    return pure


def _child_path():
    parts = [os.path.dirname(sys.executable)]
    if os.name == "nt":
        sys_root = os.environ.get("SystemRoot") or os.environ.get("WINDIR") or "C:\\Windows"
        parts.extend([str(PureWindowsPath(sys_root) / "System32"), sys_root])
    else:
        parts.extend(["/usr/bin", "/bin"])
    return os.pathsep.join(parts)


def _nt_env_extras(tmp_dir):
    if os.name != "nt":
        return {}
    extras = {"TEMP": str(tmp_dir), "TMP": str(tmp_dir)}
    sys_root = os.environ.get("SystemRoot") or os.environ.get("WINDIR")
    if sys_root:
        extras["SystemRoot"] = sys_root
    return extras


def _script_pythonpath(code_src):
    primary = str(code_src)
    parts = [primary]
    seen = {os.path.normcase(os.path.normpath(primary))}
    raw = os.environ.get("PYTHONPATH", "")
    if raw:
        for item in raw.split(os.pathsep):
            entry = item.strip()
            if not entry:
                continue
            norm = os.path.normcase(os.path.normpath(entry))
            if norm in seen:
                continue
            seen.add(norm)
            parts.append(entry)
    return os.pathsep.join(parts)


def bindings(manifest, content):
    arci = manifest.get("resultKind") == "arci"
    kind_field = " resultKind" if arci else ""
    run = fields(parse(content["source/run.json"]), "schema version workspaceId deliveryId threadId turnId runId specId specRevision spec executionBinding codeDigest executionSHA256 preview artifacts environment" + kind_field)
    need(run["schema"] == "killstata_portable_run" and type(run["version"]) is int and run["version"] == 1)
    for key in ("workspaceId", "deliveryId", "threadId", "runId", "codeDigest", "environment"): need(run[key] == manifest[key])
    if arci: need(run["resultKind"] == "arci")
    text(run["turnId"], 128); need(type(run["specId"]) is str and re.fullmatch("[0-9a-f]{16}", run["specId"]) and type(run["specRevision"]) is int and run["specRevision"] == 1)
    environment = fields(run["environment"], "python numpy pandas scipy" + ("" if arci else " pyfixest"))
    for value in environment.values(): need(type(value) is str and re.fullmatch(r"[0-9][A-Za-z0-9.!+_-]*", value), "environment_mismatch")
    prepared = fields(parse(content["source/prepared.json"]), "schema version status workspaceId workspaceRoot runId reads inputs")
    code = fields(parse(content["source/code-manifest.json"]), "schema version status workspaceId workspaceRoot runId digest files")
    execution = fields(parse(content["source/execution.json"]), "schema version workspaceId threadId turnId runId specId specRevision codeSHA256 spec preview" + kind_field)
    need(prepared["schema"] == "killstata_managed_inputs" and type(prepared["version"]) is int and prepared["version"] == 1 and prepared["status"] == "prepared")
    need(code["schema"] == "killstata_managed_code" and type(code["version"]) is int and code["version"] == 1 and code["status"] == "code_prepared")
    need(execution["schema"] == "killstata_managed_execution" and type(execution["version"]) is int and execution["version"] == (3 if arci else 2))
    if arci: need(execution["resultKind"] == "arci")
    for record in (prepared, code):
        need(record["workspaceId"] == run["workspaceId"] and record["runId"] == run["runId"])
    original_root = _parse_cross_os_abs_path(prepared["workspaceRoot"]); need(original_root.name == run["workspaceId"])
    need(code["workspaceRoot"] == str(original_root) and code["digest"] == run["codeDigest"])
    for key in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "spec"): need(execution[key] == run[key])
    need(execution["codeSHA256"] == run["codeDigest"] and digest(content["source/execution.json"]) == run["executionSHA256"])
    binding = fields(run["executionBinding"], "preparedRunId productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256")
    need(type(binding["preparedRunId"]) is str and UUID.fullmatch(binding["preparedRunId"]))
    for key, value in binding.items():
        if key != "preparedRunId": need(type(value) is str and SHA.fullmatch(value))
    preview = fields(run["preview"], "preparedRunId expected observed previewDigest")
    need(preview["preparedRunId"] == binding["preparedRunId"] and type(preview["previewDigest"]) is str and SHA.fullmatch(preview["previewDigest"]))
    fingerprint(preview["expected"])
    need(execution["preview"] == {"preparedRunId": preview["preparedRunId"], **preview["expected"]})
    expected_raw = content["source/expected-preview.json"]
    need({"sha256": digest(expected_raw), "bytes": len(expected_raw)} == preview["expected"])
    envelope = fields(parse(expected_raw), "schema version workspaceId threadId turnId preparedRunId codeSHA256 preview")
    need(envelope["schema"] == "killstata_managed_preview_observations" and type(envelope["version"]) is int and envelope["version"] == 1)
    for key in ("workspaceId", "threadId"): need(envelope[key] == run[key])
    text(envelope["turnId"], 128)
    need(envelope["preparedRunId"] == preview["preparedRunId"] and envelope["codeSHA256"] == run["codeDigest"])
    need(type(run["spec"]) is dict and type(run["spec"].get("execution")) is dict)
    plan = run["spec"]["execution"]
    if arci: need(type(plan.get("model")) is dict and plan["model"].get("engine") == "killstata.ar_f@1" and "codeRef" not in plan)
    need(type(envelope["preview"]) is dict and envelope["preview"].get("status") == "ready" and envelope["preview"].get("plan") == plan)
    need(prepared["reads"] == plan.get("reads") and type(prepared["reads"]) is list and type(prepared["inputs"]) is list)
    input_paths, input_names = set(), []
    for read in prepared["reads"]:
        fields(read, "name inputName"); text(read["name"], 128); name = relative(read["inputName"])
        need("/" not in name and not name.startswith("."))
        if name not in input_names: input_names.append(name)
    need([item.get("inputName") for item in prepared["inputs"]] == input_names)
    for item in prepared["inputs"]:
        fields(item, "inputName sha256 bytes confirmation effectiveReadSHA256"); need(item["effectiveReadSHA256"] is None)
        name = "source/inputs/" + item["inputName"]; input_paths.add(name)
        need(name in content and {"sha256": digest(content[name]), "bytes": len(content[name])} == fingerprint({key: item[key] for key in ("sha256", "bytes")}))
        if item["confirmation"] is not None:
            confirmation = fingerprint(item["confirmation"]); name = "source/inputs/.ks-meta/" + item["inputName"] + ".read.json"; input_paths.add(name)
            need(name in content and {"sha256": digest(content[name]), "bytes": len(content[name])} == confirmation)
            parse(content[name])
        else: need(Path(item["inputName"]).suffix.lower() not in (".xls", ".xlsx", ".xlsm"))
    need(type(code["files"]) is list and 1 <= len(code["files"]) <= 512)
    code_paths, serialized, code_size = set(), [], 0
    for item in code["files"]:
        fields(item, "path sha256 bytes"); name = relative(item["path"])
        need(name in ("pyproject.toml", "requirements.lock") or name.startswith("src/") and name.endswith(".py"))
        need(count(item["bytes"], CODE_FILE_BYTES) and name not in code_paths)
        code_size += item["bytes"]; need(code_size <= CODE_BYTES); code_paths.add(name)
        need("source/code/" + name in content and {"sha256": digest(content["source/code/" + name]), "bytes": len(content["source/code/" + name])} == fingerprint({key: item[key] for key in ("sha256", "bytes")}))
        serialized.append({"path": name, "sha256": item["sha256"], "bytes": item["bytes"]})
    need({"pyproject.toml", "requirements.lock", "src/killstata_econometrics_engine/__init__.py", "src/killstata_econometrics_engine/managed_execution.py"} <= code_paths)
    need(digest(b"KillStata.managed-code.v1\0" + encode(serialized).rstrip(b"\n")) == run["codeDigest"])
    need(type(manifest["expected"]) is list and len(manifest["expected"]) == 4 and type(run["artifacts"]) is list and len(run["artifacts"]) == 4)
    for name, expected, artifact in zip(EXPECTED, manifest["expected"], run["artifacts"]):
        fields(expected, "path sha256 bytes"); fields(artifact, "path sha256 bytes")
        need(expected["path"] == name and artifact == {**expected, "path": "managed/" + run["runId"] + "/" + name})
        raw = content["expected/" + name]
        need({"sha256": digest(raw), "bytes": len(raw)} == fingerprint({key: expected[key] for key in ("sha256", "bytes")}))
    need(preview["observed"] == run["artifacts"][3])
    result, observed, actual_preview = (parse(content["expected/" + name]) for name in (EXPECTED[0], EXPECTED[2], EXPECTED[3]))
    need(actual_preview == envelope["preview"] and type(result) is dict and type(observed) is dict)
    need(observed.get("schema") == "killstata_managed_execution_observations" and type(observed.get("version")) is int and observed["version"] == (3 if arci else 2))
    for key in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision"): need(observed.get(key) == run[key])
    need(observed.get("codeSHA256") == run["codeDigest"] and observed.get("result") == manifest["expected"][0] and observed.get("preview") == manifest["expected"][3])
    if arci:
        fields(observed, "schema version workspaceId threadId turnId runId specId specRevision codeSHA256 reads steps fit result resultKind preview environment")
        need(observed["resultKind"] == "arci" and observed["environment"] == environment)
        fit = fields(observed["fit"], "schema version entrypoint roles parameters input expected actual input_mapping used_mapping used_positions dropped_positions physical_count matrix_sha256 result")
        need(fit["schema"] == "killstata_managed_ar_f_observations" and type(fit["version"]) is int and fit["version"] == 1
             and fit.get("entrypoint") == "fit_managed_ar_f" and fit.get("result") == result)
        ar_f_result(result)
        check_ar_f_observations(run["spec"], fit, observed, actual_preview)
    else:
        identity = result.get("identity")
        need(type(identity) is dict and identity.get("run_id") == run["runId"] and identity.get("spec_id") == run["specId"] and identity.get("spec_revision") == 1 and identity.get("code_sha256") == run["codeDigest"])
        need(result.get("environment") == {key: environment[key] for key in ("python", "numpy", "pandas", "scipy")} and observed.get("fit", {}).get("library_version") == environment["pyfixest"])
    allowed = {"manifest.json", "__main__.py", "reproduce.py", *METADATA, *input_paths, *("source/code/" + name for name in code_paths), *("expected/" + name for name in EXPECTED)}
    if manifest["version"] == 2: allowed.update(report_bindings(manifest, content))
    need(set(content) == allowed)
    return run, prepared, original_root


def check_ar_f_observations(spec, fit, observed, preview):
    roles = fields(fit["roles"], "dependent endogenous instrument control")
    explanatory, controls = spec.get("explanatory"), spec.get("controls")
    need(type(explanatory) is list and len(explanatory) == 1 and type(controls) is list and len(controls) == 1)
    need(roles == {"dependent": spec.get("dependent"), "endogenous": explanatory[0],
                   "instrument": spec["execution"]["model"].get("instrument"), "control": controls[0]})
    for value in roles.values(): text(value, 256)
    need(len(set(roles.values())) == 4 and type(fit["matrix_sha256"]) is str and SHA.fullmatch(fit["matrix_sha256"]))
    parameters = fields(fit["parameters"], "alpha intercept homoskedastic missing")
    need(type(parameters["alpha"]) is float and parameters["alpha"] == .05 and parameters["intercept"] is True
         and parameters["homoskedastic"] is True and parameters["missing"] == "error")
    reads, steps = preview.get("reads"), preview.get("steps")
    need(type(reads) is list and all(type(read) is dict and "state" in read for read in reads) and type(steps) is list)
    need(observed["reads"] == [{key: value for key, value in read.items() if key != "state"} for read in reads])

    def snapshot(state):
        need(type(state) is dict and type(state.get("proof")) is dict)
        proof = state["proof"]
        need(count(proof.get("rows")) and type(proof.get("lineage")) is dict)
        return {"rows": proof["rows"], "lineage": proof["lineage"]}

    descriptions = []
    for step in steps:
        need(type(step) is dict and type(step.get("before")) is dict and all(key in step for key in ("index", "parameters", "after", "changed")))
        descriptions.append({"index": step["index"], "parameters": step["parameters"],
                             "before": {name: snapshot(state) for name, state in step["before"].items()},
                             "after": snapshot(step["after"]), "changed": step["changed"]})
    need(observed["steps"] == descriptions)
    result = fit["result"]
    final = preview.get("final")
    proof = snapshot(final)
    need(proof["rows"] == result["nobs"] and fit["input"] == fit["expected"] == fit["actual"] == proof["lineage"])
    need(type(final.get("mapping")) is list and len(final["mapping"]) == result["nobs"])
    positions = fit["used_positions"]
    need(type(fit["physical_count"]) is int and fit["physical_count"] == result["nobs"]
         and fit["input_mapping"] == fit["used_mapping"] == final["mapping"]
         and type(positions) is list and len(positions) == result["nobs"]
         and all(type(value) is int and value == index for index, value in enumerate(positions)) and fit["dropped_positions"] == [])


def ar_f_result(result):
    """Preflight the data without importing any archived analysis code."""
    fields(result, "schema version nobs alpha dfn dfd confidenceSet")
    need(result["schema"] == "killstata_ar_f_result" and type(result["version"]) is int and result["version"] == 1
         and type(result["alpha"]) is float and result["alpha"] == .05 and type(result["dfn"]) is int and result["dfn"] == 1
         and count(result["nobs"], 2**53 - 1) and result["nobs"] > 3 and type(result["dfd"]) is int and result["dfd"] == result["nobs"] - 3)
    intervals = fields(result["confidenceSet"], "intervals")["intervals"]
    need(type(intervals) is list and len(intervals) <= 2)
    for interval in intervals:
        fields(interval, "lower upper lowerClosed upperClosed")
        for key in ("lower", "upper"):
            number = interval[key]
            if number is not None:
                need(type(number) in (int, float))
                try: converted = float(number)
                except OverflowError as error: raise ReplayError("archive_invalid") from error
                need(math.isfinite(converted) and (type(number) is not int or int(converted) == number))
            need(interval[key + "Closed"] is (number is not None))
        need(interval["lower"] is None or interval["upper"] is None or interval["lower"] <= interval["upper"])
    if len(intervals) == 2:
        left, right = intervals
        need(left["lower"] is None and right["upper"] is None and left["upper"] is not None and right["lower"] is not None and left["upper"] < right["lower"])


def report_text(value, maximum, nonempty=False):
    need(type(value) is str and len(value) <= maximum and (not nonempty or bool(value.strip()))
         and not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", value))


def report_bindings(manifest, content):
    arci = manifest.get("resultKind") == "arci"
    header = fields(manifest["report"], "id rendererDigest rendererOrigin")
    need(type(header["id"]) is str and UUID.fullmatch(header["id"]) and type(header["rendererDigest"]) is str and SHA.fullmatch(header["rendererDigest"]))
    need(header["rendererOrigin"] in ("captured_before_execution", "recovered_exact_fingerprint"))
    record = fields(parse(content["report/record.json"]), "schema version id workspaceId deliveryId threadId createdAt rendererFingerprint options models files notice" + (" resultKind" if arci else ""))
    if arci: need(record["resultKind"] == "arci")
    need(record["schema"] == "killstata_report" and type(record["version"]) is int and record["version"] == 1 and record["id"] == header["id"] and count(record["createdAt"], 2**53 - 1))
    for key in ("workspaceId", "deliveryId", "threadId"): need(record[key] == manifest[key])
    report_text(record["notice"], 4000)
    need(record["rendererFingerprint"] == header["rendererDigest"] and type(record["models"]) is list and len(record["models"]) == 1)
    model = fields(record["models"][0], "id path label role sha256 bytes")
    for key in ("id", "label"): report_text(model[key], 500, True)
    relative(model["path"])
    need(model["role"] in ("main", "robustness", "exploratory"))
    need(fingerprint({key: model[key] for key in ("sha256", "bytes")}) == {key: manifest["expected"][0][key] for key in ("sha256", "bytes")})
    need(type(record["options"]) is dict)
    options = fields(record["options"], "title interpretation limitations precision uncertainty stars" + (" preset" if "preset" in record["options"] else ""))
    report_text(options["title"], 500, True)
    for key in ("interpretation", "limitations"): report_text(options[key], 100000)
    preset = options.get("preset", "default")
    need(type(options["precision"]) is int and 0 <= options["precision"] <= 12 and options["uncertainty"] in ("se", "ci", "t") and type(options["stars"]) is bool and preset in ("default", "ej_zh", "glsj_zh", "aer", "qje", "jpe"))
    if arci: need(options["uncertainty"] == "ci" and options["stars"] is False and preset == "default" and model["role"] == "main")
    renderer = fields(parse(content["report/renderer-manifest.json"]), "schema version workspaceId reportId origin digest files")
    need(renderer["schema"] == "killstata_report_renderer" and type(renderer["version"]) is int and renderer["version"] == 1 and renderer["workspaceId"] == manifest["workspaceId"] and renderer["reportId"] == header["id"] and renderer["origin"] == header["rendererOrigin"] and renderer["digest"] == header["rendererDigest"])
    need(type(renderer["files"]) is list and 1 <= len(renderer["files"]) <= 512)
    allowed, code_names, serialized, size = {"report/record.json", "report/renderer-manifest.json"}, set(), [], 0
    for item in renderer["files"]:
        fields(item, "path sha256 bytes"); name = relative(item["path"])
        need(name in ("pyproject.toml", "requirements.lock") or name.startswith("src/") and name.endswith(".py"))
        need(name not in code_names and count(item["bytes"], CODE_FILE_BYTES)); code_names.add(name)
        size += item["bytes"]; need(size <= CODE_BYTES)
        source = "report/code/" + name; allowed.add(source)
        need(source in content and {"sha256": digest(content[source]), "bytes": len(content[source])} == fingerprint({key: item[key] for key in ("sha256", "bytes")}))
        serialized.append({"path": name, "sha256": item["sha256"], "bytes": item["bytes"]})
    need({"pyproject.toml", "requirements.lock", "src/killstata_econometrics_engine/__init__.py", "src/killstata_econometrics_engine/managed_execution.py", "src/killstata_econometrics_engine/report_export.py"} <= code_names)
    need(digest(b"KillStata.managed-code.v1\0" + encode(serialized).rstrip(b"\n")) == renderer["digest"])
    names = AR_F_REPORT_FILES if arci else REPORT_FILES
    need(type(record["files"]) is list and len(record["files"]) == len(names)); total = 0
    for name, item in zip(names, record["files"]):
        fields(item, "path sha256 bytes"); need(item["path"] == name and count(item["bytes"], 16 * 1024 * 1024))
        total += item["bytes"]; need(total <= 64 * 1024 * 1024)
        source = "report/expected/" + name; allowed.add(source)
        need(source in content and {"sha256": digest(content[source]), "bytes": len(content[source])} == fingerprint({key: item[key] for key in ("sha256", "bytes")}))
    return allowed


def environment(expected, lock):
    actual = {"python": ".".join(map(str, sys.version_info[:3]))}; declared = {}
    try:
        for line in lock.decode("utf-8").splitlines():
            line = line.split("#", 1)[0].strip()
            if not line: continue
            match = re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9._-]*)==([0-9][A-Za-z0-9.!+_-]*)", line)
            need(match, "environment_mismatch")
            name, version = match.groups(); key = re.sub("[-_.]+", "-", name).lower(); need(key not in declared, "environment_mismatch"); declared[key] = version
        need(declared, "environment_mismatch")
        if expected is not None:
            for key in ("numpy", "pandas", "scipy", "pyfixest"):
                if key in expected: need(declared.get(key) == expected[key], "environment_mismatch")
        for name, version in declared.items():
            installed = importlib.metadata.version(name)
            need(installed == version, "environment_mismatch")
            if expected is None or name in expected: actual[name] = installed
        if expected is not None: need(actual == expected, "environment_mismatch")
    except (importlib.metadata.PackageNotFoundError, UnicodeError) as error:
        raise ReplayError("environment_mismatch") from error
    return {"expected": expected, "actual": actual, "lockedDependencies": declared}


def write(file, raw):
    directories(file.parent)
    with file.open("xb") as handle: handle.write(raw)
    file.chmod(0o444)


def report_input(actual_root, expected):
    """Report input must be this replay's current analysis output, never archived expected."""
    try: value = stable(actual_root / "model.result.json", RESULT_BYTES, content=True)
    except (OSError, ReplayError) as error: raise ReplayError("report_input_changed") from error
    need({key: value[key] for key in ("sha256", "bytes")} == {key: expected[key] for key in ("sha256", "bytes")}, "report_input_changed")
    return value["raw"]


def compare_files(root, expected_files, maximum):
    compared = []
    for expected in expected_files:
        name = expected["path"]
        try:
            actual = stable(root / name, maximum)
            actual = {key: actual[key] for key in ("sha256", "bytes")}
            status = "match" if actual == {key: expected[key] for key in ("sha256", "bytes")} else "mismatch"
        except FileNotFoundError: actual, status = None, "missing"
        compared.append({"path": name, "expected": {key: expected[key] for key in ("sha256", "bytes")}, "actual": actual, "status": status})
    return compared


def resolve_cli_output(raw_output):
    raw_target = Path(raw_output)
    need(
        isinstance(raw_output, str)
        and bool(raw_output)
        and raw_target.is_absolute()
        and str(raw_target) == os.fspath(raw_output)
        and ".." not in raw_target.parts
        and (os.name == "nt" or "\\" not in str(raw_target))
        and not any(ord(c) < 32 or ord(c) == 127 for c in str(raw_target))
        and bool(raw_target.name)
        and raw_target.name not in (".", ".."),
        "output_invalid",
    )
    need(not os.path.lexists(raw_target), "output_invalid")
    try:
        resolved_parent = raw_target.parent.resolve(strict=True)
    except OSError as error:
        raise ReplayError("output_invalid") from error
    need(resolved_parent.is_dir(), "output_invalid")
    output = resolved_parent / raw_target.name
    need(not os.path.lexists(output), "output_invalid")
    return str(output)


def _run_script_archive(file, output, manifest, content, original, entrypoint):
    need(output != file and file not in output.parents, "output_invalid")
    parents = directories(output.parent); need(not os.path.lexists(output), "output_invalid")
    output.mkdir(mode=0o700); identity = output.lstat()
    def owned():
        need(directories(output.parent) == parents, "source_changed")
        value = output.lstat(); need(stat.S_ISDIR(value.st_mode) and (value.st_dev, value.st_ino) == (identity.st_dev, identity.st_ino), "source_changed")
    record = {
        "schema": "killstata_portable_replay", "version": 3, "mode": "script", "status": "failed",
        "reason": "not_completed", "notice": NOTICE, "workspaceId": manifest["workspaceId"],
        "deliveryId": manifest["deliveryId"], "entrypoint": entrypoint,
        "archive": {key: original[key] for key in ("sha256", "bytes")}, "files": [],
    }
    child = None
    try:
        package = output / "package"; package.mkdir(mode=0o700)
        fixed = []
        def save(destination, raw):
            owned(); destination.parent.mkdir(parents=True, exist_ok=True); write(destination, raw)
            fixed.append((destination, {"sha256": digest(raw), "bytes": len(raw)}, stable(destination)["stamp"]))
        for name, raw in content.items(): save(package / name, raw)
        record["environment"] = script_environment(manifest["environment"], content["source/code/requirements.lock"])
        workspace = output / "workspace" / manifest["workspaceId"]
        inputs_dir = workspace / "inputs"; inputs_dir.mkdir(parents=True, mode=0o700)
        has_workdir = any(name.startswith("source/workdir/") for name in content)
        workdir_dir = workspace / "workdir"
        if has_workdir: workdir_dir.mkdir(parents=True, mode=0o700)
        outputs_dir = workspace / "outputs"; outputs_dir.mkdir(parents=True, mode=0o700)
        code_dir = workspace / "code"; code_dir.mkdir(parents=True, mode=0o700)
        for name, raw in content.items():
            if name.startswith("source/inputs/"): save(inputs_dir / name.removeprefix("source/inputs/"), raw)
            elif name.startswith("source/workdir/"): save(workdir_dir / name.removeprefix("source/workdir/"), raw)
            elif name.startswith("source/code/"): save(code_dir / name.removeprefix("source/code/"), raw)
            elif name.startswith("source/outputs-code/"): save(outputs_dir / name.removeprefix("source/outputs-code/"), raw)
        def check():
            owned(); need(stable(file) == original, "source_changed")
            for source, expected, expected_stamp in fixed:
                actual = stable(source); need(actual["stamp"] == expected_stamp and {key: actual[key] for key in ("sha256", "bytes")} == expected, "source_changed")
        runtime = output / "runtime"
        for name in ("home", "tmp", "mpl", "xdg-cache", "jit-cache"): (runtime / name).mkdir(parents=True, mode=0o700)
        env = {
            "PATH": _child_path(),
            "PYTHONPATH": _script_pythonpath(code_dir / "src"),
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONHASHSEED": "0",
            "OMP_NUM_THREADS": "1",
            "OPENBLAS_NUM_THREADS": "1",
            "MKL_NUM_THREADS": "1",
            "VECLIB_MAXIMUM_THREADS": "1",
            "NUMEXPR_NUM_THREADS": "1",
            "MPLBACKEND": "Agg",
            "HOME": str(runtime / "home"),
            "TMPDIR": str(runtime / "tmp"),
            "MPLCONFIGDIR": str(runtime / "mpl"),
            "XDG_CACHE_HOME": str(runtime / "xdg-cache"),
            "NUMBA_CACHE_DIR": str(runtime / "jit-cache"),
            **_nt_env_extras(runtime / "tmp"),
        }
        command = [sys.executable, entrypoint]
        record["command"] = command; check()
        with (output / "child.stdout.log").open("xb") as stdout, (output / "child.stderr.log").open("xb") as stderr:
            child = subprocess.Popen(command, cwd=outputs_dir, env=env, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr)
            try: exit_code = child.wait(timeout=TIMEOUT)
            except subprocess.TimeoutExpired:
                child.kill(); child.wait(); raise ReplayError("timeout")
            except KeyboardInterrupt:
                child.kill(); child.wait(); raise ReplayError("cancelled")
        record["exitCode"] = exit_code; check(); need(exit_code == 0, "child_failed")
        record["files"] = compare_files(outputs_dir, manifest["expected"], RESULT_BYTES)
        check(); need(all(item["status"] == "match" for item in record["files"]), "artifact_mismatch")
        record.update(status="strict_bytes_match", reason="script_expected_artifacts_match")
    except (ReplayError, OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as error:
        record["reason"] = error.code if isinstance(error, ReplayError) else "io_error"
    except KeyboardInterrupt:
        record["reason"] = "cancelled"
    finally:
        if child is not None and child.poll() is None:
            child.kill(); child.wait()
        owned(); write(output / "replay-result.json", encode(record))
    return record


def run_archive(archive_path, output_directory):
    file, output = Path(archive_path), Path(output_directory)
    need(file.is_absolute() and output.is_absolute() and str(output) == os.fspath(output_directory) and ".." not in output.parts and (os.name == "nt" or "\\" not in str(output)) and not any(ord(c) < 32 or ord(c) == 127 for c in str(output)), "output_invalid")
    try:
        manifest, content, original = archive(file)
        if manifest["version"] == 3:
            entrypoint, _support = script_bindings(manifest, content)
        else:
            run, prepared, original_root = bindings(manifest, content)
    except ReplayError:
        raise
    except (OSError, ValueError, TypeError, KeyError, AttributeError, zipfile.BadZipFile) as error:
        raise ReplayError("archive_invalid") from error
    if manifest["version"] == 3:
        return _run_script_archive(file, output, manifest, content, original, entrypoint)
    if (os.name == "nt") == isinstance(original_root, PureWindowsPath):
        native_original = Path(str(original_root))
        need(output != native_original and native_original not in output.parents, "output_invalid")
    need(output != file and file not in output.parents, "output_invalid")
    parents = directories(output.parent); need(not os.path.lexists(output), "output_invalid")
    output.mkdir(mode=0o700); identity = output.lstat()
    def owned():
        need(directories(output.parent) == parents, "source_changed")
        value = output.lstat(); need(stat.S_ISDIR(value.st_mode) and (value.st_dev, value.st_ino) == (identity.st_dev, identity.st_ino), "source_changed")
    record = {"schema": "killstata_portable_replay", "version": manifest["version"], "status": "failed", "reason": "not_completed", "notice": NOTICE,
              "workspaceId": run["workspaceId"], "runId": run["runId"], "archive": {key: original[key] for key in ("sha256", "bytes")}, "files": []}
    child = None
    try:
        package = output / "package"; package.mkdir(mode=0o700)
        fixed = []
        def save(destination, raw):
            owned(); destination.parent.mkdir(parents=True, exist_ok=True); write(destination, raw)
            fixed.append((destination, {"sha256": digest(raw), "bytes": len(raw)}, stable(destination)["stamp"]))
        for name, raw in content.items(): save(package / name, raw)
        record["environment"] = environment(run["environment"], content["source/code/requirements.lock"])
        report = parse(content["report/record.json"]) if manifest["version"] == 2 else None
        if report is not None:
            record["report"] = {**manifest["report"], "files": [], "environment": environment(None, content["report/code/requirements.lock"])}
        workspace = output / "workspace" / run["workspaceId"]
        snapshot = workspace / "inputs/.ks-managed" / run["runId"]
        repro = workspace / "repro"; repro.mkdir(parents=True, mode=0o700)
        for name, raw in content.items():
            if name.startswith("source/inputs/"): save(snapshot / "inputs" / name.removeprefix("source/inputs/"), raw)
            elif name.startswith("source/code/"): save(snapshot / "code" / name.removeprefix("source/code/"), raw)
        for source, target in (("execution.json", "execution.json"), ("expected-preview.json", "expected-preview.json")):
            save(snapshot / target, content["source/" + source])
        transformed = encode({**prepared, "workspaceRoot": str(workspace)})
        save(snapshot / "manifest.json", transformed)
        record["relocation"] = {"originalPreparedSHA256": digest(content["source/prepared.json"]), "clonedPreparedSHA256": digest(transformed), "fromWorkspaceRoot": str(original_root), "toWorkspaceRoot": str(workspace)}
        def check():
            owned(); need(stable(file) == original, "source_changed")
            for source, expected, expected_stamp in fixed:
                actual = stable(source); need(actual["stamp"] == expected_stamp and {key: actual[key] for key in ("sha256", "bytes")} == expected, "source_changed")
        actual_root = repro / ("managed-" + run["runId"]) / "outputs"
        need(not os.path.lexists(actual_root.parent), "output_invalid")
        runtime = output / "runtime"
        for name in ("home", "tmp", "mpl", "jit-cache"): (runtime / name).mkdir(parents=True, mode=0o700)
        env = {"PATH": _child_path(), "PYTHONPATH": str(snapshot / "code/src"), "PYTHONDONTWRITEBYTECODE": "1", "PYTHONHASHSEED": "0", "MPLBACKEND": "Agg", "HOME": str(runtime / "home"), "TMPDIR": str(runtime / "tmp"), "MPLCONFIGDIR": str(runtime / "mpl"), "NUMBA_CACHE_DIR": str(runtime / "jit-cache"), **_nt_env_extras(runtime / "tmp")}
        command = [sys.executable, "-P", "-m", "killstata_econometrics_engine.managed_execution", "--manifest", str(snapshot / "execution.json"), "--output", str(actual_root)]
        record["command"] = command; check()
        def execute(command, cwd, env, log_prefix):
            nonlocal child
            with (output / (log_prefix + ".stdout.log")).open("xb") as stdout, (output / (log_prefix + ".stderr.log")).open("xb") as stderr:
                child = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr)
                try: return child.wait(timeout=TIMEOUT)
                except subprocess.TimeoutExpired:
                    child.kill(); child.wait(); raise ReplayError("timeout")
                except KeyboardInterrupt:
                    child.kill(); child.wait(); raise ReplayError("cancelled")
        exit_code = execute(command, repro, env, "child")
        record["exitCode"] = exit_code; check(); need(exit_code == 0, "child_failed")
        record["files"] = compare_files(actual_root, manifest["expected"], RESULT_BYTES)
        check(); need(all(item["status"] == "match" for item in record["files"]), "artifact_mismatch")
        if report is None: record.update(status="strict_bytes_match", reason="four_fixed_artifacts_match")
        if report is not None:
            model = report["models"][0]; model_raw = report_input(actual_root, model)
            report_snapshot = workspace / "inputs/.ks-reports" / report["id"]
            save(report_snapshot / "model-0.json", model_raw)
            for name, raw in content.items():
                if name.startswith("report/code/"): save(report_snapshot / "code" / name.removeprefix("report/code/"), raw)
            request = {"schema": "killstata_report_request", "version": 1, "workspaceId": run["workspaceId"], "deliveryId": run["deliveryId"], "exportId": report["id"], "models": [{**{key: model[key] for key in ("id", "label", "role", "sha256", "bytes")}, "file": "model-0.json"}], "options": report["options"]}
            request_path = report_snapshot / "request.json"; save(request_path, encode(request))
            report_runtime = repro / ("report-" + report["id"]); report_runtime.mkdir(mode=0o700)
            report_output = report_runtime / "files"
            report_command = [sys.executable, "-P", "-m", "killstata_econometrics_engine.report_export", "--manifest", str(request_path), "--output", str(report_output)]
            report_env = {**env, "PYTHONPATH": str(report_snapshot / "code/src")}
            record["report"]["command"] = report_command; check()
            record["report"]["exitCode"] = execute(report_command, report_runtime, report_env, "report-child")
            check(); need(record["report"]["exitCode"] == 0, "report_child_failed")
            record["report"]["files"] = compare_files(report_output, report["files"], 16 * 1024 * 1024)
            need(all(item["status"] == "match" for item in record["report"]["files"]), "report_artifact_mismatch")
            record["files"] = compare_files(actual_root, manifest["expected"], RESULT_BYTES)
            check(); need(all(item["status"] == "match" for item in record["files"]), "artifact_mismatch")
            record.update(status="strict_bytes_match", reason="analysis_and_report_artifacts_match")
    except (ReplayError, OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as error:
        record["reason"] = error.code if isinstance(error, ReplayError) else "io_error"
    except KeyboardInterrupt:
        record["reason"] = "cancelled"
    finally:
        if child is not None and child.poll() is None:
            child.kill(); child.wait()
        owned(); write(output / "replay-result.json", encode(record))
    return record


def main(argv=None, archive_path=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, help="Absolute new directory; parent must already exist.")
    args = parser.parse_args(argv)
    prior = signal.getsignal(signal.SIGTERM)
    def cancel(_signum, _frame): raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, cancel)
    try:
        normalized_output = resolve_cli_output(args.output)
        raw_archive = Path(archive_path or sys.argv[0]).absolute()
        if not raw_archive.is_symlink() and raw_archive.parent.exists():
            resolved_archive = str(raw_archive.parent.resolve(strict=True) / raw_archive.name)
        else:
            resolved_archive = str(raw_archive)
        result = run_archive(resolved_archive, normalized_output)
    except (ReplayError, OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, KeyboardInterrupt) as error:
        result = {"schema": "killstata_portable_replay", "version": 1, "status": "failed", "reason": error.code if isinstance(error, ReplayError) else "cancelled" if isinstance(error, KeyboardInterrupt) else "archive_invalid", "notice": NOTICE}
    finally:
        signal.signal(signal.SIGTERM, prior)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0 if result["status"] == "strict_bytes_match" else 1


if __name__ == "__main__":
    raise SystemExit(main())
