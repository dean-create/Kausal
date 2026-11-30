"""离散度脚本自测：合成的运行目录，已知估计值，检查离散度/标准误、未抽取的如实列出、优先使用后端核对过的 mainResult。"""
import json, pathlib, subprocess, sys, tempfile

import pytest

EVALS = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(EVALS))
import dispersion  # noqa: E402


def run_dir(root, name, est, se, *, other=None, main=None, failure=None):
    d = root / name; (d / "outputs").mkdir(parents=True)
    rec = lambda e, s: {"schema_version": 1, "dependent": "y", "coefficients": {"names": ["x"], "estimate": [e], "std_error": [s]}}
    (d / "outputs" / "a_main.json").write_text(json.dumps(rec(est, se)))
    if other is not None: (d / "outputs" / "b_robust.json").write_text(json.dumps(rec(other, se)))
    led = {"mainResult": main} if main else {}
    (d / "result.json").write_text(json.dumps({"failure": failure, "deliveries": [{"createdAt": 1, "files": [{"path": "a_main.json"}, {"path": "b_robust.json"}] if other is not None else [{"path": "a_main.json"}], "ledger": led}]}))


def go(roots, capsys):
    dispersion.main([str(r) for r in roots]); out = capsys.readouterr().out
    return json.loads(out.strip().splitlines()[-1])


@pytest.fixture
def cases_dir(monkeypatch, tmp_path):
    c = tmp_path / "cases"; (c / "t1").mkdir(parents=True)
    (c / "t1" / "case.json").write_text(json.dumps({"mainSpec": {"dependent": "y", "expected": ["x"]}})); (c / "t1" / "reference.json").write_text(json.dumps({"coef": {"x": 1.0}}))
    monkeypatch.setattr(dispersion, "CASES", c); return c


def test_ratio_is_sd_over_median_se(tmp_path, cases_dir, capsys):
    for i, e in enumerate([1.0, 1.1, 0.9]): run_dir(tmp_path, f"t1-{i + 1}", e, 0.05)
    row = go([tmp_path], capsys)[0]
    assert row["n"] == 3 and abs(row["sd"] - 0.1) < 1e-9 and abs(row["ratio"] - 2.0) < 1e-9 and abs(row["max_dev_from_reference"] - 0.1) < 1e-9


def test_identical_runs_have_zero_dispersion(tmp_path, cases_dir, capsys):
    for i in range(3): run_dir(tmp_path, f"t1-{i + 1}", 1.0, 0.05)
    assert go([tmp_path], capsys)[0]["ratio"] == 0


def test_interrupted_runs_are_excluded_and_listed(tmp_path, cases_dir, capsys):
    run_dir(tmp_path, "t1-1", 1.0, 0.05); run_dir(tmp_path, "t1-2", 1.2, 0.05); run_dir(tmp_path, "t1-3", 99.0, 0.05, failure="turn_error")
    row = go([tmp_path], capsys)[0]
    assert row["n"] == 2 and row["runs"] == 3  # 被中断的运行不参与计算


def test_ledger_main_result_is_preferred_over_the_first_file(tmp_path, cases_dir, capsys):
    run_dir(tmp_path, "t1-1", 5.0, 0.05, other=1.0, main="b_robust.json"); run_dir(tmp_path, "t1-2", 5.0, 0.05, other=1.2, main="b_robust.json")
    row = go([tmp_path], capsys)[0]
    assert abs(row["mean"] - 1.1) < 1e-9  # 取的是 mainResult 指向的文件，而不是按名字排在前面的 a_main.json
