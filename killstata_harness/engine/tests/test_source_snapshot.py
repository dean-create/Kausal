"""稳定复制共享实现与旧protocol边界；不认证来源，不运行Provider。"""
import importlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine import protocol
from killstata_econometrics_engine.errors import EngineError


class SourceSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.source = self.root / "original.csv"; self.source.write_bytes(b"x\n1\n")

    def module(self):
        self.assertIsNotNone(importlib.util.find_spec("killstata_econometrics_engine.source_snapshot"),
                             "missing shared source_snapshot module")
        return importlib.import_module("killstata_econometrics_engine.source_snapshot")

    def test_copied_version_prefix_string_and_normal_cleanup(self):
        module = self.module()
        with module.stable_source_copy(str(self.source)) as snapshot:
            self.assertIs(type(snapshot), str)
            captured = Path(snapshot)
            self.assertEqual(captured.name, "input.csv")
            self.assertTrue(captured.parent.name.startswith("killstata-execution-snapshot-"))
            self.source.write_bytes(b"x\n99\n")
            self.assertEqual(captured.read_bytes(), b"x\n1\n")
        self.assertFalse(captured.exists()); self.assertFalse(captured.parent.exists())

    def test_body_oserror_propagates_unchanged_and_still_cleans_up(self):
        module = self.module(); failure = OSError("synthetic downstream parser IO")
        with self.assertRaises(OSError) as caught:
            with module.stable_source_copy(str(self.source)) as snapshot:
                captured = Path(snapshot)
                raise failure
        self.assertIs(caught.exception, failure)
        self.assertFalse(captured.parent.exists())

    def test_missing_source_keeps_original_code_field_message_before_temp(self):
        module = self.module()
        with patch.object(module.tempfile, "TemporaryDirectory", side_effect=AssertionError("missing source reached temp")):
            with self.assertRaises(EngineError) as caught:
                with module.stable_source_copy(str(self.root / "absent.csv")):
                    self.fail("missing source yielded")
        self.assertEqual(caught.exception.code, "DATA_FILE_NOT_FOUND")
        self.assertEqual(caught.exception.field, "data_path")
        self.assertEqual(caught.exception.message_zh, "当前数据阶段文件不存在，未创建执行快照。")

    def test_temporary_creation_failure_keeps_original_error(self):
        module = self.module()
        with patch.object(module.tempfile, "TemporaryDirectory", side_effect=OSError("synthetic temp failure")):
            with self.assertRaises(EngineError) as caught:
                with module.stable_source_copy(str(self.source)):
                    self.fail("failed temp yielded")
        self.assertEqual(caught.exception.code, "DATA_SNAPSHOT_FAILED")
        self.assertEqual(caught.exception.field, "data_path")
        self.assertEqual(caught.exception.details, {"io_error": "synthetic temp failure"})
        self.assertIn("估计器没有运行", caught.exception.message_zh)

    def test_copy_io_failure_cleans_up_without_yield(self):
        module = self.module(); directories = []
        real_temp = module.tempfile.TemporaryDirectory
        def recorded(*args, **kw):
            temp = real_temp(*args, **kw); directories.append(Path(temp.name)); return temp
        with patch.object(module.tempfile, "TemporaryDirectory", side_effect=recorded):
            with patch.object(module.shutil, "copyfileobj", side_effect=OSError("synthetic copy failure")):
                with self.assertRaises(EngineError) as caught:
                    with module.stable_source_copy(str(self.source)):
                        self.fail("failed copy yielded")
        self.assertEqual(caught.exception.code, "DATA_SNAPSHOT_FAILED")
        self.assertEqual(caught.exception.details, {"io_error": "synthetic copy failure"})
        self.assertTrue(directories); self.assertTrue(all(not p.exists() for p in directories))
        self.assertEqual(self.source.read_bytes(), b"x\n1\n")

    def test_real_inplace_change_during_copy_is_rejected_and_cleaned(self):
        module = self.module(); real_copy = module.shutil.copyfileobj; captured = []
        def changed(source, target):
            captured.append(Path(target.name)); real_copy(source, target)
            self.source.write_bytes(b"x\n123456\n")
        with patch.object(module.shutil, "copyfileobj", side_effect=changed):
            with self.assertRaises(EngineError) as caught:
                with module.stable_source_copy(str(self.source)):
                    self.fail("unstable copy yielded")
        self.assertEqual(caught.exception.code, "DATA_SNAPSHOT_UNSTABLE")
        self.assertEqual(caught.exception.field, "data_path")
        self.assertTrue(captured); self.assertFalse(captured[0].parent.exists())

    def test_protocol_wrapper_delegates_and_shared_import_stays_light(self):
        module = self.module()
        with patch.object(protocol, "stable_source_copy", wraps=module.stable_source_copy) as called:
            with protocol._execution_snapshot(str(self.source)) as snapshot:
                self.assertIs(type(snapshot), str); self.assertEqual(Path(snapshot).read_bytes(), b"x\n1\n")
        called.assert_called_once_with(str(self.source))
        self.assertFalse(Path(snapshot).exists())
        script = "import sys,json;import killstata_econometrics_engine.source_snapshot as s;print(json.dumps([n for n in ('numpy','pandas','scipy','statsmodels','pyfixest','linearmodels') if n in sys.modules]))"
        result = subprocess.run([sys.executable, "-B", "-c", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), [])


if __name__ == "__main__":
    unittest.main()
