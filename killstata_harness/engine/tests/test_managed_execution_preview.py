"""v2固定预览比较；只用合成输入，fit入口毒丸或纯结构替身，不估计。"""
import hashlib
import importlib
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from uuid import uuid4

import test_managed_execution as fixtures
from test_result_schema import v2 as result_record
from killstata_econometrics_engine.errors import EngineError


class FitReached(RuntimeError):
    pass


def encode(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode()


class ManagedExecutionPreviewTests(unittest.TestCase):
    def modules(self):
        return [importlib.import_module("killstata_econometrics_engine." + name)
                for name in ("managed_execution", "data_changes", "managed_data", "managed_fit")]

    def fixture(self):
        file, output, run = fixtures.fixture()
        preview = self.modules()[1].preview_managed_data(file.with_name("manifest.json"), run["spec"]["execution"])
        self.assertEqual(preview["status"], "ready")
        expected = {"schema": "killstata_managed_preview_observations", "version": 1,
                    **{key: run[key] for key in ("workspaceId", "threadId", "codeSHA256")},
                    "turnId": "original-approval-turn", "preparedRunId": str(uuid4()), "preview": preview}
        run["version"] = 2
        self.write_expected(file, run, encode(expected))
        return file, output, run, expected

    def write_expected(self, file, run, raw):
        file.with_name("expected-preview.json").write_bytes(raw)
        run["preview"] = {"preparedRunId": run.get("preview", {}).get("preparedRunId", json.loads(raw)["preparedRunId"]),
                          "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
        file.write_bytes(encode(run))

    def reject(self, file, output, *, before_prepare=False):
        execution, _, data, fitter = self.modules()
        with patch.object(fitter, "fit_managed_feols", side_effect=AssertionError("unapproved fit")) as fit:
            if before_prepare:
                with patch.object(data, "prepare_managed_data", side_effect=AssertionError("invalid expected prepared data")) as prepare:
                    with self.assertRaises(EngineError): execution.run_managed_execution(file, output)
                prepare.assert_not_called()
            else:
                with self.assertRaises(EngineError): execution.run_managed_execution(file, output)
        fit.assert_not_called()
        self.assertFalse(output.parent.exists())

    @staticmethod
    def fake_fit(frame, *, spec, components):
        # 只驱动输出封装分支；数学值来自合成JSON，不是拟合证据。
        count = len(frame)
        identity = {"ordered_hash": "c" * 64, "set_hash": "d" * 64}
        return object(), {"expected": identity, "actual": identity, "physical_count": count,
                          "statistical_nobs": count, "column_map": [{"internal": key, "original": key} for key in ("y", "x", "z")],
                          "term_map": [{"term": key, "column": key} for key in ("x", "z")], "extracted": {}}

    @staticmethod
    def fake_save(*args, **kwargs):
        record = result_record(); record["nobs"] = 24; record["df"]["resid"] = 22.
        record["sample"].update(nobs=24, used_rows=24, mask=[True] * 24)
        return record

    def test_internal_prepare_returns_same_frame_and_public_preview_is_unchanged(self):
        file, _, run = fixtures.fixture(); _, changes, data, _ = self.modules()
        api = getattr(changes, "prepare_managed_data_with_preview", None)
        self.assertTrue(callable(api), "missing same-prepare preview API")
        actual = []; original = data.prepare_managed_data
        def prepare(*args, **kwargs):
            value = original(*args, **kwargs); actual.append(value); return value
        with patch.object(data, "prepare_managed_data", side_effect=prepare):
            prepared, document = api(file.with_name("manifest.json"), run["spec"]["execution"])
        self.assertEqual(len(actual), 1); self.assertIs(prepared, actual[0])
        self.assertEqual(document, changes.preview_managed_data(file.with_name("manifest.json"), run["spec"]["execution"]))
        prepared, failed = api(file.with_name("manifest.json"), {})
        self.assertIsNone(prepared); self.assertEqual(failed["status"], "failed"); self.assertIsNone(failed["final"])

    def test_approved_preview_reaches_fit_with_exact_single_prepared_frame(self):
        file, output, run, _ = self.fixture(); execution, _, data, fitter = self.modules()
        actual = []; original = data.prepare_managed_data
        def prepare(*args, **kwargs):
            value = original(*args, **kwargs); actual.append(value); return value
        def stop(frame, *, spec, components):
            self.assertEqual(len(actual), 1); self.assertIs(frame, actual[0]["data"])
            self.assertIs(components, actual[0]["components"]); self.assertEqual(spec, run["spec"])
            raise FitReached("same prepared frame reached fit")
        with patch.object(data, "prepare_managed_data", side_effect=prepare), patch.object(fitter, "fit_managed_feols", side_effect=stop) as fit:
            with self.assertRaisesRegex(FitReached, "same prepared frame"): execution.run_managed_execution(file, output)
        fit.assert_called_once(); self.assertFalse(output.parent.exists())

    def test_bad_expected_bytes_envelope_and_manifest_refuse_before_prepare(self):
        mutations = [lambda r, e: r["preview"].update(sha256="0" * 64), lambda r, e: r["preview"].update(bytes=True),
                     lambda r, e: r["preview"].update(preparedRunId=str(uuid4())), lambda r, e: r["preview"].update(approved=True),
                     lambda r, e: e.update(workspaceId=str(uuid4())), lambda r, e: e.update(threadId=str(uuid4())),
                     lambda r, e: e.update(preparedRunId=str(uuid4())), lambda r, e: e.update(codeSHA256="0" * 64),
                     lambda r, e: e.update(turnId=""), lambda r, e: e.update(version=True), lambda r, e: e.update(approved=True),
                     lambda r, e: e["preview"].update(status="failed", final=None),
                     lambda r, e: e["preview"]["plan"].update(data="a")]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                file, output, run, expected = self.fixture(); mutate(run, expected)
                raw = encode(expected); file.with_name("expected-preview.json").write_bytes(raw)
                if index >= 4: run["preview"].update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw))
                file.write_bytes(encode(run)); self.reject(file, output, before_prepare=True)

    def test_raw_tamper_bad_json_duplicates_nonfinite_and_symlink_refuse(self):
        for raw in (b"{", b'{"a":1,"a":2}', b'{"value":NaN}', b'{"value":1e309}', b'\xff'):
            with self.subTest(raw=raw):
                file, output, run, _ = self.fixture(); path = file.with_name("expected-preview.json"); path.write_bytes(raw)
                run["preview"].update(sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw)); file.write_bytes(encode(run))
                self.reject(file, output, before_prepare=True)
        file, output, _, _ = self.fixture(); path = file.with_name("expected-preview.json"); path.write_bytes(path.read_bytes() + b" ")
        self.reject(file, output, before_prepare=True)
        file, output, _, _ = self.fixture(); path = file.with_name("expected-preview.json")
        path.rename(path.with_name("kept-preview.json")); path.symlink_to(path.with_name("kept-preview.json"))
        self.reject(file, output, before_prepare=True)

    def test_expected_changed_on_open_and_oversize_refuse_before_prepare(self):
        file, output, _, _ = self.fixture(); execution, _, _, _ = self.modules()
        original = execution.os.open; expected_file = file.with_name("expected-preview.json")
        def changed(path, *args, **kwargs):
            if Path(path) == expected_file: expected_file.write_bytes(expected_file.read_bytes() + b" ")
            return original(path, *args, **kwargs)
        with patch.object(execution.os, "open", side_effect=changed): self.reject(file, output, before_prepare=True)
        file, output, run, _ = self.fixture(); expected_file = file.with_name("expected-preview.json")
        with expected_file.open("r+b") as handle: handle.truncate(execution.DEFAULT_MAX_BYTES + 1)
        self.reject(file, output, before_prepare=True)
        run["preview"]["bytes"] = execution.DEFAULT_MAX_BYTES + 1; file.write_bytes(encode(run))
        self.reject(file, output, before_prepare=True)

    def test_same_rows_and_identities_changed_values_parameters_or_full_stats_refuse_fit(self):
        for kind in ("values", "params", "statistics", "failed"):
            with self.subTest(kind=kind):
                file, output, run, expected = self.fixture(); _, _, data, _ = self.modules(); reader = data.tables.read_table
                def changed(source, **kwargs):
                    frame = reader(source, **kwargs)
                    if Path(source).name == "panel.csv": frame.loc[0, "x"] = 42
                    return frame
                if kind == "values":
                    with patch.object(data.tables, "read_table", side_effect=changed): self.reject(file, output)
                elif kind == "params":
                    run["spec"]["execution"]["steps"][0]["how"] = "outer"; file.write_bytes(encode(run)); self.reject(file, output, before_prepare=True)
                elif kind == "statistics":
                    expected["preview"]["final"]["statistics"]["rows"] += 1
                    self.write_expected(file, run, encode(expected)); self.reject(file, output)
                else:
                    with patch.object(data, "_step", side_effect=EngineError("INVALID_ARGUMENT", "failed prepare")):
                        self.reject(file, output)

    def test_expected_changed_during_prepare_refuses_fit_and_during_fit_refuses_publish(self):
        file, output, _, _ = self.fixture(); execution, _, data, fitter = self.modules(); original = data.prepare_managed_data
        def prepare(*args, **kwargs):
            value = original(*args, **kwargs); path = file.with_name("expected-preview.json"); path.write_bytes(path.read_bytes() + b" "); return value
        with patch.object(data, "prepare_managed_data", side_effect=prepare): self.reject(file, output)
        file, output, _, _ = self.fixture()
        def fit(*args, **kwargs):
            value = self.fake_fit(*args, **kwargs); path = file.with_name("expected-preview.json"); path.write_bytes(path.read_bytes() + b" "); return value
        with patch.object(fitter, "fit_managed_feols", side_effect=fit) as fitted:
            with self.assertRaises(EngineError): execution.run_managed_execution(file, output)
        fitted.assert_called_once(); self.assertFalse(output.parent.exists())
        file, output, _, _ = self.fixture()
        def save(*args, **kwargs):
            record = self.fake_save(*args, **kwargs); path = file.with_name("expected-preview.json")
            path.write_bytes(path.read_bytes() + b" "); return record
        with patch.object(fitter, "fit_managed_feols", side_effect=self.fake_fit), \
             patch("killstata_econometrics_engine.save_result.save_result", side_effect=save):
            with self.assertRaises(EngineError): execution.run_managed_execution(file, output)
        self.assertFalse((output / "run.observed.json").exists())
        self.assertFalse((output / "data.preview.observed.json").exists())

    def test_valid_expected_over_old_2mib_limit_is_accepted(self):
        file, output, run, expected = self.fixture(); raw = encode(expected) + b" " * (2 * 1024 * 1024)
        self.write_expected(file, run, raw); execution, _, _, fitter = self.modules()
        with patch.object(fitter, "fit_managed_feols", side_effect=FitReached("large expected accepted")) as fit:
            with self.assertRaisesRegex(FitReached, "large expected accepted"): execution.run_managed_execution(file, output)
        fit.assert_called_once()

    def test_v2_emits_actual_preview_locator_and_v1_keeps_old_exact_fields(self):
        for version in (1, 2):
            with self.subTest(version=version):
                if version == 2: file, output, _, expected = self.fixture()
                else: file, output, _ = fixtures.fixture()
                execution, _, _, fitter = self.modules()
                with patch.object(fitter, "fit_managed_feols", side_effect=self.fake_fit), \
                     patch("killstata_econometrics_engine.save_result.save_result", side_effect=self.fake_save):
                    observed = execution.run_managed_execution(file, output)
                fields = {"schema", "version", "workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256", "reads", "steps", "fit", "result"}
                self.assertEqual(observed["version"], version); self.assertEqual(set(observed), fields | ({"preview"} if version == 2 else set()))
                self.assertEqual(set(observed["steps"][0]), {"index", "parameters", "before", "after", "changed"})
                self.assertEqual(json.loads((output / "run.observed.json").read_bytes()), observed)
                path = output / "data.preview.observed.json"
                if version == 2:
                    raw = path.read_bytes(); self.assertEqual(json.loads(raw), expected["preview"])
                    self.assertEqual(observed["preview"], {"path": path.name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
                else: self.assertFalse(path.exists())


if __name__ == "__main__": unittest.main()
