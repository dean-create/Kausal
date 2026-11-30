"""Full governance byte evidence; callers supply the trusted source root explicitly."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import stat
import unicodedata

from gate import PROTECTED
from mine_v2 import MineInputError, _Reader, _canonical, _count, _fields, _hash, _need, _relative, _stamp

MAX_FILES = 8192
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_PATH_BYTES = 512
MAX_RECORD_BYTES = 4 * 1024 * 1024
MAX_DEPTH = 20
EXCLUDED = frozenset(("__pycache__", "node_modules"))


class GovernanceError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _error(error):
    if isinstance(error, GovernanceError):
        return error
    code = getattr(error, "code", None)
    return GovernanceError("governance_changed" if code == "selected_files_changed" else "governance_limit" if code == "input_limit" else "governance_invalid")


def _inventory(reader):
    files = []

    def walk(parent, name, relative, depth):
        _need(depth <= MAX_DEPTH, "input_limit")
        _relative(relative)
        _need(len(relative.encode("utf-8")) <= MAX_PATH_BYTES, "input_limit")
        before = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISREG(before.st_mode):
            _need(before.st_nlink == 1, "invalid_file")
            files.append(relative)
            _need(len(files) <= MAX_FILES, "input_limit")
        elif stat.S_ISDIR(before.st_mode):
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            try:
                _need(_stamp(before) == _stamp(os.fstat(child)), "selected_files_changed")
                for entry in sorted(os.listdir(child)):
                    if entry not in EXCLUDED:
                        walk(child, entry, relative + "/" + entry, depth + 1)
                _need(_stamp(before) == _stamp(os.fstat(child)) == _stamp(os.stat(name, dir_fd=parent, follow_symlinks=False)), "selected_files_changed")
            finally:
                os.close(child)
        else:
            _need(False, "invalid_file")

    for relative in PROTECTED:
        try:
            parent = reader._parent(relative)
        except FileNotFoundError:
            continue
        try:
            try:
                os.stat(relative.split("/")[-1], dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                continue
            walk(parent, relative.split("/")[-1], relative, 0)
        finally:
            os.close(parent)
    files.sort()
    canonical = [unicodedata.normalize("NFC", name).casefold() for name in files]
    _need(len(set(canonical)) == len(canonical), "invalid_file")
    return files


def capture_governance(root):
    """Capture all selected control bytes, not a permission or provenance certificate."""
    reader = None
    try:
        reader = _Reader(Path(root))
        names = _inventory(reader)
        files = []
        for name in names:
            raw = reader.read(name, MAX_FILE_BYTES)
            files.append({"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        _need(_inventory(reader) == names, "selected_files_changed")
        reader.current()
        record = {"schema": "killstata_evolution_governance", "version": 1, "protectedPaths": list(PROTECTED), "files": files}
        _need(len(_canonical(record)) + 1 <= MAX_RECORD_BYTES, "input_limit")
        return record
    except (MineInputError, OSError, TypeError, ValueError, UnicodeError) as error:
        raise _error(error) from error
    finally:
        if reader is not None:
            reader.close()


def assert_governance(root, record):
    """Reject malformed or stale evidence before a controlled operation."""
    try:
        _need(_fields(record, "schema version protectedPaths files") and record["schema"] == "killstata_evolution_governance"
              and type(record["version"]) is int and record["version"] == 1 and record["protectedPaths"] == list(PROTECTED), "invalid_record")
        files = record["files"]
        _need(type(files) is list and len(files) <= MAX_FILES, "invalid_record")
        names = []
        for file in files:
            _need(_fields(file, "path sha256 bytes") and _hash(file["sha256"]) and _count(file["bytes"]) and file["bytes"] <= MAX_FILE_BYTES, "invalid_record")
            name = _relative(file["path"])
            _need(len(name.encode("utf-8")) <= MAX_PATH_BYTES, "invalid_record")
            _need(any(name == p or name.startswith(p + "/") for p in PROTECTED), "invalid_record")
            names.append(name)
        _need(names == sorted(names) and len(set(names)) == len(names), "invalid_record")
        if _canonical(capture_governance(root)) != _canonical(record):
            raise GovernanceError("governance_changed")
    except (MineInputError, OSError, TypeError, ValueError, UnicodeError) as error:
        raise _error(error) from error
