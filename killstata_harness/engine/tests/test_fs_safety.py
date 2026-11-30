"""跨平台文件系统安全与引擎/配置脚本 Windows 兼容测试（在 macOS 上通过模拟/打桩覆盖 nt 分支）。"""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import shutil
import stat
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from killstata_econometrics_engine import fs_safety, prefix_cache, verification_cli
from killstata_econometrics_engine.errors import EngineError

ENGINE_ROOT = Path(__file__).resolve().parents[1]
HARNESS_ROOT = ENGINE_ROOT.parent
PORTABLE_REPRO_PATH = HARNESS_ROOT / "config" / "portable-repro.py"
METHOD_RUN_PATH = HARNESS_ROOT / "config" / "method-run.py"


def _load_module(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _restore_writable(root: Path) -> None:
    if not root.exists() and not root.is_symlink():
        return
    if root.is_symlink():
        return
    if root.is_dir():
        try:
            os.chmod(root, 0o755)
        except OSError:
            pass
        for child in root.iterdir():
            _restore_writable(child)
    else:
        try:
            os.chmod(root, 0o644)
        except OSError:
            pass


class FsSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = Path(tempfile.mkdtemp(prefix="ksh-py-fs-safety-")).resolve()

    def tearDown(self) -> None:
        _restore_writable(self.temp)
        shutil.rmtree(self.temp, ignore_errors=True)

    def test_safe_open_flags_tolerate_missing_posix_flags_and_include_o_binary(self) -> None:
        self.assertTrue((fs_safety.safe_open_read_flags() & os.O_RDONLY) == os.O_RDONLY)
        write_flags = fs_safety.safe_open_write_excl_flags()
        self.assertEqual(write_flags & (os.O_WRONLY | os.O_CREAT | os.O_EXCL), os.O_WRONLY | os.O_CREAT | os.O_EXCL)

        saved = {}
        for attr in ("O_NOFOLLOW", "O_NONBLOCK", "O_BINARY"):
            if hasattr(os, attr):
                saved[attr] = getattr(os, attr)
                delattr(os, attr)
        try:
            os.O_BINARY = 0x8000
            self.assertEqual(fs_safety.safe_open_read_flags(), os.O_RDONLY | 0x8000)
            self.assertEqual(fs_safety.safe_open_write_excl_flags(), os.O_WRONLY | os.O_CREAT | os.O_EXCL | 0x8000)
        finally:
            if hasattr(os, "O_BINARY"):
                delattr(os, "O_BINARY")
            for attr, val in saved.items():
                setattr(os, attr, val)

    def test_is_secure_file_stat_posix_vs_nt(self) -> None:
        ro = self.temp / "ro.json"
        rw = self.temp / "rw.json"
        ro.write_bytes(b"a")
        rw.write_bytes(b"b")
        os.chmod(ro, 0o444)
        os.chmod(rw, 0o644)
        sym = self.temp / "sym.json"
        sym.symlink_to(ro)
        hard = self.temp / "hard.json"
        os.link(rw, hard)

        st_ro = ro.lstat()
        st_rw = rw.lstat()
        st_sym = sym.lstat()
        st_hard = hard.lstat()
        st_dir = self.temp.lstat()

        # POSIX mode checks remain strict
        with patch.object(os, "name", "posix"):
            self.assertTrue(fs_safety.is_secure_file_stat(st_ro, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(st_rw, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(st_rw, 0o600))
            self.assertFalse(fs_safety.is_secure_file_stat(st_sym, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(st_hard, 0o644))
            self.assertFalse(fs_safety.is_secure_file_stat(st_dir, None))

        # Windows nt mode checks: 0o666 ok for 0o600, 0o444/0o555 ok for 0o444, writable rejected for 0o444
        fake_666 = os.stat_result((stat.S_IFREG | 0o666, 1, 1, 1, 0, 0, 1, 0, 0, 0))
        fake_555 = os.stat_result((stat.S_IFREG | 0o555, 1, 1, 1, 0, 0, 1, 0, 0, 0))
        with patch.object(os, "name", "nt"):
            self.assertTrue(fs_safety.is_secure_file_stat(fake_666, 0o600))
            self.assertTrue(fs_safety.is_secure_file_stat(st_ro, 0o444))
            self.assertTrue(fs_safety.is_secure_file_stat(fake_555, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(st_rw, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(fake_666, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(st_sym, 0o444))
            self.assertFalse(fs_safety.is_secure_file_stat(st_hard, 0o644))
            self.assertTrue(fs_safety.is_secure_file_stat(st_hard, 0o644, single_link=False))

    def test_safe_fchmod_and_finalize_file_mode_on_nt(self) -> None:
        target = self.temp / "out.json"
        target.write_bytes(b"{}")
        os.chmod(target, 0o600)
        with patch.object(os, "name", "nt"), patch.object(os, "fchmod", side_effect=AssertionError("fchmod forbidden on nt")):
            fs_safety.safe_fchmod(999, 0o444)
            fs_safety.finalize_file_mode(target, 0o444)
        self.assertEqual(target.lstat().st_mode & 0o222, 0)

    def test_make_writable_before_remove_skips_symlinks(self) -> None:
        outside_dir = self.temp / "outside"
        outside_dir.mkdir()
        sentinel = outside_dir / "input.csv"
        sentinel.write_bytes(b"x\n1\n")
        os.chmod(sentinel, 0o444)

        tree = self.temp / "tree"
        sub = tree / "sub"
        sub.mkdir(parents=True)
        ro_file = sub / "frozen.json"
        ro_file.write_bytes(b"{}")
        os.chmod(ro_file, 0o444)
        os.chmod(sub, 0o555)
        (tree / "inputs").symlink_to(outside_dir, target_is_directory=True)

        with patch.object(os, "name", "nt"):
            fs_safety.make_writable_before_remove(tree)

        self.assertNotEqual(ro_file.lstat().st_mode & 0o200, 0)
        self.assertNotEqual(sub.lstat().st_mode & 0o200, 0)
        # Outside symlink target must remain untouched 0o444
        self.assertEqual(stat.S_IMODE(sentinel.lstat().st_mode), 0o444)

    def test_write_exclusive_in_dir_posix_and_nt(self) -> None:
        parent = self.temp / "out"
        parent.mkdir()
        st = parent.lstat()
        identity = (st.st_dev, st.st_ino, st.st_mode)

        f1 = parent / "a.json"
        fs_safety.write_exclusive_in_dir(f1, b"hello", identity, mode=0o600)
        self.assertEqual(f1.read_bytes(), b"hello")
        with self.assertRaises(FileExistsError):
            fs_safety.write_exclusive_in_dir(f1, b"dup", identity, mode=0o600)

        f2 = parent / "b.json"
        with patch.object(os, "name", "nt"):
            fs_safety.write_exclusive_in_dir(f2, b"world", identity, mode=0o444)
        self.assertEqual(f2.read_bytes(), b"world")
        self.assertEqual(f2.lstat().st_mode & 0o222, 0)

        f3 = parent / "c.json"
        with self.assertRaises(OSError):
            fs_safety.write_exclusive_in_dir(f3, b"bad", (st.st_dev, st.st_ino + 1, st.st_mode), mode=0o600)

    def test_prefix_cache_backslash_guard_branches_by_os(self) -> None:
        with patch.object(prefix_cache, "is_nt", return_value=False):
            with self.assertRaises(EngineError):
                prefix_cache.open_prefix_cache("/tmp/a\\b/execution.json", "/tmp/out", "a" * 64)
        # On nt, missing file returns None (if sidecar absent) rather than failing "\\" path check before fs access
        ws = self.temp / str(uuid4())
        run_id = str(uuid4())
        manifest = ws / "inputs" / ".ks-managed" / run_id / "execution.json"
        manifest.parent.mkdir(parents=True)
        out_dir = ws / "repro" / ("managed-" + run_id) / "outputs"
        with patch.object(fs_safety, "is_nt", return_value=True), patch.object(prefix_cache, "is_nt", return_value=True):
            self.assertIsNone(prefix_cache.open_prefix_cache(manifest, out_dir, "a" * 64))

    def test_verification_cli_and_method_run_do_not_import_fs_safety(self) -> None:
        self.assertNotIn("fs_safety", Path(verification_cli.__file__).read_text(encoding="utf-8"))
        self.assertNotIn("fs_safety", METHOD_RUN_PATH.read_text(encoding="utf-8"))
        self.assertNotIn("fs_safety", PORTABLE_REPRO_PATH.read_text(encoding="utf-8"))

        # Test verification_cli.Sources.read & publish under simulated nt
        sources = verification_cli.Sources()
        ro = self.temp / "ro.json"
        rw = self.temp / "rw.json"
        ro.write_bytes(b'{"a":1}')
        rw.write_bytes(b'{"a":2}')
        os.chmod(ro, 0o444)
        os.chmod(rw, 0o644)

        with patch.object(os, "name", "nt"):
            self.assertEqual(sources.read(ro, 1024), b'{"a":1}')
            with self.assertRaises(verification_cli.Failure):
                sources.read(rw, 1024)

            pub_target = self.temp / "published.json"
            with patch.object(os, "fchmod", side_effect=AssertionError("fchmod forbidden on nt")):
                meta = verification_cli.publish(pub_target, b'{"ok":true}', verification_cli.Sources())
            self.assertEqual(meta["path"], "published.json")
            self.assertEqual(pub_target.lstat().st_mode & 0o222, 0)

        # request_paths rejects "\" on POSIX
        with patch.object(os, "name", "posix"):
            with self.assertRaises(verification_cli.Failure):
                verification_cli.request_paths("/tmp/a\\b/request.json", verification_cli.Sources())

    def test_portable_repro_cross_os_workspace_root_paths_and_env(self) -> None:
        portable = _load_module("_test_portable_repro_win_compat", PORTABLE_REPRO_PATH)
        ws_id = str(uuid4())

        # Cross-OS workspaceRoot validation works for both POSIX and Windows paths
        posix_root = portable._parse_cross_os_abs_path(f"/Users/alice/kausal/workspaces/{ws_id}")
        win_root = portable._parse_cross_os_abs_path(f"C:\\Users\\alice\\kausal\\workspaces\\{ws_id}")
        self.assertIsInstance(posix_root, PurePosixPath)
        self.assertIsInstance(win_root, PureWindowsPath)
        self.assertEqual(posix_root.name, ws_id)
        self.assertEqual(win_root.name, ws_id)

        for bad in ("relative/path", f"/Users/alice/../{ws_id}", "C:relative", f"C:\\bad\x00\\{ws_id}"):
            with self.assertRaises(portable.ReplayError):
                portable._parse_cross_os_abs_path(bad)

        # Child PATH and nt env extras
        with patch.object(os, "name", "posix"), patch.object(os, "pathsep", ":"):
            self.assertTrue(portable._child_path().endswith(":/usr/bin:/bin"))
            self.assertEqual(portable._nt_env_extras(self.temp), {})

        with (
            patch.object(os, "name", "nt"),
            patch.object(os, "pathsep", ";"),
            patch.dict(os.environ, {"SystemRoot": "C:\\Windows"}, clear=True),
        ):
            child_path = portable._child_path()
            self.assertTrue(child_path.endswith(";C:\\Windows\\System32;C:\\Windows"))
            extras = portable._nt_env_extras(self.temp / "tmp")
            self.assertEqual(extras["SystemRoot"], "C:\\Windows")
            self.assertEqual(extras["TEMP"], str(self.temp / "tmp"))
            self.assertEqual(extras["TMP"], str(self.temp / "tmp"))

        # resolve_cli_output rejects "\" on POSIX
        with patch.object(os, "name", "posix"):
            with self.assertRaises(portable.ReplayError):
                portable.resolve_cli_output("/tmp/bad\\dir")

        # bindings accepts Windows workspaceRoot even when running on POSIX (cross-OS bundle)
        from test_portable_repro import fixture as make_portable_fixture

        files, manifest, _expected = make_portable_fixture()
        prepared = json.loads(files["source/prepared.json"].decode("utf-8"))
        code_manifest = json.loads(files["source/code-manifest.json"].decode("utf-8"))
        win_ws = f"C:\\Users\\tester\\workspaces\\{manifest['workspaceId']}"
        prepared["workspaceRoot"] = win_ws
        code_manifest["workspaceRoot"] = win_ws
        files["source/prepared.json"] = (json.dumps(prepared, separators=(",", ":")) + "\n").encode("utf-8")
        files["source/code-manifest.json"] = (json.dumps(code_manifest, separators=(",", ":")) + "\n").encode("utf-8")
        files["manifest.json"] = b"{}"

        _run, _prep, parsed_orig = portable.bindings(manifest, files)
        self.assertEqual(str(parsed_orig), win_ws)
