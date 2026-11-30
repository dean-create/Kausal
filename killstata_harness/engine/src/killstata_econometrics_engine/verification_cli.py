"""固定旧代码准备/当前验证器两阶段CLI；不接受应用路径或可执行模型参数。"""
from __future__ import annotations

import contextlib
import hashlib
import importlib
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
import unicodedata

READY = "KILLSTATA_VERIFICATION_READY"
PACKAGE = "killstata_econometrics_engine"
META = 2 * 1024 * 1024
SAMPLE = 64 * 1024 * 1024
POLICY = "c7ba5ee7a51255b5ee85951b16e810ff33c510783428743a515d5f6e50c38698"
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
SHA = r"[a-f0-9]{64}"
CHECKS = ("row_permutation", "entity_relabel", "irrelevant_column", "ols_scale")
ORACLE_METHODS = ("did_static", "did2s", "iv_2sls", "iv_test", "rdd_sharp", "psm_matching", "free_ols")


class Failure(Exception):
    def __init__(self, code): self.code = code


def need(value, code="VERIFICATION_INVALID_REQUEST"):
    if not value: raise Failure(code)


def exact(value, keys):
    need(type(value) is dict and set(value) == set(keys)); return value


def digest(raw): return hashlib.sha256(raw).hexdigest()
def uint(value, maximum): return type(value) is int and 0 < value <= maximum

def valid(value, pattern): return type(value) is str and re.fullmatch(pattern, value) is not None

def relative(value):
    need(type(value) is str and len(value.encode("utf-8")) <= 4096 and value and not any(ord(c) < 32 or ord(c) == 127 for c in value)
         and not any(c in value for c in ("\\", ":")) and all(c not in ("", ".", "..") for c in value.split("/")))
    return value


def parsed(raw):
    def pairs(items):
        result = {}
        for key, value in items: need(key not in result); result[key] = value
        return result
    def finite(token):
        value = float(token); need(math.isfinite(value)); return value
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_float=finite,
                           parse_constant=lambda _: need(False))
        json.dumps(value, ensure_ascii=False, allow_nan=False)
        return value
    except (UnicodeError, ValueError, TypeError, RecursionError, OverflowError) as error:
        raise Failure("VERIFICATION_INVALID_REQUEST") from error


def stamp(s): return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_mode, s.st_nlink


def source_io(function):
    def checked(*args, **kwargs):
        try: return function(*args, **kwargs)
        except OSError as error: raise Failure("VERIFICATION_SOURCE_CHANGED") from error
    return checked


class Sources:
    def __init__(self): self.files = {}; self.directories = {}; self.sets = {}; self.absent = set()
    @source_io
    def parents(self, directory):
        for item in [*reversed(directory.parents), directory]:
            s = item.lstat()
            need(stat.S_ISDIR(s.st_mode) and not stat.S_ISLNK(s.st_mode), "VERIFICATION_SOURCE_CHANGED")
            marker = s.st_dev, s.st_ino, s.st_mode
            old = self.directories.setdefault(item, marker)
            need(old == marker, "VERIFICATION_SOURCE_CHANGED")
    @source_io
    def names(self, directory):
        self.parents(directory); names = sorted(os.listdir(directory))
        previous = self.sets.setdefault(directory, names)
        need(previous == names, "VERIFICATION_SOURCE_CHANGED"); return names
    @source_io
    def missing(self, file):
        need(not os.path.lexists(file), "VERIFICATION_SOURCE_CHANGED"); self.absent.add(file)
        parent = file.parent
        while not os.path.lexists(parent): self.absent.add(parent); parent = parent.parent
        self.parents(parent)
    @source_io
    def read(self, file, maximum, *, keep=True):
        self.parents(file.parent); before = file.lstat()
        mode_ok = (before.st_mode & 0o222) == 0 if os.name == "nt" else (before.st_mode & 0o777) == 0o444
        need(stat.S_ISREG(before.st_mode) and not stat.S_ISLNK(before.st_mode) and before.st_nlink == 1
             and mode_ok and 0 <= before.st_size <= maximum, "VERIFICATION_SOURCE_CHANGED")
        read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(file, read_flags)
        try:
            need(stamp(before) == stamp(os.fstat(fd)), "VERIFICATION_SOURCE_CHANGED")
            hasher = hashlib.sha256(); parts = []; size = 0
            while True:
                raw = os.read(fd, min(1024 * 1024, maximum + 1 - size))
                if not raw: break
                size += len(raw); need(size <= maximum, "VERIFICATION_SOURCE_CHANGED"); hasher.update(raw)
                if keep: parts.append(raw)
            self.parents(file.parent)
            need(size == before.st_size and stamp(before) == stamp(os.fstat(fd)) == stamp(file.lstat()), "VERIFICATION_SOURCE_CHANGED")
        finally: os.close(fd)
        current = stamp(before), hasher.hexdigest(), size
        old = self.files.setdefault(file, current); need(old == current, "VERIFICATION_SOURCE_CHANGED")
        return b"".join(parts) if keep else {"sha256": current[1], "bytes": size}
    def verify(self):
        for file in self.absent: need(not os.path.lexists(file), "VERIFICATION_SOURCE_CHANGED")
        for directory, original in self.sets.items():
            self.parents(directory); need(sorted(os.listdir(directory)) == original, "VERIFICATION_SOURCE_CHANGED")
        for file, original in self.files.items():
            self.read(file, max(original[2], 1), keep=False)


@source_io
def inventory(root, sources):
    entries = sources.names(root)
    need(set(entries).issubset({"src", "pyproject.toml", "requirements.lock", "manifest.json"}), "VERIFICATION_SOURCE_CHANGED")
    names = ["pyproject.toml", "requirements.lock"]
    if "manifest.json" in entries: sources.read(root/"manifest.json", META)
    def visit(directory, depth=0):
        need(depth <= 20, "VERIFICATION_SOURCE_CHANGED")
        for name in sources.names(directory):
            file = directory/name; s = file.lstat()
            need(not stat.S_ISLNK(s.st_mode), "VERIFICATION_SOURCE_CHANGED")
            if stat.S_ISDIR(s.st_mode):
                need(name != "__pycache__", "VERIFICATION_SOURCE_CHANGED"); visit(file, depth+1)
            else:
                need(stat.S_ISREG(s.st_mode) and name.endswith(".py"), "VERIFICATION_SOURCE_CHANGED")
                names.append(relative(file.relative_to(root).as_posix()))
                need(len(names) <= 512, "VERIFICATION_SOURCE_CHANGED")
    visit(root/"src")
    names.sort(key=lambda n: n.encode("utf-16-be")); seen = set(); files = []; total = 0
    for name in names:
        folded = unicodedata.normalize("NFC", name).lower(); need(folded not in seen, "VERIFICATION_SOURCE_CHANGED"); seen.add(folded)
        value = sources.read(root/name, 1024*1024, keep=False); total += value["bytes"]
        need(total <= 8*1024*1024, "VERIFICATION_SOURCE_CHANGED"); files.append({"path": name, **value})
    need("src/killstata_econometrics_engine/managed_execution.py" in names, "VERIFICATION_SOURCE_CHANGED")
    raw = json.dumps(files, ensure_ascii=False, separators=(",", ":")).encode()
    return {"digest": digest(b"KillStata.managed-code.v1\0"+raw), "files": files}


def request_paths(value, sources):
    need(type(value) is str and (os.name == "nt" or "\\" not in value) and not any(c in value for c in ("\0", "\r", "\n")))
    file = Path(value)
    need(file.is_absolute() and str(file) == value and ".." not in file.parts and file.name == "request.json" and len(file.parents) >= 4)
    w = file.parents[3]; vid = file.parent.name
    need(valid(w.name, UUID) and valid(vid, UUID) and file == w/"inputs/.ks-verifications"/vid/"request.json")
    raw = sources.read(file, META); request = exact(parsed(raw), ("schema", "version", "verificationId", "workspaceId", "threadId", "runId", "specId", "checks", "source", "verifier"))
    need(request["schema"] == "killstata_verification_request" and type(request["version"]) is int and request["version"] == 1
         and request["workspaceId"] == w.name and request["verificationId"] == vid and valid(request["threadId"], UUID)
         and valid(request["runId"], UUID) and valid(request["specId"], r"[a-f0-9]{16}"))
    checks = request["checks"]
    need(type(checks) is list and len(checks) <= 4 and all(type(c) is str and c in CHECKS for c in checks) and len(set(checks)) == len(checks))
    source = exact(request["source"], ("codeSHA256", "executionSHA256", "result", "observed", "preview"))
    need(valid(source["codeSHA256"], SHA) and valid(source["executionSHA256"], SHA))
    for name in ("result", "observed", "preview"):
        item = exact(source[name], ("sha256", "bytes")); need(valid(item["sha256"], SHA) and uint(item["bytes"], SAMPLE))
    verifier = exact(request["verifier"], ("digest", "files"))
    need(valid(verifier["digest"], SHA) and type(verifier["files"]) is list and 0 < len(verifier["files"]) <= 512)
    for item in verifier["files"]:
        exact(item, ("path", "sha256", "bytes")); relative(item["path"])
        need(valid(item["sha256"], SHA) and type(item["bytes"]) is int and 0 <= item["bytes"] <= 1024*1024)
    job = w/"repro"/("verification-"+vid); clone = job/"workspace"/w.name
    sources.parents(job); old = clone/"inputs/.ks-managed"/request["runId"]
    return file, request, job, old, file.parent/"verifier"


def anchors(file, request, old, verifier, sources):
    actual = inventory(verifier, sources)
    need(actual == request["verifier"], "VERIFICATION_SOURCE_CHANGED")
    need(inventory(old/"code", sources)["digest"] == request["source"]["codeSHA256"], "VERIFICATION_SOURCE_CHANGED")
    need(Path(__file__) == verifier/"src/killstata_econometrics_engine/verification_cli.py", "VERIFICATION_INVALID_REQUEST")
    raw_execution = sources.read(old/"execution.json", META)
    need(digest(raw_execution) == request["source"]["executionSHA256"], "VERIFICATION_SOURCE_CHANGED")
    execution = exact(parsed(raw_execution), ("schema", "version", "workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256", "spec", "preview"))
    need(execution["schema"] == "killstata_managed_execution" and type(execution["version"]) is int and execution["version"] == 2
         and all(execution[k] == request[k] for k in ("workspaceId", "threadId", "runId", "specId"))
         and execution["specRevision"] == 1 and type(execution["specRevision"]) is int and execution["codeSHA256"] == request["source"]["codeSHA256"], "VERIFICATION_SOURCE_CHANGED")
    values = {}
    for name in ("observed", "preview", "result"):
        raw = sources.read(file.parent/"source"/(name+".json"), SAMPLE)
        need({"sha256": digest(raw), "bytes": len(raw)} == request["source"][name], "VERIFICATION_SOURCE_CHANGED"); values[name] = raw
    observed = parsed(values["observed"]); preview = parsed(values["preview"])
    need(type(observed) is dict and all(observed.get(k) == execution[k] for k in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256")), "VERIFICATION_SOURCE_CHANGED")
    ref = exact(execution["preview"], ("preparedRunId", "sha256", "bytes")); need(valid(ref["preparedRunId"], UUID) and valid(ref["sha256"], SHA) and uint(ref["bytes"], SAMPLE))
    approved_raw = sources.read(old/"expected-preview.json", SAMPLE)
    need(digest(approved_raw) == ref["sha256"] and len(approved_raw) == ref["bytes"], "VERIFICATION_SOURCE_CHANGED")
    approved = exact(parsed(approved_raw), ("schema", "version", "workspaceId", "threadId", "turnId", "preparedRunId", "codeSHA256", "preview"))
    need(approved["schema"] == "killstata_managed_preview_observations" and type(approved["version"]) is int and approved["version"] == 1
         and all(approved[k] == request[k] for k in ("workspaceId", "threadId")) and approved["codeSHA256"] == execution["codeSHA256"]
         and approved["preparedRunId"] == ref["preparedRunId"] and approved["preview"] == preview, "VERIFICATION_SOURCE_CHANGED")
    manifest = parsed(sources.read(old/"manifest.json", META)); clone = old.parents[2]
    need(type(manifest) is dict and manifest.get("workspaceRoot") == str(clone) and manifest.get("workspaceId") == request["workspaceId"]
         and manifest.get("runId") == request["runId"] and type(manifest.get("inputs")) is list, "VERIFICATION_SOURCE_CHANGED")
    for item in manifest["inputs"]:
        need(type(item) is dict and type(item.get("inputName")) is str and Path(item["inputName"]).name == item["inputName"] and not item["inputName"].startswith("."), "VERIFICATION_SOURCE_CHANGED")
        relative(item["inputName"])
        need(valid(item.get("sha256"), SHA) and uint(item.get("bytes"), 2*1024**3), "VERIFICATION_SOURCE_CHANGED")
        measured = sources.read(old/"inputs"/item["inputName"], 2*1024**3, keep=False)
        need(measured == {"sha256": item["sha256"], "bytes": item["bytes"]}, "VERIFICATION_SOURCE_CHANGED")
        confirmation = old/"inputs/.ks-meta"/(item["inputName"]+".read.json")
        if item.get("confirmation") is None: sources.missing(confirmation)
        else:
            raw = sources.read(confirmation, META); need({"sha256": digest(raw), "bytes": len(raw)} == item["confirmation"], "VERIFICATION_SOURCE_CHANGED")
    return execution, observed, preview, values["result"]


def package(root, names):
    imported = importlib.import_module(PACKAGE)
    need(Path(imported.__file__) == root/PACKAGE/"__init__.py", "VERIFICATION_SOURCE_CHANGED")
    for name in names:
        module = importlib.import_module(PACKAGE+"."+name)
        need(Path(module.__file__) == root/PACKAGE/(name+".py"), "VERIFICATION_SOURCE_CHANGED")


def publish(file, raw, sources):
    sources.verify(); sources.parents(file.parent)
    need(not os.path.lexists(file), "VERIFICATION_OUTPUT_EXISTS")
    open_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    open_mode = 0o600 if os.name == "nt" else 0o444
    try:
        fd = os.open(file, open_flags, open_mode)
    except FileExistsError as error: raise Failure("VERIFICATION_OUTPUT_EXISTS") from error
    with os.fdopen(fd, "wb") as handle:
        handle.write(raw); handle.flush(); os.fsync(handle.fileno())
        if os.name != "nt" and hasattr(os, "fchmod"):
            os.fchmod(handle.fileno(), 0o444)
    if os.name == "nt":
        os.chmod(file, 0o444)
    sources.verify(); sources.parents(file.parent)
    need(file.lstat().st_size == len(raw), "VERIFICATION_FAILED")
    return {"schema": "killstata_verification_file", "version": 1, "path": file.name, "sha256": digest(raw), "bytes": len(raw)}


def run(stage, value, sample_sha):
    sources = Sources(); file, request, job, old, verifier = request_paths(value, sources)
    output = job/("sample.json" if stage == "prepare" else "report.json")
    need(not os.path.lexists(output), "VERIFICATION_OUTPUT_EXISTS")
    root = old/"code/src" if stage == "prepare" else verifier/"src"
    need(os.environ.get("PYTHONPATH") == str(root) and sys.flags.safe_path, "VERIFICATION_INVALID_REQUEST")
    execution, observed, preview, result = anchors(file, request, old, verifier, sources)
    if stage == "prepare":
        package(root, ("data_changes", "managed_data", "managed_fit", "managed_lineage", "research_identity", "result_schema", "tables"))
        name = PACKAGE+".verification_sample"; path = verifier/"src/killstata_econometrics_engine/verification_sample.py"
        definition = importlib.util.spec_from_file_location(name, path); need(definition and definition.loader, "VERIFICATION_FAILED")
        codec = importlib.util.module_from_spec(definition); sys.modules[name] = codec; definition.loader.exec_module(codec)
        from killstata_econometrics_engine.data_changes import prepare_managed_data_with_preview
        prepared, actual = prepare_managed_data_with_preview(old/"manifest.json", execution["spec"]["execution"])
        need(prepared is not None and actual == preview, "VERIFICATION_SOURCE_CHANGED")
        raw = codec.freeze_verification_sample(prepared, actual, observed, result, execution["spec"])
        need(type(raw) is bytes and 0 < len(raw) <= SAMPLE, "VERIFICATION_FAILED")
    else:
        package(root, ("verification_sample", "verification"))
        sample = sources.read(job/"sample.json", SAMPLE)
        need(digest(sample) == sample_sha, "VERIFICATION_SOURCE_CHANGED")
        from killstata_econometrics_engine.verification_sample import read_verification_sample
        _, metadata = read_verification_sample(sample, result, expected_sha256=sample_sha)
        source = metadata["source"]
        need(all(source[k] == request[k] for k in ("workspaceId", "threadId", "runId", "specId"))
             and source["codeSHA256"] == request["source"]["codeSHA256"] and metadata["spec"] == execution["spec"], "VERIFICATION_SOURCE_CHANGED")
        from killstata_econometrics_engine.verification import verify_sample
        report = verify_sample(sample, result, expected_sample_sha256=sample_sha, verification_id=request["verificationId"], checks=request["checks"])
        need(report["verifier"]["codeSHA256"] == digest(sources.read(verifier/"src/killstata_econometrics_engine/verification.py", META))
             and report["oracle"]["sha256"] == POLICY, "VERIFICATION_SOURCE_CHANGED")
        raw = (json.dumps(report, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2)+"\n").encode()
        need(len(raw) <= META, "VERIFICATION_FAILED")
    return publish(output, raw, sources)


def oracle_request_paths(value, sources):
    need(type(value) is str and (os.name == "nt" or "\\" not in value) and not any(c in value for c in ("\0", "\r", "\n")))
    file = Path(value)
    need(file.is_absolute() and str(file) == value and ".." not in file.parts and file.name == "request.json" and len(file.parents) >= 4)
    w = file.parents[3]; vid = file.parent.name
    need(valid(w.name, UUID) and valid(vid, UUID) and file == w/"inputs/.ks-verifications"/vid/"request.json")
    raw = sources.read(file, META)
    request = exact(parsed(raw), ("schema", "version", "verificationId", "workspaceId", "threadId", "runId", "specId", "method", "checks", "source", "verifier"))
    need(request["schema"] == "killstata_oracle_verification_request" and type(request["version"]) is int and request["version"] == 1
         and request["workspaceId"] == w.name and request["verificationId"] == vid and valid(request["threadId"], UUID)
         and valid(request["runId"], UUID) and valid(request["specId"], r"[a-f0-9]{16}")
         and type(request["method"]) is str and request["method"] in ORACLE_METHODS)
    checks = request["checks"]
    need(type(checks) is list and len(checks) <= 4 and all(type(c) is str and c in CHECKS for c in checks) and len(set(checks)) == len(checks))
    source = exact(request["source"], ("data", "sample", "result", "spec"))
    for key in ("result", "spec"):
        item = exact(source[key], ("path", "sha256", "bytes"))
        relative(item["path"])
        need("/" not in item["path"] and valid(item["sha256"], SHA) and uint(item["bytes"], SAMPLE if key == "result" else META))
    need((source["data"] is None) != (source["sample"] is None))
    for key in ("data", "sample"):
        if source[key] is not None:
            item = exact(source[key], ("path", "sha256", "bytes"))
            relative(item["path"])
            need("/" not in item["path"] and valid(item["sha256"], SHA) and uint(item["bytes"], SAMPLE))
    verifier = exact(request["verifier"], ("digest", "files"))
    need(valid(verifier["digest"], SHA) and type(verifier["files"]) is list and 0 < len(verifier["files"]) <= 512)
    for item in verifier["files"]:
        exact(item, ("path", "sha256", "bytes")); relative(item["path"])
        need(valid(item["sha256"], SHA) and type(item["bytes"]) is int and 0 <= item["bytes"] <= 1024*1024)
    job = w/"repro"/("verification-"+vid)
    sources.parents(job)
    return file, request, job, file.parent/"verifier"


def _load_oracle_bytes(raw: bytes, rel_path: str):
    import pandas as pd
    suffix = Path(rel_path).suffix.lower()
    bio = io.BytesIO(raw)
    if suffix == ".csv":
        frame = pd.read_csv(bio)
    elif suffix == ".tsv":
        frame = pd.read_csv(bio, sep="\t")
    elif suffix in (".xlsx", ".xls"):
        frame = pd.read_excel(bio)
    elif suffix == ".parquet":
        frame = pd.read_parquet(bio)
    elif suffix == ".dta":
        frame = pd.read_stata(bio)
    else:
        raise Failure("VERIFICATION_INVALID_REQUEST")
    need(not frame.columns.duplicated().any(), "VERIFICATION_INVALID_REQUEST")
    return frame


def run_oracle(value):
    sources = Sources()
    file, request, job, verifier = oracle_request_paths(value, sources)
    output = job/"report.json"
    need(not os.path.lexists(output), "VERIFICATION_OUTPUT_EXISTS")
    root = verifier/"src"
    need(os.environ.get("PYTHONPATH") == str(root) and sys.flags.safe_path, "VERIFICATION_INVALID_REQUEST")
    actual = inventory(verifier, sources)
    need(actual == request["verifier"], "VERIFICATION_SOURCE_CHANGED")
    need(Path(__file__) == verifier/"src/killstata_econometrics_engine/verification_cli.py", "VERIFICATION_INVALID_REQUEST")
    need("src/killstata_econometrics_engine/verification_oracles.py" in {item["path"] for item in actual["files"]}, "VERIFICATION_SOURCE_CHANGED")
    source_dir = file.parent/"source"
    sources.parents(source_dir)
    src = request["source"]
    result_raw = sources.read(source_dir/src["result"]["path"], SAMPLE)
    need(digest(result_raw) == src["result"]["sha256"] and len(result_raw) == src["result"]["bytes"], "VERIFICATION_SOURCE_CHANGED")
    spec_raw = sources.read(source_dir/src["spec"]["path"], META)
    need(digest(spec_raw) == src["spec"]["sha256"] and len(spec_raw) == src["spec"]["bytes"], "VERIFICATION_SOURCE_CHANGED")
    spec = parsed(spec_raw)
    need(type(spec) is dict, "VERIFICATION_INVALID_REQUEST")

    package(root, ("research_identity", "verification_sample", "verification_oracles"))
    from killstata_econometrics_engine.verification_sample import freeze_oracle_sample, read_oracle_sample
    from killstata_econometrics_engine import verification_oracles

    if src["sample"] is not None:
        sample_raw = sources.read(source_dir/src["sample"]["path"], SAMPLE)
        need(digest(sample_raw) == src["sample"]["sha256"] and len(sample_raw) == src["sample"]["bytes"], "VERIFICATION_SOURCE_CHANGED")
        frame, packet = read_oracle_sample(sample_raw, result_raw, expected_sha256=src["sample"]["sha256"])
        need(packet["method"] == request["method"] and packet["spec"] == spec
             and all(packet["source"][k] == request[k] for k in ("workspaceId", "threadId", "runId", "specId")),
             "VERIFICATION_SOURCE_CHANGED")
        input_sha = packet["source"]["inputSHA256"]
        sample_proof = packet["sampleProof"]
    else:
        data_ref = src["data"]
        data_raw = sources.read(source_dir/data_ref["path"], SAMPLE)
        need(digest(data_raw) == data_ref["sha256"] and len(data_raw) == data_ref["bytes"], "VERIFICATION_SOURCE_CHANGED")
        frame_in = _load_oracle_bytes(data_raw, data_ref["path"])
        input_sha = data_ref["sha256"]
        source_meta_init = {
            "workspaceId": request["workspaceId"], "threadId": request["threadId"],
            "runId": request["runId"], "specId": request["specId"], "inputSHA256": input_sha,
        }
        sample_raw = freeze_oracle_sample(
            frame_in, method=request["method"], spec=spec, result_raw=result_raw, source_meta=source_meta_init,
        )
        frame, packet = read_oracle_sample(sample_raw, result_raw, expected_sha256=digest(sample_raw))
        sample_proof = packet["sampleProof"]

    source_meta = {
        "workspaceId": request["workspaceId"],
        "threadId": request["threadId"],
        "runId": request["runId"],
        "specId": request["specId"],
        "inputSHA256": input_sha,
        "resultSHA256": digest(result_raw),
        "specSHA256": digest(spec_raw),
    }
    proof_summary = {
        "physicalCount": sample_proof["rows"],
        "statisticalNobs": sample_proof["rows"],
        "orderedHash": sample_proof["lineage"]["ordered_hash"],
        "setHash": sample_proof["lineage"]["set_hash"],
        "matrixHash": sample_proof["contentHash"],
    }
    report = verification_oracles.verify_oracle(
        method=request["method"], frame=frame, spec=spec, result_raw=result_raw,
        verification_id=request["verificationId"], source_meta=source_meta,
        sample_proof=proof_summary, checks=tuple(request["checks"]),
    )
    need(report["verifier"]["codeSHA256"] == digest(sources.read(verifier/"src/killstata_econometrics_engine/verification_oracles.py", META))
         and report["oracle"]["sha256"] == verification_oracles.ORACLE_POLICY_HASHES[report["oracle"]["id"]],
         "VERIFICATION_SOURCE_CHANGED")
    raw = (json.dumps(report, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2)+"\n").encode()
    need(len(raw) <= META, "VERIFICATION_FAILED")
    return publish(output, raw, sources)


class Quiet:
    def write(self, value):
        need(not value.strip(), "VERIFICATION_FAILED"); return len(value)
    def flush(self): pass


def main(argv=None):
    print(READY, flush=True)
    sys.dont_write_bytecode = True
    try:
        args = list(sys.argv[1:] if argv is None else argv)
        need(len(args) in (3, 5) and args[0] in ("prepare", "verify", "oracle") and args[1] == "--request")
        stage = args[0]; sample_sha = None
        if stage in ("prepare", "oracle"): need(len(args) == 3)
        else:
            need(len(args) == 5 and args[3] == "--sample-sha256" and valid(args[4], SHA)); sample_sha = args[4]
        with contextlib.redirect_stdout(Quiet()):
            result = run_oracle(args[2]) if stage == "oracle" else run(stage, args[2], sample_sha)
        print(json.dumps(result, ensure_ascii=False), flush=True); return 0
    except BaseException as error:
        code = error.code if isinstance(error, Failure) else "VERIFICATION_NOT_APPLICABLE" if getattr(error, "code", None) == "VERIFICATION_NOT_APPLICABLE" else "VERIFICATION_FAILED"
        print(json.dumps({"error": {"code": code}}), flush=True); return 2


if __name__ == "__main__": raise SystemExit(main())
