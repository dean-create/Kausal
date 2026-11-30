"""原件变化不能把解析、确认、回执与缓存串成不同版本。"""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import pandas as pd

from killstata_econometrics_engine import tables, source_snapshot
from killstata_econometrics_engine.errors import EngineError


class TableSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); (self.root / "inputs").mkdir(); (self.root / "outputs").mkdir()
        self.previous = Path.cwd(); os.chdir(self.root / "outputs"); self.addCleanup(os.chdir, self.previous)
        self.source = self.root / "inputs" / "original.csv"
        self.a, self.b = b"x\n1\n", b"x\n99\n"
        self.source.write_bytes(self.a); self.digest = hashlib.sha256(self.a).hexdigest()

    def read(self, **options):
        return tables.read_table(self.source.name, verbose=False, **options)

    def test_original_changed_after_parse_keeps_captured_hash_and_cleans_copy(self):
        load = tables._load; paths = []
        def changed(path, **kwargs):
            paths.append(Path(path)); result = load(path, **kwargs)
            self.source.write_bytes(self.b)
            return result
        with patch.object(tables, "_load", side_effect=changed):
            frame = self.read(cache=False)
        self.assertEqual(frame.x.tolist(), [1])
        self.assertEqual(frame.attrs["read_receipt"]["sha256"], self.digest)
        self.assertEqual(frame.attrs["read_receipt"]["source"], self.source.name)
        self.assertNotEqual(paths[0], self.source); self.assertFalse(paths[0].exists())
        self.assertNotIn("killstata-execution-snapshot", json.dumps(frame.attrs))
        self.assertEqual(self.source.read_bytes(), self.b)

    def test_original_changed_before_parse_cannot_poison_key_of_restored_a(self):
        load = tables._load
        def changed(path, **kwargs):
            self.source.write_bytes(self.b)
            return load(path, **kwargs)
        with patch.object(tables, "_load", side_effect=changed):
            first = self.read()
        self.assertEqual(first.x.tolist(), [1])
        self.assertEqual(first.attrs["read_receipt"]["sha256"], self.digest)
        self.source.write_bytes(self.a)
        second = self.read()
        self.assertEqual(second.x.tolist(), [1]); self.assertTrue(second.attrs["read_receipt"]["fromCache"])
        self.assertEqual(second.attrs["read_receipt"]["sha256"], self.digest)

    def test_hash_once_for_snapshot_confirmation_cache_and_receipt(self):
        metadata = self.source.parent / ".ks-meta"; metadata.mkdir()
        (metadata / (self.source.name + ".read.json")).write_text(json.dumps({"sha256": self.digest}))
        paths = []; hash_file = tables._sha256
        def recorded(path):
            paths.append(Path(path)); return hash_file(path)
        with patch.object(tables, "_sha256", side_effect=recorded):
            frame = self.read(cache=False)
        self.assertEqual(len(paths), 1); self.assertNotEqual(paths[0], self.source)
        self.assertEqual(frame.attrs["read_receipt"]["sha256"], self.digest)
        self.assertTrue(frame.attrs["read_receipt"]["confirmedByUser"])

    def test_confirmation_uses_captured_bytes_and_next_version_needs_reconfirm(self):
        metadata = self.source.parent / ".ks-meta"; metadata.mkdir()
        (metadata / (self.source.name + ".read.json")).write_text(json.dumps({"sha256": self.digest}))
        sniff = tables.sniff_format; changed_once = False
        def changed(path):
            nonlocal changed_once
            result = sniff(path)
            if not changed_once:
                changed_once = True; self.source.write_bytes(self.b)
            return result
        with patch.object(tables, "sniff_format", side_effect=changed):
            frame = self.read(cache=False)
        self.assertEqual(frame.x.tolist(), [1]); self.assertEqual(frame.attrs["read_receipt"]["sha256"], self.digest)
        with patch.object(tables, "_load") as load:
            with self.assertRaises(EngineError) as failure:
                self.read(cache=False)
        self.assertEqual(failure.exception.code, "DATA_FINGERPRINT_MISMATCH"); load.assert_not_called()

    def test_old_schema_two_cache_is_preserved_but_never_borrowed(self):
        frame = self.read(cache=False)
        descriptor = {"cacheSchema": 2, "sha": self.digest,
            "spec": {"sheet": None, "headerRows": None, "nameRow": None, "namesMode": None, "footerRows": None, "textColumns": None},
            "textColumnIndexes": [], "na": sorted(tables.NA_MARKERS), "v": frame.attrs["read_receipt"]["versions"]}
        key = hashlib.sha256(json.dumps(descriptor, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()[:24]
        cache = Path.cwd() / ".ks-cache"; cache.mkdir()
        parquet, receipt = cache / (key + ".parquet"), cache / (key + ".json")
        pd.DataFrame({"x": [99]}).to_parquet(parquet, index=False)
        receipt.write_text(json.dumps(frame.attrs["read_receipt"]))
        originals = {file: file.read_bytes() for file in (parquet, receipt)}
        actual = self.read(); self.assertEqual(actual.x.tolist(), [1])
        self.assertFalse(actual.attrs["read_receipt"]["fromCache"])
        self.assertTrue(self.read().attrs["read_receipt"]["fromCache"])
        for file, original in originals.items(): self.assertEqual(file.read_bytes(), original)
        self.assertEqual(self.source.read_bytes(), self.a)

    def test_copy_mutation_rejects_before_parser_and_cache(self):
        copy = source_snapshot.shutil.copyfileobj
        def changed(source, target):
            copy(source, target); self.source.write_bytes(self.b)
        with patch.object(source_snapshot.shutil, "copyfileobj", side_effect=changed):
            with patch.object(tables, "_load") as load:
                with self.assertRaises(EngineError) as failure: self.read()
        self.assertEqual(failure.exception.code, "DATA_SNAPSHOT_UNSTABLE"); load.assert_not_called()
        self.assertFalse((Path.cwd() / ".ks-cache").exists())

    def test_parser_io_error_is_not_snapshot_error_and_temporary_path_is_removed(self):
        failure = OSError("synthetic downstream parse IO"); paths = []
        def failed(path, **kwargs):
            paths.append(Path(path)); raise failure
        with patch.object(tables, "_load", side_effect=failed):
            with self.assertRaises(OSError) as caught: self.read(cache=False)
        self.assertIs(caught.exception, failure)
        self.assertNotEqual(paths[0], self.source); self.assertFalse(paths[0].exists())
        self.assertEqual(self.source.read_bytes(), self.a)

    def test_shared_content_cache_projects_current_source_and_confirmation(self):
        metadata = self.source.parent / ".ks-meta"; metadata.mkdir()
        for i, (first_confirmed, second_confirmed) in enumerate(((True, False), (False, True))):
            with self.subTest(first_confirmed=first_confirmed):
                first = self.source.parent / f"first-{i}.csv"; second = self.source.parent / f"second-{i}.csv"
                raw = f"x\n{i + 10}\n".encode(); digest = hashlib.sha256(raw).hexdigest()
                first.write_bytes(raw); second.write_bytes(raw)
                for path, confirmed in ((first, first_confirmed), (second, second_confirmed)):
                    if confirmed:
                        (metadata / (path.name + ".read.json")).write_text(json.dumps({"sha256": digest}))
                tables.read_table(first.name, verbose=False)
                frame = tables.read_table(second.name, verbose=False)
                receipt = frame.attrs["read_receipt"]
                self.assertTrue(receipt["fromCache"])
                self.assertEqual(receipt["source"], second.name)
                self.assertEqual(receipt["confirmedByUser"], second_confirmed)
                self.assertEqual(first.read_bytes(), raw); self.assertEqual(second.read_bytes(), raw)


if __name__ == "__main__": unittest.main()
