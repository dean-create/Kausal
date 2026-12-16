"""Stata .do 项目静态扫描、依赖图环检测、口径差标注与数值对账。"""
from __future__ import annotations

from functools import lru_cache
import json, math, os, re, stat, sys
from pathlib import Path
from typing import Any
from .fs_safety import safe_open_read_flags

__all__ = ["analyze_stata_project", "compare_stata_python"]

MAX_DO_FILES, MAX_DO_BYTES, MAX_COMPARE_ROWS, MAX_CYCLES = 100, 512 * 1024, 5000, 16

_PREFIX_RE = re.compile(
    r"^(?:(?:quietly|quietl|quiet|quie|qui|capture|captur|captu|capt|cap|noisily|noisil|noisi|nois|noi)(?:\s*:\s*|\s+)"
    r"|(?:eststo|xi|svy|bootstrap|bs|jackknife|jknife|statsby|rolling|nestreg|stepwise|fp|mfp|mi\s+est(?:imate)?)\b(?:[^:\"]|\"[^\"]*\")*:\s*"
    r"|(?:bysort|bys|by)\s+(?:[^:\"]|\"[^\"]*\")*:\s*)",
    re.IGNORECASE,
)
_DEP_RE = re.compile(r"^(do|run|include)\s+(?:\"([^\"]+)\"|([^\s,]+))", re.IGNORECASE)
_MACRO_RE = re.compile(r"^(global|local)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$", re.IGNORECASE)
_IO_RE = re.compile(r"^(import|export)\s+(delimited|excel)\s+(.+)$", re.IGNORECASE)
_DATA_OP_RE = re.compile(r"^(use|merge|append|save|saveold|outsheet)\s+(.+)$", re.IGNORECASE)
_USING_RE = re.compile(r"\busing\s+(?:\"([^\"]+)\"|([^\s,]+))", re.IGNORECASE)
_FIRST_PATH_RE = re.compile(r"^(?:\"([^\"]+)\"|([^\s,]+))")
_CMD_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\b(.*)$")
_OPT_ABSORB_RE = re.compile(r"\b(?:absorb|a)\(([^)]+)\)", re.IGNORECASE)
_OPT_CLUSTER_RE = re.compile(r"\b(?:vce\(\s*cl(?:u(?:s(?:t(?:e(?:r)?)?)?)?)?\s+([^)]+)\)|cl(?:u(?:s(?:t(?:e(?:r)?)?)?)?)?\(([^)]+)\))", re.IGNORECASE)
_VCE_ROBUST_RE = re.compile(r"\bvce\(\s*r(?:ob(?:ust)?)?\s*\)", re.IGNORECASE)
_OPT_ROBUST_RE = re.compile(r"\b(?:r|rob|robust)\b", re.IGNORECASE)
_DELIMIT_RE = re.compile(r"^#\s*d(?:el(?:imit)?)?\s*(;|cr\b)", re.IGNORECASE)
_XTSET_RE = re.compile(r"^xtset\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+([A-Za-z_][A-Za-z0-9_]*))?", re.IGNORECASE)
_WEIGHT_RE = re.compile(r"\[(?:fw|fweight|pw|pweight|aw|aweight|iw|iweight)\s*=", re.IGNORECASE)
_FE_OPT_RE = re.compile(r"\bfe\b", re.IGNORECASE)
_WS_RE = re.compile(r"\s+")

_EST_COMMANDS = {
    "reg", "regress", "areg", "reghdfe", "ivreghdfe", "ivreg2", "xtreg",
    "ppmlhdfe", "logit", "probit", "csdid", "did_imputation", "eventstudyinteract", "rdrobust",
}
_TABLE_COMMANDS = {"esttab", "outreg2"}
_CAVEAT_FN_MAP = {
    "reg": "regress", "regress": "regress", "ivreg2": "ivreg", "ivreghdfe": "ivreg",
    "ppmlhdfe": "poisson", "logit": "logit", "probit": "probit",
    "csdid": "callaway_santanna", "rdrobust": "rdplot", "xtreg": "panel",
}
_BUILTIN_RULES: dict[str, tuple[str, str, str, str]] = {
    "reghdfe": ("medium", "REGHDFE_SSC", "reghdfe 默认剔除单例观测并按 nested/nonnested 调整吸收固定效应自由度与聚类自由度。", "在 pyfixest.feols 中显式设置 fixef_rm='singleton' 与 ssc=pf.ssc(k_adj=True, k_fixef='nonnested', G_adj=True, G_df='min')。"),
    "areg": ("medium", "AREG_ABSORB_DF", "areg 将被吸收的固定效应维度始终计入自由度 k（即使嵌套于聚类变量中），与 reghdfe 存在差异。", "若需对齐 areg 口径，在 pyfixest.feols 中将 k_fixef 设为 'full' 并核对自由度 df_r。"),
    "ivreghdfe": ("medium", "IVREGHDFE_DF_KP", "ivreghdfe 涉及单例剔除、small 小样本自由度校正与 Kleibergen-Paap rk Wald F 统计量口径。", "优先用 pyfixest.feols('y ~ x1 + [endog ~ z] | fe', fixef_rm='singleton', ssc=pf.ssc(k_fixef='nonnested')) 并核对一阶段 KP F。"),
    "ivreg2": ("medium", "IVREG2_SMALL", "ivreg2 默认使用大样本卡方/z 推断（加 small 选项才做自由度校正）。", "对齐 linearmodels.IV2SLS 时核对 debiased=True/False 是否与 small 选项一致。"),
    "ppmlhdfe": ("medium", "PPMLHDFE_SEPARATION", "ppmlhdfe 会自动剔除完全分离（separated）观测，导致最终有效样本量 N 与普通泊松不同。", "优先使用 pyfixest.fepois(..., fixef_rm='singleton') 并对比剔除分离观测后的 N 与对数伪似然值。"),
    "csdid": ("medium", "CSDID_BSTRAP_WEIGHT", "csdid 默认参数涉及乘子自助法（wboot/bstrap）、对照组（never vs notyet）及加权口径差异。", "在 statspai.callaway_santanna 中优先设 bstrap=False 保证可复现；涉及加权时需核对权重归一化与对照组定义。"),
    "did_imputation": ("info", "DID_IMPUTATION_WEIGHT", "did_imputation（BJS）的未处理期基期筛选与事件期权重依赖首次处理期编码。", "对齐 statspai.did_imputation 或 pyfixest.did2s 时先核对未处理观测数与静态/动态事件期覆盖。"),
    "eventstudyinteract": ("info", "SUN_ABRAHAM_REF", "eventstudyinteract 使用队列交互权重，基准相对期与从不/最晚处理对照队列须与 Python 完全一致。", "使用 killstata_econometrics_engine.staggered_did.sun_abraham_es 或 pyfixest.event_study 并固定控制队列与基期。"),
    "rdrobust": ("medium", "RDROBUST_BW_CLUSTER", "rdrobust 对带宽选择器（bwselect）、核函数边界及 cluster/nnmatch 参数敏感。", "直接复用官方 rdrobust==2.1.2 并显式传入 c、p、kernel、bwselect 与 cluster。"),
}


def _err(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "code": code, "message": message}

@lru_cache(maxsize=1)
def _load_statspai_caveats() -> dict[str, dict[str, Any]]:
    try:
        data = json.loads((Path(__file__).resolve().parents[3] / "config" / "statspai-caveats.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    entries = data.get("entries") if isinstance(data, dict) else None
    return {str(e["fn"]): e for e in entries if isinstance(e, dict) and isinstance(e.get("fn"), str)} if isinstance(entries, list) else {}


def _read_regular_file(path: str, real_root: str) -> tuple[str | None, str | None]:
    try:
        if os.path.commonpath([real_root, os.path.realpath(path)]) != real_root:
            return None, "path_escape_rejected"
    except ValueError:
        return None, "path_escape_rejected"
    try:
        fd = os.open(path, safe_open_read_flags())
    except OSError:
        return None, "open_rejected"
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None, "non_regular_file"
        if st.st_size > MAX_DO_BYTES:
            return None, "file_too_large"
        chunks, total = [], 0
        while buf := os.read(fd, 65536):
            total += len(buf)
            if total > MAX_DO_BYTES:
                return None, "file_too_large"
            chunks.append(buf)
    finally:
        os.close(fd)
    raw = b"".join(chunks)
    for enc in ("utf-8-sig", "gb18030", "latin-1"):
        try:
            return raw.decode(enc), None
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1", errors="replace"), None


def _scan_do_files(root_dir: str) -> tuple[str, list[tuple[str, str]], list[str], list[dict[str, str]], bool]:
    real_root = os.path.realpath(root_dir)
    collected, rejected_symlinks, skipped, truncated, stack = [], [], [], False, [real_root]
    while stack:
        current = stack.pop()
        try:
            entries = sorted(os.scandir(current), key=lambda e: e.name)
        except OSError:
            continue
        subdirs: list[str] = []
        for entry in entries:
            rel = os.path.relpath(entry.path, real_root).replace(os.sep, "/")
            try:
                is_link = entry.is_symlink()
            except OSError:
                continue
            if is_link:
                if entry.name.lower().endswith(".do") or entry.is_dir(follow_symlinks=True):
                    rejected_symlinks.append(rel)
                continue
            if entry.is_dir(follow_symlinks=False):
                if entry.name not in (".git", "__pycache__", "node_modules", ".cache"):
                    subdirs.append(entry.path)
            elif entry.name.lower().endswith(".do"):
                if len(collected) >= MAX_DO_FILES:
                    truncated = True
                    continue
                content, reason = _read_regular_file(entry.path, real_root)
                if reason is not None or content is None:
                    if reason == "open_rejected":
                        rejected_symlinks.append(rel)
                    else:
                        skipped.append({"file": rel, "reason": reason or "read_error"})
                    continue
                collected.append((rel, content))
        stack.extend(reversed(subdirs))
    collected.sort(key=lambda pair: pair[0])
    return real_root, collected, sorted(rejected_symlinks), skipped, truncated


def _strip_block_comments(source: str) -> str:
    out, i, n, depth, in_q, cd, line_start = [], 0, len(source), 0, False, 0, True
    while i < n:
        ch, nxt = source[i], source[i + 1] if i + 1 < n else ""
        if depth > 0:
            if ch == "/" and nxt == "*":
                depth, i = depth + 1, i + 2
            elif ch == "*" and nxt == "/":
                depth, i, line_start = depth - 1, i + 2, False
            else:
                if ch == "\n":
                    out.append("\n")
                    line_start = True
                i += 1
        elif cd > 0:
            if ch == "`" and nxt == '"':
                cd, i = cd + 1, i + 2
                out.append('`"')
            elif ch == '"' and nxt == "'":
                cd, i = cd - 1, i + 2
                out.append('"\'')
            else:
                out.append(ch)
                if ch == "\n":
                    line_start = True
                i += 1
        elif in_q:
            out.append(ch)
            in_q = ch not in ('"', "\n")
            if ch == "\n":
                line_start = True
            i += 1
        elif line_start and ch == "*":
            nl = source.find("\n", i)
            i = n if nl < 0 else nl
        elif ch == "/" and nxt == "/" and (line_start or source[i - 1].isspace()):
            if i + 2 < n and source[i + 2] == "/":
                out.append("///")
            nl = source.find("\n", i)
            i = n if nl < 0 else nl
        elif ch == "`" and nxt == '"':
            cd, i, line_start = 1, i + 2, False
            out.append('`"')
        elif ch == '"':
            in_q, i, line_start = True, i + 1, False
            out.append(ch)
        elif ch == "/" and nxt == "*":
            depth, i, line_start = 1, i + 2, False
        else:
            out.append(ch)
            line_start = True if ch == "\n" else (line_start and ch in (" ", "\t"))
            i += 1
    return "".join(out)

def _iter_stata_unquoted(text: str):
    in_q, cd, i, n = False, 0, 0, len(text)
    while i < n:
        ch, nxt = text[i], text[i + 1] if i + 1 < n else ""
        if cd > 0:
            if ch == "`" and nxt == '"':
                cd, i = cd + 1, i + 2
            elif ch == '"' and nxt == "'":
                cd, i = cd - 1, i + 2
            else:
                i += 1
        elif in_q:
            in_q, i = (ch != '"'), i + 1
        elif ch == "`" and nxt == '"':
            cd, i = 1, i + 2
        elif ch == '"':
            in_q, i = True, i + 1
        else:
            yield i, ch, nxt
            i += 1

def _strip_line_comment(line: str) -> tuple[str, bool]:
    if line.lstrip().startswith("*"):
        return "", False
    for i, ch, nxt in _iter_stata_unquoted(line):
        if ch == "/" and nxt == "/" and (i == 0 or line[i - 1].isspace()):
            return line[:i].rstrip(), (i + 2 < len(line) and line[i + 2] == "/")
    return line.rstrip(), False

def _split_stata(text: str, sep: str, *, maxsplit: int = -1, parens: bool = False) -> list[str]:
    parts, start, pdepth = [], 0, 0
    for i, ch, _ in _iter_stata_unquoted(text):
        if parens and ch in "([":
            pdepth += 1
        elif parens and ch in ")]" and pdepth > 0:
            pdepth -= 1
        elif ch == sep and pdepth == 0 and (maxsplit < 0 or len(parts) < maxsplit):
            parts.append(text[start:i])
            start = i + 1
    parts.append(text[start:])
    return parts

def _split_cmd_options(stmt: str) -> tuple[str, str]:
    parts = _split_stata(stmt, ",", maxsplit=1, parens=True)
    return (parts[0], parts[1]) if len(parts) == 2 else (parts[0], "")

def _has_robust_opt(opts: str) -> bool:
    if _VCE_ROBUST_RE.search(opts):
        return True
    out, pdepth = [], 0
    for _, ch, _ in _iter_stata_unquoted(opts):
        if ch in "([":
            pdepth += 1
        elif ch in ")]" and pdepth > 0:
            pdepth -= 1
        elif pdepth == 0:
            out.append(ch)
    return bool(_OPT_ROBUST_RE.search("".join(out)))

def _logical_statements(source: str) -> list[tuple[int, str]]:
    cleaned = _strip_block_comments(source.replace("\r\n", "\n").replace("\r", "\n"))
    stmts: list[tuple[int, str]] = []
    buf: list[str] = []
    start_line, continuing, semi_mode = 0, False, False

    def _flush() -> None:
        nonlocal continuing
        joined = " ".join(buf).strip()
        if joined:
            stmts.append((start_line, joined))
        buf.clear()
        continuing = False

    for lineno, raw_line in enumerate(cleaned.split("\n"), start=1):
        dm = _DELIMIT_RE.match(raw_line.strip())
        if dm:
            _flush()
            semi_mode = dm.group(1) == ";"
            continue
        part, has_cont = _strip_line_comment(raw_line)
        if semi_mode:
            segs = _split_stata(part, ";")
            for seg_idx, seg in enumerate(segs):
                s = seg.strip()
                if s:
                    if not buf:
                        start_line = lineno
                    buf.append(s)
                if seg_idx < len(segs) - 1:
                    _flush()
            continue
        if continuing:
            if part.strip():
                buf.append(part.strip())
            if not has_cont:
                _flush()
            continue
        if not part.strip():
            continue
        start_line = lineno
        if has_cont:
            buf, continuing = [part.strip()], True
        else:
            stmts.append((lineno, part.strip()))
    _flush()
    return stmts


def _resolve_do_target(src_rel: str, raw_target: str, known: set[str]) -> tuple[str, bool]:
    norm_raw = raw_target.strip().replace("\\", "/")
    if not norm_raw or norm_raw.startswith("/") or "$" in norm_raw or "`" in norm_raw:
        return norm_raw, False
    src_parent = Path(src_rel).parent
    for base in (src_parent / norm_raw, Path(norm_raw)):
        candidates = [base] if base.suffix.lower() == ".do" else [base, Path(f"{base}.do")]
        for cand in candidates:
            posix = os.path.normpath(cand.as_posix()).replace(os.sep, "/")
            if not posix.startswith("..") and posix in known:
                return posix, True
    return norm_raw, False


def _find_cycles(nodes: list[str], edges: list[dict[str, Any]]) -> list[list[str]]:
    adj: dict[str, list[str]] = {n: [] for n in nodes}
    for e in edges:
        if e["resolved"] and e["from"] in adj:
            adj[e["from"]].append(e["to"])
    state, stack, cycles, seen = {}, [], [], set()

    def dfs(u: str) -> None:
        if len(cycles) >= MAX_CYCLES:
            return
        state[u] = 1
        stack.append(u)
        for v in adj.get(u, ()):
            st = state.get(v, 0)
            if st == 1:
                cyc = stack[stack.index(v):] + [v]
                if tuple(cyc) not in seen:
                    seen.add(tuple(cyc))
                    cycles.append(cyc)
            elif st == 0:
                dfs(v)
        stack.pop()
        state[u] = 2

    for node in nodes:
        if state.get(node, 0) == 0:
            dfs(node)
    return cycles


def _command_warnings(rel: str, line: int, cmd: str, stmt: str, caveats: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    low = cmd.lower()
    _, opts = _split_cmd_options(stmt)
    def add_warn(sev: str, code: str, msg: str, sug: str, source: str = "builtin") -> None:
        out.append({"file": rel, "line": line, "command": low, "severity": sev, "code": code, "message": msg, "suggestion": sug, "source": source})

    if low in ("reg", "regress"):
        if _OPT_CLUSTER_RE.search(opts):
            add_warn("medium", "CLUSTER_CRV1", "Stata 聚类标准误采用 CRV1（G/(G-1) * (N-1)/(N-k)）小样本校正。", "使用 pyfixest.feols(..., vcov={'CRV1': 'cluster_var'}, ssc=pf.ssc(k_adj=True, G_adj=True))。")
        elif _has_robust_opt(opts):
            add_warn("medium", "ROBUST_HC1_VS_HC0", "Stata regress, robust 默认采用 HC1 小样本校正，而 statsmodels 默认 HC0。", "在 pyfixest.feols 中使用 vcov='hetero' 或 statsmodels 中显式指定 cov_type='HC1'。")
    elif low == "xtreg" and _FE_OPT_RE.search(opts):
        add_warn("medium", "XTREG_FE_CLUSTER_DF", "xtreg, fe 配合聚类/稳健标准误时与普通 OLS/reghdfe 的 dfk 与自由度口径存在差异。", "使用 pyfixest.feols('y ~ x | id', vcov={'CRV1': 'id'}, ssc=pf.ssc(k_adj=True, k_fixef='nonnested')) 并核对 df_r 与 G。")
    elif low in _BUILTIN_RULES:
        sev, code, msg, sug = _BUILTIN_RULES[low]
        add_warn("high" if low == "csdid" and _WEIGHT_RE.search(stmt) else sev, code, msg, sug)
    if low in ("logit", "probit") and _WEIGHT_RE.search(stmt):
        add_warn("medium", "DISCRETE_WEIGHT_SE", f"{low} 含权重选项，频率/概率权重下有效样本量 N 与稳健 SE 需与 Stata 对齐。", "优先使用 statsmodels GLM/Logit/Probit 并显式核对 N 与标准误口径。")
    fn = _CAVEAT_FN_MAP.get(low)
    entry = caveats.get(fn) if fn else None
    sev_rank = {"info": 0, "low": 1, "medium": 2, "high": 3}
    entry_sev = str(entry.get("severity", "info")) if entry else "info"
    if entry and not any(w["source"] == "builtin" and sev_rank.get(w["severity"], 0) >= sev_rank.get(entry_sev, 0) for w in out):
        add_warn(entry_sev, f"STATSPAI_{fn.upper()}", str(entry.get("summary", "")), str(entry.get("recommendedAlternative", "")), "statspai_caveats")
    return out


def _extract_cluster_vars(opts: str) -> list[str]:
    cl_m = _OPT_CLUSTER_RE.search(opts)
    return [tok for tok in (cl_m.group(1) or cl_m.group(2) or "").split(",", 1)[0].split() if tok] if cl_m else []

def _translate_skeleton(commands: list[dict[str, Any]], panel_ids: dict[int, str | None] | None = None) -> str:
    lines = ["# 由 Kausal 确定性静态分析生成的迁移骨架（运行前请核对变量名、样本筛选与权重口径）", "import pyfixest as pf", "from killstata_econometrics_engine import save_result", "", "SSC_STATA = pf.ssc(k_adj=True, k_fixef='nonnested', G_adj=True, G_df='min')", ""]
    if not commands:
        return "\n".join([*lines, "# 未在 .do 文件中识别到核心估计命令。"])
    idx = 0
    for c_pos, item in enumerate(commands):
        if item["kind"] != "estimate":
            lines.append(f"# {item['file']}:{item['line']} (table) | {item['raw']}")
            continue
        idx += 1
        cmd, raw = item["command"], item["raw"]
        main, opts = _split_cmd_options(raw)
        raw_tokens = re.sub(r"\[[^\]]*\]", "", main).split()[1:]
        vars_part = raw_tokens[:next((i for i, t in enumerate(raw_tokens) if t in ("if", "in")), len(raw_tokens))]
        y, rhs = vars_part[0] if vars_part else "y", " + ".join(vars_part[1:]) if len(vars_part) > 1 else "x"
        abs_m = _OPT_ABSORB_RE.search(opts)
        fe = " + ".join(abs_m.group(1).split()) if abs_m else ""
        cluster = " + ".join(_extract_cluster_vars(opts))
        vcov = f"{{'CRV1': {cluster!r}}}" if cluster else ("'hetero'" if _has_robust_opt(opts) else "'iid'")
        formula = f"{y} ~ {rhs} | {fe}" if fe else f"{y} ~ {rhs}"
        lines.append(f"# {item['file']}:{item['line']} | {raw}")
        if cmd == "xtreg":
            if _FE_OPT_RE.search(opts):
                pid = (panel_ids or {}).get(c_pos)
                xt_fml = f"{y} ~ {rhs} | {pid or 'panel_id'}"
                todo = "" if pid else "# TODO: specify panel FE（未检测到 xtset 面板个体变量，请将 panel_id 替换为实际个体列）\n"
                lines.append(f"{todo}m{idx} = pf.feols({xt_fml!r}, data=df, vcov={vcov}, ssc=SSC_STATA, fixef_rm='singleton')")
            else:
                lines.append(f"# TODO: xtreg 随机效应请改用 linearmodels.RandomEffects 或 fit_panel(..., model_type='re')（参考公式：{formula}）")
        elif cmd in ("reg", "regress", "areg", "reghdfe"):
            lines.append(f"m{idx} = pf.feols({formula!r}, data=df, vcov={vcov}, ssc=SSC_STATA, fixef_rm='singleton')")
        elif cmd in ("ivreghdfe", "ivreg2"):
            lines.append(f"# TODO: 核对工具变量语法 [endog ~ z1 + z2]\nm{idx} = pf.feols({formula!r}, data=df, vcov={vcov}, ssc=SSC_STATA)")
        elif cmd == "ppmlhdfe":
            lines.append(f"m{idx} = pf.fepois({formula!r}, data=df, vcov={vcov}, fixef_rm='singleton')")
        elif cmd == "csdid":
            lines.append(f"import statspai as sp\nm{idx} = sp.callaway_santanna(df, y={y!r}, g='gvar', t='year', i='id', bstrap=False)  # TODO: 核对 ivar/time/gvar")
        elif cmd == "did_imputation":
            lines.append(f"import statspai as sp\nm{idx} = sp.did_imputation(df, y={y!r}, group='id', time='year', first_treat='gvar')  # TODO: 核对列名")
        elif cmd == "eventstudyinteract":
            lines.append(f"# TODO: 改用 staggered_did.sun_abraham_es 或 pyfixest.event_study 复现 {y}")
        elif cmd == "rdrobust":
            x_var = vars_part[1] if len(vars_part) > 1 else "x"
            lines.append(f"from rdrobust import rdrobust\nm{idx} = rdrobust(df[{y!r}], df[{x_var!r}], c=0)  # TODO: 核对 c/p/kernel/bwselect")
        else:
            lines.append(f"# TODO: 使用 statsmodels 迁移 {cmd}（公式参考：{formula}）")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _build_agent_prompt(file_count: int, cmd_count: int, warn_count: int, has_cycle: bool) -> str:
    cycle_note = "注意：检测到循环 do/include 引用，请先打破依赖环后再按拓扑顺序执行。" if has_cycle else ""
    return (
        f"请将已扫描的 Stata 项目（共 {file_count} 个 .do 文件、{cmd_count} 条核心命令、{warn_count} 条口径差提醒）"
        "迁移为可复现的单个 Python 脚本（保持原始数据只读）。"
        "优先复用 pyfixest（显式对齐 ssc 与 fixef_rm='singleton'）、linearmodels、rdrobust 或 statspai，"
        "并在干净目录中完整重放与保存结果。若本机已启用 kausal_stata，请补充运行跨栈对账并核验 |Δ| < 1e-8。"
        f"{cycle_note}"
    )


def analyze_stata_project(params: dict[str, Any]) -> dict[str, Any]:
    """安全扫描目录下 .do 脚本并提取依赖图、宏、数据依赖、口径警告与 Python 骨架。"""
    if not isinstance(params, dict) or not isinstance(params.get("rootDir"), str):
        return _err("INVALID_ROOT_DIR", "rootDir 必须是字符串路径。")
    root_dir = params["rootDir"].strip()
    if not root_dir or "\x00" in root_dir:
        return _err("INVALID_ROOT_DIR", "rootDir 路径无效。")
    try:
        st = os.lstat(root_dir)
    except OSError:
        return _err("ROOT_DIR_NOT_FOUND", "指定目录不存在或无法访问。")
    if stat.S_ISLNK(st.st_mode):
        return _err("SYMLINK_REJECTED", "拒绝扫描符号链接目录。")
    if not stat.S_ISDIR(st.st_mode):
        return _err("INVALID_ROOT_DIR", "rootDir 必须是普通目录。")

    real_root, file_items, rejected_symlinks, skipped, truncated = _scan_do_files(root_dir)
    files, caveats = [rel for rel, _ in file_items], _load_statspai_caveats()
    known = set(files)
    edges, macros, data_deps, commands, warnings = [], [], [], [], []
    panel_ids: dict[int, str | None] = {}
    project_panel_id: str | None = None

    for rel, content in file_items:
        file_panel_id: str | None = None
        for line, raw_stmt in _logical_statements(content):
            stmt = raw_stmt
            while (nxt := _PREFIX_RE.sub("", stmt, count=1).strip()) != stmt:
                stmt = nxt
            if not stmt:
                continue
            if xt_m := _XTSET_RE.match(stmt):
                file_panel_id = project_panel_id = xt_m.group(1)
                continue
            if dep_m := _DEP_RE.match(stmt):
                target, resolved = _resolve_do_target(rel, dep_m.group(2) or dep_m.group(3) or "", known)
                edges.append({"from": rel, "to": target, "kind": dep_m.group(1).lower(), "line": line, "resolved": resolved})
                continue
            if mac_m := _MACRO_RE.match(stmt):
                macros.append({"file": rel, "line": line, "scope": mac_m.group(1).lower(), "name": mac_m.group(2), "value": (mac_m.group(3) or "").strip()[:200]})
                continue
            if io_m := _IO_RE.match(stmt):
                rest = io_m.group(3).strip()
                um = _USING_RE.search(rest) or _FIRST_PATH_RE.match(rest)
                target = (um.group(1) or um.group(2)) if um else rest[:120]
                data_deps.append({"file": rel, "line": line, "op": f"{io_m.group(1).lower()} {io_m.group(2).lower()}", "target": target[:200]})
                continue
            if dat_m := _DATA_OP_RE.match(stmt):
                op, rest = dat_m.group(1).lower(), dat_m.group(2).strip()
                um = _USING_RE.search(rest) if op in ("merge", "append", "outsheet") else (_USING_RE.search(rest) or _FIRST_PATH_RE.match(rest))
                if um:
                    data_deps.append({"file": rel, "line": line, "op": op, "target": (um.group(1) or um.group(2))[:200]})
                continue
            if not (cmd_m := _CMD_RE.match(stmt)):
                continue
            cmd = cmd_m.group(1).lower()
            if cmd in _EST_COMMANDS:
                if cmd == "xtreg":
                    panel_ids[len(commands)] = file_panel_id or project_panel_id
                _, stmt_opts = _split_cmd_options(stmt)
                commands.append({"file": rel, "line": line, "command": cmd, "raw": stmt[:300], "kind": "estimate", "clusters": _extract_cluster_vars(stmt_opts)})
                warnings.extend(_command_warnings(rel, line, cmd, stmt, caveats))
            elif cmd in _TABLE_COMMANDS:
                commands.append({"file": rel, "line": line, "command": cmd, "raw": stmt[:300], "kind": "table"})

    cycles = _find_cycles(files, edges)
    return {
        "ok": True, "rootDir": real_root, "fileCount": len(files), "files": files, "edges": edges,
        "hasCycle": bool(cycles), "cycles": cycles, "macros": macros, "dataDeps": data_deps,
        "commands": commands, "warnings": warnings, "rejectedSymlinks": rejected_symlinks,
        "skippedFiles": skipped, "truncated": truncated,
        "pythonSkeleton": _translate_skeleton(commands, panel_ids=panel_ids),
        "agentPrompt": _build_agent_prompt(len(files), len(commands), len(warnings), bool(cycles)),
    }


def _index_rows(raw_rows: Any, field: str) -> tuple[list[tuple[str, dict[str, Any]]] | None, str | None]:
    if not isinstance(raw_rows, list) or len(raw_rows) > MAX_COMPARE_ROWS:
        return None, f"{field} 必须是数组且条目数不超过 {MAX_COMPARE_ROWS}。"
    out: list[tuple[str, dict[str, Any]]] = []
    for idx, row in enumerate(raw_rows):
        if not isinstance(row, dict):
            return None, f"{field}[{idx}] 必须是对象。"
        raw_name = row.get("name") if "name" in row else row.get("variable")
        if not isinstance(raw_name, str) or not raw_name.strip():
            return None, f"{field}[{idx}].name 必须是非空字符串。"
        est, se = row.get("estimate"), row.get("se")
        est_f = float(est) if type(est) in (int, float) and math.isfinite(float(est)) else None
        se_f = float(se) if type(se) in (int, float) and math.isfinite(float(se)) else None
        out.append((_WS_RE.sub(" ", raw_name.strip()).lower(), {"name": raw_name.strip(), "estimate": est_f, "se": se_f}))
    return out, None


def compare_stata_python(params: dict[str, Any]) -> dict[str, Any]:
    """按变量名对账 Stata 与 Python 估计系数，分级输出 green/yellow/red/missing。"""
    if not isinstance(params, dict):
        return _err("INVALID_COMPARE_INPUT", "对账参数必须是 JSON 对象。")
    tol = params.get("tol", 1e-8)
    if type(tol) not in (int, float) or not math.isfinite(float(tol)) or float(tol) <= 0.0:
        return _err("INVALID_COMPARE_INPUT", "tol 必须是正有限数值。")
    tol_f = float(tol)
    st_list, err = _index_rows(params.get("stataRows"), "stataRows")
    if err or st_list is None:
        return _err("INVALID_COMPARE_INPUT", err or "stataRows 无效。")
    py_list, err = _index_rows(params.get("pythonRows"), "pythonRows")
    if err or py_list is None:
        return _err("INVALID_COMPARE_INPUT", err or "pythonRows 无效。")
    st_map, py_map = dict(st_list), dict(py_list)
    order = list(st_map) + [k for k in py_map if k not in st_map]
    counts, rows = {"green": 0, "yellow": 0, "red": 0, "missing": 0}, []
    for key in order:
        s_row, p_row = st_map.get(key), py_map.get(key)
        s_est, p_est = (s_row["estimate"] if s_row else None), (p_row["estimate"] if p_row else None)
        s_se, p_se = (s_row["se"] if s_row else None), (p_row["se"] if p_row else None)
        diff: float | None = None
        if s_est is None or p_est is None:
            status = "missing"
        else:
            diff = abs(p_est - s_est)
            same_sign = (s_est > 0 and p_est > 0) or (s_est < 0 and p_est < 0) or (s_est == 0 and p_est == 0)
            status = "green" if diff < tol_f else ("yellow" if same_sign and diff < 1e-2 else "red")
        counts[status] += 1
        rows.append({
            "name": (s_row or p_row)["name"], "stataEstimate": s_est, "pythonEstimate": p_est, "diff": diff,
            "stataSe": s_se, "pythonSe": p_se, "seDiff": abs(p_se - s_se) if s_se is not None and p_se is not None else None,
            "status": status,
        })
    return {"ok": True, "tol": tol_f, "rows": rows, "summary": {"total": len(rows), **counts}}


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
    handlers = {"analyze_stata_project": analyze_stata_project, "compare_stata_python": compare_stata_python}
    op = req.get("op") if isinstance(req, dict) else None
    print(json.dumps(handlers[op](req.get("params")) if op in handlers else _err("UNKNOWN_OP", f"不支持的操作：{op!r}。"), ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
