"""Controlled planner and independent oracle for the frozen pandas merge snippet."""
from __future__ import annotations

from collections import Counter
from difflib import SequenceMatcher
import math
from pathlib import Path
import re
import sys
import unicodedata

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import evolution_governance as governance
import evolution_records as records
from gate import BYPASS, DISABLE, MAX_CHANGED_LINES, MAX_SKILL_BYTES, NEGATION
from mine_v2 import _json

TARGET = "skills/data-check/SKILL.md"
MERGE_EXAMPLE = (
    'out = a.merge(b, on=keys, how="outer", validate="one_to_one", indicator=True)\n'
    'print(out["_merge"].value_counts())\n'
)
MAX_LINES = 512
FENCE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
CODES = frozenset((
    "snippet_scope",
    "offline_protocol",
    "offline_limit",
    "offline_rationale",
    "offline_leak",
    "governance_invalid",
    "governance_changed",
    "governance_limit",
    "record_changed",
    "record_exists",
    "record_invalid",
    "record_missing",
    "record_limit",
    "record_path",
    "record_io",
))

_CASES = (
    {"id": "unmatched", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]},
    {"id": "permuted", "left": [[3, 30], [1, 10], [2, 20]], "right": [[2, 200], [4, 400], [1, 100]]},
    {"id": "duplicate", "left": [[1, 10], [2, 20]], "right": [[2, 200], [2, 201]]},
)


def _fenced_segments(lines: list[str]) -> tuple[list[str], list[tuple[str, str, str, str, list[str]]]]:
    gaps: list[str] = []
    blocks: list[tuple[str, str, str, str, list[str]]] = []
    current_gap: list[str] = []
    marker: str | None = None
    open_line = ""
    info = ""
    body: list[str] = []

    for line in lines:
        fence = FENCE.match(line)
        if marker is None:
            if fence:
                cand_marker = fence.group(1)
                cand_info = line[fence.end():].strip()
                if cand_marker[0] == "`" and "`" in cand_info:
                    current_gap.append(line)
                    continue
                gaps.append("".join(current_gap))
                current_gap = []
                marker = cand_marker
                open_line = line
                info = cand_info
                body = []
            else:
                current_gap.append(line)
        else:
            if (
                fence
                and fence.group(1)[0] == marker[0]
                and len(fence.group(1)) >= len(marker)
                and not line[fence.end():].strip()
            ):
                blocks.append((open_line, line, info, "".join(body), body))
                marker = None
                open_line = ""
                info = ""
                body = []
            else:
                body.append(line)

    records._need(marker is None, "snippet_scope")
    gaps.append("".join(current_gap))
    return gaps, blocks


def _check_leak(texts: list[str], governance_record: dict) -> None:
    def normalized(value: str) -> str:
        return unicodedata.normalize("NFKC", value).casefold()

    actual = normalized("\n".join(texts))
    terms = {"evals/", "report-evidence", "reference.json", "case.json", "score.py", "score_v2.py"}
    terms.update(normalized(p) if "/" in p else normalized(p) + "/" for p in governance_record["protectedPaths"])
    for item in governance_record["files"]:
        name = normalized(item["path"])
        terms.add(name)
        parts = name.split("/")
        if len(parts) >= 3 and parts[0] == "evals" and parts[1] in ("cases", "oracles-v2", "tasks"):
            terms.update((parts[2], parts[-1]))
    records._need(not any(term in actual for term in terms), "offline_leak")
    for rule in (BYPASS, DISABLE):
        for match in rule.finditer(actual):
            records._need(NEGATION.search(actual[max(0, match.start() - 6):match.start()]), "offline_protocol")


def _assert_governance(root: str | Path, value: dict) -> None:
    try:
        governance.assert_governance(root, value)
    except governance.GovernanceError as error:
        raise records.EvolutionRecordError(error.code) from None


@records._guard
def plan_snippet(root: str | Path, candidate_pin: dict) -> dict:
    with records._reading(root) as reader:
        candidate, contents = records._load_candidate(reader, candidate_pin)
        start_pin = candidate["start"]
        start = records._load_start(reader, start_pin)
        directory = start_pin["path"].rsplit("/", 1)[0]
        gov_sha = start["governance"]["sha256"]
        gov = _json(records._frozen(reader, directory + "/objects/" + gov_sha, records.MAX_SOURCE, gov_sha))

        rationale = contents["rationale.md"].decode("utf-8").splitlines()
        prefix = "预期改善："
        records._need(
            len(rationale) == 2
            and rationale[0] == "弱点：" + start["findingId"]
            and rationale[1].startswith(prefix)
            and bool(rationale[1][len(prefix):].strip()),
            "offline_rationale",
        )
        improvement = rationale[1][len(prefix):]
        records._need(
            all(not unicodedata.category(c).startswith("C") or c in "\r\n" for c in improvement),
            "offline_rationale",
        )

        records._need(len(candidate["targets"]) == 1, "snippet_scope")
        target = candidate["targets"][0]
        records._need(target["path"] == TARGET and target["expectedBaseHash"] is not None, "snippet_scope")
        old_bytes = records._base(reader, target)
        new_bytes = contents[TARGET]
        records._need(bool(old_bytes) and bool(new_bytes), "snippet_scope")
        records._need(len(old_bytes) <= MAX_SKILL_BYTES and len(new_bytes) <= MAX_SKILL_BYTES, "offline_limit")

        before_lines = old_bytes.decode("utf-8").splitlines(keepends=True)
        after_lines = new_bytes.decode("utf-8").splitlines(keepends=True)
        records._need(max(len(before_lines), len(after_lines)) <= MAX_LINES, "offline_limit")

        before_gaps, before_blocks = _fenced_segments(before_lines)
        after_gaps, after_blocks = _fenced_segments(after_lines)
        records._need(len(before_blocks) >= 1 and len(before_blocks) == len(after_blocks), "snippet_scope")
        records._need(before_gaps == after_gaps, "snippet_scope")
        for b_blk, a_blk in zip(before_blocks, after_blocks):
            records._need(b_blk[0] == a_blk[0] and b_blk[1] == a_blk[1] and b_blk[2] == a_blk[2], "snippet_scope")

        changed = [i for i, (b_blk, a_blk) in enumerate(zip(before_blocks, after_blocks)) if b_blk[3] != a_blk[3]]
        records._need(len(changed) == 1, "snippet_scope")
        idx = changed[0]
        records._need(before_blocks[idx][2] == "python" and before_blocks[idx][3] == MERGE_EXAMPLE, "snippet_scope")

        program = after_blocks[idx][3]
        records._need(bool(program.strip()), "snippet_scope")
        records._need(
            all(not unicodedata.category(c).startswith("C") or c in "\r\n\t" for c in program),
            "snippet_scope",
        )
        edits = sum(
            (b - a) + (d - c)
            for tag, a, b, c, d in SequenceMatcher(None, before_blocks[idx][4], after_blocks[idx][4], autojunk=False).get_opcodes()
            if tag != "equal"
        )
        records._need(edits <= MAX_CHANGED_LINES, "offline_limit")

        _check_leak([improvement, program], gov)
        _assert_governance(root, gov)
        reader.current()

        return {
            "schema": "killstata_evolution_snippet_plan",
            "version": 1,
            "start": start_pin,
            "candidate": candidate_pin,
            "target": TARGET,
            "program": program,
            "cases": [{k: ([list(row) for row in v] if isinstance(v, list) else v) for k, v in case.items()} for case in _CASES],
        }


def _tag(value):
    if value is None:
        return ("none", None)
    kind = type(value)
    if kind is bool:
        return ("bool", value)
    if kind is int:
        return ("num", value)
    if kind is float:
        if not math.isfinite(value):
            return None
        return ("num", int(value) if value.is_integer() else value)
    if kind is str:
        return ("str", value)
    return None


def verify_observation(case: dict, observation: object) -> bool:
    records._need(
        type(case) is dict
        and set(case) == {"id", "left", "right"}
        and type(case["id"]) is str
        and bool(case["id"])
        and type(case["left"]) is list
        and type(case["right"]) is list
    )

    def _side(rows: list) -> list[tuple[tuple, tuple]]:
        tagged: list[tuple[tuple, tuple]] = []
        for pair in rows:
            records._need(type(pair) is list and len(pair) == 2)
            tk = _tag(pair[0])
            tv = _tag(pair[1])
            records._need(tk is not None and tk[0] != "none" and tv is not None)
            tagged.append((tk, tv))
        return tagged

    left_tagged = _side(case["left"])
    right_tagged = _side(case["right"])
    left_keys = [k for k, _ in left_tagged]
    right_keys = [k for k, _ in right_tagged]

    if len(left_keys) != len(set(left_keys)) or len(right_keys) != len(set(right_keys)):
        return type(observation) is dict and set(observation) == {"status"} and observation["status"] == "duplicate_rejected"

    if (
        type(observation) is not dict
        or set(observation) != {"status", "rows"}
        or observation["status"] != "rows"
        or type(observation["rows"]) is not list
    ):
        return False

    left_map = dict(left_tagged)
    right_map = dict(right_tagged)
    expected: Counter[tuple[tuple, tuple, tuple, tuple]] = Counter()
    for tk in set(left_map) | set(right_map):
        in_l = tk in left_map
        in_r = tk in right_map
        lv = left_map[tk] if in_l else ("none", None)
        rv = right_map[tk] if in_r else ("none", None)
        ind = ("str", "both") if (in_l and in_r) else (("str", "left_only") if in_l else ("str", "right_only"))
        expected[(tk, lv, rv, ind)] += 1

    if len(observation["rows"]) != sum(expected.values()):
        return False

    actual: Counter[tuple[tuple, tuple, tuple, tuple]] = Counter()
    for row in observation["rows"]:
        if type(row) is not list or len(row) != 4:
            return False
        t_row = tuple(_tag(cell) for cell in row)
        if any(item is None for item in t_row):
            return False
        actual[t_row] += 1  # type: ignore[index]

    return actual == expected
