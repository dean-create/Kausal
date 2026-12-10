"""stata_migrate 与 pdf_replication 的确定性单测与安全边界测试。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import matplotlib

matplotlib.use("Agg")
from matplotlib.backends.backend_pdf import FigureCanvasPdf
from matplotlib.figure import Figure
from pypdf import PdfWriter

from killstata_econometrics_engine.pdf_replication import (
    compare_replication_table,
    extract_pdf_tables,
)
from killstata_econometrics_engine.stata_migrate import (
    analyze_stata_project,
    compare_stata_python,
)


def _make_regression_table_pdf(dest: Path) -> None:
    lines = [
        "Table 1: Baseline Difference-in-Differences Estimates",
        "                        (1)          (2)",
        "treat_post          0.042***     0.051**",
        "                    (0.011)      (0.022)",
        "firm_size           -0.135*      -0.120",
        "                    (0.071)      (0.085)",
        "Observations          1,200        1,150",
        "R-squared             0.312        0.428",
        "Notes: Clustered standard errors in parentheses. *** p<0.01, ** p<0.05, * p<0.10.",
    ]
    fig = Figure(figsize=(8.5, 5.5))
    canvas = FigureCanvasPdf(fig)
    fig.text(
        0.08,
        0.85,
        "\n".join(lines),
        family="DejaVu Sans Mono",
        fontsize=10,
        va="top",
        ha="left",
    )
    with open(dest, "wb") as fh:
        canvas.print_pdf(fh)


def test_analyze_stata_project_graph_cycle_continuation_caveats_and_symlink(tmp_path: Path):
    proj = tmp_path / "stata_proj"
    proj.mkdir()
    outside = tmp_path / "secret.do"
    outside.write_text("reghdfe secret_y secret_x, absorb(id)\n", encoding="utf-8")

    (proj / "main.do").write_text(
        """
* 行首注释：reghdfe fake_y fake_x, absorb(id)
/* 跨行块注释
   do fake_missing.do
*/
global root_dir "data/raw"
local controls "size lev roa"
use "panel.dta", clear // 行内注释
merge 1:1 id year using "controls.dta"
save "clean_panel.dta", replace
export delimited "clean_panel.csv", replace
qui reghdfe y treat /// 续行注释
    size lev, ///
    absorb(id year) vce(cluster id)
csdid y [pw=w], ivar(id) time(year) gvar(first_treat)
esttab m1 using "table1.rtf", replace
do sub/step1.do
""",
        encoding="utf-8",
    )
    sub = proj / "sub"
    sub.mkdir()
    (sub / "step1.do").write_text(
        """
include ../main.do
regress y treat size, robust
""",
        encoding="utf-8",
    )
    os.symlink(outside, proj / "evil_link.do")

    res = analyze_stata_project({"rootDir": str(proj)})
    assert res["ok"] is True
    assert res["files"] == ["main.do", "sub/step1.do"]
    assert "evil_link.do" in res["rejectedSymlinks"]
    assert "secret_y" not in res["pythonSkeleton"]
    assert res["hasCycle"] is True
    assert any("main.do" in cyc and "sub/step1.do" in cyc for cyc in res["cycles"])

    macro_names = {(m["scope"], m["name"]) for m in res["macros"]}
    assert ("global", "root_dir") in macro_names
    assert ("local", "controls") in macro_names
    dep_ops = {(d["op"], d["target"]) for d in res["dataDeps"]}
    assert ("save", "clean_panel.dta") in dep_ops
    assert ("export delimited", "clean_panel.csv") in dep_ops

    data_ops = {(d["op"], d["target"]) for d in res["dataDeps"]}
    assert ("use", "panel.dta") in data_ops
    assert ("merge", "controls.dta") in data_ops

    cmds = [c["command"] for c in res["commands"]]
    assert "reghdfe" in cmds
    assert "csdid" in cmds
    assert "regress" in cmds
    assert "esttab" in cmds
    assert not any("fake_y" in c["raw"] for c in res["commands"])

    reghdfe_cmd = next(c for c in res["commands"] if c["command"] == "reghdfe")
    assert "size lev" in reghdfe_cmd["raw"]
    assert "absorb(id year)" in reghdfe_cmd["raw"]

    warn_codes = {w["code"] for w in res["warnings"]}
    assert "REGHDFE_SSC" in warn_codes
    assert "CSDID_BSTRAP_WEIGHT" in warn_codes
    assert "ROBUST_HC1_VS_HC0" in warn_codes
    csdid_warn = next(w for w in res["warnings"] if w["code"] == "CSDID_BSTRAP_WEIGHT")
    assert csdid_warn["severity"] == "high"
    assert "main.do:" in res["pythonSkeleton"]
    assert "kausal_stata" in res["agentPrompt"]

    # 符号链接根目录与不存在目录直接拒收
    unweighted = tmp_path / "unweighted_csdid"
    unweighted.mkdir()
    (unweighted / "run.do").write_text("csdid y, ivar(id) time(year) gvar(g)\n", encoding="utf-8")
    uw_res = analyze_stata_project({"rootDir": str(unweighted)})
    assert uw_res["ok"] is True
    assert len([w for w in uw_res["warnings"] if w["command"] == "csdid"]) == 1

    link_dir = tmp_path / "proj_link"
    os.symlink(proj, link_dir)
    assert analyze_stata_project({"rootDir": str(link_dir)})["code"] == "SYMLINK_REJECTED"
    assert analyze_stata_project({"rootDir": str(tmp_path / "missing_dir")})["code"] == "ROOT_DIR_NOT_FOUND"


def test_compare_stata_python_statuses_and_validation():
    res = compare_stata_python({
        "tol": 1e-8,
        "stataRows": [
            {"name": "Treat_Post ", "estimate": 0.123456789, "se": 0.01},
            {"name": "size", "estimate": 0.500, "se": 0.05},
            {"name": "lev", "estimate": 0.200, "se": 0.04},
            {"name": "big_gap", "estimate": 0.200},
            {"name": "only_stata", "estimate": 0.100},
        ],
        "pythonRows": [
            {"name": "treat_post", "estimate": 0.123456788, "se": 0.01},
            {"name": "size", "estimate": 0.503, "se": 0.051},
            {"name": "lev", "estimate": -0.001, "se": 0.04},
            {"name": "big_gap", "estimate": 0.250},
            {"name": "only_py", "estimate": 0.300},
        ],
    })
    assert res["ok"] is True
    by_name = {r["name"].lower(): r["status"] for r in res["rows"]}
    assert by_name["treat_post"] == "green"
    assert by_name["size"] == "yellow"
    assert by_name["lev"] == "red"
    assert by_name["big_gap"] == "red"
    assert by_name["only_stata"] == "missing"
    assert by_name["only_py"] == "missing"
    assert res["summary"] == {"total": 6, "green": 1, "yellow": 1, "red": 2, "missing": 2}
    assert compare_stata_python({"stataRows": [], "pythonRows": [], "tol": -1})["ok"] is False


def test_pdf_replication_extract_compare_and_scan_rejection(tmp_path: Path):
    pdf_file = tmp_path / "paper_table.pdf"
    _make_regression_table_pdf(pdf_file)

    extracted = extract_pdf_tables({"pdfPath": str(pdf_file)})
    assert extracted["ok"] is True
    assert extracted["pageCount"] == 1
    assert len(extracted["tables"]) == 1
    table = extracted["tables"][0]
    assert table["columns"] == ["(1)", "(2)"]
    assert "Table 1" in table["title"]
    row_map = {r["variable"]: r["cells"] for r in table["rows"]}
    assert "treat_post" in row_map
    assert row_map["treat_post"][0]["estimate"] == 0.042
    assert row_map["treat_post"][0]["stars"] == "***"
    assert row_map["treat_post"][0]["se"] == 0.011
    assert row_map["firm_size"][0]["estimate"] == -0.135
    assert table["nobs"] == [1200, 1150]
    assert table["r2"] == [0.312, 0.428]

    cmp_res = compare_replication_table({
        "targetTable": table,
        "deliveryColumns": [
            {
                "columnIndex": 0,
                "deliveryId": "d1",
                "nobs": 1200,
                "coefficients": [
                    {"name": "treat_post", "estimate": 0.0424, "p": 0.001},
                    {"name": "firm_size", "estimate": 0.080, "p": 0.04},
                ],
            },
            {
                "columnIndex": 1,
                "deliveryId": "d2",
                "nobs": 1142,
                "coefficients": [
                    {"name": "treat_post", "estimate": 0.055, "p": 0.02},
                ],
            },
        ],
    })
    assert cmp_res["ok"] is True
    statuses = {r["variable"]: [c["status"] for c in r["cells"]] for r in cmp_res["rows"]}
    assert statuses["treat_post"] == ["green", "yellow"]
    assert statuses["firm_size"] == ["red", "missing"]
    assert cmp_res["summary"]["nobsMismatchCount"] == 1
    assert cmp_res["nobsDiffs"][1]["diff"] == -8
    assert "Table 1" in cmp_res["agentPrompt"]

    # 无文本层空白 PDF -> 确定性拒收 SCAN_PDF_UNSUPPORTED
    blank_pdf = tmp_path / "scan_blank.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    with open(blank_pdf, "wb") as fh:
        writer.write(fh)
    scan_res = extract_pdf_tables({"pdfPath": str(blank_pdf)})
    assert scan_res["ok"] is False
    assert scan_res["code"] == "SCAN_PDF_UNSUPPORTED"

    # 非 PDF 文件头与 symlink PDF 拒收
    fake_pdf = tmp_path / "fake.pdf"
    fake_pdf.write_text("NOT A PDF", encoding="utf-8")
    assert extract_pdf_tables({"pdfPath": str(fake_pdf)})["code"] == "INVALID_PDF"
    link_pdf = tmp_path / "link.pdf"
    os.symlink(pdf_file, link_pdf)
    assert extract_pdf_tables({"pdfPath": str(link_pdf)})["code"] == "SYMLINK_REJECTED"


def test_pdf_replication_cli_invalid_op():
    proc = subprocess.run(
        [sys.executable, "-m", "killstata_econometrics_engine.pdf_replication"],
        input=json.dumps({"op": "unknown_op", "params": {}}),
        text=True,
        capture_output=True,
        check=True,
    )
    out = json.loads(proc.stdout)
    assert out["ok"] is False
    assert out["code"] == "UNKNOWN_OP"
