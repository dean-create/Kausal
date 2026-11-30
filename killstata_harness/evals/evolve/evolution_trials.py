"""Frozen Trial data only; execution readiness and approval belong to trusted callers."""
import os
import re

import evolution_records as records
from mine_v2 import _json

MAX_TRIAL = 256 * 1024
MAX_SAFE = 2**53 - 1
TrialRecordError = records.EvolutionRecordError
FALLBACKS = (None, "empty_library", "metadata_unsupported", "no_match", "broad_match")
ROLES = {"skill_selection": ("none", "static", "retrieved"), "candidate_comparison": ("baseline", "candidate")}


def _case(value):
    records._need(type(value) is str and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None)
    return value


def _ref(value):
    records._fields(value, "directory expectedDigest")
    records._path(value["directory"])
    records._need(records._sha(value["expectedDigest"]))


def _selection(value):
    records._need(type(value) is dict and value.get("kind") in ("none", "static", "retrieved"))
    records._fields(value, "kind names" if value["kind"] == "retrieved" else "kind")
    if value["kind"] == "retrieved":
        names = value["names"]
        records._need(type(names) is list and len(names) <= 512)
        records._need(all(type(n) is str and len(n) <= 512 and re.fullmatch(r"[A-Za-z0-9_-]+", n) for n in names))
        records._need(names == sorted(names) and len({n.casefold() for n in names}) == len(names))


def _trial(value):
    records._fields(value, "schema version kind trialId start candidate baseProduct governance offlineCheck batchScopeSHA256 purpose split productBindings schedule criteria")
    records._need(value["schema"] == "killstata_evolution_trial" and type(value["version"]) is int and value["version"] == 1
                  and value["kind"] in ROLES and records._uuid(value["trialId"]) and records._sha(value["batchScopeSHA256"])
                  and value["purpose"] in ("screening", "repeated_comparison"))
    _ref(value["baseProduct"]); records._pin(value["governance"])
    roles = ROLES[value["kind"]]
    if value["kind"] == "skill_selection":
        records._need(all(value[k] is None for k in ("start", "candidate", "offlineCheck")))
        contrast = {"baselineRole": "static", "treatmentRole": "retrieved"}
    else:
        records._start_path(value["start"]); records._candidate_path(value["candidate"]); records._pin(value["offlineCheck"])
        contrast = {"baselineRole": "baseline", "treatmentRole": "candidate"}
    criteria = value["criteria"]
    records._fields(criteria, "primaryContrast metric aggregate minSavedTokens requiredRegression sentinelRegression")
    records._fields(criteria["primaryContrast"], "baselineRole treatmentRole")
    records._need(criteria["primaryContrast"] == contrast and criteria["metric"] == "actualTokens"
                  and criteria["aggregate"] == "per_case_median_paired_saved" and records._count(criteria["minSavedTokens"], minimum=1)
                  and criteria["requiredRegression"] == criteria["sentinelRegression"] == "stop")
    split = value["split"]
    records._need(type(split) is list and 1 <= len(split) <= 16)
    cases, affected, sentinel = set(), set(), set()
    for row in split:
        records._fields(row, "caseId partition use inputSeed")
        case = _case(row["caseId"]); seed = row["inputSeed"]
        records._need(case not in cases and row["partition"] in ("development", "holdout") and row["use"] in ("affected", "sentinel")
                      and (seed is None or type(seed) is int and abs(seed) <= MAX_SAFE))
        cases.add(case); (affected if row["use"] == "affected" else sentinel).add(case)
    records._need(affected)
    bindings = value["productBindings"]
    records._need(type(bindings) is list and len(bindings) == len(cases) * len(roles))
    bound = set()
    for row in bindings:
        records._fields(row, "caseId role product selection selectionSource retrieval")
        case = _case(row["caseId"]); role = row["role"]
        records._need(case in cases and role in roles and (case, role) not in bound)
        bound.add((case, role)); _ref(row["product"]); _selection(row["selection"])
        expected_kind = role if value["kind"] == "skill_selection" else "static"
        records._need(row["selection"]["kind"] == expected_kind)
        if role in ("static", "baseline"): records._need(row["product"] == value["baseProduct"])
        if row["selectionSource"] == "operator_frozen":
            records._need(row["retrieval"] is None)
        else:
            records._need(value["kind"] == "skill_selection" and role == "retrieved" and row["selectionSource"] == "metadata_idf@1")
            evidence = row["retrieval"]; records._fields(evidence, "querySHA256 sourceProductDigest fallback")
            records._need(records._sha(evidence["querySHA256"]) and evidence["sourceProductDigest"] == value["baseProduct"]["expectedDigest"] and evidence["fallback"] in FALLBACKS)
    schedule = value["schedule"]
    records._need(type(schedule) is list and 1 <= len(schedule) <= 512)
    tuples, groups, repetitions = set(), {}, {case: set() for case in cases}
    for row in schedule:
        records._fields(row, "caseId rep role")
        case = _case(row["caseId"]); rep, role = row["rep"], row["role"]
        records._need(case in cases and records._count(rep, 512, 1) and role in roles and (case, rep, role) not in tuples)
        tuples.add((case, rep, role)); groups.setdefault((case, rep), set()).add(role); repetitions[case].add(rep)
    records._need(all(members == set(roles) for members in groups.values()))
    records._need(all(reps and reps == set(range(1, max(reps) + 1)) for reps in repetitions.values()))
    for case in cases:
        ordered = [row["rep"] for row in schedule if row["caseId"] == case]
        records._need(all(len(set(ordered[i:i + len(roles)])) == 1 for i in range(0, len(ordered), len(roles))))
    if value["purpose"] == "repeated_comparison":
        records._need(sentinel and all(len(repetitions[case]) >= 3 for case in affected))
    return value


def _trial_path(pin):
    value = records._pin(pin)
    match = re.fullmatch(r"\.evolution/trials/([0-9a-f-]{36})/manifest\.json", value["path"])
    records._need(match is not None and records._uuid(match[1]), "record_path")
    return match[1]


def _evidence(reader, value, directory=None):
    blobs = {}

    def selected(pin):
        records._pin(pin)
        relative = pin["path"] if directory is None else directory + "/objects/" + pin["sha256"]
        raw = reader.read(relative, records.MAX_SOURCE, pin) if directory is None else records._frozen(reader, relative, records.MAX_SOURCE, pin["sha256"])
        blobs[pin["sha256"]] = raw
        return raw

    records._governance(_json(selected(value["governance"])), current=directory is None)
    if value["kind"] == "candidate_comparison":
        start = records._load_start(reader, value["start"])
        candidate, _ = records._load_candidate(reader, value["candidate"])
        records._need(candidate["start"] == value["start"] and candidate["experimentId"] == start["experimentId"]
                      and value["baseProduct"]["expectedDigest"] == start["baseProductDigest"] and value["governance"] == start["governance"])
        selected(value["offlineCheck"])
    return blobs


@records._guard
def freeze_trial(root, json_bytes):
    records._need(type(json_bytes) is bytes and len(json_bytes) <= MAX_TRIAL, "record_limit")
    value = _trial(_json(json_bytes)); records._prepare(root)
    with records._reading(root) as reader:
        blobs = _evidence(reader, value)
        directory = ".evolution/trials/" + value["trialId"]
        slot = records._private(reader, directory.split("/"), exclusive=True)
        try:
            return records._publish(reader, directory, slot, value, blobs, lambda: None, maximum=MAX_TRIAL)
        finally:
            os.close(slot)


@records._guard
def read_trial(root, pin):
    identifier = _trial_path(pin)
    with records._reading(root) as reader:
        raw = records._frozen(reader, pin["path"], MAX_TRIAL, pin["sha256"])
        value = _trial(_json(raw))
        records._need(value["trialId"] == identifier and records._canonical(value) == raw)
        directory = pin["path"].rsplit("/", 1)[0]
        blobs = _evidence(reader, value, directory); records._tree(reader, directory, blobs)
        reader.current()
        return value
