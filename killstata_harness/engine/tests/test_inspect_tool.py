"""受管只读探查工具 inspect_tool 的离线单测：sample 与 merge-check 正反例。"""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

import numpy as np
import openpyxl
import pandas as pd

from killstata_econometrics_engine.inspect_tool import main as inspect_main
from killstata_econometrics_engine.tables import profile_workbook


def _run_cli(argv: list[str], capsys_buf: list[str] | None = None) -> tuple[int, dict]:
    import io
    from contextlib import redirect_stdout

    buf = io.StringIO()
    with redirect_stdout(buf):
        code = inspect_main(argv)
    out = buf.getvalue().strip()
    if capsys_buf is not None:
        capsys_buf.append(out)
    return code, json.loads(out)


class InspectToolTests(unittest.TestCase):
    def test_sample_csv_and_confirmed_excel_with_leading_zeros(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp) / "inputs"
            inputs.mkdir()
            meta = inputs / ".ks-meta"
            meta.mkdir()

            csv_path = inputs / "panel.csv"
            csv_path.write_text("firm_id,year,y,long_note\n000001,2020,1.5," + ("a" * 150) + "\n000002,2021,2.5,ok\n", encoding="utf-8")

            # Excel with metadata title row and leading-zero string ID
            xlsx_path = inputs / "firms.xlsx"
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "企业表"
            ws.append(["说明：上市公司代码", None, None])
            ws.append(["firm_id", "year", "size"])
            ws.append(["000001", 2020, 10.2])
            ws.append(["000003", 2021, 11.4])
            wb.save(xlsx_path)

            # Unconfirmed Excel must be rejected
            code_unconf, err_unconf = _run_cli(["sample", "--input", str(xlsx_path), "--rows", "5"])
            self.assertEqual(code_unconf, 1)
            self.assertEqual(err_unconf["error"], "READ_SPEC_REQUIRED")

            # Confirm Excel read spec (marking firm_id as text column)
            prof = profile_workbook(xlsx_path)
            (meta / "firms.xlsx.read.json").write_text(
                json.dumps({
                    "sha256": prof["sha256"],
                    "sheet": "企业表",
                    "headerRows": 2,
                    "nameRow": 2,
                    "namesMode": "row",
                    "footerRows": 0,
                    "textColumns": ["firm_id"],
                    "textColumnIndexes": [0],
                    "confirmedBy": "user",
                }),
                encoding="utf-8",
            )

            # Sample CSV with long string clipping
            code_csv, out_csv = _run_cli(["sample", "--input", str(csv_path), "--rows", "1", "--columns", '["firm_id","long_note"]'])
            self.assertEqual(code_csv, 0)
            self.assertEqual(out_csv["schema"], "killstata_inspect_sample")
            self.assertEqual(out_csv["rowsTotal"], 2)
            self.assertEqual(out_csv["colsTotal"], 4)
            self.assertEqual(out_csv["omittedColumns"], 2)
            self.assertEqual(out_csv["sampledRows"], 1)
            self.assertEqual(out_csv["clippedCells"], 1)
            self.assertTrue(out_csv["rows"][0]["long_note"].endswith("…"))

            # Sample confirmed Excel preserves "000001" string
            code_xlsx, out_xlsx = _run_cli(["sample", "--input", str(xlsx_path), "--rows", "5"])
            self.assertEqual(code_xlsx, 0)
            self.assertEqual(out_xlsx["rows"][0]["firm_id"], "000001")
            self.assertEqual(out_xlsx["rows"][1]["year"], 2021)

            # Reject missing column and out-of-bounds rows
            code_missing, err_missing = _run_cli(["sample", "--input", str(csv_path), "--columns", '["nope"]'])
            self.assertEqual(code_missing, 1)
            self.assertEqual(err_missing["error"], "DATA_COLUMN_MISSING")
            code_bounds, err_bounds = _run_cli(["sample", "--input", str(csv_path), "--rows", "21"])
            self.assertEqual(code_bounds, 1)
            self.assertEqual(err_bounds["error"], "INVALID_ARGUMENT")

    def test_merge_check_cardinality_nulls_duplicates_and_dtype_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp) / "inputs"
            inputs.mkdir()
            left = inputs / "left.csv"
            right = inputs / "right.csv"

            left.write_text("id,year,y\n1,2020,10\n1,2021,12\n2,2020,15\n,2020,9\n", encoding="utf-8")
            right.write_text("id,year,z\n1,2020,100\n1,2020,101\n3,2020,200\n", encoding="utf-8")

            code, res = _run_cli([
                "merge-check",
                "--left", str(left),
                "--right", str(right),
                "--left-on", '["id","year"]',
                "--right-on", '["id","year"]',
            ])
            self.assertEqual(code, 0)
            self.assertEqual(res["schema"], "killstata_inspect_merge_check")
            self.assertEqual(res["leftRows"], 4)
            self.assertEqual(res["rightRows"], 3)
            self.assertEqual(res["leftNullKeyRows"], 1)
            self.assertEqual(res["rightNullKeyRows"], 0)
            self.assertEqual(res["leftDistinctKeys"], 3)
            self.assertEqual(res["rightDistinctKeys"], 2)
            self.assertEqual(res["leftDuplicateKeyRows"], 0)
            self.assertEqual(res["rightDuplicateKeyRows"], 1)
            self.assertEqual(res["matchedKeys"], 1)
            self.assertEqual(res["leftOnlyKeys"], 2)
            self.assertEqual(res["rightOnlyKeys"], 1)
            self.assertEqual(res["leftMatchedRows"], 1)
            self.assertEqual(res["rightMatchedRows"], 2)
            self.assertEqual(res["inferredRelationship"], "1:m")
            self.assertEqual(res["dtypeMismatches"], [])
            # Never leaks raw row payloads
            self.assertNotIn("rows", res)

            # dtype mismatch detection: int vs leading-zero string text
            left_text = inputs / "left_text.csv"
            left_text.write_text("code,val\n001,1\n002,2\n", encoding="utf-8")
            right_num = inputs / "right_num.csv"
            right_num.write_text("code,extra\n1,10\n2,20\n", encoding="utf-8")
            code_mm, res_mm = _run_cli([
                "merge-check",
                "--left", str(left_text),
                "--right", str(right_num),
                "--left-on", '["code"]',
                "--right-on", '["code"]',
            ])
            self.assertEqual(code_mm, 0)
            # In CSV read_table preserves leading-zero "001" as text while "1" becomes numeric int64
            self.assertEqual(res_mm["matchedKeys"], 0)
            self.assertEqual(len(res_mm["dtypeMismatches"]), 1)
            self.assertEqual(res_mm["dtypeMismatches"][0]["leftColumn"], "code")

            # Invalid key length mismatch rejected
            code_bad, err_bad = _run_cli([
                "merge-check",
                "--left", str(left),
                "--right", str(right),
                "--left-on", '["id","year"]',
                "--right-on", '["id"]',
            ])
            self.assertEqual(code_bad, 1)
            self.assertEqual(err_bad["error"], "INVALID_ARGUMENT")

    def test_collinearity_exact_identity_vif_no_regression_leakage(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp) / "inputs"
            inputs.mkdir()
            csv_path = inputs / "gf_like.csv"
            # 构造与 gf.xlsx 等价的精确线性恒等式：绿色信贷 = 绿色投资 + 绿色保险 + 绿色债券 + 绿色支持
            rows = ["省份,地区,年份,绿色金融指数,绿色信贷,绿色投资,绿色保险,绿色债券,绿色支持,绿色基金,文本列"]
            import numpy as np
            rng = np.random.default_rng(42)
            for idx in range(40):
                inv = float(rng.uniform(0.01, 0.2))
                ins = float(rng.uniform(0.01, 0.2))
                bond = float(rng.uniform(0.01, 0.2))
                supp = float(rng.uniform(0.01, 0.2))
                credit = inv + ins + bond + supp
                fund = float(rng.uniform(0.01, 0.2))
                # 与绿色基金高度相关 (|r| >= 0.90) 但非精确共线
                idx_val = 0.8 * fund + 0.01 * float(rng.normal())
                if idx == 5:
                    rows.append(f"北京市,东城区,{2000 + idx},{idx_val},{credit},, {ins},{bond},{supp},{fund},txt")
                else:
                    rows.append(f"北京市,东城区,{2000 + idx},{idx_val},{credit},{inv},{ins},{bond},{supp},{fund},txt")
            csv_path.write_text("\n".join(rows) + "\n", encoding="utf-8")

            cols = ["绿色金融指数", "绿色信贷", "绿色投资", "绿色保险", "绿色债券", "绿色支持", "绿色基金"]
            code, res = _run_cli(["collinearity", "--input", str(csv_path), "--columns", json.dumps(cols, ensure_ascii=False)])
            self.assertEqual(code, 0, res)
            self.assertEqual(res["schema"], "killstata_inspect_collinearity")
            self.assertEqual(res["rowsTotal"], 40)
            self.assertEqual(res["completeRows"], 39)
            self.assertEqual(res["droppedMissingRows"], 1)
            self.assertEqual(res["rank"], 6)
            self.assertEqual(res["rawRank"], 6)
            self.assertEqual(res["conditionNumber"], "inf")
            self.assertEqual(res["vif"]["绿色信贷"], "inf")
            self.assertEqual(res["vif"]["绿色投资"], "inf")
            self.assertIsInstance(res["vif"]["绿色基金"], float)
            self.assertTrue(any(
                {p["colA"], p["colB"]} == {"绿色金融指数", "绿色基金"} and abs(p["r"]) >= 0.90
                for p in res["highCorrelations"]
            ))
            # 精准提取恒等式
            self.assertEqual(len(res["linearIdentities"]), 1)
            ident = res["linearIdentities"][0]
            self.assertEqual(ident["equation"], "绿色信贷 = 1 * 绿色投资 + 1 * 绿色保险 + 1 * 绿色债券 + 1 * 绿色支持")
            self.assertLess(ident["maxAbsError"], 1e-12)
            # 严禁返回回归斜率、t 值或 p 值
            raw_json = json.dumps(res, ensure_ascii=False)
            for forbidden in ("pvalue", "p_value", "tstat", "t_stat", "slope", "std_error"):
                self.assertNotIn(forbidden, raw_json.lower())

            # 拒绝非数值列与不足 2 列
            code_txt, err_txt = _run_cli(["collinearity", "--input", str(csv_path), "--columns", '["绿色信贷","文本列"]'])
            self.assertEqual(code_txt, 1)
            self.assertEqual(err_txt["error"], "INVALID_ARGUMENT")
            code_one, err_one = _run_cli(["collinearity", "--input", str(csv_path), "--columns", '["绿色信贷"]'])
            self.assertEqual(code_one, 1)
            self.assertEqual(err_one["error"], "INVALID_ARGUMENT")

    def test_missing_audit_auto_ids_and_row_numbers(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp) / "inputs"
            inputs.mkdir()
            csv_path = inputs / "miss.csv"
            lines = ["省份,地区,年份,y,x"]
            for i in range(25):
                # 第 1..25 行（1-based）：第 2..24 行共 23 行含缺失
                y_val = "" if 1 <= i <= 23 else str(i * 1.0)
                x_val = "" if i in (2, 4) else str(i * 2.0)
                lines.append(f"浙江省,杭州市,{2000 + i},{y_val},{x_val}")
            csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

            code, res = _run_cli(["missing-audit", "--input", str(csv_path)])
            self.assertEqual(code, 0, res)
            self.assertEqual(res["schema"], "killstata_inspect_missing_audit")
            self.assertEqual(res["idColumns"], ["省份", "地区", "年份"])
            self.assertEqual(res["missingByColumn"]["y"], 23)
            self.assertEqual(res["missingByColumn"]["x"], 2)
            self.assertEqual(res["completeRows"], 2)
            self.assertEqual(res["incompleteRows"], 23)
            self.assertTrue(res["sampleTruncated"])
            self.assertEqual(len(res["missingRowSamples"]), 20)
            # 1-based 行号校验：idx=1 对应第 2 行，idx=2 对应第 3 行且同时缺 y 和 x
            self.assertEqual(res["missingRowSamples"][0]["rowNumber"], 2)
            self.assertEqual(res["missingRowSamples"][0]["missingColumns"], ["y"])
            self.assertEqual(res["missingRowSamples"][0]["ids"], {"省份": "浙江省", "地区": "杭州市", "年份": 2001})
            self.assertEqual(res["missingRowSamples"][1]["rowNumber"], 3)
            self.assertEqual(res["missingRowSamples"][1]["missingColumns"], ["y", "x"])

            # 指定 columns 与 idColumns，且拒绝不存在列
            code_sub, res_sub = _run_cli([
                "missing-audit", "--input", str(csv_path), "--columns", '["x"]', "--id-columns", '["年份"]',
            ])
            self.assertEqual(code_sub, 0, res_sub)
            self.assertEqual(res_sub["completeRows"], 23)
            self.assertEqual(res_sub["idColumns"], ["年份"])
            code_bad, err_bad = _run_cli(["missing-audit", "--input", str(csv_path), "--id-columns", '["不存在"]'])
            self.assertEqual(code_bad, 1)
            self.assertEqual(err_bad["error"], "DATA_COLUMN_MISSING")

    def test_panel_coverage_balance_groups_cohorts_and_reversals(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp) / "inputs"
            inputs.mkdir()
            csv_path = inputs / "panel.csv"
            # 3 个城市：A 在 2011 处理无退回；B 在 2011 处理但在 2012 退回 0（1->0 一次）；C 从未处理且缺 2012 年
            csv_path.write_text(
                "city,year,prov,did,continuous\n"
                "A,2010,P1,0,1.2\n"
                "A,2011,P1,1,1.3\n"
                "A,2012,P1,1,1.4\n"
                "B,2010,P1,0,2.1\n"
                "B,2011,P1,1,2.2\n"
                "B,2012,P1,0,2.3\n"
                "C,2010,P2,0,3.1\n"
                "C,2011,P2,0,3.2\n",
                encoding="utf-8",
            )
            code, res = _run_cli([
                "panel-coverage",
                "--input", str(csv_path),
                "--entity-column", "city",
                "--time-column", "year",
                "--group-column", "prov",
                "--treatment-column", "did",
            ])
            self.assertEqual(code, 0, res)
            self.assertEqual(res["schema"], "killstata_inspect_panel_coverage")
            self.assertEqual(res["entityCount"], 3)
            self.assertEqual(res["timeMin"], 2010)
            self.assertEqual(res["timeMax"], 2012)
            self.assertEqual(res["uniquePeriods"], 3)
            self.assertFalse(res["isBalanced"])
            self.assertEqual(res["entitiesWithMissingPeriods"], 1)
            self.assertEqual(res["groupSummary"]["uniqueCount"], 2)
            self.assertEqual(res["groupSummary"]["values"][0], {"value": "P1", "count": 6})
            ts = res["treatmentSummary"]
            self.assertTrue(ts["isBinary01"])
            self.assertEqual(ts["treatedEntities"], 2)
            self.assertEqual(ts["neverTreatedEntities"], 1)
            self.assertEqual(ts["cohortCounts"], {"2011": 2})
            self.assertTrue(ts["hasReversal"])
            self.assertEqual(ts["reversalCount"], 1)
            self.assertEqual(ts["entitiesWithReversal"], 1)

            # 非 0/1 treatmentColumn 诚实标记 isBinary01=False
            code_nb, res_nb = _run_cli([
                "panel-coverage",
                "--input", str(csv_path),
                "--entity-column", "city",
                "--time-column", "year",
                "--treatment-column", "continuous",
            ])
            self.assertEqual(code_nb, 0, res_nb)
            self.assertFalse(res_nb["treatmentSummary"]["isBinary01"])

            # groupColumn 超过 60 个值时截断至 60
            many_path = inputs / "many_groups.csv"
            many_lines = ["id,year,grp"] + [f"{i},2020,G{i:03d}" for i in range(75)]
            many_path.write_text("\n".join(many_lines) + "\n", encoding="utf-8")
            code_g, res_g = _run_cli([
                "panel-coverage",
                "--input", str(many_path),
                "--entity-column", "id",
                "--time-column", "year",
                "--group-column", "grp",
            ])
            self.assertEqual(code_g, 0, res_g)
            self.assertEqual(res_g["groupSummary"]["uniqueCount"], 75)
            self.assertTrue(res_g["groupSummary"]["truncated"])
            self.assertEqual(len(res_g["groupSummary"]["values"]), 60)

            # entity == time 拒绝
            code_same, err_same = _run_cli([
                "panel-coverage", "--input", str(csv_path), "--entity-column", "city", "--time-column", "city",
            ])
            self.assertEqual(code_same, 1)
            self.assertEqual(err_same["error"], "INVALID_ARGUMENT")

    def test_collinearity_large_n_uses_thin_svd_fast_and_exact(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp) / "inputs"
            inputs.mkdir()
            csv_path = inputs / "large_collin.csv"
            rng = np.random.default_rng(7)
            n = 5000
            a = rng.normal(size=n)
            b = rng.normal(size=n)
            c = rng.normal(size=n)
            s = a + b
            pd.DataFrame({"a": a, "b": b, "c": c, "s": s}).to_csv(csv_path, index=False)
            code, res = _run_cli(["collinearity", "--input", str(csv_path), "--columns", json.dumps(["a", "b", "c", "s"])])
            self.assertEqual(code, 0, res)
            self.assertEqual(res["completeRows"], n)
            self.assertEqual(res["rawRank"], 3)
            self.assertEqual(res["rank"], 3)
            self.assertTrue(len(res["linearIdentities"]) >= 1)
            self.assertLess(res["linearIdentities"][0]["maxAbsError"], 1e-12)


if __name__ == "__main__":
    unittest.main()
