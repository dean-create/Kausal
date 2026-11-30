"""Fixed local candidate ABI driver; output is an experimental numeric declaration, never a source grant."""
import sys

sys.dont_write_bytecode = True

import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import runpy
import stat
import struct
from types import ModuleType
from uuid import uuid4

_MAX_FRAME = 64 * 1024 * 1024
_ROLES = ("dependent", "endogenous", "instrument", "control")


def _need(value):
    if not value: raise ValueError("invalid fixed candidate request")


def _fields(value, names):
    _need(type(value) is dict and set(value) == set(names.split())); return value


def _count(value, maximum, minimum=0):
    return type(value) is int and minimum <= value <= maximum


def _text(value, maximum=256):
    _need(type(value) is str and bool(value.strip()) and not re.search(r"[\x00-\x1f\x7f]", value) and len(value.encode("utf-8")) <= maximum)
    return value


def _relative(value):
    _text(value, 1024); _need(not value.startswith("/") and not re.search(r"[\\:]", value))
    _need(all(part and part not in (".", "..") and part.strip() == part for part in value.split("/"))); return value


def _directories(directory):
    identities = []
    for parent in [*reversed(directory.parents), directory]:
        value = parent.lstat(); _need(stat.S_ISDIR(value.st_mode) and not stat.S_ISLNK(value.st_mode)); identities.append((str(parent), value.st_dev, value.st_ino))
    return identities


def _stamp(value):
    return value.st_dev, value.st_ino, value.st_mode, value.st_size, value.st_mtime_ns, value.st_ctime_ns, value.st_nlink


def _read(file, maximum):
    parents = _directories(file.parent); before = file.lstat()
    _need(stat.S_ISREG(before.st_mode) and not stat.S_ISLNK(before.st_mode) and before.st_nlink == 1 and before.st_size <= maximum)
    read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(file, read_flags)
    try:
        _need(_stamp(before) == _stamp(os.fstat(fd)))
        with os.fdopen(fd, "rb", closefd=False) as stream: raw = stream.read(before.st_size + 1)
        _need(len(raw) == before.st_size and _stamp(before) == _stamp(os.fstat(fd)) == _stamp(file.lstat()) and parents == _directories(file.parent))
        return raw
    finally: os.close(fd)


def _json(raw):
    def pairs(items):
        result = {}
        for name, value in items: _need(name not in result); result[name] = value
        return result
    def finite(token):
        value = float(token); _need(math.isfinite(value)); return value
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_float=finite, parse_constant=lambda _: _need(False))
    def tree(item, depth=0):
        _need(depth <= 64)
        if type(item) is str: item.encode("utf-8")
        elif type(item) is dict:
            for key, child in item.items(): key.encode("utf-8"); tree(child, depth + 1)
        elif type(item) is list:
            for child in item: tree(child, depth + 1)
    tree(value); return value


def _pin(value, name, maximum):
    _fields(value, "path sha256 bytes")
    _need(value["path"] == name and type(value["sha256"]) is str and re.fullmatch(r"[a-f0-9]{64}", value["sha256"]) and _count(value["bytes"], maximum, 1))


def _request(file):
    _need(file.is_absolute() and file.name == "request.json")
    value = _fields(_json(_read(file, 2 * 1024 * 1024)), "schema version frame code parameters dependencies")
    _need(value["schema"] == "killstata_candidate_request" and type(value["version"]) is int and value["version"] == 1)
    _pin(value["frame"], "frame.json", _MAX_FRAME)
    parameters = _fields(value["parameters"], "dependent endogenous instrument control alpha intercept homoskedastic missing")
    names = [_text(parameters[key]) for key in _ROLES]; _need(len(set(names)) == 4)
    _need(type(parameters["alpha"]) is float and parameters["alpha"] == .05 and parameters["intercept"] is True and parameters["homoskedastic"] is True and parameters["missing"] == "error")
    dependencies = value["dependencies"]; _need(type(dependencies) is dict and 3 <= len(dependencies) <= 100); seen = set()
    for name, version in dependencies.items():
        _need(type(name) is str and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", name)); normalized = re.sub(r"[-_.]+", "-", name.lower())
        _need(normalized not in seen); seen.add(normalized); _text(version, 128); _need(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.!+_-]*", version))
    _need({"numpy", "pandas", "scipy"} <= seen)
    code = _fields(value["code"], "entrypoint files"); entry = _relative(code["entrypoint"])
    _need(entry.startswith("assets/") and entry.endswith(".py") and type(code["files"]) is list and 0 < len(code["files"]) <= 34)
    names = set(); total = 0
    for item in code["files"]:
        _fields(item, "path sha256 bytes"); name = _relative(item["path"])
        _need(name.startswith("assets/") or name in ("manifest.json", "package-manifest.json"))
        _need(name not in names and _count(item["bytes"], 512 * 1024) and type(item["sha256"]) is str and re.fullmatch(r"[a-f0-9]{64}", item["sha256"]))
        names.add(name); total += item["bytes"]
    _need(entry in names and "manifest.json" in names and total <= 3 * 1024 * 1024)
    return value


def _environment(root, request):
    helper = root / "environment-helper.py"; _read(helper, 512 * 1024)
    namespace = runpy.run_path(str(helper), run_name="_killstata_candidate_environment_helper")
    return namespace["_environment"]({"dependencies": request["dependencies"]})


def _code_tree(root, code):
    expected = {item["path"] for item in code["files"]}; directories = set()
    for name in expected:
        parent = Path(name).parent
        while parent != Path("."): directories.add(parent.as_posix()); parent = parent.parent
    found = set()
    def walk(directory, prefix=""):
        _directories(directory)
        for file in directory.iterdir():
            name = prefix + file.name; value = file.lstat()
            if stat.S_ISDIR(value.st_mode) and not stat.S_ISLNK(value.st_mode): _need(name in directories); walk(file, name + "/")
            else: _need(name in expected and stat.S_ISREG(value.st_mode) and not stat.S_ISLNK(value.st_mode) and value.st_nlink == 1); found.add(name)
    walk(root); _need(found == expected)
    for item in code["files"]:
        raw = _read(root / item["path"], 512 * 1024); _need(len(raw) == item["bytes"] and hashlib.sha256(raw).hexdigest() == item["sha256"])


def _frame(root, pin, parameters):
    raw = _read(root / "frame.json", _MAX_FRAME); _need(len(raw) == pin["bytes"] and hashlib.sha256(raw).hexdigest() == pin["sha256"])
    packet = _fields(_json(raw), "schema version rows roles columns"); count = packet["rows"]
    _need(packet["schema"] == "killstata_candidate_frame" and type(packet["version"]) is int and packet["version"] == 1 and _count(count, len(raw), 4))
    roles = _fields(packet["roles"], "dependent endogenous instrument control"); _need(roles == {key: parameters[key] for key in _ROLES})
    _need(type(packet["columns"]) is list and len(packet["columns"]) == 4); series = {}
    import pandas as pd
    for column, key in zip(packet["columns"], _ROLES):
        _fields(column, "name dtype values"); _need(column["name"] == roles[key] and column["dtype"] in ("int64", "Int64", "float64", "Float64", "object") and type(column["values"]) is list and len(column["values"]) == count)
        values = []
        for cell in column["values"]:
            _need(type(cell) is list and bool(cell))
            if cell[0] == "int64":
                _need(len(cell) == 2 and type(cell[1]) is str and re.fullmatch(r"0|-?[1-9][0-9]*", cell[1])); value = int(cell[1])
                _need(-(2 ** 63) <= value < 2 ** 63 and int(float(value)) == value and column["dtype"] in ("int64", "Int64", "object"))
            else:
                _need(len(cell) == 3 and cell[:2] == ["float64", "finite"] and type(cell[2]) is str and re.fullmatch(r"[0-9a-f]{16}", cell[2]) and column["dtype"] in ("float64", "Float64", "object"))
                value = struct.unpack(">d", bytes.fromhex(cell[2]))[0]; _need(math.isfinite(value))
            values.append(value)
        series[column["name"]] = pd.Series(values, dtype=column["dtype"])
    data = pd.DataFrame(series); data.index = pd.RangeIndex(count); data.attrs = {}; return data


def _validator(root):
    directory = root / "validation"; _need({p.name for p in directory.iterdir()} == {"errors.py", "ar_f_result.py"})
    name = "_killstata_candidate_validation_" + uuid4().hex; parent = ModuleType(name); parent.__path__ = [str(directory)]; sys.modules[name] = parent
    for leaf in ("errors", "ar_f_result"):
        file = directory / (leaf + ".py"); raw = _read(file, 512 * 1024); module = ModuleType(name + "." + leaf); module.__package__ = name; module.__file__ = str(file)
        sys.modules[module.__name__] = module; exec(compile(raw, str(file), "exec"), module.__dict__)
    return sys.modules[name + ".ar_f_result"].validate_ar_f_result


def _entry(root, relative):
    assets = root / "assets"; entry = root / relative; name = "_killstata_candidate_" + uuid4().hex; parent_name = None
    parents = [assets]; current = assets
    for part in Path(relative).parts[1:-1]: current = current / part; parents.append(current)
    last = None
    for index, directory in enumerate(parents):
        package_name = name if index == 0 else parent_name + "._p" + str(index)
        initializer = directory / "__init__.py"
        if initializer.is_file():
            spec = importlib.util.spec_from_file_location(package_name, initializer, submodule_search_locations=[str(directory)])
            module = importlib.util.module_from_spec(spec); sys.modules[package_name] = module; spec.loader.exec_module(module)
        else:
            module = ModuleType(package_name); module.__path__ = [str(directory)]; module.__package__ = package_name; sys.modules[package_name] = module
        parent_name, last = package_name, module
    if entry.name == "__init__.py": return last
    spec = importlib.util.spec_from_file_location(parent_name + "._entry", entry); module = importlib.util.module_from_spec(spec); sys.modules[spec.name] = module; spec.loader.exec_module(module); return module


def main(args):
    try:
        _need(len(args) == 2 and args[0] in ("environment", "run")); file = Path(args[1]); request = _request(file); root = file.parent
        if args[0] == "environment": sys.stdout.write(_environment(root, request)); return 0
        output = Path.cwd(); _directories(output); target = output / "candidate.result.json"; _need(not os.path.lexists(target))
        environment = _json(_environment(root, request).encode()); _need(all(item["actual"] == item["declared"] for item in environment["dependencies"]))
        code_root = root / "code"; _code_tree(code_root, request["code"])
        data = _frame(root, request["frame"], request["parameters"]); validate = _validator(root)
        sys.path[:0] = [str(code_root / Path(request["code"]["entrypoint"]).parent), str(code_root / "assets")]
        module = _entry(code_root, request["code"]["entrypoint"]); callback = getattr(module, "run", None); _need(callable(callback))
        result = callback(data, dict(request["parameters"])); validate(result); _need(result["nobs"] == len(data))
        raw = (json.dumps(result, ensure_ascii=False, sort_keys=True, allow_nan=False, indent=2) + "\n").encode(); _need(len(raw) <= 1024 * 1024)
        _directories(output)
        with target.open("xb") as stream: stream.write(raw)
        print(json.dumps({"path": "candidate.result.json", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})); return 0
    except Exception:
        print("candidate_run_invalid", file=sys.stderr); return 2


if __name__ == "__main__": raise SystemExit(main(sys.argv[1:]))
