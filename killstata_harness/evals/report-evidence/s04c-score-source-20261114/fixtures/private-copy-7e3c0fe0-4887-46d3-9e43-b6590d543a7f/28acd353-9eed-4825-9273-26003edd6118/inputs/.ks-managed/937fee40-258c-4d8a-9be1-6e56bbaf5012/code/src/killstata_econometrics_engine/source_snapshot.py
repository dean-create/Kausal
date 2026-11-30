"""共享的稳定源文件副本；不认证来源，不改变权限或下游错误。"""
from __future__ import annotations

import os
import shutil
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .errors import EngineError


@contextmanager
def stable_source_copy(data_path: str) -> Iterator[str]:
    """Copy one stable source-file version for preflight and the estimator to share."""
    source = Path(data_path)
    try:
        if not source.is_file():
            raise EngineError("DATA_FILE_NOT_FOUND", "当前数据阶段文件不存在，未创建执行快照。", field="data_path")
        temporary_directory = tempfile.TemporaryDirectory(prefix="killstata-execution-snapshot-")
    except EngineError:
        raise
    except OSError as error:
        raise EngineError(
            "DATA_SNAPSHOT_FAILED",
            "无法创建本次执行用的数据快照；估计器没有运行。请检查数据文件读取权限和可用磁盘空间。",
            field="data_path",
            details={"io_error": str(error)},
        ) from error

    with temporary_directory as directory:
        snapshot = Path(directory) / f"input{source.suffix}"
        try:
            with source.open("rb") as source_file, snapshot.open("xb") as snapshot_file:
                before = os.fstat(source_file.fileno())
                shutil.copyfileobj(source_file, snapshot_file)
                snapshot_file.flush()
                after = os.fstat(source_file.fileno())
        except OSError as error:
            raise EngineError(
                "DATA_SNAPSHOT_FAILED",
                "无法创建本次执行用的数据快照；估计器没有运行。请检查数据文件读取权限和可用磁盘空间。",
                field="data_path",
                details={"io_error": str(error)},
            ) from error
        before_state = (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
        after_state = (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
        if before_state != after_state:
            raise EngineError(
                "DATA_SNAPSHOT_UNSTABLE",
                "当前数据文件在创建执行快照时发生变化；估计器没有运行。请等待数据写入完成，再刷新诊断并重新准备规格。",
                field="data_path",
            )
        yield str(snapshot)

