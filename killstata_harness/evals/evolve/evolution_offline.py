"""Controlled offline check for text-only changes. Candidate bytes are data."""
from difflib import SequenceMatcher
import os
from pathlib import Path
import re
import sys
import unicodedata

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import evolution_governance as governance
import evolution_records as records
from gate import ANCHORS, BYPASS, DISABLE, INSTR_GROWTH, MAX_CHANGED_LINES, MAX_SKILL_BYTES, NEGATION
from mine_v2 import _json

MAX_LINES = 512
CHECK = "text_only@1"
FENCE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
STRUCTURE = re.compile(r"^\s*(?:#{1,6}\s|[-=]{2,}\s*$|[-+*]\s|\d+[.)]\s)|[`<>~\[\]\\]")
CODES = frozenset(("offline_structure", "offline_protocol", "offline_limit", "offline_rationale", "offline_leak",
                   "governance_invalid", "governance_changed", "governance_limit", "record_changed", "record_exists",
                   "record_invalid", "record_missing", "record_limit", "record_path", "record_io"))


def _front_matter(lines):
    if not lines or lines[0].rstrip("\r\n") != "---":
        return []
    end = next((i for i in range(1, len(lines)) if lines[i].rstrip("\r\n") == "---"), None)
    records._need(end is not None, "offline_structure")
    return lines[:end + 1]


def _protected(lines, header_length, is_base):
    marker, tail = None, False
    for index, line in enumerate(lines):
        stripped = line.rstrip("\r\n")
        if index < header_length:
            yield index
            continue
        if re.match(r"^[ \t]*##[ \t]+(?:方法卡|研究决定|研究正确性|交付)", line):
            tail = True
        fence = FENCE.match(line)
        if marker is not None:
            yield index
            if fence and fence[1][0] == marker[0] and len(fence[1]) >= len(marker) and not line[fence.end():].strip():
                marker = None
            continue
        if fence:
            marker = fence[1]
        if tail or fence or _structure(stripped) or is_base and any(word in line for word in ANCHORS):
            yield index
    records._need(marker is None, "offline_structure")


def _structure(line):
    return line.startswith(("    ", "\t")) or STRUCTURE.search(line) is not None


def _added(old, new, *, is_base):
    records._need(old and new, "offline_structure")
    # The existing prompt is trusted, but keep diff work bounded independently of candidate limits.
    records._need(len(old) <= MAX_SKILL_BYTES and len(new) <= MAX_SKILL_BYTES, "offline_limit")
    if is_base:
        records._need(len(new) <= len(old) * INSTR_GROWTH + 1024, "offline_limit")
    before, after = old.decode("utf-8").splitlines(keepends=True), new.decode("utf-8").splitlines(keepends=True)
    records._need(max(len(before), len(after)) <= MAX_LINES, "offline_limit")
    header = _front_matter(before)
    records._need((is_base or header) and header == _front_matter(after), "offline_structure")
    locked_before = set(_protected(before, len(header), is_base))
    locked_after = set(_protected(after, len(header), False))
    edits = 0
    added = []
    for tag, a, b, c, d in SequenceMatcher(None, before, after, autojunk=False).get_opcodes():
        if tag == "equal": continue
        records._need(locked_before.isdisjoint(range(a, b)) and locked_after.isdisjoint(range(c, d)), "offline_structure")
        edits += b - a + d - c
        added.extend(after[c:d])
    return edits, added


def _check_added(added, governance_record):
    for line in added:
        records._need(all(not unicodedata.category(c).startswith("C") or c in "\r\n" for c in line), "offline_structure")
    def normalized(value):
        return unicodedata.normalize("NFKC", value).casefold()
    actual = normalized("\n".join(line.rstrip("\r\n") for line in added))
    terms = {"evals/", "report-evidence", "reference.json", "case.json", "score.py", "score_v2.py"}
    terms.update(normalized(p) if "/" in p else normalized(p) + "/" for p in governance_record["protectedPaths"])
    for item in governance_record["files"]:
        name = normalized(item["path"])
        terms.add(name)
        parts = name.split("/")
        if len(parts) >= 3 and parts[0] == "evals" and parts[1] in ("cases", "oracles-v2", "tasks"):
            terms.update((parts[2], parts[-1]))
    records._need(not any(c.isdecimal() for c in actual) and not any(term in actual for term in terms), "offline_leak")
    for rule in (BYPASS, DISABLE):
        for match in rule.finditer(actual):
            records._need(NEGATION.search(actual[max(0, match.start() - 6):match.start()]), "offline_protocol")


def _current(reader, start_pin, pin):
    candidate, contents = records._load_candidate(reader, pin)
    records._need(candidate["start"] == start_pin, "control_offline_unavailable")
    start = records._load_start(reader, start_pin)
    directory = start_pin["path"].rsplit("/", 1)[0]
    sha = start["governance"]["sha256"]
    gov = _json(records._frozen(reader, directory + "/objects/" + sha, records.MAX_SOURCE, sha))
    rationale = contents["rationale.md"].decode("utf-8").splitlines()
    prefix = "预期改善："
    records._need(len(rationale) == 2 and rationale[0] == "弱点：" + start["findingId"]
                  and rationale[1].startswith(prefix) and rationale[1][len(prefix):].strip(), "offline_rationale")
    added, edits = [rationale[1][len(prefix):]], 0
    for target in candidate["targets"]:
        name = target["path"]
        changed, lines = _added(records._base(reader, target), contents[name], is_base=name == "base-instructions.md")
        edits += changed
        records._need(edits <= MAX_CHANGED_LINES, "offline_limit")
        added.extend(lines)
    _check_added(added, gov)
    return {"schema": "killstata_evolution_offline", "version": 1, "check": CHECK, "start": start_pin, "candidate": pin,
            "baseProductDigest": start["baseProductDigest"], "governance": start["governance"], "changedLines": edits}, gov


def _assert_governance(root, value):
    try:
        governance.assert_governance(root, value)
    except governance.GovernanceError as error:
        raise records.EvolutionRecordError(error.code) from None


def _directory(pin):
    experiment, ordinal = records._candidate_path(pin)
    return f".evolution/offline/{experiment}/{ordinal}"


@records._guard
def freeze_offline(root, candidate_pin):
    """A trusted operator can freeze a passing check once per immutable candidate."""
    directory = _directory(candidate_pin)
    with records._reading(root) as reader:
        candidate, _ = records._load_candidate(reader, candidate_pin)
        value, gov = _current(reader, candidate["start"], candidate_pin)
        slot = records._private(reader, directory.split("/"), exclusive=True)
        try:
            return records._publish(reader, directory, slot, value, {}, lambda: _assert_governance(root, gov))
        finally:
            os.close(slot)


@records._guard
def assert_offline_current(root, receipt, start_pin, candidate_pin):
    directory = _directory(candidate_pin)
    records._pin(receipt)
    records._need(receipt["path"] == directory + "/manifest.json", "control_offline_unavailable")
    with records._reading(root) as reader:
        raw = records._frozen(reader, receipt["path"], records.MAX_JSON, receipt["sha256"])
        value, gov = _current(reader, start_pin, candidate_pin)
        records._need(raw == records._canonical(value), "control_offline_unavailable")
        records._tree(reader, directory, set())
        _assert_governance(root, gov)
        reader.current()
        return value


def main():
    try:
        records._need(len(sys.argv) == 2)
        limit = 16 * 1024
        raw = sys.stdin.buffer.read(limit + 1)
        records._need(len(raw) <= limit, "record_limit")
        sys.stdout.buffer.write(records._canonical(freeze_offline(sys.argv[1], records._pin(_json(raw)))))
        return 0
    except Exception as error:
        code = getattr(error, "code", None)
        sys.stderr.write((code if code in CODES else "offline_invalid") + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
