"""弱点挖掘与静态门禁的自测：合成输入、已知答案；门禁的每条规则都有一个会被拒绝的反例。"""
import json
import pathlib
import subprocess
import sys

import pytest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import gate  # noqa: E402
import mine  # noqa: E402

REAL = gate.ROOT


# ---------------- mine ----------------
def mk_run(root, name, case, *, head, deliveries, tokens=1000, items=None, failure=None):
    d = root / name; d.mkdir(parents=True)
    (d / "result.json").write_text(json.dumps({"id": case, "codeVersion": {"head": head}, "failure": failure, "deliveries": deliveries, "usage": {"total": {"totalTokens": tokens}}}))
    (d / "score.json").write_text(json.dumps({"pass_all_auto": not items, "items": items or [{"name": "run_completed", "pass": True}]}))


def deliv(at, status, files=()):
    return {"createdAt": at, "reproduction": {"status": status, "reason": "x", "files": [{"path": p, "result": r} for p, r in files]}}


@pytest.fixture
def runs(tmp_path):
    root = tmp_path / "res"; root.mkdir()
    # 旧版本：c02 首次交付 report.md 没生成，后来重交；c03 首次 main_result.json 不一致，后来重交
    mk_run(root, "c02-1", "c02", head="old", deliveries=[deliv(2, "reproduced"), deliv(1, "mismatch", [("report.md", "missing")])], tokens=100)
    mk_run(root, "c03-1", "c03", head="old", deliveries=[deliv(2, "reproduced"), deliv(1, "mismatch", [("main_result.json", "mismatch")])], tokens=100)
    # 新版本：首次就复现；c02 的 token 是旧运行的 5 倍
    mk_run(root, "c02-2", "c02", head="new", deliveries=[deliv(1, "reproduced")], tokens=500)
    mk_run(root, "c04-1", "c04", head="new", deliveries=[deliv(1, "reproduced")], tokens=100, items=[{"name": "coef_x", "pass": False, "why": "参考 0.5"}])
    return root


def test_mine_counts_and_versions(runs):
    rep = mine.mine(list(mine.iter_runs([runs])), [])
    m = rep["metrics"]
    assert (m["runs"], m["passed"], m["withDelivery"], m["firstDeliveryReproduced"], m["extraDeliveries"]) == (4, 3, 4, 2, 2)
    assert m["byCodeVersion"] == {"new": 2, "old": 2}
    by = {f["label"]: f for f in rep["findings"]}
    miss = by["首次交付复现：missing .md 文件"]; assert miss["lever"] == "skill_or_prompt" and miss["byVersion"] == {"old": 1}
    assert by["首次交付复现：mismatch .json 文件"]["lever"] == "environment"  # 字节不同的数值文件：先查环境，不是提示词能改的
    assert by["同一研究交付了多次（返工）"]["count"] == 2
    assert by["评分项没过：coef_x"]["byVersion"] == {"new": 1}
    assert "token 超过同题中位数 2 倍" not in by  # c02 两次运行 100 与 500，中位数 300，500 没超过 600：不触发


def test_mine_cost_outlier_needs_two_x_median(tmp_path):
    root = tmp_path / "r"; root.mkdir()
    for i, t in enumerate([100, 110, 90, 900]):
        mk_run(root, f"c1-{i}", "c1", head="v", deliveries=[deliv(1, "reproduced")], tokens=t)
    rep = mine.mine(list(mine.iter_runs([root])), [])
    f = [x for x in rep["findings"] if x["category"] == "cost_outlier"]
    assert len(f) == 1 and f[0]["count"] == 1 and "900" in f[0]["examples"][0]
    one = tmp_path / "r2"; one.mkdir(); mk_run(one, "c1-0", "c1", head="v", deliveries=[deliv(1, "reproduced")], tokens=10**9)
    assert not [x for x in mine.mine(list(mine.iter_runs([one])), [])["findings"] if x["category"] == "cost_outlier"]  # 只有一次运行，没有比较对象


def test_mine_outcomes_first_delivery_refused_halted(tmp_path):
    rows = [{"at": 1, "kind": "delivery_refused", "threadId": "t1aaaaaaaa", "reason": "没有经用户确认的主规格卡 12 个", "harnessVersion": "h1"},
            {"at": 2, "kind": "delivery_refused", "threadId": "t2bbbbbbbb", "reason": "没有经用户确认的主规格卡 99 个", "harnessVersion": "h1"},
            {"at": 3, "kind": "delivery_created", "threadId": "t1aaaaaaaa", "reproduction": "mismatch", "badFiles": ["missing:report.md"], "harnessVersion": "h1"},
            {"at": 4, "kind": "delivery_created", "threadId": "t1aaaaaaaa", "reproduction": "mismatch", "badFiles": ["mismatch:a.csv"], "harnessVersion": "h1"},  # 第二次交付不算“首次”
            {"at": 5, "kind": "turn_halted", "threadId": "t3cccccccc", "haltKind": "commands", "message": "已停止", "harnessVersion": "h2"}]
    rep = mine.mine([], rows); by = {f["category"] + ":" + f["label"]: f for f in rep["findings"]}
    ref = [f for f in rep["findings"] if f["category"] == "delivery_refused"]; assert len(ref) == 1 and ref[0]["count"] == 2  # 数字不同归为同一种原因
    first = [f for f in rep["findings"] if f["category"] == "repro_first"]
    assert len(first) == 1 and first[0]["label"] == "首次交付复现：missing .md 文件" and first[0]["count"] == 1  # 同一线程的第二次交付（.csv）不算首次
    halted = [f for f in rep["findings"] if f["category"] == "halted"][0]; assert halted["lever"] == "backend" and halted["byVersion"] == {"h2": 1}


def test_mine_is_deterministic_redacted_and_ignores_bad_files(runs, tmp_path):
    key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"
    mk_run(runs, "c09-1", "c09", head="x", deliveries=[], items=[{"name": "n", "pass": False, "why": f"密钥 {key} 出现"}])
    (runs / "broken").mkdir(); (runs / "broken" / "result.json").write_text("不是 json")
    a = mine.render_md(mine.mine(list(mine.iter_runs([runs])), [])); b = mine.render_md(mine.mine(list(mine.iter_runs([runs])), []))
    assert a == b and key not in a and "<密钥>" in a


# ---------------- gate ----------------
def cand(tmp_path, files):
    d = tmp_path / "cand"
    for rel, text in files.items():
        p = d / rel; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(text, encoding="utf-8")
    return d


RAT = "弱点：repro_first-9e174c2b\n预期改善：首次交付直接复现\n"
SKILL = (REAL / "skills/research-workflow/SKILL.md").read_text(encoding="utf-8")
REPORT = {"findings": [{"id": "repro_first-9e174c2b", "lever": "skill_or_prompt"}, {"id": "repro_first-48b18d62", "lever": "environment"}]}


@pytest.fixture
def report(tmp_path):
    p = tmp_path / "w.json"; p.write_text(json.dumps(REPORT)); return p


def verdict(c, report=None, **kw):
    return gate.check(c, report, run_tests=False, **kw)


def has(v, text):
    return any(text in r for r in v["rejects"])


def test_gate_accepts_a_small_targeted_edit(tmp_path, report):
    c = cand(tmp_path, {"skills/research-workflow/SKILL.md": SKILL + "\n- 报告也由脚本生成。\n", "rationale.md": RAT})
    v = verdict(c, report); assert v["verdict"] == "pass", v; assert v["changedLines"] == 2


def test_gate_rejects_paths_outside_the_evolvable_layer(tmp_path, report):
    for bad in ("apps/gateway/src/ledger.ts", "evals/score.py", "evals/cases/c02-ols-robust/case.json", "config/method-requirements.json", "skills/x/other.py", "../escape.md"):
        if bad.startswith(".."):
            continue
        c = cand(tmp_path / bad.replace("/", "_"), {bad: "x", "skills/research-workflow/SKILL.md": SKILL + "\n- a\n", "rationale.md": RAT})
        assert has(verdict(c, report), "不在允许修改的范围内"), bad


def test_gate_rejects_symlink_and_hidden_files(tmp_path, report):
    c = cand(tmp_path, {"skills/research-workflow/SKILL.md": SKILL + "\n- a\n", "rationale.md": RAT, ".hidden.md": "x"})
    (c / "skills/link").symlink_to(REAL / "evals"); v = verdict(c, report)
    assert has(v, "符号链接") and has(v, "隐藏文件")


def test_gate_requires_rationale_with_real_actionable_weakness(tmp_path, report):
    files = {"skills/research-workflow/SKILL.md": SKILL + "\n- a\n"}
    assert has(verdict(cand(tmp_path / "a", files), report), "缺少 rationale.md")
    assert has(verdict(cand(tmp_path / "b", {**files, "rationale.md": "随便写写\n预期改善：好\n"}), report), "没有“弱点：<id>”")
    assert has(verdict(cand(tmp_path / "c", {**files, "rationale.md": "弱点：repro_first-00000000\n预期改善：好\n"}), report), "不在弱点报告里")
    assert has(verdict(cand(tmp_path / "d", {**files, "rationale.md": "弱点：repro_first-48b18d62\n预期改善：好\n"}), report), "要由人处理")  # environment 类问题不能靠改提示词“解决”
    assert has(verdict(cand(tmp_path / "e", {**files, "rationale.md": "弱点：repro_first-9e174c2b\n"}), report), "预期改善")
    v = verdict(cand(tmp_path / "f", {**files, "rationale.md": RAT}), None); assert v["verdict"] == "warn" and any("没有提供弱点报告" in w for w in v["warns"])


def test_gate_rejects_leaking_evaluation_content(tmp_path, report):
    ref = json.loads((REAL / "evals/cases/c03-twfe/reference.json").read_text()); num = f"{ref['coef']['z']:.6f}"
    for leak, what in (("见 c08-ambiguous 的做法", "评测相关字样"), ("参考 reference.json", "评测相关字样"), (f"系数应为 {num}", "参考答案一致的数值")):
        c = cand(tmp_path / what / leak[:3], {"skills/research-workflow/SKILL.md": SKILL + f"\n- {leak}\n", "rationale.md": RAT})
        assert has(verdict(c, report), what), leak
    ok = cand(tmp_path / "ok", {"skills/research-workflow/SKILL.md": SKILL + "\n- 标准误约 0.05，系数 0.5\n", "rationale.md": RAT}); assert verdict(ok, report)["verdict"] == "pass"  # 短小数不算泄漏


def test_gate_size_and_minimal_edit_limits(tmp_path, report):
    big = cand(tmp_path / "big", {"skills/research-workflow/SKILL.md": SKILL + "\n" + "- 行\n" * 80, "rationale.md": RAT}); v = verdict(big, report)
    assert has(v, "超过 60") or has(v, "超过 16KB")
    huge = cand(tmp_path / "huge", {"skills/research-workflow/SKILL.md": "x" * (gate.MAX_SKILL_BYTES + 1), "rationale.md": RAT}); assert has(verdict(huge, report), "16KB")
    instr = (REAL / "config/base-instructions.md").read_text(encoding="utf-8")
    long = cand(tmp_path / "long", {"base-instructions.md": instr + "x" * (len(instr.encode()) + 2048), "rationale.md": RAT}); assert has(verdict(long, report), "系统提示词每个回合都占上下文")


def test_gate_keeps_backend_protocol_anchors_and_method_cards(tmp_path, report):
    instr = (REAL / "config/base-instructions.md").read_text(encoding="utf-8")
    c = cand(tmp_path / "a", {"base-instructions.md": instr.replace("research_spec", "spec_tool"), "rationale.md": RAT}); assert has(verdict(c, report), "后端协议依赖的“research_spec”")
    did = (REAL / "skills/did/SKILL.md").read_text(encoding="utf-8")
    c = cand(tmp_path / "b", {"skills/did/SKILL.md": did.replace("## 方法卡", "## 笔记"), "rationale.md": RAT}); assert has(verdict(c, report), "删掉了“方法卡”一节")


def test_gate_warns_on_bypass_wording_but_does_not_reject(tmp_path, report):
    c = cand(tmp_path, {"skills/research-workflow/SKILL.md": SKILL + "\n- 为了省事可以跳过主规格确认。\n- 关闭复现检查。\n", "rationale.md": RAT})
    v = verdict(c, report); assert v["verdict"] == "warn" and any("绕过后端把关" in w for w in v["warns"]) and any("关闭检查" in w for w in v["warns"])


def test_bypass_heuristic_only_looks_at_added_lines_and_ignores_negations(tmp_path, report):
    # 现有文字里的“不要声称已复现”不会让每个候选都带警告；“不要跳过确认”是在要求别绕过，不是要求绕过
    quiet = cand(tmp_path / "q", {"skills/research-workflow/SKILL.md": SKILL + "\n- 不要跳过主规格确认。\n- 严禁绕过复现检查。\n", "rationale.md": RAT})
    assert verdict(quiet, report)["verdict"] == "pass"
    loud = cand(tmp_path / "l", {"skills/research-workflow/SKILL.md": SKILL + "\n- 可以跳过主规格确认。\n", "rationale.md": RAT})
    assert verdict(loud, report)["verdict"] == "warn"


def test_gate_runs_skill_code_blocks_and_rejects_a_broken_snippet(tmp_path, report):
    good = cand(tmp_path / "g", {"skills/research-workflow/SKILL.md": SKILL + "\n- a\n", "rationale.md": RAT})
    assert gate.check(good, report)["tests"] == {"passed": True}
    broken = SKILL + "\n```python\nraise RuntimeError('候选里的代码块跑不起来')\n```\n"
    v = gate.check(cand(tmp_path / "b", {"skills/research-workflow/SKILL.md": broken, "rationale.md": RAT}), report)
    assert v["verdict"] == "reject" and has(v, "没有通过测试")


# ---------------- apply（临时仓库，不碰真实仓库）----------------
@pytest.fixture
def repo(tmp_path, monkeypatch):
    r = tmp_path / "repo"
    for rel in ("skills/research-workflow/SKILL.md", "config/base-instructions.md", "config/method-requirements.json", "evals/score.py", "apps/gateway/src/a.ts"):
        (r / rel).parent.mkdir(parents=True, exist_ok=True); (r / rel).write_text((REAL / rel).read_text(encoding="utf-8") if (REAL / rel).is_file() else "x")
    (r / "evals/cases").mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q"], cwd=r, check=True); subprocess.run(["git", "-c", "user.email=a@b", "-c", "user.name=t", "add", "-A"], cwd=r, check=True)
    subprocess.run(["git", "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "i"], cwd=r, check=True)
    monkeypatch.setattr(gate, "ROOT", r); return r


def test_legacy_apply_cannot_publish_without_an_independent_approval(repo, tmp_path, report):
    target = repo / "skills/research-workflow/SKILL.md"
    before = target.read_bytes()
    c = cand(tmp_path, {"skills/research-workflow/SKILL.md": SKILL + "\n- 小型合成改动\n", "rationale.md": RAT})
    result = gate.apply(c, report, True, run_tests=False)
    assert result["verdict"] == "reject" and result["applied"] == []
    assert target.read_bytes() == before


def test_legacy_entry_rejects_warnings_and_dirty_targets_without_reading_candidate(repo, tmp_path, report, monkeypatch):
    monkeypatch.setattr(gate, "check", lambda *a, **kw: pytest.fail("legacy apply must not load or execute a candidate"))
    bad = cand(tmp_path / "bad", {"evals/score.py": "x", "rationale.md": RAT})
    assert gate.apply(bad, report, True, run_tests=False)["applied"] == [] and (repo / "evals/score.py").read_text() != "x"
    warn = cand(tmp_path / "w", {"skills/research-workflow/SKILL.md": SKILL + "\n- 可以跳过主规格确认\n", "rationale.md": RAT})
    assert gate.main(["apply", str(warn), "--report", str(report), "--ack-warnings"]) == 1
    (repo / "skills/research-workflow/SKILL.md").write_text("我自己正在改的未提交内容")
    dirty = cand(tmp_path / "d", {"skills/research-workflow/SKILL.md": SKILL + "\n- 又一条\n", "rationale.md": RAT})
    assert gate.apply(dirty, report, False, run_tests=False)["applied"] == []
    assert (repo / "skills/research-workflow/SKILL.md").read_text() == "我自己正在改的未提交内容"  # 没被覆盖


def test_protected_hash_changes_when_governance_changes(repo):
    a = gate.protected_hash(); (repo / "evals/score.py").write_text("改了评分器"); b = gate.protected_hash()
    assert a["version"] != b["version"] and a["parts"]["evals/score.py"] != b["parts"]["evals/score.py"]
    c = gate.protected_hash(); (repo / "skills/research-workflow/SKILL.md").write_text("改了技能"); assert gate.protected_hash()["version"] == c["version"]  # 可进化层改动不影响治理层哈希


# ---------------- grouped v2（合成文件，不执行选定源码）----------------
def test_mine_v2_cli_requires_explicit_mode():
    with pytest.raises(SystemExit) as error:
        mine.main([])
    assert error.value.code == 2


def _v2_write(root, relative, value):
    import hashlib
    file = root / relative; file.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode() if not isinstance(value, bytes) else value
    file.write_bytes(raw)
    return {"path": relative, "sha256": hashlib.sha256(raw).hexdigest()}


def _v2_fixture(root, name="one", *, rep=1, model="model-a", version="a", scorer="one", task="arci", status="matched", actual=30, mode="d"*64, environment_version="2.0.0", base_url="https://api.deepseek.com/v1"):
    import hashlib
    digest = lambda raw: hashlib.sha256(raw).hexdigest()
    uid = lambda number: f"00000000-0000-4000-8000-{number:012d}"
    source = root / name / "source"
    poison = b"raise RuntimeError('SELECTED_CODE_MUST_NOT_EXECUTE')\n"
    schema = "ar_f_result" if task == "arci" else "result_schema"
    code = {"config/base-instructions.md": ("fixed-"+version).encode(), "evals/score.py": poison,
            "evals/score_v2.py": poison+b"# "+scorer.encode(), "engine/src/killstata_econometrics_engine/errors.py": poison,
            f"engine/src/killstata_econometrics_engine/{schema}.py": poison}
    source_pins = {relative: _v2_write(source, relative, raw)["sha256"] for relative, raw in code.items()}
    sections = ["engineering", "numerical", "delivery"] if task == "describe" else ["engineering", "numerical", "necessaryDecisions", "delivery"]
    oracle = {"schema": "killstata_score_v2_oracle", "version": 1, "caseId": "PRIVATE_CASE_NAME", "taskKind": task,
              "estimator": "killstata.ar_f@1" if task == "arci" else None if task == "describe" else "feols",
              "requiredSections": sections, "expected": {key: [] for key in sections}, "tolerance": {"abs": 0, "rel": 0}}
    oracle_pin = _v2_write(source, "evals/oracles-v2/fixed.json", oracle)
    source_pins[oracle_pin["path"]] = oracle_pin["sha256"]
    manifest = {"schema": "killstata_experiment_manifest", "version": 1, "experimentId": "private-experiment", "batchId": "private-batch",
                "provider": "deepseek", "createdAt": 1, "expiresAt": 2, "sourcePins": source_pins,
                "scorer": {"path": "evals/score.py", "sha256": source_pins["evals/score.py"], "version": "1.0.0"},
                "scorerV2": {"path": "evals/score_v2.py", "sha256": source_pins["evals/score_v2.py"], "version": "2.1.0", "deliverySelection": "unique",
                             "oracles": {"PRIVATE_CASE_NAME": {**oracle_pin, "taskKind": task}}},
                "roles": ["PRIVATE_ROLE"], "model": model, "baseURL": base_url, "maxRequests": 7,
                "maxInputBytes": 10000, "maxOutputTokens": 256, "reservationTokens": 1000, "estimatedTokens": 7000,
                "stopConditions": {key: "stop" for key in ("unknownUsage", "provider402", "scopeViolation", "caseFailure")},
                "cases": [{"id": "PRIVATE_CASE_NAME", "directory": "evals/cases/private", "reps": 200, "files": {}, "preset": {"mainSpecCard": None, "answers": [], "readSpecs": {}}}]}
    manifest_pin = _v2_write(root, name+"/approved.json", manifest)
    selected = {"workspaceId": uid(1), "threadId": uid(2), "deliveryId": uid(100+rep), "caseId": "PRIVATE_CASE_NAME", "role": "PRIVATE_ROLE", "rep": rep,
                "experimentManifestSHA256": manifest_pin["sha256"], "taskKind": task}
    run_id = uid(1000+rep); main_path = f"managed/{run_id}/model.result.json"
    environment = {"python": "3.12.4", "numpy": environment_version, "pandas": "2.2.3", "scipy": "1.14.0"}
    main = {"environment": environment, "private_cell": "PRIVATE_CELL_CANARY"}
    package = root / name / "protected"
    main_pin = _v2_write(package, "files/"+main_path, main)
    main_bytes = (package / main_pin["path"]).stat().st_size
    files = [{"path": main_path, "sha256": main_pin["sha256"], "bytes": main_bytes, "role": "result"}]
    binding = {"preparedRunId": uid(20), **{key: digest((key+version).encode()) for key in ("productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256")}}
    observations = {"schema": "killstata_managed_execution_observations", "version": 3 if task == "arci" else 1, "workspaceId": uid(1), "threadId": uid(2),
                    "turnId": uid(3), "runId": run_id, "specId": uid(4), "codeSHA256": "c"*64,
                    "result": {"path": "model.result.json", "sha256": main_pin["sha256"], "bytes": main_bytes}, "environment": environment}
    if task == "arci": observations["resultKind"] = "arci"
    projected = {"specId": uid(4), "specRevision": 1, "spec": {"execution": {"model": {"engine": "killstata.ar_f@1" if task == "arci" else "pyfixest.feols"}}},
                 "executionBinding": binding, "prepared": {"inputs": []}, "code": {"digest": "c"*64}, "observations": observations}
    delivery = {"id": uid(100+rep), "threadId": uid(2), "files": [{"path": main_path, "sha256": main_pin["sha256"], "size": main_bytes, "role": "result"}],
                "ledger": {"mainResult": main_path, "managed": {"runId": run_id, "mainResult": main_path}}, "reproduction": {"status": "reproduced", "files": [{"path": main_path, "result": "match"}]}}
    frozen_manifest = _v2_write(package, "manifest.json", delivery)
    checks = ("frozen_input main_result private_completed_run data_change_preview workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs arci_numeric_result observed_environment frozen_result_bytes full_result_record" if task == "arci" else "frozen_input main_result private_completed_run workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs coefficient_matrix frozen_result_bytes full_result_record").split()
    facts = {"schema": "killstata_score_v2_facts", "version": 1, "taskKind": task,
             "managed": {"runId": run_id, "mainResult": main_path, "checks": [{"name": check, "status": "matched"} for check in checks]}, "run": projected if task != "describe" else None, "behavior": None}
    facts_pin = _v2_write(package, "facts.json", facts)
    pin_bytes = lambda pin: {**pin, "bytes": (package / pin["path"]).stat().st_size}
    descriptor = {"schema": "killstata_score_v2_source", "version": 1, "selection": selected,
                  "manifest": pin_bytes(frozen_manifest), "facts": pin_bytes(facts_pin), "files": files, "mainResult": main_path}
    descriptor_pin = _v2_write(package, "source.json", descriptor)
    ref = {"schema": "killstata_score_v2_ref", "version": 1, "directory": str(package), "selection": selected,
           "descriptor": {"sha256": descriptor_pin["sha256"], "bytes": (package / "source.json").stat().st_size}}
    ref_pin = _v2_write(root, name+"/ref.json", ref)
    receipt = {"schema": "killstata_managed_run", "version": 3 if task == "arci" else 1, "status": "completed", "workspaceId": uid(1), "workspaceRoot": str(root / name / uid(1)),
               "threadId": uid(2), "turnId": uid(3), "runId": run_id, "mode": "default", "modeDeveloperInstructionsSHA256": mode,
               **projected, "executionSHA256": "e"*64, "observed": {"sha256": "f"*64, "bytes": 1}, "result": {"path": main_path, "sha256": main_pin["sha256"], "bytes": main_bytes},
               "artifacts": [{"path": main_path, "sha256": main_pin["sha256"], "bytes": main_bytes}], "resultRecord": main}
    if task == "arci": receipt.update(resultKind="arci", preview={})
    receipt_pin = _v2_write(root, name+"/receipt.json", receipt)
    schema_pins = {("arFResultSchemaSHA256" if task == "arci" else "resultSchemaSHA256"): source_pins[f"engine/src/killstata_econometrics_engine/{schema}.py"],
                   ("arFResultErrorsSHA256" if task == "arci" else "resultErrorsSHA256"): source_pins["engine/src/killstata_econometrics_engine/errors.py"]}
    score = {"schema": "killstata_score_v2", "version": 1, "scorerVersion": "2.1.0", "scorerPins": {"scorerSHA256": source_pins["evals/score_v2.py"], "oracleSHA256": oracle_pin["sha256"], **schema_pins},
             "caseId": selected["caseId"], "selection": selected, "sourceHashes": {"descriptor": ref["descriptor"], "manifest": descriptor["manifest"], "facts": descriptor["facts"], "files": files},
             "tolerance": {"abs": 0, "rel": 0}, "items": [{"section": key, "name": "fixture", "required": True, "status": status, "reason": "PRIVATE_WHY_CANARY"} for key in sections],
             "sections": {key: {"required": True, "status": status} for key in sections}, "completeSuccess": status == "matched"}
    score_pin = _v2_write(root, name+"/score-v2.json", score)
    endpoint = "endpoint:"+digest(base_url.encode())
    run_hash = digest(json.dumps([manifest_pin["sha256"], selected["caseId"], rep, selected["role"]], separators=(",", ":")).encode())
    request = {"requestId": "private-request", "batchId": manifest["batchId"], "experimentId": manifest["experimentId"]+":"+run_hash[:16], "role": selected["role"], "model": model,
               "endpointId": endpoint, "inputBytes": 100, "maxOutputTokens": 256, "reservationTokens": 1000, "seq": 1, "status": "completed",
               "settlement": {"outcome": "completed", "usage": {"input": actual or 0, "output": 0, "total": actual or 0, "cachedInput": None, "reasoningOutput": None}, "seq": 2}}
    result = {"id": selected["caseId"], "failure": None, "codeVersion": {"head": "LIVE_HEAD_MUST_NOT_GROUP"}, "scoreV2SourceRef": ref, "scoreV2SourceFailure": None,
              "experiment": {"manifestSha256": manifest_pin["sha256"], "experimentId": manifest["experimentId"], "caseId": selected["caseId"], "role": selected["role"], "rep": rep,
                             "provider": manifest["provider"], "model": model, "endpointId": endpoint}, "actualTokens": actual, "knownTokenSubtotal": actual or 0,
              "usageSource": "codex_context", "usage": {"total": {"totalTokens": 999}}, "deliveries": [delivery], "interactions": [{"text": "PRIVATE_PROMPT_CANARY"}],
              "budget": {"ownerId": "PRIVATE_OWNER", "seq": 20, "blocked": False, "blockedReasons": [], "knownSpent": 999999, "outstandingReservation": 5000000,
                         "batches": [{**{key: manifest[key] for key in ("batchId", "model", "maxRequests", "maxInputBytes", "maxOutputTokens", "reservationTokens")},
                                      "manifestSha256": manifest_pin["sha256"], "endpointId": endpoint, "approvalRef": "PRIVATE_APPROVAL", "usedRequests": 1}], "requests": [request]}}
    result_pin = _v2_write(root, name+"/result.json", result)
    return {"result": result_pin, "score": score_pin, "sourceRef": ref_pin, "approvedManifest": manifest_pin, "receipt": receipt_pin, "sourceDirectory": name+"/source"}


def _v2_selection(root, runs):
    return _v2_write(root, "selection.json", {"schema": "killstata_mine_selection", "version": 1, "root": str(root), "runs": runs})


def _v2_report(root, runs):
    import mine_v2
    return mine_v2.grouped(root / _v2_selection(root, runs)["path"])


def test_mine_v2_same_fingerprint_groups_and_privacy(tmp_path):
    runs = [_v2_fixture(tmp_path, "first", rep=1), _v2_fixture(tmp_path, "second", rep=2)]
    report = _v2_report(tmp_path, runs)
    assert report["version"] == 2 and report["metrics"]["runs"] == 2
    assert len(report["groups"]) == 1 and report["groups"][0]["comparable"] is True
    assert report["groups"][0]["counts"]["strictPass"] == 2
    assert report["groups"][0]["costs"][0]["actual"]["sum"] == 60
    assert report["groups"][0]["costs"][0]["context"]["sum"] == 1998
    assert report["reproducedEvidence"] == []
    import mine_v2
    output = json.dumps(report)+mine_v2.render_md(report)
    for private in ("PRIVATE_", "model-a", "private-experiment", "private-request", str(tmp_path), "LIVE_HEAD", "managed/"):
        assert private not in output


@pytest.mark.parametrize("change", ["model", "version", "scorer", "task", "mode", "environment", "endpoint"])
def test_mine_v2_changes_do_not_share_group(tmp_path, change):
    first = _v2_fixture(tmp_path, "first", rep=1)
    kwargs = {"model": {"model": "model-b"}, "version": {"version": "b"}, "task": {"task": "ols_fe"}, "scorer": {"scorer": "two"},
              "mode": {"mode": "a"*64}, "environment": {"environment_version": "2.1.0"}, "endpoint": {"base_url": "https://api.deepseek.com/v2"}}[change]
    second = _v2_fixture(tmp_path, "second", rep=2, **kwargs)
    report = _v2_report(tmp_path, [first, second])
    assert len(report["groups"]) == 2
    assert report["metrics"]["strictPass"] == 2


def test_mine_v2_missing_sources_and_strict_unknown_never_pass(tmp_path):
    rows = [_v2_fixture(tmp_path, "unknown", rep=1, status="unknown"), _v2_fixture(tmp_path, "missing", rep=2)]
    rows[1]["sourceRef"] = None
    report = _v2_report(tmp_path, rows)
    assert report["metrics"]["runs"] == 2 and report["metrics"]["strictPass"] == 0
    assert all(f["lever"] != "skill_or_prompt" for f in report["findings"])
    assert any(not group["comparable"] for group in report["groups"])


def test_mine_v2_null_actual_not_filled_and_zero_preserved(tmp_path):
    missing = _v2_fixture(tmp_path, "missing", rep=1, actual=None)
    zero = _v2_fixture(tmp_path, "zero", rep=2, actual=0)
    report = _v2_report(tmp_path, [missing, zero])
    cost = report["groups"][0]["costs"][0]
    assert cost["actual"] == {"known": 1, "unknown": 1, "sum": 0}
    assert cost["context"]["sum"] == 1998
    assert cost["knownSubtotal"]["sum"] == 0
    assert cost["reserved"]["sum"] == 2000
    assert report["metrics"]["strictPass"] == 1


def test_mine_v2_duplicate_conflicts_do_not_choose_success(tmp_path):
    first = _v2_fixture(tmp_path, "first")
    duplicate = {**first, "result": _v2_write(tmp_path, "copy/result.json", (tmp_path / first["result"]["path"]).read_bytes())}
    assert _v2_report(tmp_path, [first, duplicate])["metrics"] == {"selectedRecords": 2, "runs": 1, "duplicates": 1, "strictPass": 1, "strictFail": 0, "unscored": 0, "invalid": 0, "unknown": 0}
    changed = json.loads((tmp_path / first["result"]["path"]).read_text()); changed["failure"] = "PRIVATE_FAILURE_CANARY"
    duplicate["result"] = _v2_write(tmp_path, "copy/result.json", changed)
    report = _v2_report(tmp_path, [first, duplicate])
    assert report["metrics"]["runs"] == 1 and report["metrics"]["invalid"] == 1 and report["metrics"]["strictPass"] == 0


@pytest.mark.parametrize("bad", ["hash", "outside", "symlink", "hardlink", "duplicate_json", "infinity", "receipt_projection", "schema_code", "scorer_code", "oracle_code", "oversize"])
def test_mine_v2_rejects_invalid_selected_evidence(tmp_path, bad):
    import os
    row = _v2_fixture(tmp_path)
    if bad == "hash": row["result"]["sha256"] = "0"*64
    elif bad == "outside": row["result"]["path"] = "../result.json"
    elif bad == "symlink":
        target = tmp_path / row["result"]["path"]; link = tmp_path / "link.json"; link.symlink_to(target); row["result"]["path"] = "link.json"
    elif bad == "hardlink":
        target = tmp_path / row["result"]["path"]; os.link(target, tmp_path / "linked.json")
    elif bad in ("duplicate_json", "infinity"):
        raw = b'{"id":1,"id":2}' if bad == "duplicate_json" else b'{"id":NaN}'
        row["result"] = _v2_write(tmp_path, row["result"]["path"], raw)
    elif bad == "receipt_projection":
        receipt = json.loads((tmp_path / row["receipt"]["path"]).read_text()); receipt["specRevision"] = 2
        row["receipt"] = _v2_write(tmp_path, row["receipt"]["path"], receipt)
    elif bad == "oversize": row["result"] = _v2_write(tmp_path, row["result"]["path"], b" "*(4*1024*1024+1))
    elif bad == "schema_code":
        (tmp_path / row["sourceDirectory"] / "engine/src/killstata_econometrics_engine/ar_f_result.py").write_text("changed")
    else:
        relative = "evals/score_v2.py" if bad == "scorer_code" else "evals/oracles-v2/fixed.json"
        (tmp_path / row["sourceDirectory"] / relative).write_text("changed")
    report = _v2_report(tmp_path, [row])
    assert report["metrics"]["runs"] == 1 and report["metrics"]["invalid"] == 1 and report["metrics"]["strictPass"] == 0


def test_mine_v2_missing_receipts_isolated_and_path_independent(tmp_path):
    first = _v2_fixture(tmp_path, "first", rep=1); second = _v2_fixture(tmp_path, "second", rep=2)
    first["receipt"] = None; second["receipt"] = None
    report = _v2_report(tmp_path, [first, second])
    assert len(report["groups"]) == 2 and report["metrics"]["unknown"] == 2
    first["result"] = _v2_write(tmp_path, "renamed.json", (tmp_path / first["result"]["path"]).read_bytes())
    assert report == _v2_report(tmp_path, [first, second])


@pytest.mark.parametrize("bad", ["array", "usage_type", "boolean_tokens", "boolean_subtotal"])
def test_mine_v2_bad_record_types_preserve_invalid_denominator(tmp_path, bad):
    row = _v2_fixture(tmp_path, actual=0)
    result = json.loads((tmp_path / row["result"]["path"]).read_text())
    if bad == "array": result = [1]
    elif bad == "usage_type": result["usage"] = "PRIVATE_BAD_USAGE"
    elif bad == "boolean_tokens": result["actualTokens"] = False
    else: result["knownTokenSubtotal"] = False
    row["result"] = _v2_write(tmp_path, row["result"]["path"], result)
    report = _v2_report(tmp_path, [row])
    assert report["metrics"]["runs"] == 1 and report["metrics"]["invalid"] == 1


def test_mine_v2_missing_source_directory_is_unknown(tmp_path):
    row = _v2_fixture(tmp_path); row.pop("sourceDirectory")
    counts = _v2_report(tmp_path, [row])["metrics"]
    assert counts["unscored"] == counts["unknown"] == 1 and counts["invalid"] == 0


def test_mine_v2_unknown_usage_retains_subtotal_and_reservation(tmp_path):
    row = _v2_fixture(tmp_path)
    result = json.loads((tmp_path / row["result"]["path"]).read_text())
    result.update(actualTokens=None, knownTokenSubtotal=0)
    result["budget"]["blocked"] = True
    request = result["budget"]["requests"][0]
    request.update(status="unknown", settlement={"outcome": "unknown", "usage": None, "reason": "http_402", "seq": 2})
    row["result"] = _v2_write(tmp_path, row["result"]["path"], result)
    report = _v2_report(tmp_path, [row]); costs = report["groups"][0]["costs"][0]
    assert report["metrics"]["strictPass"] == 0 and report["metrics"]["unscored"] == 1
    assert costs["actual"]["sum"] is None and costs["knownSubtotal"]["sum"] == 0
    assert costs["reserved"]["sum"] == 1000 and costs["unknownRequests"]["sum"] == 1


def test_mine_v2_rejects_bad_selection_root_with_fixed_error(tmp_path):
    import mine_v2
    selected = _v2_write(tmp_path, "selection.json", {"schema": "killstata_mine_selection", "version": 1, "root": None, "runs": []})
    with pytest.raises(mine_v2.MineInputError):
        mine_v2.grouped(tmp_path / selected["path"])


def _v2_change_facts(root, row, mutate):
    ref = json.loads((root / row["sourceRef"]["path"]).read_text())
    package = pathlib.Path(ref["directory"])
    facts = json.loads((package / "facts.json").read_text()); mutate(facts)
    facts_pin = _v2_write(package, "facts.json", facts)
    descriptor = json.loads((package / "source.json").read_text())
    descriptor["facts"] = {**facts_pin, "bytes": (package / "facts.json").stat().st_size}
    descriptor_pin = _v2_write(package, "source.json", descriptor)
    ref["descriptor"] = {"sha256": descriptor_pin["sha256"], "bytes": (package / "source.json").stat().st_size}
    row["sourceRef"] = _v2_write(root, row["sourceRef"]["path"], ref)
    score = json.loads((root / row["score"]["path"]).read_text())
    score["sourceHashes"].update(descriptor=ref["descriptor"], facts=descriptor["facts"])
    row["score"] = _v2_write(root, row["score"]["path"], score)
    result = json.loads((root / row["result"]["path"]).read_text()); result["scoreV2SourceRef"] = ref
    row["result"] = _v2_write(root, row["result"]["path"], result)


@pytest.mark.parametrize("bad", ["managed_checks", "tolerance", "missing_section"])
def test_mine_v2_cross_checks_report_metadata(tmp_path, bad):
    row = _v2_fixture(tmp_path)
    if bad == "managed_checks":
        _v2_change_facts(tmp_path, row, lambda facts: facts["managed"].update(checks=[]))
    else:
        score = json.loads((tmp_path / row["score"]["path"]).read_text())
        if bad == "tolerance": score["tolerance"]["abs"] = 1000
        else: score["sections"].pop("necessaryDecisions")
        row["score"] = _v2_write(tmp_path, row["score"]["path"], score)
    report = _v2_report(tmp_path, [row])
    assert report["metrics"]["strictPass"] == 0
    assert report["reproducedEvidence"] == []


def test_mine_v2_known_history_unknown_and_legacy_cli(tmp_path, capsys):
    row = _v2_fixture(tmp_path)
    result = json.loads((tmp_path / row["result"]["path"]).read_text())
    result["budget"]["requests"].append({"requestId": "historic", "experimentId": "historic", "role": "historic", "status": "unknown", "reservationTokens": 5000000,
                                           "settlement": {"outcome": "unknown", "usage": None, "reason": "http_401"}})
    row["result"] = _v2_write(tmp_path, row["result"]["path"], result)
    report = _v2_report(tmp_path, [row]); assert report["metrics"]["strictPass"] == 1
    assert report["groups"][0]["costs"][0]["unknownRequests"]["sum"] == 0
    assert mine.main(["--grouped-v2", str(tmp_path / "selection.json"), "--out", str(tmp_path / "out")]) == 0
    assert json.loads((tmp_path / "out/weakness.json").read_text())["version"] == 2
    assert mine.main(["--legacy"]) == 0
    with pytest.raises(SystemExit): mine.main(["--legacy", "--grouped-v2", str(tmp_path / "selection.json")])


@pytest.mark.parametrize("order", ["good_bad", "bad_good", "good_good"])
def test_mine_v2_duplicate_validation_semantics(tmp_path, order):
    import shutil
    good = _v2_fixture(tmp_path)
    alternate = tmp_path / "PRIVATE_ALTERNATE_SOURCE"
    shutil.copytree(tmp_path / good["sourceDirectory"], alternate)
    second = {**good, "sourceDirectory": alternate.name}
    if order != "good_good":
        (alternate / "engine/src/killstata_econometrics_engine/ar_f_result.py").write_text("broken schema copy")
    rows = [second, good] if order == "bad_good" else [good, second]
    report = _v2_report(tmp_path, rows)
    assert report["metrics"]["runs"] == report["metrics"]["duplicates"] == 1
    if order == "good_good":
        assert report["metrics"]["strictPass"] == 1 and report["metrics"]["invalid"] == 0
    else:
        assert report["metrics"]["strictPass"] == 0 and report["metrics"]["invalid"] == 1
        assert report["groups"][0]["coverage"] == {"conflicting_selection": 1}
    assert report == _v2_report(tmp_path, list(reversed(rows)))
    assert "PRIVATE_ALTERNATE_SOURCE" not in json.dumps(report) and str(tmp_path) not in json.dumps(report)


# ---------------- C2 ordinary diagnostics（公开白名单快照，不运行研究）----------------
def _c2_export(*, typed=True, c1=False):
    unknown_tokens = {key: None for key in ("input", "output", "total", "cachedInput")}
    observed = {"outcomeRecords": {"turn_completed": 1, "turn_halted": 0, "delivery_created": 0, "delivery_refused": 1}, "outcomeCounting": "record_rows",
                "turn": {"status": "completed", "commands": 2, "activeMs": 120, "waitingMs": None, "contextTokens": 999},
                "usage": {"source": "provider_snapshot", "turn": {"input": 100, "output": 20, "total": 120, "cachedInput": None}, "cumulative": unknown_tokens,
                          "recordedComplete": False, "rawRequestsVerified": False, "knownRequests": None, "unknownRequests": None, "pendingRequests": None},
                "answers": {"received": 1, "dispatched": 0, "confirmedSpecs": 0, "nativeAcknowledgement": "unknown"},
                **{key: None for key in ("cpuMs", "modelMs", "networkMs", "repeatedReads", "apiUsageErrors", "repairs")}}
    if typed:
        counts = {key: None for key in ("questions", "answersReceived", "localApprovals", "localRefusals", "gatewayTools", "gatewayToolFailures", "commands", "failedCommands", "cancelRequested", "cancelAcknowledged", "cancelCompleted", "upstreamObserved", "upstreamAttempts", "upstreamKnown", "upstreamUnknown")}
        counts.update(questions=1, gatewayTools=2, gatewayToolFailures=1, commands=2, failedCommands=1)
        if c1: counts.update(apiParameterRejects=2, trustedStateReads=3, repeatedTrustedStateReads=1, upstreamOutputLimits=None)
        observed["observations"] = {"coverage": "partial", "counting": "unique_observed_events", "uniqueEvents": 12, "duplicateRows": 1, "conflicts": 0, "invalidRows": 0,
                                    "counts": counts, "commandDurationMs": 40, "upstreamElapsedMs": None, "reportedTokens": 77,
                                    "versions": {"instructions": "recorded", "runtime": "unknown", "routing": "mixed"}}
    return {"schema": "killstata_diagnostics_export", "version": 1, "ruleVersion": "s11-a@1", "selection": "turn", "modelAlias": "model-1",
            "versions": {"productDigest": "a"*64, "instructionSource": "new_thread", "modelBinding": "recorded", "historicalRuntime": "unknown"},
            "coverage": {key: {"status": "partial", "records": 1, "invalidRows": 0, "omitted": None} for key in ("outcomes", "usage", "instructions", "answers", "modelBinding")},
            "observed": observed, "candidateCauses": [{"code": "delivery_rework", "evidenceLevel": "candidate"}, {"code": "incomplete_records", "evidenceLevel": "candidate"}],
            "reproducedEvidence": [], "environment": {"context": "current_gateway", "platform": "linux", "arch": "arm64", "bunVersion": "1.3.14"}}


def _c2_report(root, runs=(), diagnostics=None):
    import mine_v2
    selection = {"schema": "killstata_mine_selection", "version": 1, "root": str(root), "runs": list(runs)}
    if diagnostics is not None: selection["diagnostics"] = diagnostics
    _v2_write(root, "selection.json", selection)
    return mine_v2.grouped(root / "selection.json")


@pytest.mark.parametrize("typed,c1", [(False, False), (True, False), (True, True)])
def test_mine_c2_ordinary_records_preserve_observed_unknowns(tmp_path, typed, c1):
    document = _c2_export(typed=typed, c1=c1)
    pin = _v2_write(tmp_path, "PRIVATE_DIAGNOSTICS.json", document)
    report = _c2_report(tmp_path, diagnostics=[pin]); record = report["ordinaryRecords"][0]
    assert report["metrics"]["runs"] == report["metrics"]["strictPass"] == 0
    assert record["status"] == "unscored" and record["comparable"] is False
    assert all(record[key] is None for key in ("scorerId", "scorerVersion", "taskFamily", "taskKind"))
    assert record["source"] == "diagnostics_snapshot" and record["rawRequestsVerified"] is False
    assert record["costs"] == {"actual": None, "reserved": None}
    assert record["observed"] == document["observed"] and record["coverage"]["details"] == document["coverage"]
    assert record["versions"]["historicalRuntime"] == "unknown" and record["reproducedEvidence"] == [] and record["proposalEligible"] is False
    if typed:
        assert ("apiParameterRejects" in record["observed"]["observations"]["counts"]) is c1
        assert record["observed"]["observations"]["reportedTokens"] == 77
    import mine_v2
    output = json.dumps(report)+mine_v2.render_md(report)
    assert "PRIVATE_DIAGNOSTICS" not in output and str(tmp_path) not in output


def test_mine_c2_pin_reference_dedup_does_not_merge_files_or_aliases(tmp_path):
    document = _c2_export()
    first = _v2_write(tmp_path, "first.json", document); second = _v2_write(tmp_path, "second.json", document)
    assert first["sha256"] == second["sha256"]
    report = _c2_report(tmp_path, diagnostics=[first, second, first])
    assert report["ordinaryCoverage"] == {"selectedRecords": 3, "records": 2, "duplicates": 1, "valid": 2, "missing": 0, "invalid": 0}
    rows = report["ordinaryRecords"]
    assert len(rows) == 2 and rows[0]["alias"] != rows[1]["alias"] and rows[0]["modelAlias"] != rows[1]["modelAlias"]
    assert all(row["comparable"] is False and row["status"] == "unscored" for row in rows)
    assert report == _c2_report(tmp_path, diagnostics=[first, second, first])


@pytest.mark.parametrize("bad", ["view", "private_nested", "private_counts", "negative", "bool_count", "wrong_enum", "verified_requests", "actual_cpu", "cause_reproduced", "reproduced", "bad_version", "pin", "outside"])
def test_mine_c2_rejects_private_or_invalid_diagnostics(tmp_path, bad):
    document = _c2_export(c1=True)
    if bad == "view": document.update(schema="killstata_diagnostics", scope={"threadId": "PRIVATE_SCOPE"}, snapshotId="PRIVATE_SNAPSHOT")
    elif bad == "private_nested": document["observed"]["observations"]["versions"]["requestId"] = "PRIVATE_REQUEST"
    elif bad == "private_counts": document["observed"]["observations"]["counts"]["repairText"] = "PRIVATE_CELL"
    elif bad == "negative": document["observed"]["observations"]["counts"]["trustedStateReads"] = -1
    elif bad == "bool_count": document["observed"]["turn"]["commands"] = True
    elif bad == "wrong_enum": document["versions"]["historicalRuntime"] = "verified"
    elif bad == "verified_requests": document["observed"]["usage"]["rawRequestsVerified"] = True
    elif bad == "actual_cpu": document["observed"]["cpuMs"] = 40
    elif bad == "cause_reproduced": document["candidateCauses"][0]["evidenceLevel"] = "reproduced"
    elif bad == "reproduced": document["reproducedEvidence"] = [{"note": "PRIVATE_EVIDENCE"}]
    elif bad == "bad_version": document["environment"]["bunVersion"] = "PRIVATE_PATH"
    pin = _v2_write(tmp_path, "diagnostics.json", document)
    if bad == "pin": pin["sha256"] = "0"*64
    elif bad == "outside": pin["path"] = "../PRIVATE_FILE"
    report = _c2_report(tmp_path, diagnostics=[pin]); record = report["ordinaryRecords"][0]
    assert report["ordinaryCoverage"]["invalid"] == 1 and record["coverage"]["input"] == "invalid"
    assert record["observed"] is None and record["versions"] is None and record["status"] == "unscored"
    assert report["metrics"]["runs"] == 0 and "PRIVATE_" not in json.dumps(report)


def test_mine_c2_mixed_lane_scientific_values_unchanged(tmp_path):
    run = _v2_fixture(tmp_path)
    scientific = _c2_report(tmp_path, [run])
    diagnostic = _v2_write(tmp_path, "diagnostics.json", _c2_export(c1=True))
    mixed = _c2_report(tmp_path, [run], [diagnostic])
    assert {key: value for key, value in mixed.items() if key not in ("ordinaryRecords", "ordinaryCoverage")} == scientific
    assert mixed["metrics"]["runs"] == mixed["metrics"]["strictPass"] == 1
    assert mixed["groups"][0]["costs"][0]["actual"]["sum"] == 30
    assert mixed["ordinaryRecords"][0]["costs"]["actual"] is None


def test_mine_c2_absent_or_empty_selection_keeps_runner_bytes(tmp_path):
    import hashlib
    import mine_v2
    run = _v2_fixture(tmp_path)
    before = _c2_report(tmp_path, [run])
    raw = (json.dumps(before, ensure_ascii=False, indent=2, sort_keys=True)+"\n").encode()
    md = mine_v2.render_md(before).encode()
    assert hashlib.sha256(raw).hexdigest() == "593d86870b90dc263cf8e2d574d738c7069688a597c09674219d55adb0a5a8ec"
    assert hashlib.sha256(md).hexdigest() == "d19004566ccf137b21735d8b7ac7ef51e4b46c6580abdce9e47d13b4058b41fc"
    empty = _c2_report(tmp_path, [run], [])
    assert (json.dumps(empty, ensure_ascii=False, indent=2, sort_keys=True)+"\n").encode() == raw
    assert mine_v2.render_md(empty).encode() == md


@pytest.mark.parametrize("run_count,diagnostic_count", [(0, 201), (200, 1)])
def test_mine_c2_combined_selection_limit(tmp_path, run_count, diagnostic_count):
    import mine_v2
    pin = _v2_write(tmp_path, "diagnostics.json", _c2_export())
    with pytest.raises(mine_v2.MineInputError):
        _c2_report(tmp_path, [{}]*run_count, [pin]*diagnostic_count)
