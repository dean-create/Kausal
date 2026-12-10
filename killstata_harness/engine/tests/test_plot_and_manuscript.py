"""plot_export 与 live_manuscript 的确定性单测与错误输入拒收测试。"""
from __future__ import annotations

import base64
import io
import json
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile

from docx import Document
import pytest

from killstata_econometrics_engine.live_manuscript import (
    build_manuscript_slots,
    export_live_manuscript,
    refresh_live_manuscript,
)
from killstata_econometrics_engine.plot_export import export_plot_pdf


def _sample_delivery_v1() -> dict:
    return {
        "deliveryId": "deliv_01",
        "title": "基准回归与事件研究",
        "summary": "评估数字化转型（100% 样本）对生产率的影响 & 稳健性。",
        "packageSha256": "a" * 64,
        "createdAt": "2026-01-01T00:00:00Z",
        "results": [
            {
                "id": "m1",
                "label": "基准 TWFE (1)",
                "nobs": 1240,
                "r2": 0.4521,
                "adj_r2": 0.4310,
                "coefficients": [
                    {"name": "treat_post", "estimate": 0.0842, "se": 0.0211, "t": 3.99, "p": 0.0001},
                    {"name": "size_ln", "estimate": 0.1200, "se": 0.0500, "t": 2.40, "p": 0.0164},
                ],
            }
        ],
    }


def _sample_delivery_v2_flipped() -> dict:
    return {
        "deliveryId": "deliv_02",
        "title": "基准回归与事件研究",
        "summary": "更新样本后的估计结果。",
        "packageSha256": "b" * 64,
        "createdAt": "2026-02-01T00:00:00Z",
        "results": [
            {
                "id": "m1",
                "label": "基准 TWFE (1)",
                "nobs": 1180,
                "r2": 0.4105,
                "adj_r2": 0.3902,
                "coefficients": [
                    {"name": "treat_post", "estimate": -0.0510, "se": 0.0190, "t": -2.68, "p": 0.0074},
                    {"name": "size_ln", "estimate": 0.0310, "se": 0.0490, "t": 0.63, "p": 0.5280},
                ],
            }
        ],
    }


def test_export_plot_pdf_forest_and_event_study_and_mono():
    forest = export_plot_pdf({
        "title": "Core Coefficients",
        "subtitle": "TWFE Baseline",
        "xLabel": "Estimate",
        "points": [
            {"label": "treat_post", "estimate": 0.125, "se": 0.032},
            {"label": "size", "estimate": -0.041, "se": 0.018},
        ],
        "style": {"palette": "aer", "ciLevel": 95, "refLine": "dashed", "showValues": True},
    })
    assert forest["ok"] is True
    raw = base64.b64decode(forest["pdfBase64"])
    assert raw.startswith(b"%PDF-")
    assert forest["byteLength"] == len(raw)
    assert forest["filename"] == "Core_Coefficients.pdf"

    event = export_plot_pdf({
        "title": "事件研究动态效应",
        "xLabel": "相对政策年份",
        "yLabel": "处理效应",
        "points": [
            {"label": "t-2", "estimate": 0.01, "se": 0.02, "period": -2},
            {"label": "t-1", "estimate": 0.0, "se": 0.0, "isRef": True, "period": -1},
            {"label": "t0", "estimate": 0.06, "se": 0.02, "period": 0},
            {"label": "t+1", "estimate": 0.09, "se": 0.025, "period": 1},
        ],
        "style": {"palette": "mono_print", "ciLevel": 99, "refLine": "solid", "refValue": 0.0},
    })
    assert event["ok"] is True
    assert base64.b64decode(event["pdfBase64"]).startswith(b"%PDF-")


@pytest.mark.parametrize(
    "payload",
    [
        {"title": "", "points": [{"label": "a", "estimate": 0.1, "se": 0.1}]},
        {"title": "t", "points": []},
        {"title": "t", "points": [{"label": "a", "estimate": float("nan"), "se": 0.1}]},
        {"title": "t", "points": [{"label": "a", "estimate": float("inf"), "se": 0.1}]},
        {"title": "t", "points": [{"label": "a", "estimate": 0.1, "se": -0.01}]},
        {"title": "t", "points": [{"label": "a", "estimate": True, "se": 0.1}]},
        {"title": "t", "points": [{"label": "a", "estimate": 0.1, "se": 0.1}], "style": {"palette": "neon_rainbow"}},
        {"title": "t", "points": [{"label": "a", "estimate": 0.1, "se": 0.1}], "style": {"ciLevel": 92}},
        {"title": "t", "points": [{"label": "a", "estimate": 0.1, "se": 0.1}], "style": {"refLine": "zigzag"}},
        {"title": "t", "points": [{"label": f"x{i}", "estimate": 0.1, "se": 0.1} for i in range(501)]},
    ],
)
def test_export_plot_pdf_rejects_invalid_inputs(payload: dict):
    res = export_plot_pdf(payload)
    assert res["ok"] is False
    assert res["code"] == "INVALID_PLOT_INPUT"


def test_plot_export_cli_stdin_stdout():
    req = json.dumps({
        "op": "export_plot_pdf",
        "params": {
            "title": "CLI Plot",
            "points": [{"label": "x1", "estimate": 0.2, "se": 0.05}],
            "style": {"palette": "indigo", "ciLevel": 90, "refLine": "none"},
        },
    })
    proc = subprocess.run(
        [sys.executable, "-m", "killstata_econometrics_engine.plot_export"],
        input=req,
        text=True,
        capture_output=True,
        check=True,
    )
    out = json.loads(proc.stdout)
    assert out["ok"] is True
    assert base64.b64decode(out["pdfBase64"]).startswith(b"%PDF-")


def test_manuscript_md_roundtrip_mustache_and_audit():
    v1 = _sample_delivery_v1()
    v2 = _sample_delivery_v2_flipped()
    slots = build_manuscript_slots(v1)
    assert slots["m1.treat_post.coef_stars"] == "0.084***"
    assert slots["m1.treat_post.direction_zh"] == "正向且在 1% 水平上显著"
    assert slots["m1.nobs"] == "1,240"

    exp = export_live_manuscript({"delivery": v1, "format": "md"})
    assert exp["ok"] is True
    md_v1 = base64.b64decode(exp["contentBase64"]).decode("utf-8")
    edited = md_v1 + "\n手写讨论段落：未绑定正文保持原样，首次展开 {{ks:m1.treat_post.coef}} 与未知 {{ks:m9.unknown}}。\n"
    ref = refresh_live_manuscript({
        "delivery": v2,
        "format": "md",
        "contentBase64": base64.b64encode(edited.encode("utf-8")).decode("ascii"),
    })
    assert ref["ok"] is True
    md_v2 = base64.b64decode(ref["contentBase64"]).decode("utf-8")
    assert "手写讨论段落：未绑定正文保持原样" in md_v2
    assert "<!-- ks:m1.treat_post.coef -->-0.051<!-- /ks:m1.treat_post.coef -->" in md_v2
    assert "<!-- ks:m1.treat_post.coef_stars -->-0.051***<!-- /ks:m1.treat_post.coef_stars -->" in md_v2
    assert "负向且在 1% 水平上显著" in md_v2
    assert "正向但不显著" in md_v2
    audit = ref["audit"]
    assert audit["hasSignFlip"] is True
    assert audit["hasSignificanceFlip"] is True
    assert audit["oldPackageSha256"] == "a" * 64
    assert audit["newPackageSha256"] == "b" * 64
    assert "m9.unknown" in audit["missingKeys"]
    kinds = {c["key"]: c["kind"] for c in audit["changes"]}
    assert kinds["m1.treat_post.coef_stars"] == "sign_flip"
    assert kinds["m1.size_ln.coef_stars"] == "significance_flip"


def test_manuscript_tex_roundtrip_preserves_body_and_escapes_special_chars():
    v1 = _sample_delivery_v1()
    v1["deliveryId"] = r"id_100%&$#{}~^\end"
    exp = export_live_manuscript({"delivery": v1, "format": "tex"})
    assert exp["ok"] is True
    tex_v1 = base64.b64decode(exp["contentBase64"]).decode("utf-8")
    assert r"id\_100\%\&\$\#\{\}\textasciitilde{}\textasciicircum{}\textbackslash{}end" in tex_v1
    marker = "% USER_PROSE_KEEP\n手写 LaTeX 推导：$y_{it} = \\alpha_i + \\lambda_t + \\beta D_{it} + \\varepsilon_{it}$。\n"
    tex_edited = tex_v1.replace(r"\subsection*", marker + r"\subsection*", 1)

    v2 = _sample_delivery_v2_flipped()
    ref = refresh_live_manuscript({
        "delivery": v2,
        "format": "tex",
        "contentBase64": base64.b64encode(tex_edited.encode("utf-8")).decode("ascii"),
    })
    assert ref["ok"] is True
    tex_v2 = base64.b64decode(ref["contentBase64"]).decode("utf-8")
    assert marker in tex_v2
    assert r"\ksdef{m1.treat_post.coef_stars}{-0.051***}" in tex_v2
    assert ref["audit"]["hasSignFlip"] is True
    assert ref["audit"]["hasSignificanceFlip"] is True


def test_manuscript_docx_roundtrip_preserves_handwritten_chinese_and_xml_safety():
    v1 = _sample_delivery_v1()
    v1["results"][0]["coefficients"][0]["name"] = "treat_<xml>&\"'1"
    exp = export_live_manuscript({"delivery": v1, "format": "docx"})
    assert exp["ok"] is True
    docx_v1 = base64.b64decode(exp["contentBase64"])
    assert docx_v1.startswith(b"PK\x03\x04")

    # 模拟用户在 Word 中新增非槽位手写中文段落
    doc = Document(io.BytesIO(docx_v1))
    handwritten = "这是作者后来在 Word 中手写的中文机制分析：政策效应主要通过融资约束缓解实现。"
    doc.add_paragraph(handwritten)
    edited_buf = io.BytesIO()
    doc.save(edited_buf)

    v2 = _sample_delivery_v2_flipped()
    v2["results"][0]["coefficients"][0]["name"] = "treat_<xml>&\"'1"
    ref = refresh_live_manuscript({
        "delivery": v2,
        "format": "docx",
        "contentBase64": base64.b64encode(edited_buf.getvalue()).decode("ascii"),
    })
    assert ref["ok"] is True
    docx_v2 = base64.b64decode(ref["contentBase64"])
    with ZipFile(io.BytesIO(docx_v2), "r") as zf:
        xml_text = zf.read("word/document.xml").decode("utf-8")
    assert handwritten in xml_text
    assert "-0.051***" in xml_text
    assert "0.084***" not in xml_text
    assert "1,180" in xml_text
    assert "treat_&lt;xml&gt;&amp;" in xml_text
    assert ref["audit"]["hasSignFlip"] is True
    assert ref["audit"]["hasSignificanceFlip"] is True
    assert ref["audit"]["totalUpdated"] > 0


def test_manuscript_rejects_invalid_format_b64_and_corrupt_or_xxe_docx():
    v1 = _sample_delivery_v1()
    assert export_live_manuscript({"delivery": v1, "format": "rtf"})["ok"] is False
    assert refresh_live_manuscript({"delivery": v1, "format": "md", "contentBase64": "!!!not-b64!!!"})["ok"] is False
    corrupt = base64.b64encode(b"not a zip file").decode("ascii")
    res_corrupt = refresh_live_manuscript({"delivery": v1, "format": "docx", "contentBase64": corrupt})
    assert res_corrupt["ok"] is False
    assert res_corrupt["code"] == "INVALID_DOCX"

    xxe_buf = io.BytesIO()
    with ZipFile(xxe_buf, "w", compression=ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document/>')
    res_xxe = refresh_live_manuscript({
        "delivery": v1,
        "format": "docx",
        "contentBase64": base64.b64encode(xxe_buf.getvalue()).decode("ascii"),
    })
    assert res_xxe["ok"] is False
    assert res_xxe["code"] == "INVALID_DOCX"

    # UTF-16 / UTF-32（含 BOM 与无 BOM 大小端）XXE 均须被确定性拒收
    for enc in ("utf-16", "utf-16-le", "utf-16-be", "utf-32", "utf-32-le", "utf-32-be"):
        enc_buf = io.BytesIO()
        with ZipFile(enc_buf, "w", compression=ZIP_DEFLATED) as zf:
            zf.writestr(
                "word/document.xml",
                '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document/>'.encode(enc),
            )
        res_enc = refresh_live_manuscript({
            "delivery": v1,
            "format": "docx",
            "contentBase64": base64.b64encode(enc_buf.getvalue()).decode("ascii"),
        })
        assert res_enc["ok"] is False, enc
        assert res_enc["code"] == "INVALID_DOCX", enc

    # Markdown 单遍替换：槽位值字面量包含 {{ks:...}} 时不得触发二次展开
    from killstata_econometrics_engine.live_manuscript import _refresh_md

    md_out, md_audit = _refresh_md(
        "前 <!-- ks:a -->old<!-- /ks:a --> 与 {{ks:b}} 后",
        {"a": "literal {{ks:b}}", "b": "EXPANDED"},
        {"a": "A", "b": "B"},
    )
    assert "<!-- ks:a -->literal {{ks:b}}<!-- /ks:a -->" in md_out
    assert "<!-- ks:b -->EXPANDED<!-- /ks:b -->" in md_out
    assert md_audit["totalUpdated"] == 2
