"""活论文草稿（Markdown / LaTeX / Word OOXML SDT）导出与无损就地刷新引擎。"""
from __future__ import annotations

import base64, io, json, re, sys
from collections import Counter
from copy import deepcopy
from datetime import datetime
from typing import Any
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile, ZipInfo
from .live_manuscript_table1 import (
    _decode_b64,
    _direction_zh,
    _escape_latex,
    _fmt_int,
    _fmt_num,
    _has_forbidden_xml_decl,
    _opt_num,
    _sanitize_refresh_filename,
    _stars,
    _unescape_latex,
    _unique_slug,
    _xml_safe,
    build_slot_catalog,
    build_table1_slots_and_labels,
    normalize_table1,
    render_table1_md_section,
    render_table1_tex_section,
    table1_rows_grid,
    tex_table1,
)
from .regtable_office import _fixed_zip

__all__ = ["build_manuscript_slots", "export_live_manuscript", "list_manuscript_slots", "refresh_live_manuscript"]

_MIME_TYPES = {"md": "text/markdown; charset=utf-8", "tex": "application/x-tex; charset=utf-8", "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"}
_FIXED_TIME, _MAX_DOCX_UNCOMPRESSED, _MAX_DOCX_MEMBERS = datetime(2000, 1, 1), 64 * 1024 * 1024, 4096
_MUSTACHE_RE = re.compile(r"\{\{ks:([A-Za-z0-9_.-]+)\}\}")
_MD_ANY_SLOT_RE = re.compile(r"<!--\s*ks:([A-Za-z0-9_.-]+)\s*-->([\s\S]*?)<!--\s*/ks:\1\s*-->|\{\{ks:([A-Za-z0-9_.-]+)\}\}")
_TEX_MACROS_RE = re.compile(r"(% KS_MACROS_BEGIN\r?\n)([\s\S]*?)(% KS_MACROS_END)")
_TEX_DEF_LINE_RE = re.compile(r"^\\ksdef\{([A-Za-z0-9_.-]+)\}\{(.*)\}$")
_TEX_VAL_RE = re.compile(r"\\ksval\{([A-Za-z0-9_.-]+)\}")
_TEX_TABLE_RE = re.compile(r"(% KS_TABLE_BEGIN:([A-Za-z0-9_-]+)\r?\n)([\s\S]*?)(% KS_TABLE_END:\2)")
_NUM_STARS_RE = re.compile(r"^\s*([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+))\s*(\*{0,3})\s*$")
_DOCX_XML_PARTS = ("word/document.xml", "word/footnotes.xml", "word/endnotes.xml")
_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_SPACE_ATTR = "{http://www.w3.org/XML/1998/namespace}space"

def _err(code: str, message: str) -> dict[str, Any]: return {"ok": False, "code": code, "message": message}
def _normalize_coefficients(raw: Any) -> list[dict[str, Any]] | None:
    if isinstance(raw, dict) and isinstance(raw.get("names"), list) and isinstance(raw.get("estimate"), list):
        names, ests = raw["names"], raw["estimate"]
        if len(names) != len(ests):
            return None
        ses, ts, ps = raw.get("std_error") or raw.get("se") or [], raw.get("t") or [], raw.get("p") or []
        raw = [{"name": n, "estimate": e, "se": ses[i] if i < len(ses) else None, "t": ts[i] if i < len(ts) else None, "p": ps[i] if i < len(ps) else None} for i, (n, e) in enumerate(zip(names, ests))]
    if not isinstance(raw, list):
        return None
    items, used = [], set()
    for idx, row in enumerate(raw):
        if not isinstance(row, dict):
            return None
        name, est = _xml_safe(str(row.get("name", "")).strip()), _opt_num(row.get("estimate"))
        if not name or est is None:
            return None
        se = _opt_num(row.get("se") if "se" in row else row.get("std_error"))
        items.append({"name": name, "key": _unique_slug(name, f"v{idx + 1}", used, idx), "est": est, "se": se, "t": _opt_num(row.get("t")), "p": _opt_num(row.get("p"))})
    return items
def _normalize_delivery(delivery: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(delivery, dict):
        return None, "delivery 必须是 JSON 对象。"
    delivery_id, raw_results = _xml_safe(str(delivery.get("deliveryId", "")).strip()), delivery.get("results")
    if not delivery_id:
        return None, "delivery.deliveryId 不能为空。"
    t1_norm, t1_err = normalize_table1(delivery.get("table1"))
    if t1_err:
        return None, t1_err
    if not isinstance(raw_results, list) or (not raw_results and t1_norm is None):
        return None, "delivery.results 必须是非空数组。"
    used_mids, models = set(), []
    for idx, res in enumerate(raw_results):
        if not isinstance(res, dict):
            return None, f"delivery.results[{idx}] 必须是对象。"
        mid, coefs = _unique_slug(res.get("id") or res.get("label"), f"m{idx + 1}", used_mids, idx), _normalize_coefficients(res.get("coefficients"))
        if coefs is None:
            return None, f"delivery.results[{idx}].coefficients 格式无效或含非有限数值。"
        models.append({"id": mid, "label": _xml_safe(str(res.get("label") or res.get("id") or mid).strip()), "nobs": _opt_num(res.get("nobs")), "r2": _opt_num(res.get("r2")), "adj_r2": _opt_num(res.get("adj_r2")), "coefficients": coefs})
    return {"deliveryId": delivery_id, "models": models, "table1": t1_norm, **{k: _xml_safe(str(delivery.get(k) or "").strip()) for k in ("title", "summary", "packageSha256", "createdAt")}}, None

def _table_rows(model: dict[str, Any], decimals: int, language: str) -> tuple[list[list[str]], int]:
    zh, rows = language == "zh", [["变量" if language == "zh" else "Variable", model["label"]]]
    for c in model["coefficients"]:
        rows.append([c["name"], f"{_fmt_num(c['est'], decimals)}{_stars(c['p'])}"])
        if c["se"] is not None:
            rows.append(["", f"({_fmt_num(c['se'], decimals)})"])
    stat_start = len(rows)
    rows.extend([["观测值数 (N)" if zh else "Observations", _fmt_int(model["nobs"])], ["R²", _fmt_num(model["r2"], decimals)]])
    if model["adj_r2"] is not None:
        rows.append(["调整后 R²" if zh else "Adjusted R²", _fmt_num(model["adj_r2"], decimals)])
    return rows, stat_start
def _md_table(model: dict[str, Any], decimals: int, language: str) -> str:
    rows, _ = _table_rows(model, decimals, language)
    f = lambda r: f"| {r[0].replace('|', r'\|')} | {r[1].replace('|', r'\|')} |"  # noqa: E731
    return "\n".join([f(rows[0]), "| :--- | :---: |", *(f(r) for r in rows[1:])])
def _tex_table(model: dict[str, Any], decimals: int, language: str) -> str:
    rows, stat_start = _table_rows(model, decimals, language)
    lines = [r"\begin{tabular}{lc}", r"\hline\hline", f"{_escape_latex(rows[0][0])} & {_escape_latex(rows[0][1])} \\\\", r"\hline"]
    for idx, (left, right) in enumerate(rows[1:], start=1):
        lines.extend(([r"\hline"] if idx == stat_start else []) + [f"{_escape_latex(left)} & {_escape_latex(right)} \\\\"])
    return "\n".join([*lines, r"\hline\hline", r"\end{tabular}"])
def _build_slots_and_labels(norm: dict[str, Any], language: str, decimals: int) -> tuple[dict[str, str], dict[str, str]]:
    zh = language == "zh"
    slots = {"meta.delivery_id": norm["deliveryId"], "meta.package_sha256": norm["packageSha256"], "meta.updated_at": norm["createdAt"]}
    labels = {"meta.delivery_id": "交付编号" if zh else "Delivery ID", "meta.package_sha256": "复现包 SHA-256" if zh else "Package SHA-256", "meta.updated_at": "更新时间" if zh else "Updated at"}
    for m in norm["models"]:
        mid = m["id"]
        slots[f"{mid}.nobs"], labels[f"{mid}.nobs"] = _fmt_int(m["nobs"]), f"{m['label']} · N"
        slots[f"{mid}.r2"], labels[f"{mid}.r2"] = _fmt_num(m["r2"], decimals), f"{m['label']} · R²"
        if m["adj_r2"] is not None:
            slots[f"{mid}.adj_r2"], labels[f"{mid}.adj_r2"] = _fmt_num(m["adj_r2"], decimals), f"{m['label']} · Adj. R²"
        for c in m["coefficients"]:
            pref, coef_s, st = f"{mid}.{c['key']}", _fmt_num(c["est"], decimals), _stars(c["p"])
            for suf, val in (("coef", coef_s), ("se", _fmt_num(c["se"], decimals)), ("t", _fmt_num(c["t"], decimals)), ("p", _fmt_num(c["p"], decimals)), ("stars", st), ("coef_stars", f"{coef_s}{st}"), ("direction_zh", _direction_zh(c["est"], c["p"]))):
                slots[f"{pref}.{suf}"], labels[f"{pref}.{suf}"] = val, f"{m['label']} · {c['name']} ({suf})"
        slots[f"table.{mid}"], labels[f"table.{mid}"] = _md_table(m, decimals, language), f"{m['label']} · {'回归表' if zh else 'Table'}"
    if norm.get("table1") is not None:
        t1_slots, t1_labels = build_table1_slots_and_labels(norm["table1"], language, decimals)
        slots.update(t1_slots)
        labels.update(t1_labels)
    return slots, labels

def build_manuscript_slots(delivery: dict[str, Any], language: str = "zh", decimals: int = 3) -> dict[str, str]:
    """为交付结果生成确定性文本槽位字典。"""
    if language not in ("zh", "en") or type(decimals) is not int or not (0 <= decimals <= 8):
        raise ValueError("language 仅支持 zh/en，decimals 须为 0 至 8 的整数。")
    norm, err = _normalize_delivery(delivery)
    if err or norm is None:
        raise ValueError(err or "无效 delivery 结构。")
    return _build_slots_and_labels(norm, language, decimals)[0]
def _md_wrap(key: str, value: str) -> str:
    return f"<!-- ks:{key} -->\n{value}\n<!-- /ks:{key} -->" if key.startswith("table.") else f"<!-- ks:{key} -->{value}<!-- /ks:{key} -->"
def _render_md(norm: dict[str, Any], slots: dict[str, str], title: str, language: str) -> str:
    zh, w = language == "zh", lambda k: _md_wrap(k, slots[k])  # noqa: E731
    meta = f"> 交付编号：{w('meta.delivery_id')} ｜ 复现包摘要：{w('meta.package_sha256')} ｜ 更新时间：{w('meta.updated_at')}" if zh else f"> Delivery: {w('meta.delivery_id')} | SHA-256: {w('meta.package_sha256')} | Updated: {w('meta.updated_at')}"
    lines = [f"# {title}", "", meta, "", *([norm["summary"], ""] if norm["summary"] else [])]
    if norm.get("table1") is not None:
        lines.extend(render_table1_md_section(norm["table1"], slots, language, w))
    for m in norm["models"]:
        mid = m["id"]
        lines.extend([f"## {m['label']}", ""])
        for c in m["coefficients"]:
            p = f"{mid}.{c['key']}"
            lines.append(f"- **{c['name']}** 的估计系数为 {w(p + '.coef_stars')}（标准误 {w(p + '.se')}，p = {w(p + '.p')}），表现为{w(p + '.direction_zh')}。" if zh else f"- **{c['name']}**: {w(p + '.coef_stars')} (SE = {w(p + '.se')}, p = {w(p + '.p')}).")
        stat = f"样本量 N = {w(mid + '.nobs')}，R² = {w(mid + '.r2')}。" if zh else f"Observations N = {w(mid + '.nobs')}, R² = {w(mid + '.r2')}."
        lines.extend(["", stat, "", w(f"table.{mid}"), ""])
    return "\n".join(lines)
def _tex_macro_block(slots: dict[str, str]) -> str:
    return "\n".join(["% KS_MACROS_BEGIN", r"\makeatletter", r"\providecommand{\ksdef}[2]{\@namedef{ksval@#1}{#2}}", r"\providecommand{\ksval}[1]{\ifcsname ksval@#1\endcsname\csname ksval@#1\endcsname\else[missing:#1]\fi}", *(f"\\ksdef{{{k}}}{{{_escape_latex(v)}}}" for k, v in slots.items() if not k.startswith("table.")), r"\makeatother", "% KS_MACROS_END"])
def _render_tex(norm: dict[str, Any], slots: dict[str, str], title: str, language: str, decimals: int) -> str:
    zh = language == "zh"
    meta = r"\noindent 交付编号：\ksval{meta.delivery_id}，SHA-256：\texttt{\ksval{meta.package_sha256}}。" if zh else r"\noindent Delivery: \ksval{meta.delivery_id}, SHA-256: \texttt{\ksval{meta.package_sha256}}."
    lines = [_tex_macro_block(slots), "", f"\\section*{{{_escape_latex(title)}}}", "", meta, "", *([_escape_latex(norm["summary"]), ""] if norm["summary"] else [])]
    if norm.get("table1") is not None:
        lines.extend(render_table1_tex_section(norm["table1"], language, decimals))
    for m in norm["models"]:
        mid = m["id"]
        lines.extend([f"\\subsection*{{{_escape_latex(m['label'])}}}", ""])
        for c in m["coefficients"]:
            p, nm = f"{mid}.{c['key']}", _escape_latex(c["name"])
            lines.extend([f"变量 {nm} 的估计系数为 \\ksval{{{p}.coef_stars}}（标准误 \\ksval{{{p}.se}}，p = \\ksval{{{p}.p}}），\\ksval{{{p}.direction_zh}}。" if zh else f"Coefficient on {nm}: \\ksval{{{p}.coef_stars}} (SE = \\ksval{{{p}.se}}, p = \\ksval{{{p}.p}}).", ""])
        stat = f"样本量 $N = \\ksval{{{mid}.nobs}}$，$R^2 = \\ksval{{{mid}.r2}}$。" if zh else f"Observations $N = \\ksval{{{mid}.nobs}}$, $R^2 = \\ksval{{{mid}.r2}}$."
        lines.extend([stat, "", f"% KS_TABLE_BEGIN:{mid}", _tex_table(m, decimals, language), f"% KS_TABLE_END:{mid}", ""])
    return "\n".join(lines)

def _oxml(tag: str, attrs: dict[str, str] | None = None, text: str | None = None, children: tuple[Any, ...] = ()) -> Any:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    el = OxmlElement(tag)
    for k, v in (attrs or {}).items():
        el.set(_SPACE_ATTR if k == "xml:space" else qn(k), v)
    if text is not None:
        el.text = _xml_safe(text)
    for ch in children:
        el.append(ch)
    return el
def _make_sdt(key: str, child: Any, *, inline: bool = True) -> Any:
    pr = [_oxml("w:alias", {"w:val": f"ks:{key}"}), _oxml("w:tag", {"w:val": f"ks:{key}"})] + ([_oxml("w:text")] if inline else [])
    return _oxml("w:sdt", children=(_oxml("w:sdtPr", children=tuple(pr)), _oxml("w:sdtContent", children=(child,))))
def _add_segments(doc: Any, parts: list[tuple[str, str | None]], slots: dict[str, str]) -> None:
    para = doc.add_paragraph()
    for literal, key in parts:
        if literal:
            para.add_run(literal)
        if key is not None:
            para._p.append(_make_sdt(key, _oxml("w:r", children=(_oxml("w:t", {"xml:space": "preserve"}, slots[key]),)), inline=True))
def _build_three_line_tbl(rows: list[list[str]], stat_start: int) -> Any:
    bdr = lambda s, v, z: _oxml(f"w:{s}", {"w:val": v, "w:sz": z, "w:space": "0", "w:color": "000000" if v == "single" else "auto"})  # noqa: E731
    tbl_borders = _oxml("w:tblBorders", children=tuple(bdr(*x) for x in (("top", "single", "12"), ("bottom", "single", "12"), ("left", "none", "0"), ("right", "none", "0"), ("insideH", "none", "0"), ("insideV", "none", "0"))))
    trs, last = [], len(rows) - 1
    for r_idx, row_vals in enumerate(rows):
        specs = ([("top", "single", "12"), ("bottom", "single", "6")] if r_idx == 0 else ([("top", "single", "6")] if r_idx == stat_start else [])) + ([("bottom", "single", "12")] if r_idx == last and last > 0 else [])
        tcs = [_oxml("w:tc", children=(((_oxml("w:tcPr", children=(_oxml("w:tcBorders", children=tuple(bdr(*s) for s in specs)),)),) if specs else ()) + (_oxml("w:p", children=(_oxml("w:r", children=((_oxml("w:rPr", children=(_oxml("w:b"),)),) if r_idx == 0 else ()) + (_oxml("w:t", {"xml:space": "preserve"}, val),)),)),))) for val in row_vals]
        trs.append(_oxml("w:tr", children=tuple(tcs)))
    return _oxml("w:tbl", children=(_oxml("w:tblPr", children=(tbl_borders,)), *trs))
def _render_docx(norm: dict[str, Any], slots: dict[str, str], title: str, language: str, decimals: int) -> bytes:
    from docx import Document

    zh, doc = language == "zh", Document()
    props = doc.core_properties
    props.created = props.modified = _FIXED_TIME
    props.author = props.last_modified_by = "Kausal"
    props.title = title
    doc.add_heading(title, level=1)
    if norm["summary"]:
        doc.add_paragraph(norm["summary"])
    if (t1 := norm.get("table1")) is not None:
        doc.add_heading(t1["title"], level=2)
        if t1["kind"] == "balance":
            _add_segments(doc, [("样本共 ", "table1.nobs"), (" 个观测值（处理组 ", "table1.n_treated"), ("，对照组 ", "table1.n_control"), ("），联合均衡性检验 p = ", "table1.omnibus_p"), ("。", None)] if zh else [("Total sample N = ", "table1.nobs"), (" (Treated = ", "table1.n_treated"), (", Control = ", "table1.n_control"), ("), omnibus p = ", "table1.omnibus_p"), (".", None)], slots)
        else:
            _add_segments(doc, [("描述统计共包含 ", "table1.nobs"), (" 个观测值。", None)] if zh else [("Summary statistics cover N = ", "table1.nobs"), (" observations.", None)], slots)
        doc.element.body.append(_make_sdt("table.table1", _build_three_line_tbl(*table1_rows_grid(t1, language, decimals)), inline=False))
    for m in norm["models"]:
        mid = m["id"]
        doc.add_heading(m["label"], level=2)
        for c in m["coefficients"]:
            p = f"{mid}.{c['key']}"
            _add_segments(doc, [(f"{c['name']} 估计系数为 ", f"{p}.coef_stars"), ("（标准误 ", f"{p}.se"), ("，p = ", f"{p}.p"), ("），", f"{p}.direction_zh"), ("。", None)] if zh else [(f"{c['name']}: ", f"{p}.coef_stars"), (" (SE = ", f"{p}.se"), (", p = ", f"{p}.p"), (").", None)], slots)
        _add_segments(doc, [("样本量 N = " if zh else "Observations N = ", f"{mid}.nobs"), ("，R² = " if zh else ", R² = ", f"{mid}.r2"), ("。" if zh else ".", None)], slots)
        doc.element.body.append(_make_sdt(f"table.{mid}", _build_three_line_tbl(*_table_rows(m, decimals, language)), inline=False))
    _add_segments(doc, [("注：交付编号 " if zh else "Note: Delivery ", "meta.delivery_id"), (" | package_sha256: ", "meta.package_sha256")], slots)
    buf = io.BytesIO()
    doc.save(buf)
    return _fixed_zip(buf.getvalue())
def _classify_change(key: str, old_val: str, new_val: str) -> tuple[str, bool, bool]:
    if key.startswith(("meta.", "table.")):
        return key.split(".", 1)[0], False, False
    if key.endswith(".direction_zh"):
        return "direction", False, False
    if key.endswith(".stars"):
        return "significance_flip", False, old_val.strip() != new_val.strip()
    if key.endswith((".coef", ".coef_stars", ".diff", ".diff_stars")):
        mo = _NUM_STARS_RE.match(old_val.replace("\u2212", "-").replace("\u2013", "-"))
        mn = _NUM_STARS_RE.match(new_val.replace("\u2212", "-").replace("\u2013", "-"))
        if mo and mn:
            sf = float(mo.group(1).replace(",", "")) * float(mn.group(1).replace(",", "")) < 0
            sigf = key.endswith((".coef_stars", ".diff_stars")) and mo.group(2) != mn.group(2)
            return ("sign_flip", True, sigf) if sf else (("significance_flip", False, True) if sigf else ("numeric", False, False))
    return "numeric", False, False
def _finalize_audit(records: list[tuple[str, str, str, int]], missing: set[str], slots: dict[str, str], labels: dict[str, str], old_sha: str | None) -> dict[str, Any]:
    grouped, updated, unchanged, has_sign, has_sig = {}, 0, 0, False, False
    for key, old_val, new_val, weight in records:
        if old_val == new_val:
            unchanged += weight
            continue
        updated += weight
        kind, sf, sigf = _classify_change(key, old_val, new_val)
        has_sign, has_sig = has_sign or sf, has_sig or sigf
        if (entry := grouped.get(key)) is None:
            grouped[key] = {"key": key, "label": labels.get(key, key), "oldValue": old_val, "newValue": new_val, "kind": kind, "occurrences": weight}
        else:
            entry["occurrences"] += weight
    return {"totalUpdated": updated, "unchangedCount": unchanged, "missingKeys": sorted(missing), "oldPackageSha256": old_sha or None, "newPackageSha256": slots.get("meta.package_sha256") or None, "hasSignFlip": has_sign, "hasSignificanceFlip": has_sig, "changes": list(grouped.values())}
def _refresh_md(text: str, slots: dict[str, str], labels: dict[str, str]) -> tuple[str, dict[str, Any]]:
    records, missing, old_sha = [], set(), None
    def apply(key: str, old_raw: str, original: str) -> str:
        nonlocal old_sha
        old_val = old_raw.strip() if key.startswith("table.") else old_raw
        if key == "meta.package_sha256":
            old_sha = old_val.strip()
        if key not in slots:
            missing.add(key)
            return original
        records.append((key, old_val, slots[key], 1))
        return _md_wrap(key, slots[key])
    updated = _MD_ANY_SLOT_RE.sub(lambda m: apply(m.group(1), m.group(2), m.group(0)) if m.group(1) is not None else apply(m.group(3), "", m.group(0)), text)
    return updated, _finalize_audit(records, missing, slots, labels, old_sha)
def _refresh_tex(text: str, norm: dict[str, Any], slots: dict[str, str], labels: dict[str, str], language: str, decimals: int) -> tuple[str, dict[str, Any]]:
    old_defs, records, missing, expanded_tables = {}, [], set(), set()
    tex_tables = {m["id"]: _tex_table(m, decimals, language).strip() for m in norm["models"]}
    if norm.get("table1") is not None:
        tex_tables["table1"] = tex_table1(norm["table1"], language, decimals).strip()
    macro_match = _TEX_MACROS_RE.search(text)
    if macro_match:
        for line in macro_match.group(2).splitlines():
            if dm := _TEX_DEF_LINE_RE.match(line.strip()):
                old_defs[dm.group(1)] = _unescape_latex(dm.group(2))
    def _exp(seg: str) -> str:
        def repl(m: re.Match[str]) -> str:
            key = m.group(1)
            if key.startswith("table."):
                mid = key[6:]
                if mid not in tex_tables:
                    missing.add(key)
                    return m.group(0)
                body = tex_tables[mid]
                records.append((key, "", body, 1))
                expanded_tables.add(mid)
                return f"% KS_TABLE_BEGIN:{mid}\n{body}\n% KS_TABLE_END:{mid}"
            if key not in slots:
                missing.add(key)
                return m.group(0)
            return f"\\ksval{{{key}}}"
        return _MUSTACHE_RE.sub(repl, seg)
    body_text = (_exp(text[:macro_match.start()]) + macro_match.group(0) + _exp(text[macro_match.end():])) if macro_match else _exp(text)
    refs = Counter(_TEX_VAL_RE.findall(body_text))
    missing.update(k for k in refs if k not in slots)
    records.extend((k, old_defs.get(k, ""), slots[k], c) for k, c in refs.items() if k in slots and c > 0)
    block = _tex_macro_block(slots)
    updated = _TEX_MACROS_RE.sub(lambda _: block, body_text, count=1) if macro_match else f"{block}\n\n{body_text}"
    def repl_table(match: re.Match[str]) -> str:
        mid = match.group(2)
        if mid in expanded_tables:
            return match.group(0)
        if mid not in tex_tables:
            missing.add(f"table.{mid}")
            return match.group(0)
        new_body = tex_tables[mid]
        records.append((f"table.{mid}", match.group(3).strip(), new_body, 1))
        return f"{match.group(1)}{new_body}\n{match.group(4)}"
    return _TEX_TABLE_RE.sub(repl_table, updated), _finalize_audit(records, missing, slots, labels, old_defs.get("meta.package_sha256"))

def _read_zip_safe(raw: bytes) -> tuple[list[tuple[ZipInfo, bytes]] | None, str | None]:
    if not raw.startswith(b"PK\x03\x04"):
        return None, "不是有效的 .docx 文件（ZIP 魔数不匹配）。"
    members, total_size, has_doc = [], 0, False
    try:
        with ZipFile(io.BytesIO(raw), "r") as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_DOCX_MEMBERS or sum(max(0, int(i.file_size)) for i in infos) > _MAX_DOCX_UNCOMPRESSED:
                return None, ".docx 压缩条目或解压体积超过安全上限。"
            for info in infos:
                with zf.open(info, "r") as stream:
                    data = stream.read(_MAX_DOCX_UNCOMPRESSED - total_size + 1)
                total_size += len(data)
                if total_size > _MAX_DOCX_UNCOMPRESSED:
                    return None, ".docx 解压后实际体积超过 64 MiB 安全上限。"
                low = info.filename.lower()
                has_doc = has_doc or low == "word/document.xml"
                if low.endswith((".xml", ".rels")) and _has_forbidden_xml_decl(data):
                    return None, ".docx 包含被禁止的 XML DOCTYPE/ENTITY 声明。"
                members.append((info, data))
    except (BadZipFile, OSError, RuntimeError, ValueError) as exc:
        return None, f".docx 文件已损坏或无法读取：{exc}"
    return (members, None) if has_doc else (None, ".docx 缺少 word/document.xml。")
def _update_sdt_node(sdt: Any, table_grids: dict[str, tuple[list[list[str]], int]], slots: dict[str, str], etree: Any) -> tuple[tuple[str, str, str, int] | None, str | None, str | None]:
    sdt_pr = sdt.find(f"{_W}sdtPr")
    tag_el = sdt_pr.find(f"{_W}tag") if sdt_pr is not None else None
    tag_val = tag_el.get(f"{_W}val", "") if tag_el is not None else ""
    content = sdt.find(f"{_W}sdtContent") if tag_val.startswith("ks:") else None
    if content is None:
        return None, None, None
    key = tag_val[3:]
    if key.startswith("table."):
        mid = key[6:]
        if mid not in table_grids:
            return None, key, None
        old_tbl = content.find(f"{_W}tbl")
        old_txt = "|".join(t.text or "" for t in old_tbl.iter(f"{_W}t")) if old_tbl is not None else ""
        new_tbl = _build_three_line_tbl(*table_grids[mid])
        new_txt = "|".join(t.text or "" for t in new_tbl.iter(f"{_W}t"))
        content.replace(old_tbl, new_tbl) if old_tbl is not None else content.append(new_tbl)
        return (key, old_txt, new_txt, 1), None, None
    t_nodes = list(content.iter(f"{_W}t"))
    old_val = "".join(n.text or "" for n in t_nodes)
    seen_sha = old_val.strip() if key == "meta.package_sha256" else None
    if key not in slots:
        return None, key, seen_sha
    if t_nodes:
        target = t_nodes[0]
    else:
        parent = sdt.getparent()
        is_block = parent is not None and (parent.tag in (f"{_W}body", f"{_W}tc", f"{_W}hdr", f"{_W}ftr", f"{_W}footnote", f"{_W}endnote") or any(ch.tag == f"{_W}p" for ch in parent))
        run_parent = content.find(f"{_W}p") or (etree.SubElement(content, f"{_W}p") if is_block else content)
        target = etree.SubElement(etree.SubElement(run_parent, f"{_W}r"), f"{_W}t")
    new_val = _xml_safe(slots[key])
    target.set(_SPACE_ATTR, "preserve")
    target.text = new_val
    for extra in t_nodes[1:]:
        extra.text = ""
    return (key, old_val, new_val, 1), None, seen_sha
def _inside_ks_sdt(el: Any) -> bool:
    cur = el.getparent()
    while cur is not None:
        if cur.tag == f"{_W}sdt":
            pr = cur.find(f"{_W}sdtPr")
            tag = pr.find(f"{_W}tag") if pr is not None else None
            if tag is not None and tag.get(f"{_W}val", "").startswith("ks:"):
                return True
        cur = cur.getparent()
    return False
def _make_run_lxml(etree: Any, text: str, rpr: Any = None) -> Any:
    r = etree.Element(f"{_W}r")
    if rpr is not None:
        r.append(deepcopy(rpr))
    t = etree.SubElement(r, f"{_W}t")
    t.set(_SPACE_ATTR, "preserve")
    t.text = _xml_safe(text)
    return r
def _make_inline_sdt_lxml(etree: Any, key: str, text: str, rpr: Any = None) -> Any:
    sdt = etree.Element(f"{_W}sdt")
    pr = etree.SubElement(sdt, f"{_W}sdtPr")
    for tag_name in ("alias", "tag"):
        etree.SubElement(pr, f"{_W}{tag_name}").set(f"{_W}val", f"ks:{key}")
    etree.SubElement(pr, f"{_W}text")
    etree.SubElement(sdt, f"{_W}sdtContent").append(_make_run_lxml(etree, text, rpr))
    return sdt

def _expand_docx_mustache(root: Any, table_grids: dict[str, tuple[list[list[str]], int]], slots: dict[str, str], etree: Any, records: list[tuple[str, str, str, int]], missing: set[str]) -> None:
    for p in list(root.iter(f"{_W}p")):
        if _inside_ks_sdt(p):
            continue
        groups, cur_grp = [], []
        for ch in list(p):
            if ch.tag == f"{_W}proofErr":
                continue
            non_pr = [c for c in ch if c.tag != f"{_W}rPr"] if ch.tag == f"{_W}r" else []
            if ch.tag == f"{_W}r" and len(non_pr) == 1 and non_pr[0].tag == f"{_W}t":
                cur_grp.append((ch, non_pr[0]))
            elif cur_grp:
                groups.append(cur_grp)
                cur_grp = []
        if cur_grp:
            groups.append(cur_grp)
        for grp in groups:
            spans, pos = [], 0
            for r_el, t_el in grp:
                n_len = len(t_el.text or "")
                spans.append((pos, pos + n_len, r_el, t_el))
                pos += n_len
            full = "".join(t.text or "" for _, t in grp)
            if "{{ks:" not in full:
                continue
            for m in reversed(list(_MUSTACHE_RE.finditer(full))):
                key = m.group(1)
                if key.startswith("table."):
                    mid = key[6:]
                    if mid not in table_grids:
                        missing.add(key)
                        continue
                    new_tbl = _build_three_line_tbl(*table_grids[mid])
                    new_txt, sdt_tbl, parent = "|".join(t.text or "" for t in new_tbl.iter(f"{_W}t")), _make_sdt(key, new_tbl, inline=False), p.getparent()
                    if parent is not None and full.strip() == m.group(0) and len(groups) == 1:
                        parent.replace(p, sdt_tbl)
                        records.append((key, "", new_txt, 1))
                        break
                    if parent is not None:
                        parent.insert(list(parent).index(p) + 1, sdt_tbl)
                        records.append((key, "", new_txt, 1))
                elif key not in slots:
                    missing.add(key)
                    continue
                ms, me = m.start(), m.end()
                i0 = next(i for i, (s, e, _, _) in enumerate(spans) if s <= ms < e)
                i1 = next(i for i, (s, e, _, _) in enumerate(spans) if s < me <= e)
                (s0, _, r0, t0), (s1, _, r1, t1) = spans[i0], spans[i1]
                before, after, rpr0, ins = (t0.text or "")[:ms - s0], (t1.text or "")[me - s1:], r0.find(f"{_W}rPr"), list(p).index(r0)
                if before:
                    t0.set(_SPACE_ATTR, "preserve")
                    t0.text, ins = before, ins + 1
                if not key.startswith("table."):
                    new_val = _xml_safe(slots[key])
                    p.insert(ins, _make_inline_sdt_lxml(etree, key, new_val, rpr0))
                    ins += 1
                    records.append((key, "", new_val, 1))
                if after:
                    if r1 is not r0:
                        t1.set(_SPACE_ATTR, "preserve")
                        t1.text = after
                    else:
                        p.insert(ins, _make_run_lxml(etree, after, rpr0))
                for k in range(i0, i1 + 1):
                    rk = spans[k][2]
                    if not ((k == i0 and before) or (k == i1 and after and r1 is not r0)) and rk.getparent() is p:
                        p.remove(rk)

def _refresh_docx(raw: bytes, norm: dict[str, Any], slots: dict[str, str], labels: dict[str, str], language: str, decimals: int) -> tuple[bytes | None, dict[str, Any] | None, str | None]:
    from lxml import etree

    members, err = _read_zip_safe(raw)
    if err or members is None:
        return None, None, err
    parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True, dtd_validation=False, huge_tree=False)
    table_grids = {m["id"]: _table_rows(m, decimals, language) for m in norm["models"]}
    if norm.get("table1") is not None:
        table_grids["table1"] = table1_rows_grid(norm["table1"], language, decimals)
    records, missing, old_sha, out = [], set(), None, io.BytesIO()
    with ZipFile(out, "w", compression=ZIP_DEFLATED) as dst:
        for info, data in members:
            low = info.filename.lower()
            if low in _DOCX_XML_PARTS or (low.startswith(("word/header", "word/footer")) and low.endswith(".xml")):
                try:
                    root = etree.fromstring(data, parser=parser)
                except etree.XMLSyntaxError as exc:
                    return None, None, f".docx XML 解析失败（{info.filename}）：{exc}"
                for sdt in root.iter(f"{_W}sdt"):
                    rec, miss, sha = _update_sdt_node(sdt, table_grids, slots, etree)
                    if rec is not None: records.append(rec)
                    if miss is not None: missing.add(miss)
                    if sha is not None: old_sha = sha
                _expand_docx_mustache(root, table_grids, slots, etree, records, missing)
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            dst_info = ZipInfo(info.filename, date_time=(1980, 1, 1, 0, 0, 0))
            dst_info.compress_type = ZIP_DEFLATED
            dst.writestr(dst_info, data)
    return out.getvalue(), _finalize_audit(records, missing, slots, labels, old_sha), None
def _parse_common(params: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(params, dict):
        return None, "请求参数必须是 JSON 对象。"
    fmt, language, decimals = params.get("format"), params.get("language", "zh"), params.get("decimals", 3)
    if fmt not in _MIME_TYPES:
        return None, f"不支持的文档格式 format：{fmt!r}，仅支持 md / tex / docx。"
    if language not in ("zh", "en") or type(decimals) is not int or not (0 <= decimals <= 8):
        return None, "language 仅支持 zh/en，decimals 必须是 0 至 8 的整数。"
    norm, err = _normalize_delivery(params.get("delivery"))
    if err or norm is None:
        return None, err
    slots, labels = _build_slots_and_labels(norm, language, decimals)
    raw_title, fallback = params.get("title"), norm["title"] or ("实证研究活论文草稿" if language == "zh" else "Live Empirical Manuscript")
    title = _xml_safe(raw_title.strip())[:160] if isinstance(raw_title, str) and raw_title.strip() else fallback
    return {"fmt": fmt, "language": language, "decimals": decimals, "norm": norm, "slots": slots, "labels": labels, "title": title, "filename": f"{_unique_slug(norm['deliveryId'], 'manuscript')}.{fmt}"}, None
def export_live_manuscript(params: dict[str, Any]) -> dict[str, Any]:
    """导出带确定性绑定槽位的 Markdown / LaTeX / Word 活论文草稿。"""
    ctx, err = _parse_common(params)
    if err or ctx is None:
        return _err("INVALID_MANUSCRIPT_INPUT", err or "无效参数。")
    fmt = ctx["fmt"]
    raw = _render_md(ctx["norm"], ctx["slots"], ctx["title"], ctx["language"]).encode("utf-8") if fmt == "md" else (_render_tex(ctx["norm"], ctx["slots"], ctx["title"], ctx["language"], ctx["decimals"]).encode("utf-8") if fmt == "tex" else _render_docx(ctx["norm"], ctx["slots"], ctx["title"], ctx["language"], ctx["decimals"]))
    return {"ok": True, "contentBase64": base64.b64encode(raw).decode("ascii"), "mimeType": _MIME_TYPES[fmt], "filename": ctx["filename"], "format": fmt, "deliveryId": ctx["norm"]["deliveryId"], "packageSha256": ctx["norm"]["packageSha256"], "slotCount": len(ctx["slots"])}
def refresh_live_manuscript(params: dict[str, Any]) -> dict[str, Any]:
    """根据新交付无损刷新旧草稿槽位并返回变动审计单。"""
    ctx, err = _parse_common(params)
    if err or ctx is None:
        return _err("INVALID_MANUSCRIPT_INPUT", err or "无效参数。")
    raw_bytes, b_err = _decode_b64(params.get("contentBase64"))
    if b_err or raw_bytes is None:
        return _err("INVALID_MANUSCRIPT_CONTENT", b_err or "无效 Base64 内容。")
    fmt = ctx["fmt"]
    if fmt in ("md", "tex"):
        try:
            text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return _err("INVALID_MANUSCRIPT_CONTENT", "文本草稿必须是有效的 UTF-8 编码。")
        updated, audit = _refresh_md(text, ctx["slots"], ctx["labels"]) if fmt == "md" else _refresh_tex(text, ctx["norm"], ctx["slots"], ctx["labels"], ctx["language"], ctx["decimals"])
        out_bytes = updated.encode("utf-8")
    else:
        out_bytes, audit, d_err = _refresh_docx(raw_bytes, ctx["norm"], ctx["slots"], ctx["labels"], ctx["language"], ctx["decimals"])
        if d_err or out_bytes is None or audit is None:
            return _err("INVALID_DOCX", d_err or "无法刷新 .docx 文件。")
    return {"ok": True, "contentBase64": base64.b64encode(out_bytes).decode("ascii"), "mimeType": _MIME_TYPES[fmt], "filename": _sanitize_refresh_filename(params.get("filename"), ctx["norm"]["deliveryId"], fmt), "audit": audit}
def list_manuscript_slots(params: dict[str, Any]) -> dict[str, Any]:
    """列出指定交付可用的活论文槽位速查条目（含模型、Table 1 与元信息）。"""
    if not isinstance(params, dict):
        return _err("INVALID_MANUSCRIPT_INPUT", "请求参数必须是 JSON 对象。")
    language, decimals = params.get("language", "zh"), params.get("decimals", 3)
    if language not in ("zh", "en") or type(decimals) is not int or not (0 <= decimals <= 8):
        return _err("INVALID_MANUSCRIPT_INPUT", "language 仅支持 zh/en，decimals 必须是 0 至 8 的整数。")
    norm, err = _normalize_delivery(params.get("delivery"))
    if err or norm is None:
        return _err("INVALID_MANUSCRIPT_INPUT", err or "无效 delivery 结构。")
    slots, labels = _build_slots_and_labels(norm, language, decimals)
    return {
        "ok": True,
        "deliveryId": norm["deliveryId"],
        "packageSha256": norm["packageSha256"],
        "hasTable1": norm.get("table1") is not None,
        "slots": build_slot_catalog(slots, labels, models=norm["models"], language=language),
    }
def _main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        print(json.dumps(_err("INVALID_REQUEST", "stdin 输入为空。"), ensure_ascii=False))
        return 0
    try:
        req = json.loads(raw, parse_constant=lambda t: (_ for _ in ()).throw(ValueError(f"非法常量：{t}")))
    except ValueError as exc:
        print(json.dumps(_err("INVALID_REQUEST", f"JSON 解析失败：{exc}"), ensure_ascii=False))
        return 0
    handlers = {
        "export_live_manuscript": export_live_manuscript,
        "refresh_live_manuscript": refresh_live_manuscript,
        "list_manuscript_slots": list_manuscript_slots,
    }
    op = req.get("op") if isinstance(req, dict) else None
    print(json.dumps(handlers[op](req.get("params")) if op in handlers else _err("UNKNOWN_OP", f"不支持的操作：{op!r}。"), ensure_ascii=False, allow_nan=False))
    return 0

if __name__ == "__main__":
    raise SystemExit(_main())
