"""纯身份字节协议与声明哈希；不授来源、权限或研究正确性。"""
from copy import deepcopy
import datetime
import hashlib
import json
import os
import subprocess
import sys
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from killstata_econometrics_engine import research, research_identity as identity
import killstata_econometrics_engine as package
from killstata_econometrics_engine.errors import EngineError


SPEC = {"format": "csv", "sep": ",", "na": ["NA"], "header_rows": 1}
COMPONENTS = [("left", "A", "a" * 64), ("right", "B", "b" * 64)]


class OneShot:
    def __init__(self, values): self.values = values; self.iterations = 0
    def __iter__(self):
        self.iterations += 1
        if self.iterations != 1: raise AssertionError("source_positions iterated twice")
        return iter(self.values)


class ResearchFingerprintTests(unittest.TestCase):
    def api(self, name):
        function = getattr(identity, name, None)
        self.assertTrue(callable(function), "missing pure API: " + name)
        return function

    def make(self, content="a" * 64, spec=None, positions=(1, 5, 2)):
        return self.api("make_read_identity")(content, SPEC if spec is None else spec, positions)

    def frame(self):
        return pd.DataFrame({"left": ["r1", "r2"], "right": pd.Series([2**53, 2**53 + 1], dtype=object),
                             "outcome": [100, 200]})

    def fingerprint(self, frame=None, components=COMPONENTS):
        return self.api("hash_row_identities")(self.frame() if frame is None else frame, components=components)

    def rejected(self, function, *args, **kw):
        frames = [(v, v.copy(deep=True)) for v in (*args, *kw.values()) if isinstance(v, pd.DataFrame)]
        with self.assertRaises(EngineError) as caught:
            function(*args, **kw)
        self.assertIn(caught.exception.code, ("INVALID_ARGUMENT", "DATA_COLUMN_MISSING"))
        self.assertTrue(caught.exception.field)
        for actual, before in frames:
            pd.testing.assert_frame_equal(actual, before)
        return caught.exception

    def test_public_exports_lazy_imports_and_no_io(self):
        for name in ("make_read_identity", "hash_row_identities"):
            function = self.api(name)
            for module in (identity, research, package):
                self.assertIn(name, module.__all__); self.assertIs(getattr(module, name), function)
        script = """import json,sys
import killstata_econometrics_engine as p
from killstata_econometrics_engine import research, research_identity
for name in ('make_read_identity','hash_row_identities'):
 assert getattr(p,name) is getattr(research,name) is getattr(research_identity,name)
p.make_read_identity('a'*64, {'format':'csv'}, [1])
print(json.dumps({'loaded':[n for n in ('numpy','pandas','scipy','pyfixest','statsmodels','linearmodels') if n in sys.modules]}))
"""
        run = subprocess.run([sys.executable, "-B", "-c", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(run.stdout)["loaded"], [])
        frame = self.frame()
        with patch("builtins.open", side_effect=AssertionError("pure API file IO")):
            self.make(); self.fingerprint(frame)

    def test_read_golden_real_nul_domains_and_one_shot_positions(self):
        positions = OneShot([1, 5, 2]); spec = deepcopy(SPEC)
        result = self.make(spec=spec, positions=positions)
        self.assertEqual(positions.iterations, 1); self.assertEqual(spec, SPEC)
        self.assertEqual(result["read_sha256"], "5589ca3f814a9b4c42a9eb57e2a6a78221aea26dec404a2929d93ad04c6ba78b")
        self.assertEqual(result["namespace"], "a79d572a84d579b7720bf8624ab6fa9b4606a55721cf9050af0ba4213dfbbc86")
        self.assertEqual(result["row_ids"], ["row:v2:" + result["namespace"] + ":" + str(p) for p in [1, 5, 2]])
        self.assertEqual(set(result), {"namespace", "read_sha256", "row_ids"})
        canonical = json.dumps(SPEC, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
        wrong = hashlib.sha256(b"KillStata.read-spec.v1" + bytes([92, 48]) + len(canonical).to_bytes(8, "big") + canonical).hexdigest()
        self.assertNotEqual(result["read_sha256"], wrong)

    def test_canonical_spec_changes_source_reading_and_coordinates_not_dict_order(self):
        first = self.make()
        self.assertEqual(first, self.make(spec=dict(reversed(list(SPEC.items())))))
        self.assertNotEqual(first["namespace"], self.make(content="b" * 64)["namespace"])
        self.assertNotEqual(first["namespace"], self.make(spec={**SPEC, "header_rows": 2})["namespace"])
        self.assertNotEqual(first["namespace"], self.make(spec={"format": "csv"})["namespace"])
        a = self.make(spec={"label": "é"}); b = self.make(spec={"label": "e\u0301"})
        self.assertNotEqual(a["namespace"], b["namespace"])
        self.assertEqual(self.make(positions=[])["row_ids"], [])
        boundary = self.make(positions=(np.int64(1), 2**63 - 1))
        self.assertTrue(boundary["row_ids"][-1].endswith(":9223372036854775807"))

    def test_spec_true_json_utf8_limit_aliases_and_invalid_shapes(self):
        shared = ["x", 1, None, True]
        self.assertEqual(self.make(spec={"a": shared, "b": shared}), self.make(spec={"a": list(shared), "b": list(shared)}))
        payload = "你" * 21842 + "aa"
        self.assertEqual(len(json.dumps({"x": payload}, ensure_ascii=False, separators=(",", ":")).encode()), 65536)
        self.make(spec={"x": payload})
        cyclic = []; cyclic.append(cyclic)
        invalid = [None, {}, [], True, {"x": payload + "x"}, {"x": float("nan")}, {"x": float("inf")},
                   {"x": np.int64(1)}, {"x": np.float64(1)}, {"x": (1, 2)}, {"x": {1}}, {"x": b"bytes"},
                   {1: "not string key"}, {"x": "\ud800"}, {"x": cyclic}]
        for i, spec in enumerate(invalid):
            with self.subTest(case=i):
                self.rejected(self.api("make_read_identity"), "a" * 64, spec, [1])

    def test_bad_content_and_positions_are_rejected_without_coercion(self):
        for value in (None, True, 1, b"a" * 64, "a" * 63, "A" * 64, "g" * 64, " " + "a" * 64):
            with self.subTest(content=type(value).__name__):
                self.rejected(self.api("make_read_identity"), value, SPEC, [1])
        bad = [None, 1, True, "12", b"12", {}, set(), frozenset({1}), {"position": 1},
               [0], [-1], [True], [np.bool_(True)], [1.0], ["1"], [2**63], [np.uint64(2**63)], [1, 1]]
        for i, values in enumerate(bad):
            with self.subTest(positions=i):
                self.rejected(self.api("make_read_identity"), "a" * 64, SPEC, values)

    def test_fingerprint_golden_header_domains_integer_precision_and_reorder(self):
        first = self.fingerprint()
        self.assertEqual(first, {"version": 1, "physical_count": 2,
            "ordered_hash": "7e9a96c0d37e6de1726ec0fee47b5b60b37d35749a76cabedf330720fc577279",
            "set_hash": "b2b2b326f04c3cbaaca5c5c3817615873bb0c37f5adc9b041abe2447ab89f7ac"})
        reverse = self.fingerprint(self.frame().iloc[::-1])
        self.assertNotEqual(first["ordered_hash"], reverse["ordered_hash"])
        self.assertEqual(first["set_hash"], reverse["set_hash"])
        changed = self.frame(); changed.loc[0, "right"] = 2**53 + 1; changed.loc[1, "right"] = 2**53 + 2
        self.assertNotEqual(first["set_hash"], self.fingerprint(changed)["set_hash"])

    def test_sources_components_boundaries_and_typed_values_do_not_collide(self):
        original = self.fingerprint()
        for components in ([("left", "changed", "a" * 64), COMPONENTS[1]],
                           [("left", "A", "c" * 64), COMPONENTS[1]], list(reversed(COMPONENTS))):
            with self.subTest(components=components):
                changed = self.fingerprint(components=components)
                self.assertNotEqual(original["ordered_hash"], changed["ordered_hash"])
                self.assertNotEqual(original["set_hash"], changed["set_hash"])
        for values in ([1, 2], [2**53, 2**53 + 1], [-(2**63), 2**63 - 1]):
            ints = self.frame(); ints["right"] = pd.Series(values, dtype=object)
            text = ints.copy(deep=True); text["right"] = text.right.map(str)
            self.assertNotEqual(self.fingerprint(ints)["set_hash"], self.fingerprint(text)["set_hash"])
        for a, b in ((["ab", "c"], ["a", "bc"]), (["é", "x"], ["e\u0301", "x"])):
            frames = [pd.DataFrame({"left": [v[0]], "right": [v[1]]}) for v in (a, b)]
            self.assertNotEqual(self.fingerprint(frames[0])["set_hash"], self.fingerprint(frames[1])["set_hash"])

    def test_attrs_index_and_nonidentity_values_are_ignored_without_blessing(self):
        frame = self.frame(); before = frame.copy(deep=True); components = deepcopy(COMPONENTS)
        first = self.fingerprint(frame, components)
        pd.testing.assert_frame_equal(frame, before)
        frame.index = [9, 9]; frame["outcome"] = [None, {"nested": [1]}]
        frame.attrs = {"matched": True, "managed_execution": True, "read_receipt": {"sha256": "forged"}}
        changed_before, attrs_before = frame.copy(deep=True), deepcopy(frame.attrs)
        self.assertEqual(self.fingerprint(frame, components), first)
        pd.testing.assert_frame_equal(frame, changed_before); self.assertEqual(frame.attrs, attrs_before)
        self.assertEqual(components, COMPONENTS)
        pd.testing.assert_frame_equal(before, self.frame())
        self.assertEqual(set(first), {"version", "physical_count", "ordered_hash", "set_hash"})
        # 少声明一侧只是不同的声明，不能据此证明预期多表来源完整。
        self.assertNotEqual(self.fingerprint(frame, [COMPONENTS[0]])["set_hash"], first["set_hash"])
        self.rejected(self.api("hash_row_identities"), frame.drop(columns="right"), components=COMPONENTS)

    def test_empty_hash_does_not_infer_types_or_weaken_old_nonempty_contract(self):
        empty = self.frame().iloc[:0]; first = self.fingerprint(empty)
        other_dtype = pd.DataFrame({"left": pd.Series([], dtype="Int64"), "right": pd.Series([], dtype="string")})
        self.assertEqual(self.fingerprint(other_dtype), first); self.assertEqual(first["physical_count"], 0)
        self.assertEqual(first["ordered_hash"], "c1d5ee600297061ed2e504a150ceec04be6e52cc455d2a399a0deaa0bed1eb37")
        self.assertEqual(first["set_hash"], "29f389352fc7e72454c710a8cd41f1d8f1f4a432d6034d62d6628f1f0b37fe24")
        self.assertNotEqual(first["ordered_hash"], first["set_hash"])
        self.rejected(identity.create_row_identity, empty, "source", "sheet", column="id")
        self.rejected(identity.compare_pairings, empty, empty, unit_columns=["left"], partner_columns=["right"], outcome_columns=[])
        self.rejected(identity.match_rows_one_to_one, empty, empty, key_columns=["left"],
                      left_identity_columns=["left"], right_identity_columns=["right"])

    def test_components_missing_columns_and_duplicate_composites_truly_reject(self):
        frame = self.frame()
        invalid = [None, [], "left", {}, set(), iter(COMPONENTS), [("left", "A")],
                   [("left", "", "a" * 64)], [("left", "A", "A" * 64)], [("left", "A", True)],
                   [("left", "A", "a" * 64), ("left", "B", "b" * 64)], [("absent", "A", "a" * 64)]]
        for i, components in enumerate(invalid):
            with self.subTest(case=i):
                self.rejected(self.api("hash_row_identities"), frame, components=components)
        repeated = pd.concat([frame, frame.iloc[[0]]], ignore_index=True)
        self.rejected(self.api("hash_row_identities"), repeated, components=COMPONENTS)
        shared_left = pd.DataFrame({"left": ["same", "same"], "right": ["a", "b"]})
        self.assertEqual(self.fingerprint(shared_left)["physical_count"], 2)

    def test_bad_identity_cells_do_not_convert_or_mutate(self):
        bad = [None, pd.NA, pd.NaT, True, np.bool_(True), 1.0, np.float64(1), float("nan"),
               datetime.date(2026, 11, 13), [], {}, b"id", "", " ", "x\x00y", "\ud800", 2**63, -(2**63)-1]
        for i, value in enumerate(bad):
            with self.subTest(case=i):
                frame = self.frame(); frame["left"] = pd.Series([value, value], dtype=object)
                self.rejected(self.api("hash_row_identities"), frame, components=COMPONENTS)
        mixed = self.frame(); mixed["left"] = pd.Series([1, "1"], dtype=object)
        self.rejected(self.api("hash_row_identities"), mixed, components=COMPONENTS)

    def test_frame_structure_and_physical_count_ignore_statistical_frequency(self):
        invalid = [None, [], {}, "frame", np.array([[1]]),
                   pd.DataFrame([[1, 2]], columns=["left", "left"]),
                   pd.DataFrame([[1]], columns=pd.MultiIndex.from_tuples([("left", "id")]))]
        for i, frame in enumerate(invalid):
            with self.subTest(frame=i):
                self.rejected(self.api("hash_row_identities"), frame, components=COMPONENTS)
        frame = pd.DataFrame({"left": [f"row-{i}" for i in range(48)], "right": range(48), "frequency": 2})
        frame.attrs["nobs"] = 96
        self.assertEqual(self.fingerprint(frame)["physical_count"], 48)

    def test_cross_process_determinism_in_different_hash_seeds(self):
        script = """import json,pandas as pd
from killstata_econometrics_engine import make_read_identity,hash_row_identities
frame=pd.DataFrame({'left':['原始','r2'],'right':pd.Series([2**53,2**53+1],dtype=object)})
print(json.dumps([make_read_identity('a'*64,{'header':1,'format':'csv'},[4,1]),
hash_row_identities(frame,components=[('left','A','a'*64),('right','B','b'*64)])],sort_keys=True))
"""
        outputs = []
        for seed in ("0", "37"):
            result = subprocess.run([sys.executable, "-B", "-c", script], env={**os.environ, "PYTHONHASHSEED": seed},
                                    capture_output=True, text=True, check=True)
            outputs.append(result.stdout)
        self.assertEqual(outputs[0], outputs[1])


if __name__ == "__main__":
    unittest.main()
