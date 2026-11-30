import copy
import datetime
import json
import subprocess
import sys
import unittest

import numpy as np
import pandas as pd

from killstata_econometrics_engine import compare_pairings, create_row_identity
from killstata_econometrics_engine.errors import EngineError


class ResearchIdentityTests(unittest.TestCase):
    def frame(self):
        return pd.DataFrame({"unit": [1, 2, 3], "partner": [10, 20, 30], "outcome": [7, 7, 9]})

    def compare(self, left, right, **changes):
        arguments = {"unit_columns": ["unit"], "partner_columns": ["partner"], "outcome_columns": ["outcome"]}
        arguments.update(changes)
        before = copy.deepcopy(arguments)
        result = compare_pairings(left, right, **arguments)
        self.assertEqual(arguments, before)
        return result["counts"]

    def assert_counts(self, counts, units, changed):
        self.assertEqual(counts, {
            "leftUnits": units, "rightUnits": units, "matchedUnits": units,
            "leftOnlyUnits": 0, "rightOnlyUnits": 0,
            "changedPairings": changed, "unchangedPairings": units - changed,
        })
        self.assertTrue(all(type(value) is int for value in counts.values()))
        self.assertEqual(counts, json.loads(json.dumps(counts, allow_nan=False)))

    def assert_rejected(self, function, *arguments, code="INVALID_ARGUMENT", field=None, **keywords):
        frames = [(value, value.copy(deep=True)) for value in (*arguments, *keywords.values()) if isinstance(value, pd.DataFrame)]
        with self.assertRaises(EngineError) as raised:
            function(*arguments, **keywords)
        self.assertEqual(raised.exception.code, code)
        if field is not None:
            self.assertEqual(raised.exception.field, field)
        self.assertIsNotNone(raised.exception.field)
        self.assertEqual(raised.exception.as_dict(), json.loads(json.dumps(raised.exception.as_dict(), allow_nan=False)))
        for actual, before in frames:
            self.assertEqual(len(actual), len(before))
            pd.testing.assert_frame_equal(actual, before)
        return raised.exception

    def test_public_exports_and_lazy_scientific_imports(self):
        script = """
import sys
import killstata_econometrics_engine as package
from killstata_econometrics_engine import research, research_identity
for name in ('create_row_identity', 'compare_pairings'):
    assert name in package.__all__ and name in research.__all__ and name in research_identity.__all__
    assert getattr(package, name) is getattr(research, name) is getattr(research_identity, name)
assert 'pandas' not in sys.modules and 'numpy' not in sys.modules
"""
        result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_row_identity_is_positional_and_independent_of_values_and_index(self):
        frame = self.frame()
        frame.index = [5, 5, -1]
        before = frame.copy(deep=True)
        result = create_row_identity(frame, "source-甲", "Sheet 1", column="row_id")
        self.assertIsNot(result, frame)
        pd.testing.assert_frame_equal(frame, before)
        pd.testing.assert_frame_equal(result.drop(columns="row_id"), before)
        self.assertEqual(result.row_id.nunique(), 3)
        self.assertEqual([item.rsplit(":", 1)[1] for item in result.row_id], ["0", "1", "2"])
        different = frame.assign(outcome=[999, -1, None]).set_axis(["a", "b", "c"])
        self.assertEqual(list(result.row_id), list(create_row_identity(different, "source-甲", "Sheet 1", column="id").id))
        result.loc[5, "outcome"] = 100
        pd.testing.assert_frame_equal(frame, before)

    def test_source_sheet_boundaries_are_distinct_and_unicode_serializes(self):
        ids = [list(create_row_identity(self.frame(), source, sheet, column="id").id) for source, sheet in (
            ("a:b", "c"), ("a", "b:c"), ("原件", "工作表"), ("原件", "其他"),
        )]
        self.assertEqual(len({values[0] for values in ids}), len(ids))
        self.assertEqual(ids, json.loads(json.dumps(ids, ensure_ascii=False)))

    def test_generated_identity_survives_reordering_and_csv_roundtrip(self):
        frame = create_row_identity(self.frame(), "input-digest", "Sheet", column="row_id")
        reordered = frame.iloc[[2, 0, 1]].copy()
        pd.testing.assert_series_equal(reordered.row_id, frame.row_id.iloc[[2, 0, 1]])
        from io import StringIO
        restored = pd.read_csv(StringIO(reordered.to_csv(index=False)))
        self.assert_counts(self.compare(frame, restored, unit_columns=["row_id"]), 3, 0)

    def test_repeated_outcomes_compare_48_units_instead_of_56_rows(self):
        # 四组各重复两次，其余40个结果唯一：错误的结果值连接会生成56行。
        outcomes = [value for value in range(4) for _ in range(2)] + list(range(4, 44))
        left = pd.DataFrame({"unit": range(48), "partner": range(100, 148), "outcome": outcomes})
        right = left.copy(deep=True)
        right.loc[:7, "partner"] += 1000
        right = right.iloc[::-1].copy()
        self.assertEqual(len(left.merge(right, on="outcome")), 56)
        before = [frame.copy(deep=True) for frame in (left, right)]
        self.assert_counts(self.compare(left, right), 48, 8)
        self.assert_counts(self.compare(right, left), 48, 8)
        for actual, original in zip((left, right), before):
            pd.testing.assert_frame_equal(actual, original)

    def test_duplicate_index_and_shuffled_rows_do_not_change_pairings(self):
        left = self.frame().set_axis([4, 4, 4])
        right = left.iloc[[1, 2, 0]].set_axis([99, -1, 99])
        self.assert_counts(self.compare(left, right), 3, 0)

    def test_composite_units_and_partners_and_multiple_changes_count_once(self):
        left = pd.DataFrame({"region": ["a", "a", "b", "b"], "unit": [1, 2, 1, 2],
                             "partner": [7, 7, 7, 7], "wave": [1, 2, 1, 2], "outcome": [0, 0, 0, 0]})
        right = left.copy(deep=True)
        right.loc[0, ["partner", "wave"]] = [8, 3]
        right.loc[3, "wave"] = 3
        self.assert_counts(self.compare(left, right.iloc[::-1], unit_columns=("region", "unit"),
                                        partner_columns=("partner", "wave"), outcome_columns=("outcome",)), 4, 2)

    def test_repeated_partner_identities_are_legal(self):
        left = self.frame().assign(partner=[10, 10, 10])
        self.assert_counts(self.compare(left, left.iloc[::-1]), 3, 0)

    def test_outcome_values_are_never_used_for_identity_or_comparison(self):
        left = self.frame()
        right = left.assign(outcome=pd.Series([None, ["nested"], {"data": "ignored"}], dtype=object))
        self.assert_counts(self.compare(left, right), 3, 0)
        self.assert_counts(self.compare(left.drop(columns="outcome"), right.drop(columns="outcome"), outcome_columns=[]), 3, 0)

    def test_internal_merge_column_names_do_not_collide(self):
        left = self.frame().rename(columns={"unit": "_merge", "partner": "partner_0_left", "outcome": "unit_0"})
        self.assert_counts(self.compare(left, left.iloc[::-1], unit_columns=["_merge"],
                                        partner_columns=["partner_0_left"], outcome_columns=["unit_0"]), 3, 0)

    def test_signed_integer_boundaries_and_adjacent_large_values_remain_exact(self):
        left = pd.DataFrame({"unit": pd.Series([-(2**63), 2**53, 2**53 + 1, 2**63 - 1], dtype=object),
                             "partner": pd.Series([-(2**63), 2**53, 2**53 + 1, 2**63 - 1], dtype=object), "outcome": [1] * 4})
        right = left.copy(deep=True)
        right.loc[1, "partner"] = 2**53 + 1
        self.assert_counts(self.compare(left, right.iloc[::-1]), 4, 1)
        unsigned = pd.DataFrame({"unit": np.array([0, 2**63 - 1], dtype=np.uint64),
                                 "partner": np.array([0, 2**63 - 1], dtype=np.uint64), "outcome": [0, 0]})
        self.assert_counts(self.compare(unsigned, unsigned.iloc[::-1]), 2, 0)

    def test_text_identity_byte_boundary_and_literal_distinctions(self):
        left = pd.DataFrame({"unit": ["x" * 1024, "中" * 341, "01", "1", " 1"],
                             "partner": ["same"] * 5, "outcome": [0] * 5})
        self.assert_counts(self.compare(left, left.iloc[::-1]), 5, 0)

    def test_missing_declared_columns_reject_on_each_side(self):
        for side in (0, 1):
            for column in ("unit", "partner", "outcome"):
                with self.subTest(side=side, column=column):
                    frames = [self.frame(), self.frame()]
                    frames[side] = frames[side].drop(columns=column)
                    self.assert_rejected(self.compare, *frames, code="DATA_COLUMN_MISSING", field=f"{('left', 'right')[side]}.{column}")

    def test_duplicate_units_reject_on_each_side_without_deduplicating(self):
        for side in (0, 1):
            with self.subTest(side=side):
                frames = [self.frame(), self.frame()]
                frames[side].loc[1, "unit"] = 1
                self.assert_rejected(self.compare, *frames, field=f"{('left', 'right')[side]}.unit_columns")

    def test_duplicate_composite_units_reject_on_each_side(self):
        for side in (0, 1):
            with self.subTest(side=side):
                frames = [self.frame().assign(region="a"), self.frame().assign(region="a")]
                frames[side].loc[1, "unit"] = 1
                self.assert_rejected(self.compare, *frames, unit_columns=["region", "unit"], field=f"{('left', 'right')[side]}.unit_columns")

    def test_different_unit_sets_reject_and_report_actual_outer_counts(self):
        for right, expected in (
            (self.frame().iloc[:2], (3, 2, 2, 1, 0)),
            (pd.concat([self.frame(), pd.DataFrame({"unit": [4], "partner": [40], "outcome": [7]})]), (3, 4, 3, 0, 1)),
            (self.frame().assign(unit=[1, 2, 4]), (3, 3, 2, 1, 1)),
            (self.frame().assign(unit=[4, 5, 6]), (3, 3, 0, 3, 3)),
        ):
            with self.subTest(expected=expected):
                error = self.assert_rejected(self.compare, self.frame(), right, field="unit_columns")
                self.assertEqual(error.details["counts"], dict(zip(
                    ("leftUnits", "rightUnits", "matchedUnits", "leftOnlyUnits", "rightOnlyUnits"), expected)))
                self.assertNotIn("changedPairings", error.details["counts"])

    def test_outcome_overlap_with_unit_or_partner_rejects(self):
        for column in ("unit", "partner"):
            with self.subTest(column=column):
                self.assert_rejected(self.compare, self.frame(), self.frame(), outcome_columns=[column], field="outcome_columns")

    def test_invalid_identity_cells_reject_for_every_side_and_role(self):
        invalid = [None, pd.NA, pd.NaT, True, False, np.bool_(True), 1.0, np.float64(1.0),
                   float("nan"), float("inf"), -float("inf"), datetime.date(2026, 10, 29),
                   datetime.datetime(2026, 10, 29), pd.Timestamp("2026-10-29"), np.datetime64("2026-10-29"),
                   [], {}, (), {1}, np.array([1]), b"id", complex(1, 0), "", " \t", "a\x00b", "a\nb", "\ud800",
                   "x" * 1025, "中" * 342, 2**63, -(2**63) - 1, np.uint64(2**63)]
        for side in (0, 1):
            for column in ("unit", "partner"):
                for index, value in enumerate(invalid):
                    with self.subTest(side=side, column=column, case=index):
                        frames = [self.frame(), self.frame()]
                        frames[side][column] = pd.Series([value, 2, 3], dtype=object)
                        self.assert_rejected(self.compare, *frames, field=f"{('left', 'right')[side]}.{column}[position=0]")

    def test_mixed_identity_types_and_cross_side_types_reject(self):
        for column in ("unit", "partner"):
            for side in (0, 1):
                with self.subTest(column=column, side=side):
                    frames = [self.frame(), self.frame()]
                    frames[side][column] = pd.Series([1, "2", 3], dtype=object)
                    self.assert_rejected(self.compare, *frames, field=f"{('left', 'right')[side]}.{column}[position=1]")
            right = self.frame()
            right[column] = right[column].astype(str)
            self.assert_rejected(self.compare, self.frame(), right, field=column)

    def test_invalid_column_arguments_reject(self):
        for field in ("unit_columns", "partner_columns", "outcome_columns"):
            invalid = [None, False, 1, "unit", {"unit"}, {"unit": 1}, ["unit", "unit"], [None], [1],
                       [""], [" "], ["a\x00b"], ["\ud800"], ["中" * 86]]
            if field != "outcome_columns":
                invalid += [[], ()]
            for index, value in enumerate(invalid):
                with self.subTest(field=field, case=index):
                    self.assert_rejected(self.compare, self.frame(), self.frame(), **{field: value})

    def test_non_dataframe_and_empty_duplicate_or_multilevel_columns_reject(self):
        invalid = [None, [], {}, "frame", np.array([[1]]), self.frame().iloc[:0],
                   pd.DataFrame([[1, 2]], columns=["unit", "unit"]),
                   pd.DataFrame([[1]], columns=pd.MultiIndex.from_tuples([("unit", "id")]))]
        for index, frame in enumerate(invalid):
            with self.subTest(case=index, operation="create"):
                self.assert_rejected(create_row_identity, frame, "source", "Sheet", column="id", field="frame")
            for side in (0, 1):
                with self.subTest(case=index, side=side):
                    frames = [self.frame(), self.frame()]
                    frames[side] = frame
                    self.assert_rejected(self.compare, *frames, field=("left", "right")[side])

    def test_create_rejects_invalid_source_sheet_column_and_existing_column(self):
        for field, limit in (("source_id", 1024), ("sheet", 1024), ("column", 256)):
            for index, value in enumerate([None, False, 1, [], {}, "", " ", "bad\x00text", "bad\ntext", "\ud800", "x" * (limit + 1), "中" * (limit // 3 + 1)]):
                with self.subTest(field=field, case=index):
                    arguments = {"source_id": "source", "sheet": "Sheet", "column": "id", field: value}
                    self.assert_rejected(create_row_identity, self.frame(), **arguments, field=field)
        self.assert_rejected(create_row_identity, self.frame(), "source", "Sheet", column="unit", field="column")

    def test_create_accepts_exact_text_byte_limits(self):
        result = create_row_identity(self.frame(), "s" * 1024, "中" * 341 + "x", column="c" * 256)
        self.assertEqual(len(result), 3)
        self.assertEqual(result.iloc[:, -1].nunique(), 3)

    def test_required_keyword_only_arguments_are_not_inferred(self):
        frame = self.frame()
        before = frame.copy(deep=True)
        for call in (
            lambda: create_row_identity(frame, "source", "Sheet"),
            lambda: create_row_identity(frame, "source", "Sheet", "id"),
            lambda: compare_pairings(frame, frame),
            lambda: compare_pairings(frame, frame, ["unit"], ["partner"], ["outcome"]),
            lambda: compare_pairings(frame, frame, unit_columns=["unit"], partner_columns=["partner"]),
            lambda: create_row_identity(frame, "source", "Sheet", column="id", unexpected=True),
        ):
            with self.subTest(call=call):
                with self.assertRaises(TypeError):
                    call()
                pd.testing.assert_frame_equal(frame, before)


if __name__ == "__main__":
    unittest.main()
