"""标准模式 AST 审计正则最小字面量分析辅助（纯标准库）。"""
from __future__ import annotations

import re
from typing import Any

_QUANT_RE = re.compile(r"(?:\{\s*(\d*)\s*(?:,\s*(\d*)\s*)?\}|[*+?])[*+?]?")
_INLINE_FLAG_RE = re.compile(r"\(\?([imsxaLu-]+)\)")
_SCOPED_FLAG_RE = re.compile(r"\(\?[imsxaLu-]+:")
_NAMED_GROUP_RE = re.compile(r"\(\?P<[A-Za-z_][A-Za-z0-9_]*>")
_HEX_CHARS = frozenset("0123456789abcdefABCDEF")
_OCT_CHARS = frozenset("01234567")
_DEC_CHARS = frozenset("0123456789")


def _skip_regex_transparent(pat: str, idx: int, *, verbose: bool = False) -> int:
    n = len(pat)
    while idx < n:
        if pat.startswith("(?#", idx):
            end = pat.find(")", idx + 3)
            if end == -1:
                break
            idx = end + 1
            continue
        if verbose:
            ch = pat[idx]
            if ch.isspace():
                idx += 1
                continue
            if ch == "#":
                nl = pat.find("\n", idx + 1)
                idx = n if nl == -1 else nl + 1
                continue
        break
    return idx


def _consume_regex_quantifier(pat: str, idx: int, *, verbose: bool = False) -> tuple[int, bool]:
    scan_idx = _skip_regex_transparent(pat, idx, verbose=verbose)
    m = _QUANT_RE.match(pat, scan_idx)
    if not m:
        return idx, False
    tok = m.group(0)
    if tok[0] in ("*", "?"):
        return m.end(), True
    if tok[0] == "+":
        return m.end(), False
    lo_s, hi_s = m.group(1), m.group(2)
    if not lo_s and not hi_s:
        return idx, False
    lo_is_zero = (not lo_s) or (lo_s.strip("0") == "")
    return m.end(), lo_is_zero


def _skip_regex_char_class(pat: str, start: int) -> int | None:
    idx = start + 1
    if idx < len(pat) and pat[idx] == "^":
        idx += 1
    if idx < len(pat) and pat[idx] == "]":
        idx += 1
    while idx < len(pat):
        if pat[idx] == "\\" and idx + 1 < len(pat):
            idx += 2
            continue
        if pat[idx] == "]":
            return idx + 1
        idx += 1
    return None


def _skip_regex_group(pat: str, start: int) -> int | None:
    idx = start + 1
    depth = 1
    while idx < len(pat) and depth > 0:
        ch = pat[idx]
        if ch == "\\" and idx + 1 < len(pat):
            idx += 2
            continue
        if ch == "[":
            next_idx = _skip_regex_char_class(pat, idx)
            if next_idx is None:
                return None
            idx = next_idx
            continue
        if ch == "(":
            if pat.startswith("(?#", idx):
                end = pat.find(")", idx + 3)
                if end == -1:
                    return None
                idx = end + 1
                continue
            depth += 1
        elif ch == ")":
            depth -= 1
        idx += 1
    return idx if depth == 0 else None


def _consume_regex_escape(pat: str, idx: int) -> tuple[int, int] | None:
    """Parse a Python regex escape starting at ``pat[idx] == '\\\\'``.

    Returns ``(next_idx, atom_lits)`` or ``None`` if the escape is malformed.
    """
    n = len(pat)
    if idx + 1 >= n:
        return None
    esc = pat[idx + 1]
    if esc == "x":
        if idx + 4 > n or not all(c in _HEX_CHARS for c in pat[idx + 2 : idx + 4]):
            return None
        return idx + 4, 1
    if esc == "u":
        if idx + 6 > n or not all(c in _HEX_CHARS for c in pat[idx + 2 : idx + 6]):
            return None
        return idx + 6, 1
    if esc == "U":
        if idx + 10 > n:
            return None
        hex_part = pat[idx + 2 : idx + 10]
        if not all(c in _HEX_CHARS for c in hex_part):
            return None
        if int(hex_part, 16) > 0x10FFFF:
            return None
        return idx + 10, 1
    if esc == "N":
        if idx + 2 >= n or pat[idx + 2] != "{":
            return None
        close = pat.find("}", idx + 3)
        if close == -1 or close == idx + 3:
            return None
        return close + 1, 1
    if esc == "0":
        end = idx + 2
        if end < n and pat[end] in _OCT_CHARS:
            end += 1
            if end < n and pat[end] in _OCT_CHARS:
                end += 1
        return end, 1
    if esc in "123456789":
        if idx + 3 < n and pat[idx + 2] in _OCT_CHARS and pat[idx + 3] in _OCT_CHARS:
            if esc not in "0123":
                return None
            return idx + 4, 1
        if idx + 2 < n and pat[idx + 2] in _DEC_CHARS:
            return idx + 3, 0
        return idx + 2, 0
    atom_lits = 0 if esc in "sSdDwWbBAZnrftv" else 1
    return idx + 2, atom_lits


def _min_regex_literals(
    pat: str,
    idx: int = 0,
    *,
    in_group: bool = False,
    verbose: bool = False,
    depth: int = 0,
) -> tuple[int, int] | None:
    if depth > 200:
        return None
    branches = [0]
    while idx < len(pat):
        ch = pat[idx]
        if in_group and ch == ")":
            return min(branches), idx + 1
        if ch == "|":
            branches.append(0)
            idx += 1
            continue
        if verbose and ch == "#":
            nl = pat.find("\n", idx + 1)
            idx = len(pat) if nl == -1 else nl + 1
            continue
        if ch == "\\":
            parsed_esc = _consume_regex_escape(pat, idx)
            if parsed_esc is None:
                return None
            idx, atom_lits = parsed_esc
            idx, can_be_zero = _consume_regex_quantifier(pat, idx, verbose=verbose)
            if not can_be_zero:
                branches[-1] += atom_lits
            continue
        if ch == "[":
            next_idx = _skip_regex_char_class(pat, idx)
            if next_idx is None:
                return None
            idx, _ = _consume_regex_quantifier(pat, next_idx, verbose=verbose)
            continue
        if ch == "(":
            if pat.startswith("(?#", idx):
                end = pat.find(")", idx + 3)
                if end == -1:
                    return None
                idx = end + 1
                continue
            m_flag = _INLINE_FLAG_RE.match(pat, idx)
            if m_flag:
                flags_str = m_flag.group(1)
                pos_flags, _, neg_flags = flags_str.partition("-")
                if "x" in pos_flags:
                    verbose = True
                elif "x" in neg_flags:
                    verbose = False
                idx = m_flag.end()
                continue
            inner_start: int | None = None
            scoped_verbose = verbose
            if pat.startswith("(?:", idx):
                inner_start = idx + 3
            elif (m_scoped := _SCOPED_FLAG_RE.match(pat, idx)):
                inner_start = m_scoped.end()
                scoped_flags = m_scoped.group(0)[2:-1]
                pos_flags, _, neg_flags = scoped_flags.partition("-")
                if "x" in pos_flags:
                    scoped_verbose = True
                elif "x" in neg_flags:
                    scoped_verbose = False
            elif (m_named := _NAMED_GROUP_RE.match(pat, idx)):
                inner_start = m_named.end()
            elif pat.startswith("(?", idx):
                end_idx = _skip_regex_group(pat, idx)
                if end_idx is None:
                    return None
                idx, _ = _consume_regex_quantifier(pat, end_idx, verbose=verbose)
                continue
            else:
                inner_start = idx + 1
            sub = _min_regex_literals(pat, inner_start, in_group=True, verbose=scoped_verbose, depth=depth + 1)
            if sub is None:
                return None
            grp_min, next_idx = sub
            idx, can_be_zero = _consume_regex_quantifier(pat, next_idx, verbose=verbose)
            if not can_be_zero:
                branches[-1] += grp_min
            continue
        if ch == ")":
            return None
        if ch in ".^$*+?{}":
            idx += 1
            continue
        atom_lits = 0 if ch.isspace() else 1
        idx += 1
        idx, can_be_zero = _consume_regex_quantifier(pat, idx, verbose=verbose)
        if not can_be_zero:
            branches[-1] += atom_lits
    if in_group:
        return None
    return min(branches), idx


def _is_narrow_regex_filter(val: Any) -> bool:
    if not isinstance(val, str) or len(val) > 100_000:
        return False
    try:
        res = _min_regex_literals(val.strip())
    except Exception:
        return False
    if res is None:
        return False
    min_lits, _ = res
    return min_lits >= 2
