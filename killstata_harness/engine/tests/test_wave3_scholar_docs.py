"""Wave 3 Track C 学者文档流回归测试（D-04/D-05/D-06/D-07）。"""
from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from lxml import etree
import matplotlib

matplotlib.use("Agg")
from matplotlib.backends.backend_pdf import FigureCanvasPdf, PdfPages
from matplotlib.figure import Figure

from killstata_econometrics_engine.live_manuscript import (
    _W,
    export_live_manuscript,
    refresh_live_manuscript,
)
from killstata_econometrics_engine.pdf_replication import extract_pdf_tables
from killstata_econometrics_engine.regtable import (
    build_regression_table,
    render_regression_table,
)
from killstata_econometrics_engine.stata_migrate import analyze_stata_project
from test_result_schema import v2


def _write_pdf_pages(dest: Path, pages: list[list[str]]) -> None:
    with PdfPages(dest) as pdf:
        for lines in pages:
            fig = Figure(figsize=(9.5, 6.0))
            FigureCanvasPdf(fig)
            fig.text(0.05, 0.90, "\n".join(lines), family="DejaVu Sans Mono", fontsize=9.5, va="top", ha="left")
            pdf.savefig(fig)


# ---------------------------------------------------------------------------
# D-04: pdf_replication.py
# ---------------------------------------------------------------------------


def test_pdf_negative_t_stats_not_dropped_and_positive_t_not_stored_as_se(tmp_path: Path) -> None:
    pdf_file = tmp_path / "t_stats.pdf"
    _write_pdf_pages(pdf_file, [[
        "Table 1: Baseline Estimates with t-Statistics",
        "                        (1)          (2)",
        "treat_post          -0.153***     0.042**",
        "                    (-4.93)       (2.33)",
        "firm_size            0.210***     0.195***",
        "                    (5.12)        (4.80)",
        "Observations          1,200        1,150",
        "R-squared             0.312        0.428",
        "Notes: t-statistics in parentheses. *** p<0.01, ** p<0.05, * p<0.10.",
    ]])
    res = extract_pdf_tables({"pdfPath": str(pdf_file)})
    assert res["ok"] is True, res
    assert len(res["tables"]) == 1
    tbl = res["tables"][0]
    assert tbl["parenthesisStat"] == "t"
    rows = {r["variable"]: r["cells"] for r in tbl["rows"]}

    assert rows["treat_post"][0]["estimate"] == -0.153
    assert rows["treat_post"][0]["t"] == -4.93
    assert rows["treat_post"][0]["se"] is None
    assert rows["treat_post"][1]["t"] == 2.33
    assert rows["treat_post"][1]["se"] is None

    # 正 t 值绝不能误存为标准误
    assert rows["firm_size"][0]["t"] == 5.12
    assert rows["firm_size"][0]["se"] is None
    assert rows["firm_size"][1]["t"] == 4.80
    assert rows["firm_size"][1]["se"] is None


def test_pdf_negative_paren_without_notes_infers_t_for_entire_table_and_z_from_notes(tmp_path: Path) -> None:
    # 无表注但出现负括号值 -> 全表判为 t 值，正括号值不误存为 se
    no_note_pdf = tmp_path / "no_note_t.pdf"
    _write_pdf_pages(no_note_pdf, [[
        "Table 2: No Notes Table",
        "                        (1)          (2)",
        "policy              -0.080**     0.050*",
        "                    (-2.31)      (1.82)",
        "scale                0.310***    0.290***",
        "                    (4.15)       (3.90)",
    ]])
    res = extract_pdf_tables({"pdfPath": str(no_note_pdf)})
    assert res["ok"] is True
    tbl = res["tables"][0]
    assert tbl["parenthesisStat"] == "t"
    rows = {r["variable"]: r["cells"] for r in tbl["rows"]}
    assert rows["policy"][0]["t"] == -2.31 and rows["policy"][0]["se"] is None
    assert rows["policy"][1]["t"] == 1.82 and rows["policy"][1]["se"] is None
    assert rows["scale"][0]["t"] == 4.15 and rows["scale"][0]["se"] is None

    # 表注声明 z 值 -> 存入 z 且 se 为 None
    z_pdf = tmp_path / "z_stats.pdf"
    _write_pdf_pages(z_pdf, [[
        "Table 3: Logit Estimates",
        "                        (1)          (2)",
        "treat                0.420***     0.380**",
        "                    (3.15)       (2.41)",
        "Notes: z-statistics in parentheses.",
    ]])
    z_res = extract_pdf_tables({"pdfPath": str(z_pdf)})
    assert z_res["ok"] is True
    z_tbl = z_res["tables"][0]
    assert z_tbl["parenthesisStat"] == "z"
    z_rows = {r["variable"]: r["cells"] for r in z_tbl["rows"]}
    assert z_rows["treat"][0]["z"] == 3.15 and z_rows["treat"][0]["se"] is None


def test_pdf_sparse_table_alignment_summary_row_filtering_and_cross_page_merge(tmp_path: Path) -> None:
    # 稀疏 3 列表 + 汇总统计行过滤
    sparse_pdf = tmp_path / "sparse.pdf"
    _write_pdf_pages(sparse_pdf, [[
        "Table 4: Stepwise Controls",
        "                        (1)           (2)           (3)",
        "treat_post          0.042***      0.051**       0.049**",
        "                    (0.011)       (0.022)       (0.021)",
        "ctrl_a                            0.120*        0.115*",
        "                                  (0.065)       (0.062)",
        "ctrl_b                                         -0.080**",
        "                                                (0.035)",
        "ctrl_mid            0.030                       0.028",
        "                    (0.020)                     (0.019)",
        "F-stat               42.15         38.40         35.12",
        "F                    18.90         17.20         16.50",
        "Pseudo R²            0.125         0.184         0.210",
        "Controls                12            15            18",
        "Firm FE                  2             2             2",
        "Observations         1,200         1,150         1,150",
        "Notes: Standard errors in parentheses.",
    ]])
    res = extract_pdf_tables({"pdfPath": str(sparse_pdf)})
    assert res["ok"] is True
    assert len(res["tables"]) == 1
    tbl = res["tables"][0]
    rows = {r["variable"]: r["cells"] for r in tbl["rows"]}

    # 汇总统计行绝不混入自变量系数列表
    assert set(rows) == {"treat_post", "ctrl_a", "ctrl_b", "ctrl_mid"}
    assert tbl["nobs"] == [1200, 1150, 1150]
    assert tbl["r2"] == [0.125, 0.184, 0.210]

    # 稀疏列绝不左移错位
    assert rows["ctrl_a"][0]["estimate"] is None and rows["ctrl_a"][0]["se"] is None
    assert rows["ctrl_a"][1]["estimate"] == 0.120 and rows["ctrl_a"][1]["se"] == 0.065
    assert rows["ctrl_a"][2]["estimate"] == 0.115 and rows["ctrl_a"][2]["se"] == 0.062

    assert rows["ctrl_b"][0]["estimate"] is None and rows["ctrl_b"][1]["estimate"] is None
    assert rows["ctrl_b"][2]["estimate"] == -0.080 and rows["ctrl_b"][2]["se"] == 0.035

    assert rows["ctrl_mid"][0]["estimate"] == 0.030 and rows["ctrl_mid"][0]["se"] == 0.020
    assert rows["ctrl_mid"][1]["estimate"] is None and rows["ctrl_mid"][1]["se"] is None
    assert rows["ctrl_mid"][2]["estimate"] == 0.028 and rows["ctrl_mid"][2]["se"] == 0.019

    # 跨页续表合并 + 重复表头去重 + 页 2 表注回传页 1 分类
    multi_pdf = tmp_path / "multipage.pdf"
    _write_pdf_pages(multi_pdf, [
        [
            "Table 5: Cross-Page Results",
            "                        (1)          (2)",
            "treat_post           0.042***     0.051**",
            "                    (3.82)       (2.31)",
        ],
        [
            "Table 5 (continued): Cross-Page Results",
            "                        (1)          (2)",
            "treat_post           0.042***     0.051**",
            "                    (3.82)       (2.31)",
            "firm_size           -0.135*      -0.120",
            "                    (-1.90)      (-1.41)",
            "Observations          1,200        1,150",
            "R-squared             0.312        0.428",
            "Notes: t-statistics in parentheses.",
        ],
    ])
    m_res = extract_pdf_tables({"pdfPath": str(multi_pdf)})
    assert m_res["ok"] is True
    assert len(m_res["tables"]) == 1
    mt = m_res["tables"][0]
    assert [r["variable"] for r in mt["rows"]] == ["treat_post", "firm_size"]
    assert mt["parenthesisStat"] == "t"
    assert mt["rows"][0]["cells"][0]["t"] == 3.82 and mt["rows"][0]["cells"][0]["se"] is None
    assert mt["rows"][1]["cells"][0]["t"] == -1.90 and mt["rows"][1]["cells"][0]["se"] is None
    assert mt["nobs"] == [1200, 1150]
    assert mt["r2"] == [0.312, 0.428]


def test_pdf_plain_text_single_space_header_sparse_rows_do_not_tear_coef_and_se() -> None:
    from killstata_econometrics_engine.pdf_replication import _extract_page_tables

    # 3 列单空格纯文本表头 "(1) (2) (3)" 绝不能被误判为宽排版锚点导致系数与 SE 撕裂到不同列
    plain_3col = "\n".join([
        "Table 6: Compact Plain Text 3-Col",
        "(1) (2) (3)",
        "treat_post 0.042*** 0.051** 0.049**",
        "(0.011) (0.022) (0.021)",
        "ctrl_only_in_col1 0.120*",
        "(0.065)",
        "Observations 1,200 1,150 1,150",
        "Notes: Standard errors in parentheses.",
    ])
    tables_3 = _extract_page_tables(plain_3col, 1)
    assert len(tables_3) == 1
    rows_3 = {r["variable"]: r["cells"] for r in tables_3[0]["rows"]}
    assert rows_3["ctrl_only_in_col1"][0]["estimate"] == 0.120
    assert rows_3["ctrl_only_in_col1"][0]["se"] == 0.065
    assert rows_3["ctrl_only_in_col1"][1]["estimate"] is None and rows_3["ctrl_only_in_col1"][1]["se"] is None
    assert rows_3["ctrl_only_in_col1"][2]["estimate"] is None and rows_3["ctrl_only_in_col1"][2]["se"] is None

    # 2 列单空格纯文本稀疏行同样保持系数与 SE 同列对齐
    plain_2col = "\n".join([
        "Table 7: Compact Plain Text 2-Col",
        "(1) (2)",
        "treat 0.100** 0.095**",
        "(0.040) (0.041)",
        "long_variable_name_only_col1 -0.050*",
        "(0.025)",
        "Notes: Standard errors in parentheses.",
    ])
    tables_2 = _extract_page_tables(plain_2col, 1)
    assert len(tables_2) == 1
    rows_2 = {r["variable"]: r["cells"] for r in tables_2[0]["rows"]}
    assert rows_2["long_variable_name_only_col1"][0]["estimate"] == -0.050
    assert rows_2["long_variable_name_only_col1"][0]["se"] == 0.025
    assert rows_2["long_variable_name_only_col1"][1]["estimate"] is None and rows_2["long_variable_name_only_col1"][1]["se"] is None


# ---------------------------------------------------------------------------
# D-05: live_manuscript.py
# ---------------------------------------------------------------------------


def _delivery(did: str, est: float, p: float, sha: str) -> dict:
    return {
        "deliveryId": did,
        "title": "活论文测试",
        "packageSha256": sha,
        "createdAt": "2026-04-01T00:00:00Z",
        "results": [{
            "id": "m1",
            "label": "Model (1)",
            "nobs": 1000,
            "r2": 0.42,
            "coefficients": [
                {"name": "treat", "estimate": est, "se": 0.010, "t": est / 0.010, "p": p},
                {"name": "size", "estimate": 0.200, "se": 0.050, "t": 4.0, "p": 0.001},
            ],
        }],
    }


def test_live_manuscript_docx_footnotes_endnotes_mustache_and_xxe_guard() -> None:
    v1 = _delivery("d1", 0.042, 0.001, "a" * 64)
    v2 = _delivery("d2", -0.015, 0.04, "b" * 64)

    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        '<w:p><w:r><w:t>正文旧值：</w:t></w:r>'
        '<w:sdt><w:sdtPr><w:tag w:val="ks:m1.treat.coef_stars"/></w:sdtPr>'
        '<w:sdtContent><w:r><w:t>0.042***</w:t></w:r></w:sdtContent></w:sdt></w:p>'
        # 手写跨 run（含拼写检查 proofErr）+ 同 run 双槽位 + 未知槽位
        '<w:p><w:r><w:t>手写 {{ks:</w:t></w:r><w:proofErr w:type="spellStart"/>'
        '<w:r><w:t>m1.treat.coef</w:t></w:r><w:proofErr w:type="spellEnd"/>'
        '<w:r><w:t>}} 与 {{ks:m1.size.coef}} 及 {{ks:m9.missing}}。</w:t></w:r></w:p>'
        '</w:body></w:document>'
    )
    footnotes_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:footnote w:id="1"><w:p><w:r><w:t>脚注系数：</w:t></w:r>'
        '<w:sdt><w:sdtPr><w:tag w:val="ks:m1.treat.coef"/></w:sdtPr>'
        '<w:sdtContent><w:r><w:t>\u22120.015</w:t></w:r></w:sdtContent></w:sdt>'
        '<w:r><w:t> 另见 {{ks:m1.nobs}}。</w:t></w:r></w:p></w:footnote>'
        '<w:footnote w:id="2"><w:sdt><w:sdtPr><w:tag w:val="ks:m1.size.coef"/></w:sdtPr><w:sdtContent/></w:sdt></w:footnote>'
        '</w:footnotes>'
    )
    endnotes_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:endnote w:id="1"><w:p><w:r><w:t>尾注系数：</w:t></w:r>'
        '<w:sdt><w:sdtPr><w:tag w:val="ks:m1.treat.coef_stars"/></w:sdtPr>'
        '<w:sdtContent><w:r><w:t>0.042***</w:t></w:r></w:sdtContent></w:sdt></w:p></w:endnote>'
        '</w:endnotes>'
    )
    buf = io.BytesIO()
    with ZipFile(buf, "w", compression=ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
        zf.writestr("word/footnotes.xml", footnotes_xml.encode("utf-8"))
        zf.writestr("word/endnotes.xml", endnotes_xml.encode("utf-8"))

    ref = refresh_live_manuscript({
        "delivery": v2,
        "format": "docx",
        "contentBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
    })
    assert ref["ok"] is True, ref
    assert ref["audit"]["hasSignFlip"] is True
    assert "m9.missing" in ref["audit"]["missingKeys"]

    out_bytes = base64.b64decode(ref["contentBase64"])
    with ZipFile(io.BytesIO(out_bytes), "r") as zf:
        out_doc = zf.read("word/document.xml").decode("utf-8")
        out_fn = zf.read("word/footnotes.xml").decode("utf-8")
        out_en = zf.read("word/endnotes.xml").decode("utf-8")
        fn_root = etree.fromstring(zf.read("word/footnotes.xml"))

    assert "-0.015**" in out_doc and "0.042***" not in out_doc
    assert "-0.015" in out_doc and "0.200" in out_doc
    assert "{{ks:m1.treat.coef}}" not in out_doc
    assert "{{ks:m9.missing}}" in out_doc
    assert "1,000" in out_fn and "{{ks:m1.nobs}}" not in out_fn
    assert "-0.015**" in out_en and "0.042***" not in out_en

    # 块级空 footnote SDT 必须包 <w:p><w:r><w:t>
    fn2 = fn_root.findall(f".//{_W}footnote")[1]
    fn2_content = fn2.find(f".//{_W}sdtContent")
    assert fn2_content is not None and [ch.tag for ch in fn2_content] == [f"{_W}p"]

    # 第二次刷新：首次由 {{ks:...}} 展开出的 SDT 能继续就地更新
    ref2 = refresh_live_manuscript({"delivery": v1, "format": "docx", "contentBase64": ref["contentBase64"]})
    assert ref2["ok"] is True
    assert ref2["audit"]["hasSignFlip"] is True
    with ZipFile(io.BytesIO(base64.b64decode(ref2["contentBase64"])), "r") as zf:
        out_doc2 = zf.read("word/document.xml").decode("utf-8")
    assert "0.042" in out_doc2 and "-0.015" not in out_doc2

    # footnotes.xml 含 XXE 声明必须确定性拒收
    xxe_buf = io.BytesIO()
    with ZipFile(xxe_buf, "w", compression=ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
        zf.writestr("word/footnotes.xml", b'<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:footnotes/>')
    xxe_res = refresh_live_manuscript({"delivery": v2, "format": "docx", "contentBase64": base64.b64encode(xxe_buf.getvalue()).decode("ascii")})
    assert xxe_res["ok"] is False and xxe_res["code"] == "INVALID_DOCX"


def test_live_manuscript_unicode_minus_sign_flip_and_tex_mustache() -> None:
    v_pos = _delivery("d_pos", 0.042, 0.001, "1" * 64)
    v_neg = _delivery("d_neg", -0.015, 0.02, "2" * 64)

    # Unicode 负号 U+2212 -> 正数：必须检出 sign_flip
    md_unicode_neg = "系数：<!-- ks:m1.treat.coef_stars -->\u22120.015**<!-- /ks:m1.treat.coef_stars -->"
    ref_pos = refresh_live_manuscript({
        "delivery": v_pos,
        "format": "md",
        "contentBase64": base64.b64encode(md_unicode_neg.encode("utf-8")).decode("ascii"),
    })
    assert ref_pos["ok"] is True
    assert ref_pos["audit"]["hasSignFlip"] is True
    assert ref_pos["audit"]["changes"][0]["kind"] == "sign_flip"

    # 同为负数（U+2212 vs ASCII '-'）不得误报 sign_flip
    ref_same = refresh_live_manuscript({
        "delivery": v_neg,
        "format": "md",
        "contentBase64": base64.b64encode(md_unicode_neg.encode("utf-8")).decode("ascii"),
    })
    assert ref_same["ok"] is True
    assert ref_same["audit"]["hasSignFlip"] is False

    # LaTeX 手写 {{ks:...}} 槽位与表槽位支持
    raw_tex = "主效应为 {{ks:m1.treat.coef_stars}}，未知 {{ks:m9.bad}}。\n\n{{ks:table.m1}}\n"
    ref_tex = refresh_live_manuscript({
        "delivery": v_pos,
        "format": "tex",
        "contentBase64": base64.b64encode(raw_tex.encode("utf-8")).decode("ascii"),
    })
    assert ref_tex["ok"] is True
    tex_out = base64.b64decode(ref_tex["contentBase64"]).decode("utf-8")
    assert r"\ksval{m1.treat.coef_stars}" in tex_out
    assert r"\ksdef{m1.treat.coef_stars}{0.042***}" in tex_out
    assert "% KS_TABLE_BEGIN:m1" in tex_out
    assert "m9.bad" in ref_tex["audit"]["missingKeys"]
    assert export_live_manuscript({"delivery": v_pos, "format": "tex"})["ok"] is True


# ---------------------------------------------------------------------------
# D-06: regtable.py
# ---------------------------------------------------------------------------


def test_regtable_latex_protects_leading_bracket_and_escapes_r2_and_chi2() -> None:
    rec = v2()
    rec["coefficients"]["names"] = ["[0.012]", "  [t-1]"]
    rec["vcov"]["names"] = ["[0.012]", "  [t-1]"]
    rec["r2"] = 0.612
    rec["r2_within"] = 0.245
    rec["extra"] = {
        "key_stats": [
            {"label": "Pseudo R²", "value": "0.184"},
            {"label": "Wald χ²", "value": "54.21"},
            {"label": "[CI_check]", "value": "OK"},
        ]
    }
    raw = json.dumps(rec, ensure_ascii=False).encode("utf-8")
    model = {"id": "m1", "label": "(1)", "role": "main", "raw": raw}

    for preset in ("ej_zh", "glsj_zh", "default"):
        tbl = build_regression_table([model], preset=preset, uncertainty="ci", sections=[
            {"key": "sec1", "title": "基准回归（R² 与 χ² 汇总）", "modelIds": ["m1"]},
        ])
        tex = render_regression_table(tbl, "tex")
        # 绝不能出现裸 Unicode ² 或 χ
        assert "²" not in tex, tex
        assert "χ" not in tex, tex
        assert r"$R^2$" in tex
        assert r"$\chi^2$" in tex
        # 行首以 [ 开头（含前导空白）必须被 {[} 保护，防止 \\ 误解析为可选行距参数
        for line in tex.splitlines():
            assert not line.lstrip().startswith("["), f"Unprotected leading '[' in LaTeX line: {line!r}"
        assert r"{[}0.012]" in tex
        assert r"  {[}t-1]" in tex
        assert r"{[}CI\_check]" in tex


# ---------------------------------------------------------------------------
# D-07: stata_migrate.py
# ---------------------------------------------------------------------------


def test_stata_migrate_star_comment_with_block_open_prefixes_and_twoway_cluster(tmp_path: Path) -> None:
    proj = tmp_path / "wave3_stata"
    proj.mkdir()
    (proj / "analysis.do").write_text(
        "* --- /* unclosed block opener inside star comment\n"
        "regress y x1, robust // /* unclosed opener inside slash comment\n"
        "eststo: reghdfe y treat ctrl, absorb(city year) vce(cluster city year)\n"
        "eststo m2, title(\"Col (2): Two-way\"): qui: xi: reghdfe y treat i.ind, absorb(firm year) cluster(firm year)\n"
        "qui: ppmlhdfe y_cnt treat, absorb(city) vce(cl city year)\n"
        "eststo clear\n"
        "merge 1:1 city year using \"macro.dta\"\n",
        encoding="utf-8",
    )
    res = analyze_stata_project({"rootDir": str(proj)})
    assert res["ok"] is True, res

    cmds = [c["command"] for c in res["commands"]]
    assert cmds == ["regress", "reghdfe", "reghdfe", "ppmlhdfe"]
    assert [c["line"] for c in res["commands"]] == [2, 3, 4, 5]

    # 双向聚类完整保留两个聚类变量，不再截断为单向
    assert res["commands"][1]["clusters"] == ["city", "year"]
    assert res["commands"][2]["clusters"] == ["firm", "year"]
    assert res["commands"][3]["clusters"] == ["city", "year"]

    skel = res["pythonSkeleton"]
    assert "vcov={'CRV1': 'city + year'}" in skel
    assert "vcov={'CRV1': 'firm + year'}" in skel
    assert "vcov={'CRV1': 'city'}" not in skel

    # merge 1:1 仍完整识别为数据依赖，未被前缀正则误剥
    assert any(d["op"] == "merge" and d["target"] == "macro.dta" for d in res["dataDeps"])
