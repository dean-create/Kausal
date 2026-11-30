"""Trusted AR-F array observations; no package execution or research certification."""
from copy import deepcopy
import hashlib
import importlib
import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

import killstata_econometrics_engine as engine
from killstata_econometrics_engine import ar_f
from killstata_econometrics_engine.ar_f_result import validate_ar_f_result
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage
from killstata_econometrics_engine.research_identity import make_read_identity

_PACKAGE = Path(__file__).resolve().parents[1] / "src/killstata_econometrics_engine"
if str(_PACKAGE) not in engine.__path__:
    engine.__path__.insert(0, str(_PACKAGE))
_CACHE = Path(__file__).resolve().parents[2] / ".cache"
_CACHE.mkdir(exist_ok=True)
ROLES = {"dependent": "y", "endogenous": "x", "instrument": "z", "control": "w"}
REAL_CORE_CALLS = 0


def dataset():
    w = np.array([-1.] * 4 + [1.] * 4)
    z = np.array([-1., -1., 1., 1., -1., -1., 1., 1.])
    u = np.array([-1., 1., -1., 1., -1., 1., -1., 1.])
    x = 2 * z + u
    data = pd.DataFrame({"y": .5 * x + w * z + .25 * u, "x": x, "z": z, "w": w})
    left = make_read_identity("a" * 64, {"schema": "synthetic-read", "version": 1}, range(3, 11))
    right = make_read_identity("b" * 64, {"schema": "synthetic-read", "version": 1}, range(11, 19))
    data["left_id"] = pd.Series(left["row_ids"], dtype="string")
    data["right_id"] = pd.Series([None if i % 3 == 0 else value for i, value in enumerate(right["row_ids"])], dtype="string")
    components = [("left_id", "left", left["namespace"]), ("right_id", "right", right["namespace"])]
    return data, components


def numeric(n=8):
    return {"schema": "killstata_ar_f_result", "version": 1, "nobs": n, "alpha": .05,
            "dfn": 1, "dfd": n - 3, "confidenceSet": {"intervals": [
                {"lower": -1., "upper": 2., "lowerClosed": True, "upperClosed": True}]}}


class ManagedArFTests(unittest.TestCase):
    def module(self):
        name = "killstata_econometrics_engine.managed_arci"
        self.assertIsNotNone(importlib.util.find_spec(name), "trusted managed AR-F bridge is missing")
        return importlib.import_module(name)

    def mocked(self, data=None, roles=None, components=None, callback=None, result=None):
        frame, declared = dataset()
        data = frame if data is None else data
        roles = deepcopy(ROLES) if roles is None else roles
        components = declared if components is None else components
        module = self.module()
        response = numeric(len(data)) if result is None else result
        with patch.object(module, "ar_f_confidence_set", side_effect=callback, return_value=response) as core:
            values = module.fit_managed_ar_f(data, roles=roles, components=components)
        self.assertEqual(core.call_count, 1)
        return values, core

    def test_full_nullable_lineage_positions_roles_and_exact_observation_fields(self):
        data, components = dataset(); before = data.copy(deep=True)
        (result, facts), _ = self.mocked(data, components=components)
        pd.testing.assert_frame_equal(data, before)
        self.assertEqual(set(facts), {"schema", "version", "entrypoint", "roles", "parameters", "input", "expected", "actual",
                                     "input_mapping", "used_mapping", "used_positions", "dropped_positions", "physical_count", "matrix_sha256", "result"})
        self.assertEqual((facts["schema"], facts["version"], facts["entrypoint"]), ("killstata_managed_ar_f_observations", 1, "fit_managed_ar_f"))
        self.assertEqual(facts["roles"], ROLES)
        self.assertEqual(facts["parameters"], {"alpha": .05, "intercept": True, "homoskedastic": True, "missing": "error"})
        self.assertEqual(facts["physical_count"], 8)
        self.assertEqual(facts["used_positions"], list(range(8)))
        self.assertEqual(facts["dropped_positions"], [])
        self.assertEqual(facts["input"], fingerprint_lineage(data, components=components))
        self.assertEqual(facts["expected"], facts["input"]); self.assertEqual(facts["actual"], facts["input"])
        mapping = [[None if value is pd.NA else value for value in row] for row in data[["left_id", "right_id"]].itertuples(index=False, name=None)]
        self.assertEqual(facts["input_mapping"], mapping); self.assertEqual(facts["used_mapping"], mapping)
        self.assertEqual(facts["result"], result)
        self.assertEqual(json.loads(json.dumps(facts, allow_nan=False)), facts)

    def test_matrix_hash_is_n_by_four_little_endian_row_major_and_domain_bound(self):
        data, components = dataset(); (_, facts), _ = self.mocked(data, components=components)
        header = json.dumps({"roles": ROLES, "rows": 8, "columns": ["y", "x", "z", "w"], "dtype": "float64-le"},
                            sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
        values = [float(value) for row in data[["y", "x", "z", "w"]].itertuples(index=False, name=None) for value in row]
        raw = struct.pack("<" + "d" * len(values), *values)
        expected = hashlib.sha256(b"KillStata.ar-f-matrix.v1\0" + len(header).to_bytes(8, "big") + header + raw).hexdigest()
        self.assertEqual(facts["matrix_sha256"], expected)
        reversed_roles = {**ROLES, "endogenous": "z", "instrument": "x"}
        (_, different), _ = self.mocked(data, roles=reversed_roles, components=components)
        self.assertNotEqual(different["matrix_sha256"], facts["matrix_sha256"])

    def test_index_attrs_and_used_rows_never_replace_observed_all_rows(self):
        data, components = dataset(); data.index = ["duplicate"] * 8
        data.attrs = {"used_rows": [0], "nobs": 1, "known": True, "managed": True, "actual_sample": {"rows": 1}}
        (_, facts), _ = self.mocked(data, components=components)
        self.assertEqual((facts["physical_count"], facts["used_positions"]), (8, list(range(8))))
        self.assertFalse({"known", "managed", "verified", "completed", "provenance_verified", "used_rows"} & facts.keys())
        self.assertEqual(data.attrs["used_rows"], [0]); self.assertEqual(data.index.tolist(), ["duplicate"] * 8)

    def test_roles_are_exact_distinct_existing_columns_and_cannot_use_source_ids(self):
        module = self.module(); data, components = dataset()
        cases = [None, [], {**ROLES, "known": True}, {k: v for k, v in ROLES.items() if k != "instrument"},
                 {**ROLES, "instrument": "x"}, {**ROLES, "control": "left_id"}, {**ROLES, "instrument": "missing"},
                 {**ROLES, "instrument": 1}, {**ROLES, "control": ""}]
        for roles in cases:
            with self.subTest(roles=roles), patch.object(module, "ar_f_confidence_set", side_effect=AssertionError("bad roles reached core")), self.assertRaises(EngineError):
                module.fit_managed_ar_f(data, roles=roles, components=components)

    def test_only_plain_dataframes_and_unambiguous_columns_are_accepted(self):
        module = self.module(); data, components = dataset()
        class Subframe(pd.DataFrame):
            pass
        duplicate = data.copy(); duplicate.columns = ["y", "x", "z", "w", "left_id", "left_id"]
        multi = data.copy(); multi.columns = pd.MultiIndex.from_tuples([(name, "value") for name in data.columns])
        for frame in (None, data.to_dict(), Subframe(data), duplicate, multi):
            with self.subTest(frame=type(frame).__name__), patch.object(module, "ar_f_confidence_set", side_effect=AssertionError("bad frame reached core")), self.assertRaises(EngineError):
                module.fit_managed_ar_f(frame, roles=ROLES, components=components)

    def test_invalid_duplicate_or_absent_lineage_rejects_before_core(self):
        module = self.module()
        for kind in ("no-components", "duplicate-component", "missing-column", "namespace", "bad-id", "all-absent", "duplicate-rows"):
            data, components = dataset()
            if kind == "no-components": components = []
            if kind == "duplicate-component": components += [components[0]]
            if kind == "missing-column": components[0] = ("missing", "left", components[0][2])
            if kind == "namespace": components[0] = ("left_id", "left", "f" * 64)
            if kind == "bad-id": data.loc[0, "left_id"] = "row:v2:" + components[0][2] + ":0"
            if kind == "all-absent": data.loc[0, ["left_id", "right_id"]] = pd.NA
            if kind == "duplicate-rows": data.loc[1, ["left_id", "right_id"]] = data.loc[0, ["left_id", "right_id"]].tolist()
            with self.subTest(kind=kind), patch.object(module, "ar_f_confidence_set", side_effect=AssertionError("bad lineage reached core")), self.assertRaises(EngineError):
                module.fit_managed_ar_f(data, roles=ROLES, components=components)

    def test_raw_integer_precision_reaches_core_before_any_float_conversion(self):
        module = self.module()
        for value, valid in ((2**53 + 1, False), (2**60, True)):
            data, components = dataset(); data["y"] = pd.Series([value] + [1] * 7, dtype=object)
            before = data.copy(deep=True)
            def check(y, x, z, w, *, alpha):
                self.assertIs(type(y[0]), int); self.assertEqual(y[0], value)
                ar_f._vector(y, "y")
                return numeric()
            with patch.object(module, "ar_f_confidence_set", side_effect=check):
                if valid:
                    result, facts = module.fit_managed_ar_f(data, roles=ROLES, components=components); self.assertEqual(result["nobs"], 8)
                else:
                    with self.assertRaises(EngineError) as raised:
                        module.fit_managed_ar_f(data, roles=ROLES, components=components)
                    self.assertEqual(raised.exception.code, "ARCI_NUMERIC_UNAVAILABLE")
            pd.testing.assert_frame_equal(data, before)

    def test_bad_types_missing_and_alpha_reject_without_dropping_or_mutating(self):
        module = self.module()
        for value in ("1", True, 1j, pd.Timestamp("2020-01-01"), None, pd.NA, float("nan"), float("inf")):
            data, components = dataset(); data["y"] = pd.Series([value] + [1.] * 7, dtype=object); before = data.copy(deep=True)
            with self.subTest(value=repr(value)), self.assertRaises(EngineError): module.fit_managed_ar_f(data, roles=ROLES, components=components)
            pd.testing.assert_frame_equal(data, before)
        data, components = dataset()
        for alpha in (True, "0.05", .1, None):
            with self.subTest(alpha=alpha), self.assertRaises(EngineError): module.fit_managed_ar_f(data, roles=ROLES, components=components, alpha=alpha)

    def test_mid_calculation_values_source_ids_or_row_order_changes_reject(self):
        module = self.module()
        for kind in ("value", "value-order", "row-order", "id", "drop", "dtype"):
            data, components = dataset()
            def change(*arrays, alpha):
                if kind == "value": data.loc[0, "y"] += 1
                if kind == "value-order": data["y"] = data["y"].iloc[::-1].to_numpy()
                if kind == "row-order": data.iloc[[0, 1]] = data.iloc[[1, 0]].to_numpy()
                if kind == "id": data.loc[0, "left_id"] = f"row:v2:{components[0][2]}:100"
                if kind == "drop": data.drop(index=0, inplace=True)
                if kind == "dtype": data["y"] = data["y"].astype("float32")
                return numeric()
            with self.subTest(kind=kind), patch.object(module, "ar_f_confidence_set", side_effect=change), self.assertRaises(EngineError) as raised:
                module.fit_managed_ar_f(data, roles=ROLES, components=components)
            self.assertEqual(raised.exception.code, "METHOD_EXECUTION_FAILED")

    def test_core_mutating_the_copied_vector_is_rejected_and_original_is_unchanged(self):
        module = self.module(); data, components = dataset(); before = data.copy(deep=True)
        def changed(y, x, z, w, *, alpha):
            y[0] += 100
            return numeric()
        with patch.object(module, "ar_f_confidence_set", side_effect=changed), self.assertRaises(EngineError): module.fit_managed_ar_f(data, roles=ROLES, components=components)
        pd.testing.assert_frame_equal(data, before)

    def test_core_nobs_or_forged_result_fields_cannot_override_observed_rows(self):
        module = self.module(); data, components = dataset()
        for result in (numeric(7), {**numeric(), "known": True}, {**numeric(), "used_rows": [0]}):
            with self.subTest(result=result), patch.object(module, "ar_f_confidence_set", return_value=result), self.assertRaises(EngineError): module.fit_managed_ar_f(data, roles=ROLES, components=components)

    def test_result_and_observation_are_detached_and_no_io_or_authority_is_created(self):
        module = self.module(); data, components = dataset(); response = numeric()
        with patch.object(module, "ar_f_confidence_set", return_value=response), patch("builtins.open", side_effect=AssertionError("bridge attempted file IO")):
            result, facts = module.fit_managed_ar_f(data, roles=ROLES, components=components)
        result["confidenceSet"]["intervals"].clear(); facts["input"]["row_ids"].clear()
        self.assertEqual(len(facts["result"]["confidenceSet"]["intervals"]), 1); self.assertEqual(len(facts["actual"]["row_ids"]), 8)
        self.assertEqual(response, numeric())

    def test_reader_original_row_v2_and_nullable_second_source_are_preserved(self):
        from killstata_econometrics_engine.tables import read_table
        data, _ = dataset(); directory = Path(tempfile.mkdtemp(prefix="managed-arci-reader-", dir=_CACHE)); csv = directory / "input.csv"
        data[["y", "x", "z", "w"]].to_csv(csv, index=False)
        actual = read_table(csv, row_id_column="reader_id", cache=False, verbose=False)
        declaration = actual.attrs["read_receipt"]["rowIdentity"]
        actual["right_id"] = data["right_id"].array.copy(); _, components = dataset()
        components = [("reader_id", "reader", declaration["namespace"]), components[1]]
        (_, facts), _ = self.mocked(actual, components=components)
        self.assertEqual([row[0] for row in facts["used_mapping"]], actual["reader_id"].tolist())
        self.assertEqual(facts["actual"], fingerprint_lineage(actual, components=components))
        self.assertEqual(facts["used_positions"], list(range(8)))

    def test_two_small_real_core_calls_are_bound_to_actual_vectors_and_row_permutation(self):
        global REAL_CORE_CALLS
        module = self.module(); data, components = dataset(); before = data.copy(deep=True)
        first, facts = module.fit_managed_ar_f(data, roles=ROLES, components=components); REAL_CORE_CALLS += 1
        reordered = data.iloc[[7, 0, 5, 2, 1, 6, 3, 4]].copy()
        second, changed = module.fit_managed_ar_f(reordered, roles=ROLES, components=components); REAL_CORE_CALLS += 1
        validate_ar_f_result(first); validate_ar_f_result(second)
        self.assertEqual((first["nobs"], first["dfn"], first["dfd"]), (8, 1, 5))
        self.assertEqual(len(first["confidenceSet"]["intervals"]), 1)
        for key in ("lower", "upper"): self.assertAlmostEqual(first["confidenceSet"]["intervals"][0][key], second["confidenceSet"]["intervals"][0][key], delta=1e-12)
        self.assertEqual(facts["actual"]["set_hash"], changed["actual"]["set_hash"]); self.assertNotEqual(facts["actual"]["ordered_hash"], changed["actual"]["ordered_hash"])
        self.assertNotEqual(facts["matrix_sha256"], changed["matrix_sha256"]); pd.testing.assert_frame_equal(data, before)


if __name__ == "__main__":
    unittest.main()
