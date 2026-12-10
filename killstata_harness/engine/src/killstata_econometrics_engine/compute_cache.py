"""有界内容寻址 LRU 磁盘缓存（fail-safe）：sha256 规整键、原子替换写入、损坏/非普通文件自动逐出。"""
from __future__ import annotations

from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import time
from typing import Any

DEFAULT_MAX_ENTRIES = 128
DEFAULT_MAX_BYTES = 256 * 1024 * 1024
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_OP_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_FORBIDDEN_SUBSTRINGS = ("/", "\\", "\x00", "..")
_OPEN_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_EXCL_WRITE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _OPEN_NOFOLLOW | getattr(os, "O_BINARY", 0)
_SAFE_READ_FLAGS = os.O_RDONLY | _OPEN_NOFOLLOW | getattr(os, "O_BINARY", 0)


def _has_control_char(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _validate_component(value: Any, field: str, *, max_len: int = 256) -> str:
    if not isinstance(value, str):
        raise ValueError(f"Invalid cache {field}: expected str")
    if not value or not value.strip() or len(value) > max_len:
        raise ValueError(f"Invalid cache {field}: empty or exceeds {max_len} chars")
    if _has_control_char(value) or any(tok in value for tok in _FORBIDDEN_SUBSTRINGS):
        raise ValueError(f"Invalid cache {field}: contains forbidden characters or path traversal")
    return value


def _reject_nonfinite(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant in cache entry: {token}")


def _evict_path(target: Path) -> None:
    try:
        st = os.lstat(target)
    except OSError:
        return
    if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
        shutil.rmtree(target, ignore_errors=True)
    else:
        with suppress(OSError):
            os.unlink(target)


class ComputeCache:
    """基于 (op, input_sha256, script_sha256, env_fingerprint) 的有界 LRU 磁盘 JSON 缓存。"""

    def __init__(
        self,
        cache_dir: str | Path,
        *,
        max_entries: int = DEFAULT_MAX_ENTRIES,
        max_bytes: int = DEFAULT_MAX_BYTES,
    ) -> None:
        raw_dir = os.fspath(cache_dir)
        if not isinstance(raw_dir, str) or not raw_dir.strip() or "\x00" in raw_dir:
            raise ValueError("Invalid cache_dir")
        if isinstance(max_entries, bool) or not isinstance(max_entries, int) or max_entries < 1:
            raise ValueError("max_entries must be a positive integer")
        if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 1:
            raise ValueError("max_bytes must be a positive integer")

        path = Path(raw_dir)
        if path.is_symlink():
            raise ValueError("cache_dir must not be a symlink")
        if path.exists() and not path.is_dir():
            raise ValueError("cache_dir must be a directory")

        self.cache_dir = path
        self.max_entries = max_entries
        self.max_bytes = max_bytes
        self._clock_ns = 0

    @staticmethod
    def make_key(op: str, input_sha256: str, script_sha256: str, env_fingerprint: str) -> str:
        clean_op = _validate_component(op, "op", max_len=128)
        if not _SAFE_OP_RE.match(clean_op):
            raise ValueError("Invalid cache op format")
        payload = {
            "op": clean_op,
            "input_sha256": _validate_component(input_sha256, "input_sha256"),
            "script_sha256": _validate_component(script_sha256, "script_sha256"),
            "env_fingerprint": _validate_component(env_fingerprint, "env_fingerprint"),
        }
        canonical = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def _normalize_key(self, key: str | tuple[str, str, str, str]) -> str:
        if isinstance(key, tuple):
            if len(key) != 4:
                raise ValueError("Tuple cache key must contain (op, input_sha256, script_sha256, env_fingerprint)")
            return self.make_key(*key)
        clean = _validate_component(key, "key", max_len=512)
        if _SHA256_RE.match(clean):
            return clean
        return hashlib.sha256(clean.encode("utf-8")).hexdigest()

    def _ensure_dir(self) -> Path:
        if self.cache_dir.is_symlink():
            raise ValueError("cache_dir must not be a symlink")
        self.cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        resolved = self.cache_dir.resolve()
        if not resolved.is_dir():
            raise ValueError("cache_dir is not a directory")
        return resolved

    def entry_path(self, key: str | tuple[str, str, str, str]) -> Path:
        digest = self._normalize_key(key)
        root = self.cache_dir.resolve()
        target = root / f"{digest}.json"
        if target.parent != root:
            raise ValueError("Resolved cache path escaped cache_dir")
        return target

    def _next_timestamp_ns(self) -> int:
        now_ns = time.time_ns()
        self._clock_ns = now_ns if now_ns > self._clock_ns else self._clock_ns + 1
        return self._clock_ns

    def get(self, key: str | tuple[str, str, str, str]) -> Any | None:
        digest = self._normalize_key(key)
        target = self.entry_path(digest)
        try:
            st = os.lstat(target)
        except FileNotFoundError:
            return None
        except OSError:
            return None

        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            _evict_path(target)
            return None
        if st.st_size > self.max_bytes:
            _evict_path(target)
            return None

        fd: int | None = None
        try:
            fd = os.open(target, _SAFE_READ_FLAGS)
            fst = os.fstat(fd)
            if not stat.S_ISREG(fst.st_mode) or fst.st_size > self.max_bytes:
                os.close(fd)
                fd = None
                _evict_path(target)
                return None
            chunks: list[bytes] = []
            read_total = 0
            while True:
                buf = os.read(fd, 65536)
                if not buf:
                    break
                read_total += len(buf)
                if read_total > self.max_bytes:
                    raise ValueError("Cache entry exceeds max_bytes")
                chunks.append(buf)
        except OSError:
            _evict_path(target)
            return None
        except ValueError:
            _evict_path(target)
            return None
        finally:
            if fd is not None:
                with suppress(OSError):
                    os.close(fd)

        try:
            doc = json.loads(b"".join(chunks).decode("utf-8"), parse_constant=_reject_nonfinite)
        except (UnicodeDecodeError, ValueError):
            _evict_path(target)
            return None

        if not isinstance(doc, dict) or doc.get("v") != 1 or doc.get("key") != digest or "value" not in doc:
            _evict_path(target)
            return None

        ts_ns = self._next_timestamp_ns()
        with suppress(OSError):
            os.utime(target, ns=(ts_ns, ts_ns))
        return doc["value"]

    def put(self, key: str | tuple[str, str, str, str], value: Any) -> bool:
        digest = self._normalize_key(key)
        root = self._ensure_dir()
        target = root / f"{digest}.json"
        raw = json.dumps(
            {"v": 1, "key": digest, "value": value},
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
        ).encode("utf-8")

        if len(raw) > self.max_bytes:
            _evict_path(target)
            return False

        tmp_path = root / f".tmp.{os.getpid()}.{secrets.token_hex(6)}"
        fd: int | None = None
        try:
            fd = os.open(tmp_path, _EXCL_WRITE_FLAGS, 0o600)
            view = memoryview(raw)
            written = 0
            while written < len(view):
                written += os.write(fd, view[written:])
            os.close(fd)
            fd = None

            try:
                existing = os.lstat(target)
            except FileNotFoundError:
                existing = None
            if existing is not None and (stat.S_ISLNK(existing.st_mode) or not stat.S_ISREG(existing.st_mode)):
                _evict_path(target)

            os.replace(tmp_path, target)
            ts_ns = self._next_timestamp_ns()
            with suppress(OSError):
                os.utime(target, ns=(ts_ns, ts_ns))
        except Exception:
            if fd is not None:
                with suppress(OSError):
                    os.close(fd)
            with suppress(OSError):
                os.unlink(tmp_path)
            raise

        self._prune(root)
        return True

    set = put

    def get_for(self, op: str, input_sha256: str, script_sha256: str, env_fingerprint: str) -> Any | None:
        return self.get(self.make_key(op, input_sha256, script_sha256, env_fingerprint))

    def put_for(self, op: str, input_sha256: str, script_sha256: str, env_fingerprint: str, value: Any) -> bool:
        return self.put(self.make_key(op, input_sha256, script_sha256, env_fingerprint), value)

    def delete(self, key: str | tuple[str, str, str, str]) -> bool:
        target = self.entry_path(key)
        try:
            os.lstat(target)
        except OSError:
            return False
        _evict_path(target)
        return True

    def _prune(self, root: Path) -> None:
        records: list[tuple[int, str, int, Path]] = []
        total_bytes = 0
        try:
            with os.scandir(root) as it:
                for entry in it:
                    if entry.name.startswith(".tmp."):
                        continue
                    entry_p = Path(entry.path)
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                        if entry.name.endswith(".json"):
                            _evict_path(entry_p)
                        continue
                    if not entry.name.endswith(".json"):
                        continue
                    records.append((st.st_mtime_ns, entry.name, st.st_size, entry_p))
                    total_bytes += st.st_size
        except OSError:
            return

        if len(records) <= self.max_entries and total_bytes <= self.max_bytes:
            return

        records.sort(key=lambda item: (item[0], item[1]))
        remaining = len(records)
        for _, _, size, entry_p in records:
            if remaining <= self.max_entries and total_bytes <= self.max_bytes:
                break
            _evict_path(entry_p)
            remaining -= 1
            total_bytes -= size
