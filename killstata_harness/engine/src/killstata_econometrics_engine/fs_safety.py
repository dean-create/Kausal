"""跨平台文件系统安全原语（仅依赖标准库）；POSIX 保留严格权限校验，Windows 兼容权限位与打开标志。"""
from __future__ import annotations

import os
from pathlib import Path
import stat


def is_nt() -> bool:
    return os.name == "nt"


def safe_open_read_flags() -> int:
    return (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0)
    )


def safe_open_write_excl_flags() -> int:
    return (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_BINARY", 0)
    )


def is_secure_file_stat(
    st: os.stat_result,
    expected_mode: int | None = None,
    *,
    single_link: bool = True,
) -> bool:
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        return False
    if single_link and st.st_nlink != 1:
        return False
    if is_nt():
        if expected_mode is not None and (expected_mode & 0o222) == 0:
            return (st.st_mode & 0o222) == 0
        return True
    if expected_mode is not None:
        return stat.S_IMODE(st.st_mode) == expected_mode
    return True


def is_secure_dir_stat(st: os.stat_result) -> bool:
    return stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode)


def safe_fchmod(fd: int, mode: int) -> None:
    if not is_nt() and hasattr(os, "fchmod"):
        os.fchmod(fd, mode)


def finalize_file_mode(file: Path | str, mode: int) -> None:
    if is_nt() and (mode & 0o222) == 0:
        os.chmod(file, mode)


def make_writable_before_remove(target: Path | str) -> None:
    if not is_nt():
        return
    target_path = os.fspath(target)
    try:
        st = os.lstat(target_path)
    except OSError:
        return
    # 严禁跟随符号链接或目录联接，避免破坏外部只读输入权限。
    if stat.S_ISLNK(st.st_mode):
        return
    if stat.S_ISDIR(st.st_mode):
        if (st.st_mode & 0o200) == 0:
            try:
                os.chmod(target_path, 0o755)
            except OSError:
                pass
        try:
            entries = os.listdir(target_path)
        except OSError:
            return
        for name in entries:
            make_writable_before_remove(os.path.join(target_path, name))
    elif stat.S_ISREG(st.st_mode) and (st.st_mode & 0o200) == 0:
        try:
            os.chmod(target_path, 0o644)
        except OSError:
            pass


def write_exclusive_in_dir(
    file: Path,
    raw: bytes,
    expected_parent_identity: tuple[int, int, int],
    mode: int = 0o600,
    verify_parent=None,
) -> None:
    parent = file.parent
    if not is_nt() and hasattr(os, "O_DIRECTORY"):
        dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
        dir_fd = os.open(parent, dir_flags)
        try:
            value = os.fstat(dir_fd)
            if (value.st_dev, value.st_ino, value.st_mode) != expected_parent_identity:
                raise OSError("parent directory identity changed")
            fd = os.open(file.name, safe_open_write_excl_flags(), mode, dir_fd=dir_fd)
            handle = None
            try:
                handle = os.fdopen(fd, "wb")
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
                safe_fchmod(handle.fileno(), mode)
            finally:
                if handle is not None:
                    handle.close()
                else:
                    os.close(fd)
            if verify_parent is not None:
                verify_parent()
        finally:
            os.close(dir_fd)
        return

    parent_stat = parent.lstat()
    if not is_secure_dir_stat(parent_stat) or (
        parent_stat.st_dev,
        parent_stat.st_ino,
        parent_stat.st_mode,
    ) != expected_parent_identity:
        raise OSError("parent directory identity changed")
    open_mode = 0o600 if is_nt() else mode
    fd = os.open(file, safe_open_write_excl_flags(), open_mode)
    handle = None
    try:
        handle = os.fdopen(fd, "wb")
        handle.write(raw)
        handle.flush()
        os.fsync(handle.fileno())
        safe_fchmod(handle.fileno(), mode)
    finally:
        if handle is not None:
            handle.close()
        else:
            os.close(fd)
    finalize_file_mode(file, mode)
    if verify_parent is not None:
        verify_parent()
