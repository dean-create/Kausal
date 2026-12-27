"""live_manuscript.py 回归测试：中文变量稳定键、碰撞规避、块级 SDT、LaTeX 未引用宏与自定义文件名。"""
from __future__ import annotations

import base64
import io
from zipfile import ZIP_DEFLATED, ZipFile

from lxml import etree
import pytest

from killstata_econometrics_engine.live_manuscript import (
    _W,
    _unique_slug,
    build_manuscript_slots,
    export_live_manuscript,
    refresh_live_manuscript,
)


def _zh_delivery(delivery_id: str, coefs: list[dict], sha: str) -> dict:
    return {
        "deliveryId": delivery_id,
        "title": "中文变量活论文测试",
        "packageSha256": sha,
        "createdAt": "2026-03-01T00:00:00Z",
        "results": [
            {
                "id": "m1",
                "label": "主回归 (1)",
                "nobs": 500,
                "r2": 0.35,
                "coefficients": coefs,
            }
        ],
    }


@pytest.mark.parametrize("fmt", ["md", "tex", "docx"])
def test_chinese_variables_insert_middle_control_no_misalignment_or_false_sign_flip(fmt: str) -> None:
    v1 = _zh_delivery(
        "deliv_zh_1",
        [
            {"name": "数字化转型", "estimate": 0.150, "se": 0.030, "t": 5.0, "p": 0.0001},
            {"name": "资产负债率", "estimate": -0.220, "se": 0.040, "t": -5.5, "p": 0.0001},
        ],
        "1" * 64,
    )
    exp = export_live_manuscript({"delivery": v1, "format": fmt})
    assert exp["ok"] is True

    # v2 在中间插入新的中文控制变量“企业规模”，且原有两变量符号和显著性均未反转
    v2 = _zh_delivery(
        "deliv_zh_2",
        [
            {"name": "数字化转型", "estimate": 0.162, "se": 0.031, "t": 5.2, "p": 0.0001},
            {"name": "企业规模", "estimate": 0.880, "se": 0.120, "t": 7.3, "p": 0.0001},
            {"name": "资产负债率", "estimate": -0.215, "se": 0.041, "t": -5.2, "p": 0.0001},
        ],
        "2" * 64,
    )
    ref = refresh_live_manuscript({
        "delivery": v2,
        "format": fmt,
        "contentBase64": exp["contentBase64"],
    })
    assert ref["ok"] is True, ref
    audit = ref["audit"]
    assert audit["hasSignFlip"] is False, audit
    assert audit["hasSignificanceFlip"] is False, audit
    assert audit["missingKeys"] == []

    # 确认槽位键是确定性内容哈希而非位置 v1/v2
    slots_v1 = build_manuscript_slots(v1)
    slots_v2 = build_manuscript_slots(v2)
    assert not any(k.startswith("m1.v1.") or k.startswith("m1.v2.") for k in slots_v1)
    v1_coef_keys = {k for k in slots_v1 if k.endswith(".coef_stars")}
    assert v1_coef_keys.issubset(set(slots_v2))


def test_unique_slug_collision_free_for_special_and_duplicate_names() -> None:
    d = _zh_delivery(
        "deliv_slug",
        [
            {"name": "x", "estimate": 1.0, "se": 0.1, "p": 0.001},
            {"name": "x_3", "estimate": 2.0, "se": 0.1, "p": 0.001},
            {"name": "x*", "estimate": 3.0, "se": 0.1, "p": 0.001},
        ],
        "3" * 64,
    )
    slots = build_manuscript_slots(d)
    coef_vals = sorted(v for k, v in slots.items() if k.endswith(".coef"))
    assert coef_vals == ["1.000", "2.000", "3.000"]

    # 直接验证 _unique_slug 的 while 去重循环：["x", "x_3", "x"] 绝不覆盖已有 "x_3"
    used: set[str] = set()
    keys = [_unique_slug(name, f"v{i + 1}", used, i) for i, name in enumerate(["x", "x_3", "x"])]
    assert len(set(keys)) == 3
    assert keys[0] == "x"
    assert keys[1] == "x_3"
    assert keys[2] not in {"x", "x_3"}


def test_refresh_filename_passthrough_sanitization_and_fallback() -> None:
    v1 = _zh_delivery("deliv_01", [{"name": "treat", "estimate": 0.1, "se": 0.02, "p": 0.01}], "a" * 64)
    exp = export_live_manuscript({"delivery": v1, "format": "md"})
    assert exp["ok"] is True

    # 自定义文件名透传
    r_custom = refresh_live_manuscript({
        "delivery": v1,
        "format": "md",
        "contentBase64": exp["contentBase64"],
        "filename": "my_empirical_draft.md",
    })
    assert r_custom["ok"] is True
    assert r_custom["filename"] == "my_empirical_draft.md"

    # 含路径穿越字符的自定义文件名仅取安全 basename
    r_trav = refresh_live_manuscript({
        "delivery": v1,
        "format": "md",
        "contentBase64": exp["contentBase64"],
        "filename": "../../nested/paper_v2",
    })
    assert r_trav["ok"] is True
    assert r_trav["filename"] == "paper_v2.md"

    # 未传 filename 或非法 filename 时回退到 refreshed-<delivery_id>.<fmt>
    r_default = refresh_live_manuscript({
        "delivery": v1,
        "format": "md",
        "contentBase64": exp["contentBase64"],
    })
    assert r_default["ok"] is True
    assert r_default["filename"] == "refreshed-deliv_01.md"

    r_bad = refresh_live_manuscript({
        "delivery": v1,
        "format": "md",
        "contentBase64": exp["contentBase64"],
        "filename": "../..",
    })
    assert r_bad["ok"] is True
    assert r_bad["filename"] == "refreshed-deliv_01.md"


def test_block_level_empty_sdt_wraps_run_inside_paragraph() -> None:
    v1 = _zh_delivery("deliv_blk", [{"name": "treat", "estimate": 0.25, "se": 0.05, "p": 0.001}], "c" * 64)
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:body>"
        '<w:sdt><w:sdtPr><w:tag w:val="ks:m1.treat.coef_stars"/></w:sdtPr><w:sdtContent/></w:sdt>'
        "</w:body>"
        "</w:document>"
    )
    buf = io.BytesIO()
    with ZipFile(buf, "w", compression=ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))

    ref = refresh_live_manuscript({
        "delivery": v1,
        "format": "docx",
        "contentBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
    })
    assert ref["ok"] is True, ref
    out_bytes = base64.b64decode(ref["contentBase64"])
    with ZipFile(io.BytesIO(out_bytes), "r") as zf:
        root = etree.fromstring(zf.read("word/document.xml"))
    content = root.find(f".//{_W}sdtContent")
    assert content is not None
    # 块级 sdtContent 下必须是 <w:p><w:r><w:t>，绝不能直接挂裸 <w:r>
    direct_children = [ch.tag for ch in content]
    assert direct_children == [f"{_W}p"]
    t_el = content.find(f".//{_W}p/{_W}r/{_W}t")
    assert t_el is not None and t_el.text == "0.250***"


def test_refresh_tex_does_not_count_unreferenced_ksdef_macros() -> None:
    v1 = _zh_delivery(
        "deliv_tex_1",
        [
            {"name": "treat", "estimate": 0.100, "se": 0.020, "t": 5.0, "p": 0.001},
            {"name": "ctrl", "estimate": 0.500, "se": 0.100, "t": 5.0, "p": 0.001},
        ],
        "d" * 64,
    )
    exp = export_live_manuscript({"delivery": v1, "format": "tex"})
    assert exp["ok"] is True
    tex_v1 = base64.b64decode(exp["contentBase64"]).decode("utf-8")
    # 构造仅正文引用 1 个槽位 \ksval{m1.treat.coef_stars} 的极简 TeX 草稿（保留宏区）
    macro_end = tex_v1.index("% KS_MACROS_END") + len("% KS_MACROS_END")
    minimal_tex = tex_v1[:macro_end] + "\n\n仅引用主系数：\\ksval{m1.treat.coef_stars}。\n"

    # v2 中未引用的 ctrl 符号反转，但引用的 treat 数值轻微变化未反转
    v2 = _zh_delivery(
        "deliv_tex_2",
        [
            {"name": "treat", "estimate": 0.115, "se": 0.020, "t": 5.75, "p": 0.001},
            {"name": "ctrl", "estimate": -0.900, "se": 0.100, "t": -9.0, "p": 0.001},
        ],
        "e" * 64,
    )
    ref = refresh_live_manuscript({
        "delivery": v2,
        "format": "tex",
        "contentBase64": base64.b64encode(minimal_tex.encode("utf-8")).decode("ascii"),
    })
    assert ref["ok"] is True, ref
    # 仅 1 个被正文引用的槽位被计入 totalUpdated，且未引用的 ctrl 不会导致误报 hasSignFlip
    assert ref["audit"]["totalUpdated"] == 1
    assert ref["audit"]["hasSignFlip"] is False
    # 但宏区中的 \ksdef 依然完整刷新
    tex_v2 = base64.b64decode(ref["contentBase64"]).decode("utf-8")
    assert r"\ksdef{m1.treat.coef_stars}{0.115***}" in tex_v2
    assert r"\ksdef{m1.ctrl.coef_stars}{-0.900***}" in tex_v2


def test_export_empty_results_returns_user_friendly_chinese_error() -> None:
    empty = {"deliveryId": "deliv_empty", "results": []}
    res = export_live_manuscript({"delivery": empty, "format": "md"})
    assert res["ok"] is False
    assert "delivery.results" not in res["message"]
    assert "回归结果" in res["message"]
