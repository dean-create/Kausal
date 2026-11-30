"""命名输入与输出目录的薄适配；不创建 Core 记录或研究授权。"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType

from .errors import EngineError

__all__ = ["ResearchWorkspace"]

_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}", re.ASCII)
_SHA256 = re.compile(r"[a-f0-9]{64}", re.ASCII)
_MANIFEST_LIMIT = 96 * 1024


def _invalid(field: str, message: str) -> EngineError:
    return EngineError("INVALID_ARGUMENT", message, field=field)


def _name(value: object) -> str:
    if not isinstance(value, str) or _NAME.fullmatch(value) is None:
        raise _invalid("name", "输入逻辑名必须沿用命名输入格式，不从文件名猜测。")
    return value


def _path(value: str | os.PathLike[str], field: str, *, absolute: bool = False) -> Path:
    try:
        raw = os.fspath(value)
        if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
            raise ValueError
        raw.encode("utf-8")
        path = Path(raw)
        if absolute and (not path.is_absolute() or ".." in path.parts):
            raise ValueError
        return path if absolute else path.resolve()
    except (TypeError, ValueError, OSError, RuntimeError) as error:
        raise _invalid(field, "路径必须是有效文本；环境清单必须使用绝对路径且不能含父级跳转。") from error


def _digest(value: object, field: str) -> str:
    if not isinstance(value, str) or _SHA256.fullmatch(value) is None:
        raise _invalid(field, "SHA-256 必须是 64 位小写十六进制文本。")
    return value


def _no_links(path: Path, field: str) -> None:
    try:
        if path.resolve() != path:
            raise ValueError
    except (OSError, RuntimeError, ValueError) as error:
        raise _invalid(field, "声明路径不能包含链接或无法解析的路径分量。") from error


def _file_digest(path: Path, field: str) -> str:
    try:
        # 与 Core 快照一样只读普通独立文件，不跟随末级链接或阻塞在 FIFO。
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        descriptor = os.open(path, flags)
        with os.fdopen(descriptor, "rb") as stream:
            metadata = os.fstat(stream.fileno())
            def identity(value):
                return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)

            if (not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1
                    or identity(metadata) != identity(before)):
                raise ValueError
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
            after = path.lstat()
            if (not stat.S_ISREG(after.st_mode) or after.st_nlink != 1
                    or identity(after) != identity(metadata)
                    or identity(os.fstat(stream.fileno())) != identity(metadata)):
                raise ValueError
            return digest.hexdigest()
    except (OSError, ValueError) as error:
        raise _invalid(field, "输入必须是可读的普通独立文件，不能缺失、为目录或链接。") from error


def _json(text: object, field: str) -> object:
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError
            result[key] = value
        return result

    def invalid_constant(value):
        raise ValueError

    try:
        if not isinstance(text, str) or len(text.encode("utf-8")) > _MANIFEST_LIMIT:
            raise ValueError
        return json.loads(text, object_pairs_hook=unique, parse_constant=invalid_constant)
    except (ValueError, TypeError, RecursionError) as error:
        raise _invalid(field, "输入清单必须是最多 96KiB 的合法 JSON，不允许重复字段或非有限常量。") from error


def _output(path: Path, *, existing: bool = False) -> Path:
    if (existing and not path.is_dir()) or any(
        parent.exists() and not parent.is_dir() for parent in (path, *path.parents)
    ):
        raise _invalid("output_dir", "输出路径及其父路径必须是目录；环境输出目录须已存在。")
    return path


@dataclass(frozen=True)
class _Input:
    path: Path
    sha256: str

    def checked_path(self, field: str) -> Path:
        _no_links(self.path, field)
        if _file_digest(self.path, field) != self.sha256:
            raise _invalid(field, "输入路径或字节与已核对的声明不符，不回退到原件或其它文件。")
        return self.path


@dataclass(frozen=True)
class ResearchWorkspace:
    """通过 from_env/from_paths 构造；只核对输入并返回路径，不创建目录。"""

    _inputs: Mapping[str, _Input]
    output_dir: Path

    @classmethod
    def from_env(cls) -> ResearchWorkspace:
        """读取 python_execute 的 v1 清单和快照，不解释 origin 为授权。"""
        run_value = os.environ.get("KILLSTATA_RUN_DIR")
        if run_value is None:
            raise _invalid("KILLSTATA_RUN_DIR", "缺少运行目录；独立 CLI 请显式使用 from_paths。")
        run = _path(run_value, "KILLSTATA_RUN_DIR", absolute=True)
        _no_links(run, "KILLSTATA_RUN_DIR")
        if not run.is_dir():
            raise _invalid("KILLSTATA_RUN_DIR", "运行目录不存在。")
        field = "KILLSTATA_INPUT_MANIFEST_JSON"
        text = os.environ.get(field)
        if text is None:
            raise _invalid(field, "缺少命名输入清单；独立 CLI 请显式使用 from_paths。")
        manifest = _json(text, field)
        if (not isinstance(manifest, dict) or set(manifest) != {"version", "inputs"}
                or type(manifest["version"]) is not int or manifest["version"] != 1
                or not isinstance(manifest["inputs"], list) or len(manifest["inputs"]) > 100):
            raise _invalid(field, "清单必须是 {version:1, inputs:[...]}，最多 100 项。")
        # Core 将同一文本同时写入固定清单文件与环境，不能任取一份作回退。
        manifest_path = run / "input-manifest.json"
        _no_links(manifest_path, field)
        if _file_digest(manifest_path, field) != hashlib.sha256(text.encode("utf-8")).hexdigest():
            raise _invalid(field, "环境清单与运行目录的固定清单不一致。")
        inputs: dict[str, _Input] = {}
        snapshots: list[str] = []
        for index, item in enumerate(manifest["inputs"]):
            if not isinstance(item, dict) or set(item) != {"name", "source", "snapshot", "sha256", "origin"}:
                raise _invalid(field, "命名输入必须完整声明 name/source/snapshot/sha256/origin。")
            name = _name(item["name"])
            if name in inputs:
                raise _invalid("name", "命名输入不能重名。")
            source = _path(item["source"], f"inputs.{name}.source", absolute=True)
            snapshot = _path(item["snapshot"], f"inputs.{name}.snapshot", absolute=True)
            if snapshot != run / "inputs" / f"{index}-{source.name}":
                raise _invalid(field, "输入快照与 Core 声明顺序及运行布局不一致。")
            origin = item["origin"]
            if (not isinstance(origin, dict) or not isinstance(origin.get("kind"), str)
                    or not origin["kind"].strip()):
                raise _invalid(field, "输入缺少显式来源对象；SDK 不猜测来源或授予权限。")
            entry = _Input(snapshot, _digest(item["sha256"], f"inputs.{name}.sha256"))
            entry.checked_path(f"inputs.{name}")
            inputs[name] = entry
            snapshots.append(str(snapshot))
        ordered = os.environ.get("KILLSTATA_INPUTS_JSON")
        if ordered is not None and _json(ordered, "KILLSTATA_INPUTS_JSON") != snapshots:
            raise _invalid("KILLSTATA_INPUTS_JSON", "有序输入环境与命名清单不一致。")
        destination = run / "outputs"
        _no_links(destination, "output_dir")
        return cls(MappingProxyType(inputs), _output(destination, existing=True))

    @classmethod
    def from_paths(
        cls,
        inputs: Mapping[str, str | os.PathLike[str]] | Sequence[tuple[str, str | os.PathLike[str]]],
        *,
        output_dir: str | os.PathLike[str],
        sha256: Mapping[str, str] | None = None,
    ) -> ResearchWorkspace:
        """独立 CLI 显式命名路径；可附预期 SHA，不读取 Harness 环境或创建 receipt。"""
        if isinstance(inputs, Mapping):
            pairs = list(inputs.items())
        elif isinstance(inputs, (list, tuple)):
            pairs = inputs
        else:
            raise _invalid("inputs", "inputs 必须是命名路径 Mapping 或显式二元组 list/tuple。")
        if len(pairs) > 100 or (sha256 is not None and not isinstance(sha256, Mapping)):
            raise _invalid("inputs", "命名输入最多 100 项；sha256 须为逻辑名到摘要的 Mapping。")
        entries: dict[str, _Input] = {}
        for pair in pairs:
            if not isinstance(pair, (tuple, list)) or len(pair) != 2:
                raise _invalid("inputs", "每个输入必须完整声明逻辑名与路径。")
            name = _name(pair[0])
            if name in entries:
                raise _invalid("name", "命名输入不能重名。")
            path = _path(pair[1], f"inputs.{name}")
            actual = _file_digest(path, f"inputs.{name}")
            if sha256 is not None and name in sha256 and _digest(sha256[name], f"inputs.{name}.sha256") != actual:
                raise _invalid(f"inputs.{name}.sha256", "输入字节与预期 SHA-256 不符。")
            entries[name] = _Input(path, actual)
        if sha256 is not None and set(sha256) - set(entries):
            raise _invalid("sha256", "预期摘要包含未声明的输入逻辑名。")
        return cls(MappingProxyType(entries), _output(_path(output_dir, "output_dir")))

    def input_path(self, name: str) -> Path:
        """只返回声明且当前 SHA 仍匹配的输入，不扫描目录或回退其它来源。"""
        name = _name(name)
        if name not in self._inputs:
            raise _invalid("name", "没有声明此输入逻辑名。")
        return self._inputs[name].checked_path(f"inputs.{name}")
