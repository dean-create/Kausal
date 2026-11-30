"""只读选定文件的完整性与分组；不执行评分器、schema、模型或引擎。"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from urllib.parse import urlsplit, urlunsplit

MIB = 1024 * 1024
MAX_SAFE = 2**53 - 1
SECTIONS = ("engineering", "numerical", "necessaryDecisions", "delivery")
PROJECTION = "specId specRevision spec executionBinding prepared code observations".split()
BINDING = "preparedRunId productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256".split()
CODE_PREFIXES = ("config/", "skills/", "apps/", "packages/", "engine/src/", "evals/runner/", "evals/evolve/")
MANAGED_CHECKS = "frozen_input main_result private_completed_run workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs coefficient_matrix frozen_result_bytes full_result_record".split()
ARCI_CHECKS = "frozen_input main_result private_completed_run data_change_preview workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs arci_numeric_result observed_environment frozen_result_bytes full_result_record".split()


class MineInputError(ValueError):
    def __init__(self, code, *, missing=False):
        self.code, self.missing = code, missing
        super().__init__(code)


def _need(ok, code="invalid_evidence"):
    if not ok:
        raise MineInputError(code)


def _fields(value, names):
    return type(value) is dict and set(value) == set(names.split() if isinstance(names, str) else names)


def _count(value):
    return type(value) is int and 0 <= value <= MAX_SAFE


def _hash(value):
    return type(value) is str and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def _text(value):
    return type(value) is str and 0 < len(value.encode("utf-8")) <= 4096 and not re.search(r"[\x00-\x1f\x7f]", value)


def _digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _same(left, right):
    # Node保存的1与Python原始1.0是同一有限JSON数；bool不与0/1混同。
    if type(left) in (int, float) and type(right) in (int, float):
        return left == right
    if type(left) is not type(right):
        return False
    if type(left) is dict:
        return left.keys() == right.keys() and all(_same(left[k], right[k]) for k in left)
    if type(left) is list:
        return len(left) == len(right) and all(_same(a, b) for a, b in zip(left, right))
    return left == right


def _json(raw):
    def pairs(entries):
        out = {}
        for key, value in entries:
            _need(key not in out, "invalid_json")
            out[key] = value
        return out

    def finite(value, depth=0):
        _need(depth <= 100, "invalid_json")
        if type(value) is float:
            _need(math.isfinite(value), "invalid_json")
        elif type(value) is str:
            value.encode("utf-8")
        elif type(value) in (dict, list):
            if type(value) is dict:
                for key in value: key.encode("utf-8")
            for item in value.values() if type(value) is dict else value:
                finite(item, depth+1)
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs)
        finite(value)
        return value
    except (ValueError, UnicodeError, RecursionError) as error:
        raise MineInputError("invalid_json") from error


def _relative(value, *, directory=False):
    _need(_text(value) and len(value.encode("utf-8")) <= 4096 and not re.search(r"[\\:\x00-\x1f\x7f]", value), "invalid_path")
    if directory and value == ".":
        return value
    _need(not value.startswith("/") and all(part not in ("", ".", "..") for part in value.split("/")), "invalid_path")
    return value


def _stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode, info.st_nlink


def _directory(file):
    _need(file.is_absolute() and str(file) == os.path.normpath(str(file)), "invalid_root")
    fd = os.open(file.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in file.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


class _Reader:
    def __init__(self, root, initial_bytes=0):
        self.root, self.total, self.files, self.cache = Path(root), initial_bytes, {}, {}
        try:
            self.fd = _directory(self.root)
        except OSError as error:
            raise MineInputError("invalid_root") from error
        self.root_stamp = _stamp(os.fstat(self.fd))

    def close(self):
        os.close(self.fd)

    def _parent(self, relative):
        fd = os.dup(self.fd)
        try:
            for part in relative.split("/")[:-1]:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd); fd = child
            return fd
        except BaseException:
            os.close(fd)
            raise

    def read(self, relative, maximum, pin=None):
        _relative(relative)
        try:
            if relative not in self.cache:
                parent = self._parent(relative)
                try:
                    fd = os.open(relative.split("/")[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
                    try:
                        before = os.fstat(fd)
                        _need(stat.S_ISREG(before.st_mode) and before.st_nlink == 1, "invalid_file")
                        _need(before.st_size <= maximum and self.total+before.st_size <= 512*MIB, "input_limit")
                        chunks, length = [], 0
                        while chunk := os.read(fd, 64*1024):
                            length += len(chunk)
                            _need(length <= before.st_size, "selected_files_changed")
                            chunks.append(chunk)
                        _need(length == before.st_size and _stamp(before) == _stamp(os.fstat(fd)) == _stamp(os.stat(relative.split("/")[-1], dir_fd=parent, follow_symlinks=False)), "selected_files_changed")
                        self.cache[relative], self.files[relative] = b"".join(chunks), _stamp(before)
                        self.total += length
                    finally:
                        os.close(fd)
                finally:
                    os.close(parent)
            raw = self.cache[relative]
            _need(len(raw) <= maximum, "input_limit")
            if pin is not None:
                _need(_hash(pin.get("sha256")) and _digest(raw) == pin["sha256"] and ("bytes" not in pin or _count(pin["bytes"]) and len(raw) == pin["bytes"]), "pin_mismatch")
            return raw
        except FileNotFoundError as error:
            raise MineInputError("missing_file", missing=True) from error
        except OSError as error:
            raise MineInputError("invalid_file") from error

    def selected(self, pin, maximum):
        _need(_fields(pin, "path sha256") and _hash(pin["sha256"]), "invalid_pin")
        return _json(self.read(pin["path"], maximum, pin))

    def directory(self, absolute):
        _need(type(absolute) is str and Path(absolute).is_absolute() and absolute == os.path.normpath(absolute), "invalid_path")
        try:
            relative = str(Path(absolute).relative_to(self.root))
        except ValueError as error:
            raise MineInputError("invalid_path") from error
        _relative(relative, directory=True)
        return "" if relative == "." else relative+"/"

    def current(self):
        try:
            fd = _directory(self.root)
            try:
                _need(_stamp(os.fstat(fd)) == self.root_stamp, "selected_files_changed")
            finally:
                os.close(fd)
            for relative, before in self.files.items():
                parent = self._parent(relative)
                try:
                    _need(_stamp(os.stat(relative.split("/")[-1], dir_fd=parent, follow_symlinks=False)) == before, "selected_files_changed")
                finally:
                    os.close(parent)
        except OSError as error:
            raise MineInputError("selected_files_changed") from error


def _selection(value):
    _need(_fields(value, "workspaceId threadId deliveryId caseId role rep experimentManifestSHA256 taskKind"), "invalid_scope")
    _need(all(_text(value[k]) for k in ("workspaceId", "threadId", "deliveryId", "caseId", "role")) and _count(value["rep"]) and value["rep"] > 0
          and _hash(value["experimentManifestSHA256"]) and value["taskKind"] in ("describe", "ols_fe", "arci"), "invalid_scope")
    return value


def _scope(value):
    return value["experimentManifestSHA256"], value["caseId"], value["role"], value["rep"]


def _endpoint(base):
    _need(_text(base), "invalid_model_binding")
    url = urlsplit(base)
    _need(url.scheme in ("http", "https") and url.hostname and not url.username and not url.password and not url.query and not url.fragment, "invalid_model_binding")
    host = url.hostname.lower()
    if ":" in host:
        host = "["+host+"]"
    if url.port and url.port != (443 if url.scheme == "https" else 80):
        host += ":"+str(url.port)
    canonical = urlunsplit((url.scheme.lower(), host, url.path.rstrip("/"), "", ""))
    return "endpoint:"+_digest(canonical.encode())


def _manifest(reader, manifest, source_directory, score, selected):
    _need(manifest.get("schema") == "killstata_experiment_manifest" and type(manifest.get("version")) is int and manifest["version"] == 1, "invalid_manifest")
    pins = manifest.get("sourcePins")
    _need(type(pins) is dict and 0 < len(pins) <= 4096 and all(_hash(v) for v in pins.values()), "invalid_manifest")
    for relative in pins:
        _relative(relative)
    source = _relative(source_directory, directory=True)
    prefix = "" if source == "." else source+"/"
    cfg = manifest.get("scorerV2")
    _need(_fields(cfg, "path sha256 version deliverySelection oracles") and cfg["deliverySelection"] == "unique" and type(cfg["oracles"]) is dict, "invalid_manifest")
    oracle_pin = cfg["oracles"].get(selected["caseId"])
    _need(_fields(oracle_pin, "path sha256 taskKind") and oracle_pin["taskKind"] == selected["taskKind"], "invalid_manifest")
    _need(type(manifest.get("roles")) is list and selected["role"] in manifest["roles"] and type(manifest.get("cases")) is list, "invalid_manifest")
    cases = [case for case in manifest["cases"] if type(case) is dict and case.get("id") == selected["caseId"]]
    _need(len(cases) == 1 and _count(cases[0].get("reps")) and selected["rep"] <= cases[0]["reps"], "invalid_scope")
    checked = {}

    def verify(relative, digest, maximum=4*MIB):
        _relative(relative)
        _need(_hash(digest) and pins.get(relative) == digest, "pin_mismatch")
        raw = reader.read(prefix+relative, maximum, {"sha256": digest})
        checked[relative] = digest
        return raw

    _need(_text(cfg["version"]) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?", cfg["version"]) and score.get("scorerVersion") == cfg["version"], "scorer_mismatch")
    verify(cfg["path"], cfg["sha256"])
    oracle = _json(verify(oracle_pin["path"], oracle_pin["sha256"], 64*MIB))
    required = [s for s in SECTIONS if selected["taskKind"] != "describe" or s != "necessaryDecisions"]
    _need(_fields(oracle, "schema version caseId taskKind estimator requiredSections expected tolerance") and oracle.get("schema") == "killstata_score_v2_oracle" and type(oracle.get("version")) is int and oracle["version"] == 1
          and oracle.get("caseId") == selected["caseId"] and oracle.get("taskKind") == selected["taskKind"], "oracle_mismatch")
    _need(type(oracle["requiredSections"]) is list and sorted(oracle["requiredSections"]) == sorted(required) and _same(score.get("tolerance"), oracle["tolerance"]), "oracle_mismatch")
    leaf = "ar_f_result" if selected["taskKind"] == "arci" else "result_schema"
    key = "arFResult" if selected["taskKind"] == "arci" else "result"
    schema_path = "engine/src/killstata_econometrics_engine/"+leaf+".py"
    errors_path = "engine/src/killstata_econometrics_engine/errors.py"
    expected = {"scorerSHA256": cfg["sha256"], "oracleSHA256": oracle_pin["sha256"], key+"SchemaSHA256": pins.get(schema_path), key+"ErrorsSHA256": pins.get(errors_path)}
    _need(_same(score.get("scorerPins"), expected), "scorer_mismatch")
    verify(schema_path, expected[key+"SchemaSHA256"]); verify(errors_path, expected[key+"ErrorsSHA256"])
    oracle_paths = {pin["path"] for pin in cfg["oracles"].values() if type(pin) is dict and type(pin.get("path")) is str}
    case_prefixes = tuple(_relative(case["directory"])+"/" for case in manifest["cases"] if type(case) is dict and "directory" in case)
    code = {relative: digest for relative, digest in pins.items() if (relative.startswith(CODE_PREFIXES) or relative in ("evals/score.py", "evals/score_v2.py", cfg["path"])) and relative not in oracle_paths and not relative.startswith(case_prefixes)}
    _need(bool(code), "missing_code_version")
    for relative, digest in code.items():
        verify(relative, digest)
    return {"codeSHA256": _digest(_canonical(code)), "scorerSHA256": cfg["sha256"], "scorerVersion": cfg["version"]}, oracle_pin["sha256"]


def _source(reader, ref, score):
    _need(_fields(ref, "schema version directory selection descriptor") and ref["schema"] == "killstata_score_v2_ref" and type(ref["version"]) is int and ref["version"] == 1, "invalid_ref")
    selected = _selection(ref["selection"])
    _need(_fields(ref["descriptor"], "sha256 bytes"), "invalid_ref")
    prefix = reader.directory(ref["directory"])
    descriptor = _json(reader.read(prefix+"source.json", 4*MIB, ref["descriptor"]))
    _need(_fields(descriptor, "schema version selection manifest facts files mainResult") and descriptor["schema"] == "killstata_score_v2_source" and type(descriptor["version"]) is int and descriptor["version"] == 1
          and _same(_selection(descriptor["selection"]), selected), "invalid_ref")
    docs, hashes = {}, {"descriptor": ref["descriptor"]}
    for name, maximum in (("manifest", 4*MIB), ("facts", 64*MIB)):
        pin = descriptor[name]
        _need(_fields(pin, "path sha256 bytes") and pin["path"] == name+".json", "invalid_ref")
        docs[name] = _json(reader.read(prefix+pin["path"], maximum, pin)); hashes[name] = pin
    manifest, facts = docs["manifest"], docs["facts"]
    _need(type(manifest) is dict and manifest.get("id") == selected["deliveryId"] and manifest.get("threadId") == selected["threadId"], "invalid_scope")
    _need(_fields(facts, "schema version taskKind managed run behavior") and facts["schema"] == "killstata_score_v2_facts" and type(facts["version"]) is int and facts["version"] == 1 and facts["taskKind"] == selected["taskKind"], "invalid_ref")
    _need(all(facts[k] is None or type(facts[k]) is dict for k in ("managed", "run", "behavior")), "invalid_ref")
    if selected["taskKind"] != "describe":
        managed = facts["managed"]
        checks = managed.get("checks") if type(managed) is dict else None
        names = ARCI_CHECKS if selected["taskKind"] == "arci" else MANAGED_CHECKS
        _need(_fields(facts["run"], PROJECTION) and type(checks) is list and all(type(check) is dict and check.get("status") == "matched" and type(check.get("name")) is str for check in checks)
              and sorted(check["name"] for check in checks) == sorted(names), "invalid_managed_evidence")
    files, seen, artifacts = descriptor["files"], set(), {}
    _need(type(files) is list and 0 < len(files) <= 100 and type(manifest.get("files")) is list and len(manifest["files"]) == len(files), "invalid_ref")
    for entry, frozen in zip(files, manifest["files"]):
        _need(_fields(entry, "path sha256 bytes role") and entry["role"] in ("result", "code"), "invalid_ref")
        relative = _relative(entry["path"])
        _need(relative not in seen and _same(frozen, {"path": relative, "sha256": entry["sha256"], "size": entry["bytes"], "role": entry["role"]}), "invalid_ref")
        seen.add(relative)
        is_json = relative.lower().endswith(".json") or relative == descriptor["mainResult"]
        maximum = MIB if selected["taskKind"] == "arci" and relative == descriptor["mainResult"] else 64*MIB if is_json else 300*MIB
        raw = reader.read(prefix+"files/"+relative, maximum, entry)
        if is_json:
            artifacts[relative] = _json(raw)
    main = descriptor["mainResult"]
    _need(main is None or main in seen and main in artifacts, "invalid_ref")
    _need(selected["taskKind"] == "describe" or any(entry["path"] == main and entry["role"] == "result" for entry in files), "invalid_ref")
    if main is not None and type(manifest.get("ledger")) is dict:
        _need(manifest["ledger"].get("mainResult") == main, "invalid_scope")
    hashes["files"] = files
    _need(_same(score.get("sourceHashes"), hashes), "pin_mismatch")
    return selected, facts, artifacts.get(main), next((f for f in files if f["path"] == main), None)


def _actual_version(receipt, selected, facts, main, main_pin):
    run = facts["run"]
    if run is None or receipt is None:
        raise MineInputError("missing_actual_execution", missing=True)
    _need(_fields(run, PROJECTION), "invalid_projection")
    version = receipt.get("version")
    fields = "schema version status workspaceId workspaceRoot threadId turnId mode modeDeveloperInstructionsSHA256 runId specId specRevision spec executionBinding prepared code executionSHA256 observed result artifacts observations resultRecord".split()
    if version in (2, 3): fields += ["preview"]
    if version == 3: fields += ["resultKind"]
    _need(_fields(receipt, fields) and type(version) is int and version in (1, 2, 3) and receipt["schema"] == "killstata_managed_run" and receipt["status"] == "completed" and receipt["mode"] == "default", "invalid_receipt")
    _need(all(_same(receipt[k], run[k]) for k in PROJECTION) and receipt["workspaceId"] == selected["workspaceId"] and receipt["threadId"] == selected["threadId"]
          and Path(receipt["workspaceRoot"]).name == selected["workspaceId"] and receipt["specRevision"] == 1, "invalid_receipt")
    _need((selected["taskKind"] == "arci") == (version == 3) and (version != 3 or receipt["resultKind"] == "arci"), "invalid_receipt")
    binding, observed, code = run["executionBinding"], run["observations"], run["code"]
    _need(_fields(binding, BINDING) and _text(binding["preparedRunId"]) and all(_hash(binding[k]) for k in BINDING[1:]) and type(code) is dict and _hash(code.get("digest"))
          and _hash(receipt["modeDeveloperInstructionsSHA256"]) and _hash(receipt["executionSHA256"]), "invalid_receipt")
    _need(type(facts["managed"]) is dict and facts["managed"].get("runId") == receipt["runId"] and facts["managed"].get("mainResult") == main_pin["path"], "invalid_receipt")
    _need(type(observed) is dict and observed.get("schema") == "killstata_managed_execution_observations"
          and all(observed.get(k) == receipt[k] for k in ("workspaceId", "threadId", "turnId", "runId", "specId")) and observed.get("codeSHA256") == code["digest"], "invalid_receipt")
    expected = {k: main_pin[k] for k in ("path", "sha256", "bytes")}
    _need(_same(receipt["result"], expected) and _same(receipt["resultRecord"], main) and _same(observed.get("result"), {**expected, "path": "model.result.json"}), "invalid_receipt")
    environment = observed.get("environment") if version == 3 else main.get("environment")
    if type(environment) is not dict or not all(_text(environment.get(k)) for k in ("python", "numpy", "pandas", "scipy")):
        raise MineInputError("missing_environment", missing=True)
    _need(version != 3 or _fields(environment, "python numpy pandas scipy"), "invalid_receipt")
    fingerprint = {"binding": {k: binding[k] for k in BINDING[1:]}, "mode": receipt["modeDeveloperInstructionsSHA256"], "code": code["digest"], "environment": environment}
    return fingerprint, binding["productDigest"]


def _costs(result, manifest, manifest_sha):
    empty = {"actual": None, "context": None, "knownSubtotal": None, "reserved": None, "unknownRequests": None, "pendingRequests": None}
    if result.get("usageSource") == "codex_context":
        usage = result.get("usage")
        _need(usage is None or type(usage) is dict, "invalid_usage")
        total = (usage or {}).get("total")
        _need(total is None or type(total) is dict, "invalid_usage")
        value = (total or {}).get("totalTokens")
        if _count(value): empty["context"] = value
    experiment, budget = result.get("experiment"), result.get("budget")
    if type(experiment) is not dict or type(budget) is not dict or type(manifest) is not dict:
        return empty
    _need(experiment.get("manifestSha256") == manifest_sha and experiment.get("experimentId") == manifest.get("experimentId") and experiment.get("provider") == manifest.get("provider")
          and experiment.get("model") == manifest.get("model") and experiment.get("endpointId") == _endpoint(manifest.get("baseURL")), "invalid_model_binding")
    _need(type(budget.get("blocked")) is bool and type(budget.get("requests")) is list and type(budget.get("batches")) is list, "invalid_usage")
    grants = [g for g in budget["batches"] if type(g) is dict and g.get("batchId") == manifest.get("batchId")]
    _need(len(grants) == 1, "invalid_usage")
    grant = grants[0]
    _need(grant.get("manifestSha256") == manifest_sha and grant.get("endpointId") == experiment["endpointId"] and all(grant.get(k) == manifest.get(k) for k in ("model", "maxRequests", "maxInputBytes", "maxOutputTokens", "reservationTokens")), "invalid_usage")
    identity = [manifest_sha, experiment["caseId"], experiment["rep"], experiment["role"]]
    run_id = str(manifest["experimentId"])+":"+_digest(json.dumps(identity, ensure_ascii=False, separators=(",", ":")).encode())[:16]
    requests = [r for r in budget["requests"] if type(r) is dict and r.get("experimentId") == run_id and r.get("role") == experiment["role"]]
    _need(len({r.get("requestId") for r in requests}) == len(requests), "invalid_usage")
    subtotal, reserved, unknown, pending, complete = 0, 0, 0, 0, bool(requests) and not budget["blocked"]
    for request in requests:
        _need(request.get("batchId") == manifest["batchId"] and request.get("model") == manifest["model"] and request.get("endpointId") == experiment["endpointId"]
              and request.get("reservationTokens") == manifest["reservationTokens"] and _count(request.get("reservationTokens")) and _count(request.get("inputBytes"))
              and request["inputBytes"] <= manifest["maxInputBytes"] and _count(request.get("maxOutputTokens")) and 0 < request["maxOutputTokens"] <= manifest["maxOutputTokens"], "invalid_usage")
        reserved += request["reservationTokens"]
        status, settlement = request.get("status"), request.get("settlement")
        _need(status in ("pending", "unknown", "completed", "incomplete"), "invalid_usage")
        if status == "pending":
            _need(settlement is None, "invalid_usage"); pending += 1; complete = False
        elif status == "unknown":
            _need(type(settlement) is dict and settlement.get("outcome") == "unknown" and settlement.get("usage") is None, "invalid_usage"); unknown += 1; complete = False
        else:
            _need(type(settlement) is dict and settlement.get("outcome") == status and type(settlement.get("usage")) is dict, "invalid_usage")
            usage = settlement["usage"]
            _need(all(_count(usage.get(k)) for k in ("input", "output", "total")) and usage["total"] == usage["input"]+usage["output"], "invalid_usage")
            for key, maximum in (("cachedInput", usage["input"]), ("reasoningOutput", usage["output"])):
                _need(usage.get(key) is None or _count(usage[key]) and usage[key] <= maximum, "invalid_usage")
            subtotal += usage["total"]
    _need(_count(subtotal) and _count(reserved) and _count(result.get("knownTokenSubtotal")) and result["knownTokenSubtotal"] == subtotal, "invalid_usage")
    actual = result.get("actualTokens")
    _need(actual is None or _count(actual) and complete and actual == subtotal, "invalid_usage")
    return {**empty, "actual": actual, "knownSubtotal": subtotal, "reserved": reserved, "unknownRequests": unknown, "pendingRequests": pending}


def _strict(result, score, task):
    required = [s for s in SECTIONS if task != "describe" or s != "necessaryDecisions"]
    sections, items = score.get("sections"), score.get("items")
    _need(type(sections) is dict and set(sections) <= set(SECTIONS) and type(items) is list and type(score.get("completeSuccess")) is bool, "invalid_score")
    states = []
    for section in required:
        value = sections.get(section)
        if type(value) is not dict or value.get("required") is not True:
            states.append("unknown"); continue
        state = value.get("status")
        _need(state in ("matched", "mismatched", "unknown"), "invalid_score")
        selected = [item for item in items if type(item) is dict and item.get("section") == section and item.get("required") is True]
        actual = "mismatched" if any(i.get("status") == "mismatched" for i in selected) else "unknown" if not selected or any(i.get("status") != "matched" for i in selected) else "matched"
        states.append(state if state == actual else "unknown")
    if result.get("failure") is not None or "mismatched" in states:
        return "strictFail"
    if all(state == "matched" for state in states):
        return "strictPass" if score["completeSuccess"] else "strictFail"
    return "unscored"


def _record(reader, item, index):
    row = {"index": index, "scope": None, "status": "unscored", "issues": [], "group": None, "model": None, "case": None, "role": None, "oracle": None, "versions": {},
           "cost": {key: None for key in ("actual", "context", "knownSubtotal", "reserved", "unknownRequests", "pendingRequests")}, "signature": None}
    try:
        _need(type(item) is dict and set(item) <= {"result", "score", "sourceRef", "approvedManifest", "receipt", "sourceDirectory"}
              and all(k in item for k in ("result", "score", "sourceRef", "approvedManifest")), "invalid_selection_entry")
        docs, pins = {}, {}
        for name, maximum in (("result", 4*MIB), ("score", 4*MIB), ("sourceRef", 4*MIB), ("approvedManifest", 4*MIB), ("receipt", 64*MIB)):
            pin = item.get(name)
            if pin is None:
                row["issues"].append("missing_"+name); continue
            try:
                value = reader.selected(pin, maximum)
                _need(type(value) is dict, "invalid_document")
                docs[name] = value; pins[name] = pin["sha256"]
            except MineInputError as error:
                row["issues"].append(error.code)
                if not error.missing: row["status"] = "invalid"
        result, score, ref, manifest = (docs.get(k) for k in ("result", "score", "sourceRef", "approvedManifest"))
        selected = ref.get("selection") if ref else score.get("selection") if score else None
        experiment = result.get("experiment") if result else None
        if experiment is not None:
            _need(_fields(experiment, "manifestSha256 experimentId caseId role rep provider model endpointId") and _hash(experiment["manifestSha256"])
                  and all(_text(experiment[k]) for k in ("experimentId", "caseId", "role", "provider", "model", "endpointId")) and _count(experiment["rep"]) and experiment["rep"] > 0, "invalid_scope")
            row["scope"] = (experiment["manifestSha256"], experiment["caseId"], experiment["role"], experiment["rep"])
        elif type(selected) is dict:
            row["scope"] = _scope(_selection(selected))
        row["signature"] = _digest(_canonical(pins))
        if result and manifest:
            row["cost"] = _costs(result, manifest, pins["approvedManifest"])
        if row["status"] == "invalid" or any(k not in docs for k in ("result", "score", "sourceRef", "approvedManifest")):
            return row
        _need(_fields(score, "schema version scorerVersion scorerPins caseId selection sourceHashes tolerance items sections completeSuccess") and score["schema"] == "killstata_score_v2" and type(score["version"]) is int and score["version"] == 1, "invalid_score")
        selected, facts, main, main_pin = _source(reader, ref, score)
        _need(row["scope"] == _scope(selected) and _same(score["selection"], selected) and score["caseId"] == selected["caseId"]
              and result.get("id") == selected["caseId"] and experiment is not None and pins["approvedManifest"] == selected["experimentManifestSHA256"]
              and _same(result.get("scoreV2SourceRef"), ref) and result.get("scoreV2SourceFailure") is None, "invalid_scope")
        if item.get("sourceDirectory") is None:
            raise MineInputError("missing_source_directory", missing=True)
        versions, oracle = _manifest(reader, manifest, item["sourceDirectory"], score, selected)
        actual, product = _actual_version(docs.get("receipt"), selected, facts, main, main_pin)
        model = (manifest["provider"], manifest["model"], experiment["endpointId"])
        _need(all(_text(v) for v in model), "invalid_model_binding")
        row.update(group=_digest(_canonical([actual, versions, model, selected["taskKind"]])), model=model, case=selected["caseId"], role=selected["role"], oracle=oracle,
                   versions={"productDigest": product, **versions}, taskKind=selected["taskKind"], status=_strict(result, score, selected["taskKind"]))
        if row["cost"]["actual"] is None:
            row["status"] = "unscored"
            row["issues"].append("incomplete_usage")
        row["issues"] = [code for code in row["issues"] if code != "missing_receipt"]
    except MineInputError as error:
        row["issues"].append(error.code)
        if not error.missing: row["status"] = "invalid"
    except (KeyError, TypeError, ValueError, RecursionError):
        row["issues"].append("invalid_evidence"); row["status"] = "invalid"
    return row


def _counts(rows):
    states = Counter(row["status"] for row in rows)
    return {"runs": len(rows), **{key: states[key] for key in ("strictPass", "strictFail", "unscored", "invalid")}, "unknown": sum(row["group"] is None for row in rows)}


def _summary(values):
    values = list(values)
    known = [value for value in values if value is not None]
    return {"known": len(known), "unknown": len(values)-len(known), "sum": sum(known) if known else None}


def _metric_map(value, fields, optional=""):
    required, allowed = set(fields.split()), set((fields+" "+optional).split())
    _need(type(value) is dict and required <= value.keys() <= allowed
          and all(number is None or _count(number) for number in value.values()), "invalid_diagnostics")


def _diagnostics_export(value):
    """仅接受公开导出的闭白名单，不采用View或其私有字段。"""
    _need(_fields(value, "schema version ruleVersion selection modelAlias versions coverage observed candidateCauses reproducedEvidence environment")
          and value["schema"] == "killstata_diagnostics_export" and type(value["version"]) is int and value["version"] == 1
          and value["ruleVersion"] == "s11-a@1" and value["selection"] in ("thread", "turn") and value["modelAlias"] in (None, "model-1"), "invalid_diagnostics")
    versions = value["versions"]
    _need(_fields(versions, "productDigest instructionSource modelBinding historicalRuntime") and (versions["productDigest"] is None or _hash(versions["productDigest"]))
          and versions["instructionSource"] in ("new_thread", "fork", "unknown") and versions["modelBinding"] in ("recorded", "unknown") and versions["historicalRuntime"] == "unknown", "invalid_diagnostics")
    coverage = value["coverage"]
    statuses = ("complete", "partial", "missing", "invalid", "limit")
    _need(_fields(coverage, "outcomes usage instructions answers modelBinding"), "invalid_diagnostics")
    for item in coverage.values():
        _need(_fields(item, "status records invalidRows omitted") and item["status"] in statuses and _count(item["invalidRows"])
              and all(item[key] is None or _count(item[key]) for key in ("records", "omitted")), "invalid_diagnostics")
    observed = value["observed"]
    required = "outcomeRecords outcomeCounting turn usage answers cpuMs modelMs networkMs repeatedReads apiUsageErrors repairs".split()
    _need(_fields(observed, required+(["observations"] if type(observed) is dict and "observations" in observed else []))
          and observed["outcomeCounting"] == "record_rows" and all(observed[key] is None for key in ("cpuMs", "modelMs", "networkMs", "repeatedReads", "apiUsageErrors", "repairs")), "invalid_diagnostics")
    if observed["outcomeRecords"] is not None:
        outcomes = observed["outcomeRecords"]
        _need(_fields(outcomes, "turn_completed turn_halted delivery_created delivery_refused") and all(_count(n) for n in outcomes.values()), "invalid_diagnostics")
    turn = observed["turn"]
    if turn is not None:
        _need(_fields(turn, "status commands activeMs waitingMs contextTokens") and turn["status"] in (None, "completed", "failed", "interrupted")
              and all(turn[key] is None or _count(turn[key]) for key in ("commands", "activeMs", "waitingMs", "contextTokens")), "invalid_diagnostics")
    usage = observed["usage"]
    _need(_fields(usage, "source turn cumulative recordedComplete rawRequestsVerified knownRequests unknownRequests pendingRequests") and usage["source"] in ("provider_snapshot", "unknown")
          and (usage["recordedComplete"] is None or type(usage["recordedComplete"]) is bool) and usage["rawRequestsVerified"] is False
          and all(usage[key] is None for key in ("knownRequests", "unknownRequests", "pendingRequests")), "invalid_diagnostics")
    for key in ("turn", "cumulative"):
        _metric_map(usage[key], "input output total cachedInput")
    answers = observed["answers"]
    if answers is not None:
        _need(_fields(answers, "received dispatched confirmedSpecs nativeAcknowledgement") and answers["nativeAcknowledgement"] == "unknown"
              and all(_count(answers[key]) for key in ("received", "dispatched", "confirmedSpecs")), "invalid_diagnostics")
    if "observations" in observed:
        typed = observed["observations"]
        _need(_fields(typed, "coverage counting uniqueEvents duplicateRows conflicts invalidRows counts commandDurationMs upstreamElapsedMs reportedTokens versions")
              and typed["coverage"] in statuses and typed["counting"] == "unique_observed_events" and all(_count(typed[key]) for key in ("duplicateRows", "conflicts", "invalidRows"))
              and all(typed[key] is None or _count(typed[key]) for key in ("uniqueEvents", "commandDurationMs", "upstreamElapsedMs", "reportedTokens")), "invalid_diagnostics")
        _metric_map(typed["counts"], "questions answersReceived localApprovals localRefusals gatewayTools gatewayToolFailures commands failedCommands cancelRequested cancelAcknowledged cancelCompleted upstreamObserved upstreamAttempts upstreamKnown upstreamUnknown",
                    "apiParameterRejects trustedStateReads repeatedTrustedStateReads upstreamOutputLimits")
        availability = typed["versions"]
        _need(_fields(availability, "instructions runtime routing") and availability["instructions"] in ("recorded", "mixed", "unknown")
              and availability["runtime"] in ("server_reported", "mixed", "unknown") and availability["routing"] in ("recorded", "mixed", "unknown"), "invalid_diagnostics")
    causes = value["candidateCauses"]
    _need(type(causes) is list and len(causes) <= 4 and all(_fields(cause, "code evidenceLevel") and cause["code"] in ("delivery_rework", "waiting_for_decision", "limit_reached", "incomplete_records")
          and cause["evidenceLevel"] == "candidate" for cause in causes) and type(value["reproducedEvidence"]) is list and not value["reproducedEvidence"], "invalid_diagnostics")
    environment = value["environment"]
    _need(_fields(environment, "context platform arch bunVersion") and environment["context"] == "current_gateway" and environment["platform"] in ("darwin", "linux", "win32", "other")
          and environment["arch"] in ("arm64", "x64", "other") and (environment["bunVersion"] is None or type(environment["bunVersion"]) is str and len(environment["bunVersion"]) <= 80
          and re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?", environment["bunVersion"])), "invalid_diagnostics")
    return value


def _ordinary_records(reader, selected):
    records, seen = [], set()
    coverage = {"selectedRecords": len(selected), "records": 0, "duplicates": 0, "valid": 0, "missing": 0, "invalid": 0}
    for pin in selected:
        if _fields(pin, "path sha256") and type(pin["path"]) is str and _hash(pin["sha256"]):
            key = pin["path"], pin["sha256"]
            if key in seen:
                coverage["duplicates"] += 1
                continue
            seen.add(key)
        index = len(records)+1
        record = {"alias": "ordinary-"+str(index), "modelAlias": None, "selection": None, "status": "unscored", "comparable": False,
                  "scorerId": None, "scorerVersion": None, "taskFamily": None, "taskKind": None, "source": "diagnostics_snapshot", "rawRequestsVerified": False,
                  "costs": {"actual": None, "reserved": None}, "coverage": {"input": "invalid", "details": None, "errors": []},
                  "versions": None, "observed": None, "environment": None, "candidateCauses": [], "reproducedEvidence": [], "proposalEligible": False}
        try:
            document = _diagnostics_export(reader.selected(pin, 4*MIB))
            record.update(modelAlias="ordinary-model-"+str(index) if document["modelAlias"] is not None else None, selection=document["selection"],
                          versions=document["versions"], observed=document["observed"], environment=document["environment"], candidateCauses=document["candidateCauses"],
                          coverage={"input": "matched", "details": document["coverage"], "errors": []})
            coverage["valid"] += 1
        except MineInputError as error:
            status = "missing" if error.missing else "invalid"
            record["coverage"].update(input=status, errors=[error.code])
            coverage[status] += 1
        records.append(record)
    coverage["records"] = len(records)
    return records, coverage


def grouped(selection_file):
    selection_file = Path(os.path.abspath(selection_file))
    selection_reader = _Reader(selection_file.parent)
    try:
        raw = selection_reader.read(selection_file.name, 4*MIB)
        selection = _json(raw); selection_reader.current()
    finally:
        selection_reader.close()
    _need(_fields(selection, "schema version root runs".split()+(["diagnostics"] if type(selection) is dict and "diagnostics" in selection else []))
          and selection["schema"] == "killstata_mine_selection" and type(selection["version"]) is int and selection["version"] == 1 and _text(selection["root"])
          and type(selection["runs"]) is list and type(selection.get("diagnostics", [])) is list and len(selection["runs"])+len(selection.get("diagnostics", [])) <= 200, "invalid_selection")
    reader = _Reader(selection["root"], len(raw))
    try:
        rows = [_record(reader, item, index) for index, item in enumerate(selection["runs"])]
        ordinary, ordinary_coverage = _ordinary_records(reader, selection.get("diagnostics", []))
        reader.current()
    finally:
        reader.close()
    unique, duplicates = {}, 0
    for row in rows:
        key = row["scope"] if row["scope"] is not None else ("unknown", row["index"])
        if key not in unique:
            unique[key] = row
        else:
            duplicates += 1
            previous = unique[key]
            before = {k: value for k, value in previous.items() if k != "index"}
            current = {k: value for k, value in row.items() if k != "index"}
            if row["status"] == "invalid" or previous["status"] == "invalid" or not _same(current, before):
                previous.update(status="invalid", group=None, versions={}, model=None, case=None, role=None, oracle=None, taskKind=None,
                                cost={k: None for k in previous["cost"]}, issues=["conflicting_selection"])
    rows = sorted(unique.values(), key=lambda r: (r["scope"] is None, r["scope"] or ("", "", "", r["index"])))
    models = {key: "model-"+str(i+1) for i, key in enumerate(sorted({r["model"] for r in rows if r["model"] is not None}))}
    cases = {key: "case-"+str(i+1) for i, key in enumerate(sorted({r["case"] for r in rows if r["case"] is not None}))}
    roles = {key: "role-"+str(i+1) for i, key in enumerate(sorted({r["role"] for r in rows if r["role"] is not None}))}
    oracles = {key: "oracle-"+str(i+1) for i, key in enumerate(sorted({r["oracle"] for r in rows if r["oracle"] is not None}))}
    buckets = defaultdict(list)
    for index, row in enumerate(rows):
        buckets[row["group"] or "unknown-"+str(index)].append(row)
    groups, findings = [], []
    for index, (_, members) in enumerate(sorted(buckets.items())):
        first, alias = members[0], "group-"+str(index+1)
        costs = defaultdict(list)
        for row in members:
            costs[(row["case"] or "unknown", row["oracle"] or "unknown", row["role"] or "unknown")].append(row)
        reported_costs = [{"caseAlias": cases.get(key[0]), "roleAlias": roles.get(key[2]), "oracleAlias": oracles.get(key[1]), "source": "selected_runner_snapshot", "rawRequestsVerified": False,
                           **{name: _summary(r["cost"][name] for r in values) for name in ("actual", "context", "knownSubtotal", "reserved", "unknownRequests", "pendingRequests")}} for key, values in sorted(costs.items())]
        coverage = dict(sorted(Counter(code for row in members for code in set(row["issues"])).items()))
        groups.append({"alias": alias, "modelAlias": models.get(first["model"]), "taskKind": first.get("taskKind"), "comparable": first["group"] is not None,
                       "versions": first["versions"], "counts": _counts(members), "coverage": coverage, "costs": reported_costs})
        codes = Counter("invalid_evidence" if row["status"] == "invalid" else "incomplete_evidence" if row["group"] is None or row["status"] == "unscored" else "strict_contract_failed" for row in members if row["status"] != "strictPass")
        for code, count in sorted(codes.items()):
            findings.append({"id": code+"-"+_digest((alias+":"+code).encode())[:8], "category": code, "label": code, "lever": "unknown", "count": count, "evidenceLevel": "candidate", "proposalEligible": False})
    report = {"schema": "weakness_report", "version": 2, "ruleVersion": "s11-b2@1", "modelBinding": "requested_not_weight_identity", "sourceEvidence": "operator_selected_pin_chain",
              "metrics": {"selectedRecords": len(selection["runs"]), **_counts(rows), "duplicates": duplicates}, "groups": groups, "findings": findings, "reproducedEvidence": []}
    if ordinary:
        report.update(ordinaryRecords=ordinary, ordinaryCoverage=ordinary_coverage)
    return report


def render_md(report):
    lines = ["# 分组弱点报告 v2", "", "模型绑定仅指请求配置；pin链不授来源认证、科研结论或候选权限。未知保留在总记录分母；产物复现不等于原因复现。", "",
             "| 分组 | 模型 | 任务类型 | 总记录 | 严格通过 | 严格失败 | 未评分 | 无效 | 未知 |", "|---|---|---|---:|---:|---:|---:|---:|---:|"]
    for group in report["groups"]:
        counts = group["counts"]
        lines.append("| "+" | ".join(str(v) for v in [group["alias"], group["modelAlias"] or "unknown", group["taskKind"] or "unknown", *(counts[k] for k in ("runs", "strictPass", "strictFail", "unscored", "invalid", "unknown"))])+" |")
    lines += ["", "费用分列见JSON：actual、context、knownSubtotal、reserved分别保存；不回填、不叠加。归因仅candidate，reproduced为空。"]
    if report.get("ordinaryRecords"):
        lines += ["", "## 普通诊断记录", "", "各记录独立且未评分，不加入科学分母；context/provider快照/报告token均非实际结算，actual/reserved未知。", "",
                  "| 记录 | 输入 | 观察覆盖 | 参数拒绝 | 可信读取 | 重复可信读取 | 输出限制 |", "|---|---|---|---:|---:|---:|---:|"]
        for record in report["ordinaryRecords"]:
            typed = (record["observed"] or {}).get("observations") or {}
            counts = typed.get("counts", {})
            values = [record["alias"], record["coverage"]["input"], typed.get("coverage"), *(counts.get(k) for k in ("apiParameterRejects", "trustedStateReads", "repeatedTrustedStateReads", "upstreamOutputLimits"))]
            lines.append("| "+" | ".join("unknown" if value is None else str(value) for value in values)+" |")
    return "\n".join(lines)+"\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="分组弱点报告 v2（只读静态归因与普通诊断聚合）")
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--grouped-v2", type=Path, help="已有的 killstata_mine_selection JSON 文件")
    mode.add_argument("--collect-diagnostics", action="store_true", help="收集并脱敏导出/工作区诊断后输出报告")
    ap.add_argument("--exports", nargs="+", type=Path, default=[], help="导出的 killstata_diagnostics_export JSON 文件或目录")
    ap.add_argument("--outcomes", nargs="+", type=Path, default=[], help="outcomes/*.jsonl 文件或目录")
    ap.add_argument("--workspaces-dir", type=Path, default=None, help="工作区根目录（扫描 <uuid>/outcomes/*.jsonl）")
    ap.add_argument("--bundle-dir", type=Path, default=None, help="输出 diagnostics bundle 与 selection.json 的目录")
    ap.add_argument("--limit", type=int, default=None, help="最大收集诊断条数（<= 200）")
    ap.add_argument("--strict", action="store_true", help="遇到无效输入即失败")
    ap.add_argument("--out", type=Path, default=None, help="写入 weakness.json 与 weakness.md 的目录")
    args = ap.parse_args(argv)

    if args.grouped_v2 is not None:
        if args.exports or args.outcomes or args.workspaces_dir is not None or args.bundle_dir is not None or args.limit is not None or args.strict:
            ap.error("--grouped-v2 cannot be combined with collection flags")
        try:
            report = grouped(args.grouped_v2)
        except MineInputError as error:
            ap.error(error.code)
        markdown = render_md(report)
    else:
        if not args.exports and not args.outcomes and args.workspaces_dir is None:
            ap.error("--collect-diagnostics requires --exports, --outcomes, or --workspaces-dir")
        evolve_dir = str(Path(__file__).resolve().parent)
        if evolve_dir not in sys.path:
            sys.path.insert(0, evolve_dir)
        if __name__ == "__main__":
            sys.modules.setdefault("mine_v2", sys.modules[__name__])
        import collect_diagnostics

        try:
            if args.bundle_dir is not None:
                selection_path, _ = collect_diagnostics.collect(
                    exports=args.exports,
                    outcomes=args.outcomes,
                    workspaces_dir=args.workspaces_dir,
                    bundle_dir=args.bundle_dir,
                    limit=args.limit,
                    strict=args.strict,
                )
                report = grouped(selection_path)
            else:
                with tempfile.TemporaryDirectory() as tmp:
                    selection_path, _ = collect_diagnostics.collect(
                        exports=args.exports,
                        outcomes=args.outcomes,
                        workspaces_dir=args.workspaces_dir,
                        bundle_dir=Path(os.path.realpath(tmp)),
                        limit=args.limit,
                        strict=args.strict,
                    )
                    report = grouped(selection_path)
        except (MineInputError, collect_diagnostics.MineInputError) as error:
            ap.error(error.code)
        markdown = render_md(report)

    if args.out is not None:
        args.out.mkdir(parents=True, exist_ok=True)
        (args.out / "weakness.json").write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        (args.out / "weakness.md").write_text(markdown, encoding="utf-8")
    sys.stdout.write(markdown)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
