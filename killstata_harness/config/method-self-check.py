"""独占 probe 的标准库驱动；正常退出只表示包内脚本自检结束。"""
import sys

sys.dont_write_bytecode = True

import email.parser
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import runpy
import stat
import unicodedata


_FILE_BYTES = 512 * 1024
_TOTAL_BYTES = 2 * 1024 * 1024
_OUTPUT_BYTES = 200000
_SAFE_INTEGER = 2 ** 53 - 1
_DIGEST = re.compile(r"[a-f0-9]{64}\Z")
_UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
_PRIVATE = re.compile(r'''/(?:Users|home)(?:/|\b)|[a-z]:[\\/]|file://|\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b|(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[=:]\s*["'][^"'\s]{8,}["']''', re.I)


class _JSONNumber(float):
    def __new__(cls, token):
        value = super().__new__(cls, token)
        value.token = token
        return value


def _need(condition):
    if not condition:
        raise ValueError("invalid method package")


def _fields(value, names):
    _need(isinstance(value, dict) and set(value) == set(names.split()))
    return value


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _count(value):
    return _number(value) and 0 <= value <= _SAFE_INTEGER and value == int(value)


def _text(value, nonempty=True, maximum=16000):
    _need(isinstance(value, str) and (not nonempty or bool(value.strip())))
    _need(not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", value))
    _need(len(value.encode("utf-8")) <= maximum and not _PRIVATE.search(value))
    return value


def _fold(value):
    return unicodedata.normalize("NFKC", value).lower().replace("ß", "ss").replace("ς", "σ")


def _relative(value):
    _need(isinstance(value, str) and 0 < len(value.encode("utf-8")) <= 512)
    _need(not re.search(r"[\x00-\x1f\x7f\\:]", value) and not value.startswith("/"))
    _need(value == unicodedata.normalize("NFC", value))
    parts = value.split("/")
    _need(len(parts) <= 8 and all(p and p not in (".", "..") and p.strip() == p and not p.endswith(".") for p in parts))
    _need(Path(value).suffix in (".py", ".json", ".md") and _fold(parts[0]) != "manifest.json")
    return value


def _names(value, maximum=1000):
    _need(isinstance(value, list) and len(value) <= maximum)
    result = [_text(item) for item in value]
    _need(len(set(result)) == len(result))
    return result


def _json(raw):
    def pairs(items):
        result = {}
        for key, value in items:
            _need(key not in result)
            result[key] = value
        return result

    def finite(value, depth=0):
        _need(depth <= 64)
        if isinstance(value, str):
            value.encode("utf-8")
        elif isinstance(value, _JSONNumber):
            _need(math.isfinite(value))
        elif isinstance(value, list):
            for item in value: finite(item, depth + 1)
        elif isinstance(value, dict):
            for key, item in value.items():
                key.encode("utf-8"); finite(item, depth + 1)

    def invalid_constant(_):
        raise ValueError("nonfinite JSON number")

    value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_int=_JSONNumber,
                       parse_float=_JSONNumber, parse_constant=invalid_constant)
    finite(value)
    return value


def _canonical(value):
    # 这里只消费 Node 已保存的数字 lexeme；不以 Python 浮点重编码替代其规范字节。
    if isinstance(value, _JSONNumber):
        return value.token
    if isinstance(value, list):
        return "[" + ",".join(_canonical(v) for v in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + _canonical(value[k]) for k in sorted(value)) + "}"
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _parameter(raw):
    _fields(raw, "type required default enum minimum maximum")
    _need(raw["type"] in ("number", "integer", "string", "boolean", "column") and isinstance(raw["required"], bool))
    numeric = raw["type"] in ("number", "integer")
    for key in ("minimum", "maximum"):
        _need(raw[key] is None or numeric and _number(raw[key]))
    _need(raw["minimum"] is None or raw["maximum"] is None or raw["minimum"] <= raw["maximum"])

    def scalar(value):
        if numeric:
            _need(_number(value) and (raw["type"] != "integer" or abs(value) <= _SAFE_INTEGER and value == int(value)))
            _need((raw["minimum"] is None or value >= raw["minimum"]) and (raw["maximum"] is None or value <= raw["maximum"]))
        elif raw["type"] == "boolean":
            _need(isinstance(value, bool))
        else:
            _text(value, raw["type"] == "column")
        return value

    values = raw["enum"]
    _need(values is None or isinstance(values, list) and 0 < len(values) <= 1000)
    if values is not None:
        values = [scalar(v) for v in values]; _need(len(set(values)) == len(values))
    if raw["default"] is not None:
        fallback = scalar(raw["default"]); _need(values is None or fallback in values)


def _draft(raw):
    _fields(raw, "schema version name description tags inputContract parameters entrypoint resultAdapter dependencies syntheticExample selfCheck validatorRef applicability limitations files")
    _need(raw["schema"] == "killstata_method_draft" and _count(raw["version"]) and raw["version"] == 1)
    _text(raw["name"], maximum=512); _text(raw["description"]); _names(raw["tags"], 20)
    contract = _fields(raw["inputContract"], "description requiredColumns uniqueKeys")
    _text(contract["description"]); columns = _names(contract["requiredColumns"])
    keys = contract["uniqueKeys"]; _need(isinstance(keys, list) and len(keys) <= 1000)
    for key in keys:
        _need(bool(_names(key)) and all(column in columns for column in key))
    _need(len({tuple(key) for key in keys}) == len(keys))
    parameters, dependencies = raw["parameters"], raw["dependencies"]
    _need(isinstance(parameters, dict) and len(parameters) <= 1000 and isinstance(dependencies, dict) and len(dependencies) <= 100)
    for key, value in parameters.items():
        _need(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", key) and key not in ("__proto__", "constructor", "prototype")); _parameter(value)
    dependency_names = set()
    for key, value in dependencies.items():
        normalized = re.sub(r"[-_.]+", "-", key.lower())
        _need(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", key) and normalized not in dependency_names)
        dependency_names.add(normalized); _text(value, maximum=128)
        _need(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.!+_-]*", value))
    files = raw["files"]; _need(isinstance(files, list) and 0 < len(files) <= 32)
    aliases, leaves, total = {}, set(), 0
    for ref in files:
        _fields(ref, "path sha256 bytes"); name = _relative(ref["path"])
        _need(isinstance(ref["sha256"], str) and _DIGEST.fullmatch(ref["sha256"]) and _count(ref["bytes"]) and ref["bytes"] <= _FILE_BYTES)
        total += int(ref["bytes"]); parts = name.split("/")
        for index in range(1, len(parts) + 1):
            prefix = "/".join(parts[:index]); key = _fold(prefix)
            _need(key not in aliases or aliases[key] == prefix); aliases[key] = prefix
            _need(index == len(parts) or key not in leaves)
        key = _fold(name)
        _need(key not in leaves and not any(other.startswith(key + "/") for other in aliases)); leaves.add(key)
    _need(total <= _TOTAL_BYTES)
    paths = {ref["path"] for ref in files}
    for key in ("entrypoint", "syntheticExample", "selfCheck"):
        name = _relative(raw[key]); _need(name.endswith(".py") and name in paths)
    adapter = _fields(raw["resultAdapter"], "kind path")
    _need(adapter["kind"] in ("json", "killstata_result_v2"))
    _need(adapter["path"] is None or _relative(adapter["path"]) in paths)
    if raw["validatorRef"] is not None:
        validator = _fields(raw["validatorRef"], "id version")
        _text(validator["id"], maximum=256); _text(validator["version"], maximum=128)
    _text(raw["applicability"]); _need(bool(_names(raw["limitations"], 100)))
    return raw


def _directories(directory):
    name = os.fspath(directory)
    _need(os.path.isabs(name) and os.path.normpath(name) == name and not re.search(r"[\x00-\x1f\x7f]", name))
    current, identities = Path(Path(name).anchor), []
    for part in ("", *Path(name).parts[1:]):
        if part: current /= part
        observed = current.lstat(); _need(stat.S_ISDIR(observed.st_mode) and not stat.S_ISLNK(observed.st_mode))
        identities.append((str(current), observed.st_dev, observed.st_ino))
    return identities


def _stamp(value):
    return (value.st_dev, value.st_ino, value.st_mode, value.st_size, value.st_mtime_ns, value.st_ctime_ns, value.st_nlink)


def _read_regular(file, maximum=_FILE_BYTES, unique=True):
    parents = _directories(file.parent); before = file.lstat()
    _need(stat.S_ISREG(before.st_mode) and not stat.S_ISLNK(before.st_mode) and (not unique or before.st_nlink == 1))
    _need(0 <= before.st_size <= maximum)
    fd = os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        _need(_stamp(before) == _stamp(os.fstat(fd)))
        with os.fdopen(fd, "rb", closefd=False) as stream: raw = stream.read(maximum + 1)
        _need(len(raw) == before.st_size and _stamp(before) == _stamp(os.fstat(fd)) == _stamp(file.lstat()))
        _need(parents == _directories(file.parent))
        return raw, (_stamp(before), parents)
    finally:
        os.close(fd)


def _manifest(name):
    _need(os.path.isabs(name) and os.path.normpath(name) == name)
    file = Path(name); raw, identity = _read_regular(file)
    record = _fields(_json(raw), "schema version packageId revision contentHash createdAt draft")
    _need(record["schema"] == "killstata_method_package" and _count(record["version"]) and record["version"] == 1)
    _need(isinstance(record["packageId"], str) and _UUID.fullmatch(record["packageId"]))
    _need(_count(record["revision"]) and record["revision"] > 0 and _count(record["createdAt"]))
    _need(isinstance(record["contentHash"], str) and _DIGEST.fullmatch(record["contentHash"]))
    draft = _draft(record["draft"])
    digest = hashlib.sha256(b"KillStata.method-package.v1\0" + _canonical(draft).encode("utf-8")).hexdigest()
    _need(digest == record["contentHash"])
    return file, draft, raw, identity


def _assets(manifest, draft, manifest_raw, manifest_identity):
    expected = {manifest.name, *(ref["path"] for ref in draft["files"])}
    directories = set()
    for name in expected:
        parent = Path(name).parent
        while parent != Path("."):
            directories.add(parent.as_posix()); parent = parent.parent
    observed = []

    def walk(directory, prefix=""):
        observed.append((str(directory), _directories(directory)))
        for file in sorted(directory.iterdir()):
            name = prefix + file.name; value = file.lstat()
            if stat.S_ISDIR(value.st_mode) and not stat.S_ISLNK(value.st_mode):
                _need(name in directories); directories.remove(name); walk(file, name + "/")
            else:
                _need(stat.S_ISREG(value.st_mode) and not stat.S_ISLNK(value.st_mode) and value.st_nlink == 1 and name in expected)
                expected.remove(name)

    walk(manifest.parent); _need(not expected and not directories)
    pins = [(manifest, manifest_raw, manifest_identity)]
    for ref in draft["files"]:
        file = manifest.parent / ref["path"]; raw, identity = _read_regular(file)
        _need(len(raw) == ref["bytes"] and hashlib.sha256(raw).hexdigest() == ref["sha256"])
        _text(raw.decode("utf-8"), False, _FILE_BYTES)
        if file.suffix == ".json": _json(raw)
        pins.append((file, raw, identity))
    for file, raw, identity in pins:
        current, current_identity = _read_regular(file); _need(raw == current and identity == current_identity)
    for name, identity in observed: _need(identity == _directories(Path(name)))


def _environment(draft):
    dependencies = []
    for name, declared in sorted(draft["dependencies"].items()):
        item = {"name": name, "declared": declared, "actual": None, "metadataPath": None, "recordPath": None}
        try:
            distribution = importlib.metadata.distribution(name)
        except importlib.metadata.PackageNotFoundError:
            dependencies.append(item); continue
        directory = getattr(distribution, "_path", None)
        _need(isinstance(directory, Path) and directory.name.endswith(".dist-info"))
        directory = directory.absolute(); metadata_file = directory / "METADATA"
        raw, _ = _read_regular(metadata_file, unique=False)
        message = email.parser.BytesParser().parsebytes(raw)
        versions = message.get_all("Version", []); _need(len(versions) == 1)
        actual = _text(versions[0], maximum=128)
        record = directory / "RECORD"
        if os.path.lexists(record):
            observed = record.lstat(); _need(stat.S_ISREG(observed.st_mode) and not stat.S_ISLNK(observed.st_mode))
            item["recordPath"] = str(record)
        item.update(actual=actual, metadataPath=str(metadata_file)); dependencies.append(item)
    report = {"schema": "killstata_method_environment", "version": 1, "pythonVersion": sys.version.split()[0],
              "executable": os.path.realpath(sys.executable), "dependencies": dependencies}
    raw = json.dumps(report, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n"
    _need(len(raw.encode("utf-8")) <= _OUTPUT_BYTES)
    return raw


def main(args):
    if len(args) != 2 or args[0] not in ("environment", "self_check"):
        print("method_check_arguments_invalid", file=sys.stderr)
        return 2
    try:
        manifest, draft, raw, identity = _manifest(args[1])
        if args[0] == "self_check": _assets(manifest, draft, raw, identity)
    except (ValueError, OSError, UnicodeError, RecursionError, TypeError, OverflowError):
        print("method_package_invalid", file=sys.stderr)
        return 2
    if args[0] == "environment":
        try:
            report = _environment(draft)
        except (ValueError, OSError, UnicodeError, TypeError, AttributeError):
            print("method_environment_unavailable", file=sys.stderr)
            return 2
        sys.stdout.write(report)
        return 0
    sys.path.insert(0, str(manifest.parent))
    check = str(manifest.parent / draft["selfCheck"])
    sys.argv = [check]
    runpy.run_path(check, run_name="__main__")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
