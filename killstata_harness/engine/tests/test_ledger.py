"""研究决定账本与样本流转：合成数据，只验证记账是否如实、衔接是否被强制。"""
import json
import os
import tempfile
import unittest
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")

import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.ledger import SampleFlow, check_sample_flow, record_decision


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = os.getcwd()
        os.chdir(self.tmp.name)

    def tearDown(self):
        os.chdir(self.cwd)
        self.tmp.cleanup()

    def lines(self):
        p = Path("ledger/decisions.jsonl")
        return [json.loads(x) for x in p.read_text(encoding="utf-8").splitlines()] if p.exists() else []


class TestRecordDecision(Base):
    def test_records_fields_and_is_idempotent(self):
        for _ in range(3):  # 脚本重跑
            record_decision("outliers", "ROA 在 1%/99% 分位缩尾", "文献惯例", impact="影响 30 个值")
        rows = self.lines()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0], {"kind": "outliers", "content": "ROA 在 1%/99% 分位缩尾", "basis": "文献惯例", "impact": "影响 30 个值"})

    def test_rejects_unknown_kind_and_empty_text(self):
        with self.assertRaises(EngineError):
            record_decision("随便", "x", "y")
        with self.assertRaises(EngineError):
            record_decision("other", "  ", "y")
        with self.assertRaises(EngineError):
            record_decision("other", "x", "")
        self.assertEqual(self.lines(), [])

    def test_user_quote_is_only_a_claim_not_a_trusted_field(self):
        record_decision("sample_filter", "剔除金融业", "用户要求", user_quote="剔除金融业")
        self.assertEqual(self.lines()[0]["user_quote"], "剔除金融业")
        self.assertNotIn("decided_by", self.lines()[0])  # 引擎不提供“谁决定”的字段，由 Gateway 判定

    def test_text_is_bounded(self):
        record_decision("other", "字" * 5000, "y")
        self.assertLessEqual(len(self.lines()[0]["content"]), 600)


class TestSampleFlow(Base):
    def df(self):
        return pd.DataFrame({"id": [1, 1, 2, 3, 4], "year": [2020, 2020, 2020, 2020, 2020], "typ": ["A", "A", "B", "A", "A"], "roa": [0.1, 0.1, 0.2, None, 0.4]})

    def test_steps_chain_and_save_is_deterministic(self):
        d = self.df()
        f = SampleFlow(d, "CSMAR 原始表", key=["id", "year"])
        self.assertEqual(f.key_check["duplicated_rows"], 2)  # 键重复被记录，而不是被悄悄去重
        d = f.keep(d, d.typ == "A", "只保留合并报表（Typrep=A）")
        d = f.keep(d, d.roa.notna(), "删除 ROA 缺失", kind="missing_handling")
        d = f.note(d, "ROA 乘以 100 转成百分数")
        a = f.save("a.json").read_bytes()
        f2 = SampleFlow(self.df(), "CSMAR 原始表", key=["id", "year"])
        d2 = self.df(); d2 = f2.keep(d2, d2.typ == "A", "只保留合并报表（Typrep=A）"); d2 = f2.keep(d2, d2.roa.notna(), "删除 ROA 缺失", kind="missing_handling"); f2.note(d2, "ROA 乘以 100 转成百分数")
        self.assertEqual(a, f2.save("b.json").read_bytes())  # 无时间戳，重跑逐字节一致
        doc = json.loads(a)
        self.assertEqual((doc["startRows"], doc["finalRows"]), (5, 3))
        self.assertEqual([s["dropped"] for s in doc["steps"]], [1, 1, 0])
        self.assertEqual(check_sample_flow(doc), [])

    def test_each_step_also_becomes_a_decision(self):
        d = self.df(); f = SampleFlow(d, "x"); f.keep(d, d.typ == "A", "只保留合并报表")
        r = self.lines()
        self.assertEqual((r[0]["kind"], r[0]["content"], r[0]["impact"]), ("sample_filter", "只保留合并报表", "5 → 4 行"))

    def test_row_count_changes_outside_the_flow_are_refused(self):
        d = self.df(); f = SampleFlow(d, "x")
        d2 = d.iloc[:3]  # 绕开 flow 自己删了行
        with self.assertRaises(EngineError) as e:
            f.keep(d2, d2.typ == "A", "再筛一次")
        self.assertEqual(e.exception.code, "SAMPLE_FLOW_BROKEN")
        with self.assertRaises(EngineError):
            f.note(d2, "构造变量")

    def test_missing_key_column_is_an_error(self):
        with self.assertRaises(EngineError) as e:
            SampleFlow(self.df(), "x", key=["nope"])
        self.assertEqual(e.exception.code, "DATA_COLUMN_MISSING")

    def test_checker_catches_tampered_or_broken_flows(self):
        good = {"schema": "sample_flow", "version": 1, "name": "x", "startRows": 10, "finalRows": 7, "steps": [
            {"reason": "a", "kind": "sample_filter", "before": 10, "after": 8, "dropped": 2}, {"reason": "b", "kind": "sample_filter", "before": 8, "after": 7, "dropped": 1}]}
        self.assertEqual(check_sample_flow(good), [])
        for name, mutate in {
            "断档（其余数值自洽）": lambda d: (d["steps"][1].update(before=9, after=8, dropped=1), d.__setitem__("finalRows", 8)),
            "dropped 对不上": lambda d: d["steps"][0].__setitem__("dropped", 5),
            "finalRows 对不上": lambda d: d.__setitem__("finalRows", 99),
            "schema 不对": lambda d: d.__setitem__("schema", "other"),
        }.items():
            doc = json.loads(json.dumps(good)); mutate(doc)
            self.assertNotEqual(check_sample_flow(doc), [], name)


if __name__ == "__main__":
    unittest.main()
