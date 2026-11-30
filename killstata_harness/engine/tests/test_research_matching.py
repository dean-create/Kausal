"""通用严格匹配组合的正反契约；开发阶段未运行。"""

import unittest

import pandas as pd

from killstata_econometrics_engine import compare_pairings, create_row_identity, match_rows_one_to_one
from killstata_econometrics_engine.errors import EngineError


class ResearchMatchingTests(unittest.TestCase):
    def frames(self):
        left = create_row_identity(pd.DataFrame({"key": [1, 2, 3], "value": [7, 7, 9]}),
                                   "source-left", "Sheet1", column="left_row")
        right = create_row_identity(pd.DataFrame({"key": [1, 2, 3], "value": [4, 4, 6]}),
                                    "source-right", "Sheet1", column="right_row")
        return left, right

    def match(self, left, right, **changes):
        return match_rows_one_to_one(left, right, **{
            "key_columns": ["key"], "left_identity_columns": ["left_row"],
            "right_identity_columns": ["right_row"], **changes,
        })

    def rejected(self, left, right, **changes):
        originals = [frame.copy(deep=True) for frame in (left, right)]
        with self.assertRaises(EngineError) as raised:
            self.match(left, right, **changes)
        self.assertIn(raised.exception.code, ("INVALID_ARGUMENT", "DATA_COLUMN_MISSING"))
        self.assertIsNotNone(raised.exception.field)
        for actual, original in zip((left, right), originals):
            pd.testing.assert_frame_equal(actual, original)
        return raised.exception

    def test_reorder_duplicate_values_and_duplicate_index_preserve_source_identity(self):
        left, right = self.frames()
        left.index = right.index = [5, 5, 5]
        originals = [frame.copy(deep=True) for frame in (left, right)]
        first = self.match(left, right)
        second = self.match(left.iloc[::-1], right.iloc[[1, 2, 0]])
        self.assertEqual(len(first), 3)
        self.assertEqual(set(first.columns), {"key", "left_row", "right_row", "value_left", "value_right"})
        comparison = compare_pairings(first, second, unit_columns=["left_row"],
                                      partner_columns=["right_row"], outcome_columns=["value_left", "value_right"])
        self.assertEqual(comparison["counts"]["changedPairings"], 0)
        for actual, original in zip((left, right), originals):
            pd.testing.assert_frame_equal(actual, original)

    def test_unmatched_missing_and_replacement_keys_reject_without_partial_result(self):
        left, right = self.frames()
        for changed in (right.iloc[:2], right.assign(key=[1, 2, 4]), right.assign(key=[4, 5, 6])):
            error = self.rejected(left, changed)
            self.assertGreater(error.details["counts"]["leftOnlyUnits"], 0)
        self.rejected(left.iloc[:2], right)

    def test_duplicate_keys_and_source_identities_reject_on_either_side(self):
        for side in (0, 1):
            for column in ("key", ("left_row", "right_row")[side]):
                frames = list(self.frames())
                frames[side].loc[1, column] = frames[side].loc[0, column]
                with self.subTest(side=side, column=column):
                    self.rejected(*frames)

    def test_composite_keys_and_composite_source_identity(self):
        left = pd.DataFrame({"region": ["a", "b"], "key": [1, 1], "source": ["a", "b"], "row": [0, 0]})
        right = left.copy(deep=True)
        result = self.match(left, right.iloc[::-1], key_columns=["region", "key"],
                            left_identity_columns=["source", "row"], right_identity_columns=["source", "row"])
        self.assertEqual(len(result), 2)
        self.assertEqual(list(result.region), ["a", "b"])

    def test_named_index_does_not_shadow_an_explicit_key(self):
        left, right = self.frames()
        expected = self.match(left, right)
        left.index = pd.Index([8, 8, 9], name="key")
        right.index = pd.Index([5, 5, 5], name="key")
        pd.testing.assert_frame_equal(self.match(left, right), expected)

    def test_bad_identity_declarations_and_values_reject(self):
        for field in ("key_columns", "left_identity_columns", "right_identity_columns"):
            for value in ([], "key", ["missing"], ["key", "key"]):
                with self.subTest(field=field, value=value):
                    self.rejected(*self.frames(), **{field: value})
        for side in (0, 1):
            for value in (None, True, 1.0, "", "bad\x00id"):
                frames = list(self.frames())
                column = ("left_row", "right_row")[side]
                frames[side][column] = pd.Series([value, "id2", "id3"], dtype=object)
                self.rejected(*frames)
        left, right = self.frames()
        self.rejected(left, right.assign(key=right.key.astype(str)))

    def test_suffix_collisions_reject_instead_of_returning_ambiguous_columns(self):
        left, right = self.frames()
        self.rejected(left.assign(value_left=1), right)

    def test_public_export_is_the_same_composition(self):
        from killstata_econometrics_engine import __all__, research, research_identity
        self.assertIn("match_rows_one_to_one", __all__)
        self.assertIn("match_rows_one_to_one", research.__all__)
        self.assertIs(match_rows_one_to_one, research.match_rows_one_to_one)
        self.assertIs(match_rows_one_to_one, research_identity.match_rows_one_to_one)


if __name__ == "__main__":
    unittest.main()
