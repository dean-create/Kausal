"""合并校验、变量校验、报告期构成：合成数据，只验证检查是否如实、违反声明时是否报错。"""
import json
import os
import tempfile
import unittest
import warnings

warnings.filterwarnings("ignore")

import pandas as pd

from killstata_econometrics_engine.dataprep import DataChecks, check_data_checks, checked_merge
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.ledger import SampleFlow, check_sample_flow


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.cwd = os.getcwd(); os.chdir(self.tmp.name)

    def tearDown(self):
        os.chdir(self.cwd); self.tmp.cleanup()


class TestMerge(Base):
    def tables(self):
        a = pd.DataFrame({"id": [1, 2, 3, 4], "year": [2020] * 4, "roa": [0.1, 0.2, 0.3, 0.4]})
        b = pd.DataFrame({"id": [2, 3, 4, 5], "year": [2020] * 4, "ind": ["A", "B", "B", "C"]})
        return a, b

    def test_one_to_one_reports_matched_and_unmatched_with_examples(self):
        a, b = self.tables(); c = DataChecks()
        out = checked_merge(a, b, ["id", "year"], relationship="one_to_one", how="inner", checks=c, left_name="财务", right_name="行业")
        self.assertEqual(len(out), 3)
        m = c.merges[0]
        self.assertEqual((m["matched"], m["left_only"], m["right_only"], m["result_rows"]), (3, 1, 1, 3))
        self.assertEqual(m["left_only_examples"], [["1", "2020"]]); self.assertEqual(m["right_only_examples"], [["5", "2020"]])

    def test_duplicate_keys_violating_the_declared_relationship_are_an_error_not_a_silent_dedupe(self):
        a, b = self.tables(); b = pd.concat([b, b.iloc[[0]]])
        with self.assertRaises(EngineError) as e:
            checked_merge(a, b, ["id", "year"], relationship="one_to_one", right_name="行业")
        self.assertEqual(e.exception.code, "DATA_PANEL_KEY_NOT_UNIQUE")
        self.assertIn("不要自己去重", e.exception.message_zh); self.assertEqual(e.exception.details["duplicate_rows"], 2)
        # 声明 many_to_one（左多右一）时，右表重复仍然违反；声明 many_to_many 才放行（需要用户认可）
        with self.assertRaises(EngineError):
            checked_merge(a, b, ["id", "year"], relationship="many_to_one")
        self.assertGreater(len(checked_merge(a, b, ["id", "year"], relationship="many_to_many")), 0)

    def test_left_table_duplicates_allowed_for_many_to_one(self):
        a, b = self.tables(); a = pd.concat([a, a.iloc[[1]]])
        self.assertEqual(len(checked_merge(a, b, ["id", "year"], relationship="many_to_one")), 4)
        with self.assertRaises(EngineError):
            checked_merge(a, b, ["id", "year"], relationship="one_to_one")

    def test_flow_records_the_row_change_and_stays_consistent(self):
        a, b = self.tables(); f = SampleFlow(a, "财务表")
        checked_merge(a, b, ["id", "year"], flow=f, left_name="财务", right_name="行业")
        doc = f.as_dict()
        self.assertEqual((doc["startRows"], doc["finalRows"]), (4, 3)); self.assertEqual(check_sample_flow(doc), [])
        self.assertIn("匹配 3", doc["steps"][0]["reason"])
        # 行数增加的合并（多对多）也能如实记账，dropped 为负
        f2 = SampleFlow(a, "x"); checked_merge(a, pd.concat([b, b]), ["id", "year"], relationship="many_to_many", flow=f2)
        self.assertLess(f2.steps[0]["dropped"], 0); self.assertEqual(check_sample_flow(f2.as_dict()), [])

    def test_missing_key_column_and_bad_arguments(self):
        a, b = self.tables()
        with self.assertRaises(EngineError) as e:
            checked_merge(a, b.drop(columns="year"), ["id", "year"]); self.assertEqual(e.exception.code, "DATA_COLUMN_MISSING")
        with self.assertRaises(EngineError):
            checked_merge(a, b, ["id"], relationship="随便")


class TestVariablesAndPeriods(Base):
    def test_magnitude_spread_exposes_unit_mixing(self):
        df = pd.DataFrame({"assets": [123456.0] * 30 + [1.23e9] * 30})  # 万元与元混用：量级跨 5 个数量级
        r = DataChecks().variable(df, "assets", unit="元", min=0)
        self.assertGreaterEqual(r["magnitude_spread"], 4); self.assertEqual(r["below_min"], 0)
        clean = DataChecks().variable(pd.DataFrame({"assets": [1.0e8 * (1 + i / 100) for i in range(40)]}), "assets", unit="元")
        self.assertLessEqual(clean["magnitude_spread"], 1)

    def test_range_allowed_values_and_missing_counts(self):
        df = pd.DataFrame({"lev": [0.2, 1.4, -0.1, None], "typ": ["A", "B", "A", "C"]})
        c = DataChecks(); r = c.variable(df, "lev", min=0, max=1); t = c.variable(df, "typ", allowed=["A"])
        self.assertEqual((r["below_min"], r["above_max"], r["missing"]), (1, 1, 1))
        self.assertEqual((t["not_allowed"], t["not_allowed_examples"]), (2, ["B", "C"]))
        with self.assertRaises(EngineError):
            c.variable(df, "不存在")

    def test_period_mix_shows_half_year_and_quarter_reports(self):
        df = pd.DataFrame({"Accper": ["2020-12-31", "2020-06-30", "2020-12-31", "2021-01-01", "2020-03-31", None, "坏日期"]})
        r = DataChecks().period_mix(df, "Accper")
        self.assertEqual(r["month_day_counts"], {"01-01": 1, "03-31": 1, "06-30": 1, "12-31": 2}); self.assertEqual(r["unparsed_dates"], 1)

    def test_save_is_deterministic_and_checker_catches_inconsistency(self):
        c = DataChecks(); a = pd.DataFrame({"k": [1, 2]}); b = pd.DataFrame({"k": [2, 3]}); checked_merge(a, b, ["k"], checks=c)
        p1 = c.save("a.json").read_bytes(); p2 = c.save("b.json").read_bytes(); self.assertEqual(p1, p2)
        doc = json.loads(p1); self.assertEqual(check_data_checks(doc), [])
        doc["merges"][0]["matched"] += 1
        self.assertNotEqual(check_data_checks(doc), [])
        self.assertNotEqual(check_data_checks({"schema": "x"}), [])


if __name__ == "__main__":
    unittest.main()
