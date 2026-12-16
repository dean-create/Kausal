"""活论文草稿的 Table 1 槽位绑定、三线表渲染与速查目录模块（仅标准库顶层导入）。"""
from __future__ import annotations

import base64
import binascii
import hashlib
import math
import re
from typing import Any

from .table1 import validate_table1

__all__ = [
    "build_slot_catalog",
    "build_table1_slots_and_labels",
    "md_table1",
    "normalize_table1",
    "render_table1_md_section",
    "render_table1_tex_section",
    "table1_rows_grid",
    "tex_table1",
]

_MAX_INPUT_BYTES = 20 * 1024 * 1024
_XML_XXE_RE = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_UNSAFE_FNAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_BAD_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_SLUG_RE = re.compile(r"[^A-Za-z0-9_]+")
_LATEX_MAP = {
    "\\": r"\textbackslash{}",
    "{": r"\{",
    "}": r"\}",
    "$": r"\$",
    "&": r"\&",
    "#": r"\#",
    "%": r"\%",
    "_": r"\_",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
    "\n": " ",
    "\r": " ",
    "²": r"\textsuperscript{2}",
}
_LATEX_RE = re.compile(r"[\\{}$&#%_~^\r\n²]")
_LATEX_UNESC_MAP = {v: k for k, v in _LATEX_MAP.items() if k not in ("\n", "\r")}
_LATEX_UNESC_RE = re.compile(r"\\(?:textbackslash\{\}|textasciitilde\{\}|textasciicircum\{\}|textsuperscript\{2\}|[{}$&#%_])")


def _xml_safe(text: str) -> str:
    return _BAD_XML_RE.sub("", text)


def _escape_latex(text: str) -> str:
    return _LATEX_RE.sub(lambda m: _LATEX_MAP[m.group(0)], _xml_safe(text))


def _unescape_latex(text: str) -> str:
    return _LATEX_UNESC_RE.sub(lambda m: _LATEX_UNESC_MAP[m.group(0)], text)


def _unique_slug(raw: Any, fallback: str, used: set[str] | None = None, idx: int = 0) -> str:
    text = str(raw).strip() if raw is not None else ""
    if not text:
        base = fallback
    else:
        cleaned = _SLUG_RE.sub("_", text).strip("_")
        if _SLUG_RE.search(text) or len(text) > 64 or not text.isascii():
            digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:10]
            base = f"{cleaned[:53]}_{digest}" if cleaned else f"u_{digest}"
        else:
            base = cleaned
    if used is None:
        return base
    key, suffix = base, max(2, idx + 1)
    while key in used:
        key, suffix = f"{base}_{suffix}", suffix + 1
    used.add(key)
    return key


def _opt_num(value: Any) -> float | None:
    return float(value) if type(value) in (int, float) and math.isfinite(float(value)) else None


def _stars(p_val: float | None) -> str:
    if p_val is None or not (0.0 <= p_val <= 1.0):
        return ""
    if p_val < 0.01:
        return "***"
    if p_val < 0.05:
        return "**"
    if p_val < 0.10:
        return "*"
    return ""


def _fmt_num(value: float | None, decimals: int) -> str:
    if value is None:
        return "—"
    cleaned = 0.0 if value == 0.0 else value
    text = f"{cleaned:.{decimals}f}"
    if text.startswith("-") and float(text) == 0.0:
        return f"{0.0:.{decimals}f}"
    return text


def _fmt_int(value: float | int | None) -> str:
    if value is None:
        return "—"
    if type(value) is int:
        return f"{value:,}"
    return f"{int(round(value)):,}" if abs(value - round(value)) <= 1e-6 else f"{value:g}"


def _direction_zh(est: float, p_val: float | None) -> str:
    sign = "正向" if est > 0 else ("负向" if est < 0 else "为零")
    if p_val is None or not (0.0 <= p_val <= 1.0):
        return f"{sign}（显著性未知）"
    for cutoff, label in ((0.01, "1%"), (0.05, "5%"), (0.10, "10%")):
        if p_val < cutoff:
            return f"{sign}且在 {label} 水平上显著"
    return f"{sign}但不显著"


def normalize_table1(raw: Any) -> tuple[dict[str, Any] | None, str | None]:
    """校验并规范化 delivery.table1；为 None 时返回 (None, None)。"""
    if raw is None:
        return None, None
    if isinstance(raw, dict) and raw.get("_normalized") is True:
        return raw, None
    errs = validate_table1(raw)
    if errs:
        return None, f"delivery.table1 格式无效：{'；'.join(errs[:2])}"

    used_slugs: set[str] = set()
    var_to_slug: dict[str, str] = {}
    summary_rows: list[dict[str, Any]] = []
    for idx, row in enumerate(raw["summaryRows"]):
        var = str(row["variable"])
        slug = _unique_slug(var, f"v{idx + 1}", used_slugs, idx)
        var_to_slug[var] = slug
        item: dict[str, Any] = {
            "variable": var,
            "slug": slug,
            "label": _xml_safe(str(row["label"]).strip()),
            "n": int(row["n"]),
            "mean": _opt_num(row.get("mean")),
            "sd": _opt_num(row.get("sd")),
            "min": _opt_num(row.get("min")),
            "p50": _opt_num(row.get("p50")),
            "max": _opt_num(row.get("max")),
        }
        if "p25" in row:
            item["p25"] = _opt_num(row.get("p25"))
        if "p75" in row:
            item["p75"] = _opt_num(row.get("p75"))
        summary_rows.append(item)

    balance_rows: list[dict[str, Any]] = []
    if raw.get("kind") == "balance":
        for idx, row in enumerate(raw.get("balanceRows") or []):
            var = str(row["variable"])
            slug = var_to_slug.get(var) or _unique_slug(var, f"b{idx + 1}", used_slugs, idx)
            var_to_slug[var] = slug
            balance_rows.append({
                "variable": var,
                "slug": slug,
                "label": _xml_safe(str(row["label"]).strip()),
                "nTreated": int(row["nTreated"]),
                "meanTreated": _opt_num(row.get("meanTreated")),
                "sdTreated": _opt_num(row.get("sdTreated")),
                "nControl": int(row["nControl"]),
                "meanControl": _opt_num(row.get("meanControl")),
                "sdControl": _opt_num(row.get("sdControl")),
                "diff": _opt_num(row.get("diff")),
                "se": _opt_num(row.get("se")),
                "tStat": _opt_num(row.get("tStat")),
                "pValue": _opt_num(row.get("pValue")),
                "smd": _opt_num(row.get("smd")),
            })

    norm: dict[str, Any] = {
        "_normalized": True,
        "kind": raw["kind"],
        "title": _xml_safe(str(raw["title"]).strip()),
        "groupVar": _xml_safe(str(raw["groupVar"]).strip()) if raw.get("groupVar") else None,
        "treatedLabel": _xml_safe(str(raw.get("treatedLabel") or "").strip()) or None,
        "controlLabel": _xml_safe(str(raw.get("controlLabel") or "").strip()) or None,
        "nobs": int(raw["nobs"]),
        "nTreated": int(raw["nTreated"]) if type(raw.get("nTreated")) is int else None,
        "nControl": int(raw["nControl"]) if type(raw.get("nControl")) is int else None,
        "omnibusF": _opt_num(raw.get("omnibusF")),
        "omnibusP": _opt_num(raw.get("omnibusP")),
        "summaryRows": summary_rows,
        "balanceRows": balance_rows,
        "note": _xml_safe(str(raw["note"]).strip()) if raw.get("note") else None,
    }
    return norm, None


def _group_labels(t1: dict[str, Any], zh: bool) -> tuple[str, str]:
    c_lbl = t1.get("controlLabel") or ("对照组" if zh else "Control")
    t_lbl = t1.get("treatedLabel") or ("处理组" if zh else "Treated")
    if not zh:
        if c_lbl == "对照组":
            c_lbl = "Control"
        if t_lbl == "处理组":
            t_lbl = "Treated"
    return c_lbl, t_lbl


def table1_rows_grid(t1: dict[str, Any], language: str, decimals: int) -> tuple[list[list[str]], int]:
    """构建 Table 1 三线表展示行及统计底栏起始索引（供 MD / LaTeX / Word 共用）。"""
    zh = language == "zh"
    if t1["kind"] == "balance":
        c_lbl, t_lbl = _group_labels(t1, zh)
        rows = [[
            "变量" if zh else "Variable",
            f"{c_lbl}均值" if zh else f"{c_lbl} Mean",
            f"{t_lbl}均值" if zh else f"{t_lbl} Mean",
            "均值差" if zh else "Diff.",
            "p值" if zh else "p-value",
            "SMD",
        ]]
        for r in t1["balanceRows"]:
            diff_str = "—" if r["diff"] is None else f"{_fmt_num(r['diff'], decimals)}{_stars(r['pValue'])}"
            rows.append([
                r["label"],
                _fmt_num(r["meanControl"], decimals),
                _fmt_num(r["meanTreated"], decimals),
                diff_str,
                _fmt_num(r["pValue"], decimals),
                _fmt_num(r["smd"], decimals),
            ])
        stat_start = len(rows)
        rows.append([
            "观测值数 (N)" if zh else "Observations (N)",
            _fmt_int(t1.get("nControl")),
            _fmt_int(t1.get("nTreated")),
            _fmt_int(t1["nobs"]),
            "",
            "",
        ])
        if t1.get("omnibusF") is not None:
            rows.append([
                "联合 F 检验" if zh else "Omnibus F-test",
                "",
                "",
                f"F = {_fmt_num(t1['omnibusF'], decimals)}",
                f"p = {_fmt_num(t1.get('omnibusP'), decimals)}",
                "",
            ])
        return rows, stat_start

    rows = [[
        "变量" if zh else "Variable",
        "样本量" if zh else "N",
        "均值" if zh else "Mean",
        "标准差" if zh else "SD",
        "最小值" if zh else "Min",
        "中位数" if zh else "Median",
        "最大值" if zh else "Max",
    ]]
    for r in t1["summaryRows"]:
        rows.append([
            r["label"],
            _fmt_int(r["n"]),
            _fmt_num(r["mean"], decimals),
            _fmt_num(r["sd"], decimals),
            _fmt_num(r["min"], decimals),
            _fmt_num(r["p50"], decimals),
            _fmt_num(r["max"], decimals),
        ])
    stat_start = len(rows)
    rows.append(["总样本量 (N)" if zh else "Total N", _fmt_int(t1["nobs"]), "", "", "", "", ""])
    return rows, stat_start


def md_table1(t1: dict[str, Any], language: str = "zh", decimals: int = 3) -> str:
    rows, _ = table1_rows_grid(t1, language, decimals)
    esc = lambda cell: re.sub(r"[\r\n]+", " ", cell).replace("|", r"\|")  # noqa: E731
    fmt_row = lambda r: "| " + " | ".join(esc(c) for c in r) + " |"  # noqa: E731
    align = "| :--- | " + " | ".join("---:" for _ in rows[0][1:]) + " |"
    return "\n".join([fmt_row(rows[0]), align, *(fmt_row(r) for r in rows[1:])])


def tex_table1(t1: dict[str, Any], language: str = "zh", decimals: int = 3) -> str:
    rows, stat_start = table1_rows_grid(t1, language, decimals)
    ncols = len(rows[0])
    align = "l" + "r" * (ncols - 1)
    lines = [
        f"\\begin{{tabular}}{{{align}}}",
        r"\hline\hline",
        " & ".join(_escape_latex(c) for c in rows[0]) + r" \\",
        r"\hline",
    ]
    for idx, row in enumerate(rows[1:], start=1):
        if idx == stat_start:
            lines.append(r"\hline")
        line = " & ".join(_escape_latex(c) for c in row) + r" \\"
        if line.lstrip().startswith("["):
            line = re.sub(r"^(\s*)\[", r"\1{[}", line, count=1)
        lines.append(line)
    lines.extend([r"\hline\hline", r"\end{tabular}"])
    return "\n".join(lines)


def build_table1_slots_and_labels(
    table1_doc: dict[str, Any],
    language: str = "zh",
    decimals: int = 3,
) -> tuple[dict[str, str], dict[str, str]]:
    """为 Table 1 生成确定性槽位值与人类可读标签字典。"""
    if language not in ("zh", "en") or type(decimals) is not int or not (0 <= decimals <= 8):
        raise ValueError("language 仅支持 zh/en，decimals 须为 0 至 8 的整数。")
    norm, err = normalize_table1(table1_doc)
    if err or norm is None:
        raise ValueError(err or "无效 Table 1 结构。")

    zh = language == "zh"
    slots: dict[str, str] = {"table1.nobs": _fmt_int(norm["nobs"])}
    labels: dict[str, str] = {"table1.nobs": "Table 1 · 总样本量 N" if zh else "Table 1 · Total N"}

    if norm["kind"] == "balance":
        c_lbl, t_lbl = _group_labels(norm, zh)
        slots["table1.n_treated"] = _fmt_int(norm.get("nTreated"))
        labels["table1.n_treated"] = f"Table 1 · {t_lbl}样本量" if zh else f"Table 1 · {t_lbl} N"
        slots["table1.n_control"] = _fmt_int(norm.get("nControl"))
        labels["table1.n_control"] = f"Table 1 · {c_lbl}样本量" if zh else f"Table 1 · {c_lbl} N"
        slots["table1.omnibus_f"] = _fmt_num(norm.get("omnibusF"), decimals)
        labels["table1.omnibus_f"] = "Table 1 · 联合均衡性 F" if zh else "Table 1 · Omnibus F"
        slots["table1.omnibus_p"] = _fmt_num(norm.get("omnibusP"), decimals)
        labels["table1.omnibus_p"] = "Table 1 · 联合均衡性 p 值" if zh else "Table 1 · Omnibus p"

    for r in norm["summaryRows"]:
        pref, lbl = f"table1.{r['slug']}", r["label"]
        pairs = [
            ("n", _fmt_int(r["n"]), "样本量" if zh else "N"),
            ("mean", _fmt_num(r["mean"], decimals), "均值" if zh else "Mean"),
            ("sd", _fmt_num(r["sd"], decimals), "标准差" if zh else "SD"),
            ("min", _fmt_num(r["min"], decimals), "最小值" if zh else "Min"),
            ("p50", _fmt_num(r["p50"], decimals), "中位数" if zh else "Median"),
            ("max", _fmt_num(r["max"], decimals), "最大值" if zh else "Max"),
        ]
        if "p25" in r:
            pairs.insert(4, ("p25", _fmt_num(r["p25"], decimals), "P25"))
        if "p75" in r:
            pairs.insert(-1, ("p75", _fmt_num(r["p75"], decimals), "P75"))
        for suf, val, stat_name in pairs:
            slots[f"{pref}.{suf}"] = val
            labels[f"{pref}.{suf}"] = f"Table 1 · {lbl} ({stat_name})"

    if norm["kind"] == "balance":
        for r in norm["balanceRows"]:
            pref, lbl = f"table1.{r['slug']}", r["label"]
            diff_s = _fmt_num(r["diff"], decimals)
            diff_stars = "—" if r["diff"] is None else f"{diff_s}{_stars(r['pValue'])}"
            b_pairs = [
                ("n_treated", _fmt_int(r["nTreated"]), "处理组 N" if zh else "Treated N"),
                ("mean_treated", _fmt_num(r["meanTreated"], decimals), "处理组均值" if zh else "Treated Mean"),
                ("sd_treated", _fmt_num(r["sdTreated"], decimals), "处理组标准差" if zh else "Treated SD"),
                ("n_control", _fmt_int(r["nControl"]), "对照组 N" if zh else "Control N"),
                ("mean_control", _fmt_num(r["meanControl"], decimals), "对照组均值" if zh else "Control Mean"),
                ("sd_control", _fmt_num(r["sdControl"], decimals), "对照组标准差" if zh else "Control SD"),
                ("diff", diff_s, "均值差" if zh else "Diff."),
                ("diff_stars", diff_stars, "均值差(含星号)" if zh else "Diff. (stars)"),
                ("se", _fmt_num(r["se"], decimals), "标准误" if zh else "SE"),
                ("t", _fmt_num(r["tStat"], decimals), "t 值" if zh else "t-stat"),
                ("p", _fmt_num(r["pValue"], decimals), "p 值" if zh else "p-value"),
                ("smd", _fmt_num(r["smd"], decimals), "SMD"),
            ]
            for suf, val, stat_name in b_pairs:
                slots[f"{pref}.{suf}"] = val
                labels[f"{pref}.{suf}"] = f"Table 1 · {lbl} ({stat_name})"

    slots["table.table1"] = md_table1(norm, language, decimals)
    labels["table.table1"] = (
        ("Table 1 · 均衡性检验表" if norm["kind"] == "balance" else "Table 1 · 描述统计表")
        if zh
        else ("Table 1 · Balance Table" if norm["kind"] == "balance" else "Table 1 · Summary Statistics")
    )
    return slots, labels


def render_table1_md_section(t1: dict[str, Any], slots: dict[str, str], language: str, wrap_fn: Any) -> list[str]:
    zh = language == "zh"
    safe_title = re.sub(r"[\r\n]+", " ", str(t1["title"])).strip()
    lines = [f"## {safe_title}", ""]
    if t1["kind"] == "balance":
        intro = (
            f"样本共 {wrap_fn('table1.nobs')} 个观测值（处理组 {wrap_fn('table1.n_treated')}，对照组 {wrap_fn('table1.n_control')}），联合均衡性检验 p = {wrap_fn('table1.omnibus_p')}。"
            if zh
            else f"Total sample N = {wrap_fn('table1.nobs')} (Treated = {wrap_fn('table1.n_treated')}, Control = {wrap_fn('table1.n_control')}), omnibus balance p = {wrap_fn('table1.omnibus_p')}."
        )
    else:
        intro = (
            f"描述统计共包含 {wrap_fn('table1.nobs')} 个观测值。"
            if zh
            else f"Summary statistics cover N = {wrap_fn('table1.nobs')} observations."
        )
    lines.extend([intro, "", wrap_fn("table.table1"), ""])
    return lines


def render_table1_tex_section(t1: dict[str, Any], language: str, decimals: int) -> list[str]:
    zh = language == "zh"
    lines = [f"\\subsection*{{{_escape_latex(t1['title'])}}}", ""]
    if t1["kind"] == "balance":
        intro = (
            r"样本共 \ksval{table1.nobs} 个观测值（处理组 \ksval{table1.n_treated}，对照组 \ksval{table1.n_control}），联合均衡性检验 $p = \ksval{table1.omnibus_p}$。"
            if zh
            else r"Total sample $N = \ksval{table1.nobs}$ (Treated $= \ksval{table1.n_treated}$, Control $= \ksval{table1.n_control}$), omnibus $p = \ksval{table1.omnibus_p}$."
        )
    else:
        intro = (
            r"描述统计共包含 \ksval{table1.nobs} 个观测值。"
            if zh
            else r"Summary statistics cover $N = \ksval{table1.nobs}$ observations."
        )
    lines.extend([intro, "", "% KS_TABLE_BEGIN:table1", tex_table1(t1, language, decimals), "% KS_TABLE_END:table1", ""])
    return lines


def build_slot_catalog(
    slots: dict[str, str],
    labels: dict[str, str],
    *,
    models: list[dict[str, Any]] | None = None,
    language: str = "zh",
) -> list[dict[str, str]]:
    """生成按模型 / Table 1 / 元信息分组的活论文槽位速查条目列表。"""
    zh = language == "zh"
    meta_group = "元信息" if zh else "Metadata"
    model_labels = {str(m["id"]): str(m.get("label") or m["id"]) for m in (models or []) if isinstance(m, dict) and m.get("id")}

    model_entries: list[dict[str, str]] = []
    table1_entries: list[dict[str, str]] = []
    meta_entries: list[dict[str, str]] = []

    for key, val in slots.items():
        if key.startswith("table."):
            mid = key[6:]
            latex_snippet = f"% KS_TABLE_BEGIN:{mid}\n% KS_TABLE_END:{mid}"
        else:
            latex_snippet = f"\\ksval{{{key}}}"

        if key.startswith("meta."):
            group = meta_group
            bucket = meta_entries
        elif key.startswith("table1.") or key == "table.table1":
            group = "Table 1"
            bucket = table1_entries
        else:
            mid = key[6:] if key.startswith("table.") else key.split(".", 1)[0]
            group = model_labels.get(mid, mid)
            bucket = model_entries

        bucket.append({
            "key": key,
            "label": labels.get(key, key),
            "value": val,
            "group": group,
            "mustache": f"{{{{ks:{key}}}}}",
            "latex": latex_snippet,
        })

    return [*model_entries, *table1_entries, *meta_entries]


def _decode_b64(raw: Any) -> tuple[bytes | None, str | None]:
    if not isinstance(raw, str) or not raw.strip():
        return None, "contentBase64 必须是非空字符串。"
    compact = re.sub(r"\s+", "", raw)
    if len(compact) > (_MAX_INPUT_BYTES * 4) // 3 + 8:
        return None, "输入文档体积超过 20 MiB 上限。"
    try:
        data = base64.b64decode(compact, validate=True)
    except (binascii.Error, ValueError):
        return None, "contentBase64 不是有效的 Base64 编码。"
    return (None, "输入文档体积超过 20 MiB 上限。") if len(data) > _MAX_INPUT_BYTES else (data, None)


def _has_forbidden_xml_decl(data: bytes) -> bool:
    if _XML_XXE_RE.search(data):
        return True
    if data.startswith((b"\xff\xfe", b"\xfe\xff")) or b"\x00" in data[:128]:
        for enc in ("utf-16", "utf-16-le", "utf-16-be", "utf-32", "utf-32-le", "utf-32-be"):
            try:
                if _XML_XXE_RE.search(data.decode(enc, errors="ignore").encode("utf-8")):
                    return True
            except UnicodeError:
                continue
    return False


def _sanitize_refresh_filename(raw: Any, delivery_id: str, fmt: str) -> str:
    fallback = f"refreshed-{_unique_slug(delivery_id, 'manuscript')}.{fmt}"
    if not isinstance(raw, str) or not raw.strip():
        return fallback
    base = _UNSAFE_FNAME_RE.sub("_", _xml_safe(raw.strip()).replace("\\", "/").rsplit("/", 1)[-1]).strip(" .")
    if not base or ".." in base:
        return fallback
    suffix = f".{fmt}"
    stem = (base[: -len(suffix)] if base.lower().endswith(suffix) else base).strip(" .")[:120]
    return f"{stem}{suffix}" if stem else fallback
