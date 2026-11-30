"""实验性 nullable 来源编码：纯字节协议，不认证来源或授予执行权限。"""

from copy import deepcopy
import datetime
import hashlib
import importlib
import importlib.util
import json
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.research_identity import hash_row_identities, make_read_identity


COMPONENTS = [("left_id", "source-A", "a" * 64), ("right_id", "source-B", "b" * 64)]


def row(namespace, position):
    return f"row:v2:{namespace * 64}:{position}"


class ManagedLineageTests(unittest.TestCase):
    def api(self):
        name = "killstata_econometrics_engine.managed_lineage"
        self.assertIsNotNone(importlib.util.find_spec(name), "missing pure nullable lineage API")
        return importlib.import_module(name).fingerprint_lineage

    def frame(self):
        return pd.DataFrame({"left_id": pd.Series([row("a", 2), row("a", 5), None], dtype="string"),
                             "right_id": pd.Series([None, row("b", 7), row("b", 9)], dtype="string"),
                             "outcome": [1, 2, 3]})

    def fingerprint(self, frame=None, components=COMPONENTS):
        return self.api()(self.frame() if frame is None else frame, components=components)

    def rejected(self, frame, components=COMPONENTS, *, code="INVALID_ARGUMENT", field=None):
        before = frame.copy(deep=True) if isinstance(frame, pd.DataFrame) else None
        with self.assertRaises(EngineError) as caught:
            self.api()(frame, components=components)
        self.assertEqual(caught.exception.code, code)
        self.assertTrue(caught.exception.field)
        if field is not None:
            self.assertEqual(caught.exception.field, field)
        json.dumps(caught.exception.as_dict(), allow_nan=False)
        if before is not None:
            pd.testing.assert_frame_equal(frame, before)

    def test_hand_framed_byte_oracle(self):
        # 独立手写 framing，不调用被测模块或 research_identity 的编码函数。
        frame = self.frame().iloc[:2]
        declarations = [{"column": c, "source_ref": s, "namespace": n} for c, s, n in COMPONENTS]
        identity = {"schema": "killstata_lineage_fingerprint", "version": 1, "components": declarations}
        canonical = lambda value: json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        framed = lambda value: len(value).to_bytes(8, "big") + value
        present = lambda value: framed(b"s" + framed(value.encode()))
        rows = [present(row("a", 2)) + framed(b"n"), present(row("a", 5)) + present(row("b", 7))]
        header = framed(canonical({**identity, "physical_count": 2}))
        ordered = hashlib.sha256(b"KillStata.lineage.ordered.v1\x00" + header + b"".join(map(framed, rows))).hexdigest()
        unordered = hashlib.sha256(b"KillStata.lineage.set.v1\x00" + header + b"".join(map(framed, sorted(rows)))).hexdigest()
        keys = ["lineage:v1:" + hashlib.sha256(b"KillStata.lineage.row.v1\x00" + framed(canonical(identity)) + framed(r)).hexdigest()
                for r in rows]
        actual = self.fingerprint(frame)
        self.assertEqual(actual, {**identity, "physical_count": 2, "missing_counts": [0, 1],
                                  "ordered_hash": ordered, "set_hash": unordered, "row_ids": keys})
        self.assertEqual(actual, json.loads(json.dumps(actual, allow_nan=False)))

    def test_real_reader_ids_keep_left_right_outer_unmatched_rows(self):
        left_identity = make_read_identity("a" * 64, {"format": "csv"}, [2, 8])
        right_identity = make_read_identity("b" * 64, {"format": "csv"}, [3, 9])
        left = pd.DataFrame({"key": [1, 2], "left_id": pd.Series(left_identity["row_ids"], dtype="string")})
        right = pd.DataFrame({"key": [2, 3], "right_id": pd.Series(right_identity["row_ids"], dtype="string")})
        components = [("left_id", "A", left_identity["namespace"]), ("right_id", "B", right_identity["namespace"])]
        for how, count, missing in (("left", 2, [0, 1]), ("right", 2, [1, 0]), ("outer", 3, [1, 1])):
            with self.subTest(how=how):
                merged = left.merge(right, on="key", how=how, validate="one_to_one", sort=False)
                before = merged.copy(deep=True)
                result = self.fingerprint(merged, components)
                self.assertEqual(result["physical_count"], count)
                self.assertEqual(result["missing_counts"], missing)
                self.assertEqual(len(set(result["row_ids"])), count)
                pd.testing.assert_frame_equal(merged, before)

    def test_order_set_and_subset_keys_are_stable_without_using_index_or_values(self):
        frame = self.frame()
        original = self.fingerprint(frame)
        frame.index = [9, 9, -1]
        frame["outcome"] = [None, {"ignored": True}, "changed"]
        frame.attrs = {"managed_execution": True, "matched": True}
        before = frame.copy(deep=True)
        components = deepcopy(COMPONENTS)
        with patch("builtins.open", side_effect=AssertionError("pure API IO")):
            self.assertEqual(self.fingerprint(frame, components), original)
        pd.testing.assert_frame_equal(frame, before)
        self.assertEqual(components, COMPONENTS)
        reordered = self.fingerprint(frame.iloc[[2, 0, 1]])
        self.assertNotEqual(original["ordered_hash"], reordered["ordered_hash"])
        self.assertEqual(original["set_hash"], reordered["set_hash"])
        self.assertEqual(reordered["row_ids"], [original["row_ids"][i] for i in (2, 0, 1)])
        self.assertEqual(self.fingerprint(frame.iloc[[1]])["row_ids"], [original["row_ids"][1]])

    def test_same_count_changed_source_missing_side_or_declaration_changes_hashes(self):
        original = self.fingerprint()
        changed = self.frame(); changed.loc[1, "right_id"] = row("b", 8)
        missing = self.frame(); missing.loc[1, "right_id"] = pd.NA
        new_namespace = self.frame(); new_namespace["right_id"] = new_namespace.right_id.str.replace("b" * 64, "c" * 64)
        variants = [(changed, COMPONENTS), (missing, COMPONENTS),
                    (self.frame(), [("left_id", "changed", "a" * 64), COMPONENTS[1]]),
                    (new_namespace, [COMPONENTS[0], ("right_id", "source-B", "c" * 64)]),
                    (self.frame(), list(reversed(COMPONENTS))), (self.frame(), [COMPONENTS[0]])]
        for index, (frame, components) in enumerate(variants):
            with self.subTest(case=index):
                # 单侧声明要保留该侧存在的行；缺席行不能被悄悄滤掉。
                if index == len(variants) - 1:
                    self.rejected(frame, components)
                    continue
                actual = self.fingerprint(frame, components)
                self.assertEqual(actual["physical_count"], original["physical_count"])
                for name in ("ordered_hash", "set_hash"):
                    self.assertNotEqual(actual[name], original[name])

    def test_none_and_pd_na_have_one_explicit_absent_encoding_and_empty_is_allowed(self):
        frame = self.frame().astype({"left_id": object, "right_id": object})
        expected = self.fingerprint(frame)
        frame.loc[2, "left_id"] = None; frame.loc[0, "right_id"] = None
        self.assertEqual(self.fingerprint(frame), expected)
        empty = self.fingerprint(frame.iloc[:0])
        self.assertEqual(empty["physical_count"], 0)
        self.assertEqual(empty["missing_counts"], [0, 0])
        self.assertEqual(empty["row_ids"], [])
        self.assertNotEqual(empty["ordered_hash"], empty["set_hash"])

    def test_all_missing_and_duplicate_tuple_are_rejected_without_deduplicating(self):
        frame = self.frame(); frame.loc[0, "left_id"] = pd.NA
        self.rejected(frame, field="frame[position=0]")
        self.rejected(pd.concat([self.frame(), self.frame().iloc[[0]]]), field="components")
        repeated_component = self.frame(); repeated_component.loc[1, "left_id"] = row("a", 2)
        self.assertEqual(self.fingerprint(repeated_component)["physical_count"], 3)

    def test_only_canonical_reader_ids_accept_without_casts_or_renumbering(self):
        valid = pd.DataFrame({"left_id": [row("a", 2**63 - 1)], "right_id": [None]})
        self.assertEqual(self.fingerprint(valid)["missing_counts"], [0, 1])
        invalid = [True, False, np.bool_(True), 1, np.int64(1), 1.0, np.float64(1), float("nan"), pd.NaT,
                   datetime.date(2026, 11, 14), [], {}, b"id", "", " ", "None", "row:v1:" + "a" * 64 + ":1",
                   row("b", 1), row("a", 0), row("a", -1), row("a", "01"), row("a", "+1"),
                   row("a", "1.0"), row("a", 2**63), row("a", "１"), row("a", "1\n"), "\ud800"]
        for index, value in enumerate(invalid):
            with self.subTest(case=index):
                frame = self.frame(); frame["left_id"] = pd.Series([value, row("a", 5), None], dtype=object)
                self.rejected(frame, field="frame.left_id[position=0]")

    def test_bad_components_or_frame_structure_reject_even_when_empty(self):
        invalid = [None, [], "left_id", {}, set(), iter(COMPONENTS), [("left_id", "source-A")],
                   [("left_id", "", "a" * 64)], [("left_id", "source-A", "A" * 64)],
                   [("left_id", "source-A", True)], [COMPONENTS[0], COMPONENTS[0]],
                   [("absent", "source-A", "a" * 64)]]
        for index, components in enumerate(invalid):
            with self.subTest(case=index):
                self.rejected(self.frame().iloc[:0], components,
                              code="DATA_COLUMN_MISSING" if index == len(invalid) - 1 else "INVALID_ARGUMENT")
        for frame in (None, [], pd.DataFrame([[1, 2]], columns=["left_id", "left_id"]),
                      pd.DataFrame([[1]], columns=pd.MultiIndex.from_tuples([("left_id", "id")]))):
            with self.subTest(frame=type(frame).__name__):
                self.rejected(frame, field="frame")

    def test_old_nonnullable_helper_and_no_authentication_fields_remain(self):
        with self.assertRaises(EngineError):
            hash_row_identities(self.frame(), components=COMPONENTS)
        self.assertEqual(set(self.fingerprint()), {"schema", "version", "components", "physical_count", "missing_counts",
                                                  "ordered_hash", "set_hash", "row_ids"})


if __name__ == "__main__":
    unittest.main()
