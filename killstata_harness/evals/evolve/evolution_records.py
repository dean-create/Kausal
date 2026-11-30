"""Immutable evolution data; no evaluation, execution, approval or application."""
from contextlib import contextmanager
from functools import wraps
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import unicodedata
from uuid import UUID, uuid4

from gate import PROTECTED
# Explicitly reuse the existing strict FD/JSON reader, without running mine/gate.
from mine_v2 import MineInputError, _Reader, _json

MAX_JSON, MAX_SOURCE = 64 * 1024, 4 * 1024 * 1024
TARGET = re.compile(r"(?:base-instructions\.md|skills/[A-Za-z0-9_-]+/SKILL\.md)\Z")
SHA = re.compile(r"[0-9a-f]{64}\Z")


class EvolutionRecordError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__("演化记录无效、来源已变化或无法安全读写。")


def _need(ok, code="record_invalid"):
    if not ok:
        raise EvolutionRecordError(code)


def _guard(fn):
    @wraps(fn)
    def run(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except EvolutionRecordError:
            raise
        except MineInputError as error:
            code = "record_missing" if error.missing else "record_changed" if error.code in ("pin_mismatch", "selected_files_changed") else "record_limit" if error.code == "input_limit" else "record_invalid"
            raise EvolutionRecordError(code) from None
        except FileExistsError:
            raise EvolutionRecordError("record_exists") from None
        except (OSError, ValueError, TypeError, UnicodeError, RecursionError):
            raise EvolutionRecordError("record_io") from None
    return run


def _fields(v, keys):
    _need(type(v) is dict and set(v) == set(keys.split()))


def _count(v, maximum=2**53-1, minimum=0):
    return type(v) is int and minimum <= v <= maximum


def _sha(v):
    return type(v) is str and SHA.fullmatch(v) is not None


def _uuid(v):
    try:
        return type(v) is str and str(UUID(v)) == v
    except ValueError:
        return False


def _path(v):
    _need(type(v) is str and 0 < len(v.encode("utf-8")) <= 512 and not re.search(r"[\\:\x00-\x1f\x7f]", v)
          and not v.startswith("/") and all(p not in ("", ".", "..") for p in v.split("/")) and unicodedata.normalize("NFC", v) == v, "record_path")
    return v


def _pin(v):
    _fields(v, "path sha256"); _need(_sha(v["sha256"]))
    return {"path": _path(v["path"]), "sha256": v["sha256"]}


def _root(value):
    root = Path(value)
    _need(root.is_absolute() and str(root) == os.path.normpath(str(root)), "record_path")
    return root


def _canonical(v):
    return (json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)+"\n").encode("utf-8")


def _input(raw):
    _need(type(raw) is bytes)
    _need(len(raw) <= MAX_JSON, "record_limit")
    return _json(raw)


def _target(v):
    _need(type(v) is str and TARGET.fullmatch(v) is not None, "record_path")
    return v


def _targets(values, fields):
    _need(type(values) is list and 1 <= len(values) <= 16)
    seen = set()
    for row in values:
        _fields(row, fields); name = _target(row["path"]); key = name.casefold()
        _need(key not in seen); seen.add(key)
        _need(_sha(row["expectedBaseHash"]) or row["expectedBaseHash"] is None and name.startswith("skills/"))
    return sorted(values, key=lambda v: v["path"])


def _start(v):
    _fields(v, "schema version experimentId report findingId qualification baseProductDigest governance targets proposalLimits")
    _need(v["schema"] == "killstata_evolution_start" and type(v["version"]) is int and v["version"] == 1 and _uuid(v["experimentId"]) and _sha(v["baseProductDigest"]))
    finding = v["findingId"]
    _need(type(finding) is str and 0 < len(finding.encode("utf-8")) <= 128 and finding == finding.strip() and not re.search(r"[\x00-\x1f\x7f]", finding))
    for name in ("report", "qualification", "governance"): _pin(v[name])
    limits = v["proposalLimits"]; _fields(limits, "maxCandidates maxTargetBytes maxTotalBytes maxRationaleBytes")
    for key, maximum in (("maxCandidates", 8), ("maxTargetBytes", 16384), ("maxTotalBytes", 262144), ("maxRationaleBytes", 16384)):
        _need(_count(limits[key], maximum, 1), "record_limit")
    return {**v, "targets": _targets(v["targets"], "path expectedBaseHash")}


def _qualification(v, start):
    _fields(v, "schema version reportSHA256 findingId classification basis evidence")
    _need(v["schema"] == "killstata_evolution_qualification" and type(v["version"]) is int and v["version"] == 1 and v["reportSHA256"] == start["report"]["sha256"] and v["findingId"] == start["findingId"]
          and v["classification"] == "skill_or_prompt" and v["basis"] == "independent_cause_reproduction")
    return _pin(v["evidence"])


def _governance(v, *, current=True):
    _fields(v, "schema version protectedPaths files")
    _need(v["schema"] == "killstata_evolution_governance" and type(v["version"]) is int and v["version"] == 1 and type(v["protectedPaths"]) is list and 1 <= len(v["protectedPaths"]) <= 128 and type(v["files"]) is list and len(v["files"]) <= 8192)
    roots = [_path(p) for p in v["protectedPaths"]]
    _need(len({p.casefold() for p in roots}) == len(roots))
    if current: _need(roots == list(PROTECTED))
    names, aliases = [], set()
    for row in v["files"]:
        _fields(row, "path sha256 bytes"); p = _path(row["path"])
        _need(_sha(row["sha256"]) and _count(row["bytes"]) and any(p == root or p.startswith(root+"/") for root in roots) and p.casefold() not in aliases)
        names.append(p); aliases.add(p.casefold())
    _need(names == sorted(names))


def _report(v, start):
    _need(type(v) is dict and v.get("schema") == "weakness_report" and type(v.get("version")) is int and v["version"] in (1, 2) and type(v.get("findings")) is list and len(v["findings"]) <= 4096)
    _need(sum(type(f) is dict and f.get("id") == start["findingId"] for f in v["findings"]) == 1)


@contextmanager
def _reading(root):
    reader = _Reader(_root(root))
    try:
        yield reader
    finally:
        reader.close()


def _private(reader, parts, exclusive=False):
    fd = os.dup(reader.fd)
    try:
        for i, name in enumerate(parts):
            try: os.mkdir(name, 0o700, dir_fd=fd)
            except FileExistsError:
                if exclusive and i == len(parts)-1: raise
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            info = os.fstat(child)
            if not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700:
                os.close(child); _need(False, "record_path")
            os.close(fd); fd = child
        return fd
    except BaseException:
        os.close(fd); raise


def _prepare(root):
    with _reading(root) as reader:
        for kind in ("starts", "candidates"):
            os.close(_private(reader, [".evolution", kind]))


def _start_path(pin):
    value = _pin(pin); match = re.fullmatch(r"\.evolution/starts/([0-9a-f-]{36})/manifest\.json", value["path"])
    _need(match is not None and _uuid(match[1]), "record_path")
    return match[1]


def _candidate_path(pin):
    value = _pin(pin); match = re.fullmatch(r"\.evolution/candidates/([0-9a-f-]{36})/([1-8])/manifest\.json", value["path"])
    _need(match is not None and _uuid(match[1]), "record_path")
    return match[1], int(match[2])


def _frozen(reader, relative, maximum, sha):
    raw = reader.read(relative, maximum, {"sha256": sha})
    _need(stat.S_IMODE(reader.files[relative][-2]) == 0o444, "record_changed")
    return raw


def _sources(reader, start, directory=None):
    blobs = {}
    def selected(pin):
        pin = _pin(pin)
        relative = pin["path"] if directory is None else directory+"/objects/"+pin["sha256"]
        raw = reader.read(relative, MAX_SOURCE, pin) if directory is None else _frozen(reader, relative, MAX_SOURCE, pin["sha256"])
        blobs[pin["sha256"]] = raw
        return raw
    _report(_json(selected(start["report"])), start)
    evidence = _qualification(_json(selected(start["qualification"])), start)
    selected(evidence)
    _governance(_json(selected(start["governance"])), current=directory is None)
    return blobs


def _base(reader, target):
    name, expected = target["path"], target["expectedBaseHash"]
    relative = "config/base-instructions.md" if name == "base-instructions.md" else name
    try:
        raw = reader.read(relative, MAX_SOURCE)
    except MineInputError as error:
        if expected is None and error.missing: return
        raise
    _need(expected is not None and hashlib.sha256(raw).hexdigest() == expected, "record_changed")
    return raw


def _text(raw, maximum, nonempty=False):
    _need(len(raw) <= maximum and (raw or not nonempty), "record_limit")
    _need("\0" not in raw.decode("utf-8"))
    return raw


def _write(fd, name, raw):
    file = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=fd)
    try:
        offset = 0
        while offset < len(raw):
            count = os.write(file, raw[offset:]); _need(count > 0, "record_io"); offset += count
        os.fchmod(file, 0o444); os.fsync(file)
        info = os.fstat(file); _need(info.st_nlink == 1 and info.st_size == len(raw), "record_io")
    finally:
        os.close(file)


def _tree(reader, directory, expected):
    parent = reader._parent(directory+"/manifest.json")
    try:
        _need(set(os.listdir(parent)) == {"manifest.json", "objects"}, "record_changed")
        objects = os.open("objects", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try: _need(set(os.listdir(objects)) == set(expected), "record_changed")
        finally: os.close(objects)
    finally:
        os.close(parent)


def _publish(reader, directory, slot, value, blobs, current, maximum=MAX_JSON):
    objects = _private(reader, directory.split("/")+["objects"])
    try:
        for sha, raw in blobs.items():
            _write(objects, sha, raw)
            _frozen(reader, directory+"/objects/"+sha, len(raw), sha)
    finally:
        os.close(objects)
    raw = _canonical(value); _need(len(raw) <= maximum, "record_limit")
    temporary = ".manifest-"+str(uuid4())+".tmp"
    _write(slot, temporary, raw)
    current(); reader.current()
    os.link(temporary, "manifest.json", src_dir_fd=slot, dst_dir_fd=slot, follow_symlinks=False)
    os.unlink(temporary, dir_fd=slot)
    pin = {"path": directory+"/manifest.json", "sha256": hashlib.sha256(raw).hexdigest()}
    _frozen(reader, pin["path"], maximum, pin["sha256"]); _tree(reader, directory, blobs)
    return pin


def _load_start(reader, pin):
    experiment = _start_path(pin)
    raw = _frozen(reader, pin["path"], MAX_JSON, pin["sha256"])
    value = _start(_json(raw)); _need(value["experimentId"] == experiment and _canonical(value) == raw)
    directory = pin["path"].rsplit("/", 1)[0]
    blobs = _sources(reader, value, directory); _tree(reader, directory, blobs)
    return value


@_guard
def freeze_start(root, json_bytes):
    value = _start(_input(json_bytes)); _prepare(root)
    with _reading(root) as reader:
        blobs = _sources(reader, value)
        for target in value["targets"]: _base(reader, target)
        directory = ".evolution/starts/"+value["experimentId"]
        slot = _private(reader, directory.split("/"), exclusive=True)
        try: return _publish(reader, directory, slot, value, blobs, lambda: [_base(reader, t) for t in value["targets"] if t["expectedBaseHash"] is None])
        finally: os.close(slot)


@_guard
def read_start(root, pin):
    _start_path(pin)
    with _reading(root) as reader:
        value = _load_start(reader, pin); reader.current(); return value


def _candidate_input(v):
    _fields(v, "schema version candidateId candidateOrdinal start targets rationaleSHA256")
    _need(v["schema"] == "killstata_evolution_candidate_input" and type(v["version"]) is int and v["version"] == 1 and _uuid(v["candidateId"]) and _count(v["candidateOrdinal"], 8, 1) and _sha(v["rationaleSHA256"]))
    _start_path(v["start"])
    targets = _targets(v["targets"], "path expectedBaseHash newSHA256")
    _need(all(_sha(t["newSHA256"]) for t in targets))
    return {**v, "targets": targets}


def _allowed(targets, start):
    allowed = {t["path"]: t["expectedBaseHash"] for t in start["targets"]}
    _need(all(t["path"] in allowed and t["expectedBaseHash"] == allowed[t["path"]] for t in targets))


def _draft(reader, directory, files):
    allowed_dirs = {""}
    for name in files:
        for i in range(1, len(name.split("/"))): allowed_dirs.add("/".join(name.split("/")[:i]))
    marks = []
    def walk(fd, prefix=""):
        info = os.fstat(fd); names = sorted(os.listdir(fd)); _need(len(names) <= 32, "record_limit")
        marks.append((prefix, info.st_dev, info.st_ino, info.st_mode, info.st_mtime_ns, info.st_ctime_ns, names))
        for name in names:
            relative = prefix+"/"+name if prefix else name
            item = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(item.st_mode):
                _need(relative in allowed_dirs, "record_path")
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try: walk(child, relative)
                finally: os.close(child)
            else:
                _need(stat.S_ISREG(item.st_mode) and item.st_nlink == 1 and relative in files, "record_path")
    fd = reader._parent(directory+"/rationale.md")
    try: walk(fd)
    finally: os.close(fd)
    return marks


@_guard
def freeze_candidate(root, json_bytes):
    value = _candidate_input(_input(json_bytes)); _prepare(root)
    with _reading(root) as reader:
        start = _load_start(reader, value["start"]); limits = start["proposalLimits"]
        _need(value["candidateOrdinal"] <= limits["maxCandidates"]); _allowed(value["targets"], start)
        directory = ".evolution/candidates/"+start["experimentId"]+"/"+str(value["candidateOrdinal"])
        slot = _private(reader, directory.split("/"), exclusive=True)
        try:
            _sources(reader, start)
            draft = "drafts/"+start["experimentId"]+"/"+value["candidateId"]
            files = {t["path"] for t in value["targets"]} | {"rationale.md"}; before = _draft(reader, draft, files)
            blobs, targets = {}, []
            for target in value["targets"]:
                _base(reader, target)
                raw = reader.read(draft+"/"+target["path"], limits["maxTargetBytes"], {"sha256": target["newSHA256"]}); _text(raw, limits["maxTargetBytes"])
                blobs[target["newSHA256"]] = raw; targets.append({"path": target["path"], "expectedBaseHash": target["expectedBaseHash"], "contentSHA256": target["newSHA256"], "bytes": len(raw)})
            rationale = reader.read(draft+"/rationale.md", limits["maxRationaleBytes"], {"sha256": value["rationaleSHA256"]}); _text(rationale, limits["maxRationaleBytes"], True)
            _need(sum(t["bytes"] for t in targets)+len(rationale) <= limits["maxTotalBytes"], "record_limit")
            _need(any(t["contentSHA256"] != t["expectedBaseHash"] for t in targets))
            blobs[value["rationaleSHA256"]] = rationale
            frozen = {"schema": "killstata_evolution_candidate", "version": 1, "experimentId": start["experimentId"], "candidateId": value["candidateId"], "candidateOrdinal": value["candidateOrdinal"], "start": value["start"], "targets": targets, "rationale": {"contentSHA256": value["rationaleSHA256"], "bytes": len(rationale)}}
            def current():
                _need(_draft(reader, draft, files) == before, "record_changed")
                for target in value["targets"]:
                    if target["expectedBaseHash"] is None: _base(reader, target)
            return _publish(reader, directory, slot, frozen, blobs, current)
        finally:
            os.close(slot)


def _load_candidate(reader, pin):
    experiment, ordinal = _candidate_path(pin)
    raw = _frozen(reader, pin["path"], MAX_JSON, pin["sha256"]); v = _json(raw)
    _fields(v, "schema version experimentId candidateId candidateOrdinal start targets rationale")
    _need(v["schema"] == "killstata_evolution_candidate" and type(v["version"]) is int and v["version"] == 1 and v["experimentId"] == experiment and _uuid(v["candidateId"]) and _count(v["candidateOrdinal"], 8, 1) and v["candidateOrdinal"] == ordinal)
    start = _load_start(reader, v["start"]); _need(start["experimentId"] == experiment and ordinal <= start["proposalLimits"]["maxCandidates"])
    targets = _targets(v["targets"], "path expectedBaseHash contentSHA256 bytes"); _need(targets == v["targets"]); _allowed(targets, start)
    limits = start["proposalLimits"]; _fields(v["rationale"], "contentSHA256 bytes")
    _need(_sha(v["rationale"]["contentSHA256"]) and _count(v["rationale"]["bytes"], limits["maxRationaleBytes"], 1))
    directory = pin["path"].rsplit("/", 1)[0]; contents, shas = {}, set()
    for target in targets:
        _need(_sha(target["contentSHA256"]) and _count(target["bytes"], limits["maxTargetBytes"]))
        content = _frozen(reader, directory+"/objects/"+target["contentSHA256"], limits["maxTargetBytes"], target["contentSHA256"]); _need(len(content) == target["bytes"]); _text(content, limits["maxTargetBytes"])
        contents[target["path"]] = content; shas.add(target["contentSHA256"])
    rat = v["rationale"]; rationale = _frozen(reader, directory+"/objects/"+rat["contentSHA256"], limits["maxRationaleBytes"], rat["contentSHA256"]); _need(len(rationale) == rat["bytes"]); _text(rationale, limits["maxRationaleBytes"], True)
    _need(sum(t["bytes"] for t in targets)+rat["bytes"] <= limits["maxTotalBytes"] and any(t["contentSHA256"] != t["expectedBaseHash"] for t in targets) and _canonical(v) == raw)
    contents["rationale.md"] = rationale; shas.add(rat["contentSHA256"]); _tree(reader, directory, shas)
    return v, contents


@_guard
def read_candidate(root, pin):
    _candidate_path(pin)
    with _reading(root) as reader:
        value, _ = _load_candidate(reader, pin); reader.current(); return value


@_guard
def read_candidate_content(root, pin, target_or_rationale):
    _candidate_path(pin); _need(target_or_rationale == "rationale.md" or type(target_or_rationale) is str and TARGET.fullmatch(target_or_rationale), "record_path")
    with _reading(root) as reader:
        _, contents = _load_candidate(reader, pin); _need(target_or_rationale in contents, "record_missing"); reader.current(); return contents[target_or_rationale]
