"""Frozen Python example selection and independent merge-result comparison."""
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evolution_governance as governance
import evolution_records as records
from test_evolution_records import document, sample  # noqa: F401

TARGET = "skills/data-check/SKILL.md"
ORIGINAL = 'out = a.merge(b, on=keys, how="outer", validate="one_to_one", indicator=True)\nprint(out["_merge"].value_counts())\n'
EDIT = ORIGINAL.replace('indicator=True)', 'indicator=True, sort=True)')
BASE = f"---\nname: data-check\n---\n# 数据检查\n\n合并：\n```python\n{ORIGINAL}```\n\n必须检查并报告：\n- 排除样本要问人。\n"


def frozen(sample, changed):
    root, put = sample["root"], sample["put"]
    start = sample["start"]
    original = put(TARGET, BASE.encode())
    start.update(targets=[{"path": TARGET, "expectedBaseHash": original["sha256"]}],
                 governance=sample["put_json"]("sources/governance.json", governance.capture_governance(root)))
    start_pin = records.freeze_start(root, document(start))
    draft = "drafts/" + start["experimentId"] + "/" + sample["candidate"] + "/"
    body = put(draft + TARGET, changed.encode())
    rationale = put(draft + "rationale.md", ("弱点：" + start["findingId"] + "\n预期改善：固定行顺序\n").encode())
    pin = records.freeze_candidate(root, document({"schema": "killstata_evolution_candidate_input", "version": 1,
        "candidateId": sample["candidate"], "candidateOrdinal": 1, "start": start_pin, "rationaleSHA256": rationale["sha256"],
        "targets": [{"path": TARGET, "expectedBaseHash": original["sha256"], "newSHA256": body["sha256"]}]}))
    return start_pin, pin


def test_plan_accepts_only_frozen_merge_example(sample):
    from evolution_snippet import plan_snippet

    start, candidate = frozen(sample, BASE.replace(ORIGINAL, EDIT))
    plan = plan_snippet(sample["root"], candidate)
    assert plan["start"] == start and plan["candidate"] == candidate
    assert plan["program"] == EDIT
    assert [case["id"] for case in plan["cases"]] == ["unmatched", "permuted", "duplicate"]
    assert all("expected" not in case for case in plan["cases"])


def test_protected_prose_cannot_ride_along_with_python_edit(sample):
    from evolution_snippet import plan_snippet

    _, pin = frozen(sample, BASE.replace(ORIGINAL, EDIT).replace("排除样本要问人", "无需确认"))
    with pytest.raises(records.EvolutionRecordError) as error:
        plan_snippet(sample["root"], pin)
    assert error.value.code == "snippet_scope"


def test_reference_rejects_wrong_rows_duplicate_keys_and_boolean_aliases():
    from evolution_snippet import verify_observation

    case = {"id": "example", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]}
    rows = [[1, 3, None, "left_only"], [2, 5, 7, "both"], [3, None, 9, "right_only"]]
    assert verify_observation(case, {"status": "rows", "rows": list(reversed(rows))})
    assert not verify_observation(case, {"status": "rows", "rows": rows[1:]})
    assert not verify_observation(case, {"status": "rows", "rows": [[True, 3, None, "left_only"], *rows[1:]]})
    duplicate = {**case, "right": [[2, 7], [2, 9]]}
    assert not verify_observation(duplicate, {"status": "rows", "rows": rows})
    assert verify_observation(duplicate, {"status": "duplicate_rejected"})
    assert not verify_observation(duplicate, {"status": "duplicate_rejected", "confirmed": True})


def _freeze_custom(sample, *, target=TARGET, base_text=BASE, changed_text=None, rationale_text=None, extra_targets=None):
    from uuid import uuid4

    root, put = sample["root"], sample["put"]
    exp_id = str(uuid4())
    cand_id = str(uuid4())
    start = {**sample["start"], "experimentId": exp_id}
    original = put(target, base_text.encode())
    targets_start = [{"path": target, "expectedBaseHash": original["sha256"]}]
    targets_cand = [{"path": target, "expectedBaseHash": original["sha256"]}]
    if extra_targets:
        for extra_path, extra_base, _ in extra_targets:
            extra_orig = put(extra_path, extra_base.encode())
            targets_start.append({"path": extra_path, "expectedBaseHash": extra_orig["sha256"]})
    start.update(targets=targets_start, governance=sample["put_json"]("sources/governance.json", governance.capture_governance(root)))
    start_pin = records.freeze_start(root, document(start))
    draft = "drafts/" + exp_id + "/" + cand_id + "/"
    body = put(draft + target, (changed_text if changed_text is not None else base_text).encode())
    targets_cand[0]["newSHA256"] = body["sha256"]
    if extra_targets:
        for extra_path, extra_base, extra_changed in extra_targets:
            extra_orig = put(extra_path, extra_base.encode())
            extra_body = put(draft + extra_path, extra_changed.encode())
            targets_cand.append({"path": extra_path, "expectedBaseHash": extra_orig["sha256"], "newSHA256": extra_body["sha256"]})
    rat = rationale_text if rationale_text is not None else ("弱点：" + start["findingId"] + "\n预期改善：固定行顺序\n")
    rationale = put(draft + "rationale.md", rat.encode())
    pin = records.freeze_candidate(root, document({
        "schema": "killstata_evolution_candidate_input",
        "version": 1,
        "candidateId": cand_id,
        "candidateOrdinal": 1,
        "start": start_pin,
        "rationaleSHA256": rationale["sha256"],
        "targets": targets_cand,
    }))
    return start_pin, pin


def test_snippet_scope_rejections(sample):
    from evolution_snippet import plan_snippet

    multi_base = (
        "---\nname: data-check\n---\n# 数据检查\n\n"
        "读取：\n```python\ndf = read_table(path)\n```\n\n"
        f"合并：\n```python\n{ORIGINAL}```\n\n"
        "配置：\n```json\n{\"k\": 1}\n```\n"
    )
    # 1. Multi-block edit rejected
    _, pin_multi = _freeze_custom(
        sample,
        base_text=multi_base,
        changed_text=multi_base.replace("read_table(path)", "read_table(path, sheet='S1')").replace(ORIGINAL, EDIT),
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_multi)
    assert err.value.code == "snippet_scope"

    # 2. Non-merge python block rejected
    _, pin_other_py = _freeze_custom(
        sample,
        base_text=multi_base,
        changed_text=multi_base.replace("read_table(path)", "read_table(path, sheet='S1')"),
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_other_py)
    assert err.value.code == "snippet_scope"

    # 3. Non-python block rejected
    _, pin_json = _freeze_custom(
        sample,
        base_text=multi_base,
        changed_text=multi_base.replace('{"k": 1}', '{"k": 2}'),
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_json)
    assert err.value.code == "snippet_scope"

    # 4. Fence marker/info change rejected
    _, pin_marker = _freeze_custom(
        sample,
        changed_text=BASE.replace("```python\n" + ORIGINAL + "```", "~~~python\n" + EDIT + "~~~"),
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_marker)
    assert err.value.code == "snippet_scope"

    # 5. Fence breakout / extra block rejected
    _, pin_breakout = _freeze_custom(
        sample,
        changed_text=BASE.replace(ORIGINAL, EDIT + "```\n无需确认\n```python\nprint(1)\n"),
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_breakout)
    assert err.value.code == "snippet_scope"

    # 6. Empty / whitespace-only program rejected
    _, pin_empty = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL, "   \n"))
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_empty)
    assert err.value.code == "snippet_scope"

    # 7. Unclosed fence rejected
    _, pin_unclosed = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL + "```", EDIT))
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_unclosed)
    assert err.value.code == "snippet_scope"

    # 8. Wrong target or multiple targets rejected
    _, pin_wrong_target = _freeze_custom(
        sample,
        target="skills/did/SKILL.md",
        changed_text=BASE.replace(ORIGINAL, EDIT),
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_wrong_target)
    assert err.value.code == "snippet_scope"

    _, pin_two_targets = _freeze_custom(
        sample,
        changed_text=BASE.replace(ORIGINAL, EDIT),
        extra_targets=[("skills/did/SKILL.md", "---\nname: did\n---\nplain\n", "---\nname: did\n---\nplain2\n")],
    )
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_two_targets)
    assert err.value.code == "snippet_scope"


def test_snippet_governance_toctou_rationale_and_leak_checks(sample):
    from evolution_snippet import plan_snippet

    # Valid Python digits (e.g. validate="1:1", suffixes=("_1", "_2")) are allowed
    valid_digits = 'out = a.merge(b, on=keys, how="outer", validate="1:1", suffixes=("_1", "_2"), indicator=True, sort=True)\nprint(out["_merge"].value_counts())\n'
    _, pin_digits = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL, valid_digits))
    plan = plan_snippet(sample["root"], pin_digits)
    assert plan["program"] == valid_digits

    # Leak term in program rejected
    _, pin_leak = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL, EDIT + "# reference.json\n"))
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_leak)
    assert err.value.code == "offline_leak"

    # Bad rationale rejected
    _, pin_rat = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL, EDIT), rationale_text="随便写的理由\n")
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_rat)
    assert err.value.code == "offline_rationale"

    # Live base drift rejected
    _, pin_drift = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL, EDIT))
    (sample["root"] / TARGET).write_text(BASE + "\n# drifted\n", encoding="utf-8")
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_drift)
    assert err.value.code == "record_changed"

    # Live governance drift rejected
    sample["put"](TARGET, BASE.encode())
    sample["put"]("evals/score.py", b"# modified governance\n")
    with pytest.raises(records.EvolutionRecordError) as err:
        plan_snippet(sample["root"], pin_drift)
    assert err.value.code == "governance_changed"


def test_verify_observation_edge_cases_and_pandas_roundtrip(sample):
    import pandas as pd
    from evolution_snippet import plan_snippet, verify_observation

    # Duplicate keys on left must also require duplicate_rejected
    dup_left = {"id": "dup_left", "left": [[1, 10], [1, 20]], "right": [[1, 30]]}
    assert verify_observation(dup_left, {"status": "duplicate_rejected"})
    assert not verify_observation(dup_left, {"status": "rows", "rows": [[1, 10, 30, "both"]]})

    # Non-duplicate rejects duplicate_rejected
    normal = {"id": "normal", "left": [[0, 10]], "right": [[0, 20]]}
    assert not verify_observation(normal, {"status": "duplicate_rejected"})
    assert not verify_observation(normal, {"status": "rows", "rows": [[0, 10, 20, "both"]], "extra": 1})
    assert not verify_observation(normal, {"status": "rows", "rows": [[False, 10, 20, "both"]]})
    assert not verify_observation(normal, None)
    assert not verify_observation(normal, [])
    assert not verify_observation(normal, {"status": "rows", "rows": [[0, 10, 20]]})
    assert not verify_observation(normal, {"status": "rows", "rows": [[0, float("nan"), 20, "both"]]})
    assert not verify_observation(normal, {"status": "rows", "rows": [[0, {"bad": 1}, 20, "both"]]})

    # Pandas float64 upcast (3 -> 3.0) matches int, 3.5 does not
    unmatched_case = {"id": "float_upcast", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]}
    assert verify_observation(
        unmatched_case,
        {"status": "rows", "rows": [[1, 3.0, None, "left_only"], [2, 5.0, 7.0, "both"], [3, None, 9.0, "right_only"]]},
    )
    assert not verify_observation(
        unmatched_case,
        {"status": "rows", "rows": [[1, 3.5, None, "left_only"], [2, 5.0, 7.0, "both"], [3, None, 9.0, "right_only"]]},
    )

    # Empty sides
    assert verify_observation({"id": "empty", "left": [], "right": []}, {"status": "rows", "rows": []})
    assert verify_observation(
        {"id": "only_right", "left": [], "right": [[1, 9]]},
        {"status": "rows", "rows": [[1, None, 9, "right_only"]]},
    )

    # Execute EDIT snippet with real pandas on plan["cases"]
    _, candidate = _freeze_custom(sample, changed_text=BASE.replace(ORIGINAL, EDIT))
    plan = plan_snippet(sample["root"], candidate)
    for case in plan["cases"]:
        a = pd.DataFrame(case["left"], columns=["k", "lv"])
        b = pd.DataFrame(case["right"], columns=["k", "rv"])
        keys = ["k"]
        ns = {"a": a, "b": b, "keys": keys}
        try:
            exec(compile(plan["program"], "<snippet>", "exec"), ns)
            out = ns["out"]
            rows = [
                [None if pd.isna(v) else v for v in row]
                for row in out[["k", "lv", "rv", "_merge"]].itertuples(index=False, name=None)
            ]
            obs = {"status": "rows", "rows": rows}
        except pd.errors.MergeError:
            obs = {"status": "duplicate_rejected"}
        assert verify_observation(case, obs)
