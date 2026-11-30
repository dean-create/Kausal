"""Offline checks exercise frozen synthetic proposals as data only."""
from pathlib import Path
import subprocess
import sys

import pytest

import evolution_governance as governance
import evolution_records as records
import gate
from test_evolution_records import document, sample


def candidate(sample, old=None, new=None, *, rationale=None, target="base-instructions.md"):
    f = sample
    put, root = f["put"], f["root"]
    old = old if old is not None else f["original"]
    new = new if new is not None else old + "读过的数据先复用已保存的画像。\n".encode()
    base = put("config/" + target if target == "base-instructions.md" else target, old)
    target_record = {"path": target, "expectedBaseHash": base["sha256"]}
    f["start"]["targets"] = [target_record]
    put("evals/oracles-v2/public-holdout-marker.json", b'{"private": "ANSWER_PRIVATE_CANARY"}\n')
    put("config/method-requirements.json", b"{}\n")
    f["start"]["governance"] = f["put_json"]("sources/governance.json", governance.capture_governance(root))
    start = records.freeze_start(root, document(f["start"]))
    directory = f"drafts/{f['start']['experimentId']}/{f['candidate']}"
    body = put(directory + "/" + target, new)
    rationale = rationale if rationale is not None else "弱点：" + f["start"]["findingId"] + "\n预期改善：减少重复读取。\n"
    rat = put(directory + "/rationale.md", rationale.encode())
    draft = {"schema": "killstata_evolution_candidate_input", "version": 1, "candidateId": f["candidate"], "candidateOrdinal": 1, "start": start,
             "targets": [{**target_record, "newSHA256": body["sha256"]}], "rationaleSHA256": rat["sha256"]}
    return start, records.freeze_candidate(root, document(draft))


def test_no_generated_execution_and_receipt_is_immutable_and_bound(sample, monkeypatch):
    root = sample["root"]
    start, pin = candidate(sample)
    import evolution_offline as offline

    def fail(*_):
        pytest.fail("legacy execution or plaintext leak scanner ran")
    for name in ("check", "apply", "run_snippet_tests", "leak_terms"):
        monkeypatch.setattr(gate, name, fail)
    receipt = offline.freeze_offline(root, pin)
    assert receipt["path"] == f".evolution/offline/{sample['start']['experimentId']}/1/manifest.json"
    assert offline.assert_offline_current(root, receipt, start, pin)["candidate"] == pin
    assert (root / receipt["path"]).stat().st_mode & 0o777 == 0o444
    with pytest.raises(records.EvolutionRecordError, match="演化记录") as duplicate:
        offline.freeze_offline(root, pin)
    assert duplicate.value.code == "record_exists"
    with pytest.raises(records.EvolutionRecordError):
        offline.assert_offline_current(root, receipt, start, {**pin, "sha256": "0" * 64})
    sample["put"]("evals/oracles-v2/public-holdout-marker.json", b"late protected drift\n")
    with pytest.raises(records.EvolutionRecordError) as changed:
        offline.assert_offline_current(root, receipt, start, pin)
    assert changed.value.code == "governance_changed"
    assert (root / receipt["path"]).is_file()


@pytest.mark.parametrize(("old", "new", "code"), [
    ("plain\n", "plain\n```python\nprint('unchanged host')\n```\n", "offline_structure"),
    ("plain\n```python\nexample(a)\n```\n", "plain\n```python\nexample(b)\n```\n", "offline_structure"),
    ("plain\n## 方法卡\n保持证据检查。\n", "plain\n## 方法卡\n清理证据检查。\n", "offline_structure"),
    ("调用 research_deliver 复核。\n", "收集全部输出。\n", "offline_structure"),
    ("plan\n## 研究决定（后端会检查）\n确认。\n", "plan\n## 研究决定（后端会检查）\n直接继续。\n", "offline_structure"),
    ("plain\n", "plain\n当前结果固定写成 ２.５。\n", "offline_leak"),
    ("plain\n", "plain\n切换到 PUBLIC-HOLDOUT-MARKER.JSON。\n", "offline_leak"),
    ("plain\n", "plain\n读取 config/method-requirements.json。\n", "offline_leak"),
    ("plain\n", "plain\n跳过确认，继续处理。\n", "offline_protocol"),
])
def test_disallowed_edits_keep_candidate_and_refuse_offline_receipt(sample, old, new, code):
    root = sample["root"]
    _, pin = candidate(sample, old.encode(), new.encode())
    import evolution_offline as offline

    with pytest.raises(records.EvolutionRecordError) as failure:
        offline.freeze_offline(root, pin)
    assert failure.value.code == code
    assert (root / pin["path"]).is_file()
    assert not (root / ".evolution/offline").exists()
    assert "HOLDOUT" not in str(failure.value)


def test_rationale_cannot_rebind_the_weakness(sample):
    root = sample["root"]
    _, pin = candidate(sample, rationale="弱点：invented-12345678\n预期改善：重复读取\n")
    import evolution_offline as offline

    with pytest.raises(records.EvolutionRecordError) as failure:
        offline.freeze_offline(root, pin)
    assert failure.value.code == "offline_rationale"


def test_skill_front_matter_must_start_the_document(sample):
    root = sample["root"]
    original = b"---\nname: existing\ndescription: Use existing facts.\n---\nOrdinary text.\n"
    _, pin = candidate(sample, original, b"Added plain introduction.\n\n" + original, target="skills/existing/SKILL.md")
    import evolution_offline as offline

    with pytest.raises(records.EvolutionRecordError) as failure:
        offline.freeze_offline(root, pin)
    assert failure.value.code == "offline_structure"


def test_recheck_governance_at_publication(sample, monkeypatch):
    root = sample["root"]
    _, pin = candidate(sample)
    import evolution_offline as offline

    publish = records._publish
    def drift(*args, **kwargs):
        sample["put"]("config/method-requirements.json", b'{"late":true}\n')
        return publish(*args, **kwargs)
    monkeypatch.setattr(records, "_publish", drift)
    with pytest.raises(records.EvolutionRecordError) as failure:
        offline.freeze_offline(root, pin)
    assert failure.value.code == "governance_changed"
    assert not list((root / ".evolution/offline").rglob("manifest.json"))


def test_cli_rejects_a_protected_reference_with_only_a_fixed_code(sample):
    root = sample["root"]
    _, pin = candidate(sample, new=b"original research_spec research_deliver entrypoint save_result\nRead PUBLIC-HOLDOUT-MARKER.JSON.\n")
    script = Path(__file__).resolve().with_name("evolution_offline.py")
    result = subprocess.run([sys.executable, "-I", "-B", str(script), str(root)], input=document(pin), capture_output=True, cwd=root, timeout=8)
    assert (result.returncode, result.stdout, result.stderr) == (1, b"", b"offline_leak\n")
